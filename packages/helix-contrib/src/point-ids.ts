import {
  EdgeRef,
  NodeRef,
  Predicate,
  ShortestPathDirection,
  g,
  readBatch,
  type ReadBatch
} from "@helix-db/helix-db";
import { storedNodesFromReadRows, type StoredHelixEdge, type StoredHelixNode } from "./client.js";
import type { HelixReadClient } from "./read-query.js";
import type { ScalarPropertyValue } from "./text-span.js";

export const HELIX_MAX_FILTER_POINT_READS = 256;

export type PointIdInput = string | bigint | number;
export type ShortestPathDirectionValue = "out" | "in" | "both";

export type HelixPointReadErrorCode = "invalid_point_read_input" | "point_read_error";

export class HelixPointReadError extends Error {
  readonly code: HelixPointReadErrorCode;

  constructor(
    code: HelixPointReadErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixPointReadError";
    this.code = code;
  }
}

export interface PointIdsReadQuery {
  readonly kind?: "node" | "edge";
  readonly label?: string;
  readonly databaseName: string;
  readonly engineIds: readonly PointIdInput[];
  readonly binding?: string;
  readonly properties?: readonly string[];
  readonly chunkSize?: number;
  readonly deduplicate?: boolean;
}

export interface ShortestPathQuery {
  readonly sourceEngineId: PointIdInput;
  readonly targetEngineId: PointIdInput;
  readonly maxDepth: number;
  readonly edgeLabel?: string;
  readonly direction?: ShortestPathDirectionValue;
  readonly binding?: string;
}

export interface ShortestPathResult {
  readonly found: boolean;
  readonly hopCount?: number;
  readonly nodeEngineIds: readonly string[];
}

export interface IncidentEdgesByPointIdsQuery {
  readonly databaseName: string;
  readonly nodeEngineIds: readonly PointIdInput[];
  readonly direction?: ShortestPathDirectionValue;
  readonly edgeLabel?: string;
  readonly chunkSize?: number;
}

export function normalizePointId(raw: PointIdInput, field = "engineId"): bigint {
  if (typeof raw === "bigint") {
    if (raw < 0n) {
      throw new HelixPointReadError("invalid_point_read_input", `${field} must be a non-negative integer.`);
    }
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new HelixPointReadError("invalid_point_read_input", `${field} must be a non-negative safe integer.`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  throw new HelixPointReadError("invalid_point_read_input", `${field} must be a non-negative integer ID.`);
}

export function chunkPointIds(
  ids: readonly PointIdInput[],
  options: { readonly chunkSize?: number; readonly deduplicate?: boolean } = {}
): readonly (readonly bigint[])[] {
  const chunkSize = options.chunkSize ?? HELIX_MAX_FILTER_POINT_READS;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > HELIX_MAX_FILTER_POINT_READS) {
    throw new HelixPointReadError(
      "invalid_point_read_input",
      `Point-read chunkSize must be an integer from 1 through ${HELIX_MAX_FILTER_POINT_READS}.`
    );
  }
  const deduplicate = options.deduplicate ?? true;
  const seen = new Set<bigint>();
  const normalized: bigint[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    const id = normalizePointId(ids[i]!, `engineIds[${i}]`);
    if (deduplicate) {
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
    }
    normalized.push(id);
  }
  const chunks: (readonly bigint[])[] = [];
  for (let offset = 0; offset < normalized.length; offset += chunkSize) {
    chunks.push(Object.freeze(normalized.slice(offset, offset + chunkSize)));
  }
  return Object.freeze(chunks);
}

export function buildPointIdsReadBatch(query: PointIdsReadQuery): ReadBatch {
  const kind = query.kind ?? "node";
  if (kind !== "node" && kind !== "edge") {
    throw new HelixPointReadError("invalid_point_read_input", "Point-read kind must be node or edge.");
  }
  assertNonEmptyToken("databaseName", query.databaseName);
  if (query.label !== undefined) {
    assertNonEmptyToken("label", query.label);
  }
  const binding = query.binding ?? (kind === "edge" ? "edges" : "nodes");
  assertNonEmptyToken("binding", binding);
  const chunks = chunkPointIds(query.engineIds, {
    chunkSize: query.chunkSize ?? HELIX_MAX_FILTER_POINT_READS,
    deduplicate: query.deduplicate ?? true
  });
  if (chunks.length === 0) {
    throw new HelixPointReadError("invalid_point_read_input", "Point-read batch requires at least one engineId.");
  }
  if (chunks.length > 1) {
    throw new HelixPointReadError(
      "invalid_point_read_input",
      `Single point-read batch exceeds MAX_FILTER_POINT_READS (${HELIX_MAX_FILTER_POINT_READS}); use buildChunkedPointIdsReadBatches or readNodesByPointIds.`
    );
  }
  return buildSingleChunkPointReadBatch(kind, query.databaseName, query.label, chunks[0]!, binding, query.properties);
}

export function buildChunkedPointIdsReadBatches(query: PointIdsReadQuery): readonly ReadBatch[] {
  const kind = query.kind ?? "node";
  if (kind !== "node" && kind !== "edge") {
    throw new HelixPointReadError("invalid_point_read_input", "Point-read kind must be node or edge.");
  }
  assertNonEmptyToken("databaseName", query.databaseName);
  if (query.label !== undefined) {
    assertNonEmptyToken("label", query.label);
  }
  const binding = query.binding ?? (kind === "edge" ? "edges" : "nodes");
  assertNonEmptyToken("binding", binding);
  const chunks = chunkPointIds(query.engineIds, {
    chunkSize: query.chunkSize ?? HELIX_MAX_FILTER_POINT_READS,
    deduplicate: query.deduplicate ?? true
  });
  return Object.freeze(
    chunks.map((chunk) =>
      buildSingleChunkPointReadBatch(kind, query.databaseName, query.label, chunk, binding, query.properties)
    )
  );
}

export async function readNodesByPointIds(
  client: HelixReadClient,
  query: Omit<PointIdsReadQuery, "kind">
): Promise<readonly StoredHelixNode[]> {
  const binding = query.binding ?? "nodes";
  const batches = buildChunkedPointIdsReadBatches({ ...query, kind: "node" });
  if (batches.length === 0) {
    return Object.freeze([]);
  }
  const collected: StoredHelixNode[] = [];
  for (const batch of batches) {
    const result = await client.executeRead<Record<string, unknown>>(batch);
    const rows = storedNodesFromReadRows(result[binding], query.databaseName, query.label ?? "");
    collected.push(...rows);
  }
  return Object.freeze(collected);
}

export async function readEdgesByPointIds(
  client: HelixReadClient,
  query: Omit<PointIdsReadQuery, "kind" | "properties">
): Promise<readonly StoredHelixEdge[]> {
  const binding = query.binding ?? "edges";
  const batches = buildChunkedPointIdsReadBatches({ ...query, kind: "edge" });
  if (batches.length === 0) {
    return Object.freeze([]);
  }
  const collected: StoredHelixEdge[] = [];
  for (const batch of batches) {
    const result = await client.executeRead<Record<string, unknown>>(batch);
    const rawRows = result[binding];
    if (Array.isArray(rawRows)) {
      for (const row of rawRows) {
        collected.push(decodeStoredEdge(row, query.databaseName, query.label ?? ""));
      }
    }
  }
  return Object.freeze(collected);
}

export function buildShortestPathBatch(query: ShortestPathQuery): ReadBatch {
  const sourceId = normalizePointId(query.sourceEngineId, "sourceEngineId");
  const targetId = normalizePointId(query.targetEngineId, "targetEngineId");
  if (!Number.isSafeInteger(query.maxDepth) || query.maxDepth < 1) {
    throw new HelixPointReadError("invalid_point_read_input", "shortest_path maxDepth must be a positive safe integer.");
  }
  if (query.edgeLabel !== undefined) {
    assertNonEmptyToken("edgeLabel", query.edgeLabel);
  }
  const directionValue: ShortestPathDirectionValue = query.direction ?? "both";
  const direction = toShortestPathDirection(directionValue);
  const binding = query.binding ?? "path";
  assertNonEmptyToken("binding", binding);
  return readBatch()
    .varAs(
      binding,
      g().shortestPath(NodeRef.id(sourceId), NodeRef.id(targetId), query.maxDepth, {
        ...(query.edgeLabel === undefined ? {} : { label: query.edgeLabel }),
        direction
      })
    )
    .returning([binding]);
}

export function parseShortestPathResult(rows: unknown): ShortestPathResult {
  if (!Array.isArray(rows)) {
    throw new HelixPointReadError(
      "point_read_error",
      "Helix shortest_path did not return a node ID list."
    );
  }
  const nodeEngineIds: string[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const entry = rows[i];
    if (typeof entry === "number" || typeof entry === "bigint" || typeof entry === "string") {
      nodeEngineIds.push(String(normalizePointId(entry, `path[${i}]`)));
    } else if (entry !== null && typeof entry === "object" && "$id" in entry) {
      const candidate = (entry as { readonly $id?: unknown }).$id;
      if (typeof candidate === "number" || typeof candidate === "bigint" || typeof candidate === "string") {
        nodeEngineIds.push(String(normalizePointId(candidate, `path[${i}].$id`)));
      } else {
        throw new HelixPointReadError("point_read_error", `Helix shortest_path entry ${i} had an unreadable $id.`);
      }
    } else {
      throw new HelixPointReadError("point_read_error", `Helix shortest_path entry ${i} is not a valid node ID.`);
    }
  }
  const frozenIds = Object.freeze(nodeEngineIds);
  if (frozenIds.length === 0) {
    return Object.freeze({ found: false, nodeEngineIds: frozenIds });
  }
  return Object.freeze({
    found: true,
    hopCount: frozenIds.length - 1,
    nodeEngineIds: frozenIds
  });
}

export async function readShortestPath(
  client: HelixReadClient,
  query: ShortestPathQuery
): Promise<ShortestPathResult> {
  const binding = query.binding ?? "path";
  const result = await client.executeRead<Record<string, unknown>>(buildShortestPathBatch(query));
  return parseShortestPathResult(result[binding]);
}

export function buildIncidentEdgesReadBatches(query: IncidentEdgesByPointIdsQuery): readonly ReadBatch[] {
  assertNonEmptyToken("databaseName", query.databaseName);
  if (query.edgeLabel !== undefined) {
    assertNonEmptyToken("edgeLabel", query.edgeLabel);
  }
  const direction = query.direction ?? "both";
  if (direction !== "out" && direction !== "in" && direction !== "both") {
    throw new HelixPointReadError(
      "invalid_point_read_input",
      'incident edge direction must be "out", "in", or "both".'
    );
  }
  const chunks = chunkPointIds(query.nodeEngineIds, {
    chunkSize: query.chunkSize ?? HELIX_MAX_FILTER_POINT_READS,
    deduplicate: true
  });
  return Object.freeze(
    chunks.map((chunk) => {
      const start = g().n(chunk.length === 1 ? NodeRef.id(chunk[0]!) : NodeRef.ids([...chunk]));
      let batch = readBatch();
      const bindings: string[] = [];
      if (direction === "out" || direction === "both") {
        const outStep = query.edgeLabel === undefined ? start.outE() : start.outE(query.edgeLabel);
        batch = batch.varAs("outEdges", outStep.edgeHas("_db", query.databaseName).edgeProperties());
        bindings.push("outEdges");
      }
      if (direction === "in" || direction === "both") {
        const inStep = query.edgeLabel === undefined ? start.inE() : start.inE(query.edgeLabel);
        batch = batch.varAs("inEdges", inStep.edgeHas("_db", query.databaseName).edgeProperties());
        bindings.push("inEdges");
      }
      return batch.returning(bindings);
    })
  );
}

export async function readIncidentEdgesByPointIds(
  client: HelixReadClient,
  query: IncidentEdgesByPointIdsQuery
): Promise<readonly StoredHelixEdge[]> {
  const batches = buildIncidentEdgesReadBatches(query);
  if (batches.length === 0) {
    return Object.freeze([]);
  }
  const direction = query.direction ?? "both";
  const bindings = direction === "out" ? ["outEdges"] : direction === "in" ? ["inEdges"] : ["outEdges", "inEdges"];
  const collected: StoredHelixEdge[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    const result = await client.executeRead<Record<string, unknown>>(batch);
    for (const binding of bindings) {
      const rawRows = result[binding];
      if (!Array.isArray(rawRows)) continue;
      for (const row of rawRows) {
        const decoded = decodeStoredEdge(row, query.databaseName, query.edgeLabel ?? "");
        if (decoded.databaseName !== query.databaseName) continue;
        const dedupeKey = `${decoded.label}\0${decoded.engineId ?? decoded.stableKey}\0${decoded.fromEngineId ?? ""}\0${decoded.toEngineId ?? ""}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        collected.push(decoded);
      }
    }
  }
  return Object.freeze(collected);
}

export function isUnsupportedShortestPathError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("shortest_path") ||
    message.includes("shortestpath") ||
    message.includes("unsupported in-memory read step") ||
    message.includes("unknown variant")
  );
}

function buildSingleChunkPointReadBatch(
  kind: "node" | "edge",
  databaseName: string,
  label: string | undefined,
  chunk: readonly bigint[],
  binding: string,
  properties: readonly string[] | undefined
): ReadBatch {
  const idPredicate =
    chunk.length === 1 ? Predicate.eq("$id", chunk[0]!) : Predicate.isIn("$id", [...chunk]);
  if (kind === "edge") {
    const base = label === undefined ? g().e(EdgeRef.all()) : g().eWithLabel(label);
    return readBatch()
      .varAs(binding, base.has("_db", databaseName).where(idPredicate).edgeProperties())
      .returning([binding]);
  }
  const base = label === undefined ? g().n(NodeRef.all()) : g().nWithLabel(label);
  const filtered = base.has("_db", databaseName).where(idPredicate);
  if (properties !== undefined) {
    const requested = ["$id", "$label", "_db", "stableKey"];
    for (const property of properties) {
      assertNonEmptyToken("properties", property);
      requested.push(property);
    }
    return readBatch().varAs(binding, filtered.valueMap([...new Set(requested)])).returning([binding]);
  }
  return readBatch().varAs(binding, filtered.valueMap()).returning([binding]);
}

function toShortestPathDirection(value: ShortestPathDirectionValue): ShortestPathDirection {
  switch (value) {
    case "out":
      return ShortestPathDirection.Out;
    case "in":
      return ShortestPathDirection.In;
    case "both":
      return ShortestPathDirection.Both;
    default:
      throw new HelixPointReadError(
        "invalid_point_read_input",
        "shortest_path direction must be \"out\", \"in\", or \"both\"."
      );
  }
}

function assertNonEmptyToken(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HelixPointReadError("invalid_point_read_input", `${field} must be a non-empty string.`);
  }
}

function decodeStoredEdge(raw: unknown, fallbackDb: string, fallbackLabel: string): StoredHelixEdge {
  const record = asRecord(raw);
  const properties = extractScalarProperties(record);
  const engineId = stringifyEngineId(record.$id);
  const fromEngineId = stringifyEngineId(record.$from);
  const toEngineId = stringifyEngineId(record.$to);
  const label = typeof record.$label === "string" ? record.$label : fallbackLabel;
  const databaseName = typeof properties._db === "string" ? properties._db : fallbackDb;
  const stableKey = typeof properties.stableKey === "string" ? properties.stableKey : "";
  const fromStableKey = typeof properties._fromStableKey === "string" ? properties._fromStableKey : undefined;
  const toStableKey = typeof properties._toStableKey === "string" ? properties._toStableKey : undefined;
  return Object.freeze({
    ...(engineId === undefined ? {} : { engineId }),
    label,
    databaseName,
    stableKey,
    ...(fromEngineId === undefined ? {} : { fromEngineId }),
    ...(toEngineId === undefined ? {} : { toEngineId }),
    ...(fromStableKey === undefined ? {} : { fromStableKey }),
    ...(toStableKey === undefined ? {} : { toStableKey }),
    properties
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function stringifyEngineId(value: unknown): string | undefined {
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function extractScalarProperties(
  record: Record<string, unknown>
): Readonly<Record<string, ScalarPropertyValue>> {
  const result: Record<string, ScalarPropertyValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith("$")) {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      result[key] = value;
    } else if (typeof value === "bigint") {
      result[key] = Number(value);
    }
  }
  return Object.freeze(result);
}
