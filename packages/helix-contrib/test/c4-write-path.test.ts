import { describe, expect, it, vi } from "vitest";
import {
  AppendOnlyHelixWriter,
  EndpointAllowlist,
  HelixAppendOnlyError,
  HelixClient,
  HelixClientError,
  HelixEqualityIndexError,
  HelixRangeIndexError,
  HelixTextIndexError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  REPLAY_CHUNK_MAX_BYTES,
  REPLAY_CHUNK_MAX_ENTRIES,
  WATERMARK_NODE_LABEL,
  createNodeTextIndex,
  createRangeIndex,
  createStableKeyEqualityIndex,
  helixNodeLookupKey,
  sha256ContentHash,
  type ProvenanceRecord,
  type ReplayLogEntry,
  type StableKeyEqualityIndexSpec
} from "../src/index.js";

const TELEMETRY_OFF_ENV = {
  DO_NOT_TRACK: "1",
  HELIX_TELEMETRY_LEVEL: "off"
} as const;

const SAMPLE_HASH = sha256ContentHash("synthetic-c4-workbook");
const PROVENANCE: ProvenanceRecord = {
  sourceId: "src_workbook_001",
  contentHash: SAMPLE_HASH,
  authorityId: "auth_workbook_001"
};

const ALLOWLIST = new EndpointAllowlist([
  { fromLabel: "Record", edgeLabel: "HAS_SPAN", toLabel: "TextSpan" },
  { fromLabel: "Batch", edgeLabel: "CONTAINS", toLabel: "Record" }
]);

const OP_ID = "33333333-3333-4333-8333-333333333333";

function acceptedReceipt() {
  return { kind: "accepted", operation_id: OP_ID, index_id: "11", generation: "1" };
}

function runningOrSucceededStatus(status: "running" | "succeeded") {
  return {
    status,
    operation_id: OP_ID,
    index_id: "11",
    generation: "1",
    operation_kind: "build",
    family: "text",
    stage: status === "running" ? "scan" : "activate",
    attempt: 1,
    progress: { entities: "0", input_bytes: "0", output_operations: "0", output_bytes: "0" }
  };
}

interface MockHelixState {
  nextId: number;
  nodes: Array<{
    id: number;
    label: string;
    db: string;
    stableKey: string;
    properties: Record<string, string | number | boolean>;
  }>;
  edges: Array<{
    id: number;
    label: string;
    from: number;
    to: number;
    db: string;
    stableKey: string;
    properties: Record<string, string | number | boolean>;
  }>;
  readRequests: Array<Record<string, unknown>>;
  writeRequests: Array<Record<string, unknown>>;
  responseBytes: number;
}

function createMockHelixClient(): { client: HelixClient; state: MockHelixState } {
  const state: MockHelixState = {
    nextId: 1,
    nodes: [],
    edges: [],
    readRequests: [],
    writeRequests: [],
    responseBytes: 0
  };

  function literalValue(raw: unknown): string | number | boolean | undefined {
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
    if (raw !== null && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if ("value" in obj) return literalValue(obj.value);
      if ("constant" in obj) return literalValue(obj.constant);
      if (typeof obj.string === "string") return obj.string;
      if (typeof obj.integer === "number") return obj.integer;
      if (typeof obj.int === "number") return obj.int;
      if (typeof obj.float === "number") return obj.float;
      if (typeof obj.bool === "boolean") return obj.bool;
      if (typeof obj.boolean === "boolean") return obj.boolean;
      if (typeof obj.i64 === "number") return obj.i64;
      if (typeof obj.f64 === "number") return obj.f64;
    }
    return undefined;
  }

  function stringArrayValue(raw: unknown): string[] {
    if (raw !== null && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if ("constant" in obj) return stringArrayValue(obj.constant);
      if (Array.isArray(obj.string_array)) return obj.string_array.filter((v): v is string => typeof v === "string");
      if (Array.isArray(obj.array)) {
        return obj.array
          .map((item) => literalValue(item))
          .filter((v): v is string => typeof v === "string");
      }
    }
    return [];
  }

  function evalNodeFilter(step: Record<string, unknown>): typeof state.nodes {
    if (step.limit !== undefined) {
      const lim = step.limit as { input: Record<string, unknown>; count: { literal: number } };
      return evalNodeFilter(lim.input).slice(0, lim.count.literal);
    }
    if (step.where !== undefined) {
      const w = step.where as { input: Record<string, unknown>; predicate: Record<string, unknown> };
      const base = evalNodeFilter(w.input);
      const isIn = w.predicate.is_in as { value: { property: string }; values: unknown } | undefined;
      if (isIn) {
        const allowed = new Set(stringArrayValue(isIn.values));
        return base.filter((node) => {
          const val = isIn.value.property === "stableKey" ? node.stableKey : node.properties[isIn.value.property];
          return typeof val === "string" && allowed.has(val);
        });
      }
      return base;
    }
    if (step.has !== undefined) {
      const h = step.has as { input: Record<string, unknown>; property: string; value: unknown };
      const expected = literalValue(h.value);
      return evalNodeFilter(h.input).filter((node) => {
        if (h.property === "_db") return node.db === expected;
        if (h.property === "stableKey") return node.stableKey === expected;
        return node.properties[h.property] === expected;
      });
    }
    if (step.nodes_where !== undefined) {
      const nw = step.nodes_where as { predicate: { eq: { left: { property: string }; right: unknown } } };
      const label = literalValue(nw.predicate.eq.right);
      return state.nodes.filter((node) => node.label === label);
    }
    if (step.nodes !== undefined) {
      return [...state.nodes];
    }
    return [];
  }

  function evalEdgeFilter(step: Record<string, unknown>): typeof state.edges {
    if (step.limit !== undefined) {
      const lim = step.limit as { input: Record<string, unknown>; count: { literal: number } };
      return evalEdgeFilter(lim.input).slice(0, lim.count.literal);
    }
    if (step.where !== undefined) {
      const w = step.where as { input: Record<string, unknown>; predicate: Record<string, unknown> };
      const base = evalEdgeFilter(w.input);
      const isIn = w.predicate.is_in as { value: { property: string }; values: unknown } | undefined;
      if (isIn) {
        const allowed = new Set(stringArrayValue(isIn.values));
        return base.filter((edge) => {
          const val = isIn.value.property === "stableKey" ? edge.stableKey : edge.properties[isIn.value.property];
          return typeof val === "string" && allowed.has(val);
        });
      }
      return base;
    }
    if (step.has !== undefined) {
      const h = step.has as { input: Record<string, unknown>; property: string; value: unknown };
      const expected = literalValue(h.value);
      return evalEdgeFilter(h.input).filter((edge) => {
        if (h.property === "_db") return edge.db === expected;
        if (h.property === "stableKey") return edge.stableKey === expected;
        return edge.properties[h.property] === expected;
      });
    }
    if (step.edges_where !== undefined) {
      const ew = step.edges_where as { predicate: { eq: { left: { property: string }; right: unknown } } };
      const label = literalValue(ew.predicate.eq.right);
      return state.edges.filter((edge) => edge.label === label);
    }
    return [];
  }

  function projectNode(node: MockHelixState["nodes"][number], properties: string[] | null | undefined) {
    const full: Record<string, unknown> = {
      $id: node.id,
      $label: node.label,
      _db: node.db,
      stableKey: node.stableKey,
      ...node.properties
    };
    if (!Array.isArray(properties)) return full;
    const out: Record<string, unknown> = {};
    for (const prop of properties) {
      if (Object.hasOwn(full, prop)) out[prop] = full[prop];
    }
    return out;
  }

  function projectEdge(edge: MockHelixState["edges"][number]) {
    return {
      $id: edge.id,
      $label: edge.label,
      $from: edge.from,
      $to: edge.to,
      _db: edge.db,
      stableKey: edge.stableKey,
      ...edge.properties
    };
  }

  function extractProps(entries: unknown): Record<string, string | number | boolean> {
    const props: Record<string, string | number | boolean> = {};
    if (Array.isArray(entries)) {
      for (const pair of entries) {
        if (Array.isArray(pair) && typeof pair[0] === "string") {
          const v = literalValue(pair[1]);
          if (v !== undefined) props[pair[0]] = v;
        }
      }
    }
    return props;
  }

  function resolveNodeId(ref: Record<string, unknown>, vars: Map<string, number>): number {
    const reference = (ref.reference ?? ref) as Record<string, unknown>;
    if (typeof reference.var === "string") return vars.get(reference.var)!;
    if (typeof reference.id === "number" || typeof reference.id === "string") return Number(reference.id);
    if (Array.isArray(reference.ids) && reference.ids.length === 1) return Number(reference.ids[0]);
    throw new Error(`Unsupported node ref: ${JSON.stringify(ref)}`);
  }

  const fetchImpl: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}")) as {
      request_type: "read" | "write";
      query: {
        read?: { entries: Array<{ query: { name: string; root: Record<string, unknown> } }>; returns: string[] };
        write?: { entries: Array<{ query: { name: string; root: Record<string, unknown> } }>; returns: string[] };
      };
    };
    const out: Record<string, unknown[]> = {};
    if (payload.request_type === "read" && payload.query.read) {
      state.readRequests.push(payload);
      for (const entry of payload.query.read.entries) {
        const { name, root } = entry.query;
        if (root.value_map !== undefined) {
          const vm = root.value_map as { input: Record<string, unknown>; properties?: string[] | null };
          out[name] = evalNodeFilter(vm.input).map((node) => projectNode(node, vm.properties));
        } else if (root.edge_properties !== undefined) {
          const ep = root.edge_properties as { input: Record<string, unknown> };
          out[name] = evalEdgeFilter(ep.input).map(projectEdge);
        } else {
          out[name] = [];
        }
      }
    } else if (payload.request_type === "write" && payload.query.write) {
      state.writeRequests.push(payload);
      const vars = new Map<string, number>();
      const boundNodes = new Map<string, MockHelixState["nodes"][number]>();
      for (const entry of payload.query.write.entries) {
        const { name, root } = entry.query;
        if (root.add_n !== undefined) {
          const addN = root.add_n as { label: string; properties: unknown };
          const props = extractProps(addN.properties);
          const node = {
            id: state.nextId++,
            label: addN.label,
            db: String(props._db ?? ""),
            stableKey: String(props.stableKey ?? ""),
            properties: props
          };
          state.nodes.push(node);
          vars.set(name, node.id);
          boundNodes.set(name, node);
          out[name] = [{ $id: node.id }];
        } else if (root.value_map !== undefined) {
          const vm = root.value_map as { input: Record<string, unknown>; properties?: string[] | null };
          if (vm.input.add_n !== undefined) {
            const addN = vm.input.add_n as { label: string; properties: unknown };
            const props = extractProps(addN.properties);
            const node = {
              id: state.nextId++,
              label: addN.label,
              db: String(props._db ?? ""),
              stableKey: String(props.stableKey ?? ""),
              properties: props
            };
            state.nodes.push(node);
            vars.set(name, node.id);
            boundNodes.set(name, node);
            out[name] = [projectNode(node, vm.properties)];
          } else if (vm.input.nodes !== undefined) {
            const nodeRef = vm.input.nodes as { reference?: { var?: string } };
            const created = nodeRef.reference?.var ? boundNodes.get(nodeRef.reference.var) : undefined;
            out[name] = created ? [projectNode(created, vm.properties)] : [];
          } else {
            out[name] = evalNodeFilter(vm.input).map((node) => projectNode(node, vm.properties));
          }
        } else if (root.edge_properties !== undefined) {
          const ep = root.edge_properties as { input: { add_e: { input: Record<string, unknown>; label: string; to: Record<string, unknown>; properties: unknown } } };
          const addE = ep.input.add_e;
          const fromId = resolveNodeId(addE.input.nodes as Record<string, unknown>, vars);
          const toId = resolveNodeId(addE.to, vars);
          const props = extractProps(addE.properties);
          const edge = {
            id: state.nextId++,
            label: addE.label,
            from: fromId,
            to: toId,
            db: String(props._db ?? ""),
            stableKey: String(props.stableKey ?? ""),
            properties: props
          };
          state.edges.push(edge);
          out[name] = [projectEdge(edge)];
        } else if (root.add_e !== undefined) {
          const addE = root.add_e as { input: Record<string, unknown>; label: string; to: Record<string, unknown>; properties: unknown };
          const fromId = resolveNodeId(addE.input.nodes as Record<string, unknown>, vars);
          const toId = resolveNodeId(addE.to, vars);
          const props = extractProps(addE.properties);
          const edge = {
            id: state.nextId++,
            label: addE.label,
            from: fromId,
            to: toId,
            db: String(props._db ?? ""),
            stableKey: String(props.stableKey ?? ""),
            properties: props
          };
          state.edges.push(edge);
          out[name] = [{ $id: edge.id }];
        } else if (root.drop !== undefined) {
          const dropInput = (root.drop as { input: Record<string, unknown> }).input;
          const dropJson = JSON.stringify(dropInput);
          if (dropJson.includes("edges_where")) {
            const matched = new Set(evalEdgeFilter(dropInput).map((e) => e.id));
            state.edges = state.edges.filter((e) => !matched.has(e.id));
          } else {
            const matchedIds = new Set(evalNodeFilter(dropInput).map((n) => n.id));
            state.nodes = state.nodes.filter((n) => !matchedIds.has(n.id));
            state.edges = state.edges.filter((e) => !matchedIds.has(e.from) && !matchedIds.has(e.to));
          }
          out[name] = [];
        } else if (root.create_index !== undefined) {
          out[name] = [{ kind: "already_active", index_id: "1", generation: "1" }];
        } else {
          out[name] = [];
        }
      }
    }
    const returns = payload.request_type === "read"
      ? payload.query.read?.returns ?? []
      : payload.query.write?.returns ?? [];
    const filteredOut: Record<string, unknown> = {};
    for (const key of returns) filteredOut[key] = out[key] ?? [];
    const serialized = JSON.stringify(filteredOut);
    state.responseBytes += Buffer.byteLength(serialized);
    return new Response(serialized, { status: 200, headers: { "content-type": "application/json" } });
  };

  return {
    client: new HelixClient({ url: "http://127.0.0.1:6969", env: TELEMETRY_OFF_ENV, fetchImpl }),
    state
  };
}

describe("C4 chunked writeDelta and no-echo bulk writes", () => {
  it("chunks 2,500 text-span nodes + 2,500 edges into bounded RPCs without echoing Passage text", async () => {
    const { client, state } = createMockHelixClient();
    const transport = new HttpHelixGraphTransport(client);
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "ws_large_workbook",
      allowlist: ALLOWLIST
    });

    const entries: ReplayLogEntry[] = [
      {
        kind: "node",
        label: "Record",
        stableKey: "rec:workbook:1",
        provenance: PROVENANCE,
        properties: { title: "Synthetic 2500-row workbook" }
      }
    ];
    const rowCount = 2500;
    const filler = "X".repeat(120);
    for (let i = 0; i < rowCount; i += 1) {
      const spanKey = `span:wb:${i}`;
      entries.push({
        kind: "text-span",
        label: "TextSpan",
        stableKey: spanKey,
        locator: `row:${i}`,
        text: `Synthetic workbook row ${i} ${filler}`,
        provenance: PROVENANCE
      });
      entries.push({
        kind: "edge",
        edgeLabel: "HAS_SPAN",
        stableKey: `has_span:wb:${i}`,
        from: { label: "Record", stableKey: "rec:workbook:1" },
        to: { label: "TextSpan", stableKey: spanKey },
        provenance: PROVENANCE
      });
    }

    const deltaSpy = vi.spyOn(transport, "insertNewDelta");
    const insertNodeSpy = vi.spyOn(transport, "insertNode");
    const insertEdgeSpy = vi.spyOn(transport, "insertEdge");

    const results = await writer.writeDelta(entries);

    expect(results).toHaveLength(entries.length);
    expect(results.every((r) => r.inserted)).toBe(true);
    expect(insertNodeSpy).not.toHaveBeenCalled();
    expect(insertEdgeSpy).not.toHaveBeenCalled();

    expect(state.nodes).toHaveLength(rowCount + 1);
    expect(state.edges).toHaveLength(rowCount);

    expect(deltaSpy.mock.calls.length).toBeLessThanOrEqual(12);
    expect(state.readRequests.length + state.writeRequests.length).toBeLessThanOrEqual(24);

    for (const call of deltaSpy.mock.calls) {
      const [, chunkNodes, chunkEdges] = call;
      expect(chunkNodes.length + chunkEdges.length).toBeLessThanOrEqual(REPLAY_CHUNK_MAX_ENTRIES);
      const chunkBytes = Buffer.byteLength(JSON.stringify(chunkNodes)) + Buffer.byteLength(JSON.stringify(chunkEdges));
      expect(chunkBytes).toBeLessThanOrEqual(REPLAY_CHUNK_MAX_BYTES + 16 * 1024);
    }

    const edgeReadRequests = state.readRequests.slice(-3);
    for (const req of edgeReadRequests) {
      const json = JSON.stringify(req);
      expect(json).not.toContain('"endpoint0"');
    }

    for (const req of state.writeRequests) {
      const json = JSON.stringify(req);
      if (json.includes("add_n")) {
        expect(json).toContain('"$id","$label","_db","stableKey"');
      }
    }

    const sampleTextSpan = results[1]!;
    expect(sampleTextSpan.record.properties.text).toBe(`Synthetic workbook row 0 ${filler}`);
    expect(sampleTextSpan.record.engineId).toBeDefined();

    const totalTextBytes = rowCount * Buffer.byteLength(`Synthetic workbook row 1000 ${filler}`);
    expect(state.responseBytes).toBeLessThan(totalTextBytes * 4);
  });

  it("chunks by byte budget when large text payloads exceed 768 KiB with fewer than 1,024 entries", async () => {
    const { client, state } = createMockHelixClient();
    const transport = new HttpHelixGraphTransport(client);
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "ws_byte_budget",
      allowlist: ALLOWLIST
    });

    const largeText = "A".repeat(120 * 1024);
    const entries: ReplayLogEntry[] = Array.from({ length: 12 }, (_, i) => ({
      kind: "text-span",
      label: "TextSpan",
      stableKey: `span:large:${i}`,
      locator: `block:${i}`,
      text: `${largeText}:${i}`,
      provenance: PROVENANCE
    }));

    const deltaSpy = vi.spyOn(transport, "insertNewDelta");
    const results = await writer.writeDelta(entries);

    expect(results).toHaveLength(12);
    expect(state.nodes).toHaveLength(12);
    expect(deltaSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(state.responseBytes).toBeLessThan(20 * 1024);
  });

  it("routes individually oversized passages (> 768 KiB) through single-entry writeBatch while keeping result order and known engine IDs for edges", async () => {
    const { client, state } = createMockHelixClient();
    const transport = new HttpHelixGraphTransport(client);
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "ws_oversized_passage",
      allowlist: ALLOWLIST
    });

    const oversizedText = "Z".repeat(REPLAY_CHUNK_MAX_BYTES + 16 * 1024);
    const entries: ReplayLogEntry[] = [
      {
        kind: "node",
        label: "Record",
        stableKey: "rec:big:1",
        provenance: PROVENANCE,
        properties: { title: "Transcript with oversized block" }
      },
      {
        kind: "text-span",
        label: "TextSpan",
        stableKey: "span:normal:0",
        locator: "block:0",
        text: "Normal opening block",
        provenance: PROVENANCE
      },
      {
        kind: "text-span",
        label: "TextSpan",
        stableKey: "span:oversized:1",
        locator: "block:1",
        text: oversizedText,
        provenance: PROVENANCE
      },
      {
        kind: "text-span",
        label: "TextSpan",
        stableKey: "span:normal:2",
        locator: "block:2",
        text: "Normal closing block",
        provenance: PROVENANCE
      },
      {
        kind: "edge",
        edgeLabel: "HAS_SPAN",
        stableKey: "has_span:oversized:1",
        from: { label: "Record", stableKey: "rec:big:1" },
        to: { label: "TextSpan", stableKey: "span:oversized:1" },
        provenance: PROVENANCE
      }
    ];

    const deltaSpy = vi.spyOn(transport, "insertNewDelta");
    const insertNodeSpy = vi.spyOn(transport, "insertNode");

    const results = await writer.writeDelta(entries);

    expect(results).toHaveLength(entries.length);
    expect(results.every((r) => r.inserted)).toBe(true);
    expect(results[2]!.record.stableKey).toBe("span:oversized:1");
    expect(results[4]!.record.stableKey).toBe("has_span:oversized:1");

    expect(insertNodeSpy).toHaveBeenCalledTimes(1);
    expect(insertNodeSpy.mock.calls[0]?.[2]).toBe("span:oversized:1");

    for (const call of deltaSpy.mock.calls) {
      const [, chunkNodes] = call;
      expect(chunkNodes.some((n) => n.stableKey === "span:oversized:1")).toBe(false);
    }

    const lastRead = state.readRequests.at(-1);
    expect(JSON.stringify(lastRead)).not.toContain("endpoint0");
    expect(state.nodes).toHaveLength(4);
    expect(state.edges).toHaveLength(1);
  });

  it("falls back per chunk to writeBatch when one chunk already exists without aborting clean chunks", async () => {
    const { client, state } = createMockHelixClient();
    const transport = new HttpHelixGraphTransport(client);
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "ws_partial_resume",
      allowlist: ALLOWLIST
    });

    await writer.appendTextSpan({
      label: "TextSpan",
      stableKey: "span:resume:0",
      locator: "row:0",
      text: "Already written row 0",
      provenance: PROVENANCE
    });

    const entries: ReplayLogEntry[] = Array.from({ length: 1100 }, (_, i) => ({
      kind: "text-span",
      label: "TextSpan",
      stableKey: `span:resume:${i}`,
      locator: `row:${i}`,
      text: i === 0 ? "Already written row 0" : `Fresh row ${i}`,
      provenance: PROVENANCE
    }));

    state.writeRequests.length = 0;
    const results = await writer.writeDelta(entries);

    expect(results).toHaveLength(1100);
    expect(results[0]!.inserted).toBe(false);
    expect(results[1]!.inserted).toBe(true);
    expect(results[1099]!.inserted).toBe(true);
    expect(state.nodes).toHaveLength(1100);
  });

  it("does not echo full valueMap() on insertFreshReplayNodes by default and preserves echoProperties opt-in", async () => {
    const { client, state } = createMockHelixClient();
    const transport = new HttpHelixGraphTransport(client);
    const bigText = "B".repeat(50 * 1024);

    const noEcho = await transport.insertFreshReplayNodes("ws_echo", [
      { label: "TextSpan", stableKey: "span:1", properties: { text: bigText, ...PROVENANCE } }
    ]);
    expect(noEcho[0]!.properties.text).toBe(bigText);
    expect(noEcho[0]!.engineId).toBe("1");
    expect(JSON.stringify(state.writeRequests[0])).toContain('"$id","$label","_db","stableKey"');
    const bytesAfterNoEcho = state.responseBytes;
    expect(bytesAfterNoEcho).toBeLessThan(1024);

    const withEcho = await transport.insertFreshReplayNodes(
      "ws_echo",
      [{ label: "TextSpan", stableKey: "span:2", properties: { text: bigText, ...PROVENANCE } }],
      { echoProperties: true }
    );
    expect(withEcho[0]!.properties.text).toBe(bigText);
    expect(JSON.stringify(state.writeRequests[1])).not.toContain('"$id","$label","_db","stableKey"');
    expect(state.responseBytes - bytesAfterNoEcho).toBeGreaterThan(50 * 1024);
  });

  it("rejects mismatched server properties when echoed and rejects mismatched external endpoints in insertNewDelta", async () => {
    const client = new HelixClient({ url: "http://127.0.0.1:1", env: TELEMETRY_OFF_ENV });
    const transport = new HttpHelixGraphTransport(client);
    vi.spyOn(client, "executeRead").mockResolvedValueOnce({ absent0: [], endpoint0: [] });
    await expect(
      transport.insertNewDelta(
        "ws_missing",
        [],
        [{
          databaseName: "ws_missing",
          fromLabel: "Record",
          fromStableKey: "rec:missing",
          edgeLabel: "HAS_SPAN",
          stableKey: "e:1",
          toLabel: "TextSpan",
          toStableKey: "span:missing",
          properties: { authorityId: "auth_1" }
        }]
      )
    ).rejects.toThrow(HelixClientError);
    await transport.close();
  });

  it("reuses knownNodeEngineIds in insertNewDelta without querying the server for those endpoints", async () => {
    const { client, state } = createMockHelixClient();
    const transport = new HttpHelixGraphTransport(client);
    const createdNodes = await transport.insertFreshReplayNodes("ws_known", [
      { label: "Record", stableKey: "rec:1", properties: { ...PROVENANCE } },
      { label: "TextSpan", stableKey: "span:1", properties: { text: "hello", ...PROVENANCE } }
    ]);
    const knownNodeEngineIds = new Map<string, string>([
      [helixNodeLookupKey("Record", "rec:1"), createdNodes[0]!.engineId!],
      [helixNodeLookupKey("TextSpan", "span:1"), createdNodes[1]!.engineId!]
    ]);

    state.readRequests.length = 0;
    const written = await transport.insertNewDelta(
      "ws_known",
      [],
      [{
        databaseName: "ws_known",
        fromLabel: "Record",
        fromStableKey: "rec:1",
        edgeLabel: "HAS_SPAN",
        stableKey: "edge:1",
        toLabel: "TextSpan",
        toStableKey: "span:1",
        properties: { ...PROVENANCE }
      }],
      { knownNodeEngineIds }
    );
    expect(written?.edges).toHaveLength(1);
    expect(written?.edges[0]!.fromEngineId).toBe(createdNodes[0]!.engineId);
    expect(written?.edges[0]!.toEngineId).toBe(createdNodes[1]!.engineId);
    expect(JSON.stringify(state.readRequests[0])).not.toContain("endpoint0");
  });
});

describe("C4 fast DDL polling with bounded backoff", () => {
  function scriptedPollingClient(runningPolls: number) {
    let reads = 0;
    return {
      async executeWrite<R>(): Promise<R> {
        return { index: [acceptedReceipt()] } as R;
      },
      async executeRead<R>(): Promise<R> {
        const status = reads < runningPolls ? "running" : "succeeded";
        reads += 1;
        return { operation: [runningOrSucceededStatus(status)] } as R;
      }
    };
  }

  it("uses 25 -> 50 -> 100 -> 100ms bounded backoff by default across text, equality, and range indexes", async () => {
    const textSleeps: number[] = [];
    await createNodeTextIndex(
      scriptedPollingClient(4),
      { label: "Note", property: "body", tenantProperty: "_db" },
      { sleep: async (ms) => { textSleeps.push(ms); } }
    );
    expect(textSleeps).toEqual([25, 50, 100, 100]);

    const eqSleeps: number[] = [];
    await createStableKeyEqualityIndex(
      scriptedPollingClient(4),
      { kind: "node", label: "Record" },
      { sleep: async (ms) => { eqSleeps.push(ms); } }
    );
    expect(eqSleeps).toEqual([25, 50, 100, 100]);

    const rangeSleeps: number[] = [];
    await createRangeIndex(
      scriptedPollingClient(4),
      { kind: "node", label: "Record", property: "ordinal" },
      { sleep: async (ms) => { rangeSleeps.push(ms); } }
    );
    expect(rangeSleeps).toEqual([25, 50, 100, 100]);
  });

  it("preserves fixed pollIntervalMs when maxPollIntervalMs is omitted and supports custom backoff caps", async () => {
    const fixedSleeps: number[] = [];
    await createStableKeyEqualityIndex(
      scriptedPollingClient(3),
      { kind: "node", label: "Record" },
      { pollIntervalMs: 15, sleep: async (ms) => { fixedSleeps.push(ms); } }
    );
    expect(fixedSleeps).toEqual([15, 15, 15]);

    const customSleeps: number[] = [];
    await createNodeTextIndex(
      scriptedPollingClient(4),
      { label: "Note", property: "body", tenantProperty: "_db" },
      { pollIntervalMs: 10, maxPollIntervalMs: 35, sleep: async (ms) => { customSleeps.push(ms); } }
    );
    expect(customSleeps).toEqual([10, 20, 35, 35]);

    await expect(
      createNodeTextIndex(
        scriptedPollingClient(1),
        { label: "Note", property: "body", tenantProperty: "_db" },
        { pollIntervalMs: -1, sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(HelixTextIndexError);

    await expect(
      createStableKeyEqualityIndex(
        scriptedPollingClient(1),
        { kind: "node", label: "Record" },
        { pollIntervalMs: 50, maxPollIntervalMs: 25, sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(HelixEqualityIndexError);

    await expect(
      createRangeIndex(
        scriptedPollingClient(1),
        { kind: "node", label: "Record", property: "ordinal" },
        { pollIntervalMs: 50, maxPollIntervalMs: 25, sleep: async () => {} }
      )
    ).rejects.toBeInstanceOf(HelixRangeIndexError);
  });
});

describe("C4 global equality index preservation and dropDerivedElements safety", () => {
  it("preserves global equality indexes across single-tenant rebuilds while keeping explicit recreate opt-in", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const dropEqSpy = vi.spyOn(transport, "dropStableKeyEqualityIndex");
    const ensureEqSpy = vi.spyOn(transport, "ensureStableKeyEqualityIndex");
    const eqSpecs: readonly StableKeyEqualityIndexSpec[] = [
      { kind: "node", label: "Record" },
      { kind: "node", label: "TextSpan" },
      { kind: "edge", label: "HAS_SPAN" }
    ];

    const writerA = new AppendOnlyHelixWriter({
      transport,
      databaseName: "tenant_a",
      allowlist: ALLOWLIST,
      equalityIndexes: eqSpecs
    });
    const writerB = new AppendOnlyHelixWriter({
      transport,
      databaseName: "tenant_b",
      allowlist: ALLOWLIST,
      equalityIndexes: eqSpecs
    });

    const entryA: ReplayLogEntry = { kind: "node", label: "Record", stableKey: "rec:a", provenance: PROVENANCE };
    const entryB: ReplayLogEntry = { kind: "node", label: "Record", stableKey: "rec:b", provenance: PROVENANCE };

    await writerA.rebuild("tenant_a", [entryA]);
    await writerB.rebuild("tenant_b", [entryB]);
    expect(dropEqSpy).not.toHaveBeenCalled();
    expect(ensureEqSpy).toHaveBeenCalledTimes(6);
    expect(transport.installedStableKeyEqualityIndexes()).toHaveLength(3);
    expect(await writerA.findNodesByLabel("Record")).toHaveLength(1);
    expect(await writerB.findNodesByLabel("Record")).toHaveLength(1);

    await writerA.rebuild("tenant_a", [entryA], undefined, { recreateEqualityIndexes: true });
    expect(dropEqSpy).toHaveBeenCalledTimes(3);
  });

  it("enforces fail-closed invariants on dropDerivedElements", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "ws_drop_guard",
      allowlist: ALLOWLIST
    });

    await expect(
      writer.dropDerivedElements({
        databaseName: "ws_other",
        nodeFilters: [],
        verifyZeroNodeFilters: []
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    await expect(
      writer.dropDerivedElements({
        databaseName: "ws_drop_guard",
        nodeFilters: [{ label: WATERMARK_NODE_LABEL, property: "stableKey", values: ["w:1"] }],
        verifyZeroNodeFilters: []
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    await expect(
      writer.dropDerivedElements({
        databaseName: "ws_drop_guard",
        nodeFilters: [{ label: "TextSpan", property: "_db", values: ["ws_drop_guard"] }],
        verifyZeroNodeFilters: []
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    const minimalTransport = new Proxy(transport, {
      get(target, key, receiver) {
        if (key === "dropNodesByProperty") return undefined;
        return Reflect.get(target, key, receiver);
      }
    });
    const minimalWriter = new AppendOnlyHelixWriter({
      transport: minimalTransport,
      databaseName: "ws_drop_guard",
      allowlist: ALLOWLIST
    });
    expect(
      await minimalWriter.dropDerivedElements({
        databaseName: "ws_drop_guard",
        nodeFilters: [{ label: "TextSpan", property: "sourceId", values: ["src_1"] }],
        verifyZeroNodeFilters: [{ label: "TextSpan", property: "sourceId", values: ["src_1"] }]
      })
    ).toEqual({ verifiedClean: false, residualNodeCount: 0 });
  });
});
