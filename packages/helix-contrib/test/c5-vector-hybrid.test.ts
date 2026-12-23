import { describe, expect, it, vi } from "vitest";
import {
  AppendOnlyHelixWriter,
  HELIX_HYBRID_DEFAULT_RRF_K,
  HelixClient,
  HelixHybridSearchError,
  HelixVectorIndexError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  buildCreateNodeVectorIndexBatch,
  buildDropNodeVectorIndexBatch,
  buildHybridSearchBatchRequest,
  dropNodeVectorIndex,
  ensureNodeVectorIndex,
  executeHybridSearch,
  executeHybridSearchBatch,
  recreateNodeVectorIndex,
  sha256ContentHash,
  type NodeVectorIndexSpec
} from "../src/index.js";

const env = { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };

const vectorSpec: NodeVectorIndexSpec = {
  label: "TextSpan",
  property: "embedding",
  dimension: 3,
  metric: "cosine",
  tenantProperty: "_db"
};

describe("node_vector index DDL and lifecycle", () => {
  it("builds valid node_vector create and drop batches and rejects invalid specs", () => {
    const createJson = JSON.parse(buildCreateNodeVectorIndexBatch(vectorSpec).toQueryJson()) as {
      request_type: string;
      query: { write: { entries: Array<{ query: { root: { create_index: { spec: { node_vector: Record<string, unknown> }; if_not_exists: boolean } } } }> } };
    };
    expect(createJson.request_type).toBe("write");
    const createIndex = createJson.query.write.entries[0]!.query.root.create_index;
    expect(createIndex.if_not_exists).toBe(true);
    expect(createIndex.spec.node_vector).toEqual({
      label: "TextSpan",
      property: "embedding",
      dimension: 3,
      metric: "cosine",
      tenant_property: "_db"
    });

    const dropJson = JSON.parse(buildDropNodeVectorIndexBatch(vectorSpec).toQueryJson()) as {
      query: { write: { entries: Array<{ query: { root: { drop_index: { spec: { node_vector: Record<string, unknown> } } } } }> } };
    };
    expect(dropJson.query.write.entries[0]!.query.root.drop_index.spec.node_vector).toEqual({
      label: "TextSpan",
      property: "embedding",
      dimension: 3,
      metric: "cosine",
      tenant_property: "_db"
    });

    expect(() =>
      buildCreateNodeVectorIndexBatch({ ...vectorSpec, dimension: 0 })
    ).toThrow(HelixVectorIndexError);
    expect(() =>
      buildCreateNodeVectorIndexBatch({ ...vectorSpec, metric: "hamming" as "cosine" })
    ).toThrow(HelixVectorIndexError);
  });

  it("handles already_active, async operation polling, index_definition_conflict, and idempotent drop", async () => {
    const alreadyActiveClient = {
      executeWrite: vi.fn().mockResolvedValueOnce({ index: [{ kind: "already_active", index_id: "3", generation: "1" }] }),
      executeRead: vi.fn()
    };
    const receipt = await ensureNodeVectorIndex(alreadyActiveClient, vectorSpec);
    expect(receipt.kind).toBe("already_active");
    expect(alreadyActiveClient.executeRead).not.toHaveBeenCalled();

    const opId = "11111111-1111-4111-8111-111111111111";
    const pollingClient = {
      executeWrite: vi.fn().mockResolvedValueOnce({
        index: [{ kind: "accepted", operation_id: opId, index_id: "7", generation: "1" }]
      }),
      executeRead: vi
        .fn()
        .mockResolvedValueOnce({
          operation: [{
            status: "running",
            operation_id: opId,
            index_id: "7",
            generation: "1",
            operation_kind: "build",
            family: "vector",
            stage: "scan",
            attempt: 1,
            progress: { entities: "0", input_bytes: "0", output_operations: "0", output_bytes: "0" }
          }]
        })
        .mockResolvedValueOnce({
          operation: [{
            status: "succeeded",
            operation_id: opId,
            index_id: "7",
            generation: "1",
            operation_kind: "build",
            family: "vector",
            stage: "activate",
            attempt: 1,
            progress: { entities: "1", input_bytes: "12", output_operations: "1", output_bytes: "12" }
          }]
        })
    };
    await ensureNodeVectorIndex(pollingClient, vectorSpec, { pollIntervalMs: 0, sleep: async () => {} });
    expect(pollingClient.executeRead).toHaveBeenCalledTimes(2);

    const conflictClient = {
      executeWrite: vi.fn().mockRejectedValueOnce(new Error("index_definition_conflict")),
      executeRead: vi.fn()
    };
    await expect(ensureNodeVectorIndex(conflictClient, vectorSpec)).rejects.toMatchObject({
      code: "index_definition_conflict"
    });

    const missingDropClient = {
      executeWrite: vi.fn().mockRejectedValueOnce(new Error("index_not_found")),
      executeRead: vi.fn()
    };
    await expect(dropNodeVectorIndex(missingDropClient, vectorSpec)).resolves.toBeUndefined();

    const recreateClient = {
      executeWrite: vi
        .fn()
        .mockRejectedValueOnce(new Error("index_not_found"))
        .mockResolvedValueOnce({ index: [{ kind: "already_active", index_id: "9", generation: "2" }] }),
      executeRead: vi.fn()
    };
    await recreateNodeVectorIndex(
      recreateClient,
      { ...vectorSpec, dimension: 4 },
      {},
      vectorSpec
    );
    expect(recreateClient.executeWrite).toHaveBeenCalledTimes(2);
  });

  it("encodes vector properties as f32_array on the wire in HttpHelixGraphTransport", async () => {
    const capturedBodies: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      capturedBodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({
          n0: [{ $id: 42, $label: "TextSpan", _db: "db_1", stableKey: "span:1" }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const client = new HelixClient({ url: "http://127.0.0.1:6969", env, fetchImpl: fetchMock });
    const transport = new HttpHelixGraphTransport(client);
    const written = await transport.insertFreshReplayNodes("db_1", [
      {
        label: "TextSpan",
        stableKey: "span:1",
        properties: { text: "alpha" },
        vectors: { embedding: [0.25, 0.5, 0.75] }
      }
    ]);
    expect(written).toHaveLength(1);
    expect(written[0]?.vectors?.embedding).toEqual([0.25, 0.5, 0.75]);
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toContain('"f32_array":[0.25,0.5,0.75]');
  });
});

describe("batched hybrid_search_nodes and in-memory RRF execution", () => {
  it("packs multiple hybrid_search_nodes queries into one raw read batch", () => {
    const request = buildHybridSearchBatchRequest([
      {
        label: "TextSpan",
        tenantValue: "db_a",
        vector: { property: "embedding", queryVector: [1, 0, 0], k: 10 },
        text: { property: "text", queryText: "contract renewal", k: 10 },
        limit: 5
      },
      {
        label: "TextSpan",
        tenantValue: "db_a",
        vector: { property: "embedding", queryVector: [0, 1, 0], k: 10 },
        text: { property: "text", queryText: "facility transfer", k: 10 },
        limit: 5
      }
    ]);
    expect(request.query.read.entries).toHaveLength(2);
    expect(request.query.read.returns).toEqual(["hits_0", "hits_1"]);
    expect(() => buildHybridSearchBatchRequest([])).toThrow(HelixHybridSearchError);
    expect(() =>
      buildHybridSearchBatchRequest([
        {
          label: "TextSpan",
          vector: { property: "embedding", queryVector: [1, 0], k: 5 },
          text: { property: "text", queryText: "a", k: 5 },
          limit: 5,
          binding: "dup"
        },
        {
          label: "TextSpan",
          vector: { property: "embedding", queryVector: [0, 1], k: 5 },
          text: { property: "text", queryText: "b", k: 5 },
          limit: 5,
          binding: "dup"
        }
      ])
    ).toThrow(HelixHybridSearchError);
  });

  it("ranks hybrid RRF results in memory across semantic-only, lexical-only, and both-arm matches with tenant isolation", async () => {
    const transport = new InMemoryHelixGraphTransport({ env });
    await transport.ensureNodeTextIndex({ label: "TextSpan", property: "text", tenantProperty: "_db" });
    await transport.ensureNodeVectorIndex(vectorSpec);

    await transport.insertNode("db_a", "TextSpan", "span:both", { text: "sole source procurement waiver" }, { embedding: [0.98, 0.2, 0] });
    await transport.insertNode("db_a", "TextSpan", "span:semantic", { text: "uncompeted vendor arrangement" }, { embedding: [1, 0, 0] });
    await transport.insertNode("db_a", "TextSpan", "span:lexical", { text: "procurement ledger footnote" }, { embedding: [0, 0, 1] });
    await transport.insertNode("db_other", "TextSpan", "span:foreign", { text: "sole source procurement waiver" }, { embedding: [1, 0, 0] });

    const hits = await executeHybridSearch(transport, {
      label: "TextSpan",
      tenantValue: "db_a",
      vector: { property: "embedding", queryVector: [1, 0, 0], k: 2 },
      text: { property: "text", queryText: "sole source procurement", k: 2 },
      limit: 4,
      rrfK: HELIX_HYBRID_DEFAULT_RRF_K
    });

    expect(hits.map((hit) => hit.stableKey)).toEqual(["span:both", "span:semantic", "span:lexical"]);
    expect(hits.every((hit) => hit.databaseName === "db_a")).toBe(true);
    expect(hits[0]?.distance).toBeDefined();
    expect(hits[0]?.score).toBeDefined();
    expect(hits[1]?.distance).toBeDefined();
    expect(hits[1]?.score).toBeUndefined();
    expect(hits[2]?.distance).toBeUndefined();
    expect(hits[2]?.score).toBeDefined();

    const batchResults = await executeHybridSearchBatch(transport, [
      {
        label: "TextSpan",
        tenantValue: "db_a",
        vector: { property: "embedding", queryVector: [1, 0, 0], k: 2 },
        text: { property: "text", queryText: "sole source", k: 2 },
        limit: 2
      },
      {
        label: "TextSpan",
        tenantValue: "db_a",
        vector: { property: "embedding", queryVector: [0, 0, 1], k: 1 },
        text: { property: "text", queryText: "footnote", k: 1 },
        limit: 1
      }
    ]);
    expect(batchResults).toHaveLength(2);
    expect(batchResults[0]![0]?.stableKey).toBe("span:both");
    expect(batchResults[1]![0]?.stableKey).toBe("span:lexical");
  });

  it("throws index_not_found when vector index is inactive and preserves vector index idempotency on rebuild", async () => {
    const transport = new InMemoryHelixGraphTransport({ env });
    await transport.ensureNodeTextIndex({ label: "TextSpan", property: "text", tenantProperty: "_db" });
    await transport.insertNode("db_a", "TextSpan", "span:1", { text: "alpha" }, { embedding: [1, 0, 0] });

    await expect(
      executeHybridSearch(transport, {
        label: "TextSpan",
        tenantValue: "db_a",
        vector: { property: "embedding", queryVector: [1, 0, 0], k: 2 },
        text: { property: "text", queryText: "alpha", k: 2 },
        limit: 2
      })
    ).rejects.toMatchObject({ code: "index_not_found" });

    const dropSpy = vi.spyOn(transport, "dropNodeVectorIndex");
    const ensureSpy = vi.spyOn(transport, "ensureNodeVectorIndex");
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_a",
      allowlist: [],
      textIndexes: [{ label: "TextSpan", property: "text", tenantProperty: "_db" }],
      vectorIndexes: [vectorSpec]
    });
    const entry = {
      kind: "text-span" as const,
      label: "TextSpan",
      stableKey: "span:1",
      locator: "page:1",
      text: "alpha",
      provenance: {
        sourceId: "doc_1",
        contentHash: sha256ContentHash("alpha"),
        authorityId: "evt_1"
      },
      vectors: { embedding: [1, 0, 0] }
    };
    await writer.rebuild("db_a", [entry]);
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(dropSpy).not.toHaveBeenCalled();

    await writer.rebuild("db_a", [entry], undefined, {
      recreateVectorIndexes: true,
      previousVectorIndexes: [vectorSpec]
    });
    expect(dropSpy).toHaveBeenCalledTimes(1);
  });
});
