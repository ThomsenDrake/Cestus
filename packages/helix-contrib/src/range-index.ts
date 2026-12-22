import {
  HelixError,
  IndexSpec,
  Order,
  Predicate,
  RangeIndexDirection,
  g,
  parseIndexDdlReceipt,
  parseIndexOperationStatus,
  readBatch,
  writeBatch,
  type IndexDdlReceipt,
  type IndexOperationStatus,
  type ReadBatch,
  type WriteBatch
} from "@helix-db/helix-db";
import { storedNodesFromReadRows, type StoredHelixEdge, type StoredHelixNode } from "./client.js";
import type { HelixReadClient } from "./read-query.js";
import type { HelixTextIndexReader, HelixTextIndexWriter, TextIndexActivationControl } from "./text-index.js";
import type { ScalarPropertyValue } from "./text-span.js";

export type RangeIndexKind = "node" | "edge";
export type RangeIndexDirectionValue = "asc" | "desc";

export interface RangeIndexSpec {
  readonly kind: RangeIndexKind;
  readonly label: string;
  readonly property: string;
  readonly direction?: RangeIndexDirectionValue;
}

export interface NormalizedRangeIndexSpec {
  readonly kind: RangeIndexKind;
  readonly label: string;
  readonly property: string;
  readonly direction: RangeIndexDirectionValue;
}

export type HelixRangeIndexErrorCode =
  | "index_not_found"
  | "index_operation_blocked"
  | "invalid_range_input"
  | "range_index_error";

export class HelixRangeIndexError extends Error {
  readonly code: HelixRangeIndexErrorCode;

  constructor(
    code: HelixRangeIndexErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixRangeIndexError";
    this.code = code;
  }
}

export interface RangePaginationCursor {
  readonly value: ScalarPropertyValue;
  readonly engineId: string | bigint | number;
}

export interface RangePaginationQuery {
  readonly kind?: RangeIndexKind;
  readonly label: string;
  readonly databaseName: string;
  readonly property: string;
  readonly order?: RangeIndexDirectionValue;
  readonly gte?: ScalarPropertyValue;
  readonly gt?: ScalarPropertyValue;
  readonly lte?: ScalarPropertyValue;
  readonly lt?: ScalarPropertyValue;
  readonly after?: RangePaginationCursor;
  readonly limit: number;
  readonly binding?: string;
  readonly properties?: readonly string[];
}

export interface RangeNodePageResult {
  readonly items: readonly StoredHelixNode[];
  readonly nextCursor?: RangePaginationCursor;
}

export interface RangeEdgePageResult {
  readonly items: readonly StoredHelixEdge[];
  readonly nextCursor?: RangePaginationCursor;
}

const DEFAULT_INDEX_POLL_INTERVAL_MS = 25;
const DEFAULT_INDEX_MAX_POLL_INTERVAL_MS = 100;
const DEFAULT_INDEX_TIMEOUT_MS = 15 * 60 * 1_000;

export function rangeIndexKey(spec: RangeIndexSpec): string {
  const checked = assertRangeIndexSpec(spec);
  return `${checked.kind}:${checked.label}:${checked.property}:${checked.direction}`;
}

export function assertRangeIndexSpec(spec: RangeIndexSpec): NormalizedRangeIndexSpec {
  if (spec.kind !== "node" && spec.kind !== "edge") {
    throw new HelixRangeIndexError("invalid_range_input", "Range index kind must be node or edge.");
  }
  assertNonEmptyToken("label", spec.label);
  assertNonEmptyToken("property", spec.property);
  const direction: RangeIndexDirectionValue = spec.direction ?? "asc";
  if (direction !== "asc" && direction !== "desc") {
    throw new HelixRangeIndexError("invalid_range_input", "Range index direction must be asc or desc.");
  }
  return Object.freeze({
    kind: spec.kind,
    label: spec.label,
    property: spec.property,
    direction
  });
}

export function normalizeRangeIndexSpecs(
  specs: readonly RangeIndexSpec[]
): readonly NormalizedRangeIndexSpec[] {
  const seen = new Set<string>();
  const normalized: NormalizedRangeIndexSpec[] = [];
  for (const spec of specs) {
    const checked = assertRangeIndexSpec(spec);
    const key = `${checked.kind}:${checked.label}:${checked.property}`;
    if (seen.has(key)) {
      throw new HelixRangeIndexError(
        "invalid_range_input",
        `Range index ${checked.kind} ${checked.label}.${checked.property} is declared more than once.`
      );
    }
    seen.add(key);
    normalized.push(checked);
  }
  return Object.freeze(normalized);
}

export function buildCreateRangeIndexBatch(spec: RangeIndexSpec): WriteBatch {
  return writeBatch()
    .varAs("index", g().createIndexIfNotExists(toIndexSpec(spec)))
    .returning(["index"]);
}

export function buildDropRangeIndexBatch(spec: RangeIndexSpec): WriteBatch {
  return writeBatch()
    .varAs("dropped", g().dropIndex(toIndexSpec(spec)))
    .returning(["dropped"]);
}

export async function createRangeIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: RangeIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<IndexDdlReceipt> {
  const written = await client.executeWrite<Record<string, unknown>>(buildCreateRangeIndexBatch(spec));
  const receipt = readDdlReceipt(written);
  if (receipt.kind === "already_active") {
    return receipt;
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
  return receipt;
}

export async function dropRangeIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: RangeIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  const checked = assertRangeIndexSpec(spec);
  let written: unknown;
  try {
    written = await client.executeWrite(buildDropRangeIndexBatch(checked));
  } catch (error) {
    const visible = visibleRangeIndexFailure(error);
    if (visible instanceof HelixRangeIndexError && visible.code === "index_not_found") {
      return;
    }
    throw visible;
  }
  const receipt = readDdlReceipt(written, "dropped");
  if (receipt.kind === "already_active") {
    throw new HelixRangeIndexError(
      "range_index_error",
      `Helix range index ${checked.kind} ${checked.label}.${checked.property} drop reported the index still active.`
    );
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
}

export async function recreateRangeIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: RangeIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  await dropRangeIndex(client, spec, control);
  await createRangeIndex(client, spec, control);
}

export function buildRangePaginationBatch(query: RangePaginationQuery): ReadBatch {
  const checked = validateRangePaginationQuery(query);
  const predicates: Predicate[] = [];
  if (checked.gte !== undefined) {
    predicates.push(Predicate.gte(checked.property, checked.gte));
  }
  if (checked.gt !== undefined) {
    predicates.push(Predicate.gt(checked.property, checked.gt));
  }
  if (checked.lte !== undefined) {
    predicates.push(Predicate.lte(checked.property, checked.lte));
  }
  if (checked.lt !== undefined) {
    predicates.push(Predicate.lt(checked.property, checked.lt));
  }
  if (checked.after !== undefined) {
    const cursorId = parseEngineIdBigInt(checked.after.engineId, "after.engineId");
    const primaryStep =
      checked.order === "desc"
        ? Predicate.lt(checked.property, checked.after.value)
        : Predicate.gt(checked.property, checked.after.value);
    const tieBreak = Predicate.and([
      Predicate.eq(checked.property, checked.after.value),
      Predicate.gt("$id", cursorId)
    ]);
    predicates.push(Predicate.or([primaryStep, tieBreak]));
  }
  if (predicates.length === 0) {
    predicates.push(Predicate.isNotNull(checked.property));
  }

  const primaryOrder = checked.order === "desc" ? Order.Desc : Order.Asc;
  const orderings: [string, Order][] = [
    [checked.property, primaryOrder],
    ["$id", Order.Asc]
  ];

  if (checked.kind === "edge") {
    let traversal = g().eWithLabel(checked.label).has("_db", checked.databaseName);
    if (predicates.length === 1) {
      traversal = traversal.where(predicates[0]!);
    } else if (predicates.length > 1) {
      traversal = traversal.where(Predicate.and(predicates));
    }
    return readBatch()
      .varAs(checked.binding, traversal.orderByMultiple(orderings).limit(checked.limit).edgeProperties())
      .returning([checked.binding]);
  }

  let traversal = g().nWithLabel(checked.label).has("_db", checked.databaseName);
  if (predicates.length === 1) {
    traversal = traversal.where(predicates[0]!);
  } else if (predicates.length > 1) {
    traversal = traversal.where(Predicate.and(predicates));
  }
  const projected =
    checked.properties === undefined
      ? traversal.orderByMultiple(orderings).limit(checked.limit).valueMap()
      : traversal.orderByMultiple(orderings).limit(checked.limit).valueMap([...checked.properties]);
  return readBatch().varAs(checked.binding, projected).returning([checked.binding]);
}

export async function queryNodeRangePage(
  client: HelixReadClient,
  query: Omit<RangePaginationQuery, "kind">
): Promise<RangeNodePageResult> {
  const binding = query.binding ?? "rows";
  const batch = buildRangePaginationBatch({ ...query, kind: "node" });
  const result = await client.executeRead<Record<string, unknown>>(batch);
  const items = storedNodesFromReadRows(result[binding], query.databaseName, query.label);
  const nextCursor = computeNextCursor(items, query.property, query.limit);
  return Object.freeze({
    items,
    ...(nextCursor === undefined ? {} : { nextCursor })
  });
}

export async function queryEdgeRangePage(
  client: HelixReadClient,
  query: Omit<RangePaginationQuery, "kind">
): Promise<RangeEdgePageResult> {
  const binding = query.binding ?? "rows";
  const batch = buildRangePaginationBatch({ ...query, kind: "edge" });
  const result = await client.executeRead<Record<string, unknown>>(batch);
  const rawRows = result[binding];
  const items: StoredHelixEdge[] = Array.isArray(rawRows)
    ? rawRows.map((row) => decodeStoredEdge(row, query.databaseName, query.label))
    : [];
  const frozenItems = Object.freeze(items);
  const nextCursor = computeNextCursor(frozenItems, query.property, query.limit);
  return Object.freeze({
    items: frozenItems,
    ...(nextCursor === undefined ? {} : { nextCursor })
  });
}

function toIndexSpec(spec: RangeIndexSpec): IndexSpec {
  const checked = assertRangeIndexSpec(spec);
  const direction =
    checked.direction === "desc" ? RangeIndexDirection.Desc : RangeIndexDirection.Asc;
  return checked.kind === "node"
    ? IndexSpec.nodeRangeWithDirection(checked.label, checked.property, direction)
    : IndexSpec.edgeRangeWithDirection(checked.label, checked.property, direction);
}

function validateRangePaginationQuery(query: RangePaginationQuery) {
  const kind: RangeIndexKind = query.kind ?? "node";
  if (kind !== "node" && kind !== "edge") {
    throw new HelixRangeIndexError("invalid_range_input", "Range pagination kind must be node or edge.");
  }
  assertNonEmptyToken("label", query.label);
  assertNonEmptyToken("databaseName", query.databaseName);
  assertNonEmptyToken("property", query.property);
  const order: RangeIndexDirectionValue = query.order ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new HelixRangeIndexError("invalid_range_input", "Range pagination order must be asc or desc.");
  }
  if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
    throw new HelixRangeIndexError("invalid_range_input", "Range pagination limit must be a positive safe integer.");
  }
  if (query.gte !== undefined && query.gt !== undefined) {
    throw new HelixRangeIndexError("invalid_range_input", "Range pagination cannot specify both gte and gt.");
  }
  if (query.lte !== undefined && query.lt !== undefined) {
    throw new HelixRangeIndexError("invalid_range_input", "Range pagination cannot specify both lte and lt.");
  }
  const binding = query.binding ?? "rows";
  assertNonEmptyToken("binding", binding);
  let properties: readonly string[] | undefined;
  if (query.properties !== undefined) {
    const requested = ["$id", "$label", "_db", "stableKey", query.property];
    for (const property of query.properties) {
      assertNonEmptyToken("properties", property);
      requested.push(property);
    }
    properties = Object.freeze([...new Set(requested)]);
  }
  return Object.freeze({
    kind,
    label: query.label,
    databaseName: query.databaseName,
    property: query.property,
    order,
    ...(query.gte === undefined ? {} : { gte: query.gte }),
    ...(query.gt === undefined ? {} : { gt: query.gt }),
    ...(query.lte === undefined ? {} : { lte: query.lte }),
    ...(query.lt === undefined ? {} : { lt: query.lt }),
    ...(query.after === undefined ? {} : { after: query.after }),
    limit: query.limit,
    binding,
    ...(properties === undefined ? {} : { properties })
  });
}

function computeNextCursor(
  items: readonly { readonly engineId?: string; readonly properties: Readonly<Record<string, ScalarPropertyValue>> }[],
  property: string,
  limit: number
): RangePaginationCursor | undefined {
  if (items.length < limit) {
    return undefined;
  }
  const last = items[items.length - 1];
  if (last === undefined || last.engineId === undefined) {
    return undefined;
  }
  const value = last.properties[property];
  if (value === undefined) {
    return undefined;
  }
  return Object.freeze({ value, engineId: last.engineId });
}

function parseEngineIdBigInt(raw: string | bigint | number, field: string): bigint {
  if (typeof raw === "bigint") {
    if (raw < 0n) {
      throw new HelixRangeIndexError("invalid_range_input", `${field} must be a non-negative integer.`);
    }
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new HelixRangeIndexError("invalid_range_input", `${field} must be a non-negative safe integer.`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  throw new HelixRangeIndexError("invalid_range_input", `${field} must be a non-negative integer ID.`);
}

async function waitUntilIndexBuildSucceeded(
  client: HelixTextIndexReader,
  operationId: string,
  control: TextIndexActivationControl
): Promise<void> {
  const sleep = control.sleep ?? delay;
  const initialInterval = control.pollIntervalMs ?? DEFAULT_INDEX_POLL_INTERVAL_MS;
  if (typeof initialInterval !== "number" || !Number.isFinite(initialInterval) || initialInterval < 0) {
    throw new HelixRangeIndexError("invalid_range_input", "Range index readiness pollIntervalMs must be a non-negative finite number.");
  }
  const maxInterval =
    control.maxPollIntervalMs ??
    (control.pollIntervalMs !== undefined ? control.pollIntervalMs : DEFAULT_INDEX_MAX_POLL_INTERVAL_MS);
  if (typeof maxInterval !== "number" || !Number.isFinite(maxInterval) || maxInterval < initialInterval) {
    throw new HelixRangeIndexError("invalid_range_input", "Range index readiness maxPollIntervalMs must be a finite number >= pollIntervalMs.");
  }
  const maxPolls = control.maxPolls ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    throw new HelixRangeIndexError("invalid_range_input", "Range index readiness maxPolls must be a positive integer.");
  }
  const timeout = control.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw new HelixRangeIndexError("invalid_range_input", "Range index readiness timeout must be a positive integer.");
  }
  const deadline = performance.now() + timeout;
  for (let attempt = 0; attempt < maxPolls && performance.now() < deadline; attempt += 1) {
    const status = await readIndexOperation(client, operationId);
    control.onProgress?.(status);
    if (status.status === "succeeded") {
      return;
    }
    if (status.status === "blocked") {
      const detail = status.message ? ` ${status.message}` : "";
      throw new HelixRangeIndexError(
        "index_operation_blocked",
        `Helix range index build is blocked (${status.blocker_code}).${detail} The projection is not ready.`
      );
    }
    if (status.status === "aborted") {
      throw new HelixRangeIndexError("range_index_error", "Helix range index build was aborted. The projection is not ready.");
    }
    if (attempt + 1 < maxPolls) {
      const nextInterval = Math.min(maxInterval, Math.round(initialInterval * 2 ** Math.min(attempt, 30)));
      await sleep(Math.max(0, Math.min(nextInterval, deadline - performance.now())));
    }
  }
  throw new HelixRangeIndexError(
    "range_index_error",
    "Helix range index build did not succeed before the readiness wait ended. The projection is not ready."
  );
}

async function readIndexOperation(client: HelixTextIndexReader, operationId: string): Promise<IndexOperationStatus> {
  const result = await client.executeRead<Record<string, unknown>>(
    readBatch().varAs("operation", g().getIndexOperation(operationId)).returning(["operation"])
  );
  try {
    return parseIndexOperationStatus(firstBoundValue(result, "operation"));
  } catch (error) {
    throw new HelixRangeIndexError(
      "range_index_error",
      `Helix index operation status was not readable. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function readDdlReceipt(result: unknown, binding = "index"): IndexDdlReceipt {
  try {
    return parseIndexDdlReceipt(firstBoundValue(result, binding));
  } catch (error) {
    throw new HelixRangeIndexError(
      "range_index_error",
      `Helix range index DDL did not return a receipt. The projection is not ready. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function firstBoundValue(result: unknown, binding: string): unknown {
  const record = asRecord(result);
  const bound = record[binding] ?? result;
  return Array.isArray(bound) ? bound[0] : bound;
}

export function isUnsupportedRangeQueryError(error: unknown): boolean {
  const helixError = findHelixError(error);
  if (helixError !== undefined) {
    if (helixError.kind === "Network") {
      return false;
    }
    if (helixError.kind === "Remote") {
      if (
        helixError.statusCode === 400 ||
        helixError.statusCode === 404 ||
        helixError.statusCode === 422 ||
        helixError.statusCode === 501
      ) {
        return true;
      }
      if (helixError.statusCode !== undefined && helixError.statusCode >= 500) {
        return false;
      }
    }
  }
  const code = readHelixErrorCode(error);
  if (code === "index_not_found" || code === "unsupported") {
    return true;
  }
  if (
    code === "HELIX_WATERMARK_UNREADABLE" ||
    code === "HELIX_PROJECTION_LAG" ||
    code === "HELIX_TELEMETRY_NOT_DISABLED"
  ) {
    return false;
  }
  return errorMatchesPattern(
    error,
    /\b(?:index_not_found|unsupported|not supported|unknown step|unknown predicate|order_by_multiple|order_by|unexpected read|unexpected query|range query|range index)\b/i
  );
}

function findHelixError(error: unknown): HelixError | undefined {
  if (error instanceof HelixError) {
    return error;
  }
  if (error instanceof Error && "causeError" in error) {
    return findHelixError((error as { causeError?: unknown }).causeError);
  }
  if (error instanceof Error && "cause" in error) {
    return findHelixError((error as { cause?: unknown }).cause);
  }
  return undefined;
}

function errorMatchesPattern(error: unknown, pattern: RegExp): boolean {
  if (error instanceof Error && pattern.test(error.message)) {
    return true;
  }
  if (error instanceof Error && "causeError" in error) {
    if (errorMatchesPattern((error as { causeError?: unknown }).causeError, pattern)) {
      return true;
    }
  }
  if (error instanceof Error && "cause" in error) {
    if (errorMatchesPattern((error as { cause?: unknown }).cause, pattern)) {
      return true;
    }
  }
  return false;
}

function visibleRangeIndexFailure(error: unknown): unknown {
  if (error instanceof HelixRangeIndexError) {
    return error;
  }
  const code = readHelixErrorCode(error);
  if (code === "index_not_found" || errorMentions(error, "index_not_found")) {
    return new HelixRangeIndexError(
      "index_not_found",
      "Helix range index is not active (index_not_found).",
      error
    );
  }
  return error;
}

function readHelixErrorCode(error: unknown): string | undefined {
  if (error instanceof HelixError && typeof error.code === "string" && error.code.length > 0) {
    return error.code;
  }
  if (error instanceof Error && "causeError" in error) {
    return readHelixErrorCode((error as { causeError?: unknown }).causeError);
  }
  if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.length > 0) {
    return error.code;
  }
  return undefined;
}

function errorMentions(error: unknown, needle: string): boolean {
  if (error instanceof Error && error.message.includes(needle)) {
    return true;
  }
  if (error instanceof Error && "causeError" in error) {
    return errorMentions((error as { causeError?: unknown }).causeError, needle);
  }
  return false;
}

function assertNonEmptyToken(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HelixRangeIndexError("invalid_range_input", `Range index ${field} must be a non-empty string.`);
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
