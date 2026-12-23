import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHelixGraphTransport,
  type HelixReadClient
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
  createCestusHelixWriter,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import {
  HELIX_IDENTIFIER_HUBS_VERSION,
  buildConflictSeedQueries,
  extractIdentifierHubsFromTableCells,
  extractIdentifierHubsFromText,
  identifierHubLabel,
  identifierHubStableKey,
  investigativeProjectionKey,
  investigativeProjectionLabel,
  linkedToHubEdgeLabel,
  normalizeIdentifierHubValue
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
