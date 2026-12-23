import { HelixError, type ReadBatch, type WriteBatch } from "@helix-db/helix-db";
import { describe, expect, it, vi } from "vitest";
import {
  HELIX_HYBRID_DEFAULT_RRF_K,
  HELIX_HYBRID_MAX_ARM_K,
  HELIX_MAX_FILTER_POINT_READS,
  HelixClient,
  HelixHybridSearchError,
  HelixPointReadError,
  HelixRangeIndexError,
  InMemoryHelixGraphTransport,
  buildChunkedPointIdsReadBatches,
  buildCreateRangeIndexBatch,
  buildDropRangeIndexBatch,
  buildHybridSearchRequest,
  buildIncidentEdgesReadBatches,
  buildPointIdsReadBatch,
  buildRangePaginationBatch,
  buildShortestPathBatch,
  chunkPointIds,
  createRangeIndex,
  dropRangeIndex,
  executeHybridSearch,
  parseHybridSearchRows,
  parseShortestPathResult,
  queryEdgeRangePage,
  queryNodeRangePage,
  readEdgesByPointIds,
  readIncidentEdgesByPointIds,
  readNodesByPointIds,
  readShortestPath,
  type HelixReadClient
} from "../src/index.js";

describe("v0.0.23 native RRF hybrid search wrapper", () => {
  it("builds the exact hybrid_search_nodes AST payload with default rrf_k=60 and score projections", () => {
    const request = buildHybridSearchRequest({
      label: "TextSpan",
      tenantValue: "ws_1",
      vector: { property: "embedding", queryVector: [0.25, -0.5, 1], k: 40 },
      text: { property: "text", queryText: "mutual aid", k: 50 },
      limit: 20,
      properties: ["locator"]
    });

    expect(request.request_type).toBe("read");
    expect(request.query.read.returns).toEqual(["hits"]);
    const root = request.query.read.entries[0].query.root;
    expect(root.value_map.properties).toEqual([
      "$id",
      "$label",
      "$rrf_score",
      "$distance",
      "$score",
      "text",
      "stableKey",
      "_db",
      "locator"
    ]);
    expect(root.value_map.input).toEqual({
      hybrid_search_nodes: {
        label: "TextSpan",
        tenant_value: { value: { string: "ws_1" } },
        vector: {
          property: "embedding",
          query_vector: { value: { f32_array: [0.25, -0.5, 1] } },
          k: { literal: 40 }
        },
        text: {
          property: "text",
          query_text: { value: { string: "mutual aid" } },
          k: { literal: 50 }
        },
        rrf_k: HELIX_HYBRID_DEFAULT_RRF_K,
        limit: { literal: 20 }
      }
    });
  });

  it("builds hybrid_search_edges AST payload with custom rrf_k and edge endpoint projections", () => {
    const request = buildHybridSearchRequest({
      target: "edges",
      label: "CITES",
      vector: { property: "embedding", queryVector: [1, 0], k: 10 },
      text: { property: "note", queryText: "clause", k: 15 },
      limit: 25,
      rrfK: 30,
      binding: "edgeHits"
    });

    expect(request.query.read.returns).toEqual(["edgeHits"]);
    const entry = request.query.read.entries[0].query;
    expect(entry.name).toBe("edgeHits");
    expect(entry.root.value_map.properties).toContain("$from");
    expect(entry.root.value_map.properties).toContain("$to");
    expect(entry.root.value_map.input).toEqual({
      hybrid_search_edges: {
        label: "CITES",
        vector: {
          property: "embedding",
          query_vector: { value: { f32_array: [1, 0] } },
          k: { literal: 10 }
        },
        text: {
          property: "note",
          query_text: { value: { string: "clause" } },
          k: { literal: 15 }
        },
        rrf_k: 30,
        limit: { literal: 25 }
      }
    });
  });

  it("rejects out-of-bounds k, limit > k_vec + k_text, non-positive rrfK, and invalid arm inputs", () => {
    const base = {
      label: "TextSpan",
      vector: { property: "embedding", queryVector: [0.1, 0.2], k: 10 },
      text: { property: "text", queryText: "alpha", k: 15 },
      limit: 25
    };

    expect(() => buildHybridSearchRequest({ ...base, vector: { ...base.vector, k: 0 } })).toThrow(HelixHybridSearchError);
    expect(() =>
      buildHybridSearchRequest({ ...base, vector: { ...base.vector, k: HELIX_HYBRID_MAX_ARM_K + 1 } })
    ).toThrow(HelixHybridSearchError);
    expect(() =>
      buildHybridSearchRequest({ ...base, text: { ...base.text, k: HELIX_HYBRID_MAX_ARM_K + 1 } })
    ).toThrow(HelixHybridSearchError);
    expect(() => buildHybridSearchRequest({ ...base, limit: 26 })).toThrow(/vector\.k \+ text\.k \(25\)/);
    expect(() => buildHybridSearchRequest({ ...base, limit: 0 })).toThrow(HelixHybridSearchError);
    expect(() => buildHybridSearchRequest({ ...base, rrfK: 0 })).toThrow(HelixHybridSearchError);
    expect(() =>
      buildHybridSearchRequest({ ...base, vector: { ...base.vector, queryVector: [Number.NaN] } })
    ).toThrow(HelixHybridSearchError);
    expect(() =>
      buildHybridSearchRequest({ ...base, vector: { ...base.vector, queryVector: [] } })
    ).toThrow(HelixHybridSearchError);
    expect(() =>
      buildHybridSearchRequest({ ...base, text: { ...base.text, queryText: "   " } })
    ).toThrow(HelixHybridSearchError);
  });

  it("parses $rrf_score, optional $distance, and optional $score across mixed-arm hits", () => {
    const hits = parseHybridSearchRows(
      [
        {
          $id: 11,
          $label: "TextSpan",
          _db: "ws_1",
          stableKey: "span:11",
          text: "both arms",
          $rrf_score: 0.03278688524590164,
          $distance: 0.12,
          $score: 4.5
        },
        {
          $id: 12,
          $label: "TextSpan",
          _db: "ws_1",
          stableKey: "span:12",
          text: "vector only",
          $rrf_score: 0.016129032258064516,
          $distance: 0.25
        },
        {
          $id: 13,
          $label: "TextSpan",
          _db: "ws_1",
          stableKey: "span:13",
          text: "text only",
          $rrf_score: 0.015873015873015872,
          $score: 2.1
        }
      ],
      { label: "TextSpan", databaseName: "ws_1" }
    );

    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({
      engineId: "11",
      stableKey: "span:11",
      rrfScore: 0.03278688524590164,
      distance: 0.12,
      score: 4.5
    });
    expect(hits[1]?.distance).toBe(0.25);
    expect(hits[1]?.score).toBeUndefined();
    expect(hits[2]?.distance).toBeUndefined();
    expect(hits[2]?.score).toBe(2.1);

    expect(() => parseHybridSearchRows([{ $id: 1 }], { label: "TextSpan" })).toThrow(HelixHybridSearchError);
    expect(() => parseHybridSearchRows("bad", { label: "TextSpan" })).toThrow(HelixHybridSearchError);
  });

  it("executes via HelixClient.executeRawRead and surfaces index_not_found cleanly", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            hits: [
              {
                $id: 99,
                $label: "TextSpan",
                _db: "ws_1",
                stableKey: "span:99",
                text: "matched",
                $rrf_score: 0.03,
                $distance: 0.05,
                $score: 3.2
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "index_not_found", msg: "no vector index" }), {
          status: 404,
          headers: { "content-type": "application/json" }
        })
      );

    const client = new HelixClient({ url: "http://127.0.0.1:6969", fetchImpl: fetchMock });
    const query = {
      label: "TextSpan",
      tenantValue: "ws_1",
      vector: { property: "embedding", queryVector: [1, 0], k: 10 },
      text: { property: "text", queryText: "matched", k: 10 },
      limit: 5
    };

    const hits = await executeHybridSearch(client, query);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.engineId).toBe("99");

    await expect(executeHybridSearch(client, query)).rejects.toMatchObject({
      name: "HelixHybridSearchError",
      code: "index_not_found"
    });
  });
});

describe("v0.0.23 range index DDL and bounded range-pagination helpers", () => {
  it("builds node_range and edge_range create/drop DDL AST batches for asc and desc directions", () => {
    const nodeAsc = JSON.parse(
      buildCreateRangeIndexBatch({ kind: "node", label: "Event", property: "occurredAt" }).toQueryJson()
    );
    expect(nodeAsc.query.write.entries[0].query.root).toEqual({
      create_index: {
        spec: { node_range: { label: "Event", property: "occurredAt", direction: "asc" } },
        if_not_exists: true
      }
    });

    const nodeDesc = JSON.parse(
      buildCreateRangeIndexBatch({ kind: "node", label: "Event", property: "occurredAt", direction: "desc" }).toQueryJson()
    );
    expect(nodeDesc.query.write.entries[0].query.root.create_index.spec).toEqual({
      node_range: { label: "Event", property: "occurredAt", direction: "desc" }
    });

    const edgeDesc = JSON.parse(
      buildDropRangeIndexBatch({ kind: "edge", label: "CITES", property: "weight", direction: "desc" }).toQueryJson()
    );
    expect(edgeDesc.query.write.entries[0].query.root).toEqual({
      drop_index: {
        spec: { edge_range: { label: "CITES", property: "weight", direction: "desc" } }
      }
    });
  });

  it("supports createRangeIndex readiness polling and idempotent dropRangeIndex on index_not_found", async () => {
    const writes: WriteBatch[] = [];
    const reads: ReadBatch[] = [];
    const operationId = "01967f10-0000-7000-8000-000000000001";
    const client = {
      async executeWrite<R>(batch: WriteBatch): Promise<R> {
        writes.push(batch);
        if (writes.length === 1) {
          return {
            index: [{ kind: "accepted", operation_id: operationId, index_id: "7", generation: "1" }]
          } as R;
        }
        throw HelixError.remote(404, JSON.stringify({ error: "index_not_found", msg: "missing" }), "Not Found");
      },
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        reads.push(batch);
        return {
          operation: [
            {
              status: "succeeded",
              operation_id: operationId,
              index_id: "7",
              generation: "1",
              operation_kind: "build",
              family: "secondary",
              stage: "activate",
              attempt: 1,
              progress: { entities: "0", input_bytes: "0", output_operations: "0", output_bytes: "0" }
            }
          ]
        } as R;
      }
    };

    const receipt = await createRangeIndex(
      client,
      { kind: "node", label: "Event", property: "occurredAt", direction: "asc" },
      { pollIntervalMs: 1, maxPolls: 5, sleep: async () => {} }
    );
    expect(receipt.kind).toBe("accepted");
    expect(reads).toHaveLength(1);

    await expect(
      dropRangeIndex(client, { kind: "node", label: "Event", property: "occurredAt", direction: "asc" })
    ).resolves.toBeUndefined();
  });

  it("builds [property, $id asc] pagination AST with range bounds and keyset cursor", () => {
    const ascBatch = JSON.parse(
      buildRangePaginationBatch({
        kind: "node",
        label: "Event",
        databaseName: "ws_1",
        property: "occurredAt",
        order: "asc",
        gte: 100,
        lte: 500,
        after: { value: 250, engineId: "42" },
        limit: 25
      }).toQueryJson()
    );

    const limitStep = ascBatch.query.read.entries[0].query.root.value_map.input;
    expect(limitStep.limit.count).toEqual({ literal: 25 });
    const orderStep = limitStep.limit.input.order_by_multiple;
    expect(orderStep.orderings).toEqual([
      ["occurredAt", "asc"],
      ["$id", "asc"]
    ]);
    expect(JSON.stringify(orderStep.input.where.predicate)).toContain('"gte"');
    expect(JSON.stringify(orderStep.input.where.predicate)).toContain('"lte"');
    expect(JSON.stringify(orderStep.input.where.predicate)).toContain('"$id"');

    const descBatch = JSON.parse(
      buildRangePaginationBatch({
        kind: "edge",
        label: "CITES",
        databaseName: "ws_1",
        property: "weight",
        order: "desc",
        after: { value: 9, engineId: 7n },
        limit: 10
      }).toQueryJson()
    );
    const edgeOrderStep = descBatch.query.read.entries[0].query.root.edge_properties.input.limit.input.order_by_multiple;
    expect(edgeOrderStep.orderings).toEqual([
      ["weight", "desc"],
      ["$id", "asc"]
    ]);
    expect(JSON.stringify(edgeOrderStep.input.where.predicate)).toContain('"lt"');

    const unboundedNodeBatch = JSON.parse(
      buildRangePaginationBatch({
        kind: "node",
        label: "Event",
        databaseName: "ws_1",
        property: "occurredAt",
        limit: 10
      }).toQueryJson()
    );
    expect(
      unboundedNodeBatch.query.read.entries[0].query.root.value_map.input.limit.input.order_by_multiple.input.where.predicate
    ).toEqual({ is_not_null: { property: "occurredAt" } });

    const unboundedEdgeBatch = JSON.parse(
      buildRangePaginationBatch({
        kind: "edge",
        label: "CITES",
        databaseName: "ws_1",
        property: "weight",
        limit: 10
      }).toQueryJson()
    );
    expect(
      unboundedEdgeBatch.query.read.entries[0].query.root.edge_properties.input.limit.input.order_by_multiple.input.where.predicate
    ).toEqual({ is_not_null: { property: "weight" } });
  });

  it("rejects conflicting bounds and returns keyset nextCursor on full pages", async () => {
    expect(() =>
      buildRangePaginationBatch({
        label: "Event",
        databaseName: "ws_1",
        property: "occurredAt",
        gte: 1,
        gt: 2,
        limit: 10
      })
    ).toThrow(HelixRangeIndexError);

    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes('"edge_properties"')) {
          return {
            rows: [
              { $id: 5, $label: "CITES", $from: 1, $to: 2, _db: "ws_1", stableKey: "e:5", weight: 10 }
            ]
          } as R;
        }
        return {
          rows: [
            { $id: 10, $label: "Event", _db: "ws_1", stableKey: "ev:10", occurredAt: 100 },
            { $id: 11, $label: "Event", _db: "ws_1", stableKey: "ev:11", occurredAt: 200 }
          ]
        } as R;
      }
    };

    const fullPage = await queryNodeRangePage(client, {
      label: "Event",
      databaseName: "ws_1",
      property: "occurredAt",
      limit: 2
    });
    expect(fullPage.items).toHaveLength(2);
    expect(fullPage.nextCursor).toEqual({ value: 200, engineId: "11" });

    const partialEdgePage = await queryEdgeRangePage(client, {
      label: "CITES",
      databaseName: "ws_1",
      property: "weight",
      limit: 5
    });
    expect(partialEdgePage.items).toHaveLength(1);
    expect(partialEdgePage.nextCursor).toBeUndefined();
  });
});

describe("v0.0.23 $id point-read chunking and bidirectional shortest_path wrappers", () => {
  it("chunks $id multi_get reads at MAX_FILTER_POINT_READS = 256 and deduplicates IDs", () => {
    expect(HELIX_MAX_FILTER_POINT_READS).toBe(256);

    expect(chunkPointIds([])).toEqual([]);
    expect(chunkPointIds(["1", 1, 1n, "2"])).toEqual([[1n, 2n]]);

    const exact256 = Array.from({ length: 256 }, (_, i) => i + 1);
    expect(chunkPointIds(exact256).map((c) => c.length)).toEqual([256]);

    const ids257 = Array.from({ length: 257 }, (_, i) => i + 1);
    expect(chunkPointIds(ids257).map((c) => c.length)).toEqual([256, 1]);

    const ids600 = Array.from({ length: 600 }, (_, i) => String(i + 1));
    expect(chunkPointIds(ids600).map((c) => c.length)).toEqual([256, 256, 88]);

    expect(() => chunkPointIds(["-1"])).toThrow(HelixPointReadError);
    expect(() => chunkPointIds([1.5])).toThrow(HelixPointReadError);
    expect(() => chunkPointIds([1], { chunkSize: 257 })).toThrow(HelixPointReadError);
    expect(() =>
      buildPointIdsReadBatch({ databaseName: "ws_1", engineIds: ids257 })
    ).toThrow(/MAX_FILTER_POINT_READS/);
  });

  it("emits $id eq for single-ID read and $id is_in for multi-ID chunks, merging results across chunks", async () => {
    const singleJson = JSON.parse(
      buildPointIdsReadBatch({
        label: "TextSpan",
        databaseName: "ws_1",
        engineIds: ["7"]
      }).toQueryJson()
    );
    expect(singleJson.query.read.entries[0].query.root.value_map.input.where.predicate).toEqual({
      eq: {
        left: { property: "$id" },
        right: { constant: { i64: 7 } }
      }
    });

    const ids300 = Array.from({ length: 300 }, (_, i) => i + 1);
    const batches = buildChunkedPointIdsReadBatches({
      label: "TextSpan",
      databaseName: "ws_1",
      engineIds: ids300
    });
    expect(batches).toHaveLength(2);
    const firstChunkJson = JSON.parse(batches[0]!.toQueryJson());
    const firstIn = firstChunkJson.query.read.entries[0].query.root.value_map.input.where.predicate.is_in;
    expect(firstIn.value).toEqual({ property: "$id" });
    expect(firstIn.values.constant.array).toHaveLength(256);

    const seenBatches: ReadBatch[] = [];
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        seenBatches.push(batch);
        const idx = seenBatches.length;
        return {
          nodes: [{ $id: idx, $label: "TextSpan", _db: "ws_1", stableKey: `span:${idx}` }],
          edges: [{ $id: idx, $label: "CITES", $from: 1, $to: 2, _db: "ws_1", stableKey: `e:${idx}` }]
        } as R;
      }
    };

    const nodes = await readNodesByPointIds(client, {
      label: "TextSpan",
      databaseName: "ws_1",
      engineIds: ids300
    });
    expect(seenBatches).toHaveLength(2);
    expect(nodes.map((n) => n.stableKey)).toEqual(["span:1", "span:2"]);

    seenBatches.length = 0;
    const edges = await readEdgesByPointIds(client, {
      label: "CITES",
      databaseName: "ws_1",
      engineIds: ids300
    });
    expect(seenBatches).toHaveLength(2);
    expect(edges.map((e) => e.stableKey)).toEqual(["e:1", "e:2"]);
  });

  it("builds bidirectional shortest_path AST and parses node ID paths", async () => {
    const batchJson = JSON.parse(
      buildShortestPathBatch({
        sourceEngineId: "10",
        targetEngineId: 42n,
        maxDepth: 5,
        edgeLabel: "CITES",
        direction: "both"
      }).toQueryJson()
    );
    expect(batchJson.request_type).toBe("read");
    expect(batchJson.query.read.entries[0].query.root).toEqual({
      shortest_path: {
        source: { ids: [10] },
        target: { ids: [42] },
        label: "CITES",
        direction: "both",
        max_depth: 5
      }
    });

    expect(parseShortestPathResult([10n, 25n, 42n])).toEqual({
      found: true,
      hopCount: 2,
      nodeEngineIds: ["10", "25", "42"]
    });
    expect(parseShortestPathResult([])).toEqual({
      found: false,
      nodeEngineIds: []
    });
    expect(() =>
      buildShortestPathBatch({ sourceEngineId: 1, targetEngineId: 2, maxDepth: 0 })
    ).toThrow(HelixPointReadError);

    const client: HelixReadClient = {
      async executeRead<R>(): Promise<R> {
        return { path: [10, 17, 42] } as R;
      }
    };
    const path = await readShortestPath(client, {
      sourceEngineId: 10,
      targetEngineId: 42,
      maxDepth: 4,
      direction: "out"
    });
    expect(path).toEqual({ found: true, hopCount: 2, nodeEngineIds: ["10", "17", "42"] });
  });

  it("executes descending and keyset-paginated node range queries natively in InMemoryHelixGraphTransport", async () => {
    const transport = new InMemoryHelixGraphTransport();
    await transport.insertNode("ws_range", "Checkpoint", "cp:1", { seq: 1 });
    await transport.insertNode("ws_range", "Checkpoint", "cp:4a", { seq: 4 });
    await transport.insertNode("ws_range", "Checkpoint", "cp:4b", { seq: 4 });
    await transport.insertNode("ws_range", "Checkpoint", "cp:2", { seq: 2 });
    await transport.insertNode("ws_other", "Checkpoint", "cp:99", { seq: 99 });

    const topTwo = await transport.findNodesByRange({
      label: "Checkpoint",
      databaseName: "ws_range",
      property: "seq",
      gte: 0,
      order: "desc",
      limit: 2
    });
    expect(topTwo.map((node) => node.stableKey)).toEqual(["cp:4a", "cp:4b"]);

    const page1 = await queryNodeRangePage(transport, {
      label: "Checkpoint",
      databaseName: "ws_range",
      property: "seq",
      gte: 1,
      order: "desc",
      limit: 2
    });
    expect(page1.items.map((node) => node.stableKey)).toEqual(["cp:4a", "cp:4b"]);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await queryNodeRangePage(transport, {
      label: "Checkpoint",
      databaseName: "ws_range",
      property: "seq",
      gte: 1,
      order: "desc",
      after: page1.nextCursor!,
      limit: 2
    });
    expect(page2.items.map((node) => node.stableKey)).toEqual(["cp:2", "cp:1"]);
  });

  it("executes bidirectional shortest_path, chunked $id point reads, and incident edge hydration in InMemoryHelixGraphTransport", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const n1 = await transport.insertNode("ws_sp", "Document", "doc:1", { title: "A" });
    const n2 = await transport.insertNode("ws_sp", "IdentifierHub", "hub:contract:c1", { hubKind: "contract" });
    const n3 = await transport.insertNode("ws_sp", "Document", "doc:2", { title: "B" });
    const n4 = await transport.insertNode("ws_sp", "IdentifierHub", "hub:vendor:v1", { hubKind: "vendor" });
    const n5 = await transport.insertNode("ws_sp", "Document", "doc:3", { title: "C" });
    await transport.insertEdge({
      databaseName: "ws_sp",
      fromLabel: "Document",
      fromStableKey: "doc:1",
      edgeLabel: "LINKED_TO_HUB",
      stableKey: "e:1",
      toLabel: "IdentifierHub",
      toStableKey: "hub:contract:c1",
      properties: {}
    });
    await transport.insertEdge({
      databaseName: "ws_sp",
      fromLabel: "Document",
      fromStableKey: "doc:2",
      edgeLabel: "LINKED_TO_HUB",
      stableKey: "e:2",
      toLabel: "IdentifierHub",
      toStableKey: "hub:contract:c1",
      properties: {}
    });
    await transport.insertEdge({
      databaseName: "ws_sp",
      fromLabel: "Document",
      fromStableKey: "doc:2",
      edgeLabel: "LINKED_TO_HUB",
      stableKey: "e:3",
      toLabel: "IdentifierHub",
      toStableKey: "hub:vendor:v1",
      properties: {}
    });
    await transport.insertEdge({
      databaseName: "ws_sp",
      fromLabel: "Document",
      fromStableKey: "doc:3",
      edgeLabel: "LINKED_TO_HUB",
      stableKey: "e:4",
      toLabel: "IdentifierHub",
      toStableKey: "hub:vendor:v1",
      properties: {}
    });

    const sp = await readShortestPath(transport, {
      sourceEngineId: n1.engineId!,
      targetEngineId: n5.engineId!,
      maxDepth: 4,
      direction: "both"
    });
    expect(sp).toEqual({
      found: true,
      hopCount: 4,
      nodeEngineIds: [n1.engineId!, n2.engineId!, n3.engineId!, n4.engineId!, n5.engineId!]
    });

    const hydrated = await readNodesByPointIds(transport, {
      databaseName: "ws_sp",
      engineIds: sp.nodeEngineIds
    });
    expect(hydrated.map((node) => node.stableKey)).toEqual([
      "doc:1",
      "hub:contract:c1",
      "doc:2",
      "hub:vendor:v1",
      "doc:3"
    ]);

    const inEdges = await readIncidentEdgesByPointIds(transport, {
      databaseName: "ws_sp",
      nodeEngineIds: [n2.engineId!, n4.engineId!],
      direction: "in",
      edgeLabel: "LINKED_TO_HUB"
    });
    expect(inEdges.map((edge) => edge.stableKey).sort()).toEqual(["e:1", "e:2", "e:3", "e:4"]);

    const ids300 = Array.from({ length: 300 }, (_, i) => i + 1);
    expect(
      buildIncidentEdgesReadBatches({
        databaseName: "ws_sp",
        nodeEngineIds: ids300,
        direction: "both"
      })
    ).toHaveLength(2);
  });
});
