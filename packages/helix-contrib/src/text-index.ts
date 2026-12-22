import {
  HelixError,
  IndexSpec,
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
import type { ScalarPropertyValue } from "./text-span.js";

/**
 * Whole-index BM25 cap documented for Helix server.
 * `createTextIndexNodes` encodes `CreateIndex` with `if_not_exists: true`.
 */
export const HELIX_TEXT_SEARCH_LIMIT = 800;

const TEXT_TOKEN = /[\p{L}\p{N}]+/gu;

export type HelixTextIndexErrorCode =
  | "index_not_found"
  | "index_definition_conflict"
  | "index_operation_blocked"
  | "invalid_search_input"
  | "text_index_error";

export class HelixTextIndexError extends Error {
  readonly code: HelixTextIndexErrorCode;

  constructor(
    code: HelixTextIndexErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixTextIndexError";
    this.code = code;
  }
}

export interface NodeTextIndexSpec {
  readonly label: string;
  readonly property: string;
  readonly tenantProperty: string;
}

export interface NodeTextSearchQuery {
  readonly label: string;
  readonly property: string;
  readonly tenantValue: string;
  readonly queryText: string;
  readonly k: number;
  readonly binding?: string;
  readonly properties?: readonly string[];
  readonly candidates?: { readonly property: string; readonly values: readonly string[] };
}

export interface HelixTextIndexReader {
  executeRead<R = Record<string, unknown>>(batch: ReadBatch): Promise<R>;
}

export interface HelixTextIndexWriter {
  executeWrite<R = Record<string, unknown>>(batch: WriteBatch): Promise<R>;
}

export interface TextIndexActivationControl {
  readonly pollIntervalMs?: number;
  readonly maxPollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly timeoutMs?: number;
  readonly onProgress?: (status: IndexOperationStatus) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_INDEX_POLL_INTERVAL_MS = 25;
const DEFAULT_INDEX_MAX_POLL_INTERVAL_MS = 100;
const DEFAULT_INDEX_TIMEOUT_MS = 15 * 60 * 1_000;

export interface RankedTextNode {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

export interface RankedTextHit {
  readonly node: RankedTextNode;
  readonly score: number;
}

export interface InMemoryTextIndex {
  readonly label: string;
  readonly property: string;
  readonly tenantProperty: string;
  active: boolean;
}

export function helixTextTokens(text: string): readonly string[] {
  return text.toLowerCase().match(TEXT_TOKEN) ?? [];
}

export function helixTextQueryTokens(text: string): readonly string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of helixTextTokens(text)) {
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

export function assertNodeTextIndexSpec(spec: NodeTextIndexSpec): NodeTextIndexSpec {
  assertToken("label", spec.label);
  assertToken("property", spec.property);
  assertToken("tenantProperty", spec.tenantProperty);
  return Object.freeze({
    label: spec.label,
    property: spec.property,
    tenantProperty: spec.tenantProperty
  });
}

export function normalizeNodeTextIndexSpecs(
  specs: readonly NodeTextIndexSpec[]
): readonly NodeTextIndexSpec[] {
  const seen = new Map<string, NodeTextIndexSpec>();
  const normalized: NodeTextIndexSpec[] = [];
  for (const spec of specs) {
    const checked = assertNodeTextIndexSpec(spec);
    const key = `${checked.label}\u0000${checked.property}`;
    const prior = seen.get(key);
    if (prior !== undefined && prior.tenantProperty !== checked.tenantProperty) {
      throw new HelixTextIndexError(
        "index_definition_conflict",
        `Text index ${checked.label}.${checked.property} is already defined with tenant property "${prior.tenantProperty}".`
      );
    }
    if (prior !== undefined) {
      continue;
    }
    seen.set(key, checked);
    normalized.push(checked);
  }
  return Object.freeze(normalized);
}

export class InMemoryTextIndexRegistry {
  private readonly indexes: InMemoryTextIndex[] = [];

  ensure(spec: NodeTextIndexSpec): void {
    const checked = assertNodeTextIndexSpec(spec);
    const existing = this.indexes.find(
      (index) => index.label === checked.label && index.property === checked.property
    );
    if (existing === undefined) {
      this.indexes.push({ ...checked, active: true });
      return;
    }
    if (existing.tenantProperty !== checked.tenantProperty) {
      throw new HelixTextIndexError(
        "index_definition_conflict",
        `Text index ${checked.label}.${checked.property} is already defined with tenant property "${existing.tenantProperty}".`
      );
    }
    existing.active = true;
  }

  drop(spec: NodeTextIndexSpec): void {
    const checked = assertNodeTextIndexSpec(spec);
    const existing = this.indexes.find(
      (index) => index.label === checked.label && index.property === checked.property
    );
    if (existing === undefined) {
      return;
    }
    if (existing.tenantProperty !== checked.tenantProperty) {
      throw new HelixTextIndexError(
        "index_definition_conflict",
        `Text index ${checked.label}.${checked.property} is already defined with tenant property "${existing.tenantProperty}".`
      );
    }
    existing.active = false;
  }

  isActive(label: string, property: string): boolean {
    return this.indexes.some((index) => index.label === label && index.property === property && index.active);
  }

  requireActive(label: string, property: string): InMemoryTextIndex {
    const existing = this.indexes.find((index) => index.label === label && index.property === property);
    if (existing === undefined || !existing.active) {
      throw new HelixTextIndexError(
        "index_not_found",
        `Helix text index ${label}.${property} is not active (index_not_found).`
      );
    }
    return existing;
  }
}

export function buildCreateNodeTextIndexBatch(spec: NodeTextIndexSpec): WriteBatch {
  const checked = assertNodeTextIndexSpec(spec);
  return writeBatch()
    .varAs("index", g().createTextIndexNodes(checked.label, checked.property, checked.tenantProperty))
    .returning(["index"]);
}

export function buildNodeTextSearchBatch(query: NodeTextSearchQuery): ReadBatch {
  return buildNodeTextSearchMultiBatch([query]);
}

export function buildNodeTextSearchMultiBatch(queries: readonly NodeTextSearchQuery[]): ReadBatch {
  if (queries.length === 0) {
    throw new HelixTextIndexError("invalid_search_input", "Text search batch must contain at least one query.");
  }
  const checkedQueries = checkSearchQueries(queries);
  let batch = readBatch();
  const bindings: string[] = [];
  for (const checked of checkedQueries) {
    const properties = searchProperties(checked);
    const ranked = g().textSearchNodes(
      checked.label,
      checked.property,
      checked.queryText,
      checked.k,
      checked.tenantValue
    );
    batch = batch.varAs(checked.binding, ranked.valueMap(properties));
    bindings.push(checked.binding);
  }
  return batch.returning(bindings);
}

export function buildDropNodeTextIndexBatch(spec: NodeTextIndexSpec): WriteBatch {
  const checked = assertNodeTextIndexSpec(spec);
  return writeBatch()
    .varAs(
      "dropped",
      g().dropIndex(IndexSpec.nodeText(checked.label, checked.property, checked.tenantProperty))
    )
    .returning(["dropped"]);
}

export function buildGetIndexOperationBatch(operationId: string): ReadBatch {
  return readBatch().varAs("operation", g().getIndexOperation(operationId)).returning(["operation"]);
}

export async function createNodeTextIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: NodeTextIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<IndexDdlReceipt> {
  const written = await client.executeWrite<Record<string, unknown>>(buildCreateNodeTextIndexBatch(spec));
  const receipt = readDdlReceipt(written);
  if (receipt.kind === "already_active") {
    return receipt;
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
  return receipt;
}

export async function dropNodeTextIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: NodeTextIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  let written: unknown;
  try {
    written = await client.executeWrite(buildDropNodeTextIndexBatch(spec));
  } catch (error) {
    const visible = visibleTextIndexFailure(error);
    if (visible instanceof HelixTextIndexError && visible.code === "index_not_found") {
      return;
    }
    throw visible;
  }
  const receipt = readDdlReceipt(written, "dropped");
  if (receipt.kind === "already_active") {
    throw new HelixTextIndexError(
      "text_index_error",
      `Helix text index ${spec.label}.${spec.property} drop reported the index still active.`
    );
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
}

export async function recreateNodeTextIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: NodeTextIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  await dropNodeTextIndex(client, spec, control);
  await createNodeTextIndex(client, spec, control);
}

export async function searchNodeTextIndexBatch(
  client: HelixTextIndexReader,
  queries: readonly NodeTextSearchQuery[]
): Promise<readonly (readonly RankedTextHit[])[]> {
  if (queries.length === 0) {
    return Object.freeze([]);
  }
  const checkedQueries = checkSearchQueries(queries);
  let result: Record<string, unknown>;
  try {
    result = await client.executeRead<Record<string, unknown>>(buildNodeTextSearchMultiBatch(checkedQueries));
  } catch (error) {
    throw visibleTextIndexFailure(error);
  }
  const batches: (readonly RankedTextHit[])[] = [];
  for (const checked of checkedQueries) {
    const rows = result[checked.binding];
    if (!Array.isArray(rows)) {
      throw new HelixTextIndexError(
        "text_index_error",
        "Helix text search did not return a hit list. Refusing to treat that as an empty result."
      );
    }
    const hits = rows.map((row) => rankedHitFromRow(row, checked.label, checked.tenantValue));
    if (checked.candidates === undefined) {
      batches.push(Object.freeze(hits));
      continue;
    }
    const allowed = new Set(checked.candidates.values);
    const property = checked.candidates.property;
    batches.push(Object.freeze(hits.filter((hit) => {
      if (hit.node.databaseName !== checked.tenantValue) return false;
      const value = hit.node.properties[property];
      return typeof value === "string" && allowed.has(value);
    })));
  }
  return Object.freeze(batches);
}

export async function searchNodeTextIndex(
  client: HelixTextIndexReader,
  query: NodeTextSearchQuery
): Promise<readonly RankedTextHit[]> {
  return (await searchNodeTextIndexBatch(client, [query]))[0]!;
}

async function waitUntilIndexBuildSucceeded(
  client: HelixTextIndexReader,
  operationId: string,
  control: TextIndexActivationControl
): Promise<void> {
  const sleep = control.sleep ?? delay;
  const initialInterval = control.pollIntervalMs ?? DEFAULT_INDEX_POLL_INTERVAL_MS;
  if (typeof initialInterval !== "number" || !Number.isFinite(initialInterval) || initialInterval < 0) {
    throw new HelixTextIndexError("invalid_search_input", "Text index readiness pollIntervalMs must be a non-negative finite number.");
  }
  const maxInterval =
    control.maxPollIntervalMs ??
    (control.pollIntervalMs !== undefined ? control.pollIntervalMs : DEFAULT_INDEX_MAX_POLL_INTERVAL_MS);
  if (typeof maxInterval !== "number" || !Number.isFinite(maxInterval) || maxInterval < initialInterval) {
    throw new HelixTextIndexError("invalid_search_input", "Text index readiness maxPollIntervalMs must be a finite number >= pollIntervalMs.");
  }
  const maxPolls = control.maxPolls ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    throw new HelixTextIndexError("invalid_search_input", "Text index readiness maxPolls must be a positive integer.");
  }
  const timeout = control.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw new HelixTextIndexError("invalid_search_input", "Text index readiness timeout must be a positive integer.");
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
      throw new HelixTextIndexError(
        "index_operation_blocked",
        `Helix text index build is blocked (${status.blocker_code}).${detail} The projection is not ready.`
      );
    }
    if (status.status === "aborted") {
      throw new HelixTextIndexError("text_index_error", "Helix text index build was aborted. The projection is not ready.");
    }
    if (attempt + 1 < maxPolls) {
      const nextInterval = Math.min(maxInterval, Math.round(initialInterval * 2 ** Math.min(attempt, 30)));
      await sleep(Math.max(0, Math.min(nextInterval, deadline - performance.now())));
    }
  }
  throw new HelixTextIndexError(
    "text_index_error",
    "Helix text index build did not succeed before the readiness wait ended. The projection is not ready."
  );
}

async function readIndexOperation(client: HelixTextIndexReader, operationId: string): Promise<IndexOperationStatus> {
  const result = await client.executeRead<Record<string, unknown>>(buildGetIndexOperationBatch(operationId));
  try {
    return parseIndexOperationStatus(firstBoundValue(result, "operation"));
  } catch (error) {
    throw new HelixTextIndexError(
      "text_index_error",
      `Helix index operation status was not readable. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function readDdlReceipt(result: unknown, binding = "index"): IndexDdlReceipt {
  try {
    return parseIndexDdlReceipt(firstBoundValue(result, binding));
  } catch (error) {
    throw new HelixTextIndexError(
      "text_index_error",
      `Helix text index create did not return a DDL receipt. The projection is not ready. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function firstBoundValue(result: unknown, binding: string): unknown {
  const record = asRecord(result);
  const bound = record[binding] ?? result;
  return Array.isArray(bound) ? bound[0] : bound;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function checkSearchQueries(
  queries: readonly NodeTextSearchQuery[]
): readonly (NodeTextSearchQuery & { readonly binding: string })[] {
  const seenBindings = new Set<string>();
  return queries.map((query, index) => {
    const defaultBinding = queries.length === 1 ? "hits" : `hits_${index}`;
    const checked = checkedSearchQuery(query, defaultBinding);
    if (seenBindings.has(checked.binding)) {
      throw new HelixTextIndexError(
        "invalid_search_input",
        `Duplicate text search binding "${checked.binding}" in batch.`
      );
    }
    seenBindings.add(checked.binding);
    return checked;
  });
}

function checkedSearchQuery(
  query: NodeTextSearchQuery,
  defaultBinding = "hits"
): NodeTextSearchQuery & { readonly binding: string } {
  assertToken("label", query.label);
  assertToken("property", query.property);
  assertToken("tenantValue", query.tenantValue);
  if (typeof query.queryText !== "string" || query.queryText.trim().length === 0) {
    throw new HelixTextIndexError("invalid_search_input", "Text search query must be a non-empty string.");
  }
  if (!Number.isSafeInteger(query.k) || query.k < 1 || query.k > HELIX_TEXT_SEARCH_LIMIT) {
    throw new HelixTextIndexError(
      "invalid_search_input",
      `Text search k must be an integer from 1 through ${HELIX_TEXT_SEARCH_LIMIT}.`
    );
  }
  const binding = query.binding ?? defaultBinding;
  assertToken("binding", binding);
  if (query.candidates !== undefined) assertToken("candidates.property", query.candidates.property);
  return Object.freeze({
    label: query.label,
    property: query.property,
    tenantValue: query.tenantValue,
    queryText: query.queryText,
    k: query.k,
    binding,
    ...(query.properties === undefined ? {} : { properties: query.properties }),
    ...(query.candidates === undefined ? {} : { candidates: query.candidates })
  });
}

function searchProperties(query: NodeTextSearchQuery & { readonly binding: string }): string[] {
  const properties = ["$id", "$label", "$score", query.property, "stableKey", "_db"];
  if (query.properties !== undefined) {
    for (const property of query.properties) {
      assertToken("properties", property);
      properties.push(property);
    }
  }
  if (query.candidates !== undefined) {
    properties.push(query.candidates.property);
  }
  return [...new Set(properties)];
}

function visibleTextIndexFailure(error: unknown): unknown {
  if (error instanceof HelixTextIndexError) {
    return error;
  }
  const code = readHelixErrorCode(error);
  if (code === "index_not_found" || errorMentions(error, "index_not_found")) {
    return new HelixTextIndexError(
      "index_not_found",
      "Helix text index is not active (index_not_found).",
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

function rankedHitFromRow(row: unknown, fallbackLabel: string, fallbackDatabase: string): RankedTextHit {
  const record = asRecord(row);
  const score = record.$score;
  if (typeof score !== "number" || !Number.isFinite(score)) {
    throw new HelixTextIndexError("text_index_error", "Helix text search hit is missing a numeric $score.");
  }
  const properties: Record<string, ScalarPropertyValue> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith("$")) {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      properties[key] = value;
    }
  }
  const engineId = stringifyEngineId(record.$id);
  const label = typeof record.$label === "string" && record.$label.length > 0 ? record.$label : fallbackLabel;
  const databaseName = typeof properties._db === "string" && properties._db.length > 0 ? properties._db : fallbackDatabase;
  const stableKey = typeof properties.stableKey === "string" ? properties.stableKey : "";
  return Object.freeze({
    score,
    node: Object.freeze({
      ...(engineId === undefined ? {} : { engineId }),
      label,
      databaseName,
      stableKey,
      properties: Object.freeze(properties)
    })
  });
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

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function assertToken(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HelixTextIndexError("invalid_search_input", `${field} must be a non-empty string.`);
  }
}
