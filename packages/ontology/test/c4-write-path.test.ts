import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  HelixTextIndexError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  helixTextQueryTokens,
  helixTextTokens,
  type HelixReadClient,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../src/blob-store.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import {
  createCestusHelixWriter,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import { investigativeBridgeLabel } from "../src/helix-bridge.js";
import { CESTUS_STABLE_KEY_EQUALITY_INDEXES } from "../src/helix-schema.js";
import { queryHelixPassages, queryHelixPassagesByBm25 } from "../src/helix-text-query.js";
import { KnowledgeService } from "../src/knowledge-service.js";
import { SQLiteEventLedger } from "../src/sqlite-event-ledger.js";

const actor = { id: "actor_c4_test", kind: "human" as const, label: "Synthetic C4 Investigator" };
const producer = { agencyId: "agency_synthetic_county", name: "Synthetic County Office" };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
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

function makeWorkspaceStores(prefix = "cestus-c4-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return {
    dir,
    blobStore: new FileBlobStore(join(dir, "blobs")),
    derivativeStore: new FileBlobStore(join(dir, "derivatives"))
  };
}

async function appendSource(ledger: InMemoryEventLedger | SQLiteEventLedger) {
  await ledger.append({
    type: "ingestion.source.registered",
    version: 1,
    streamId: "ingestion_source_src_synthetic",
    context: ctx("corr_source_reg"),
    payload: {
      sourceCollectionId: "src_synthetic",
      label: "Synthetic County Production",
      producer,
      mode: "read-only",
      adapter: { name: "local-filesystem", version: "1.0.0" },
      rootUri: "file:///synthetic/county",
      workspaceUri: "file:///synthetic/workspace"
    }
  } as AppendableKnowledgeEvent<"ingestion.source.registered">);
}

async function ingestMultiPassageDocument(input: {
  ledger: InMemoryEventLedger | SQLiteEventLedger;
  blobStore: FileBlobStore;
  derivativeStore: FileBlobStore;
  evidenceId: string;
  importBatchId: string;
  passages: readonly string[];
}) {
  const { ledger, blobStore, derivativeStore, evidenceId, importBatchId, passages } = input;
  const fullText = passages.join("\n");
  const storedBlob = await blobStore.put(Buffer.from(fullText, "utf8"));
  const parseJobId = `parse_${evidenceId}`;
  const artifact = {
    schemaVersion: "evidence-extraction.v1" as const,
    extractionId: parseJobId,
    evidenceId,
    sourceContentHash: storedBlob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "text" as const,
    text: fullText,
    passages: passages.map((text, idx) => ({
      locator: { kind: "text" as const, block: idx + 1, start: 0, end: text.length },
      text
    }))
  };
  const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));

  const ingested = await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${evidenceId}`,
    context: ctx(`corr_ingest_${evidenceId}`),
    payload: {
      evidenceId,
      source: { kind: "file", label: `${evidenceId}.txt`, uri: `file:///synthetic/${evidenceId}.txt` },
      contentHash: storedBlob.contentHash,
      mediaType: "text/plain",
      sizeBytes: storedBlob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);

  await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_${importBatchId}_${evidenceId}`,
    context: ctx(`corr_link_${evidenceId}`),
    payload: {
      sourceCollectionId: "src_synthetic",
      importBatchId,
      evidenceId,
      contentHash: storedBlob.contentHash,
      producer,
      occurrenceIds: [`occ_${evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);

  const parsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: "src_synthetic",
      importBatchId,
      evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: storedDerivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-12-22T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);

  return {
    contentHash: storedBlob.contentHash,
    extractionContentHash: storedDerivative.contentHash,
    parseJobId,
    ingestedEventId: ingested.id,
    parsedEventId: parsed.id,
    firstLocator: artifact.passages[0]!.locator
  };
}

async function graphSnapshot(transport: InMemoryHelixGraphTransport, databaseName: string) {
  const nodeLabels = new Set<string>([
    ...CESTUS_STABLE_KEY_EQUALITY_INDEXES.filter((s) => s.kind === "node").map((s) => s.label),
    investigativeBridgeLabel,
    "Date",
    "Occurrence",
    "Matter",
    "Hypothesis",
    WATERMARK_NODE_LABEL
  ]);
  const edgeLabels = new Set<string>([
    ...CESTUS_STABLE_KEY_EQUALITY_INDEXES.filter((s) => s.kind === "edge").map((s) => s.label),
    "PARTICIPATED_IN",
    "SUPPORTS_OCCURRENCE",
    "MATTER_INCLUDES"
  ]);
  const nodes = [];
  for (const label of nodeLabels) {
    for (const node of await transport.findNodesByLabel(databaseName, label)) {
      if (label === WATERMARK_NODE_LABEL) continue;
      nodes.push({ label: node.label, stableKey: node.stableKey, properties: node.properties });
    }
  }
  const edges = [];
  for (const label of edgeLabels) {
    for (const edge of await transport.findEdgesByLabel(databaseName, label)) {
      edges.push({
        label: edge.label,
        stableKey: edge.stableKey,
        fromStableKey: edge.fromStableKey,
        toStableKey: edge.toStableKey,
        properties: edge.properties
      });
    }
  }
  const ordered = (rows: readonly unknown[]) =>
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { nodes: ordered(nodes), edges: ordered(edges) };
}

function stubbedBm25Client(transport: InMemoryHelixGraphTransport, databaseName: string): HelixReadClient {
  return {
    async executeRead<R>(batch: ReadBatch): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes("text_search_nodes")) {
        if (!transport.hasActiveNodeTextIndex("Passage", "text")) {
          throw new HelixTextIndexError("index_not_found", "Helix text index Passage.text is not active (index_not_found).");
        }
        const queryText = /"query_text":\{"value":\{"string":"((?:\\.|[^"\\])*)"\}/.exec(json)?.[1] ?? "";
        const tokens = new Set(helixTextQueryTokens(queryText));
        const passages = (await transport.findNodesByLabel(databaseName, "Passage"))
          .filter((node) => node.databaseName === databaseName)
          .filter((node) => helixTextTokens(String(node.properties.text ?? "")).some((token) => tokens.has(token)))
          .sort((a, b) => a.stableKey.localeCompare(b.stableKey))
          .map((node) => ({ $id: node.engineId, $label: node.label, $score: 1, ...node.properties }));
        return { passages } as R;
      }
      return transport.executeRead(batch);
    }
  };
}

describe("C4 ontology write-path scaling and targeted quarantine/tombstone drop", () => {
  it("routes incremental multi-thousand-passage workbook ingest through chunked writeDelta instead of 6-RPC/passage writeBatch", async () => {
    const { blobStore, derivativeStore } = makeWorkspaceStores("cestus-c4-wb-");
    const ledger = new InMemoryEventLedger();
    await appendSource(ledger);
    await ingestMultiPassageDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_seed",
      importBatchId: "imp_001",
      passages: ["Initial seed passage for baseline sync."]
    });

    const backing = new InMemoryHelixGraphTransport();
    const deltaCalls: Array<{ nodes: number; edges: number }> = [];
    const insertNodeSpy = vi.spyOn(backing, "insertNode");
    const insertEdgeSpy = vi.spyOn(backing, "insertEdge");

    const deltaTransport = new Proxy(backing, {
      get(target, prop, receiver) {
        if (prop === "insertNewDelta") {
          return async (
            db: string,
            nodes: Parameters<NonNullable<HttpHelixGraphTransport["insertNewDelta"]>>[1],
            edges: Parameters<NonNullable<HttpHelixGraphTransport["insertNewDelta"]>>[2]
          ) => {
            deltaCalls.push({ nodes: nodes.length, edges: edges.length });
            const createdNodes: StoredHelixNode[] = [];
            for (const n of nodes) {
              createdNodes.push(await target.insertNode(db, n.label, n.stableKey, n.properties));
            }
            const createdEdges = [];
            for (const e of edges) {
              createdEdges.push(await target.insertEdge(e));
            }
            return { nodes: createdNodes, edges: createdEdges };
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });

    await syncLedgerToHelix({
      transport: deltaTransport,
      databaseName: "ws_wb_scale",
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    deltaCalls.length = 0;
    insertNodeSpy.mockClear();
    insertEdgeSpy.mockClear();

    const rowCount = 2400;
    const passages = Array.from({ length: rowCount }, (_, i) => `Synthetic ledger workbook row ${i}: vendor payout ${i * 10} USD.`);
    await ingestMultiPassageDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_workbook_2400",
      importBatchId: "imp_002",
      passages
    });

    const ensureTextSpy = vi.spyOn(backing, "ensureNodeTextIndex");
    const synced = await syncLedgerToHelix({
      transport: deltaTransport,
      databaseName: "ws_wb_scale",
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });

    expect(synced.nodesInserted).toBeGreaterThanOrEqual(rowCount + 2);
    expect(synced.edgesInserted).toBeGreaterThanOrEqual(rowCount + 2);
    expect(deltaCalls.length).toBeGreaterThanOrEqual(4);
    expect(deltaCalls.length).toBeLessThanOrEqual(10);
    expect(deltaCalls.every((call) => call.nodes + call.edges <= 1024)).toBe(true);
    expect(ensureTextSpy).toHaveBeenCalledTimes(1);

    const storedPassages = await backing.findNodesByLabel("ws_wb_scale", "Passage");
    expect(storedPassages).toHaveLength(rowCount + 1);
    expect(backing.hasActiveNodeTextIndex("Passage", "text")).toBe(true);
  });

  it("drops only the quarantined or tombstoned evidence's derived nodes and edges with zero-residual verification and rebuild parity", async () => {
    const { dir, blobStore, derivativeStore } = makeWorkspaceStores("cestus-c4-qdrop-");
    const ledger = new SQLiteEventLedger(join(dir, "ledger.sqlite"));
    try {
      await appendSource(ledger);
      const docKeep = await ingestMultiPassageDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_keep",
        importBatchId: "imp_shared",
        passages: [
          "Kept agency detention contract clause alpha.",
          "Kept agency invoice audit schedule beta."
        ]
      });
      const docQuarantine = await ingestMultiPassageDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_quarantine",
        importBatchId: "imp_shared",
        passages: [
          "Restricted Ada Morales confidential memorandum.",
          "Restricted secondary roster page."
        ]
      });
      const docSolo = await ingestMultiPassageDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_solo_batch",
        importBatchId: "imp_solo",
        passages: ["Solo production batch document to tombstone."]
      });

      const knowledge = new KnowledgeService({
        ledger,
        workspaceId: "ws_qdrop",
        resolveCitation: async () => {}
      });
      const qQuote = "Restricted Ada Morales confidential memorandum.";
      const kQuote = "Kept agency detention contract clause alpha.";

      await knowledge.execute({
        decisionId: "dec_propose_both",
        expectedRevision: (await knowledge.read()).revision,
        action: "propose",
        proposals: [
          {
            assertionId: "as_q_person",
            workspaceId: "ws_qdrop",
            schemaId: "investigation.v1",
            kind: "entity",
            predicate: "name",
            mentionId: "m_q_ada",
            entityType: "person",
            value: { type: "string", value: "Ada Morales" },
            provenance: { kind: "manual" },
            evidence: [{
              workspaceId: "ws_qdrop",
              evidenceId: "ev_quarantine",
              extractionId: docQuarantine.parseJobId,
              extractionContentHash: docQuarantine.extractionContentHash,
              passageIndex: 0,
              sourceContentHash: docQuarantine.contentHash,
              locator: docQuarantine.firstLocator,
              quote: qQuote,
              provenanceEventIds: [docQuarantine.ingestedEventId, docQuarantine.parsedEventId]
            }]
          },
          {
            assertionId: "as_k_org",
            workspaceId: "ws_qdrop",
            schemaId: "investigation.v1",
            kind: "entity",
            predicate: "name",
            mentionId: "m_k_org",
            entityType: "organization",
            value: { type: "string", value: "Kept Agency" },
            provenance: { kind: "manual" },
            evidence: [{
              workspaceId: "ws_qdrop",
              evidenceId: "ev_keep",
              extractionId: docKeep.parseJobId,
              extractionContentHash: docKeep.extractionContentHash,
              passageIndex: 0,
              sourceContentHash: docKeep.contentHash,
              locator: docKeep.firstLocator,
              quote: kQuote,
              provenanceEventIds: [docKeep.ingestedEventId, docKeep.parsedEventId]
            }]
          }
        ]
      }, actor);

      const queue = await knowledge.read();
      await knowledge.execute({
        decisionId: "dec_accept_both",
        expectedRevision: queue.revision,
        action: "review",
        reviews: queue.proposals.map((p) => ({
          assertionId: p.assertionId,
          proposalEventId: p.proposalEventId,
          action: "accept" as const,
          rationale: "Accepted synthetic test proposal."
        }))
      }, actor);

      const transport = new InMemoryHelixGraphTransport();
      const databaseName = "ws_qdrop";
      await syncLedgerToHelix({ transport, databaseName, ledger, blobStore, derivativeStore });

      await transport.insertNode("ws_other_tenant", "Passage", "passage:ev_quarantine:parse_ev_quarantine:0", {
        evidenceId: "ev_quarantine",
        sourceId: "ev_quarantine",
        text: "Same evidenceId in a completely separate tenant."
      });

      const dropDbSpy = vi.spyOn(transport, "dropDatabase");
      const recreateTextSpy = vi.spyOn(transport, "recreateNodeTextIndex");
      const dropEqSpy = vi.spyOn(transport, "dropStableKeyEqualityIndex");

      await ledger.append({
        type: "evidence.quarantined",
        version: 1,
        streamId: "governance_ev_quarantine",
        context: ctx("corr_quarantine"),
        payload: {
          evidenceId: "ev_quarantine",
          quarantineId: "quarantine_001",
          quarantinedBy: actor.id,
          reason: "Synthetic quarantine test",
          lockLevel: "all"
        }
      } as AppendableKnowledgeEvent<"evidence.quarantined">);

      const writer = createCestusHelixWriter(transport, databaseName);
      const watermarkBefore = await writer.readLatestWatermark();

      await expect(
        syncLedgerToHelix({ transport, databaseName, ledger, blobStore, derivativeStore, incrementalOnly: true })
      ).rejects.toThrow(/visibility changes require an explicit ledger rebuild/i);
      expect(await writer.readLatestWatermark()).toEqual(watermarkBefore);

      const readAllSpy = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Targeted quarantine read full ledger."));
      const qSync = await syncLedgerToHelix({ transport, databaseName, ledger, blobStore, derivativeStore })
        .finally(() => readAllSpy.mockRestore());

      expect(dropDbSpy).not.toHaveBeenCalled();
      expect(recreateTextSpy).not.toHaveBeenCalled();
      expect(dropEqSpy).not.toHaveBeenCalled();
      expect(qSync.nodesInserted).toBe(0);
      expect(qSync.edgesInserted).toBe(0);

      for (const label of ["Document", "ExtractionRecord", "Passage", "Mention", "Assertion", investigativeBridgeLabel]) {
        const rows = await transport.findNodesByLabel(databaseName, label);
        expect(rows.filter((n) => n.properties.evidenceId === "ev_quarantine" || n.properties.sourceId === "ev_quarantine")).toEqual([]);
      }
      expect(await transport.findNodesByLabel(databaseName, "Person")).toEqual([]);
      expect((await transport.findNodesByLabel(databaseName, "Organization")).map((n) => n.properties.canonicalLabel)).toEqual(["Kept Agency"]);
      expect((await transport.findNodesByLabel(databaseName, "Production")).map((n) => n.stableKey).sort()).toEqual([
        "production:src_synthetic:imp_shared",
        "production:src_synthetic:imp_solo"
      ]);
      expect(await transport.findNodesByLabel("ws_other_tenant", "Passage")).toHaveLength(1);

      const bm25Client = stubbedBm25Client(transport, databaseName);
      const restrictedContains = await queryHelixPassages(bm25Client, { databaseName, terms: ["Ada Morales"] });
      const restrictedBm25 = await queryHelixPassagesByBm25(bm25Client, { databaseName, query: "Ada Morales" });
      expect(restrictedContains.hits).toEqual([]);
      expect(restrictedBm25.hits).toEqual([]);

      const keptBm25 = await queryHelixPassagesByBm25(bm25Client, { databaseName, query: "detention contract" });
      expect(keptBm25.hits.map((h) => h.evidenceId)).toEqual(["ev_keep"]);

      const cleanAfterQuarantine = new InMemoryHelixGraphTransport();
      await rebuildHelixFromLedger({
        transport: cleanAfterQuarantine,
        databaseName,
        events: await ledger.readAll(),
        blobStore,
        derivativeStore
      });
      expect(await graphSnapshot(transport, databaseName)).toEqual(await graphSnapshot(cleanAfterQuarantine, databaseName));

      await ledger.append({
        type: "evidence.tombstoned",
        version: 1,
        streamId: "governance_ev_solo_batch",
        context: ctx("corr_tombstone_solo"),
        payload: {
          evidenceId: "ev_solo_batch",
          tombstoneId: "tombstone_solo_001",
          tombstonedBy: actor.id,
          reason: "Synthetic solo batch tombstone"
        }
      } as AppendableKnowledgeEvent<"evidence.tombstoned">);

      const readAllTombstoneSpy = vi.spyOn(ledger, "readAll").mockRejectedValue(new Error("Targeted tombstone read full ledger."));
      await syncLedgerToHelix({ transport, databaseName, ledger, blobStore, derivativeStore })
        .finally(() => readAllTombstoneSpy.mockRestore());

      expect(dropDbSpy).not.toHaveBeenCalled();
      expect((await transport.findNodesByLabel(databaseName, "Production")).map((n) => n.stableKey)).toEqual([
        "production:src_synthetic:imp_shared"
      ]);

      const cleanAfterTombstone = new InMemoryHelixGraphTransport();
      await rebuildHelixFromLedger({
        transport: cleanAfterTombstone,
        databaseName,
        events: await ledger.readAll(),
        blobStore,
        derivativeStore
      });
      expect(await graphSnapshot(transport, databaseName)).toEqual(await graphSnapshot(cleanAfterTombstone, databaseName));
      expect(await readOntologyWorkspaceFromHelix({ transport, databaseName, ledger })).toEqual(
        await readOntologyWorkspaceFromHelix({ transport: cleanAfterTombstone, databaseName, ledger })
      );
      expect(docSolo.parseJobId).toBe("parse_ev_solo_batch");
    } finally {
      ledger.close();
    }
  });

  it("fails closed to full rebuild when residual Passage rows remain after targeted drop", async () => {
    const { blobStore, derivativeStore } = makeWorkspaceStores("cestus-c4-fallback-");
    const ledger = new InMemoryEventLedger();
    await appendSource(ledger);
    await ingestMultiPassageDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_stay",
      importBatchId: "imp_001",
      passages: ["Unaffected kept passage."]
    });
    await ingestMultiPassageDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_leaky",
      importBatchId: "imp_001",
      passages: ["Passage that simulates a sticky drop failure."]
    });

    class LeakyDropTransport extends InMemoryHelixGraphTransport {
      failNextTargetedDrop = false;

      override async dropNodesByProperty(
        databaseName: string,
        filters: Parameters<InMemoryHelixGraphTransport["dropNodesByProperty"]>[1]
      ): Promise<void> {
        if (this.failNextTargetedDrop) {
          this.failNextTargetedDrop = false;
          const withoutPassages = filters.filter((f) => f.label !== "Passage");
          await super.dropNodesByProperty(databaseName, withoutPassages);
          return;
        }
        await super.dropNodesByProperty(databaseName, filters);
      }
    }

    const transport = new LeakyDropTransport();
    const databaseName = "ws_fail_closed";
    await syncLedgerToHelix({ transport, databaseName, ledger, blobStore, derivativeStore });

    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "governance_ev_leaky",
      context: ctx("corr_leaky"),
      payload: {
        evidenceId: "ev_leaky",
        quarantineId: "quarantine_leaky",
        quarantinedBy: actor.id,
        reason: "Simulate residual leak detection",
        lockLevel: "all"
      }
    } as AppendableKnowledgeEvent<"evidence.quarantined">);

    transport.failNextTargetedDrop = true;
    const dropDbSpy = vi.spyOn(transport, "dropDatabase");

    await syncLedgerToHelix({ transport, databaseName, ledger, blobStore, derivativeStore });

    expect(dropDbSpy).toHaveBeenCalledTimes(1);
    const remainingPassages = await transport.findNodesByLabel(databaseName, "Passage");
    expect(remainingPassages.map((p) => p.properties.evidenceId)).toEqual(["ev_stay"]);
    const dto = await readOntologyWorkspaceFromHelix({ transport, databaseName, ledger });
    expect(dto.documents?.map((d) => d.evidenceId)).toEqual(["ev_stay"]);
  });

  it("falls back cleanly to full rebuild when watermark is missing or extraction checkpoint metadata is incompatible", async () => {
    const { blobStore, derivativeStore } = makeWorkspaceStores("cestus-c4-missing-wm-");
    const ledger = new InMemoryEventLedger();
    await appendSource(ledger);
    await ingestMultiPassageDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_visible",
      importBatchId: "imp_001",
      passages: ["Visible document passage."]
    });
    await ingestMultiPassageDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_hidden",
      importBatchId: "imp_001",
      passages: ["Hidden document passage."]
    });
    await ledger.append({
      type: "evidence.tombstoned",
      version: 1,
      streamId: "governance_ev_hidden",
      context: ctx("corr_tomb_init"),
      payload: {
        evidenceId: "ev_hidden",
        tombstoneId: "tombstone_init",
        tombstonedBy: actor.id,
        reason: "Hidden before initial sync"
      }
    } as AppendableKnowledgeEvent<"evidence.tombstoned">);

    const freshTransport = new InMemoryHelixGraphTransport();
    const freshDropDb = vi.spyOn(freshTransport, "dropDatabase");
    await syncLedgerToHelix({
      transport: freshTransport,
      databaseName: "ws_no_wm",
      events: await ledger.readAll(),
      blobStore,
      derivativeStore
    });
    expect(freshDropDb).toHaveBeenCalledTimes(1);
    expect((await freshTransport.findNodesByLabel("ws_no_wm", "Passage")).map((p) => p.properties.evidenceId)).toEqual([
      "ev_visible"
    ]);

    const corruptedTransport = new InMemoryHelixGraphTransport();
    const allEvents = await ledger.readAll();
    await syncLedgerToHelix({
      transport: corruptedTransport,
      databaseName: "ws_bad_ckpt",
      events: allEvents.slice(0, -1),
      blobStore,
      derivativeStore
    });
    await corruptedTransport.dropNodesByProperty("ws_bad_ckpt", [
      { label: "ExtractionRecord", property: "evidenceId", values: ["ev_visible"] }
    ]);
    const corruptDropDb = vi.spyOn(corruptedTransport, "dropDatabase");
    await syncLedgerToHelix({
      transport: corruptedTransport,
      databaseName: "ws_bad_ckpt",
      events: allEvents,
      blobStore,
      derivativeStore
    });
    expect(corruptDropDb).toHaveBeenCalledTimes(1);
    expect((await corruptedTransport.findNodesByLabel("ws_bad_ckpt", "Passage")).map((p) => p.properties.evidenceId)).toEqual([
      "ev_visible"
    ]);
  });

  it("issues strictly tenant-scoped HTTP drop and zero-residual verify queries via HttpHelixGraphTransport", async () => {
    const requests: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = String(init?.body ?? "");
      requests.push(body);
      const parsed = JSON.parse(body) as {
        request_type: "read" | "write";
        query: {
          read?: { returns: string[] };
          write?: { returns: string[] };
        };
      };
      const returns = parsed.request_type === "read"
        ? parsed.query.read?.returns ?? []
        : parsed.query.write?.returns ?? [];
      const payload: Record<string, unknown[]> = {};
      for (const name of returns) payload[name] = [];
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };
    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" },
      fetchImpl
    });
    const transport = new HttpHelixGraphTransport(client);
    const writer = createCestusHelixWriter(transport, "ws_http_drop");

    const res = await writer.dropDerivedElements({
      databaseName: "ws_http_drop",
      nodeFilters: [
        { label: "Passage", property: "evidenceId", values: ["ev_secret_1"] },
        { label: "Document", property: "evidenceId", values: ["ev_secret_1"] }
      ],
      edgeSelectors: [{ edgeLabel: "CITES", stableKey: "cites:1" }],
      verifyZeroNodeFilters: [
        { label: "Passage", property: "evidenceId", values: ["ev_secret_1"] }
      ]
    });

    expect(res).toEqual({ verifiedClean: true, residualNodeCount: 0 });
    expect(requests).toHaveLength(3);
    expect(requests[0]).toContain('"drop"');
    expect(requests[0]).toContain('"_db"');
    expect(requests[0]).toContain('"ws_http_drop"');
    expect(requests[0]).toContain('"ev_secret_1"');
    expect(requests[1]).toContain('"edges_where"');
    expect(requests[1]).toContain('"CITES"');
    expect(requests[2]).toContain('"value_map"');
    expect(requests[2]).toContain('"$id","$label","_db","stableKey"');
    await transport.close();
  });
});
