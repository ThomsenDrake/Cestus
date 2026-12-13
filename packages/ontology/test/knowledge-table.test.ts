import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { diffTabularSnapshots, planTableMappingProposals, type TabularSheet } from "../src/knowledge-literals.js";
import { KnowledgeService } from "../src/knowledge-service.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import type { ExtractionArtifact } from "../src/extraction-contracts.js";

const actor = { id: "human_local", kind: "human" as const, label: "Local reviewer" };
const hash = (name: string) => `sha256:${createHash("sha256").update(name).digest("hex")}` as const;

function row(input: { row: number; cells: Record<number, string>; sheet?: string; headerRow?: number }): TabularSheet["rows"][number] {
  const cells = Object.entries(input.cells).map(([column, value]) => ({ column: Number(column), header: headerFor(Number(column)), value }));
  const text = cells.map(cell => `${cell.header}: ${cell.value}`).join("\n");
  return {
    row: input.row,
    passageIndex: input.row - 2,
    text,
    cells,
    locator: {
      kind: "csv" as const,
      sheet: input.sheet ?? "roster.csv",
      headerRow: input.headerRow ?? 1,
      row: input.row,
      columnStart: 1,
      columnEnd: 4,
      headers: ["id", "name", "county", "signed"],
      omittedColumns: [],
      cells
    }
  };
}

function headerFor(column: number): string {
  return ["id", "name", "county", "signed"][column - 1] ?? `Column ${column}`;
}

function sheet(rows: TabularSheet["rows"]): TabularSheet {
  return { sheet: "roster.csv", headerRow: 1, headers: ["id", "name", "county", "signed"], columnStart: 1, columnEnd: 4, rows };
}

const before = sheet([
  row({ row: 2, cells: { 1: "1", 2: "Ada", 3: "Orange", 4: "2024-03-01" } }),
  row({ row: 3, cells: { 1: "2", 2: "Bea", 3: "Seminole", 4: "2024-03-01" } })
]);
const after = sheet([
  row({ row: 2, cells: { 1: "1", 2: "Ada Morales", 3: "N/A", 4: "2024-03-01" } }),
  row({ row: 3, cells: { 1: "3", 2: "Cy", 3: "Osceola", 4: "2024-03-01" } })
]);
const mapping = {
  sheet: "roster.csv",
  headerRow: 1,
  keyColumns: [1],
  bindings: [
    { column: 1, header: "id", predicate: "identifier", kind: "fact" as const, valueType: "string" as const },
    { column: 2, header: "name", predicate: "name", kind: "entity" as const, entityType: "person", valueType: "string" as const },
    { column: 3, header: "county", predicate: "description", kind: "fact" as const, valueType: "string" as const },
    { column: 4, header: "signed", predicate: "date", kind: "fact" as const, valueType: "date" as const }
  ]
};

describe("tabular snapshot diff", () => {
  it("keeps readable additions and clears when an unidentified row has only uncached formulas", () => {
    const prior = sheet([
      row({ row: 2, cells: { 1: "1", 2: "Ada", 3: "Orange" } }),
      row({ row: 3, cells: { 1: "2", 2: "Bea" } })
    ]);
    const current = { ...sheet([
      row({ row: 2, cells: { 1: "1", 2: "Ada" } }),
      row({ row: 4, cells: { 1: "3", 2: "Cy" } })
    ]), incompleteRows: true };
    const diff = diffTabularSnapshots(prior, current, [1]);
    expect(diff.removed).toEqual([]);
    expect(diff.added.map(item => item.key)).toEqual(["3"]);
    expect(diff.changed[0]?.cells).toEqual([{ column: 3, header: "county", before: "Orange", after: "" }]);
  });
  it("rejects a missing key component instead of matching unrelated rows", () => {
    const prior = sheet([row({ row: 2, cells: { 1: "group", 3: "Orange" } })]);
    const current = sheet([row({ row: 2, cells: { 1: "group", 3: "Seminole" } })]);
    expect(() => diffTabularSnapshots(prior, current, [1, 2])).toThrow(/blank key/i);
  });
  it("reports name changes, County = N/A, removed rows, and a shared signature date on added rows", () => {
    const diff = diffTabularSnapshots(before, after, mapping.keyColumns);
    expect(diff.changed).toEqual([
      expect.objectContaining({
        key: "1",
        cells: expect.arrayContaining([
          { column: 2, header: "name", before: "Ada", after: "Ada Morales" },
          { column: 3, header: "county", before: "Orange", after: "N/A" }
        ])
      })
    ]);
    expect(diff.changed[0]?.cells.some(cell => cell.header === "signed")).toBe(false);
    expect(diff.removed.map(item => item.key)).toEqual(["2"]);
    expect(diff.added.map(item => item.key)).toEqual(["3"]);
    expect(diff.added[0]?.row.cells.find(cell => cell.header === "signed")?.value).toBe("2024-03-01");
  });
});

describe("human table mapping", () => {
  it("writes unreviewed proposals for the diff and does not call a model", async () => {
    const ledger = new InMemoryEventLedger();
    const snapshots = new Map<string, ExtractionArtifact>();
    const store = (evidenceId: string, extractionId: string, table: TabularSheet) => {
      const artifact: ExtractionArtifact = {
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: hash(evidenceId),
        extractor: { ...localExtractorIdentity },
        format: "csv",
        text: table.rows.map(item => item.text).join("\n\n"),
        passages: table.rows.map(item => ({ locator: item.locator, text: item.text }))
      };
      snapshots.set(`${evidenceId}\0${extractionId}`, artifact);
    };
    store("ev_before", "parse_before", before);
    store("ev_after", "parse_after", after);
    const context = {
      actor,
      occurredAt: "2026-12-10T12:00:00.000Z",
      correlationId: "corr_table",
      coreVersion: "0.1.0",
      packVersions: {}
    };
    for (const [evidenceId, extractionId] of [["ev_before", "parse_before"], ["ev_after", "parse_after"]] as const) {
      await ledger.append({
        type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`, context,
        payload: {
          evidenceId,
          source: { kind: "file", label: "roster.csv" },
          contentHash: hash(evidenceId),
          mediaType: "text/csv",
          sizeBytes: 10
        }
      } as AppendableKnowledgeEvent);
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: `ingestion_parse_${extractionId}`, context,
        payload: {
          parseJobId: extractionId, sourceCollectionId: "src_table", importBatchId: "imp_table", evidenceId,
          lane: "local", parser: { ...localExtractorIdentity }, outputHash: hash(extractionId),
          outputMediaType: extractionMediaType, completedAt: "2026-12-10T12:00:00.000Z"
        }
      } as AppendableKnowledgeEvent);
    }
    const service = new KnowledgeService({
      ledger,
      workspaceId: "ws_test",
      resolveCitation: async (citation) => citation.quote,
      readTableSnapshot: async (evidenceId, extractionId) => {
        const artifact = snapshots.get(`${evidenceId}\0${extractionId}`);
        if (!artifact) throw new Error("missing snapshot");
        return { artifact, extractionContentHash: hash(extractionId), provenanceEventIds: [`evt_${extractionId}`] };
      }
    });
    const command = {
      action: "mapTable" as const,
      decisionId: "map_roster",
      expectedRevision: (await ledger.readAll()).length,
      sheet: "roster.csv",
      headerRow: 1,
      keyColumns: [1],
      evidenceId: "ev_after",
      extractionId: "parse_after",
      priorEvidenceId: "ev_before",
      priorExtractionId: "parse_before",
      bindings: mapping.bindings
    };
    const events = await service.execute(command, actor);
    expect(events.every(event => event.type === "knowledge.schema.recorded" || event.type === "knowledge.proposed" || event.type === "knowledge.table.source_changed")).toBe(true);
    expect(events.filter(event => event.type === "knowledge.table.source_changed").map(event => event.payload)).toEqual([
      expect.objectContaining({ kind: "row-removed", priorRow: 3 })
    ]);
    const proposals = events.filter(event => event.type === "knowledge.proposed");
    expect(proposals.every(event => event.type === "knowledge.proposed" && event.payload.provenance.kind === "manual")).toBe(true);
    const values = proposals.map(event => event.type === "knowledge.proposed" ? event.payload.value : undefined);
    expect(values).toEqual(expect.arrayContaining([
      { type: "string", value: "Ada Morales" },
      { type: "string", value: "N/A" },
      { type: "string", value: "Cy" },
      { type: "date", value: "2024-03-01" }
    ]));
    expect(values).not.toContainEqual({ type: "string", value: "Bea" });
    expect(proposals.some(event => event.type === "knowledge.proposed" && event.payload.kind === "entity" && event.payload.evidence.some(citation => citation.quote.includes("name: Bea")))).toBe(false);
    expect(values).not.toContainEqual({ type: "string", value: "Ada" });
    const adaDate = proposals.filter(event => event.type === "knowledge.proposed" && event.payload.evidence.some(citation => citation.quote.includes("Ada Morales")) && event.payload.predicate === "date");
    expect(adaDate).toEqual([]);
    const cyDate = proposals.filter(event => event.type === "knowledge.proposed" && event.payload.evidence.some(citation => citation.quote.includes("name: Cy")) && event.payload.predicate === "date");
    expect(cyDate).toHaveLength(1);
    expect(planTableMappingProposals).toBeTypeOf("function");
    const replay = await service.execute(command, actor);
    expect(replay.map(event => event.id)).toEqual(events.map(event => event.id));
    await expect(service.execute({ ...command, decisionId: "map_roster", bindings: mapping.bindings.map(binding => binding.predicate === "description" ? { ...binding, predicate: "address" } : binding) }, actor)).rejects.toThrow(/different content|stale/i);
    const planned = planTableMappingProposals({
      decisionId: "map_roster", workspaceId: "ws_test", schemaId: "investigation.v1", mapping, cite: () => commandCite(),
      diff: diffTabularSnapshots(before, after, mapping.keyColumns)
    }) as unknown;
    const active = Array.isArray(planned) ? planned : (planned as { proposals: unknown[] }).proposals;
    expect(JSON.stringify(active)).not.toContain("Bea");
    if (Array.isArray(planned)) throw new Error("Removed rows must be represented outside active proposals.");
    expect((planned as { removed: { key: string }[] }).removed.map(item => item.key)).toEqual(["2"]);
  });
});

function commandCite() {
  return {
    workspaceId: "ws_test", evidenceId: "ev_after", sourceContentHash: hash("ev_after"), extractionId: "parse_after",
    extractionContentHash: hash("parse_after"), locator: row({ row: 2, cells: { 1: "1" } }).locator,
    provenanceEventIds: ["evt_parse_after"], quote: "name: Cy", passageIndex: 0
  };
}

describe("table mapping boundaries", () => {
  it("diffs a renamed sheet, pages past the ledger cap, keeps units and US dates, and ignores unmapped edits", async () => {
    const prior = sheet([
      row({ row: 2, cells: { 1: "1", 2: "Ada", 3: "Orange", 4: "2024-01-01" }, sheet: "prior.csv", headerRow: 4 }),
      row({ row: 3, cells: { 1: "99", 2: "Same", 3: "Orange", 4: "03/04/2024", 5: "old note" }, sheet: "prior.csv", headerRow: 4 })
    ]);
    const current = sheet([
      row({ row: 7, cells: { 1: "99", 2: "Same", 3: "Orange", 4: "03/04/2024", 5: "edited note" }, sheet: "current.csv", headerRow: 2 }),
      row({ row: 8, cells: { 1: "1", 2: "Ada Morales", 3: "Orange", 4: "03/04/2024" }, sheet: "current.csv", headerRow: 2 }),
      ...Array.from({ length: 30 }, (_, index) => row({
        row: 9 + index,
        cells: { 1: String(index + 2), 2: `Person ${index}`, 3: "Orange", 4: "03/04/2024" },
        sheet: "current.csv",
        headerRow: 2
      }))
    ]);
    (prior as { sheet: string; headerRow: number }).sheet = "prior.csv";
    (prior as { sheet: string; headerRow: number }).headerRow = 4;
    (current as { sheet: string; headerRow: number }).sheet = "current.csv";
    (current as { sheet: string; headerRow: number }).headerRow = 2;
    const ledger = new InMemoryEventLedger();
    const snapshots = new Map<string, ExtractionArtifact>();
    const store = (evidenceId: string, extractionId: string, table: TabularSheet) => {
      snapshots.set(`${evidenceId}\0${extractionId}`, {
        schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: hash(evidenceId),
        extractor: { ...localExtractorIdentity }, format: "csv", text: table.rows.map(item => item.text).join("\n\n"),
        passages: table.rows.map(item => ({ locator: item.locator, text: item.text }))
      });
    };
    store("ev_prior", "parse_prior", prior);
    store("ev_current", "parse_current", current);
    const context = { actor, occurredAt: "2026-12-10T12:00:00.000Z", correlationId: "corr_bounds", coreVersion: "0.1.0", packVersions: {} };
    for (const [evidenceId, extractionId] of [["ev_prior", "parse_prior"], ["ev_current", "parse_current"]] as const) {
      await ledger.append({
        type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`, context,
        payload: { evidenceId, source: { kind: "file", label: evidenceId }, contentHash: hash(evidenceId), mediaType: "text/csv", sizeBytes: 10 }
      } as AppendableKnowledgeEvent);
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: `ingestion_parse_${extractionId}`, context,
        payload: { parseJobId: extractionId, sourceCollectionId: "src_table", importBatchId: "imp_table", evidenceId, lane: "local", parser: { ...localExtractorIdentity }, outputHash: hash(extractionId), outputMediaType: extractionMediaType, completedAt: "2026-12-10T12:00:00.000Z" }
      } as AppendableKnowledgeEvent);
    }
    const service = new KnowledgeService({
      ledger, workspaceId: "ws_test", resolveCitation: async citation => citation.quote,
      readTableSnapshot: async (evidenceId, extractionId) => {
        const artifact = snapshots.get(`${evidenceId}\0${extractionId}`);
        if (!artifact) throw new Error("missing snapshot");
        return { artifact, extractionContentHash: hash(extractionId), provenanceEventIds: [`evt_${extractionId}`] };
      }
    });
    await service.execute({ action: "setNumericDateOrder", decisionId: "dates_us", expectedRevision: (await ledger.readAll()).length, order: "month-day", rationale: "US dates in this workspace." }, actor);
    const base = {
      action: "mapTable" as const, sheet: "current.csv", headerRow: 2, keyColumns: [1], evidenceId: "ev_current", extractionId: "parse_current",
      priorEvidenceId: "ev_prior", priorExtractionId: "parse_prior", priorSheet: "prior.csv", priorHeaderRow: 4, bindings: mapping.bindings
    };
    await expect(service.execute({ ...base, decisionId: "map_all", expectedRevision: (await ledger.readAll()).length }, actor)).rejects.toThrow(/rowStart|ledger batch/i);
    const page = await service.execute({ ...base, decisionId: "map_page", expectedRevision: (await ledger.readAll()).length, rowStart: 8, rowEnd: 8 }, actor);
    const values = page.filter(event => event.type === "knowledge.proposed").map(event => event.type === "knowledge.proposed" ? event.payload.value : undefined);
    expect(values).toContainEqual({ type: "string", value: "Ada Morales" });
    expect(values).toContainEqual({ type: "date", value: "2024-03-04", normalization: expect.objectContaining({ sourceExpression: "03/04/2024" }) });
    expect(JSON.stringify(values)).not.toContain("Same");
    const beforeNote = (await ledger.readAll()).length;
    await expect(service.execute({ ...base, decisionId: "map_note", expectedRevision: beforeNote, rowStart: 7, rowEnd: 7 }, actor)).rejects.toThrow(/no added|changed cells/i);
    expect((await ledger.readAll()).length).toBe(beforeNote);
    const amount = sheet([row({ row: 2, cells: { 1: "1", 2: "Ada", 3: "$12.50", 4: "2024-03-01" } })]);
    store("ev_amount", "parse_amount", amount);
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_ev_amount", context,
      payload: { evidenceId: "ev_amount", source: { kind: "file", label: "amount.csv" }, contentHash: hash("ev_amount"), mediaType: "text/csv", sizeBytes: 10 }
    } as AppendableKnowledgeEvent);
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_parse_amount", context,
      payload: { parseJobId: "parse_amount", sourceCollectionId: "src_table", importBatchId: "imp_table", evidenceId: "ev_amount", lane: "local", parser: { ...localExtractorIdentity }, outputHash: hash("parse_amount"), outputMediaType: extractionMediaType, completedAt: "2026-12-10T12:00:00.000Z" }
    } as AppendableKnowledgeEvent);
    const priced = await service.execute({
      action: "mapTable", decisionId: "map_amount", expectedRevision: (await ledger.readAll()).length, sheet: "roster.csv", headerRow: 1, keyColumns: [1],
      evidenceId: "ev_amount", extractionId: "parse_amount",
      bindings: mapping.bindings.map(binding => binding.column === 3 ? { ...binding, predicate: "amount", valueType: "number" as const } : binding)
    }, actor);
    expect(priced.some(event => event.type === "knowledge.proposed" && event.payload.value.type === "number" && event.payload.value.value === 12.5 && event.payload.value.unit === "USD")).toBe(true);
    const invalid = sheet([row({ row: 2, cells: { 1: "9", 2: "No", 3: "Orange", 4: "2024-02-31" } })]);
    store("ev_invalid", "parse_invalid", invalid);
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_ev_invalid", context,
      payload: { evidenceId: "ev_invalid", source: { kind: "file", label: "invalid.csv" }, contentHash: hash("ev_invalid"), mediaType: "text/csv", sizeBytes: 10 }
    } as AppendableKnowledgeEvent);
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_parse_invalid", context,
      payload: { parseJobId: "parse_invalid", sourceCollectionId: "src_table", importBatchId: "imp_table", evidenceId: "ev_invalid", lane: "local", parser: { ...localExtractorIdentity }, outputHash: hash("parse_invalid"), outputMediaType: extractionMediaType, completedAt: "2026-12-10T12:00:00.000Z" }
    } as AppendableKnowledgeEvent);
    const beforeInvalid = (await ledger.readAll()).length;
    await expect(service.execute({
      action: "mapTable", decisionId: "map_invalid", expectedRevision: beforeInvalid, sheet: "roster.csv", headerRow: 1, keyColumns: [1],
      evidenceId: "ev_invalid", extractionId: "parse_invalid", bindings: mapping.bindings
    }, actor)).rejects.toThrow(/date/i);
    expect((await ledger.readAll()).length).toBe(beforeInvalid);
  });
});
