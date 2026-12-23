import { describe, expect, it, vi } from "vitest";
import {
  AppendOnlyHelixWriter,
  DEFAULT_WATERMARK_AUDIT_TAIL,
  HelixAppendOnlyError,
  HelixClient,
  HelixTelemetryPreconditionError,
  HelixWatermarkReadError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  sha256ContentHash
} from "../../helix-contrib/src/index.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import {
  createCestusHelixWriter,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import { CESTUS_HELIX_ALLOWLIST, CESTUS_RANGE_INDEXES, CESTUS_WATERMARK_REVISION_RANGE_INDEX } from "../src/helix-schema.js";
import { ledgerWatermarkFromEvents, readHelixWatermark } from "../src/helix-watermark.js";

const actor = { id: "actor_c9", kind: "human" as const, label: "Synthetic C9 Operator" };

function ctx(correlationId: string) {
  return {
    actor,
    occurredAt: "2026-12-22T12:00:00.000Z",
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}

describe("C9 watermark range indexing and bounded audit-tail pruning", () => {
  it("prunes superseded watermark nodes beyond the bounded audit tail during incremental sync", async () => {
    const ledger = new InMemoryEventLedger();
    const transport = new InMemoryHelixGraphTransport();
    const databaseName = "ws_c9_prune";

    const registered = await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_c9",
      context: ctx("corr_reg"),
      payload: {
        sourceCollectionId: "src_c9",
        label: "Synthetic C9 Source 0",
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/c9",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);
    await syncLedgerToHelix({ transport, databaseName, ledger });
    expect(transport.installedRangeIndexes()).toEqual(CESTUS_RANGE_INDEXES);

    for (let step = 1; step <= 9; step += 1) {
      if (step % 2 === 1) {
        await ledger.append({
          type: "evidence.ingested",
          version: 1,
          streamId: `evidence_ev_c9_${step}`,
          context: ctx(`corr_ev_${step}`),
          payload: {
            evidenceId: `ev_c9_${step}`,
            source: { kind: "manual", label: `Synthetic evidence ${step}` },
            contentHash: sha256ContentHash(`Synthetic payload ${step}`),
            sizeBytes: 20,
            mediaType: "text/plain"
          }
        } as AppendableKnowledgeEvent<"evidence.ingested">);
      } else {
        await ledger.append({
          type: "ingestion.source.label.updated",
          version: 1,
          streamId: "ingestion_source_src_c9",
          context: { ...ctx(`corr_label_${step}`), causationId: registered.id },
          payload: {
            sourceCollectionId: "src_c9",
            label: `Synthetic C9 Source ${step}`,
            previousLabel: `Synthetic C9 Source ${step - 2}`,
            rationale: "Synthetic label update",
            actor
          }
        } as AppendableKnowledgeEvent<"ingestion.source.label.updated">);
      }

      await syncLedgerToHelix({ transport, databaseName, ledger });
      const storedWatermarks = await transport.findNodesByLabel(databaseName, WATERMARK_NODE_LABEL);
      const expectedCount = Math.min(step + 1, DEFAULT_WATERMARK_AUDIT_TAIL);
      expect(storedWatermarks).toHaveLength(expectedCount);
    }

    const finalWatermarks = await transport.findNodesByLabel(databaseName, WATERMARK_NODE_LABEL);
    const remainingRevisions = finalWatermarks
      .map((node) => Number(node.properties.revision))
      .sort((a, b) => a - b);
    expect(remainingRevisions).toEqual([6, 7, 8, 9, 10]);

    const events = await ledger.readAll();
    const expectedHead = ledgerWatermarkFromEvents(events);
    const rangeHead = await readHelixWatermark(transport, databaseName, { requireProvenance: true });
    expect(rangeHead).toEqual({
      revision: expectedHead.revision,
      lastAuthorityId: expectedHead.lastEventId,
      logDigest: expectedHead.logDigest
    });
    const writer = createCestusHelixWriter(transport, databaseName);
    expect(await writer.readLatestWatermark()).toMatchObject({
      revision: expectedHead.revision,
      lastAuthorityId: expectedHead.lastEventId,
      logDigest: expectedHead.logDigest
    });

    const workspace = await readOntologyWorkspaceFromHelix({ transport, databaseName, ledger });
    expect(workspace.status).toBe("ready");
    expect(workspace.documents).toHaveLength(5);
  });

  it("enforces strict monotonicity, fail-closed tie detection, and telemetry guards on watermark pruning", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const databaseName = "ws_c9_guards";
    const writer = createCestusHelixWriter(transport, databaseName);

    for (let rev = 1; rev <= 6; rev += 1) {
      await writer.appendWatermark({
        revision: rev,
        lastAuthorityId: `evt_${rev}`,
        logDigest: sha256ContentHash(`rev_${rev}`),
        provenance: { sourceId: databaseName, sourceEventId: `evt_${rev}`, authorityId: `evt_${rev}` }
      });
    }

    await expect(writer.pruneSupersededWatermarks(7)).rejects.toThrow(HelixAppendOnlyError);
    expect(await transport.findNodesByLabel(databaseName, WATERMARK_NODE_LABEL)).toHaveLength(6);

    const conflictingDigest = sha256ContentHash("rev_6_tie");
    await transport.insertNode(databaseName, WATERMARK_NODE_LABEL, `watermark:6:evt_6_tie:${conflictingDigest}`, {
      revision: 6,
      lastAuthorityId: "evt_6_tie",
      logDigest: conflictingDigest,
      sourceId: databaseName,
      sourceEventId: "evt_6_tie",
      authorityId: "evt_6_tie"
    });
    await expect(writer.pruneSupersededWatermarks(6)).rejects.toThrow(HelixWatermarkReadError);
    expect(await transport.findNodesByLabel(databaseName, WATERMARK_NODE_LABEL)).toHaveLength(7);

    const dbThreeTied = "ws_c9_three_tied";
    const threeWriter = createCestusHelixWriter(transport, dbThreeTied);
    for (let rev = 1; rev <= 5; rev += 1) {
      await threeWriter.appendWatermark({
        revision: rev,
        lastAuthorityId: `evt_${rev}`,
        logDigest: sha256ContentHash(`three_${rev}`),
        provenance: { sourceId: dbThreeTied, sourceEventId: `evt_${rev}`, authorityId: `evt_${rev}` }
      });
    }
    const agreedSixDigest = sha256ContentHash("three_6_agreed");
    const conflictingSixDigest = sha256ContentHash("three_6_conflict");
    await transport.insertNode(dbThreeTied, WATERMARK_NODE_LABEL, "watermark:6:copy1", {
      revision: 6,
      lastAuthorityId: "evt_6",
      logDigest: agreedSixDigest,
      sourceId: dbThreeTied,
      sourceEventId: "evt_6",
      authorityId: "evt_6"
    });
    await transport.insertNode(dbThreeTied, WATERMARK_NODE_LABEL, "watermark:6:copy2", {
      revision: 6,
      lastAuthorityId: "evt_6",
      logDigest: agreedSixDigest,
      sourceId: dbThreeTied,
      sourceEventId: "evt_6",
      authorityId: "evt_6"
    });
    await transport.insertNode(dbThreeTied, WATERMARK_NODE_LABEL, "watermark:6:conflict3", {
      revision: 6,
      lastAuthorityId: "evt_6_fork",
      logDigest: conflictingSixDigest,
      sourceId: dbThreeTied,
      sourceEventId: "evt_6_fork",
      authorityId: "evt_6_fork"
    });
    await expect(threeWriter.readLatestWatermark()).rejects.toThrow(HelixWatermarkReadError);
    await expect(threeWriter.pruneSupersededWatermarks(6)).rejects.toThrow(HelixWatermarkReadError);
    expect(await transport.findNodesByLabel(dbThreeTied, WATERMARK_NODE_LABEL)).toHaveLength(8);

    const telemetryBlockedTransport = new InMemoryHelixGraphTransport({ env: {} });
    const blockedWriter = createCestusHelixWriter(telemetryBlockedTransport, "ws_blocked");
    await expect(blockedWriter.pruneSupersededWatermarks(1)).rejects.toThrow(HelixTelemetryPreconditionError);

    await expect(
      writer.dropDerivedElements({
        databaseName,
        nodeFilters: [{ label: WATERMARK_NODE_LABEL, property: "stableKey", values: ["watermark:1"] }],
        verifyZeroNodeFilters: []
      })
    ).rejects.toThrow(HelixAppendOnlyError);
  });

  it("issues node_range DDL and bounded revision drop AST over HttpHelixGraphTransport", async () => {
    const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === "string" ? init.body : "{}";
      const parsedBody = JSON.parse(bodyText) as Record<string, unknown>;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers, body: parsedBody });

      if (bodyText.includes("create_index")) {
        return new Response(JSON.stringify({ index: [{ kind: "already_active", index_id: "11", generation: "1" }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (bodyText.includes("order_by_multiple")) {
        const rows = [10, 9, 8, 7, 6, 5].map((rev) => ({
          $id: rev,
          $label: WATERMARK_NODE_LABEL,
          _db: "ws_http_c9",
          stableKey: `watermark:${rev}:evt_${rev}:${sha256ContentHash(`http_${rev}`)}`,
          revision: rev,
          lastAuthorityId: `evt_${rev}`,
          logDigest: sha256ContentHash(`http_${rev}`),
          sourceId: "ws_http_c9",
          sourceEventId: `evt_${rev}`,
          authorityId: `evt_${rev}`
        }));
        return new Response(JSON.stringify({ nodes: rows }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ pruned: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" },
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    const transport = new HttpHelixGraphTransport(client);
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "ws_http_c9",
      allowlist: CESTUS_HELIX_ALLOWLIST,
      rangeIndexes: [CESTUS_WATERMARK_REVISION_RANGE_INDEX]
    });

    await writer.ensureRangeIndexes();
    await writer.ensureRangeIndexes();
    const createRequests = requests.filter((req) => JSON.stringify(req.body).includes("create_index"));
    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]!.headers["x-helix-await-durable"]).toBe("true");
    expect(JSON.stringify(createRequests[0]!.body)).toContain(`"node_range"`);
    expect(JSON.stringify(createRequests[0]!.body)).toContain(`"property":"revision"`);
    expect(JSON.stringify(createRequests[0]!.body)).toContain(`"direction":"desc"`);

    const pruned = await writer.pruneSupersededWatermarks(10, 5);
    expect(pruned).toEqual({ pruned: true, cutoffRevision: 6 });

    const dropRequests = requests.filter((req) => JSON.stringify(req.body).includes(`"drop"`));
    expect(dropRequests).toHaveLength(1);
    expect(dropRequests[0]!.headers["x-helix-await-durable"]).toBe("true");
    const dropJson = JSON.stringify(dropRequests[0]!.body);
    expect(dropJson).toContain(`"_AppendOnlyWatermark"`);
    expect(dropJson).toContain(`"gte"`);
    expect(dropJson).toContain(`"lt"`);
    expect(dropJson).toContain(`"i64":6`);
  });

  it("preserves global range indexes across rebuilds unless recreateRangeIndexes is requested", async () => {
    const ledger = new InMemoryEventLedger();
    await ledger.append({
      type: "ontology.pack.installed",
      version: 1,
      streamId: "pack_core",
      context: ctx("corr_pack"),
      payload: { packName: "core", packVersion: "0.1.0", scope: "core" }
    });
    const events = await ledger.readAll();
    const transport = new InMemoryHelixGraphTransport();
    const dropRangeSpy = vi.spyOn(transport, "dropRangeIndex");
    const ensureRangeSpy = vi.spyOn(transport, "ensureRangeIndex");

    await rebuildHelixFromLedger({ transport, databaseName: "ws_rebuild_a", events });
    expect(dropRangeSpy).not.toHaveBeenCalled();
    expect(ensureRangeSpy).toHaveBeenCalledTimes(CESTUS_RANGE_INDEXES.length);
    expect(transport.installedRangeIndexes()).toEqual(CESTUS_RANGE_INDEXES);

    const writer = createCestusHelixWriter(transport, "ws_rebuild_a");
    await writer.rebuild("ws_rebuild_a", [], undefined, { recreateRangeIndexes: true });
    expect(dropRangeSpy).toHaveBeenCalledTimes(CESTUS_RANGE_INDEXES.length);
  });
});
