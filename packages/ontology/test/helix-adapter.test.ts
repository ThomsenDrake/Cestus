import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixAppendOnlyError,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  sha256ContentHash
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../src/blob-store.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import {
  HelixProjectionLagError,
  HelixUnavailableError,
  computeLedgerLogDigest,
  createCestusHelixWriter,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents } from "../src/helix-watermark.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";

const actor = { id: "actor_test", kind: "human" as const, label: "Test Investigator" };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function ctx(correlationId: string, occurredAt = "2026-11-28T00:00:00.000Z") {
  return {
    actor,
    occurredAt,
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

function makeStores() {
  const dir = mkdtempSync(join(tmpdir(), "cestus-helix-adapter-"));
  tempDirs.push(dir);
  return {
    blobStore: new FileBlobStore(join(dir, "blobs")),
    derivativeStore: new FileBlobStore(join(dir, "derivatives"))
  };
}

describe("ontology helix adapter", () => {
  it("requires a rebuild of a watermarked graph from before address bridges", async () => {
    const ledger = new InMemoryEventLedger();
    const event = await ledger.append({
      type: "ingestion.source.registered", version: 1, streamId: "ingestion_source_src_old", context: ctx("corr_old"),
      payload: { sourceCollectionId: "src_old", label: "Old synthetic source", mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" }, rootUri: "file:///synthetic/old",
        workspaceUri: "file:///synthetic/workspace" }
    });
    const transport = new InMemoryHelixGraphTransport();
    const input = { transport, databaseName: "ws_upgrade", ledger };
    const writer = createCestusHelixWriter(transport, input.databaseName);
    await writer.appendNode({ label: "InvestigativeProjection", stableKey: "investigative:v2",
      provenance: { sourceId: input.databaseName, sourceEventId: event.id, authorityId: event.id } });
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents([event]);
    await writer.appendWatermark({ revision, lastAuthorityId: lastEventId, logDigest,
      provenance: { sourceId: input.databaseName, sourceEventId: event.id, authorityId: event.id } });
    await expect(syncLedgerToHelix(input)).rejects.toThrow("explicit ledger rebuild");
    await rebuildHelixFromLedger({ ...input, events: [event] });
    await expect(syncLedgerToHelix(input)).resolves.toMatchObject({ nodesInserted: 0, ledgerEventCount: 1 });
  });

  it("accepts only a missing watermark or the empty head when the ledger has no events", () => {
    const empty = ledgerWatermarkFromEvents([]);
    const emptyDigest = computeLedgerLogDigest([]);
    expect(empty.logDigest).toBe(emptyDigest);
    expect(() => assertHelixWatermarkCurrent("ws_empty", empty, undefined)).not.toThrow();
    expect(() =>
      assertHelixWatermarkCurrent("ws_empty", empty, {
        revision: 0,
        lastAuthorityId: "empty",
        logDigest: emptyDigest
      })
    ).not.toThrow();
    expect(() =>
      assertHelixWatermarkCurrent("ws_empty", empty, {
        revision: 1,
        lastAuthorityId: "evt_other",
        logDigest: emptyDigest
      })
    ).toThrow(HelixProjectionLagError);
  });

  it("refuses foreign watermark provenance even when the ledger digest matches", async () => {
    const ledger = new InMemoryEventLedger();
    await ledger.append({ type: "ontology.pack.installed", version: 1, streamId: "pack_core",
      context: ctx("corr_foreign"), payload: { packName: "core", packVersion: "0.1.0", scope: "core" } });
    const transport = new InMemoryHelixGraphTransport();
    const databaseName = "ws_local";
    const writer = createCestusHelixWriter(transport, databaseName);
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(await ledger.readAll());
    await writer.appendWatermark({ revision, lastAuthorityId: lastEventId, logDigest,
      provenance: { sourceId: "ws_foreign", sourceEventId: lastEventId, authorityId: lastEventId } });
    const before = await transport.findNodesByLabel(databaseName, WATERMARK_NODE_LABEL);
    await expect(syncLedgerToHelix({ transport, databaseName, ledger })).rejects.toThrow("watermark provenance");
    expect(await transport.findNodesByLabel(databaseName, WATERMARK_NODE_LABEL)).toEqual(before);
  });

  it("projects legacy acceptance from its evidence and preserves checkpoint semantics", async () => {
    const ledger = new InMemoryEventLedger();
    const transport = new InMemoryHelixGraphTransport();
    const input = { transport, databaseName: "ws_legacy_tail", ledger };
    const evidence = await ledger.append({ type: "evidence.ingested", version: 1, streamId: "evidence_ev_legacy",
      context: ctx("corr_evidence"), payload: { evidenceId: "ev_legacy", source: { kind: "manual", label: "Legacy fixture" },
        contentHash: sha256ContentHash("Legacy fixture"), sizeBytes: 14, mediaType: "text/plain" } });
    await syncLedgerToHelix(input);
    const proposal = await ledger.append({ type: "assertion.proposed", version: 1, streamId: "assertion_as_legacy",
      context: { ...ctx("corr_proposed"), causationId: evidence.id },
      payload: { assertionId: "as_legacy", evidenceId: "ev_legacy", predicate: "label", object: "Legacy fixture",
        reviewState: "proposed", confidence: 1 } });
    await ledger.append({ type: "assertion.accepted", version: 1, streamId: "assertion_as_legacy",
      context: { ...ctx("corr_accepted"), causationId: proposal.id },
      payload: { assertionId: "as_legacy", acceptedBy: actor.id, rationale: "Verified fixture" } });
    await ledger.append({ type: "projection.checkpointed", version: 1, streamId: "projection_ontology",
      context: ctx("corr_checkpoint"), payload: { projectionName: "ontology-graph", highWaterMark: 3, status: "ready" } });
    const readAll = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Legacy sync read full history."));
    await syncLedgerToHelix(input).finally(() => readAll.mockRestore());
    const actual = await readOntologyWorkspaceFromHelix(input);
    const clean = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({ ...input, transport: clean, events: await ledger.readAll() });
    expect(actual.assertions).toEqual([expect.objectContaining({ assertionId: "as_legacy", reviewState: "accepted" })]);
    expect(actual).toEqual(await readOntologyWorkspaceFromHelix({ ...input, transport: clean }));
    const writer = createCestusHelixWriter(transport, input.databaseName);
    const before = await writer.readLatestWatermark();
    await ledger.append({ type: "ontology.pack.installed", version: 1, streamId: "pack_legacy",
      context: ctx("corr_pack"), payload: { packName: "legacy", packVersion: "0.1.0", scope: "org" } });
    vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Checkpoint validation read full history."));
    await expect(syncLedgerToHelix(input)).rejects.toThrow("checkpoint changes require an explicit ledger rebuild");
    expect(await writer.readLatestWatermark()).toEqual(before);
  });

  it("fails closed when the ledger advances during a workspace graph read", async () => {
    const ledger = new InMemoryEventLedger();
    class AdvancingTransport extends InMemoryHelixGraphTransport {
      override async findNodesByLabel(databaseName: string, label: string) {
        const rows = await super.findNodesByLabel(databaseName, label);
        if (label === "Document") {
          await ledger.append({
            type: "ingestion.source.registered",
            version: 1,
            streamId: "ingestion_source_src_race",
            context: ctx("corr_race"),
            payload: {
              sourceCollectionId: "src_race",
              label: "Synthetic source",
              mode: "read-only",
              adapter: { name: "local-filesystem", version: "1.0.0" },
              rootUri: "file:///synthetic/race",
              workspaceUri: "file:///synthetic/workspace"
            }
          } as AppendableKnowledgeEvent<"ingestion.source.registered">);
        }
        return rows;
      }
    }
    const transport = new AdvancingTransport();
    await syncLedgerToHelix({ transport, databaseName: "ws_race", events: [] });
    await expect(readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_race", ledger }))
      .rejects.toMatchObject({ code: "HELIX_PROJECTION_LAG", ledgerHighWaterMark: 1, helixHighWaterMark: 0 });
  });

  it("syncs ingested and parsed documents with matching evidenceId, contentHash, and passages", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores();
    const rawBytes = Buffer.from("Seminole detention intake roster entry 2026-03-14.\n", "utf8");
    const storedBlob = await blobStore.put(rawBytes);

    await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_seminole",
      context: ctx("corr_reg"),
      payload: {
        sourceCollectionId: "src_seminole",
        label: "Seminole Sheriff Production",
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/seminole",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);

    const ingested = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_doc_001",
      context: ctx("corr_ev_001"),
      payload: {
        evidenceId: "ev_doc_001",
        source: { kind: "file", label: "roster.txt", uri: "file:///synthetic/seminole/roster.txt" },
        contentHash: storedBlob.contentHash,
        mediaType: "text/plain",
        sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);

    await ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_import_src_seminole_imp_001",
      context: ctx("corr_link"),
      payload: {
        sourceCollectionId: "src_seminole",
        importBatchId: "imp_001",
        evidenceId: "ev_doc_001",
        contentHash: storedBlob.contentHash,
        occurrenceIds: ["occ_001"]
      }
    } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);

    const extractionArtifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: "parse_001",
      evidenceId: "ev_doc_001",
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity },
      format: "text" as const,
      text: "Seminole detention intake roster entry 2026-03-14.",
      passages: [
        {
          locator: { kind: "text" as const, block: 1, start: 0, end: 50 },
          text: "Seminole detention intake roster entry 2026-03-14."
        }
      ]
    };
    const storedDerivative = await derivativeStore.put(
      Buffer.from(JSON.stringify(extractionArtifact), "utf8")
    );

    const parsed = await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: "ingestion_parse_parse_001",
      context: ctx("corr_parse"),
      payload: {
        parseJobId: "parse_001",
        sourceCollectionId: "src_seminole",
        importBatchId: "imp_001",
        evidenceId: "ev_doc_001",
        lane: "local",
        parser: { ...localExtractorIdentity },
        outputHash: storedDerivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: "2026-11-28T00:01:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

    const transport = new InMemoryHelixGraphTransport();
    const events = await ledger.readAll();
    const sync = await syncLedgerToHelix({
      transport,
      databaseName: "ws_test",
      events,
      blobStore,
      derivativeStore
    });

    expect(sync.documents).toHaveLength(1);
    expect(sync.documents[0]).toMatchObject({
      evidenceId: "ev_doc_001",
      contentHash: storedBlob.contentHash,
      extractionStatus: "extracted",
      unextracted: false,
      passageCount: 1,
      authorityEventId: ingested.id,
      sourceCollectionId: "src_seminole",
      importBatchId: "imp_001"
    });
    const noRead = { get: async () => { throw new Error("Unchanged sync read a blob."); } };
    await expect(syncLedgerToHelix({
      transport, databaseName: "ws_test", events, blobStore: noRead, derivativeStore: noRead
    })).resolves.toMatchObject({ nodesInserted: 0, edgesInserted: 0, ledgerEventCount: events.length });

    const dto = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: "ws_test",
      ledger
    });
    expect(dto.status).toBe("ready");
    expect(dto.documents).toHaveLength(1);
    expect(dto.documents?.[0]).toMatchObject({
      evidenceId: "ev_doc_001",
      contentHash: storedBlob.contentHash,
      unextracted: false,
      passageCount: 1
    });
    expect(dto.documents?.[0]?.passages[0]).toMatchObject({
      evidenceId: "ev_doc_001",
      contentHash: storedBlob.contentHash,
      text: "Seminole detention intake roster entry 2026-03-14.",
      spanHash: sha256ContentHash("Seminole detention intake roster entry 2026-03-14."),
      authorityEventId: parsed.id
    });

    // Rebuild reproduces identical evidenceId, contentHash, and provenanceDigest.
    const rebuild1 = await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_test",
      events,
      blobStore,
      derivativeStore
    });
    const rebuild2 = await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_test",
      events,
      blobStore,
      derivativeStore
    });
    expect(rebuild2.fingerprint).toEqual(rebuild1.fingerprint);
    expect(rebuild2.documents).toEqual(rebuild1.documents);
    expect((await ledger.readAll()).length).toBe(events.length);
  });

  it("syncs a completed retry without rebuilding and favors it over failed parse jobs", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores();
    const rawBytes = Buffer.from("Visible agreement text\n", "utf8");
    const storedBlob = await blobStore.put(rawBytes);
    const artifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: "parse_local_001",
      evidenceId: "ev_keep_001",
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity, engine: "poppler-pdftotext", engineVersion: "24.02.0" },
      format: "pdf" as const,
      text: "Visible agreement text",
      pdfCoverage: { status: "complete" as const, pages: [{ page: 1, status: "text-extracted" as const }] },
      passages: [{ locator: { kind: "pdf" as const, page: 1, block: 1, start: 0, end: 22 }, text: "Visible agreement text" }]
    };
    const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
    await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_ev_keep_001", context: ctx("corr_keep"),
      payload: { evidenceId: "ev_keep_001", source: { kind: "file", label: "keep.pdf" }, contentHash: storedBlob.contentHash, mediaType: "application/pdf", sizeBytes: storedBlob.sizeBytes }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    await ledger.append({
      type: "ingestion.parse.failed", version: 1, streamId: "ingestion_parse_parse_retry_001", context: ctx("corr_initial_failure"),
      payload: {
        parseJobId: "parse_local_001", sourceCollectionId: "src_keep", importBatchId: "imp_keep", evidenceId: "ev_keep_001",
        lane: "local", parser: { ...localExtractorIdentity }, failedAt: "2026-11-28T00:01:00.000Z",
        message: "Synthetic first attempt failed.", retryable: true
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.failed">);
    const transport = new InMemoryHelixGraphTransport();
    const sync = () => syncLedgerToHelix({
      transport, databaseName: "ws_keep", ledger, blobStore, derivativeStore
    });
    await sync();
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "ingestion_parse_parse_local_001", context: ctx("corr_keep_parse"),
      payload: {
        parseJobId: "parse_local_001", sourceCollectionId: "src_keep", importBatchId: "imp_keep", evidenceId: "ev_keep_001",
        lane: "local", parser: { ...localExtractorIdentity }, outputHash: storedDerivative.contentHash, outputMediaType: extractionMediaType,
        coverageStatus: "complete", completedAt: "2026-11-28T00:02:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
    await ledger.append({
      type: "ingestion.parse.failed", version: 1, streamId: "ingestion_parse_parse_ocr_001", context: ctx("corr_keep_fail"),
      payload: {
        parseJobId: "parse_ocr_001", sourceCollectionId: "src_keep", importBatchId: "imp_keep", evidenceId: "ev_keep_001",
        lane: "local", parser: { name: "mistral-ocr", version: "1.0.0" }, failedAt: "2026-11-28T00:03:00.000Z",
        message: "Mistral OCR response failed validation. No derivative was published.", retryable: false
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.failed">);
    const events = await ledger.readAll();
    const readAll = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Parse sync read full history."));
    const synced = await sync().finally(() => readAll.mockRestore());
    expect(synced.documents[0]).toMatchObject({ extractionStatus: "extracted" });
    const syncedRead = await readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_keep", ledger });
    expect(syncedRead.documents?.[0]).toMatchObject({ extractionStatus: "extracted" });
    const clean = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({ transport: clean, databaseName: "ws_keep", events, blobStore, derivativeStore });
    const dto = await readOntologyWorkspaceFromHelix({ transport: clean, databaseName: "ws_keep", ledger });
    expect(syncedRead).toEqual(dto);
    expect(await transport.findNodesByLabel("ws_keep", "ExtractionRecord"))
      .toEqual(expect.arrayContaining((await clean.findNodesByLabel("ws_keep", "ExtractionRecord"))
        .map(row => expect.objectContaining({ stableKey: row.stableKey, properties: row.properties }))));
    expect(dto.documents?.[0]).toMatchObject({ evidenceId: "ev_keep_001", extractionStatus: "extracted", passageCount: 1 });
    expect(dto.documents?.[0]?.passages?.[0]).toMatchObject({ extractionId: "parse_local_001", text: "Visible agreement text" });
    expect((await ledger.readAll()).length).toBe(events.length);
  });

  it("marks an unextracted scanned PDF without fabricating passages", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore, derivativeStore } = makeStores();
    const rawPdf = Buffer.from("%PDF-1.4\n% synthetic scan\n%%EOF\n", "utf8");
    const storedBlob = await blobStore.put(rawPdf);

    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_scan_001",
      context: ctx("corr_scan"),
      payload: {
        evidenceId: "ev_scan_001",
        source: { kind: "file", label: "scan.pdf", uri: "file:///synthetic/scan.pdf" },
        contentHash: storedBlob.contentHash,
        mediaType: "application/pdf",
        sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);

    const unextractedArtifact = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId: "parse_scan_001",
      evidenceId: "ev_scan_001",
      sourceContentHash: storedBlob.contentHash,
      extractor: { ...localExtractorIdentity, engine: "poppler-pdftotext", engineVersion: "24.02.0" },
      format: "pdf" as const,
      text: "",
      pdfCoverage: {
        status: "partial" as const,
        pages: [{ page: 1, status: "unextracted" as const }]
      },
      passages: []
    };
    const storedDerivative = await derivativeStore.put(
      Buffer.from(JSON.stringify(unextractedArtifact), "utf8")
    );

    await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: "ingestion_parse_parse_scan_001",
      context: ctx("corr_scan_parse"),
      payload: {
        parseJobId: "parse_scan_001",
        sourceCollectionId: "src_orange",
        importBatchId: "imp_scan",
        evidenceId: "ev_scan_001",
        lane: "local",
        parser: { ...localExtractorIdentity },
        outputHash: storedDerivative.contentHash,
        outputMediaType: extractionMediaType,
        coverageStatus: "partial",
        completedAt: "2026-11-28T00:02:00.000Z"
      }
    } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

    const transport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_scan",
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const dto = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: "ws_scan",
      ledger
    });
    expect(dto.documents).toHaveLength(1);
    expect(dto.documents?.[0]).toMatchObject({
      evidenceId: "ev_scan_001",
      contentHash: storedBlob.contentHash,
      extractionStatus: "unextracted",
      unextracted: true,
      passageCount: 0,
      passages: []
    });
  });

  it("hides tombstoned evidence on rebuild and fails closed when Helix is down or stale", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore } = makeStores();
    const storedBlob = await blobStore.put(Buffer.from("sensitive record", "utf8"));

    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_hidden_001",
      context: ctx("corr_hidden"),
      payload: {
        evidenceId: "ev_hidden_001",
        source: { kind: "file", label: "hidden.txt", uri: "file:///synthetic/hidden.txt" },
        contentHash: storedBlob.contentHash,
        mediaType: "text/plain",
        sizeBytes: storedBlob.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);

    const transport = new InMemoryHelixGraphTransport();
    await syncLedgerToHelix({
      transport,
      databaseName: "ws_gov",
      events: await ledger.readAll(),
      blobStore
    });

    // Stopping Helix fails closed with HelixUnavailableError.
    transport.setHealthy(false);
    await expect(
      readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_gov", ledger })
    ).rejects.toThrow(HelixUnavailableError);
    transport.setHealthy(true);

    // Appending a tombstone without updating Helix triggers HelixProjectionLagError.
    await ledger.append({
      type: "evidence.tombstoned",
      version: 1,
      streamId: "governance_ev_hidden_001",
      context: ctx("corr_tombstone"),
      payload: {
        evidenceId: "ev_hidden_001",
        tombstoneId: "tombstone_001",
        reason: "Tombstoned in test",
        tombstonedBy: actor.id
      }
    } as AppendableKnowledgeEvent<"evidence.tombstoned">);

    let lagError: unknown;
    try {
      await readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_gov", ledger });
    } catch (error) {
      lagError = error;
    }
    expect(lagError).toBeInstanceOf(HelixProjectionLagError);
    expect((lagError as HelixProjectionLagError).message).toContain("HELIX_PROJECTION_LAG");
    expect((lagError as HelixProjectionLagError).message).toContain("Ledger head:");
    expect((lagError as HelixProjectionLagError).message).toContain("Projection watermark:");
    expect((lagError as HelixProjectionLagError).ledgerHighWaterMark).toBeGreaterThan(
      (lagError as HelixProjectionLagError).helixHighWaterMark
    );

    const writer = createCestusHelixWriter(transport, "ws_gov");
    const checkpoint = await writer.readLatestWatermark();
    const readAll = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Retraction read full history."));
    await expect(syncLedgerToHelix({
      transport, databaseName: "ws_gov", ledger, blobStore, incrementalOnly: true
    }).finally(() => readAll.mockRestore())).rejects.toThrow(/explicit ledger rebuild/i);
    expect(await writer.readLatestWatermark()).toEqual(checkpoint);
    expect(await transport.findNodesByLabel("ws_gov", "Document")).toHaveLength(1);

    // Rebuilding hides the tombstoned evidence completely.
    const rebuilt = await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_gov",
      events: await ledger.readAll(),
      blobStore
    });
    expect(rebuilt.hiddenEvidenceIds).toEqual(["ev_hidden_001"]);
    expect(rebuilt.documents).toEqual([]);

    const afterRebuild = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: "ws_gov",
      ledger
    });
    expect(afterRebuild.documents).toEqual([]);
  });

  it("syncs a second import into an existing source and a source label correction incrementally with deterministic rebuild", async () => {
    const ledger = new InMemoryEventLedger();
    const { blobStore } = makeStores();
    const blobFirst = await blobStore.put(Buffer.from("Osceola batch 1 document.\n", "utf8"));
    const blobSecond = await blobStore.put(Buffer.from("Osceola batch 2 document.\n", "utf8"));
    const producer = { agencyId: "agency_osceola_county", name: "Osceola County" };

    const registered = await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_osceola_county",
      context: ctx("corr_osceola_reg"),
      payload: {
        sourceCollectionId: "src_osceola_county",
        label: "Osceola County",
        producer,
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "0.1.0" },
        rootUri: "file:///synthetic/osceola",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);

    // Deliberately ingest a lexicographically higher evidenceId first (ev_doc_zzz)
    // and a lower evidenceId second (ev_doc_aaa) to reproduce the sort-order bug.
    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_doc_zzz",
      context: ctx("corr_ev_zzz"),
      payload: {
        evidenceId: "ev_doc_zzz",
        source: { kind: "dataset", label: "Public ingestion import src_osceola_county/imp_001" },
        contentHash: blobFirst.contentHash,
        mediaType: "text/plain",
        sizeBytes: blobFirst.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    await ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_evidence_link_src_osceola_county_scan_001_imp_001",
      context: ctx("corr_link_1"),
      payload: {
        sourceCollectionId: "src_osceola_county",
        importBatchId: "imp_001",
        evidenceId: "ev_doc_zzz",
        contentHash: blobFirst.contentHash,
        occurrenceIds: ["occ_001"],
        producer
      }
    } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);

    const transport = new InMemoryHelixGraphTransport();
    const sync1 = await syncLedgerToHelix({
      transport,
      databaseName: "ws_osceola",
      events: await ledger.readAll(),
      blobStore
    });
    expect(sync1.documents).toHaveLength(1);
    expect(sync1.documents[0]?.agencyName).toBe("Osceola County");

    // Second import into the same registered source with an alphabetically earlier evidenceId.
    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_doc_aaa",
      context: ctx("corr_ev_aaa"),
      payload: {
        evidenceId: "ev_doc_aaa",
        source: { kind: "dataset", label: "Public ingestion import src_osceola_county/imp_002" },
        contentHash: blobSecond.contentHash,
        mediaType: "text/plain",
        sizeBytes: blobSecond.sizeBytes
      }
    } as AppendableKnowledgeEvent<"evidence.ingested">);
    await ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_evidence_link_src_osceola_county_scan_002_imp_002",
      context: ctx("corr_link_2"),
      payload: {
        sourceCollectionId: "src_osceola_county",
        importBatchId: "imp_002",
        evidenceId: "ev_doc_aaa",
        contentHash: blobSecond.contentHash,
        occurrenceIds: ["occ_002"],
        producer
      }
    } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);

    const importReads = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Import sync read full history."));
    const importBlobs = vi.spyOn(blobStore, "get");
    const sync2 = await syncLedgerToHelix({
      transport,
      databaseName: "ws_osceola",
      ledger,
      blobStore
    }).finally(() => importReads.mockRestore());
    expect(sync2.documents).toEqual([expect.objectContaining({ evidenceId: "ev_doc_aaa" })]);
    expect(importBlobs.mock.calls).toEqual([[blobSecond.contentHash]]);
    importBlobs.mockRestore();
    expect(sync2.nodesSuperseded).toBe(0);

    const dtoAfterSecondImport = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: "ws_osceola",
      ledger
    });
    expect(dtoAfterSecondImport.status).toBe("ready");
    expect(dtoAfterSecondImport.documents?.map((d) => d.evidenceId)).toEqual(["ev_doc_aaa", "ev_doc_zzz"]);
    expect(dtoAfterSecondImport.documents?.every((d) => d.agencyName === "Osceola County")).toBe(true);

    // Append a source label correction without modifying earlier ledger events.
    const labelUpdated = await ledger.append({
      type: "ingestion.source.label.updated",
      version: 1,
      streamId: "ingestion_source_src_osceola_county",
      context: {
        ...ctx("corr_osceola_label_update"),
        causationId: registered.id
      },
      payload: {
        sourceCollectionId: "src_osceola_county",
        label: "Osceola County Sheriff's Office",
        previousLabel: "Osceola County",
        rationale: "Use official agency name",
        actor
      }
    } as AppendableKnowledgeEvent<"ingestion.source.label.updated">, { expectedNextSequence: 2 });

    const readAll = vi.spyOn(ledger, "readAll");
    const sync3 = await syncLedgerToHelix({
      transport,
      databaseName: "ws_osceola",
      ledger,
      blobStore: { get: async () => { throw new Error("A one-event delta read a historical blob."); } }
    });
    expect(sync3).toMatchObject({ nodesInserted: 0, nodesSuperseded: 0, edgesInserted: 0, lastEventId: labelUpdated.id });
    expect(readAll).not.toHaveBeenCalled();
    readAll.mockRestore();

    const writer = createCestusHelixWriter(transport, "ws_osceola");
    const agencyNode = await writer.findNodeByStableKey("Agency", "agency:agency_osceola_county");
    expect(agencyNode?.properties.name).toBe("Osceola County");
    expect(agencyNode?.properties.authorityId).toBe(registered.id);
    expect(agencyNode?.properties.authorityId).not.toBe(labelUpdated.id);
    expect(agencyNode?.properties.producerAgencyId).toBe(producer.agencyId);

    // Document keeps ingest-time sourceLabel snapshot; read DTO resolves agencyName via Agency node.
    const docNode = await writer.findNodeByStableKey("Document", "doc:ev_doc_zzz");
    expect(docNode?.properties.sourceLabel).toBe("Public ingestion import src_osceola_county/imp_001");
    expect(await writer.findEdgesByLabel("PRODUCED")).toHaveLength(2);

    const dtoAfterLabelUpdate = await readOntologyWorkspaceFromHelix({
      transport,
      databaseName: "ws_osceola",
      ledger
    });
    expect(dtoAfterLabelUpdate.status).toBe("ready");
    expect(dtoAfterLabelUpdate.documents?.every((d) => d.agencyName === "Osceola County")).toBe(true);

    // Genuine conflicting overwrite on the Agency node is still refused.
    await expect(
      writer.appendNode({
        label: "Agency",
        stableKey: "agency:agency_osceola_county",
        provenance: {
          sourceId: "src_osceola_county",
          contentHash: sha256ContentHash("forged-agency-update"),
          authorityId: "evt_forged_overwrite"
        },
        properties: { role: "producer", sourceCollectionId: "src_osceola_county", name: "Forged Agency" }
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    // Rebuilding twice is deterministic and preserves the corrected Agency name.
    const allEvents = await ledger.readAll();
    const rebuild1 = await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_osceola",
      events: allEvents,
      blobStore
    });
    const rebuild2 = await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_osceola",
      events: allEvents,
      blobStore
    });
    expect(rebuild2.fingerprint).toEqual(rebuild1.fingerprint);
    expect(rebuild2.documents).toEqual(rebuild1.documents);
    expect((await writer.findNodeByStableKey("Agency", "agency:agency_osceola_county"))?.properties.name).toBe(
      "Osceola County"
    );
  });
});
