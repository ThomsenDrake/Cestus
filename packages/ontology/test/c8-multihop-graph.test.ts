import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHelixGraphTransport,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { extractDocument } from "../../ingestion/src/extraction.js";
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
  assertHelixProjectionVersion,
  createCestusHelixWriter,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import {
  HELIX_IDENTIFIER_HUBS_VERSION,
  buildConflictSeedQueries,
  canonicalHubDisplayValue,
  extractIdentifierHubsFromTableCells,
  extractIdentifierHubsFromText,
  extractStructuredMetricsFromTableCells,
  identifierHubLabel,
  identifierHubStableKey,
  investigativeProjectionKey,
  investigativeProjectionLabel,
  linkedToHubEdgeLabel,
  normalizeIdentifierHubValue,
  normalizeMetricUnit,
  quantitativeFieldGroupForLabel,
  quoteMentionsIdentifierHub
} from "../src/helix-bridge.js";
import {
  findAdvisoryConflictSeeds,
  findInvestigativeConnectionPaths,
  type InvestigativeReadScope
} from "../src/helix-investigation.js";
import { ledgerWatermarkFromEvents } from "../src/helix-watermark.js";
import { investigationVocabulary, type KnowledgeCitation } from "../src/knowledge-contracts.js";
import { KnowledgeService } from "../src/knowledge-service.js";
import { SQLiteEventLedger } from "../src/sqlite-event-ledger.js";

const actor = { id: "actor_c8", kind: "human" as const, label: "Synthetic C8 Investigator" };
const workspaceId = "ws_c8_multihop";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function ctx(correlationId: string, occurredAt = "2026-12-23T00:00:00.000Z") {
  return {
    actor,
    occurredAt,
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

function makeStores(prefix = "cestus-c8-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return {
    dir,
    blobStore: new FileBlobStore(join(dir, "blobs")),
    derivativeStore: new FileBlobStore(join(dir, "derivatives"))
  };
}

const producerByCollection = new Map<string, { readonly agencyId: string; readonly name: string }>();

async function seedSchemaAndAgency(
  ledger: InMemoryEventLedger | SQLiteEventLedger,
  sourceCollectionId: string,
  agencyId: string,
  agencyName: string,
  includeSchema = false
) {
  producerByCollection.set(sourceCollectionId, { agencyId, name: agencyName });
  if (includeSchema) {
    await ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context: ctx("corr_schema"),
      payload: investigationVocabulary
    });
  }
  await ledger.append({
    type: "ingestion.source.registered",
    version: 1,
    streamId: `ingestion_source_${sourceCollectionId}`,
    context: ctx(`corr_source_${sourceCollectionId}`),
    payload: {
      sourceCollectionId,
      label: agencyName,
      producer: { agencyId, name: agencyName },
      mode: "read-only",
      adapter: { name: "local-filesystem", version: "1.0.0" },
      rootUri: `file:///synthetic/${sourceCollectionId}`,
      workspaceUri: "file:///synthetic/workspace"
    }
  } as AppendableKnowledgeEvent<"ingestion.source.registered">);
}

async function ingestTextDoc(input: {
  ledger: InMemoryEventLedger | SQLiteEventLedger;
  blobStore: FileBlobStore;
  derivativeStore: FileBlobStore;
  sourceCollectionId: string;
  importBatchId?: string;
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
  const importBatchId = input.importBatchId ?? `imp_${input.sourceCollectionId}`;
  const linkProducer = producerByCollection.get(input.sourceCollectionId);
  await input.ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_${input.sourceCollectionId}_${input.evidenceId}`,
    context: ctx(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: input.sourceCollectionId,
      importBatchId,
      evidenceId: input.evidenceId,
      contentHash: blob.contentHash,
      ...(linkProducer === undefined ? {} : { producer: linkProducer }),
      occurrenceIds: [`occ_${input.evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  const parsed = await input.ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: input.sourceCollectionId,
      importBatchId,
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: derivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-12-23T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

  const citationFor = (passageIndex: number, quote: string): KnowledgeCitation => ({
    workspaceId,
    evidenceId: input.evidenceId,
    sourceContentHash: blob.contentHash,
    extractionId: parseJobId,
    extractionContentHash: derivative.contentHash,
    locator: passages[passageIndex]!.locator,
    provenanceEventIds: [ingested.id, parsed.id],
    quote,
    passageIndex
  });

  return { contentHash: blob.contentHash, parseJobId, ingested, parsed, citationFor };
}

async function ingestCsvDoc(input: {
  ledger: InMemoryEventLedger | SQLiteEventLedger;
  blobStore: FileBlobStore;
  derivativeStore: FileBlobStore;
  sourceCollectionId: string;
  importBatchId?: string;
  evidenceId: string;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  rawSuffix?: string;
}) {
  const csvLines = [
    input.headers.join(","),
    ...input.rows.map((row) => row.join(",")),
    ...(input.rawSuffix === undefined ? [] : [input.rawSuffix])
  ];
  const fullText = csvLines.join("\n");
  const blob = await input.blobStore.put(Buffer.from(fullText, "utf8"));
  const parseJobId = `parse_${input.evidenceId}`;
  const passages: ExtractionArtifact["passages"] = input.rows.map((row, rowIndex) => {
    const cells = row
      .map((value, colIdx) => ({ column: colIdx + 1, header: input.headers[colIdx]!, value }))
      .filter((cell) => cell.value.trim().length > 0);
    return {
      locator: {
        kind: "csv" as const,
        sheet: "Sheet1",
        headerRow: 1,
        columnStart: 1,
        columnEnd: input.headers.length,
        headers: [...input.headers],
        row: rowIndex + 2,
        omittedColumns: [],
        cells
      },
      text: cells.map((cell) => `${cell.header}: ${cell.value}`).join(" | ")
    };
  });
  const artifact = extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: parseJobId,
    evidenceId: input.evidenceId,
    sourceContentHash: blob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "csv",
    text: fullText,
    tableHeaders: [
      {
        sheet: "Sheet1",
        headerRow: 1,
        columnStart: 1,
        columnEnd: input.headers.length,
        headers: [...input.headers],
        incompleteRows: false
      }
    ],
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
  const importBatchId = input.importBatchId ?? `imp_${input.sourceCollectionId}`;
  const linkProducer = producerByCollection.get(input.sourceCollectionId);
  await input.ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_${input.sourceCollectionId}_${input.evidenceId}`,
    context: ctx(`corr_link_${input.evidenceId}`),
    payload: {
      sourceCollectionId: input.sourceCollectionId,
      importBatchId,
      evidenceId: input.evidenceId,
      contentHash: blob.contentHash,
      ...(linkProducer === undefined ? {} : { producer: linkProducer }),
      occurrenceIds: [`occ_${input.evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  const parsed = await input.ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${input.evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: input.sourceCollectionId,
      importBatchId,
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: derivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-12-23T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

  return { contentHash: blob.contentHash, parseJobId, ingested, parsed };
}

function makeScope(input: {
  client: HelixReadClient;
  databaseName: string;
  ledger: InMemoryEventLedger | SQLiteEventLedger;
  blobStore: FileBlobStore;
  derivativeStore: FileBlobStore;
  evidenceIds?: readonly string[];
  includeRedactionRequiredEvidence?: boolean;
}): InvestigativeReadScope {
  return {
    client: input.client,
    databaseName: input.databaseName,
    workspaceId,
    readEvents: () => input.ledger.readAll(),
    blobStore: input.blobStore,
    derivativeStore: input.derivativeStore,
    ...(input.evidenceIds === undefined ? {} : { evidenceIds: input.evidenceIds }),
    ...(input.includeRedactionRequiredEvidence === undefined
      ? {}
      : { includeRedactionRequiredEvidence: input.includeRedactionRequiredEvidence }),
    authorizeLocalRead: () => {}
  };
}

describe("Phase 2 C8: canonical IdentifierHub nodes, multi-hop connection paths, and advisory conflict seeds", () => {
  it("deterministically normalizes and extracts hubs across contract, vendor/EIN, agency, facility/address, and PRR domains without promoting hubs into accepted ontology entities", async () => {
    expect(normalizeIdentifierHubValue("contract", "Contract No. CTR-2025-0412")).toBe("ctr-2025-0412");
    expect(normalizeIdentifierHubValue("contract", "CTR/2025/0412")).toBe("ctr-2025-0412");
    expect(normalizeIdentifierHubValue("contract", "PO-9981")).toBe("po-9981");
    expect(normalizeIdentifierHubValue("vendor", "EIN 12-3456789")).toBe("ein:12-3456789");
    expect(normalizeIdentifierHubValue("vendor", "123456789")).toBe("ein:12-3456789");
    expect(normalizeIdentifierHubValue("address", "1200 North Main Street, Suite 400")).toBe("1200 n main st ste 400");
    expect(normalizeIdentifierHubValue("address", "1200 N Main St Ste 400")).toBe("1200 n main st ste 400");
    expect(normalizeIdentifierHubValue("prr", "PRR 2025/0084")).toBe("prr-2025-0084");
    expect(normalizeIdentifierHubValue("prr", "PRR-2025-0084")).toBe("prr-2025-0084");

    const textHubs = extractIdentifierHubsFromText(
      "Amendment under Contract CTR-2025-0412 (PO-9981) for vendor VID-771 (EIN 12-3456789) at FAC-042 tracked in PRR-2025-0084."
    );
    expect(textHubs.map((hub) => hub.stableKey)).toEqual([
      "hub:contract:ctr-2025-0412",
      "hub:contract:po-9981",
      "hub:facility:fac-042",
      "hub:prr:prr-2025-0084",
      "hub:vendor:ein:12-3456789",
      "hub:vendor:vid-771"
    ]);

    const cellHubs = extractIdentifierHubsFromTableCells([
      { header: "Contract Number", value: "CTR-2025-0412" },
      { header: "Vendor Name", value: "Acme Detention Corp." },
      { header: "Facility Address", value: "1200 North Main Street, Suite 400" },
      { header: "FOIA Tracking ID", value: "FOIA-2025-019" },
      { header: "Agency Name", value: "N/A" }
    ]);
    expect(cellHubs.map((hub) => hub.stableKey)).toEqual([
      "hub:address:1200 n main st ste 400",
      "hub:contract:ctr-2025-0412",
      "hub:prr:foia-2025-019",
      "hub:vendor:acme detention corp"
    ]);

    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores();
    const transport = new InMemoryHelixGraphTransport();
    await seedSchemaAndAgency(ledger, "src_a", "agency_a", "Alpha County Sheriff", true);
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_a",
      evidenceId: "ev_hub_1",
      passages: ["Contract CTR-2025-0412 awarded to VID-771 (EIN 12-3456789) at FAC-042 under PRR-2025-0084."]
    });
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const writer = createCestusHelixWriter(transport, workspaceId);
    const hubs = await writer.findNodesByLabel(identifierHubLabel);
    const hubKeys = hubs.map((node) => node.stableKey).sort();
    expect(hubKeys).toEqual([
      "hub:agency:alpha county sheriff",
      "hub:contract:ctr-2025-0412",
      "hub:facility:fac-042",
      "hub:prr:prr-2025-0084",
      "hub:vendor:ein:12-3456789",
      "hub:vendor:vid-771"
    ]);
    expect(hubs.every((node) => node.properties.derivedAdvisory === true)).toBe(true);

    const workspaceDto = await readOntologyWorkspaceFromHelix({ transport, databaseName: workspaceId, ledger });
    expect(workspaceDto.entities).toEqual([]);
    expect(workspaceDto.relationships).toEqual([]);

    const beforeRebuildHubs = hubs.map((n) => [n.stableKey, n.properties]).sort();
    const beforeRebuildEdges = (await writer.findEdgesByLabel(linkedToHubEdgeLabel))
      .map((e) => [e.stableKey, e.fromStableKey, e.toStableKey, e.properties])
      .sort();
    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });
    const afterRebuildHubs = (await writer.findNodesByLabel(identifierHubLabel))
      .map((n) => [n.stableKey, n.properties])
      .sort();
    const afterRebuildEdges = (await writer.findEdgesByLabel(linkedToHubEdgeLabel))
      .map((e) => [e.stableKey, e.fromStableKey, e.toStableKey, e.properties])
      .sort();
    expect(afterRebuildHubs).toEqual(beforeRebuildHubs);
    expect(afterRebuildEdges).toEqual(beforeRebuildEdges);
  });

  it("emits zero IdentifierHub or LINKED_TO_HUB leakage from quarantined, tombstoned, credential_risk, or credential-shaped documents", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores();
    const transport = new InMemoryHelixGraphTransport();
    await seedSchemaAndAgency(ledger, "src_sec", "agency_sec", "Security Test Agency", true);

    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sec",
      evidenceId: "ev_clean",
      passages: ["Contract CTR-CLEAN-100 tracked under PRR-2025-100."]
    });
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sec",
      evidenceId: "ev_quarantined",
      passages: ["Contract CTR-QUAR-200 tracked under PRR-2025-200."]
    });
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sec",
      evidenceId: "ev_tombstoned",
      passages: ["Contract CTR-TOMB-300 tracked under PRR-2025-300."]
    });
    const credTagDoc = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sec",
      evidenceId: "ev_cred_tag",
      passages: ["Contract CTR-CREDTAG-400 tracked under PRR-2025-400."]
    });
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sec",
      evidenceId: "ev_cred_text",
      passages: ["Contract CTR-CREDTEXT-500 with Authorization: Bearer fixture-authorization-value."]
    });

    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "evidence_ev_quarantined",
      context: ctx("corr_q"),
      payload: {
        evidenceId: "ev_quarantined",
        quarantineId: "quarantine_sec_1",
        quarantinedBy: actor.id,
        reason: "Synthetic quarantine test.",
        lockLevel: "all"
      }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);
    await ledger.append({
      type: "evidence.tombstoned",
      version: 1,
      streamId: "evidence_ev_tombstoned",
      context: ctx("corr_t"),
      payload: {
        evidenceId: "ev_tombstoned",
        tombstoneId: "tombstone_sec_1",
        tombstonedBy: actor.id,
        reason: "Synthetic tombstone test."
      }
    } as AppendableKnowledgeEvent<"evidence.tombstoned">);
    await ledger.append({
      type: "evidence.governance.classified",
      version: 1,
      streamId: "evidence_ev_cred_tag",
      context: { ...ctx("corr_cr"), causationId: credTagDoc.ingested.id },
      payload: {
        evidenceId: "ev_cred_tag",
        evidenceEventId: credTagDoc.ingested.id,
        contentHash: credTagDoc.contentHash,
        policy: { policyId: "gov_policy_default", version: "1.0.0" },
        classifier: { kind: "human", actorId: actor.id, label: actor.label },
        tags: [{ tag: "credential_risk", confidence: 0.99, rationale: "Tagged credential_risk in synthetic test." }]
      }
    } as AppendableKnowledgeEvent<"evidence.governance.classified">);

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const writer = createCestusHelixWriter(transport, workspaceId);
    const hubKeys = (await writer.findNodesByLabel(identifierHubLabel)).map((n) => n.stableKey).sort();
    expect(hubKeys).toEqual([
      "hub:agency:security test agency",
      "hub:contract:ctr-clean-100",
      "hub:prr:prr-2025-100"
    ]);
    const hubEdges = await writer.findEdgesByLabel(linkedToHubEdgeLabel);
    expect(
      hubEdges.some((edge) =>
        ["ev_quarantined", "ev_tombstoned", "ev_cred_tag", "ev_cred_text"].includes(String(edge.properties.evidenceId ?? ""))
      )
    ).toBe(false);
  });

  it("cleans up LINKED_TO_HUB edges and prunes orphaned IdentifierHubs on C4 targeted quarantine/tombstone/credential_risk drop, failing closed to full rebuild on residual references", async () => {
    const { dir, blobStore, derivativeStore } = makeStores("cestus-c8-c4-");
    const ledger = new SQLiteEventLedger(join(dir, "ledger.sqlite"));
    const transport = new InMemoryHelixGraphTransport();
    const dropDbSpy = vi.spyOn(transport, "dropDatabase");

    await seedSchemaAndAgency(ledger, "src_c4", "agency_c4", "C4 County Agency", true);
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_c4",
      evidenceId: "ev_keep",
      passages: ["Shared Contract CTR-SHARED-100 and exclusive Contract CTR-KEEP-101."]
    });
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_c4",
      evidenceId: "ev_drop_q",
      passages: ["Shared Contract CTR-SHARED-100 and exclusive Contract CTR-DROPQ-202."]
    });
    const dropCrDoc = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_c4",
      evidenceId: "ev_drop_cr",
      passages: ["Shared Contract CTR-SHARED-100 and exclusive Contract CTR-DROPCR-303."]
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    dropDbSpy.mockClear();

    const writer = createCestusHelixWriter(transport, workspaceId);
    expect((await writer.findNodesByLabel(identifierHubLabel)).map((n) => n.stableKey).sort()).toEqual([
      "hub:agency:c4 county agency",
      "hub:contract:ctr-dropcr-303",
      "hub:contract:ctr-dropq-202",
      "hub:contract:ctr-keep-101",
      "hub:contract:ctr-shared-100"
    ]);

    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "evidence_ev_drop_q",
      context: ctx("corr_q_drop"),
      payload: {
        evidenceId: "ev_drop_q",
        quarantineId: "quarantine_c4_1",
        quarantinedBy: actor.id,
        reason: "Targeted quarantine hub prune test.",
        lockLevel: "all"
      }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(dropDbSpy).not.toHaveBeenCalled();

    expect((await writer.findNodesByLabel(identifierHubLabel)).map((n) => n.stableKey).sort()).toEqual([
      "hub:agency:c4 county agency",
      "hub:contract:ctr-dropcr-303",
      "hub:contract:ctr-keep-101",
      "hub:contract:ctr-shared-100"
    ]);
    expect(
      (await writer.findEdgesByLabel(linkedToHubEdgeLabel)).some((e) => e.properties.evidenceId === "ev_drop_q")
    ).toBe(false);

    await ledger.append({
      type: "evidence.governance.classified",
      version: 1,
      streamId: "evidence_ev_drop_cr",
      context: { ...ctx("corr_cr_drop"), causationId: dropCrDoc.ingested.id },
      payload: {
        evidenceId: "ev_drop_cr",
        evidenceEventId: dropCrDoc.ingested.id,
        contentHash: dropCrDoc.contentHash,
        policy: { policyId: "gov_policy_default", version: "1.0.0" },
        classifier: { kind: "human", actorId: actor.id, label: actor.label },
        tags: [{ tag: "credential_risk", confidence: 0.95, rationale: "Late credential_risk tag." }]
      }
    } as AppendableKnowledgeEvent<"evidence.governance.classified">);

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(dropDbSpy).not.toHaveBeenCalled();
    expect((await writer.findNodesByLabel(identifierHubLabel)).map((n) => n.stableKey).sort()).toEqual([
      "hub:agency:c4 county agency",
      "hub:contract:ctr-keep-101",
      "hub:contract:ctr-shared-100"
    ]);
    expect(
      (await writer.findEdgesByLabel(linkedToHubEdgeLabel)).some((e) => e.properties.evidenceId === "ev_drop_cr")
    ).toBe(false);

    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_c4",
      evidenceId: "ev_residual",
      passages: ["Exclusive Contract CTR-RESID-404."]
    });
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    await ledger.append({
      type: "evidence.tombstoned",
      version: 1,
      streamId: "evidence_ev_residual",
      context: ctx("corr_resid_tomb"),
      payload: {
        evidenceId: "ev_residual",
        tombstoneId: "tombstone_c4_resid",
        tombstonedBy: actor.id,
        reason: "Fail-closed residual test."
      }
    } as AppendableKnowledgeEvent<"evidence.tombstoned">);

    const originalDropNodes = transport.dropNodesByProperty.bind(transport);
    const sabotageSpy = vi.spyOn(transport, "dropNodesByProperty").mockImplementation(async (db, filters) => {
      const withoutHubPrune = filters.filter((filter) => filter.label !== identifierHubLabel);
      if (withoutHubPrune.length > 0) {
        await originalDropNodes(db, withoutHubPrune);
      }
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(dropDbSpy).toHaveBeenCalledTimes(1);
    sabotageSpy.mockRestore();

    expect((await writer.findNodesByLabel(identifierHubLabel)).map((n) => n.stableKey).sort()).toEqual([
      "hub:agency:c4 county agency",
      "hub:contract:ctr-keep-101",
      "hub:contract:ctr-shared-100"
    ]);
  });

  it("discovers provenance-backed 2-4 hop cross-agency connection paths using bidirectional shortest_path and chunked $id hydration while routing around withheld evidence", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-paths-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_north", "agency_north", "North County Corrections", true);
    await seedSchemaAndAgency(ledger, "src_south", "agency_south", "South County Finance");
    await seedSchemaAndAgency(ledger, "src_west", "agency_west", "West State Auditor");

    const doc1 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_north",
      evidenceId: "ev_chain_1",
      passages: ["North County Corrections signed Contract CTR-CHAIN-01 with vendor VID-CHAIN-9."]
    });
    const doc2 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_south",
      evidenceId: "ev_chain_2",
      passages: ["South County Finance paid vendor VID-CHAIN-9 for facility FAC-CHAIN-77."]
    });
    const doc3 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_west",
      evidenceId: "ev_chain_3",
      passages: ["West State Auditor audited facility FAC-CHAIN-77 under PRR-2025-777."]
    });
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_south",
      evidenceId: "ev_shortcut_restricted",
      passages: ["Restricted link between Contract CTR-CHAIN-01 and facility FAC-CHAIN-77 and PRR-2025-777."]
    });
    await ledger.append({
      type: "evidence.redaction.applied",
      version: 1,
      streamId: "evidence_ev_shortcut_restricted",
      context: ctx("corr_redact_shortcut"),
      payload: {
        evidenceId: "ev_shortcut_restricted",
        redactionId: "redaction_shortcut_1",
        appliedBy: actor.id,
        redactedContentHash: doc3.contentHash,
        rationale: "Redaction required on shortcut document."
      }
    } as AppendableKnowledgeEvent<"evidence.redaction.applied">);

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const observedQueries: string[] = [];
    const spyingClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        observedQueries.push(batch.toQueryJson());
        return await transport.executeRead<R>(batch);
      }
    };
    const scope = makeScope({
      client: spyingClient,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const twoHop = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "node", label: "Document", stableKey: "doc:ev_chain_1" },
      target: { kind: "node", label: "Document", stableKey: "doc:ev_chain_2" },
      maxHops: 2
    });
    expect(observedQueries.some((q) => q.includes('"shortest_path"'))).toBe(true);
    expect(observedQueries.some((q) => q.includes('"$id"'))).toBe(true);
    expect(twoHop.paths.length).toBeGreaterThanOrEqual(1);
    expect(twoHop.paths[0]!.hopCount).toBe(2);
    expect(twoHop.paths[0]!.viaShortestPath).toBe(true);
    expect(twoHop.paths[0]!.hubKeys).toEqual(["hub:vendor:vid-chain-9"]);
    expect(twoHop.paths[0]!.agencies).toEqual(["North County Corrections", "South County Finance"]);
    expect(twoHop.paths[0]!.evidenceRefs.map((ref) => ref.evidenceId).sort()).toEqual(["ev_chain_1", "ev_chain_2"]);
    expect(twoHop.paths[0]!.evidenceRefs.map((ref) => ref.documentId).sort()).toEqual(["doc:ev_chain_1", "doc:ev_chain_2"]);
    expect(twoHop.paths[0]!.evidenceRefs.map((ref) => ref.contentHash).sort()).toEqual(
      [doc1.contentHash, doc2.contentHash].sort()
    );

    const fourHop = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "node", label: "Document", stableKey: "doc:ev_chain_1" },
      target: { kind: "node", label: "Document", stableKey: "doc:ev_chain_3" },
      minHops: 2,
      maxHops: 4
    });
    expect(fourHop.paths.length).toBeGreaterThanOrEqual(1);
    expect(fourHop.paths[0]!.hopCount).toBe(4);
    expect(fourHop.paths[0]!.hubKeys).toEqual(["hub:facility:fac-chain-77", "hub:vendor:vid-chain-9"]);
    expect(fourHop.paths[0]!.agencies).toEqual([
      "North County Corrections",
      "South County Finance",
      "West State Auditor"
    ]);
    expect(fourHop.paths.every((p) => p.evidenceRefs.every((r) => r.evidenceId !== "ev_shortcut_restricted"))).toBe(true);

    const blockedByMaxHops = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "node", label: "Document", stableKey: "doc:ev_chain_1" },
      target: { kind: "node", label: "Document", stableKey: "doc:ev_chain_3" },
      maxHops: 3
    });
    expect(blockedByMaxHops.paths).toEqual([]);

    const routedAroundRedacted = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "hub", hubKind: "contract", value: "CTR-CHAIN-01" },
      target: { kind: "hub", hubKind: "facility", value: "FAC-CHAIN-77" },
      maxHops: 4
    });
    expect(routedAroundRedacted.paths.length).toBeGreaterThanOrEqual(1);
    expect(routedAroundRedacted.paths[0]!.hopCount).toBe(4);
    expect(routedAroundRedacted.paths[0]!.viaShortestPath).toBe(false);
    expect(
      routedAroundRedacted.paths.every((p) =>
        p.evidenceRefs.every((r) => r.evidenceId !== "ev_shortcut_restricted")
      )
    ).toBe(true);

    const multiTargetThroughIntermediate = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "hub", hubKind: "contract", value: "CTR-CHAIN-01" },
      targetHubs: [
        { hubKind: "vendor", value: "VID-CHAIN-9" },
        { hubKind: "facility", value: "FAC-CHAIN-77" }
      ],
      maxHops: 4
    });
    const multiTargetKeys = new Set(multiTargetThroughIntermediate.paths.map((p) => p.target.stableKey));
    expect(multiTargetKeys.has("hub:vendor:vid-chain-9")).toBe(true);
    expect(multiTargetKeys.has("hub:facility:fac-chain-77")).toBe(true);
    expect(
      multiTargetThroughIntermediate.paths.every((p) =>
        p.evidenceRefs.every((r) => r.evidenceId !== "ev_shortcut_restricted")
      )
    ).toBe(true);

    const byTargetHubs = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "agency", producerAgencyId: "agency_north" },
      targetHubs: [{ hubKind: "vendor", value: "VID-CHAIN-9" }],
      maxHops: 3
    });
    expect(byTargetHubs.paths.length).toBeGreaterThanOrEqual(1);
    expect(byTargetHubs.paths[0]!.hopCount).toBe(3);
    expect(byTargetHubs.paths[0]!.source.stableKey).toBe("agency:agency_north");
    expect(byTargetHubs.paths[0]!.target.stableKey).toBe("hub:vendor:vid-chain-9");
  });

  it("deterministically mines cross-contentHash quantitative and date advisory conflict seeds without scanning all passages and builds specialist retrieval queries", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-conflicts-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_alpha", "agency_alpha", "Alpha Corrections", true);
    await seedSchemaAndAgency(ledger, "src_beta", "agency_beta", "Beta Comptroller");

    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_alpha",
      evidenceId: "ev_tbl_alpha",
      headers: ["Contract Number", "Facility ID", "Daily Rate", "Bed Count", "Effective Date"],
      rows: [
        ["CTR-CONF-100", "FAC-CONF-1", "$85.00", "120", "2025-01-15"],
        ["CTR-AGREE-200", "FAC-CONF-2", "$100.00", "50", "2025-02-01"],
        ["CTR-SAMEDOC-300", "FAC-CONF-3", "$50.00", "10", "2025-04-01"],
        ["CTR-SAMEDOC-300", "FAC-CONF-3", "$90.00", "25", "2025-05-01"],
        ["CTR-IDENTICAL-400", "FAC-CONF-4", "$100.00", "30", "2025-06-01"],
        ["CTR-IDENTICAL-400", "FAC-CONF-4", "$200.00", "30", "2025-06-01"]
      ]
    });

    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_beta",
      evidenceId: "ev_tbl_beta",
      headers: ["Contract Number", "Facility ID", "Daily Rate", "Bed Count", "Effective Date"],
      rows: [
        ["CTR-CONF-100", "FAC-CONF-1", "$120.00", "185", "2025-03-20"],
        ["CTR-AGREE-200", "FAC-CONF-2", "100", "50", "2025-02-01"],
        ["CTR-IDENTICAL-400", "FAC-CONF-4", "$100.00", "30", "2025-06-01"],
        ["CTR-IDENTICAL-400", "FAC-CONF-4", "$200.00", "30", "2025-06-01"]
      ]
    });

    const dupHeaders = ["Contract Number", "Total Amount"];
    const dupRows = [["CTR-DUP-500", "$50000"], ["CTR-DUP-500", "$99000"]];
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_alpha",
      evidenceId: "ev_dup_1",
      headers: dupHeaders,
      rows: dupRows
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_beta",
      evidenceId: "ev_dup_2",
      headers: dupHeaders,
      rows: dupRows
    });

    const docAssert1 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_alpha",
      evidenceId: "ev_as_1",
      passages: ["Under Contract CTR-AS-900 the total amount is $150,000 on 2025-01-10."]
    });
    const docAssert2 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_beta",
      evidenceId: "ev_as_2",
      passages: [
        "Under Contract CTR-AS-900 the total amount is $225,000 on 2025-04-10.",
        "Draft estimate under Contract CTR-AS-900 was $999,999."
      ]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_c_name",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_c900",
          entityType: "contract",
          value: { type: "string", value: "CTR-AS-900" },
          evidence: [docAssert1.citationFor(0, "CTR-AS-900")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_amt_1",
          workspaceId,
          kind: "fact",
          predicate: "amount",
          subjectMentionId: "m_c900",
          value: { type: "number", value: 150000, unit: "USD" },
          evidence: [docAssert1.citationFor(0, "Under Contract CTR-AS-900 the total amount is $150,000 on 2025-01-10.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_amt_2",
          workspaceId,
          kind: "fact",
          predicate: "amount",
          subjectMentionId: "m_c900",
          value: { type: "number", value: 225000, unit: "USD" },
          evidence: [docAssert2.citationFor(0, "Under Contract CTR-AS-900 the total amount is $225,000 on 2025-04-10.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_date_1",
          workspaceId,
          kind: "fact",
          predicate: "date",
          subjectMentionId: "m_c900",
          value: { type: "date", value: "2025-01-10" },
          evidence: [docAssert1.citationFor(0, "Under Contract CTR-AS-900 the total amount is $150,000 on 2025-01-10.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_date_2",
          workspaceId,
          kind: "fact",
          predicate: "date",
          subjectMentionId: "m_c900",
          value: { type: "date", value: "2025-04-10" },
          evidence: [docAssert2.citationFor(0, "Under Contract CTR-AS-900 the total amount is $225,000 on 2025-04-10.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_unaccepted_amt",
          workspaceId,
          kind: "fact",
          predicate: "amount",
          subjectMentionId: "m_c900",
          value: { type: "number", value: 999999, unit: "USD" },
          evidence: [docAssert2.citationFor(1, "Draft estimate under Contract CTR-AS-900 was $999,999.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const currentProposals = (await knowledgeService.read()).proposals;
    await decide({
      action: "review",
      reviews: ["as_c_name", "as_amt_1", "as_amt_2", "as_date_1", "as_date_2"].map((assertionId) => {
        const proposal = currentProposals.find((p) => p.assertionId === assertionId)!;
        return {
          assertionId,
          proposalEventId: proposal.proposalEventId,
          action: "accept",
          rationale: "Human verified."
        };
      })
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const executedQueries: string[] = [];
    const spyingClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        executedQueries.push(batch.toQueryJson());
        return await transport.executeRead<R>(batch);
      }
    };
    const scope = makeScope({
      client: spyingClient,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const contractSeeds = await findAdvisoryConflictSeeds(scope, {
      hubKinds: ["contract"],
      limit: 20
    });

    expect(executedQueries.some((q) => q.includes('"string":"Passage"'))).toBe(false);

    const seedById = new Map(contractSeeds.seeds.map((seed) => [seed.seedId, seed]));
    expect(seedById.has("seed:quantitative-divergence:hub:contract:ctr-conf-100:rate:usd/day")).toBe(true);
    expect(seedById.get("seed:quantitative-divergence:hub:contract:ctr-conf-100:rate:usd/day")!.values).toEqual([85, 120]);
    expect(seedById.get("seed:quantitative-divergence:hub:contract:ctr-conf-100:rate:usd/day")!.distinctDocumentCount).toBe(2);

    expect(seedById.has("seed:quantitative-divergence:hub:contract:ctr-conf-100:count:beds")).toBe(true);
    expect(seedById.get("seed:quantitative-divergence:hub:contract:ctr-conf-100:count:beds")!.values).toEqual([120, 185]);

    expect(seedById.has("seed:date-divergence:hub:contract:ctr-conf-100:start-date")).toBe(true);
    expect(seedById.get("seed:date-divergence:hub:contract:ctr-conf-100:start-date")!.values).toEqual([
      "2025-01-15",
      "2025-03-20"
    ]);

    expect(seedById.has("seed:quantitative-divergence:hub:contract:ctr-as-900:amount:usd")).toBe(true);
    expect(seedById.get("seed:quantitative-divergence:hub:contract:ctr-as-900:amount:usd")!.values).toEqual([
      150000,
      225000
    ]);
    expect(seedById.has("seed:date-divergence:hub:contract:ctr-as-900:date")).toBe(true);
    expect(seedById.get("seed:date-divergence:hub:contract:ctr-as-900:date")!.values).toEqual([
      "2025-01-10",
      "2025-04-10"
    ]);

    expect(contractSeeds.seeds.some((s) => s.hubKey === identifierHubStableKey("contract", "ctr-agree-200"))).toBe(false);
    expect(contractSeeds.seeds.some((s) => s.hubKey === identifierHubStableKey("contract", "ctr-samedoc-300"))).toBe(false);
    expect(contractSeeds.seeds.some((s) => s.hubKey === identifierHubStableKey("contract", "ctr-identical-400"))).toBe(false);
    expect(contractSeeds.seeds.some((s) => s.hubKey === identifierHubStableKey("contract", "ctr-dup-500"))).toBe(false);

    const page1 = await findAdvisoryConflictSeeds(scope, { hubKinds: ["contract"], limit: 2 });
    expect(page1.seeds).toHaveLength(2);
    expect(page1.totalCount).toBe(contractSeeds.totalCount);
    expect(page1.omittedCount).toBe(contractSeeds.totalCount - 2);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await findAdvisoryConflictSeeds(scope, {
      hubKinds: ["contract"],
      limit: 2,
      cursor: page1.nextCursor
    });
    expect(page2.seeds).toHaveLength(2);
    expect([...page1.seeds, ...page2.seeds].map((s) => s.seedId)).toEqual(
      contractSeeds.seeds.slice(0, 4).map((s) => s.seedId)
    );

    const retrievalQueries = buildConflictSeedQueries(contractSeeds.seeds);
    expect(retrievalQueries.length).toBeGreaterThanOrEqual(4);
    expect(retrievalQueries.some((q) => q.targetSpecialist === "contradiction-finder" && q.queryText.includes("CTR-AS-900"))).toBe(true);
    expect(retrievalQueries.some((q) => q.targetSpecialist === "timeline-builder" && q.queryText.includes("2025-01-15"))).toBe(true);
  });

  it("normalizes Number/Num./No./ID/# label variants without corrupting tokens and ignores metric headers as identifier hubs", () => {
    for (const phrase of [
      "Contract Number ABC-123",
      "Contract Num. ABC-123",
      "Contract No. ABC-123",
      "Contract ID: ABC-123",
      "Contract #ABC-123"
    ]) {
      expect(normalizeIdentifierHubValue("contract", phrase)).toBe("abc-123");
      const extracted = extractIdentifierHubsFromText(`Signed under ${phrase} for FY2025.`);
      expect(extracted.map((h) => h.stableKey)).toContain("hub:contract:abc-123");
    }

    for (const phrase of [
      "Vendor Number VND-707",
      "Vendor Num. VND-707",
      "Vendor No. VND-707",
      "Vendor ID: VND-707",
      "Vendor #VND-707"
    ]) {
      expect(normalizeIdentifierHubValue("vendor", phrase)).toBe("vnd-707");
      const extracted = extractIdentifierHubsFromText(`Issued to ${phrase} on file.`);
      expect(extracted.map((h) => h.stableKey)).toContain("hub:vendor:vnd-707");
    }

    for (const phrase of [
      "Public Records Request Number 2025-88",
      "Public Records Request Num. 2025-88",
      "Public Records Request No. 2025-88",
      "Public Records Request ID: 2025-88",
      "Public Records Request #2025-88"
    ]) {
      expect(normalizeIdentifierHubValue("prr", phrase)).toBe("2025-88");
      const extracted = extractIdentifierHubsFromText(`Logged as ${phrase} in tracker.`);
      expect(extracted.map((h) => h.stableKey)).toContain("hub:prr:2025-88");
    }

    const tableHubs = extractIdentifierHubsFromTableCells([
      { header: "Contract Number", value: "ABC-123" },
      { header: "Contract Rate", value: "$148.50" },
      { header: "Contract Amount", value: "$500,000" },
      { header: "Contract Date", value: "2025-05-01" },
      { header: "Vendor Payment", value: "$12,000" },
      { header: "Facility Bed Count", value: "250" },
      { header: "PRR Received Date", value: "2025-02-01" }
    ]);
    expect(tableHubs.map((h) => h.stableKey)).toEqual(["hub:contract:abc-123"]);
  });

  it("allows successive fact acceptances on a hub-backed entity to sync incrementally and match a clean rebuild", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-entity-sync-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_sync", "agency_sync", "Sync County", true);
    const doc1 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sync",
      evidenceId: "ev_sync_1",
      passages: ["Master agreement CTR-SYNC-123 executed with North Vendor."]
    });
    const doc2 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_sync",
      evidenceId: "ev_sync_2",
      passages: ["Payment schedule lists USD 150000 under CTR-SYNC-123."]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_sync_bind",
          workspaceId,
          kind: "entity",
          predicate: "name",
          value: { type: "string", value: "CTR-SYNC-123" },
          mentionId: "m_ctr_sync",
          entityType: "contract",
          evidence: [doc1.citationFor(0, "CTR-SYNC-123")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const bindProposal = (await knowledgeService.read()).proposals.find((p) => p.assertionId === "as_sync_bind")!;
    await decide({
      action: "review",
      reviews: [
        {
          assertionId: "as_sync_bind",
          proposalEventId: bindProposal.proposalEventId,
          action: "accept",
          rationale: "Accepted contract name."
        }
      ]
    });

    const firstSync = await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(firstSync.nodesInserted).toBeGreaterThan(0);

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_sync_pay",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_ctr_sync",
          predicate: "amount",
          value: { type: "number", value: 150000, unit: "USD" },
          evidence: [doc2.citationFor(0, "Payment schedule lists USD 150000 under CTR-SYNC-123.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const payProposal = (await knowledgeService.read()).proposals.find((p) => p.assertionId === "as_sync_pay")!;
    await decide({
      action: "review",
      reviews: [
        {
          assertionId: "as_sync_pay",
          proposalEventId: payProposal.proposalEventId,
          action: "accept",
          rationale: "Accepted contract payment."
        }
      ]
    });

    const secondSync = await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(secondSync.ledgerEventCount).toBe((await ledger.readAll()).length);

    const cleanTransport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      transport: cleanTransport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const incrementalHubs = (await transport.findNodesByLabel(workspaceId, identifierHubLabel))
      .map((n) => n.stableKey)
      .sort();
    const rebuiltHubs = (await cleanTransport.findNodesByLabel(workspaceId, identifierHubLabel))
      .map((n) => n.stableKey)
      .sort();
    expect(incrementalHubs).toEqual(rebuiltHubs);

    const incrementalLinks = (await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel))
      .map((e) => ({ stableKey: e.stableKey, sourceId: e.properties.sourceId, authorityId: e.properties.authorityId }))
      .sort((a, b) => a.stableKey.localeCompare(b.stableKey));
    const rebuiltLinks = (await cleanTransport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel))
      .map((e) => ({ stableKey: e.stableKey, sourceId: e.properties.sourceId, authorityId: e.properties.authorityId }))
      .sort((a, b) => a.stableKey.localeCompare(b.stableKey));
    expect(incrementalLinks).toEqual(rebuiltLinks);
  });

  it("requires explicit rebuild when upgrading a pre-C8 v3 watermarked projection with historical extractions", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-upgrade-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_upg", "agency_upg", "Upgrade Agency");
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_upg",
      evidenceId: "ev_upg_1",
      passages: ["Historical Contract CTR-UPG-100 with Vendor VND-UPG-1."]
    });
    const events = await ledger.readAll();
    const writer = createCestusHelixWriter(transport, workspaceId);
    await writer.appendNode({
      label: investigativeProjectionLabel,
      stableKey: "investigative:v3",
      provenance: { sourceId: workspaceId, sourceEventId: events[0]!.id, authorityId: events[0]!.id }
    });
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
    await writer.appendWatermark({
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      provenance: { sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }
    });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    await expect(
      syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore })
    ).rejects.toThrow("explicit ledger rebuild");
    await expect(
      findInvestigativeConnectionPaths(scope, {
        source: { kind: "hub", hubKind: "contract", value: "CTR-UPG-100" },
        target: { kind: "hub", hubKind: "vendor", value: "VND-UPG-1" }
      })
    ).rejects.toThrow();
    await expect(findAdvisoryConflictSeeds(scope, { hubKinds: ["contract"] })).rejects.toThrow();

    await rebuildHelixFromLedger({ transport, databaseName: workspaceId, events, blobStore, derivativeStore });
    const marker = await transport.findNode(workspaceId, investigativeProjectionLabel, investigativeProjectionKey);
    expect(marker?.properties.identifierHubsVersion).toBe(HELIX_IDENTIFIER_HUBS_VERSION);

    const paths = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "hub", hubKind: "contract", value: "CTR-UPG-100" },
      target: { kind: "hub", hubKind: "vendor", value: "VND-UPG-1" }
    });
    expect(paths.paths.length).toBeGreaterThanOrEqual(1);
  });

  it("attributes citation-derived hub links to the specific citation mentioning the hub, separates multi-proposal occurrence links, and avoids comparing incompatible numeric units", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-prov-units-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_pu", "agency_pu", "Provenance Agency", true);
    const docAmount = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_pu_amount",
      passages: ["Billing Schedule Group invoice line shows amount USD 150000 without citing any purchase order."]
    });
    const docPo = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_pu_po",
      passages: ["Purchase order PO-CITE-77 authorizes this billing schedule."]
    });
    const docPerDiem = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_pu_perdiem",
      passages: ["Rate sheet lists 48 per diem under CTR-UNIT-1."]
    });
    const docTotalUsd = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_pu_usd",
      passages: ["Annual total is USD 150000 under CTR-UNIT-1."]
    });
    const docTotalEur = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_pu_eur",
      passages: ["Foreign schedule lists EUR 225000 under CTR-UNIT-1."]
    });
    const docOccA = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_occ_a",
      passages: ["Billing Schedule Group Disbursement A of USD 100 recorded under CTR-OCC-101 on 2025-05-01."]
    });
    const docOccB = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_occ_b",
      passages: ["Billing Schedule Group Disbursement B of USD 200 recorded under CTR-OCC-202 on 2025-05-01."]
    });
    const docOccA2 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_pu",
      evidenceId: "ev_occ_a2",
      passages: ["Billing Schedule Group Audit disbursement A records USD 100 under CTR-OCC-101 on 2025-05-01."]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_pu_entity",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_pu_bill",
          entityType: "organization",
          value: { type: "string", value: "Billing Schedule Group" },
          evidence: [docAmount.citationFor(0, "Billing Schedule Group")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_unit_entity",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_unit_ctr",
          entityType: "contract",
          value: { type: "string", value: "CTR-UNIT-1" },
          evidence: [docPerDiem.citationFor(0, "CTR-UNIT-1")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_multi_cite",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_pu_bill",
          predicate: "amount",
          value: { type: "number", value: 150000, unit: "USD" },
          evidence: [
            docAmount.citationFor(0, "Billing Schedule Group invoice line shows amount USD 150000 without citing any purchase order."),
            docPo.citationFor(0, "Purchase order PO-CITE-77 authorizes this billing schedule.")
          ],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_unit_perdiem",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_unit_ctr",
          predicate: "amount",
          value: { type: "number", value: 48, unit: "per diem" },
          evidence: [docPerDiem.citationFor(0, "Rate sheet lists 48 per diem under CTR-UNIT-1.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_unit_usd",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_unit_ctr",
          predicate: "amount",
          value: { type: "number", value: 150000, unit: "USD" },
          evidence: [docTotalUsd.citationFor(0, "Annual total is USD 150000 under CTR-UNIT-1.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_unit_eur",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_unit_ctr",
          predicate: "amount",
          value: { type: "number", value: 225000, unit: "EUR" },
          evidence: [docTotalEur.citationFor(0, "Foreign schedule lists EUR 225000 under CTR-UNIT-1.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_occ_a",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_shared_1",
          participants: [{ mentionId: "m_pu_bill", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "Disbursement A" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 100, unit: "USD" } }],
          evidence: [docOccA.citationFor(0, "Billing Schedule Group Disbursement A of USD 100 recorded under CTR-OCC-101 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_occ_b",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_shared_1",
          participants: [{ mentionId: "m_pu_bill", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "Disbursement B" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 200, unit: "USD" } }],
          evidence: [docOccB.citationFor(0, "Billing Schedule Group Disbursement B of USD 200 recorded under CTR-OCC-202 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_occ_a2",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_other_2",
          participants: [{ mentionId: "m_pu_bill", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "Audit disbursement A" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 100, unit: "USD" } }],
          evidence: [docOccA2.citationFor(0, "Billing Schedule Group Audit disbursement A records USD 100 under CTR-OCC-101 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });

    const proposals = (await knowledgeService.read()).proposals;
    await decide({
      action: "review",
      reviews: proposals.map((proposal) => ({
        assertionId: proposal.assertionId,
        proposalEventId: proposal.proposalEventId,
        action: "accept",
        rationale: "Accepted for provenance and unit checks."
      }))
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const hubLinks = await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel);
    const poAssertionLink = hubLinks.find(
      (edge) => edge.stableKey === "link:hub:assertion:as_multi_cite:hub:contract:po-cite-77"
    );
    expect(poAssertionLink).toBeDefined();
    expect(poAssertionLink?.properties.evidenceId).toBe("ev_pu_po");
    expect(poAssertionLink?.properties.sourceId).toBe("ev_pu_po");

    const occLinks = hubLinks
      .filter((edge) => edge.properties.occurrenceId === "occ_shared_1")
      .map((e) => e.stableKey);
    expect(occLinks).toContain("link:hub:occurrence:occ_shared_1:as_occ_a:hub:contract:ctr-occ-101");
    expect(occLinks).toContain("link:hub:occurrence:occ_shared_1:as_occ_b:hub:contract:ctr-occ-202");

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const unitSeeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "ctr-unit-1")]
    });
    expect(unitSeeds.seeds).toEqual([]);

    const occASeeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "ctr-occ-101")]
    });
    expect(occASeeds.seeds).toEqual([]);
  });
});

describe("C8 Devin Review regression coverage", () => {
  it("normalizes Contract Number ABC-123 to ABC-123 without corrupting the token (PR #162 Devin Review false-positive regression)", () => {
    const normalized = normalizeIdentifierHubValue("contract", "Contract Number ABC-123");
    expect(normalized).toBe("abc-123");
    expect(canonicalHubDisplayValue("contract", normalized)).toBe("ABC-123");
    expect(identifierHubStableKey("contract", normalized)).toBe("hub:contract:abc-123");

    const fromText = extractIdentifierHubsFromText("Executed under Contract Number ABC-123 for FY2025.");
    expect(fromText).toHaveLength(1);
    expect(fromText[0]).toMatchObject({
      hubKind: "contract",
      normalizedValue: "abc-123",
      displayValue: "ABC-123",
      stableKey: "hub:contract:abc-123"
    });

    const fromCell = extractIdentifierHubsFromTableCells([
      { header: "Contract Number", value: "ABC-123" }
    ]);
    expect(fromCell.map((hub) => hub.stableKey)).toEqual(["hub:contract:abc-123"]);
  });

  it("keeps entity and hub-link provenance stable across successive fact acceptances regardless of assertionId or evidenceId sort order", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-a-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_a", "agency_reg_a", "Regression Alpha Agency", true);
    const docZ = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_a",
      evidenceId: "ev_z_contract",
      passages: ["Master agreement CTR-SORT-42 executed with County."]
    });
    const docA = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_a",
      evidenceId: "ev_a_payment",
      passages: ["Schedule lists USD 250000 under CTR-SORT-42."]
    });
    const doc0 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_a",
      evidenceId: "ev_0_amend",
      passages: ["Amendment 1 confirms effective date 2025-07-01 for CTR-SORT-42."]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_z_bind",
          workspaceId,
          kind: "entity",
          predicate: "name",
          value: { type: "string", value: "CTR-SORT-42" },
          mentionId: "m_ctr_sort",
          entityType: "contract",
          evidence: [docZ.citationFor(0, "CTR-SORT-42")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const bindProposal = (await knowledgeService.read()).proposals.find((p) => p.assertionId === "as_z_bind")!;
    await decide({
      action: "review",
      reviews: [
        {
          assertionId: "as_z_bind",
          proposalEventId: bindProposal.proposalEventId,
          action: "accept",
          rationale: "Accepted contract name."
        }
      ]
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const initialEntityLinks = (await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel)).filter(
      (edge) => edge.properties.sourceKind === "entity"
    );
    expect(initialEntityLinks).toHaveLength(1);
    const initialAuthorityId = initialEntityLinks[0]!.properties.authorityId;
    expect(initialEntityLinks[0]!.properties.sourceId).toBe("ev_z_contract");

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_a_payment",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_ctr_sort",
          predicate: "amount",
          value: { type: "number", value: 250000, unit: "USD" },
          evidence: [docA.citationFor(0, "Schedule lists USD 250000 under CTR-SORT-42.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const payProposal = (await knowledgeService.read()).proposals.find((p) => p.assertionId === "as_a_payment")!;
    await decide({
      action: "review",
      reviews: [
        {
          assertionId: "as_a_payment",
          proposalEventId: payProposal.proposalEventId,
          action: "accept",
          rationale: "Accepted contract payment with earlier-sorting IDs."
        }
      ]
    });

    const sync2 = await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(sync2.ledgerEventCount).toBe((await ledger.readAll()).length);

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_0_date",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_ctr_sort",
          predicate: "date",
          value: { type: "date", value: "2025-07-01" },
          evidence: [doc0.citationFor(0, "Amendment 1 confirms effective date 2025-07-01 for CTR-SORT-42.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const dateProposal = (await knowledgeService.read()).proposals.find((p) => p.assertionId === "as_0_date")!;
    await decide({
      action: "review",
      reviews: [
        {
          assertionId: "as_0_date",
          proposalEventId: dateProposal.proposalEventId,
          action: "accept",
          rationale: "Accepted contract effective date with even earlier-sorting IDs."
        }
      ]
    });

    const sync3 = await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
    expect(sync3.ledgerEventCount).toBe((await ledger.readAll()).length);

    const updatedEntityLinks = (await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel)).filter(
      (edge) => edge.properties.sourceKind === "entity"
    );
    expect(updatedEntityLinks).toHaveLength(1);
    expect(updatedEntityLinks[0]!.properties.sourceId).toBe("ev_z_contract");
    expect(updatedEntityLinks[0]!.properties.authorityId).toBe(initialAuthorityId);

    const cleanTransport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      transport: cleanTransport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const incrementalLinks = (await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel))
      .map((edge) => ({
        stableKey: edge.stableKey,
        sourceId: edge.properties.sourceId,
        contentHash: edge.properties.contentHash,
        authorityId: edge.properties.authorityId
      }))
      .sort((left, right) => left.stableKey.localeCompare(right.stableKey));
    const rebuiltLinks = (await cleanTransport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel))
      .map((edge) => ({
        stableKey: edge.stableKey,
        sourceId: edge.properties.sourceId,
        contentHash: edge.properties.contentHash,
        authorityId: edge.properties.authorityId
      }))
      .sort((left, right) => left.stableKey.localeCompare(right.stableKey));
    expect(incrementalLinks).toEqual(rebuiltLinks);
  });

  it("fails closed on sync and C8 reads when upgrading a stale identifierHubsVersion v4 projection until rebuilt", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-b-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_b1", "agency_reg_b1", "Backfill Agency One");
    await seedSchemaAndAgency(ledger, "src_reg_b2", "agency_reg_b2", "Backfill Agency Two");
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_b1",
      evidenceId: "ev_bf_1",
      headers: ["Contract Number", "Vendor ID", "Daily Rate"],
      rows: [["CTR-BF-77", "VND-BF-77", "$90.00"]]
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_b2",
      evidenceId: "ev_bf_2",
      headers: ["Contract Number", "Vendor ID", "Daily Rate"],
      rows: [["CTR-BF-77", "VND-BF-77", "$140.00"]]
    });

    const events = await ledger.readAll();
    const writer = createCestusHelixWriter(transport, workspaceId);
    await writer.appendNode({
      label: investigativeProjectionLabel,
      stableKey: investigativeProjectionKey,
      provenance: { sourceId: workspaceId, sourceEventId: events[0]!.id, authorityId: events[0]!.id },
      properties: { identifierHubsVersion: HELIX_IDENTIFIER_HUBS_VERSION - 1 }
    });
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
    await writer.appendWatermark({
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      provenance: { sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }
    });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    await expect(assertHelixProjectionVersion(writer, revision)).rejects.toThrow("explicit ledger rebuild");
    await expect(
      syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore })
    ).rejects.toThrow("explicit ledger rebuild");
    await expect(
      findInvestigativeConnectionPaths(scope, {
        source: { kind: "hub", hubKind: "contract", value: "CTR-BF-77" },
        target: { kind: "hub", hubKind: "vendor", value: "VND-BF-77" }
      })
    ).rejects.toThrow("explicit ledger rebuild");
    await expect(findAdvisoryConflictSeeds(scope, { hubKinds: ["contract"] })).rejects.toThrow(
      "explicit ledger rebuild"
    );

    await rebuildHelixFromLedger({ transport, databaseName: workspaceId, events, blobStore, derivativeStore });
    await expect(assertHelixProjectionVersion(writer, revision)).resolves.toBeUndefined();

    const marker = await transport.findNode(workspaceId, investigativeProjectionLabel, investigativeProjectionKey);
    expect(marker?.properties.identifierHubsVersion).toBe(HELIX_IDENTIFIER_HUBS_VERSION);

    const paths = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "hub", hubKind: "contract", value: "CTR-BF-77" },
      target: { kind: "hub", hubKind: "vendor", value: "VND-BF-77" }
    });
    expect(paths.paths.length).toBeGreaterThanOrEqual(1);

    const seeds = await findAdvisoryConflictSeeds(scope, { hubKinds: ["contract"] });
    expect(seeds.seeds.some((seed) => seed.hubKey === "hub:contract:ctr-bf-77" && seed.values.join(",") === "90,140")).toBe(
      true
    );
  });

  it("excludes rate, amount, date, status, description, notes, and geo-attribute table columns from IdentifierHub extraction across contract, vendor, agency, facility, and PRR headers", async () => {
    const hubs = extractIdentifierHubsFromTableCells([
      { header: "Contract Rate", value: "$125.00" },
      { header: "Contract Amount", value: "$450,000" },
      { header: "Contract Cost", value: "$90,000" },
      { header: "Contract Fee", value: "$2,500" },
      { header: "Contract Total", value: "$500,000" },
      { header: "Contract Date", value: "2025-03-01" },
      { header: "Contract Status", value: "Active" },
      { header: "Contract Type", value: "Fixed Price" },
      { header: "Contract Description", value: "Detention transportation services" },
      { header: "Contract Notes", value: "Renewed under option year 2" },
      { header: "Contract Year", value: "2025" },
      { header: "Contract Ceiling", value: "$1,000,000" },
      { header: "Vendor Status", value: "Approved" },
      { header: "Vendor Type", value: "Corporation" },
      { header: "Vendor Description", value: "Food services supplier" },
      { header: "Vendor Notes", value: "Verified 2025" },
      { header: "Vendor City", value: "Phoenix" },
      { header: "Vendor State", value: "AZ" },
      { header: "Vendor Email", value: "billing@example.test" },
      { header: "Vendor Phone", value: "555-0100" },
      { header: "Agency Status", value: "Active" },
      { header: "Agency Type", value: "County" },
      { header: "Agency Notes", value: "Primary records custodian" },
      { header: "Agency State", value: "TX" },
      { header: "Facility Status", value: "Open" },
      { header: "Facility Type", value: "Detention" },
      { header: "Facility Notes", value: "Wing B renovated 2024" },
      { header: "Facility Description", value: "Medium security annex" },
      { header: "Facility Security Level", value: "Medium" },
      { header: "Facility State", value: "FL" },
      { header: "Facility City", value: "Orlando" },
      { header: "PRR Status", value: "Closed" },
      { header: "PRR Notes", value: "Produced 2025-04-01 batch" },
      { header: "Address Type", value: "Mailing" },
      { header: "Address Notes", value: "Suite 200 entrance" },
      { header: "Contract Number", value: "CTR-CLEAN-901" },
      { header: "Vendor Contract ID", value: "PO-CLEAN-902" },
      { header: "Contract Vendor", value: "Beacon Services LLC" },
      { header: "Contract Agency", value: "Central Corrections Bureau" },
      { header: "Contract Facility", value: "FAC-CLEAN-55" },
      { header: "Contract Address", value: "500 Oak Avenue" },
      { header: "State Agency", value: "Department of Detention Oversight" },
      { header: "FOIA Tracking Number", value: "FOIA-2025-333" }
    ]);

    expect(hubs.map((hub) => hub.stableKey)).toEqual([
      "hub:address:500 oak ave",
      "hub:agency:central corrections bureau",
      "hub:agency:department of detention oversight",
      "hub:contract:ctr-clean-901",
      "hub:contract:po-clean-902",
      "hub:facility:fac-clean-55",
      "hub:prr:foia-2025-333",
      "hub:vendor:beacon services llc"
    ]);

    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-c-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_c1", "agency_reg_c1", "Unrelated Alpha");
    await seedSchemaAndAgency(ledger, "src_reg_c2", "agency_reg_c2", "Unrelated Beta");
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_c1",
      evidenceId: "ev_unrel_1",
      headers: ["Contract Number", "Contract Rate", "Contract Status", "Contract Notes", "Vendor State"],
      rows: [["CTR-UNREL-1", "$125.00", "Active", "Standard terms", "TX"]]
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_c2",
      evidenceId: "ev_unrel_2",
      headers: ["Contract Number", "Contract Rate", "Contract Status", "Contract Notes", "Vendor State"],
      rows: [["CTR-UNREL-2", "$125.00", "Active", "Standard terms", "TX"]]
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });
    const connection = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "node", label: "Document", stableKey: "doc:ev_unrel_1" },
      target: { kind: "node", label: "Document", stableKey: "doc:ev_unrel_2" },
      maxHops: 4
    });
    expect(connection.paths).toEqual([]);
  });

  it("attributes proposal, entity-fact, and citation hub links to the exact supporting citation that mentions the identifier", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-d-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_d", "agency_reg_d", "Citation Attribution Agency", true);
    const docFirst = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_d",
      evidenceId: "ev_cite_first",
      passages: ["Summary ledger records payment of USD 75000 for detention services on 2025-06-15."]
    });
    const docSecond = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_d",
      evidenceId: "ev_cite_second",
      passages: [
        "Authorized facility at 742 Evergreen Terrace and 900 Harbor Boulevard under PO-SECOND-88 for CTR-ATTR-10."
      ]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_attr_ctr",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_attr_ctr",
          entityType: "contract",
          value: { type: "string", value: "CTR-ATTR-10" },
          evidence: [docSecond.citationFor(0, "CTR-ATTR-10")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_attr_addr_fact",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_attr_ctr",
          predicate: "address",
          value: { type: "string", value: "742 Evergreen Terrace" },
          evidence: [
            docFirst.citationFor(0, "Summary ledger records payment of USD 75000 for detention services on 2025-06-15."),
            docSecond.citationFor(
              0,
              "Authorized facility at 742 Evergreen Terrace and 900 Harbor Boulevard under PO-SECOND-88 for CTR-ATTR-10."
            )
          ],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_attr_occ",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_attr_1",
          participants: [{ mentionId: "m_attr_ctr", role: "contract" }],
          occurredTime: { start: "2025-06-15", uncertain: false },
          value: { type: "string", value: "Summary ledger records payment" },
          attributes: [
            { predicate: "amount", value: { type: "number", value: 75000, unit: "USD" } },
            { predicate: "address", value: { type: "string", value: "900 Harbor Boulevard" } }
          ],
          evidence: [
            docFirst.citationFor(0, "Summary ledger records payment of USD 75000 for detention services on 2025-06-15."),
            docSecond.citationFor(
              0,
              "Authorized facility at 742 Evergreen Terrace and 900 Harbor Boulevard under PO-SECOND-88 for CTR-ATTR-10."
            )
          ],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });

    const proposals = (await knowledgeService.read()).proposals;
    await decide({
      action: "review",
      reviews: proposals.map((proposal) => ({
        assertionId: proposal.assertionId,
        proposalEventId: proposal.proposalEventId,
        action: "accept",
        rationale: "Verified multi-citation attribution."
      }))
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const hubLinks = await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel);
    const addressEntityLink = hubLinks.find(
      (edge) =>
        edge.properties.sourceKind === "entity-fact" &&
        edge.properties.assertionId === "as_attr_addr_fact" &&
        edge.toStableKey === "hub:address:742 evergreen terrace"
    );
    expect(addressEntityLink).toBeDefined();
    expect(addressEntityLink?.properties.sourceId).toBe("ev_cite_second");
    expect(addressEntityLink?.properties.evidenceId).toBe("ev_cite_second");

    const harborOccLink = hubLinks.find(
      (edge) =>
        edge.properties.sourceKind === "occurrence" &&
        edge.properties.assertionId === "as_attr_occ" &&
        edge.toStableKey === "hub:address:900 harbor blvd"
    );
    expect(harborOccLink).toBeDefined();
    expect(harborOccLink?.properties.sourceId).toBe("ev_cite_second");
    expect(harborOccLink?.properties.evidenceId).toBe("ev_cite_second");

    const poOccLink = hubLinks.find(
      (edge) =>
        edge.properties.sourceKind === "occurrence" &&
        edge.properties.assertionId === "as_attr_occ" &&
        edge.toStableKey === "hub:contract:po-second-88"
    );
    expect(poOccLink).toBeDefined();
    expect(poOccLink?.properties.sourceId).toBe("ev_cite_second");

    const inheritedCtrLink = hubLinks.find(
      (edge) =>
        edge.properties.sourceKind === "occurrence" &&
        edge.properties.assertionId === "as_attr_occ" &&
        edge.toStableKey === "hub:contract:ctr-attr-10"
    );
    expect(inheritedCtrLink).toBeDefined();
    expect(inheritedCtrLink?.properties.sourceId).toBe("ev_cite_second");
  });

  it("isolates per-proposal evidence, metrics, and locators for shared occurrences in advisory conflict seeds", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-e-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_e1", "agency_reg_e1", "Occurrence Agency One", true);
    await seedSchemaAndAgency(ledger, "src_reg_e2", "agency_reg_e2", "Occurrence Agency Two");

    const docX1 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_e1",
      evidenceId: "ev_iso_x1",
      passages: ["Shared Payee Corp disbursement X1 paid USD 100 under CTR-ISO-100 on 2025-05-01."]
    });
    const docY1 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_e1",
      evidenceId: "ev_iso_y1",
      passages: ["Shared Payee Corp disbursement Y1 paid USD 200 under CTR-ISO-200 on 2025-05-01."]
    });
    const docX2 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_e2",
      evidenceId: "ev_iso_x2",
      passages: ["Shared Payee Corp audit X2 paid USD 175 under CTR-ISO-100 on 2025-05-01."]
    });
    const docY2 = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_e2",
      evidenceId: "ev_iso_y2",
      passages: ["Shared Payee Corp audit Y2 paid USD 200 under CTR-ISO-200 on 2025-05-01."]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_iso_payee",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_iso_payee",
          entityType: "organization",
          value: { type: "string", value: "Shared Payee Corp" },
          evidence: [docX1.citationFor(0, "Shared Payee Corp")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_iso_x1",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_shared_iso",
          participants: [{ mentionId: "m_iso_payee", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "disbursement X1" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 100, unit: "USD" } }],
          evidence: [docX1.citationFor(0, "Shared Payee Corp disbursement X1 paid USD 100 under CTR-ISO-100 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_iso_y1",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_shared_iso",
          participants: [{ mentionId: "m_iso_payee", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "disbursement Y1" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 200, unit: "USD" } }],
          evidence: [docY1.citationFor(0, "Shared Payee Corp disbursement Y1 paid USD 200 under CTR-ISO-200 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_iso_x2",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_audit_x2",
          participants: [{ mentionId: "m_iso_payee", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "audit X2" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 175, unit: "USD" } }],
          evidence: [docX2.citationFor(0, "Shared Payee Corp audit X2 paid USD 175 under CTR-ISO-100 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_iso_y2",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_audit_y2",
          participants: [{ mentionId: "m_iso_payee", role: "payee" }],
          occurredTime: { start: "2025-05-01", uncertain: false },
          value: { type: "string", value: "audit Y2" },
          attributes: [{ predicate: "amount", value: { type: "number", value: 200, unit: "USD" } }],
          evidence: [docY2.citationFor(0, "Shared Payee Corp audit Y2 paid USD 200 under CTR-ISO-200 on 2025-05-01.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });

    const proposals = (await knowledgeService.read()).proposals;
    await decide({
      action: "review",
      reviews: proposals.map((proposal) => ({
        assertionId: proposal.assertionId,
        proposalEventId: proposal.proposalEventId,
        action: "accept",
        rationale: "Accepted occurrence isolation fixtures."
      }))
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const ctr200Seeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "ctr-iso-200")]
    });
    expect(ctr200Seeds.seeds).toEqual([]);

    const ctr100Seeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "ctr-iso-100")]
    });
    expect(ctr100Seeds.seeds).toHaveLength(1);
    expect(ctr100Seeds.seeds[0]!.values).toEqual([100, 175]);
    expect(ctr100Seeds.seeds[0]!.evidenceRefs.every((ref) => ref.evidenceId !== "ev_iso_y1")).toBe(true);
    expect(ctr100Seeds.seeds[0]!.evidenceRefs.every((ref) => ref.assertionId !== "as_iso_y1")).toBe(true);
    expect(ctr100Seeds.seeds[0]!.evidenceRefs.every((ref) => ref.quote?.includes("CTR-ISO-100"))).toBe(true);
  });

  it("requires compatible normalized units before flagging quantitative divergence across proposals and tabular rows", async () => {
    expect(normalizeMetricUnit("USD/detainee/day")).toBe("usd/person/day");
    expect(normalizeMetricUnit("USD/day")).toBe("usd/day");
    expect(normalizeMetricUnit("CAD/day")).toBe("cad/day");
    expect(normalizeMetricUnit("AUD/day")).toBe("aud/day");
    expect(normalizeMetricUnit(undefined, "Annual Cost", "$")).toBe("usd/year");
    expect(normalizeMetricUnit(undefined, "Monthly Fee", "$")).toBe("usd/month");
    expect(normalizeMetricUnit(undefined, "Weekly Rate", "$")).toBe("usd/week");
    expect(normalizeMetricUnit(undefined, "Total Cost", "$")).toBe("usd");

    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-f-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_f1", "agency_reg_f1", "Units Agency One", true);
    await seedSchemaAndAgency(ledger, "src_reg_f2", "agency_reg_f2", "Units Agency Two");

    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_f1",
      evidenceId: "ev_u_annual_1",
      headers: ["Contract Number", "Annual Cost", "Monthly Fee", "Weekly Rate"],
      rows: [["CTR-UNIT-COMP-1", "$500,000", "$10,000", "$2,500"]]
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_f2",
      evidenceId: "ev_u_total_1",
      headers: ["Contract Number", "Total Cost", "Total Fee", "Daily Rate"],
      rows: [["CTR-UNIT-COMP-1", "$1,500,000", "$120,000", "$48.00"]]
    });

    const docCad = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_f1",
      evidenceId: "ev_u_cad",
      passages: ["Canadian schedule lists 90 CAD/day under CTR-UNIT-COMP-1."]
    });
    const docAud = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_f2",
      evidenceId: "ev_u_aud",
      passages: ["Australian schedule lists 110 AUD/day under CTR-UNIT-COMP-1."]
    });
    const docPerDetainee = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_f1",
      evidenceId: "ev_u_perdet",
      passages: ["Per-detainee schedule lists 85 USD/detainee/day under CTR-UNIT-COMP-1."]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_u_ctr",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_u_ctr",
          entityType: "contract",
          value: { type: "string", value: "CTR-UNIT-COMP-1" },
          evidence: [docCad.citationFor(0, "CTR-UNIT-COMP-1")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_u_cad",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_u_ctr",
          predicate: "amount",
          value: { type: "number", value: 90, unit: "CAD/day" },
          evidence: [docCad.citationFor(0, "Canadian schedule lists 90 CAD/day under CTR-UNIT-COMP-1.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_u_aud",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_u_ctr",
          predicate: "amount",
          value: { type: "number", value: 110, unit: "AUD/day" },
          evidence: [docAud.citationFor(0, "Australian schedule lists 110 AUD/day under CTR-UNIT-COMP-1.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_u_perdet",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_u_ctr",
          predicate: "amount",
          value: { type: "number", value: 85, unit: "USD/detainee/day" },
          evidence: [docPerDetainee.citationFor(0, "Per-detainee schedule lists 85 USD/detainee/day under CTR-UNIT-COMP-1.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });
    const proposals = (await knowledgeService.read()).proposals;
    await decide({
      action: "review",
      reviews: proposals.map((proposal) => ({
        assertionId: proposal.assertionId,
        proposalEventId: proposal.proposalEventId,
        action: "accept",
        rationale: "Accepted unit compatibility fixtures."
      }))
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const beforeCompatible = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "ctr-unit-comp-1")]
    });
    expect(beforeCompatible.seeds).toEqual([]);

    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_f2",
      evidenceId: "ev_u_annual_2",
      headers: ["Contract Number", "Annual Cost"],
      rows: [["CTR-UNIT-COMP-1", "$650,000"]]
    });
    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const afterCompatible = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "ctr-unit-comp-1")]
    });
    expect(afterCompatible.seeds).toHaveLength(1);
    expect(afterCompatible.seeds[0]!.unit).toBe("usd/year");
    expect(afterCompatible.seeds[0]!.values).toEqual([500000, 650000]);
  });

  it("continues multi-hop traversal past a matched target hub when it lies on the only permitted route to another requested target", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-reg-g-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_reg_g1", "agency_reg_g1", "Hop Agency North");
    await seedSchemaAndAgency(ledger, "src_reg_g2", "agency_reg_g2", "Hop Agency South");

    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_g1",
      evidenceId: "ev_hop_1",
      passages: ["Contract CTR-HOP-1 awarded to Vendor VID-HOP-2."]
    });
    await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_g2",
      evidenceId: "ev_hop_2",
      passages: ["Vendor VID-HOP-2 operates Facility FAC-HOP-3."]
    });
    const shortcutDoc = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_reg_g1",
      evidenceId: "ev_hop_withheld",
      passages: ["Direct draft linking CTR-HOP-1 to FAC-HOP-3."]
    });
    await ledger.append({
      type: "evidence.redaction.applied",
      version: 1,
      streamId: "evidence_ev_hop_withheld",
      context: ctx("corr_hop_redact"),
      payload: {
        evidenceId: "ev_hop_withheld",
        redactionId: "redaction_hop_1",
        appliedBy: actor.id,
        redactedContentHash: shortcutDoc.contentHash,
        rationale: "Protected draft shortcut"
      }
    } as AppendableKnowledgeEvent<"evidence.redaction.applied">);

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });
    const result = await findInvestigativeConnectionPaths(scope, {
      source: { kind: "hub", hubKind: "contract", value: "CTR-HOP-1" },
      targetHubs: [
        { hubKind: "vendor", value: "VID-HOP-2" },
        { hubKind: "facility", value: "FAC-HOP-3" }
      ],
      maxHops: 4
    });

    const vendorPaths = result.paths.filter((path) => path.target.stableKey === "hub:vendor:vid-hop-2");
    const facilityPaths = result.paths.filter((path) => path.target.stableKey === "hub:facility:fac-hop-3");
    expect(vendorPaths.length).toBeGreaterThanOrEqual(1);
    expect(vendorPaths[0]!.hopCount).toBe(2);
    expect(facilityPaths.length).toBeGreaterThanOrEqual(1);
    expect(facilityPaths[0]!.hopCount).toBe(4);
    expect(facilityPaths[0]!.hubKeys).toEqual([
      "hub:contract:ctr-hop-1",
      "hub:facility:fac-hop-3",
      "hub:vendor:vid-hop-2"
    ]);
    expect(result.paths.every((path) => path.evidenceRefs.every((ref) => ref.evidenceId !== "ev_hop_withheld"))).toBe(
      true
    );
  });

  it("handles PR #168 Devin Review edge cases: multi-citation metric grounding, complete-token identifier matching, periodic count units, hyphenated Tax-ID, and trailing # contract headers", async () => {
    expect(quoteMentionsIdentifierHub("contract", "po-123", "See PO-123-45 for details.")).toBe(false);
    expect(quoteMentionsIdentifierHub("contract", "po-123", "See PO-123/45 for details.")).toBe(false);
    expect(quoteMentionsIdentifierHub("contract", "po-123", "See PO-123_45 for details.")).toBe(false);
    expect(quoteMentionsIdentifierHub("contract", "po-123", "See X-PO-123 for details.")).toBe(false);
    expect(quoteMentionsIdentifierHub("contract", "po-123", "See PO-123.")).toBe(true);

    expect(
      extractIdentifierHubsFromTableCells([
        { header: "Vendor Tax-ID", value: "12-3456789" },
        { header: "Vendor Tax", value: "$400" },
        { header: "Contract Tax Amount", value: "$900" },
        { header: "Vendor Contract #", value: "CTR-HASH-55" },
        { header: "Agency PO #", value: "PO-HASH-66" }
      ]).map((hub) => hub.stableKey)
    ).toEqual([
      "hub:contract:ctr-hash-55",
      "hub:contract:po-hash-66",
      "hub:vendor:ein:12-3456789"
    ]);
    expect(extractIdentifierHubsFromText("Vendor Tax-ID: 12-3456789").map((hub) => hub.stableKey)).toEqual([
      "hub:vendor:ein:12-3456789"
    ]);

    expect(normalizeMetricUnit(undefined, "Annual Bed Count")).toBe("beds");
    expect(quantitativeFieldGroupForLabel("Annual Bed Count", "beds")).toBe("count");
    expect(normalizeMetricUnit(undefined, "Annual Inmate Count")).toBe("people");
    expect(quantitativeFieldGroupForLabel("Annual Inmate Count", "people")).toBe("count");

    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-devin-168-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_d168_1", "agency_d168_1", "Devin Audit One", true);
    await seedSchemaAndAgency(ledger, "src_d168_2", "agency_d168_2", "Devin Audit Two");

    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_1",
      evidenceId: "ev_d168_beds",
      headers: ["Facility ID", "Annual Bed Count"],
      rows: [["FAC-SNAP-1", "100"]]
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_2",
      evidenceId: "ev_d168_inmates",
      headers: ["Facility ID", "Annual Inmate Count"],
      rows: [["FAC-SNAP-1", "80"]]
    });

    const docLedgerAmt = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_1",
      evidenceId: "ev_d168_ledger",
      passages: ["Disbursement ledger records USD 75000 paid on 2025-06-15."]
    });
    const docSchedAddr = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_1",
      evidenceId: "ev_d168_sched",
      passages: ["Harbor Operator LLC facility schedule lists 900 Harbor Boulevard as the operating site."]
    });
    const docOtherAmt = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_2",
      evidenceId: "ev_d168_other",
      passages: ["External audit of Harbor Operator LLC at 900 Harbor Boulevard reports USD 95000 paid on 2025-06-15."]
    });
    const docPoLong = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_1",
      evidenceId: "ev_d168_po_long",
      passages: ["Sub-order PO-123-45 references parent agreement."]
    });
    const docPoExact = await ingestTextDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_d168_1",
      evidenceId: "ev_d168_po_exact",
      passages: ["Primary purchase order PO-123 approved by comptroller."]
    });

    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const decide = async (payload: Record<string, unknown>) =>
      knowledgeService.execute(
        {
          decisionId: `dec_${Math.random().toString(36).slice(2)}`,
          expectedRevision: (await knowledgeService.read()).revision,
          ...payload
        },
        actor
      );

    await decide({
      action: "propose",
      proposals: [
        {
          assertionId: "as_d168_org",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_d168_org",
          entityType: "organization",
          value: { type: "string", value: "Harbor Operator LLC" },
          evidence: [docSchedAddr.citationFor(0, "Harbor Operator LLC")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_d168_ctr",
          workspaceId,
          kind: "entity",
          predicate: "name",
          mentionId: "m_d168_ctr",
          entityType: "contract",
          value: { type: "string", value: "Primary purchase order" },
          evidence: [docPoExact.citationFor(0, "Primary purchase order")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_d168_po_id",
          workspaceId,
          kind: "fact",
          subjectMentionId: "m_d168_ctr",
          predicate: "identifier",
          value: { type: "string", value: "PO-123" },
          evidence: [
            docPoLong.citationFor(0, "Sub-order PO-123-45 references parent agreement."),
            docPoExact.citationFor(0, "Primary purchase order PO-123 approved by comptroller.")
          ],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_d168_occ_1",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_d168_1",
          participants: [{ mentionId: "m_d168_org", role: "payee" }],
          occurredTime: { start: "2025-06-15", uncertain: false },
          value: { type: "string", value: "Disbursement ledger records" },
          attributes: [
            { predicate: "amount", value: { type: "number", value: 75000, unit: "USD" } },
            { predicate: "address", value: { type: "string", value: "900 Harbor Boulevard" } }
          ],
          evidence: [
            docLedgerAmt.citationFor(0, "Disbursement ledger records USD 75000 paid on 2025-06-15."),
            docSchedAddr.citationFor(0, "Harbor Operator LLC facility schedule lists 900 Harbor Boulevard as the operating site.")
          ],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        },
        {
          assertionId: "as_d168_occ_2",
          workspaceId,
          kind: "occurrence",
          predicate: "payment",
          occurrenceId: "occ_d168_2",
          participants: [{ mentionId: "m_d168_org", role: "payee" }],
          occurredTime: { start: "2025-06-15", uncertain: false },
          value: { type: "string", value: "External audit" },
          attributes: [
            { predicate: "amount", value: { type: "number", value: 95000, unit: "USD" } },
            { predicate: "address", value: { type: "string", value: "900 Harbor Boulevard" } }
          ],
          evidence: [docOtherAmt.citationFor(0, "External audit of Harbor Operator LLC at 900 Harbor Boulevard reports USD 95000 paid on 2025-06-15.")],
          schemaId: "investigation.v1",
          provenance: { kind: "manual" }
        }
      ]
    });

    const proposals = (await knowledgeService.read()).proposals;
    await decide({
      action: "review",
      reviews: proposals.map((proposal) => ({
        assertionId: proposal.assertionId,
        proposalEventId: proposal.proposalEventId,
        action: "accept",
        rationale: "Verified PR #168 Devin findings."
      }))
    });

    await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });

    const hubLinks = await transport.findEdgesByLabel(workspaceId, linkedToHubEdgeLabel);
    const po123Link = hubLinks.find(
      (edge) =>
        edge.properties.sourceKind === "entity-fact" &&
        edge.properties.assertionId === "as_d168_po_id" &&
        edge.toStableKey === "hub:contract:po-123"
    );
    expect(po123Link).toBeDefined();
    expect(po123Link?.properties.sourceId).toBe("ev_d168_po_exact");

    const occAddrLink = hubLinks.find(
      (edge) =>
        edge.properties.sourceKind === "occurrence" &&
        edge.properties.assertionId === "as_d168_occ_1" &&
        edge.toStableKey === "hub:address:900 harbor blvd"
    );
    expect(occAddrLink).toBeDefined();
    expect(occAddrLink?.properties.sourceId).toBe("ev_d168_sched");

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const facSnapSeeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("facility", "fac-snap-1")]
    });
    expect(facSnapSeeds.seeds).toEqual([]);

    const harborSeeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("address", "900 harbor blvd")]
    });
    expect(harborSeeds.seeds).toHaveLength(1);
    expect(harborSeeds.seeds[0]!.values).toEqual([75000, 95000]);
    const ref75k = harborSeeds.seeds[0]!.evidenceRefs.find((ref) => ref.value === 75000);
    expect(ref75k).toBeDefined();
    expect(ref75k?.evidenceId).toBe("ev_d168_ledger");
    expect(ref75k?.contentHash).toBe(docLedgerAmt.contentHash);
    expect(ref75k?.quote).toContain("USD 75000");
    expect(harborSeeds.seeds[0]!.evidenceRefs.every((ref) => ref.evidenceId !== "ev_d168_sched")).toBe(true);
  });

  it("preserves C8 IdentifierHub mining and structured date/numeric conflict seeds from row-level XLSX extractions with decoded Excel serial dates", async () => {
    const buildXlsx = (signedSerial: number, rate: string) => Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="287g" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(
        `<?xml version="1.0"?><worksheet><sheetData>` +
        `<row r="1">` +
        `<c r="A1" t="inlineStr"><is><t>Agency</t></is></c>` +
        `<c r="B1" t="inlineStr"><is><t>Contract Number</t></is></c>` +
        `<c r="C1" t="inlineStr"><is><t>Zip Code</t></is></c>` +
        `<c r="D1" t="inlineStr"><is><t>Signed Date</t></is></c>` +
        `<c r="E1" t="inlineStr"><is><t>Per Diem Rate</t></is></c>` +
        `</row>` +
        `<row r="2">` +
        `<c r="A2" t="inlineStr"><is><t>Orange County</t></is></c>` +
        `<c r="B2" t="inlineStr"><is><t>IGSA-25-45721</t></is></c>` +
        `<c r="C2"><v>32801</v></c>` +
        `<c r="D2"><v>${signedSerial}</v></c>` +
        `<c r="E2" t="inlineStr"><is><t>${rate}</t></is></c>` +
        `</row>` +
        `</sheetData></worksheet>`
      )
    }));

    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-xlsx-rows-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_xlsx_a", "agency_xlsx_a", "Orange County Sheriff", true);
    await seedSchemaAndAgency(ledger, "src_xlsx_b", "agency_xlsx_b", "ICE Field Office");

    const ingestXlsx = async (
      evidenceId: string,
      sourceCollectionId: string,
      mediaType: string,
      bytes: Buffer
    ) => {
      const stored = await blobStore.put(bytes);
      const extractionId = `parse_${evidenceId}`;
      const artifact = await extractDocument({
        evidenceId,
        extractionId,
        sourceContentHash: stored.contentHash,
        content: bytes,
        mediaType
      });
      const storedArtifact = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
      await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context: ctx(`corr_ing_${evidenceId}`),
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.xlsx` },
          contentHash: stored.contentHash,
          mediaType,
          sizeBytes: stored.sizeBytes
        }
      });
      await ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_source_${sourceCollectionId}`,
        context: ctx(`corr_link_${evidenceId}`),
        payload: {
          sourceCollectionId,
          importBatchId: `imp_${sourceCollectionId}`,
          evidenceId,
          contentHash: stored.contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      });
      await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: `parse_${extractionId}`,
        context: ctx(`corr_parse_${evidenceId}`),
        payload: {
          parseJobId: extractionId,
          sourceCollectionId,
          importBatchId: `imp_${sourceCollectionId}`,
          evidenceId,
          lane: "local",
          parser: { ...localExtractorIdentity },
          outputHash: storedArtifact.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: "2026-08-05T12:00:05.000Z"
        }
      });
      return artifact;
    };

    const artifactA = await ingestXlsx(
      "ev_xlsx_c8_a",
      "src_xlsx_a",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buildXlsx(45721, "$112.50")
    );
    const artifactB = await ingestXlsx(
      "ev_xlsx_c8_b",
      "src_xlsx_b",
      "application/octet-stream",
      buildXlsx(45735, "$128.00")
    );

    const rowA = artifactA.passages[0]!;
    expect(rowA.locator.kind === "xlsx" && "cells" in rowA.locator).toBe(true);
    if (rowA.locator.kind === "xlsx" && "cells" in rowA.locator) {
      expect(rowA.locator.cells.find((cell) => cell.header === "Zip Code")?.value).toBe("32801");
      expect(rowA.locator.cells.find((cell) => cell.header === "Signed Date")?.value).toBe("2025-03-05");
      expect(extractIdentifierHubsFromTableCells(rowA.locator.cells).map((hub) => hub.stableKey)).toEqual([
        "hub:agency:orange county",
        "hub:contract:igsa-25-45721"
      ]);
      expect(extractStructuredMetricsFromTableCells(rowA.locator.cells)).toEqual([
        expect.objectContaining({ kind: "date", isoDate: "2025-03-05" }),
        expect.objectContaining({ kind: "numeric", numericAmount: 112.5, unit: "usd/day" })
      ]);
    }
    expect(artifactB.format).toBe("xlsx");

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });
    const seeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "igsa-25-45721")]
    });
    expect(seeds.seeds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          conflictKind: "date-divergence",
          values: ["2025-03-05", "2025-03-19"]
        }),
        expect.objectContaining({
          conflictKind: "quantitative-divergence",
          values: [112.5, 128]
        })
      ])
    );

    const longNotes = Array.from({ length: 170 }, (_, index) => `Amendment narrative clause ${index}.`).join(" ");
    const buildSplitRowXlsx = (contractNo: string, notes: string, rate: string) => Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(`<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="SplitRates" sheetId="1" r:id="rId1"/></sheets></workbook>`),
      "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
      "xl/worksheets/sheet1.xml": strToU8(
        `<?xml version="1.0"?><worksheet><sheetData>` +
        `<row r="1"><c r="A1" t="inlineStr"><is><t>Contract Number</t></is></c><c r="B1" t="inlineStr"><is><t>Notes</t></is></c><c r="C1" t="inlineStr"><is><t>Per Diem Rate</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>${contractNo}</t></is></c><c r="B2" t="inlineStr"><is><t>${notes}</t></is></c><c r="C2" t="inlineStr"><is><t>${rate}</t></is></c></row>` +
        `</sheetData></worksheet>`
      )
    }));

    const splitArtA = await ingestXlsx(
      "ev_xlsx_split_a",
      "src_xlsx_a",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buildSplitRowXlsx("IGSA-25-SPLIT-9", longNotes, "$140.00")
    );
    expect(splitArtA.passages.length).toBeGreaterThan(2);
    await ingestXlsx(
      "ev_xlsx_split_b",
      "src_xlsx_b",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buildSplitRowXlsx("IGSA-25-SPLIT-9", "Short schedule", "$165.00")
    );
    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });
    const splitSeeds = await findAdvisoryConflictSeeds(scope, {
      hubKeys: [identifierHubStableKey("contract", "igsa-25-split-9")]
    });
    expect(splitSeeds.seeds).toEqual([
      expect.objectContaining({
        conflictKind: "quantitative-divergence",
        values: [140, 165]
      })
    ]);
  });

  it("rejects placeholder/URL/non-identifier tokens for contract, vendor, facility, and agency hubs while preserving real contract IDs", () => {
    for (const placeholder of [
      "Link",
      "Link Pending",
      "link-pending",
      "Pending",
      "N/A",
      "NA",
      "None",
      "TBD",
      "Unknown",
      "Null",
      "Yes",
      "No",
      "Available",
      "Unavailable",
      "https://www.ice.gov/doclib/287gMOA/test.pdf",
      "http://example.com/moa",
      "www.ice.gov/287g",
      "records@agency.gov"
    ]) {
      expect(normalizeIdentifierHubValue("contract", placeholder)).toBe("");
      expect(normalizeIdentifierHubValue("vendor", placeholder)).toBe("");
      expect(normalizeIdentifierHubValue("facility", placeholder)).toBe("");
      expect(normalizeIdentifierHubValue("agency", placeholder)).toBe("");
    }

    const rejectedCellHubs = extractIdentifierHubsFromTableCells([
      { header: "MOA", value: "Link" },
      { header: "MOA", value: "Link Pending" },
      { header: "MOA", value: "Pending" },
      { header: "MOA", value: "Signed" },
      { header: "MOA", value: "Active" },
      { header: "MOA", value: "Yes" },
      { header: "MOA", value: "No" },
      { header: "MOA", value: "Available" },
      { header: "MOA", value: "Unavailable" },
      { header: "MOA", value: "N/A" },
      { header: "MOA", value: "https://www.ice.gov/doclib/287gMOA/orange.pdf" },
      { header: "Contract Number", value: "2025-03-01" },
      { header: "Contract Number", value: "2025" },
      { header: "Contract Number", value: "$150,000" },
      { header: "Vendor", value: "N/A" },
      { header: "Vendor", value: "https://vendor.example.test" },
      { header: "Facility", value: "TBD" },
      { header: "Facility", value: "None" },
      { header: "Agency", value: "Unknown" },
      { header: "Agency", value: "Unavailable" }
    ]);
    expect(rejectedCellHubs).toEqual([]);

    const preservedCellHubs = extractIdentifierHubsFromTableCells([
      { header: "MOA", value: "18-04-0023" },
      { header: "Contract Number", value: "2026-234" },
      { header: "Agreement ID", value: "j-b18-m-039" },
      { header: "IGSA", value: "igsa-25-45721" },
      { header: "Contract Number", value: "ＰＯ－２０２５－４４１" },
      { header: "MOA", value: "Ｌｉｎｋ" },
      { header: "Vendor", value: "Ｎ／Ａ" },
      { header: "Vendor", value: "Active Logistics LLC" },
      { header: "Agency", value: "Link Transit Authority" },
      { header: "Facility", value: "North Annex" }
    ]);
    expect(preservedCellHubs.map((hub) => hub.stableKey)).toEqual([
      "hub:agency:link transit authority",
      "hub:contract:18-04-0023",
      "hub:contract:2026-234",
      "hub:contract:igsa-25-45721",
      "hub:contract:j-b18-m-039",
      "hub:contract:po-2025-441",
      "hub:facility:north annex",
      "hub:vendor:active logistics llc"
    ]);
    expect(extractIdentifierHubsFromText("Contract Number: 2025 | Signed Date: 2025-02-01")).toEqual([]);
  });

  it("skips single-doc nationwide agency hubs before endpoint hydration and prevents contract hub starvation in findAdvisoryConflictSeeds", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-singledoc-opt-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_roster", "agency_ice", "ICE 287g Roster", true);
    await seedSchemaAndAgency(ledger, "src_ctr_a", "agency_alpha", "Alpha Corrections", false);
    await seedSchemaAndAgency(ledger, "src_ctr_b", "agency_beta", "Beta Corrections", false);

    const rosterRows = Array.from({ length: 600 }, (_, index) => {
      const code = String(index + 1).padStart(3, "0");
      const moa = index % 2 === 0 ? "Link" : "Link Pending";
      const day = String((index % 28) + 1).padStart(2, "0");
      return [`County ${code} Sheriff`, moa, `2025-01-${day}`];
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_roster",
      evidenceId: "ev_ice_roster",
      headers: ["Agency", "MOA", "Signed Date"],
      rows: rosterRows
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_ctr_a",
      evidenceId: "ev_ctr_doc_a",
      headers: ["Contract Number", "Per Diem Rate", "Signed Date"],
      rows: [["IGSA-25-90001", "$115.00", "2025-02-01"]]
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_ctr_b",
      evidenceId: "ev_ctr_doc_b",
      headers: ["Contract Number", "Per Diem Rate", "Signed Date"],
      rows: [["IGSA-25-90001", "$145.00", "2025-03-15"]]
    });

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const writer = createCestusHelixWriter(transport, workspaceId);
    const allHubs = await writer.findNodesByLabel(identifierHubLabel);
    expect(allHubs.some((n) => n.stableKey === "hub:contract:link")).toBe(false);
    expect(allHubs.some((n) => n.stableKey === "hub:contract:link-pending")).toBe(false);
    const agencyHubCount = allHubs.filter((n) => n.properties.hubKind === "agency").length;
    expect(agencyHubCount).toBeGreaterThanOrEqual(600);

    const executedQueries: string[] = [];
    let passagePointHydrations = 0;
    let totalEndpointHydrationCalls = 0;
    const countingClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const queryJson = batch.toQueryJson();
        executedQueries.push(queryJson);
        const result = await transport.executeRead<R>(batch);
        const record = result as Record<string, unknown>;
        if (queryJson.includes('"property":"$id"') && Array.isArray(record.nodes)) {
          totalEndpointHydrationCalls += 1;
          for (const row of record.nodes) {
            if (row !== null && typeof row === "object" && (row as Record<string, unknown>).$label === "Passage") {
              passagePointHydrations += 1;
            }
          }
        }
        return result;
      }
    };

    const scope = makeScope({
      client: countingClient,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });

    const unfiltered = await findAdvisoryConflictSeeds(scope, {
      conflictKinds: ["quantitative-divergence", "date-divergence"],
      limit: 20
    });
    expect(executedQueries.some((q) => q.includes('"string":"Passage"'))).toBe(false);
    expect(unfiltered.seeds.map((seed) => seed.hubKey)).toEqual([
      "hub:contract:igsa-25-90001",
      "hub:contract:igsa-25-90001"
    ]);
    expect(passagePointHydrations).toBe(2);

    passagePointHydrations = 0;
    totalEndpointHydrationCalls = 0;
    const agencyOnly = await findAdvisoryConflictSeeds(scope, {
      hubKinds: ["agency"],
      conflictKinds: ["quantitative-divergence", "date-divergence"],
      limit: 20
    });
    expect(agencyOnly.seeds).toEqual([]);
    expect(totalEndpointHydrationCalls).toBe(0);
    expect(passagePointHydrations).toBe(0);
  });

  it("prevents bare 4-digit contract years from creating hubs or false conflicts and bumps HELIX_IDENTIFIER_HUBS_VERSION to reject stale pre-pruning indexes", async () => {
    expect(HELIX_IDENTIFIER_HUBS_VERSION).toBeGreaterThanOrEqual(3);
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores("cestus-c8-year-version-");
    const transport = new InMemoryHelixGraphTransport();

    await seedSchemaAndAgency(ledger, "src_yr_a", "agency_yr_a", "Year County A", true);
    await seedSchemaAndAgency(ledger, "src_yr_b", "agency_yr_b", "Year County B", false);

    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_yr_a",
      evidenceId: "ev_yr_a",
      headers: ["Contract Number", "MOA", "Signed Date"],
      rows: [["2025", "Link Pending", "2025-01-10"]]
    });
    await ingestCsvDoc({
      ledger,
      blobStore,
      derivativeStore,
      sourceCollectionId: "src_yr_b",
      evidenceId: "ev_yr_b",
      headers: ["Contract Number", "MOA", "Signed Date"],
      rows: [["2025", "Link Pending", "2025-08-20"]]
    });

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const writer = createCestusHelixWriter(transport, workspaceId);
    const hubs = await writer.findNodesByLabel(identifierHubLabel);
    expect(hubs.some((node) => node.stableKey === "hub:contract:2025")).toBe(false);
    expect(hubs.some((node) => node.stableKey === "hub:contract:link-pending")).toBe(false);

    const scope = makeScope({
      client: transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });
    const yearSeeds = await findAdvisoryConflictSeeds(scope, { hubKinds: ["contract"] });
    expect(yearSeeds.seeds).toEqual([]);

    const projectionMarkers = await writer.findNodesByLabel(investigativeProjectionLabel);
    expect(projectionMarkers[0]?.properties.identifierHubsVersion).toBe(HELIX_IDENTIFIER_HUBS_VERSION);

    const staleTransport = new InMemoryHelixGraphTransport();
    const staleEvents = await ledger.readAll();
    const staleWriter = createCestusHelixWriter(staleTransport, workspaceId);
    await staleWriter.appendNode({
      label: investigativeProjectionLabel,
      stableKey: investigativeProjectionKey,
      provenance: { sourceId: workspaceId, sourceEventId: staleEvents[0]!.id, authorityId: staleEvents[0]!.id },
      properties: { identifierHubsVersion: 2 }
    });
    const staleWm = ledgerWatermarkFromEvents(staleEvents);
    await staleWriter.appendWatermark({
      revision: staleWm.revision,
      lastAuthorityId: staleWm.lastEventId,
      logDigest: staleWm.logDigest,
      provenance: { sourceId: workspaceId, sourceEventId: staleWm.lastEventId, authorityId: staleWm.lastEventId }
    });
    const staleScope = makeScope({
      client: staleTransport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });
    await expect(findAdvisoryConflictSeeds(staleScope, { hubKinds: ["contract"] })).rejects.toThrow(
      /identifier hubs require an explicit ledger rebuild/i
    );
  });
});
