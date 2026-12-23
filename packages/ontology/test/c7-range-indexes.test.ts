import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixRangeIndexError,
  InMemoryHelixGraphTransport,
  type HelixReadClient,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../src/blob-store.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import {
  extractionArtifactSchema,
  extractionMediaType,
  localExtractorIdentity,
  type ExtractionArtifact
} from "../src/extraction-contracts.js";
import {
  readDocumentPassagesFromHelix,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import { investigativeProjectionKey, investigativeProjectionLabel } from "../src/helix-bridge.js";
import {
  findInvestigativeGaps,
  queryInvestigativeDateWindow,
  queryInvestigativeTopAmounts,
  type InvestigativeReadScope
} from "../src/helix-investigation.js";
import {
  COUNTY_NA_BLINDSPOT_KIND,
  HELIX_STRUCTURED_PROPERTIES_VERSION,
  canonicalIsoDate,
  canonicalNumericAmount,
  passageBlindspotKind
} from "../src/helix-knowledge-replay.js";
import {
  CESTUS_EQUALITY_INDEXES,
  CESTUS_RANGE_INDEXES
} from "../src/helix-schema.js";
import { investigationVocabulary, type KnowledgeCitation } from "../src/knowledge-contracts.js";

const actor = { id: "actor_c7", kind: "human" as const, label: "C7 Investigator" };
const producer = { agencyId: "agency_c7", name: "Synthetic County Agency" };
const workspaceId = "ws_c7_range";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function ctx(correlationId: string, occurredAt = "2026-12-22T00:00:00.000Z") {
  return {
    actor,
    occurredAt,
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

function makeStores(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return {
    blobStore: new FileBlobStore(join(dir, "blobs")),
    derivativeStore: new FileBlobStore(join(dir, "derivatives"))
  };
}

async function seedSourceAndSchema(ledger: InMemoryEventLedger) {
  await ledger.append({
    type: "knowledge.schema.recorded",
    version: 2,
    streamId: "knowledge",
    context: ctx("corr_schema"),
    payload: investigationVocabulary
  });
  await ledger.append({
    type: "ingestion.source.registered",
    version: 1,
    streamId: "ingestion_source_src_c7",
    context: ctx("corr_source"),
    payload: {
      sourceCollectionId: "src_c7",
      label: "Synthetic County Agency",
      producer,
      mode: "read-only",
      adapter: { name: "local-filesystem", version: "1.0.0" },
      rootUri: "file:///synthetic/c7",
      workspaceUri: "file:///synthetic/workspace"
    }
  } as AppendableKnowledgeEvent<"ingestion.source.registered">);
}

async function ingestTextDocument(input: {
  ledger: InMemoryEventLedger;
  blobStore: FileBlobStore;
  derivativeStore: FileBlobStore;
  evidenceId: string;
  passages: readonly string[];
}) {
  const fullText = input.passages.join("\n\n");
  const blob = await input.blobStore.put(Buffer.from(fullText, "utf8"));
  const parseJobId = `parse_${input.evidenceId}`;
  let offset = 0;
  const passages: ExtractionArtifact["passages"] = input.passages.map((text, index) => {
    const start = offset;
    const end = start + text.length;
    offset = end + 2;
    return {
      locator: { kind: "text" as const, block: index + 1, start, end },
      text
    };
  });
  const artifact = extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: parseJobId,
    evidenceId: input.evidenceId,
    sourceContentHash: blob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "text",
    text: fullText,
    passages
  });
  const derivative = await input.derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  const ingested = await input.ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: ctx(`corr_ingest_${input.evidenceId}`),
    payload: {
      evidenceId: input.evidenceId,
      source: { kind: "file", label: `${input.evidenceId}.txt`, uri: `file:///synthetic/${input.evidenceId}.txt` },
      contentHash: blob.contentHash,
      mediaType: "text/plain",
      sizeBytes: blob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await input.ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_src_c7_${input.evidenceId}`,
    context: ctx(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: "src_c7",
      importBatchId: "imp_c7",
      evidenceId: input.evidenceId,
      contentHash: blob.contentHash,
      producer,
      occurrenceIds: [`occ_link_${input.evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  const completed = await input.ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: "src_c7",
      importBatchId: "imp_c7",
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: derivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-12-22T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

  const citations: KnowledgeCitation[] = passages.map((passage, passageIndex) => ({
    workspaceId,
    evidenceId: input.evidenceId,
    sourceContentHash: blob.contentHash,
    extractionId: parseJobId,
    extractionContentHash: derivative.contentHash,
    locator: passage.locator,
    quote: passage.text,
    passageIndex,
    provenanceEventIds: [ingested.id, completed.id]
  }));

  return { contentHash: blob.contentHash, extractionHash: derivative.contentHash, parseJobId, ingested, completed, citations };
}

async function ingestCsvDocument(input: {
  ledger: InMemoryEventLedger;
  blobStore: FileBlobStore;
  derivativeStore: FileBlobStore;
  evidenceId: string;
  counties: readonly string[];
  parseJobId?: string;
}) {
  const headers = ["id", "county"];
  const csvText = ["id,county", ...input.counties.map((county, i) => `${i + 1},${county}`)].join("\n");
  const blob = await input.blobStore.put(Buffer.from(csvText, "utf8"));
  const parseJobId = input.parseJobId ?? `parse_${input.evidenceId}`;
  const passages = input.counties.map((county, index) => ({
    text: `id: ${index + 1}\ncounty: ${county}`,
    locator: {
      kind: "csv" as const,
      sheet: `${input.evidenceId}.csv`,
      headerRow: 1,
      columnStart: 1,
      columnEnd: 2,
      headers,
      row: index + 2,
      omittedColumns: [],
      cells: [
        { column: 1, header: "id", value: String(index + 1) },
        { column: 2, header: "county", value: county }
      ]
    }
  }));
  const artifact = extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: parseJobId,
    evidenceId: input.evidenceId,
    sourceContentHash: blob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "csv",
    text: passages.map((p) => p.text).join("\n\n"),
    passages
  });
  const derivative = await input.derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  const ingested = await input.ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: ctx(`corr_ingest_${input.evidenceId}`),
    payload: {
      evidenceId: input.evidenceId,
      source: { kind: "file", label: `${input.evidenceId}.csv`, uri: `file:///synthetic/${input.evidenceId}.csv` },
      contentHash: blob.contentHash,
      mediaType: "text/csv",
      sizeBytes: blob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await input.ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_src_c7_${input.evidenceId}`,
    context: ctx(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: "src_c7",
      importBatchId: "imp_c7",
      evidenceId: input.evidenceId,
      contentHash: blob.contentHash,
      producer,
      occurrenceIds: [`occ_link_${input.evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  const completed = await input.ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: "src_c7",
      importBatchId: "imp_c7",
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: derivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-12-22T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
  return { contentHash: blob.contentHash, extractionHash: derivative.contentHash, parseJobId, ingested, completed };
}

async function acceptProposal(
  ledger: InMemoryEventLedger,
  proposal: AppendableKnowledgeEvent<"knowledge.proposed">["payload"]
) {
  const proposed = await ledger.append({
    type: "knowledge.proposed",
    version: 2,
    streamId: "knowledge",
    context: ctx(`corr_prop_${proposal.assertionId}`),
    payload: proposal
  });
  await ledger.append({
    type: "knowledge.reviewed",
    version: 2,
    streamId: "knowledge",
    context: ctx(`corr_acc_${proposal.assertionId}`),
    payload: {
      assertionId: proposal.assertionId,
      proposalEventId: proposed.id,
      action: "accept",
      rationale: "Synthetic C7 acceptance",
      decisionId: `dec_${proposal.assertionId}`
    }
  });
  return proposed;
}

describe("C7 structured range-safe replay properties", () => {
  it("validates canonical ISO dates, finite numeric amounts, and county-na blindspot classification without emitting null or NaN", () => {
    expect(canonicalIsoDate("2026-03-15")).toBe("2026-03-15");
    expect(canonicalIsoDate("2024-02-29")).toBe("2024-02-29");
    expect(canonicalIsoDate("2026-02-29")).toBeUndefined();
    expect(canonicalIsoDate("2026-03")).toBeUndefined();
    expect(canonicalIsoDate("2026")).toBeUndefined();
    expect(canonicalIsoDate(null)).toBeUndefined();
    expect(canonicalIsoDate(undefined)).toBeUndefined();
    expect(canonicalIsoDate(20260315)).toBeUndefined();

    expect(canonicalNumericAmount(12500.5)).toBe(12500.5);
    expect(Object.is(canonicalNumericAmount(-0), 0)).toBe(true);
    expect(canonicalNumericAmount(Number.NaN)).toBeUndefined();
    expect(canonicalNumericAmount(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(canonicalNumericAmount(Number.NEGATIVE_INFINITY)).toBeUndefined();
    expect(canonicalNumericAmount("$12,500.50")).toBe(12500.5);
    expect(canonicalNumericAmount("-$450.00")).toBe(-450);
    expect(canonicalNumericAmount("12,500.00", "amount")).toBe(12500);
    expect(canonicalNumericAmount("12500", "name")).toBeUndefined();
    expect(canonicalNumericAmount("00123", "amount")).toBeUndefined();
    expect(canonicalNumericAmount("2026-03-15", "amount")).toBeUndefined();
    expect(canonicalNumericAmount(null)).toBeUndefined();
    expect(canonicalNumericAmount(true)).toBeUndefined();

    expect(
      passageBlindspotKind({
        kind: "csv",
        sheet: "r.csv",
        headerRow: 1,
        columnStart: 1,
        columnEnd: 2,
        headers: ["id", "County"],
        row: 2,
        omittedColumns: [],
        cells: [
          { column: 1, header: "id", value: "1" },
          { column: 2, header: "County", value: " n / a " }
        ]
      })
    ).toBe(COUNTY_NA_BLINDSPOT_KIND);
    expect(
      passageBlindspotKind({
        kind: "text",
        block: 1,
        start: 0,
        end: 10
      })
    ).toBeUndefined();
  });

  it("emits range-safe isoDate, numericAmount, and blindspotKind on replay and omits properties when partial or non-numeric", async () => {
    const { blobStore, derivativeStore } = makeStores("cestus-c7-replay-");
    const ledger = new InMemoryEventLedger();
    await seedSourceAndSchema(ledger);

    const doc = await ingestTextDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_c7_facts",
      passages: [
        "Contract paid 42500 on 2025-04-10.",
        "Partial review in 2025-05 with note vendor alpha.",
        "Award payment of 125000 occurred on 2025-06-20."
      ]
    });
    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_c7_csv",
      counties: ["Seminole", "N/A", "Orange"]
    });

    await acceptProposal(ledger, {
      assertionId: "as_date_full",
      workspaceId,
      kind: "fact",
      predicate: "date",
      value: { type: "date", value: "2025-04-10" },
      evidence: [doc.citations[0]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_date_partial",
      workspaceId,
      kind: "fact",
      predicate: "date",
      value: { type: "date", value: "2025-05" },
      evidence: [doc.citations[1]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_amount_1",
      workspaceId,
      kind: "fact",
      predicate: "amount",
      value: { type: "number", value: 42500, unit: "USD" },
      evidence: [doc.citations[0]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_desc_text",
      workspaceId,
      kind: "fact",
      predicate: "description",
      value: { type: "string", value: "vendor alpha" },
      evidence: [doc.citations[1]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_occ_payment",
      workspaceId,
      kind: "occurrence",
      predicate: "payment",
      value: { type: "string", value: "Award payment" },
      occurrenceId: "occ_payment_1",
      occurredTime: { start: "2025-06-20", uncertain: false },
      attributes: [{ predicate: "amount", value: { type: "number", value: 125000, unit: "USD" } }],
      evidence: [doc.citations[2]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_occ_partial",
      workspaceId,
      kind: "occurrence",
      predicate: "meeting",
      value: { type: "string", value: "Partial review" },
      occurrenceId: "occ_partial_1",
      occurredTime: { start: "2025-05", uncertain: true },
      evidence: [doc.citations[1]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });

    const transport = new InMemoryHelixGraphTransport();
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    expect(transport.installedStableKeyEqualityIndexes()).toHaveLength(CESTUS_EQUALITY_INDEXES.length);
    expect(transport.installedRangeIndexes()).toEqual(CESTUS_RANGE_INDEXES);

    const marker = await transport.findNode(workspaceId, investigativeProjectionLabel, investigativeProjectionKey);
    expect(marker?.properties.structuredPropertiesVersion).toBe(HELIX_STRUCTURED_PROPERTIES_VERSION);

    const dateNodes = await transport.findNodesByLabel(workspaceId, "Date");
    const fullDateNode = dateNodes.find((n) => n.stableKey === "date:as_date_full:fact");
    const partialDateNode = dateNodes.find((n) => n.stableKey === "date:as_date_partial:fact");
    expect(fullDateNode?.properties.isoDate).toBe("2025-04-10");
    expect(Object.hasOwn(partialDateNode!.properties, "isoDate")).toBe(false);

    const occurrenceNodes = await transport.findNodesByLabel(workspaceId, "Occurrence");
    const fullOcc = occurrenceNodes.find((n) => n.stableKey === "occurrence:occ_payment_1");
    const partialOcc = occurrenceNodes.find((n) => n.stableKey === "occurrence:occ_partial_1");
    expect(fullOcc?.properties.isoDate).toBe("2025-06-20");
    expect(fullOcc?.properties.numericAmount).toBe(125000);
    expect(Object.hasOwn(partialOcc!.properties, "isoDate")).toBe(false);
    expect(Object.hasOwn(partialOcc!.properties, "numericAmount")).toBe(false);

    const assertionNodes = await transport.findNodesByLabel(workspaceId, "Assertion");
    const dateAssertion = assertionNodes.find((n) => n.properties.assertionId === "as_date_full");
    const partialDateAssertion = assertionNodes.find((n) => n.properties.assertionId === "as_date_partial");
    const amountAssertion = assertionNodes.find((n) => n.properties.assertionId === "as_amount_1");
    const textAssertion = assertionNodes.find((n) => n.properties.assertionId === "as_desc_text");
    const occAssertion = assertionNodes.find((n) => n.properties.assertionId === "as_occ_payment");
    expect(dateAssertion?.properties.isoDate).toBe("2025-04-10");
    expect(Object.hasOwn(dateAssertion!.properties, "numericAmount")).toBe(false);
    expect(Object.hasOwn(partialDateAssertion!.properties, "isoDate")).toBe(false);
    expect(amountAssertion?.properties.numericAmount).toBe(42500);
    expect(Object.hasOwn(amountAssertion!.properties, "isoDate")).toBe(false);
    expect(Object.hasOwn(textAssertion!.properties, "isoDate")).toBe(false);
    expect(Object.hasOwn(textAssertion!.properties, "numericAmount")).toBe(false);
    expect(occAssertion?.properties.isoDate).toBe("2025-06-20");
    expect(occAssertion?.properties.numericAmount).toBe(125000);

    const passages = await transport.findNodesByLabel(workspaceId, "Passage");
    const blindspots = passages.filter((p) => p.properties.blindspotKind === COUNTY_NA_BLINDSPOT_KIND);
    expect(blindspots).toHaveLength(1);
    expect(blindspots[0]?.properties.evidenceId).toBe("ev_c7_csv");
    expect(blindspots[0]?.properties.passageIndex).toBe(1);
    for (const nonBlindspot of passages.filter((p) => p !== blindspots[0])) {
      expect(Object.hasOwn(nonBlindspot.properties, "blindspotKind")).toBe(false);
    }

    for (const label of ["Date", "Assertion", "Occurrence", "Passage"]) {
      for (const node of await transport.findNodesByLabel(workspaceId, label)) {
        for (const [key, value] of Object.entries(node.properties)) {
          expect(value, `${label}.${key} must not be null/undefined`).not.toBeNull();
          expect(value, `${label}.${key} must not be undefined`).not.toBeUndefined();
          if (typeof value === "number") {
            expect(Number.isFinite(value), `${label}.${key} must be finite`).toBe(true);
          }
        }
      }
    }
  });
});

describe("C7 indexed county-na-blindspots and pre-upgrade fallback", () => {
  it("queries Passage via blindspotKind equality index with zero Passage locatorKind scans and matches legacy fallback", async () => {
    const { blobStore, derivativeStore } = makeStores("cestus-c7-blindspot-");
    const ledger = new InMemoryEventLedger();
    await seedSourceAndSchema(ledger);
    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_roster_1",
      counties: ["Seminole", "N/A", "Brevard", "n/a", "Orange"]
    });
    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_roster_clean",
      counties: ["Seminole", "Orange"]
    });

    const transport = new InMemoryHelixGraphTransport();
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const observedQueries: string[] = [];
    const spyingClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        observedQueries.push(batch.toQueryJson());
        return transport.executeRead<R>(batch);
      }
    };
    const makeScope = (client: HelixReadClient, evidenceIds?: readonly string[]): InvestigativeReadScope => ({
      client,
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      blobStore,
      derivativeStore,
      authorizeLocalRead: () => {},
      ...(evidenceIds === undefined ? {} : { evidenceIds })
    });

    const indexedResult = await findInvestigativeGaps(makeScope(spyingClient, ["ev_roster_1", "ev_roster_clean"]), {
      kind: "county-na-blindspots"
    });
    expect(indexedResult.gaps).toHaveLength(2);
    expect(indexedResult.gaps.map((g) => g.stableKey)).toEqual([
      "passage:ev_roster_1:parse_ev_roster_1:1",
      "passage:ev_roster_1:parse_ev_roster_1:3"
    ]);
    const gapQueries = observedQueries.filter((q) => q.includes(`"documentaryGaps"`));
    expect(gapQueries.length).toBeGreaterThan(0);
    for (const q of gapQueries) {
      expect(q).toContain(`"property":"blindspotKind"`);
      expect(q).toContain(`"string":"${COUNTY_NA_BLINDSPOT_KIND}"`);
      expect(q).not.toContain(`"locatorKind"`);
    }

    observedQueries.length = 0;
    const emptyIndexedResult = await findInvestigativeGaps(makeScope(spyingClient, ["ev_roster_clean"]), {
      kind: "county-na-blindspots"
    });
    expect(emptyIndexedResult.gaps).toEqual([]);
    const emptyGapQueries = observedQueries.filter((q) => q.includes(`"documentaryGaps"`));
    expect(emptyGapQueries).toHaveLength(1);
    expect(emptyGapQueries[0]).toContain(`"property":"blindspotKind"`);
    expect(emptyGapQueries[0]).not.toContain(`"locatorKind"`);

    const legacyClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        const result = await transport.executeRead<Record<string, unknown>>(batch);
        if (json.includes(investigativeProjectionLabel) && Array.isArray(result.marker)) {
          return {
            marker: result.marker.map((row) => {
              const copy = { ...(row as Record<string, unknown>) };
              delete copy.structuredPropertiesVersion;
              return copy;
            })
          } as R;
        }
        return result as R;
      }
    };
    const legacyResult = await findInvestigativeGaps(makeScope(legacyClient, ["ev_roster_1", "ev_roster_clean"]), {
      kind: "county-na-blindspots"
    });
    expect(legacyResult).toEqual(indexedResult);

    const indexMissingQueries: string[] = [];
    const indexNotFoundFallbackClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        indexMissingQueries.push(json);
        if (json.includes(`"property":"blindspotKind"`)) {
          throw new HelixRangeIndexError("index_not_found", "index_not_found");
        }
        return transport.executeRead<R>(batch);
      }
    };
    const fallbackResult = await findInvestigativeGaps(
      makeScope(indexNotFoundFallbackClient, ["ev_roster_1", "ev_roster_clean"]),
      { kind: "county-na-blindspots" }
    );
    expect(fallbackResult).toEqual(indexedResult);
    expect(indexMissingQueries.some((q) => q.includes(`"property":"blindspotKind"`))).toBe(true);
    expect(indexMissingQueries.some((q) => q.includes(`"property":"locatorKind"`))).toBe(true);
  });
});

describe("C7 range-backed date-window and top-amount queries with keyset pagination and C4 quarantine drop", () => {
  it("paginates Date, Assertion, and Occurrence range queries via [property, $id asc] keyset cursors and respects C4 quarantine drops", async () => {
    const { blobStore, derivativeStore } = makeStores("cestus-c7-range-queries-");
    const ledger = new InMemoryEventLedger();
    await seedSourceAndSchema(ledger);

    const docA = await ingestTextDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_doc_a",
      passages: [
        "Invoice paid 50000 on 2025-02-10.",
        "Follow-up payment 50000 on 2025-02-10.",
        "Grant award 250000 on 2025-04-01."
      ]
    });
    const docB = await ingestTextDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_doc_b",
      passages: [
        "Quarterly fee 15000 on 2025-01-15.",
        "Quarantined payment 999999 on 2025-03-05."
      ]
    });
    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_doc_c_csv",
      counties: ["N/A"]
    });

    await acceptProposal(ledger, {
      assertionId: "as_d_jan",
      workspaceId,
      kind: "fact",
      predicate: "date",
      value: { type: "date", value: "2025-01-15" },
      evidence: [docB.citations[0]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_d_feb1",
      workspaceId,
      kind: "fact",
      predicate: "date",
      value: { type: "date", value: "2025-02-10" },
      evidence: [docA.citations[0]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_d_feb2",
      workspaceId,
      kind: "fact",
      predicate: "date",
      value: { type: "date", value: "2025-02-10" },
      evidence: [docA.citations[1]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_d_apr",
      workspaceId,
      kind: "fact",
      predicate: "date",
      value: { type: "date", value: "2025-04-01" },
      evidence: [docA.citations[2]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });

    await acceptProposal(ledger, {
      assertionId: "as_amt_15k",
      workspaceId,
      kind: "fact",
      predicate: "amount",
      value: { type: "number", value: 15000, unit: "USD" },
      evidence: [docB.citations[0]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_amt_50k_1",
      workspaceId,
      kind: "fact",
      predicate: "amount",
      value: { type: "number", value: 50000, unit: "USD" },
      evidence: [docA.citations[0]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_amt_50k_2",
      workspaceId,
      kind: "fact",
      predicate: "amount",
      value: { type: "number", value: 50000, unit: "USD" },
      evidence: [docA.citations[1]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_amt_250k",
      workspaceId,
      kind: "fact",
      predicate: "amount",
      value: { type: "number", value: 250000, unit: "USD" },
      evidence: [docA.citations[2]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });
    await acceptProposal(ledger, {
      assertionId: "as_occ_q",
      workspaceId,
      kind: "occurrence",
      predicate: "payment",
      value: { type: "string", value: "Quarantined payment" },
      occurrenceId: "occ_quarantine_target",
      occurredTime: { start: "2025-03-05", uncertain: false },
      attributes: [{ predicate: "amount", value: { type: "number", value: 999999, unit: "USD" } }],
      evidence: [docB.citations[1]!],
      schemaId: "investigation.v1",
      provenance: { kind: "manual" }
    });

    const transport = new InMemoryHelixGraphTransport();
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const observedAsts: string[] = [];
    const spyingClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        observedAsts.push(batch.toQueryJson());
        return transport.executeRead<R>(batch);
      }
    };
    const scope = (client: HelixReadClient = spyingClient, evidenceIds?: readonly string[]): InvestigativeReadScope => ({
      client,
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      blobStore,
      derivativeStore,
      authorizeLocalRead: () => {},
      ...(evidenceIds === undefined ? {} : { evidenceIds })
    });

    const datePage1 = await queryInvestigativeDateWindow(scope(), {
      label: "Date",
      fromIsoDate: "2025-01-01",
      toIsoDate: "2025-04-30",
      limit: 2
    });
    expect(datePage1.items.map((item) => item.isoDate)).toEqual(["2025-01-15", "2025-02-10"]);
    expect(datePage1.truncated).toBe(true);
    expect(datePage1.nextCursor).toBeDefined();

    const datePage2 = await queryInvestigativeDateWindow(scope(), {
      label: "Date",
      fromIsoDate: "2025-01-01",
      toIsoDate: "2025-04-30",
      after: datePage1.nextCursor,
      limit: 2
    });
    expect(datePage2.items.map((item) => item.isoDate)).toEqual(["2025-02-10", "2025-03-05"]);
    expect(datePage2.items[0]!.stableKey).not.toBe(datePage1.items[1]!.stableKey);
    expect(datePage2.truncated).toBe(true);

    const datePage3 = await queryInvestigativeDateWindow(scope(), {
      label: "Date",
      fromIsoDate: "2025-01-01",
      toIsoDate: "2025-04-30",
      after: datePage2.nextCursor,
      limit: 2
    });
    expect(datePage3.items.map((item) => item.isoDate)).toEqual(["2025-04-01"]);
    expect(datePage3.truncated).toBe(false);

    const rangeAsts = observedAsts.filter((q) => q.includes(`"rangeRows"`));
    expect(rangeAsts.length).toBeGreaterThanOrEqual(3);
    expect(rangeAsts[0]).toContain(`"order_by_multiple"`);
    expect(rangeAsts[0]).toContain(`["isoDate","asc"]`);
    expect(rangeAsts[0]).toContain(`["$id","asc"]`);

    const occWindow = await queryInvestigativeDateWindow(scope(), {
      label: "Occurrence",
      fromIsoDate: "2025-03-01",
      toIsoDate: "2025-03-31",
      limit: 10
    });
    expect(occWindow.items).toHaveLength(1);
    expect(occWindow.items[0]?.stableKey).toBe("occurrence:occ_quarantine_target");
    expect(occWindow.items[0]?.isoDate).toBe("2025-03-05");

    const topPage1 = await queryInvestigativeTopAmounts(scope(), { limit: 2 });
    expect(topPage1.items.map((item) => item.numericAmount)).toEqual([999999, 250000]);
    expect(topPage1.truncated).toBe(true);
    expect(topPage1.nextCursor).toBeDefined();

    const topPage2 = await queryInvestigativeTopAmounts(scope(), { after: topPage1.nextCursor, limit: 2 });
    expect(topPage2.items.map((item) => item.numericAmount)).toEqual([50000, 50000]);
    expect(topPage2.items[0]!.assertionId).not.toBe(topPage2.items[1]!.assertionId);
    expect(topPage2.truncated).toBe(true);

    const topPage3 = await queryInvestigativeTopAmounts(scope(), { after: topPage2.nextCursor, limit: 2 });
    expect(topPage3.items.map((item) => item.numericAmount)).toEqual([15000]);
    expect(topPage3.truncated).toBe(false);

    const amountAst = observedAsts.find((q) => q.includes(`"numericAmount"`) && q.includes(`"order_by_multiple"`));
    expect(amountAst).toBeDefined();
    expect(amountAst).toContain(`"is_not_null"`);
    expect(amountAst).toContain(`["numericAmount","desc"]`);
    expect(amountAst).toContain(`["$id","asc"]`);

    const unboundedFallbackClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes(`"order_by_multiple"`)) {
          throw new HelixRangeIndexError("index_not_found", "index_not_found");
        }
        return transport.executeRead<R>(batch);
      }
    };
    const fallbackTop = await queryInvestigativeTopAmounts(scope(unboundedFallbackClient), { limit: 2 });
    expect(fallbackTop.items.map((i) => ({ id: i.assertionId, amount: i.numericAmount }))).toEqual(
      topPage1.items.map((i) => ({ id: i.assertionId, amount: i.numericAmount }))
    );

    const dropDatabaseSpy = vi.spyOn(transport, "dropDatabase");
    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "evidence_ev_doc_b",
      context: ctx("corr_quarantine_b"),
      payload: {
        evidenceId: "ev_doc_b",
        quarantineId: "quarantine_b",
        quarantinedBy: actor.id,
        reason: "Synthetic C7 quarantine test",
        lockLevel: "all"
      }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);
    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "evidence_ev_doc_c_csv",
      context: ctx("corr_quarantine_c"),
      payload: {
        evidenceId: "ev_doc_c_csv",
        quarantineId: "quarantine_c",
        quarantinedBy: actor.id,
        reason: "Synthetic C7 CSV quarantine test",
        lockLevel: "all"
      }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(dropDatabaseSpy).not.toHaveBeenCalled();

    const afterAmounts = await queryInvestigativeTopAmounts(scope(), { limit: 10 });
    expect(afterAmounts.items.map((i) => i.numericAmount)).toEqual([250000, 50000, 50000]);
    const afterOccs = await queryInvestigativeDateWindow(scope(), { label: "Occurrence", limit: 10 });
    expect(afterOccs.items).toEqual([]);
    const afterBlindspots = await findInvestigativeGaps(scope(), { kind: "county-na-blindspots" });
    expect(afterBlindspots.gaps).toEqual([]);
  });
});

describe("C7 bounded and paginated readOntologyWorkspaceFromHelix", () => {
  it("paginates passages via extractionId index without unbounded Passage label scans, supports summary mode, and pages per document", async () => {
    const { blobStore, derivativeStore } = makeStores("cestus-c7-workspace-page-");
    const ledger = new InMemoryEventLedger();
    await seedSourceAndSchema(ledger);

    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_big_a",
      counties: Array.from({ length: 120 }, (_, i) => (i % 40 === 0 ? "N/A" : `County_${i}`))
    });
    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_big_b",
      counties: Array.from({ length: 90 }, (_, i) => `County_B_${i}`)
    });

    const transport = new InMemoryHelixGraphTransport();
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const findLabelSpy = vi.spyOn(transport, "findNodesByLabel");
    const findPropPageSpy = vi.spyOn(transport, "findNodesByPropertyPage");

    const summary = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: workspaceId,
      ledger,
      includePassages: false
    });
    expect(summary.documents).toHaveLength(2);
    expect(summary.documents![0]!.passageCount).toBe(120);
    expect(summary.documents![0]!.passages).toEqual([]);
    expect(summary.documents![0]!.passagesTruncated).toBe(true);
    expect(summary.documents![1]!.passageCount).toBe(90);
    expect(summary.documents![1]!.passages).toEqual([]);
    expect(summary.passagesTruncated).toBe(true);
    expect(findPropPageSpy).not.toHaveBeenCalled();

    const capped = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: workspaceId,
      ledger,
      passagePageSize: 25,
      maxPassages: 60,
      maxPassagesPerDocument: 40
    });
    expect(capped.passagesTruncated).toBe(true);
    expect(capped.documents![0]!.passageCount).toBe(120);
    expect(capped.documents![0]!.passages).toHaveLength(40);
    expect(capped.documents![0]!.passagesTruncated).toBe(true);
    expect(capped.documents![1]!.passageCount).toBe(90);
    expect(capped.documents![1]!.passages).toHaveLength(20);
    expect(capped.documents![1]!.passagesTruncated).toBe(true);
    expect(findPropPageSpy).toHaveBeenCalledWith(
      workspaceId,
      "Passage",
      expect.objectContaining({ property: "extractionId", value: "parse_ev_big_a" })
    );

    const full = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: workspaceId,
      ledger,
      passagePageSize: 50,
      maxPassages: 500
    });
    expect(full.passagesTruncated).toBeUndefined();
    expect(full.documents![0]!.passages).toHaveLength(120);
    expect(full.documents![0]!.passagesTruncated).toBeUndefined();
    expect(full.documents![1]!.passages).toHaveLength(90);
    expect(full.documents![1]!.passagesTruncated).toBeUndefined();

    const directPassageLabelCalls = findLabelSpy.mock.calls.filter(
      ([, label]) => label === "Passage"
    );
    const propPageCallsForPassage = findPropPageSpy.mock.calls.filter(
      ([, label]) => label === "Passage"
    );
    expect(propPageCallsForPassage.length).toBeGreaterThan(0);
    expect(directPassageLabelCalls).toHaveLength(0);

    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      const page = await readDocumentPassagesFromHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        evidenceId: "ev_big_a",
        limit: 35,
        ...(cursor === undefined ? {} : { afterStableKey: cursor })
      });
      pages += 1;
      for (const p of page.passages) collected.push(`${p.extractionId}:${p.passageIndex}`);
      if (!page.truncated) {
        expect(page.nextCursor).toBeUndefined();
        break;
      }
      expect(page.nextCursor).toBeDefined();
      cursor = page.nextCursor;
    }
    expect(pages).toBe(4);
    expect(collected).toHaveLength(120);
    expect(new Set(collected).size).toBe(120);

    const cleanTransport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      transport: cleanTransport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });
    expect(
      await readOntologyWorkspaceFromHelix({
        transport: cleanTransport,
        databaseName: workspaceId,
        ledger,
        passagePageSize: 50,
        maxPassages: 500
      })
    ).toEqual(full);
  });

  it("never calls findNodesByLabel('Passage') over a transport implementing findNodesByPropertyPage", async () => {
    const { blobStore, derivativeStore } = makeStores("cestus-c7-no-label-scan-");
    const ledger = new InMemoryEventLedger();
    await seedSourceAndSchema(ledger);
    await ingestCsvDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_guard",
      counties: ["Seminole", "N/A", "Orange"]
    });
    const backing = new InMemoryHelixGraphTransport();
    await syncLedgerToHelix({ transport: backing, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const guardedTransport = new Proxy(backing, {
      get(target, prop, receiver) {
        if (prop === "findNodesByLabel") {
          return async (db: string, label: string): Promise<readonly StoredHelixNode[]> => {
            if (label === "Passage") {
              throw new Error("Unbounded Passage label scan is forbidden.");
            }
            return target.findNodesByLabel(db, label);
          };
        }
        return Reflect.get(target, prop, receiver);
      }
    });

    const dto = await readOntologyWorkspaceFromHelix({
      transport: guardedTransport,
      databaseName: workspaceId,
      ledger
    });
    expect(dto.documents).toHaveLength(1);
    expect(dto.documents![0]!.passages).toHaveLength(3);
  });
});
