import { parseJson } from "@helix-db/helix-db";
import { describe, expect, it } from "vitest";
import {
  HelixClient,
  HelixClientError,
  HelixTelemetryPreconditionError,
  HttpHelixGraphTransport
} from "../src/index.js";

const TELEMETRY_OFF_ENV = Object.freeze({
  DO_NOT_TRACK: "1",
  HELIX_TELEMETRY_LEVEL: "off"
});

interface SimulatedNode {
  readonly $id: bigint;
  readonly $label: string;
  readonly _db?: string;
  readonly stableKey: string;
}

interface CapturedRequest {
  readonly kind: "read" | "write";
  readonly body: Record<string, unknown>;
}

function createSimulatedHelixServer(
  initialNodes: readonly SimulatedNode[],
  options: {
    readonly onBeforeRead?: (readNumber: number, store: SimulatedNode[]) => void;
    readonly ignoreDrops?: boolean;
  } = {}
) {
  const store: SimulatedNode[] = [...initialNodes].sort((left, right) =>
    left.$id < right.$id ? -1 : left.$id > right.$id ? 1 : 0
  );
  const requests: CapturedRequest[] = [];
  let readCount = 0;

  const fetchImpl: typeof fetch = async (_url, init) => {
    const rawBody = String(init?.body ?? "");
    const parsed = parseJson(rawBody) as Record<string, unknown>;
    const requestType = parsed.request_type;
    if (requestType === "read") {
      readCount += 1;
      options.onBeforeRead?.(readCount, store);
      requests.push({ kind: "read", body: parsed });
      const query = parsed.query as { read: { entries: Array<{ query: { name: string; root: Record<string, unknown> } }> } };
      const response: Record<string, unknown> = {};
      for (const entry of query.read.entries) {
        const root = entry.query.root;
        const valueMap = root.value_map as { input: Record<string, unknown>; properties?: string[] } | undefined;
        if (!valueMap) {
          throw new Error(`Unexpected read root: ${rawBody}`);
        }
        let slice: SimulatedNode[];
        if (valueMap.input.limit !== undefined) {
          const limitNode = valueMap.input.limit as { input: { nodes?: { reference?: unknown } }; count: { literal: number } };
          expect(limitNode.input.nodes?.reference).toBe("all");
          slice = store.slice(0, limitNode.count.literal);
        } else if (valueMap.input.range !== undefined) {
          const rangeNode = valueMap.input.range as {
            input: { nodes?: { reference?: unknown } };
            start: { literal: number };
            end: { literal: number };
          };
          expect(rangeNode.input.nodes?.reference).toBe("all");
          slice = store.slice(rangeNode.start.literal, rangeNode.end.literal);
        } else {
          throw new Error(`Expected bounded limit or range scan, got: ${rawBody}`);
        }
        const props = valueMap.properties;
        response[entry.query.name] = slice.map((node) => {
          if (props === undefined) return node;
          const projected: Record<string, unknown> = {};
          for (const prop of props) {
            if (prop === "$id") projected.$id = node.$id;
            else if (prop === "$label") projected.$label = node.$label;
            else if (prop === "_db" && node._db !== undefined) projected._db = node._db;
            else if (prop === "stableKey") projected.stableKey = node.stableKey;
          }
          return projected;
        });
      }
      const serialized = JSON.stringify(response, (_key, value) =>
        typeof value === "bigint" ? `__BIGINT__${value.toString()}__` : value
      ).replace(/"__BIGINT__(\d+)__"/g, "$1");
      return new Response(serialized, {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }

    if (requestType === "write") {
      requests.push({ kind: "write", body: parsed });
      const query = parsed.query as { write: { entries: Array<{ query: { name: string; root: Record<string, unknown> } }> } };
      const response: Record<string, unknown> = {};
      for (const entry of query.write.entries) {
        const dropNode = entry.query.root.drop as { input: Record<string, unknown> } | undefined;
        if (!dropNode) {
          throw new Error(`Unexpected write root: ${rawBody}`);
        }
        const hasNode = dropNode.input.has as {
          input: {
            nodes?: { reference?: { ids?: Array<number | bigint> } };
            nodes_where?: {
              predicate?: {
                eq?: { left?: { property?: string }; right?: { constant?: { string?: string } } };
              };
            };
          };
          property: string;
          value: { string: string };
        };
        expect(hasNode.property).toBe("_db");
        const targetDb = hasNode.value.string;
        let dropped = 0;
        if (hasNode.input.nodes_where !== undefined) {
          const eq = hasNode.input.nodes_where.predicate?.eq;
          expect(eq?.left?.property).toBe("$label");
          const targetLabel = eq?.right?.constant?.string;
          expect(targetLabel).toBe("_AppendOnlyWatermark");
          if (!options.ignoreDrops) {
            for (let i = store.length - 1; i >= 0; i -= 1) {
              const candidate = store[i]!;
              if (candidate.$label === targetLabel && candidate._db === targetDb) {
                store.splice(i, 1);
                dropped += 1;
              }
            }
          }
        } else {
          const rawIds = (hasNode.input.nodes?.reference?.ids ?? []).map((value) => BigInt(value));
          const idSet = new Set(rawIds);
          if (!options.ignoreDrops) {
            for (let i = store.length - 1; i >= 0; i -= 1) {
              const candidate = store[i]!;
              if (idSet.has(candidate.$id) && candidate._db === targetDb) {
                store.splice(i, 1);
                dropped += 1;
              }
            }
          }
        }
        response[entry.query.name] = [dropped];
      }
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }

    throw new Error(`Unexpected request_type: ${String(requestType)}`);
  };

  return { fetchImpl, store, requests };
}

function makeTransport(fetchImpl: typeof fetch, dropDatabasePageSize?: number, env: Record<string, string | undefined> = TELEMETRY_OFF_ENV) {
  const client = new HelixClient({
    url: "http://127.0.0.1:6969",
    env,
    fetchImpl
  });
  return new HttpHelixGraphTransport(
    client,
    dropDatabasePageSize === undefined ? undefined : { dropDatabasePageSize }
  );
}

describe("HttpHelixGraphTransport bounded dropDatabase", () => {
  it("rejects invalid dropDatabasePageSize and empty databaseName and enforces telemetry preconditions on empty stores", async () => {
    const server = createSimulatedHelixServer([]);
    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: TELEMETRY_OFF_ENV,
      fetchImpl: server.fetchImpl
    });
    expect(() => new HttpHelixGraphTransport(client, { dropDatabasePageSize: 1 })).toThrow(HelixClientError);
    expect(() => new HttpHelixGraphTransport(client, { dropDatabasePageSize: 0 })).toThrow(HelixClientError);

    const transport = new HttpHelixGraphTransport(client, { dropDatabasePageSize: 4 });
    await expect(transport.dropDatabase("   ")).rejects.toThrow(HelixClientError);

    await transport.dropDatabase("ws_empty");
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.kind).toBe("write");
    expect(JSON.stringify(server.requests[0]?.body)).toContain(`"string":"_AppendOnlyWatermark"`);
    expect(server.requests[1]?.kind).toBe("read");

    const telemetryEnabledTransport = makeTransport(server.fetchImpl, 4, {});
    await expect(telemetryEnabledTransport.dropDatabase("ws_empty")).rejects.toThrow(
      HelixTelemetryPreconditionError
    );
  });

  it("drops a multi-page single-workspace database using bounded limit scans and chunked tenant-guarded point-ID drops", async () => {
    const nodes: SimulatedNode[] = Array.from({ length: 10 }, (_, index) => ({
      $id: BigInt(index + 1),
      $label: index % 2 === 0 ? "Passage" : "Document",
      _db: "ws_alpha",
      stableKey: `node:${index + 1}`
    }));
    const server = createSimulatedHelixServer(nodes);
    const transport = makeTransport(server.fetchImpl, 4);

    await transport.dropDatabase("ws_alpha");

    expect(server.store).toEqual([]);
    const reads = server.requests.filter((request) => request.kind === "read");
    const writes = server.requests.filter((request) => request.kind === "write");
    expect(reads).toHaveLength(3);
    expect(writes).toHaveLength(4);
    expect(server.requests[0]?.kind).toBe("write");
    expect(JSON.stringify(writes[0]?.body)).toContain(`"string":"_AppendOnlyWatermark"`);
    for (const read of reads) {
      const json = JSON.stringify(read.body);
      expect(json).toContain(`"limit"`);
      expect(json).not.toContain(`"range"`);
      expect(json).not.toContain(`"has"`);
    }
    for (const write of writes.slice(1)) {
      const json = JSON.stringify(write.body);
      expect(json).toContain(`"ids"`);
      expect(json).toContain(`"property":"_db"`);
      expect(json).toContain(`"string":"ws_alpha"`);
      expect(json).not.toContain(`"reference":"all"`);
    }
  });

  it("preserves foreign-workspace and unscoped nodes across interleaved pages using bounded range scans with 1-row anchor overlap", async () => {
    const nodes: SimulatedNode[] = [
      { $id: 1n, $label: "Document", _db: "ws_foreign", stableKey: "f:1" },
      { $id: 2n, $label: "Document", _db: "ws_foreign", stableKey: "f:2" },
      { $id: 3n, $label: "Document", _db: "ws_target", stableKey: "t:1" },
      { $id: 4n, $label: "Passage", stableKey: "unscoped:1" },
      { $id: 5n, $label: "Document", _db: "ws_foreign", stableKey: "f:3" },
      { $id: 6n, $label: "Passage", _db: "ws_target", stableKey: "t:2" },
      { $id: 7n, $label: "Passage", _db: "ws_target", stableKey: "t:3" },
      { $id: 8n, $label: "Document", _db: "ws_foreign", stableKey: "f:4" },
      { $id: 9n, $label: "Passage", _db: "ws_target", stableKey: "t:4" }
    ];
    const server = createSimulatedHelixServer(nodes);
    const transport = makeTransport(server.fetchImpl, 3);

    await transport.dropDatabase("ws_target");

    expect(server.store.map((node) => node.stableKey)).toEqual([
      "f:1",
      "f:2",
      "unscoped:1",
      "f:3",
      "f:4"
    ]);
    const reads = server.requests.filter((request) => request.kind === "read");
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(reads[0]?.body)).toContain(`"limit"`);
    expect(reads.slice(1).some((read) => JSON.stringify(read.body).includes(`"range"`))).toBe(true);
    for (const req of server.requests) {
      const json = JSON.stringify(req.body);
      if (!json.includes(`"string":"_AppendOnlyWatermark"`)) {
        expect(json).not.toMatch(/"reference":"all".*"property":"_db"/);
      }
    }
  });

  it("handles 64-bit bigint node IDs above Number.MAX_SAFE_INTEGER losslessly", async () => {
    const bigIdA = 9007199254740993n;
    const bigIdB = 9007199254740995n;
    const server = createSimulatedHelixServer([
      { $id: bigIdA, $label: "Document", _db: "ws_foreign", stableKey: "f:big" },
      { $id: bigIdB, $label: "Document", _db: "ws_target", stableKey: "t:big" }
    ]);
    const transport = makeTransport(server.fetchImpl, 2);

    await transport.dropDatabase("ws_target");

    expect(server.store.map((node) => node.$id)).toEqual([bigIdA]);
  });

  it("recovers via anchor reset when a concurrent foreign deletion shifts the scan prefix", async () => {
    let deletedForeign = false;
    const nodes: SimulatedNode[] = [
      { $id: 1n, $label: "Document", _db: "ws_foreign", stableKey: "f:1" },
      { $id: 2n, $label: "Document", _db: "ws_foreign", stableKey: "f:2" },
      { $id: 3n, $label: "Document", _db: "ws_foreign", stableKey: "f:3" },
      { $id: 4n, $label: "Document", _db: "ws_target", stableKey: "t:1" },
      { $id: 5n, $label: "Document", _db: "ws_target", stableKey: "t:2" }
    ];
    const server = createSimulatedHelixServer(nodes, {
      onBeforeRead(readNumber, store) {
        if (readNumber === 2 && !deletedForeign) {
          deletedForeign = true;
          store.splice(0, 1);
        }
      }
    });
    const transport = makeTransport(server.fetchImpl, 3);

    await transport.dropDatabase("ws_target");

    expect(server.store.map((node) => node.stableKey)).toEqual(["f:2", "f:3"]);
  });

  it("fails closed when concurrent foreign deletions exceed the anchor reset budget", async () => {
    const nodes: SimulatedNode[] = Array.from({ length: 20 }, (_, index) => ({
      $id: BigInt(index + 1),
      $label: "Document",
      _db: index < 18 ? "ws_foreign" : "ws_target",
      stableKey: `n:${index + 1}`
    }));
    const server = createSimulatedHelixServer(nodes, {
      onBeforeRead(readNumber, store) {
        if (readNumber % 2 === 0 && store.length > 0) {
          store.splice(0, 1);
        }
      }
    });
    const transport = makeTransport(server.fetchImpl, 2);

    await expect(transport.dropDatabase("ws_target")).rejects.toThrow(/could not stabilize pagination/);
  });

  it("recovers via anchor reset when all foreign prefix nodes are concurrently deleted leaving an empty range page", async () => {
    let clearedForeign = false;
    const nodes: SimulatedNode[] = [
      { $id: 1n, $label: "Document", _db: "ws_foreign", stableKey: "f:1" },
      { $id: 2n, $label: "Document", _db: "ws_foreign", stableKey: "f:2" },
      { $id: 3n, $label: "Document", _db: "ws_foreign", stableKey: "f:3" },
      { $id: 4n, $label: "Document", _db: "ws_target", stableKey: "t:1" }
    ];
    const server = createSimulatedHelixServer(nodes, {
      onBeforeRead(readNumber, store) {
        if (readNumber === 2 && !clearedForeign) {
          clearedForeign = true;
          store.splice(0, 3);
        }
      }
    });
    const transport = makeTransport(server.fetchImpl, 3);

    await transport.dropDatabase("ws_target");

    expect(server.store).toEqual([]);
  });

  it("fails closed when a dropped node ID reappears on the subsequent scan page", async () => {
    const server = createSimulatedHelixServer(
      [
        { $id: 1n, $label: "Document", _db: "ws_target", stableKey: "t:1" },
        { $id: 2n, $label: "Document", _db: "ws_target", stableKey: "t:2" },
        { $id: 3n, $label: "Document", _db: "ws_target", stableKey: "t:3" }
      ],
      { ignoreDrops: true }
    );
    const transport = makeTransport(server.fetchImpl, 2);

    await expect(transport.dropDatabase("ws_target")).rejects.toThrow(/observed previously dropped node ID 1 again/);
  });

  it("fails closed when Helix returns non-array nodes or an invalid $id", async () => {
    const nonArrayTransport = makeTransport(
      async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "")) as { request_type?: string };
        if (parsed.request_type === "write") {
          return new Response(JSON.stringify({ droppedWatermarks: [0] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ nodes: "bad" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      },
      4
    );
    await expect(nonArrayTransport.dropDatabase("ws_target")).rejects.toThrow(
      /did not return node rows during dropDatabase/
    );

    const badIdTransport = makeTransport(
      async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "")) as { request_type?: string };
        if (parsed.request_type === "write") {
          return new Response(JSON.stringify({ droppedWatermarks: [0] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ nodes: [{ $id: "not-a-number", _db: "ws_target" }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      },
      4
    );
    await expect(badIdTransport.dropDatabase("ws_target")).rejects.toThrow(/without a valid integer \$id/);
  });

  it("chunks large target node pages into <=256-ID point-read drop entries", async () => {
    const nodes: SimulatedNode[] = Array.from({ length: 600 }, (_, index) => ({
      $id: BigInt(index + 1),
      $label: "Passage",
      _db: "ws_bulk",
      stableKey: `p:${index + 1}`
    }));
    const server = createSimulatedHelixServer(nodes);
    const transport = makeTransport(server.fetchImpl, 1024);

    await transport.dropDatabase("ws_bulk");

    expect(server.store).toEqual([]);
    const writes = server.requests.filter((request) => request.kind === "write");
    expect(writes).toHaveLength(2);
    expect(JSON.stringify(writes[0]?.body)).toContain(`"string":"_AppendOnlyWatermark"`);
    const writeEntries = (writes[1]!.body.query as { write: { entries: unknown[] } }).write.entries;
    expect(writeEntries).toHaveLength(3);
  });

  it("atomically removes target watermarks before any data-page deletion so a mid-drop failure never leaves a stale current watermark", async () => {
    const nodes: SimulatedNode[] = [
      { $id: 1n, $label: "Document", _db: "ws_target", stableKey: "doc:1" },
      { $id: 2n, $label: "Document", _db: "ws_target", stableKey: "doc:2" },
      { $id: 3n, $label: "Document", _db: "ws_target", stableKey: "doc:3" },
      { $id: 4n, $label: "InvestigativeProjection", _db: "ws_target", stableKey: "investigative:v4" },
      { $id: 5n, $label: "_AppendOnlyWatermark", _db: "ws_target", stableKey: "watermark:1:evt_1" },
      { $id: 6n, $label: "_AppendOnlyWatermark", _db: "ws_foreign", stableKey: "watermark:1:evt_f" }
    ];
    const server = createSimulatedHelixServer(nodes, {
      onBeforeRead(readNumber) {
        if (readNumber === 2) {
          throw new Error("simulated timeout on second scan page");
        }
      }
    });
    const transport = makeTransport(server.fetchImpl, 2);

    await expect(transport.dropDatabase("ws_target")).rejects.toThrow(/simulated timeout on second scan page/);

    expect(server.store.some((node) => node.$label === "_AppendOnlyWatermark" && node._db === "ws_target")).toBe(false);
    expect(server.store.some((node) => node.$label === "_AppendOnlyWatermark" && node._db === "ws_foreign")).toBe(true);
    expect(server.store.some((node) => node.$label === "Document" && node._db === "ws_target" && node.stableKey === "doc:1")).toBe(false);
    expect(server.store.some((node) => node.$label === "Document" && node._db === "ws_target" && node.stableKey === "doc:3")).toBe(true);
  });
});
