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
  buildNodeTextSearchBatch,
  createNodeTextIndex,
  helixTextQueryTokens,
  helixTextTokens,
  readNodesContainingAny,
  searchNodeTextIndex,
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
  it("uses the 3.2.0 BM25 calls and does not emit a vector index", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../../../node_modules/@helix-db/helix-db/package.json", import.meta.url), "utf8")
    ) as { version: string };
    expect(pkg.version).toBe("3.2.0");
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
      { sleep: async () => undefined, pollIntervalMs: 0, maxPolls: 5 }
    );
    expect(receipt.kind).toBe("accepted");
    expect(polls).toBe(2);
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
    expect(transport.events).toEqual(["index", "watermark"]);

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
