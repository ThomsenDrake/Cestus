import { readFileSync } from "node:fs";
import { HelixError, g, readBatch, writeBatch } from "@helix-db/helix-db";
import { describe, expect, it } from "vitest";
import {
  AppendOnlyHelixWriter,
  EndpointAllowlist,
  HELIX_TEXT_SEARCH_LIMIT,
  HelixClientError,
  HelixTelemetryPreconditionError,
  HelixTextIndexError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  buildCreateNodeTextIndexBatch,
  buildDropNodeTextIndexBatch,
  buildNodeTextSearchBatch,
  buildNodeTextSearchMultiBatch,
  createNodeTextIndex,
  recreateNodeTextIndex,
  helixTextQueryTokens,
  helixTextTokens,
  readNodesContainingAny,
  searchNodeTextIndex,
  searchNodeTextIndexBatch,
  sha256ContentHash,
  type NodeTextIndexSpec,
  type ProvenanceRecord,
  type ReplayLogEntry
} from "../src/index.js";

const NOTE_INDEX: NodeTextIndexSpec = Object.freeze({
  label: "Note",
  property: "body",
  tenantProperty: "_db"
});

const PROVENANCE: ProvenanceRecord = {
  sourceId: "source_001",
  contentHash: sha256ContentHash("bm25-source"),
  authorityId: "auth_001"
};

const ALLOWLIST = new EndpointAllowlist([{ fromLabel: "Note", edgeLabel: "LINKS", toLabel: "Note" }]);

describe("helix text index batches", () => {
  it("uses the 4.1.0 BM25 calls and does not emit a vector index", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../../node_modules/@helix-db/helix-db/package.json", import.meta.url), "utf8")
    ) as { version: string };
    expect(pkg.version).toBe("4.1.0");
    expect(typeof g().createTextIndexNodes).toBe("function");
    expect(typeof g().textSearchNodes).toBe("function");

    const create = buildCreateNodeTextIndexBatch(NOTE_INDEX);
    const expectedCreate = writeBatch()
      .varAs("index", g().createTextIndexNodes("Note", "body", "_db"))
      .returning(["index"]);
    expect(create.toQueryJson()).toBe(expectedCreate.toQueryJson());
    const createJson = JSON.parse(create.toQueryJson()) as { request_type: string };
    expect(createJson.request_type).toBe("write");
    expect(create.toQueryJson()).toContain('"if_not_exists":true');
    expect(create.toQueryJson()).toContain("node_text");
    expect(create.toQueryJson()).not.toContain("vector");

    const search = buildNodeTextSearchBatch({
      label: "Note",
      property: "body",
      tenantValue: "db_bm25",
      queryText: "task force",
      k: HELIX_TEXT_SEARCH_LIMIT,
      properties: ["locator"]
    });
    const expectedSearch = readBatch()
      .varAs(
        "hits",
        g()
          .textSearchNodes("Note", "body", "task force", HELIX_TEXT_SEARCH_LIMIT, "db_bm25")
          .valueMap(["$id", "$label", "$score", "body", "stableKey", "_db", "locator"])
      )
      .returning(["hits"]);
    expect(search.toQueryJson()).toBe(expectedSearch.toQueryJson());
    expect(JSON.parse(search.toQueryJson()).request_type).toBe("read");
    expect(search.toQueryJson()).not.toContain("vector");
    expect(helixTextQueryTokens("287(g) 287(g)")).toEqual(["287", "g"]);
  });

  it("fails a search closed when the server reports index_not_found", async () => {
    const client = {
      async executeRead<R>(): Promise<R> {
        throw new HelixClientError(
          "Helix read query failed: got error from server: index is not active",
          HelixError.remote(400, JSON.stringify({ code: "index_not_found", message: "index is not active" }), "Bad Request")
        );
      }
    };

    await expect(
      searchNodeTextIndex(client, {
        label: "Note",
        property: "body",
        tenantValue: "db_bm25",
        queryText: "task force",
        k: 5
      })
    ).rejects.toMatchObject({
      name: "HelixTextIndexError",
      code: "index_not_found"
    });
  });

  it("rejects a missing hit list instead of treating it as no matches", async () => {
    const client = {
      async executeRead<R>(): Promise<R> {
        return { hits: { unexpected: true } } as R;
      }
    };
    await expect(
      searchNodeTextIndex(client, {
        label: "Note",
        property: "body",
        tenantValue: "db_bm25",
        queryText: "task force",
        k: 5
      })
    ).rejects.toBeInstanceOf(HelixTextIndexError);
  });

  it("packs multiple BM25 queries into one ReadBatch with direct text_search_nodes and post-filters candidates and tenants", async () => {
    const queries = [
      {
        label: "Passage",
        property: "text",
        tenantValue: "db_bm25",
        binding: "passages_0",
        properties: ["evidenceId", "extractionId"],
        candidates: { property: "extractionId", values: ["ex_1"] },
        queryText: "invoice audit",
        k: 25
      },
      {
        label: "Passage",
        property: "text",
        tenantValue: "db_bm25",
        binding: "passages_1",
        properties: ["evidenceId", "extractionId"],
        queryText: "detention roster",
        k: 40
      }
    ] as const;
    const multi = buildNodeTextSearchMultiBatch(queries);
    const json = multi.toQueryJson();
    expect(json).toContain("text_search_nodes");
    expect(json).not.toContain("nodes_where");
    expect(json).not.toContain("is_in");
    expect(json).toContain("passages_0");
    expect(json).toContain("passages_1");

    let rpcCount = 0;
    const results = await searchNodeTextIndexBatch(
      {
        async executeRead<R>(batch: { toQueryJson(): string }): Promise<R> {
          rpcCount += 1;
          expect(batch.toQueryJson()).not.toContain("nodes_where");
          return {
            passages_0: [
              { $id: "1", $label: "Passage", $score: 3.2, stableKey: "p:0", _db: "db_bm25", text: "invoice audit", extractionId: "ex_1" },
              { $id: "2", $label: "Passage", $score: 8.1, stableKey: "p:stale", _db: "db_bm25", text: "invoice audit", extractionId: "ex_old" },
              { $id: "3", $label: "Passage", $score: 9.9, stableKey: "p:foreign", _db: "db_other", text: "invoice audit", extractionId: "ex_1" }
            ],
            passages_1: [
              { $id: "4", $label: "Passage", $score: 2.1, stableKey: "p:1", _db: "db_bm25", text: "detention roster", extractionId: "ex_2" }
            ]
          } as R;
        }
      },
      queries
    );
    expect(rpcCount).toBe(1);
    expect(results).toHaveLength(2);
    expect(results[0]!.map((hit) => hit.node.stableKey)).toEqual(["p:0"]);
    expect(results[1]!.map((hit) => hit.node.stableKey)).toEqual(["p:1"]);
  });
});

describe("text index readiness", () => {
  it("parses an already_active receipt without polling", async () => {
    let reads = 0;
    const receipt = await createNodeTextIndex(scriptedIndexClient({
      receipts: [alreadyActiveReceipt()],
      onRead: () => {
        reads += 1;
      }
    }), NOTE_INDEX);
    expect(receipt.kind).toBe("already_active");
    expect(reads).toBe(0);
  });

  it("does not report ready until a build receipt succeeds", async () => {
    const statuses = ["running", "succeeded"] as const;
    const progress: string[] = [];
    let polls = 0;
    const receipt = await createNodeTextIndex(
      scriptedIndexClient({
        receipts: [acceptedReceipt()],
        statuses,
        onRead: () => {
          polls += 1;
        }
      }),
      NOTE_INDEX,
      { sleep: async () => undefined, pollIntervalMs: 0, maxPolls: 5, onProgress: status => progress.push(status.status) }
    );
    expect(receipt.kind).toBe("accepted");
    expect(polls).toBe(2);
    expect(progress).toEqual(statuses);
  });

  it("fails a blocked build instead of treating the index as ready", async () => {
    await expect(
      createNodeTextIndex(
        scriptedIndexClient({
          receipts: [acceptedReceipt()],
          statuses: ["blocked"]
        }),
        NOTE_INDEX,
        { sleep: async () => undefined, pollIntervalMs: 0, maxPolls: 3 }
      )
    ).rejects.toMatchObject({ code: "index_operation_blocked" });
  });

  it("records the watermark only after the text index is ready", async () => {
    const transport = new OrderTransport();
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_bm25",
      allowlist: ALLOWLIST,
      textIndexes: [NOTE_INDEX]
    });
    await writer.rebuild("db_bm25", noteLog(), {
      revision: 1,
      lastAuthorityId: PROVENANCE.authorityId,
      logDigest: PROVENANCE.contentHash,
      provenance: PROVENANCE
    });
    expect(transport.events).toEqual(["drop", "index", "watermark"]);

    const blocked = new BlockedIndexTransport();
    const blockedWriter = new AppendOnlyHelixWriter({
      transport: blocked,
      databaseName: "db_bm25",
      allowlist: ALLOWLIST,
      textIndexes: [NOTE_INDEX]
    });
    await expect(blockedWriter.rebuild("db_bm25", noteLog())).rejects.toMatchObject({
      code: "index_operation_blocked"
    });
    expect(await blocked.findNodesByLabel("db_bm25", WATERMARK_NODE_LABEL)).toEqual([]);
  });

  it("drops the text index and waits for that drop before creating the replacement", async () => {
    const events: string[] = [];
    const dropOperationId = "22222222-2222-4222-8222-222222222222";
    let dropPolls = 0;
    const dropJson = buildDropNodeTextIndexBatch(NOTE_INDEX).toQueryJson();
    expect(dropJson).toContain("drop_index");
    expect(dropJson).not.toContain("if_not_exists");
    await recreateNodeTextIndex({
      async executeWrite<R>(batch: { toQueryJson(): string }): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes("drop_index")) {
          events.push("drop-write");
          return {
            dropped: [{
              kind: "accepted",
              operation_id: dropOperationId,
              index_id: "7",
              generation: "1"
            }]
          } as R;
        }
        events.push("create-write");
        return { index: [alreadyActiveReceipt()] } as R;
      },
      async executeRead<R>(batch: { toQueryJson(): string }): Promise<R> {
        expect(batch.toQueryJson()).toContain(dropOperationId);
        dropPolls += 1;
        events.push(dropPolls === 1 ? "drop-running" : "drop-succeeded");
        return {
          operation: [{
            ...operationStatus(dropPolls === 1 ? "running" : "succeeded"),
            operation_id: dropOperationId,
            operation_kind: "drop"
          }]
        } as R;
      }
    }, NOTE_INDEX, { sleep: async () => undefined, pollIntervalMs: 0, maxPolls: 4 });
    expect(events).toEqual(["drop-write", "drop-running", "drop-succeeded", "create-write"]);
  });

  it("creates the index when the drop reports index_not_found", async () => {
    const events: string[] = [];
    await recreateNodeTextIndex({
      async executeWrite<R>(batch: { toQueryJson(): string }): Promise<R> {
        if (batch.toQueryJson().includes("drop_index")) {
          events.push("drop");
          throw new HelixTextIndexError("index_not_found", "Helix text index is not active (index_not_found).");
        }
        events.push("create");
        return { index: [alreadyActiveReceipt()] } as R;
      },
      async executeRead(): Promise<never> {
        throw new Error("no poll");
      }
    }, NOTE_INDEX);
    expect(events).toEqual(["drop", "create"]);
  });

  it("changes which tied hit the 800 cap keeps when entity ids are reassigned", () => {
    const keys = Array.from({ length: HELIX_TEXT_SEARCH_LIMIT + 1 }, (_unused, index) => `note:${index}`);
    const forward = keys.map((key, index) => ({ key, score: 1, entityId: String(index + 1) }));
    const reversed = [...forward].reverse().map((row, index) => ({ ...row, entityId: String(index + 1) }));
    const excluded = (rows: readonly { readonly key: string; readonly score: number; readonly entityId: string }[]) => {
      const kept = new Set(helixScoreCutoff(rows, HELIX_TEXT_SEARCH_LIMIT).map((row) => row.key));
      return rows.map((row) => row.key).find((key) => !kept.has(key));
    };
    expect(excluded(forward)).toBe("note:800");
    expect(excluded(reversed)).toBe("note:0");
    expect(excluded(forward)).not.toBe(excluded(reversed));
  });
});

describe("in-memory text index lifecycle", () => {
  it("keeps contains exact, fails before the index is active, and keeps the index across a node drop", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_bm25",
      allowlist: ALLOWLIST,
      textIndexes: [NOTE_INDEX]
    });
    const log = noteLog();

    await expect(searchNotes(transport, "task force")).rejects.toMatchObject({ code: "index_not_found" });

    const first = await writer.rebuild("db_bm25", log);
    const containsBefore = await containsKeys(transport);
    const tokenBefore = await searchNotes(transport, "task force");
    expect(containsBefore).toEqual(["note:statute"]);
    const either = await readNodesContainingAny(transport, {
      label: "Note",
      databaseName: "db_bm25",
      property: "body",
      terms: ["287(g)", "roster"]
    });
    expect(either.map((node) => node.stableKey).sort((left, right) => left.localeCompare(right))).toEqual([
      "note:split",
      "note:statute"
    ]);
    expect(tokenBefore.map((hit) => hit.node.stableKey)).toEqual(["note:apart", "note:statute"]);

    const other = await transport.insertNode("db_other", "Note", "note:other", {
      ...PROVENANCE,
      body: "task force in another tenant"
    });
    expect(other.properties._db).toBe("db_other");
    expect((await searchNotes(transport, "task force")).map((hit) => hit.node.stableKey)).not.toContain("note:other");

    const second = await writer.rebuild("db_bm25", log);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).not.toContain("score");
    expect(await containsKeys(transport)).toEqual(containsBefore);
    expect((await searchNotes(transport, "task force")).map((hit) => hit.node.stableKey)).toEqual(
      tokenBefore.map((hit) => hit.node.stableKey)
    );

    await transport.dropDatabase("db_bm25");
    await transport.insertNode("db_bm25", "Note", "note:statute", {
      body: "Still contains 287(g) after the drop",
      ...PROVENANCE
    });
    expect(transport.hasActiveNodeTextIndex("Note", "body")).toBe(true);
    expect(await containsKeys(transport)).toEqual(["note:statute"]);
    expect((await searchNotes(transport, "287(g)")).map((hit) => hit.node.stableKey)).toEqual(["note:statute"]);
    expect(await searchNotes(transport, "---")).toEqual([]);
  });

  it("refuses a second tenant property for the same label and property", async () => {
    const transport = new InMemoryHelixGraphTransport();
    await transport.ensureNodeTextIndex(NOTE_INDEX);
    await expect(
      transport.ensureNodeTextIndex({ label: "Note", property: "body", tenantProperty: "other" })
    ).rejects.toMatchObject({ code: "index_definition_conflict" });
  });

  it("posts an idempotent text-index create and refuses the write when telemetry is on", async () => {
    const bodies: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ index: [alreadyActiveReceipt()] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };
    const transport = new HttpHelixGraphTransport({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" }
    });
    try {
      await transport.ensureNodeTextIndex(NOTE_INDEX);
      await transport.ensureNodeTextIndex(NOTE_INDEX);
    } finally {
      globalThis.fetch = original;
      await transport.close();
    }
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).toContain('"if_not_exists":true');
    expect(bodies[0]).toContain("node_text");
    expect(bodies[0]).not.toContain("vector");
    expect(JSON.parse(bodies[0] ?? "{}").request_type).toBe("write");

    const blocked = new HttpHelixGraphTransport({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "basic" }
    });
    await expect(blocked.ensureNodeTextIndex(NOTE_INDEX)).rejects.toBeInstanceOf(HelixTelemetryPreconditionError);
    await blocked.close();
  });
});

function noteLog(): readonly ReplayLogEntry[] {
  return [
    note("note:statute", "The 287(g) task force agreement"),
    note("note:split", "Section 287 g applies to the roster"),
    note("note:apart", "The task for the county force remains")
  ];
}

function note(stableKey: string, body: string): ReplayLogEntry {
  return {
    kind: "node",
    label: "Note",
    stableKey,
    provenance: PROVENANCE,
    properties: { body }
  };
}

async function containsKeys(transport: InMemoryHelixGraphTransport): Promise<string[]> {
  const nodes = await readNodesContainingAny(transport, {
    label: "Note",
    databaseName: "db_bm25",
    property: "body",
    terms: ["287(g)"]
  });
  return nodes.map((node) => node.stableKey).sort((left, right) => left.localeCompare(right));
}

const OPERATION_ID = "11111111-1111-4111-8111-111111111111";

function helixScoreCutoff<T extends { readonly score: number; readonly entityId: string }>(
  rows: readonly T[],
  k: number
): T[] {
  return [...rows]
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) {
        return scoreDelta;
      }
      const leftId = BigInt(left.entityId);
      const rightId = BigInt(right.entityId);
      if (leftId < rightId) {
        return -1;
      }
      if (leftId > rightId) {
        return 1;
      }
      return 0;
    })
    .slice(0, k);
}

function alreadyActiveReceipt() {
  return { kind: "already_active", index_id: "3", generation: "1" };
}

function acceptedReceipt() {
  return { kind: "accepted", operation_id: OPERATION_ID, index_id: "7", generation: "1" };
}

function operationStatus(status: "running" | "succeeded" | "blocked") {
  return {
    status,
    operation_id: OPERATION_ID,
    index_id: "7",
    generation: "1",
    operation_kind: "build",
    family: "text",
    stage: status === "blocked" ? "scan" : "activate",
    attempt: 1,
    progress: { entities: "0", input_bytes: "0", output_operations: "0", output_bytes: "0" },
    ...(status === "blocked" ? { blocker_code: "oversized_entity" } : {})
  };
}

function scriptedIndexClient(input: {
  readonly receipts: readonly Record<string, unknown>[];
  readonly statuses?: readonly ("running" | "succeeded" | "blocked")[];
  readonly onRead?: () => void;
}) {
  let writes = 0;
  let reads = 0;
  return {
    async executeWrite<R>(): Promise<R> {
      const receipt = input.receipts[Math.min(writes, input.receipts.length - 1)];
      writes += 1;
      return { index: [receipt] } as R;
    },
    async executeRead<R>(): Promise<R> {
      input.onRead?.();
      const statuses = input.statuses ?? [];
      const status = statuses[Math.min(reads, Math.max(statuses.length - 1, 0))] ?? "succeeded";
      reads += 1;
      return { operation: [operationStatus(status)] } as R;
    }
  };
}

class OrderTransport extends InMemoryHelixGraphTransport {
  readonly events: string[] = [];

  override async dropNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    this.events.push("drop");
    await super.dropNodeTextIndex(spec);
  }

  override async ensureNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    this.events.push("index");
    await super.ensureNodeTextIndex(spec);
  }

  override async insertNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, string | number | boolean>>
  ) {
    if (label === WATERMARK_NODE_LABEL) {
      this.events.push("watermark");
    }
    return super.insertNode(databaseName, label, stableKey, properties);
  }
}

class BlockedIndexTransport extends InMemoryHelixGraphTransport {
  override async ensureNodeTextIndex(): Promise<void> {
    throw new HelixTextIndexError("index_operation_blocked", "Helix text index build is blocked (oversized_entity).");
  }
}

async function searchNotes(transport: InMemoryHelixGraphTransport, queryText: string) {
  if (!transport.hasActiveNodeTextIndex("Note", "body")) {
    throw new HelixTextIndexError("index_not_found", "Helix text index Note.body is not active (index_not_found).");
  }
  const tokens = new Set(helixTextQueryTokens(queryText));
  const nodes = await transport.findNodesByLabel("db_bm25", "Note");
  return nodes
    .filter((node) => node.databaseName === "db_bm25")
    .filter((node) => helixTextTokens(String(node.properties.body ?? "")).some((token) => tokens.has(token)))
    .sort((left, right) => left.stableKey.localeCompare(right.stableKey))
    .map((node) => ({ node, score: 1 }));
}
