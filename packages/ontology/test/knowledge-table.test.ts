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

function row(input: { row: number; cells: Record<number, string> }): TabularSheet["rows"][number] {
  const cells = Object.entries(input.cells).map(([column, value]) => ({ column: Number(column), header: headerFor(Number(column)), value }));
  const text = cells.map(cell => `${cell.header}: ${cell.value}`).join("\n");
  return {
    row: input.row,
    passageIndex: input.row - 2,
    text,
    cells,
    locator: {
      kind: "csv" as const,
      sheet: "roster.csv",
      headerRow: 1,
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
    let modelCalls = 0;
    const service = new KnowledgeService({
      ledger,
      workspaceId: "ws_test",
      resolveCitation: async (citation) => citation.quote,
      readTableSnapshot: async (evidenceId, extractionId) => {
        const artifact = snapshots.get(`${evidenceId}\0${extractionId}`);
        if (!artifact) throw new Error("missing snapshot");
        return { artifact, extractionContentHash: hash(extractionId), provenanceEventIds: [`evt_${extractionId}`] };
      },
      createModelProvider: () => { modelCalls += 1; throw new Error("model provider constructed"); }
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
    expect(modelCalls).toBe(0);
    expect(events.every(event => event.type === "knowledge.schema.recorded" || event.type === "knowledge.proposed")).toBe(true);
    const proposals = events.filter(event => event.type === "knowledge.proposed");
    expect(proposals.every(event => event.type === "knowledge.proposed" && event.payload.provenance.kind === "manual")).toBe(true);
    const values = proposals.map(event => event.type === "knowledge.proposed" ? event.payload.value : undefined);
    expect(values).toEqual(expect.arrayContaining([
      { type: "string", value: "Ada Morales" },
      { type: "string", value: "N/A" },
      { type: "string", value: "Bea" },
      { type: "string", value: "Cy" },
      { type: "date", value: "2024-03-01" }
    ]));
    expect(values).not.toContainEqual({ type: "string", value: "Ada" });
    const adaDate = proposals.filter(event => event.type === "knowledge.proposed" && event.payload.evidence.some(citation => citation.quote.includes("Ada Morales")) && event.payload.predicate === "date");
    expect(adaDate).toEqual([]);
    const cyDate = proposals.filter(event => event.type === "knowledge.proposed" && event.payload.evidence.some(citation => citation.quote.includes("name: Cy")) && event.payload.predicate === "date");
    expect(cyDate).toHaveLength(1);
    expect(planTableMappingProposals).toBeTypeOf("function");
    const replay = await service.execute(command, actor);
    expect(replay.map(event => event.id)).toEqual(events.map(event => event.id));
    await expect(service.execute({ ...command, decisionId: "map_roster", bindings: mapping.bindings.map(binding => binding.predicate === "description" ? { ...binding, predicate: "address" } : binding) }, actor)).rejects.toThrow(/different content|stale/i);
  });
});
