import { HelixError } from "@helix-db/helix-db";
import type { HelixRawReadClient } from "./client.js";
import type { ScalarPropertyValue } from "./text-span.js";

export const HELIX_HYBRID_DEFAULT_RRF_K = 60;
export const HELIX_HYBRID_MAX_ARM_K = 800;
export const HELIX_HYBRID_MAX_RRF_K = 0xffff_ffff;

export type HybridSearchTarget = "nodes" | "edges";

export type HelixHybridSearchErrorCode =
  | "invalid_hybrid_search_input"
  | "index_not_found"
  | "index_backpressure"
  | "hybrid_search_error";

export class HelixHybridSearchError extends Error {
  readonly code: HelixHybridSearchErrorCode;

  constructor(
    code: HelixHybridSearchErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixHybridSearchError";
    this.code = code;
  }
}

export interface HybridVectorArmInput {
  readonly property: string;
  readonly queryVector: readonly number[];
  readonly k: number;
}

export interface HybridTextArmInput {
  readonly property: string;
  readonly queryText: string;
  readonly k: number;
}

export interface HybridSearchQuery {
  readonly target?: HybridSearchTarget;
  readonly label: string;
  readonly tenantValue?: string;
  readonly vector: HybridVectorArmInput;
  readonly text: HybridTextArmInput;
  readonly limit: number;
  readonly rrfK?: number;
  readonly binding?: string;
  readonly properties?: readonly string[];
}

export interface HybridVectorArmAst {
  readonly property: string;
  readonly query_vector: { readonly value: { readonly f32_array: readonly number[] } };
  readonly k: { readonly literal: number };
}

export interface HybridTextArmAst {
  readonly property: string;
  readonly query_text: { readonly value: { readonly string: string } };
  readonly k: { readonly literal: number };
}

export interface HybridSearchStepPayload {
  readonly label: string;
  readonly tenant_value?: { readonly value: { readonly string: string } };
  readonly vector: HybridVectorArmAst;
  readonly text: HybridTextArmAst;
  readonly rrf_k: number;
  readonly limit: { readonly literal: number };
}

export type HybridSearchSourceAst =
  | { readonly hybrid_search_nodes: HybridSearchStepPayload }
  | { readonly hybrid_search_edges: HybridSearchStepPayload };

export interface HybridSearchRootAst {
  readonly value_map: {
    readonly input: HybridSearchSourceAst;
    readonly properties: readonly string[];
  };
}

export interface HybridSearchBatchEntryAst {
  readonly query: {
    readonly name: string;
    readonly root: HybridSearchRootAst;
  };
}

export interface HybridSearchRawQueryRequest {
  readonly request_type: "read";
  readonly query_name: null;
  readonly query: {
    readonly read: {
      readonly entries: readonly [HybridSearchBatchEntryAst];
      readonly returns: readonly [string];
    };
  };
}

export interface HybridSearchBatchRawQueryRequest {
  readonly request_type: "read";
  readonly query_name: null;
  readonly query: {
    readonly read: {
      readonly entries: readonly HybridSearchBatchEntryAst[];
      readonly returns: readonly string[];
    };
  };
}

export interface HybridSearchHit {
  readonly target: HybridSearchTarget;
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly fromEngineId?: string;
  readonly toEngineId?: string;
  readonly rrfScore: number;
  readonly distance?: number;
  readonly score?: number;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

interface CheckedHybridSearchQuery {
  readonly target: HybridSearchTarget;
  readonly label: string;
  readonly tenantValue?: string;
  readonly vector: {
    readonly property: string;
    readonly queryVector: readonly number[];
    readonly k: number;
  };
  readonly text: {
    readonly property: string;
    readonly queryText: string;
    readonly k: number;
  };
  readonly limit: number;
  readonly rrfK: number;
  readonly binding: string;
  readonly properties: readonly string[];
}

function buildHybridSearchEntry(checked: CheckedHybridSearchQuery): HybridSearchBatchEntryAst {
  const payload: HybridSearchStepPayload = {
    label: checked.label,
    ...(checked.tenantValue === undefined
      ? {}
      : { tenant_value: { value: { string: checked.tenantValue } } }),
    vector: {
      property: checked.vector.property,
      query_vector: { value: { f32_array: checked.vector.queryVector } },
      k: { literal: checked.vector.k }
    },
    text: {
      property: checked.text.property,
      query_text: { value: { string: checked.text.queryText } },
      k: { literal: checked.text.k }
    },
    rrf_k: checked.rrfK,
    limit: { literal: checked.limit }
  };
  const source: HybridSearchSourceAst =
    checked.target === "edges"
      ? { hybrid_search_edges: payload }
      : { hybrid_search_nodes: payload };
  return {
    query: {
      name: checked.binding,
      root: {
        value_map: {
          input: source,
          properties: checked.properties
        }
      }
    }
  };
}

export function buildHybridSearchRequest(query: HybridSearchQuery): HybridSearchRawQueryRequest {
  const checked = validateHybridSearchQuery(query);
  return {
    request_type: "read",
    query_name: null,
    query: {
      read: {
        entries: [buildHybridSearchEntry(checked)],
        returns: [checked.binding]
      }
    }
  };
}

export function buildHybridSearchBatchRequest(
  queries: readonly HybridSearchQuery[]
): HybridSearchBatchRawQueryRequest {
  if (queries.length === 0) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      "Hybrid search batch must contain at least one query."
    );
  }
  const checkedQueries = checkHybridSearchBatch(queries);
  return {
    request_type: "read",
    query_name: null,
    query: {
      read: {
        entries: checkedQueries.map((checked) => buildHybridSearchEntry(checked)),
        returns: checkedQueries.map((checked) => checked.binding)
      }
    }
  };
}

export function parseHybridSearchRows(
  rows: unknown,
  options: {
    readonly label: string;
    readonly databaseName?: string;
    readonly target?: HybridSearchTarget;
  }
): readonly HybridSearchHit[] {
  if (!Array.isArray(rows)) {
    throw new HelixHybridSearchError(
      "hybrid_search_error",
      "Helix hybrid search did not return a hit list. Refusing to treat that as an empty result."
    );
  }
  const target: HybridSearchTarget = options.target ?? "nodes";
  const fallbackDb = options.databaseName ?? "";
  return Object.freeze(
    rows.map((row) => decodeHybridSearchHit(row, target, options.label, fallbackDb))
  );
}

export async function executeHybridSearchBatch(
  client: HelixRawReadClient,
  queries: readonly HybridSearchQuery[]
): Promise<readonly (readonly HybridSearchHit[])[]> {
  if (queries.length === 0) {
    return Object.freeze([]);
  }
  const checkedQueries = checkHybridSearchBatch(queries);
  const request: HybridSearchBatchRawQueryRequest = {
    request_type: "read",
    query_name: null,
    query: {
      read: {
        entries: checkedQueries.map((checked) => buildHybridSearchEntry(checked)),
        returns: checkedQueries.map((checked) => checked.binding)
      }
    }
  };
  let result: Record<string, unknown>;
  try {
    result = await client.executeRawRead<Record<string, unknown>>(
      request as unknown as Readonly<Record<string, unknown>>
    );
  } catch (error) {
    throw visibleHybridSearchFailure(error);
  }
  return Object.freeze(
    checkedQueries.map((checked) =>
      parseHybridSearchRows(result[checked.binding], {
        label: checked.label,
        ...(checked.tenantValue === undefined ? {} : { databaseName: checked.tenantValue }),
        target: checked.target
      })
    )
  );
}

export async function executeHybridSearch(
  client: HelixRawReadClient,
  query: HybridSearchQuery
): Promise<readonly HybridSearchHit[]> {
  return (await executeHybridSearchBatch(client, [query]))[0]!;
}

function checkHybridSearchBatch(
  queries: readonly HybridSearchQuery[]
): readonly CheckedHybridSearchQuery[] {
  const seenBindings = new Set<string>();
  return queries.map((query, index) => {
    const defaultBinding = queries.length === 1 ? "hits" : `hits_${index}`;
    const checked = validateHybridSearchQuery(
      query.binding === undefined ? { ...query, binding: defaultBinding } : query
    );
    if (seenBindings.has(checked.binding)) {
      throw new HelixHybridSearchError(
        "invalid_hybrid_search_input",
        `Duplicate hybrid search binding "${checked.binding}" in batch.`
      );
    }
    seenBindings.add(checked.binding);
    return checked;
  });
}

function validateHybridSearchQuery(query: HybridSearchQuery): CheckedHybridSearchQuery {
  const target = query.target ?? "nodes";
  if (target !== "nodes" && target !== "edges") {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      "Hybrid search target must be \"nodes\" or \"edges\"."
    );
  }
  assertNonEmptyToken("label", query.label);
  if (query.tenantValue !== undefined) {
    assertNonEmptyToken("tenantValue", query.tenantValue);
  }
  assertNonEmptyToken("vector.property", query.vector.property);
  if (!Array.isArray(query.vector.queryVector) || query.vector.queryVector.length === 0) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      "Hybrid search vector.queryVector must be a non-empty array of finite numbers."
    );
  }
  const queryVector: number[] = [];
  for (const component of query.vector.queryVector) {
    if (typeof component !== "number" || !Number.isFinite(component)) {
      throw new HelixHybridSearchError(
        "invalid_hybrid_search_input",
        "Hybrid search vector.queryVector entries must all be finite numbers."
      );
    }
    queryVector.push(component);
  }
  validateArmK("vector.k", query.vector.k);

  assertNonEmptyToken("text.property", query.text.property);
  if (typeof query.text.queryText !== "string" || query.text.queryText.trim().length === 0) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      "Hybrid search text.queryText must be a non-empty string."
    );
  }
  validateArmK("text.k", query.text.k);

  const maxLimit = query.vector.k + query.text.k;
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > maxLimit) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      `Hybrid search limit must be an integer from 1 through vector.k + text.k (${maxLimit}).`
    );
  }

  const rrfK = query.rrfK ?? HELIX_HYBRID_DEFAULT_RRF_K;
  if (!Number.isSafeInteger(rrfK) || rrfK < 1 || rrfK > HELIX_HYBRID_MAX_RRF_K) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      `Hybrid search rrfK must be an integer from 1 through ${HELIX_HYBRID_MAX_RRF_K}.`
    );
  }

  const binding = query.binding ?? "hits";
  assertNonEmptyToken("binding", binding);

  const baseProperties =
    target === "edges"
      ? ["$id", "$label", "$from", "$to", "$rrf_score", "$distance", "$score", query.text.property, "stableKey", "_db"]
      : ["$id", "$label", "$rrf_score", "$distance", "$score", query.text.property, "stableKey", "_db"];
  const requestedProperties = [...baseProperties];
  if (query.properties !== undefined) {
    for (const property of query.properties) {
      assertNonEmptyToken("properties", property);
      requestedProperties.push(property);
    }
  }

  return Object.freeze({
    target,
    label: query.label,
    ...(query.tenantValue === undefined ? {} : { tenantValue: query.tenantValue }),
    vector: Object.freeze({
      property: query.vector.property,
      queryVector: Object.freeze(queryVector),
      k: query.vector.k
    }),
    text: Object.freeze({
      property: query.text.property,
      queryText: query.text.queryText,
      k: query.text.k
    }),
    limit: query.limit,
    rrfK,
    binding,
    properties: Object.freeze([...new Set(requestedProperties)])
  });
}

function validateArmK(field: string, k: number): void {
  if (!Number.isSafeInteger(k) || k < 1 || k > HELIX_HYBRID_MAX_ARM_K) {
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      `Hybrid search ${field} must be an integer from 1 through ${HELIX_HYBRID_MAX_ARM_K}.`
    );
  }
}

function decodeHybridSearchHit(
  raw: unknown,
  target: HybridSearchTarget,
  fallbackLabel: string,
  fallbackDb: string
): HybridSearchHit {
  const record = asRecord(raw);
  const rrfScore = readOptionalFiniteNumber(record.$rrf_score);
  if (rrfScore === undefined) {
    throw new HelixHybridSearchError(
      "hybrid_search_error",
      "Helix hybrid search hit is missing a finite numeric $rrf_score."
    );
  }
  const distance = readOptionalFiniteNumber(record.$distance);
  const score = readOptionalFiniteNumber(record.$score);
  const engineId = stringifyEngineId(record.$id);
  const fromEngineId = target === "edges" ? stringifyEngineId(record.$from) : undefined;
  const toEngineId = target === "edges" ? stringifyEngineId(record.$to) : undefined;
  const label = typeof record.$label === "string" && record.$label.length > 0 ? record.$label : fallbackLabel;
  const properties = extractScalarProperties(record);
  const databaseName = typeof properties._db === "string" ? properties._db : fallbackDb;
  const stableKey = typeof properties.stableKey === "string" ? properties.stableKey : "";
  return Object.freeze({
    target,
    ...(engineId === undefined ? {} : { engineId }),
    label,
    databaseName,
    stableKey,
    ...(fromEngineId === undefined ? {} : { fromEngineId }),
    ...(toEngineId === undefined ? {} : { toEngineId }),
    rrfScore,
    ...(distance === undefined ? {} : { distance }),
    ...(score === undefined ? {} : { score }),
    properties
  });
}

function visibleHybridSearchFailure(error: unknown): unknown {
  if (error instanceof HelixHybridSearchError) {
    return error;
  }
  const code = readHelixErrorCode(error);
  if (code === "index_not_found" || errorMentions(error, "index_not_found")) {
    return new HelixHybridSearchError(
      "index_not_found",
      "Helix hybrid search index is not active (index_not_found).",
      error
    );
  }
  if (code === "index_backpressure" || errorMentions(error, "index_backpressure")) {
    return new HelixHybridSearchError(
      "index_backpressure",
      "Helix hybrid search rejected due to index backpressure.",
      error
    );
  }
  if (code === "invalid_search_result_count" || code === "invalid_search_tenant") {
    return new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      error instanceof Error ? error.message : String(error),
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
    throw new HelixHybridSearchError(
      "invalid_hybrid_search_input",
      `Hybrid search ${field} must be a non-empty string.`
    );
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function readOptionalFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return undefined;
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
