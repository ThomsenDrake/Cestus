import {
  HelixError,
  IndexSpec,
  VectorDistanceMetric,
  g,
  parseIndexDdlReceipt,
  parseIndexOperationStatus,
  readBatch,
  writeBatch,
  type IndexDdlReceipt,
  type IndexOperationStatus,
  type WriteBatch
} from "@helix-db/helix-db";
import type {
  HelixTextIndexReader,
  HelixTextIndexWriter,
  TextIndexActivationControl
} from "./text-index.js";

export type VectorDistanceMetricName = "cosine" | "euclidean" | "manhattan";

export interface NodeVectorIndexSpec {
  readonly label: string;
  readonly property: string;
  readonly dimension: number;
  readonly metric: VectorDistanceMetricName;
  readonly tenantProperty: string;
}

export type HelixVectorIndexErrorCode =
  | "index_not_found"
  | "index_definition_conflict"
  | "index_operation_blocked"
  | "invalid_vector_index_input"
  | "vector_index_error";

export class HelixVectorIndexError extends Error {
  readonly code: HelixVectorIndexErrorCode;

  constructor(
    code: HelixVectorIndexErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixVectorIndexError";
    this.code = code;
  }
}

export interface InMemoryVectorIndex {
  readonly label: string;
  readonly property: string;
  readonly dimension: number;
  readonly metric: VectorDistanceMetricName;
  readonly tenantProperty: string;
  active: boolean;
}

const DEFAULT_INDEX_POLL_INTERVAL_MS = 25;
const DEFAULT_INDEX_MAX_POLL_INTERVAL_MS = 100;
const DEFAULT_INDEX_TIMEOUT_MS = 15 * 60 * 1_000;

const SUPPORTED_METRICS = new Set<VectorDistanceMetricName>(["cosine", "euclidean", "manhattan"]);

export function nodeVectorIndexKey(spec: NodeVectorIndexSpec): string {
  const checked = assertNodeVectorIndexSpec(spec);
  return `${checked.label}\u0000${checked.property}\u0000${checked.dimension}\u0000${checked.metric}\u0000${checked.tenantProperty}`;
}

export function assertNodeVectorIndexSpec(spec: NodeVectorIndexSpec): NodeVectorIndexSpec {
  assertToken("label", spec.label);
  assertToken("property", spec.property);
  assertToken("tenantProperty", spec.tenantProperty);
  if (!Number.isSafeInteger(spec.dimension) || spec.dimension < 1) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      "Vector index dimension must be a positive safe integer."
    );
  }
  if (!SUPPORTED_METRICS.has(spec.metric)) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      `Unsupported vector index metric "${String(spec.metric)}".`
    );
  }
  return Object.freeze({
    label: spec.label,
    property: spec.property,
    dimension: spec.dimension,
    metric: spec.metric,
    tenantProperty: spec.tenantProperty
  });
}

export function normalizeNodeVectorIndexSpecs(
  specs: readonly NodeVectorIndexSpec[]
): readonly NodeVectorIndexSpec[] {
  const seen = new Map<string, NodeVectorIndexSpec>();
  const normalized: NodeVectorIndexSpec[] = [];
  for (const spec of specs) {
    const checked = assertNodeVectorIndexSpec(spec);
    const key = `${checked.label}\u0000${checked.property}`;
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (
        prior.dimension !== checked.dimension ||
        prior.metric !== checked.metric ||
        prior.tenantProperty !== checked.tenantProperty
      ) {
        throw new HelixVectorIndexError(
          "index_definition_conflict",
          `Vector index ${checked.label}.${checked.property} is already defined with incompatible parameters.`
        );
      }
      continue;
    }
    seen.set(key, checked);
    normalized.push(checked);
  }
  return Object.freeze(normalized);
}

export function isFiniteF32Array(value: unknown): value is readonly number[] {
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry) || !Number.isFinite(Math.fround(entry))) {
      return false;
    }
  }
  return true;
}

export function f32ArraysEqual(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (Math.fround(left[index]!) !== Math.fround(right[index]!)) {
      return false;
    }
  }
  return true;
}

export class InMemoryVectorIndexRegistry {
  private readonly indexes: InMemoryVectorIndex[] = [];

  ensure(spec: NodeVectorIndexSpec): void {
    const checked = assertNodeVectorIndexSpec(spec);
    const existing = this.indexes.find(
      (index) => index.label === checked.label && index.property === checked.property
    );
    if (existing === undefined) {
      this.indexes.push({ ...checked, active: true });
      return;
    }
    if (
      existing.dimension !== checked.dimension ||
      existing.metric !== checked.metric ||
      existing.tenantProperty !== checked.tenantProperty
    ) {
      throw new HelixVectorIndexError(
        "index_definition_conflict",
        `Vector index ${checked.label}.${checked.property} is already defined with dimension=${existing.dimension}, metric=${existing.metric}, tenantProperty="${existing.tenantProperty}".`
      );
    }
    existing.active = true;
  }

  drop(spec: NodeVectorIndexSpec): void {
    const checked = assertNodeVectorIndexSpec(spec);
    const idx = this.indexes.findIndex(
      (index) => index.label === checked.label && index.property === checked.property
    );
    if (idx < 0) {
      return;
    }
    const existing = this.indexes[idx]!;
    if (
      existing.dimension !== checked.dimension ||
      existing.metric !== checked.metric ||
      existing.tenantProperty !== checked.tenantProperty
    ) {
      throw new HelixVectorIndexError(
        "index_definition_conflict",
        `Vector index ${checked.label}.${checked.property} is defined with different parameters.`
      );
    }
    this.indexes.splice(idx, 1);
  }

  isActive(label: string, property: string): boolean {
    return this.indexes.some(
      (index) => index.label === label && index.property === property && index.active
    );
  }

  getActive(label: string, property: string): InMemoryVectorIndex | undefined {
    return this.indexes.find(
      (index) => index.label === label && index.property === property && index.active
    );
  }

  requireActive(label: string, property: string): InMemoryVectorIndex {
    const existing = this.getActive(label, property);
    if (existing === undefined) {
      throw new HelixVectorIndexError(
        "index_not_found",
        `Helix vector index ${label}.${property} is not active (index_not_found).`
      );
    }
    return existing;
  }

  listActive(): readonly NodeVectorIndexSpec[] {
    return Object.freeze(
      this.indexes
        .filter((index) => index.active)
        .map((index) =>
          Object.freeze({
            label: index.label,
            property: index.property,
            dimension: index.dimension,
            metric: index.metric,
            tenantProperty: index.tenantProperty
          })
        )
    );
  }
}

export function buildCreateNodeVectorIndexBatch(spec: NodeVectorIndexSpec): WriteBatch {
  const checked = assertNodeVectorIndexSpec(spec);
  return writeBatch()
    .varAs(
      "index",
      g().createVectorIndexNodes(
        checked.label,
        checked.property,
        checked.dimension,
        toSdkMetric(checked.metric),
        checked.tenantProperty
      )
    )
    .returning(["index"]);
}

export function buildDropNodeVectorIndexBatch(spec: NodeVectorIndexSpec): WriteBatch {
  const checked = assertNodeVectorIndexSpec(spec);
  return writeBatch()
    .varAs(
      "dropped",
      g().dropIndex(
        IndexSpec.nodeVector(
          checked.label,
          checked.property,
          checked.dimension,
          toSdkMetric(checked.metric),
          checked.tenantProperty
        )
      )
    )
    .returning(["dropped"]);
}

export async function ensureNodeVectorIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: NodeVectorIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<IndexDdlReceipt> {
  const checked = assertNodeVectorIndexSpec(spec);
  let written: Record<string, unknown>;
  try {
    written = await client.executeWrite<Record<string, unknown>>(
      buildCreateNodeVectorIndexBatch(checked)
    );
  } catch (error) {
    throw visibleVectorIndexFailure(error, checked);
  }
  const receipt = readDdlReceipt(written);
  if (receipt.kind === "already_active") {
    return receipt;
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
  return receipt;
}

export const createNodeVectorIndex = ensureNodeVectorIndex;

export async function dropNodeVectorIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: NodeVectorIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  const checked = assertNodeVectorIndexSpec(spec);
  let written: unknown;
  try {
    written = await client.executeWrite(buildDropNodeVectorIndexBatch(checked));
  } catch (error) {
    const visible = visibleVectorIndexFailure(error, checked);
    if (visible instanceof HelixVectorIndexError && visible.code === "index_not_found") {
      return;
    }
    throw visible;
  }
  const receipt = readDdlReceipt(written, "dropped");
  if (receipt.kind === "already_active") {
    throw new HelixVectorIndexError(
      "vector_index_error",
      `Helix vector index ${checked.label}.${checked.property} drop reported the index still active.`
    );
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
}

export async function recreateNodeVectorIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: NodeVectorIndexSpec,
  control: TextIndexActivationControl = {},
  previousSpec?: NodeVectorIndexSpec
): Promise<void> {
  await dropNodeVectorIndex(client, previousSpec ?? spec, control);
  await ensureNodeVectorIndex(client, spec, control);
}

function toSdkMetric(metric: VectorDistanceMetricName): VectorDistanceMetric {
  switch (metric) {
    case "cosine":
      return VectorDistanceMetric.Cosine;
    case "euclidean":
      return VectorDistanceMetric.Euclidean;
    case "manhattan":
      return VectorDistanceMetric.Manhattan;
  }
}

async function waitUntilIndexBuildSucceeded(
  client: HelixTextIndexReader,
  operationId: string,
  control: TextIndexActivationControl
): Promise<void> {
  const sleep = control.sleep ?? delay;
  const initialInterval = control.pollIntervalMs ?? DEFAULT_INDEX_POLL_INTERVAL_MS;
  if (typeof initialInterval !== "number" || !Number.isFinite(initialInterval) || initialInterval < 0) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      "Vector index readiness pollIntervalMs must be a non-negative finite number."
    );
  }
  const maxInterval =
    control.maxPollIntervalMs ??
    (control.pollIntervalMs !== undefined ? control.pollIntervalMs : DEFAULT_INDEX_MAX_POLL_INTERVAL_MS);
  if (typeof maxInterval !== "number" || !Number.isFinite(maxInterval) || maxInterval < initialInterval) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      "Vector index readiness maxPollIntervalMs must be a finite number >= pollIntervalMs."
    );
  }
  const maxPolls = control.maxPolls ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      "Vector index readiness maxPolls must be a positive integer."
    );
  }
  const timeout = control.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      "Vector index readiness timeout must be a positive integer."
    );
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
      throw new HelixVectorIndexError(
        "index_operation_blocked",
        `Helix vector index build is blocked (${status.blocker_code}).${detail} The projection is not ready.`
      );
    }
    if (status.status === "aborted") {
      throw new HelixVectorIndexError(
        "vector_index_error",
        "Helix vector index build was aborted. The projection is not ready."
      );
    }
    if (attempt + 1 < maxPolls) {
      const nextInterval = Math.min(maxInterval, Math.round(initialInterval * 2 ** Math.min(attempt, 30)));
      await sleep(Math.max(0, Math.min(nextInterval, deadline - performance.now())));
    }
  }
  throw new HelixVectorIndexError(
    "vector_index_error",
    "Helix vector index build did not succeed before the readiness wait ended. The projection is not ready."
  );
}

async function readIndexOperation(
  client: HelixTextIndexReader,
  operationId: string
): Promise<IndexOperationStatus> {
  const result = await client.executeRead<Record<string, unknown>>(
    readBatch().varAs("operation", g().getIndexOperation(operationId)).returning(["operation"])
  );
  try {
    return parseIndexOperationStatus(firstBoundValue(result, "operation"));
  } catch (error) {
    throw new HelixVectorIndexError(
      "vector_index_error",
      `Helix index operation status was not readable. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function readDdlReceipt(result: unknown, binding = "index"): IndexDdlReceipt {
  try {
    return parseIndexDdlReceipt(firstBoundValue(result, binding));
  } catch (error) {
    throw new HelixVectorIndexError(
      "vector_index_error",
      `Helix vector index DDL did not return a valid receipt. The projection is not ready. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function visibleVectorIndexFailure(error: unknown, spec: NodeVectorIndexSpec): unknown {
  if (error instanceof HelixVectorIndexError) {
    return error;
  }
  const code = readHelixErrorCode(error);
  if (code === "index_not_found" || errorMentions(error, "index_not_found")) {
    return new HelixVectorIndexError(
      "index_not_found",
      `Helix vector index ${spec.label}.${spec.property} is not active (index_not_found).`,
      error
    );
  }
  if (code === "index_definition_conflict" || errorMentions(error, "index_definition_conflict")) {
    return new HelixVectorIndexError(
      "index_definition_conflict",
      `Helix vector index ${spec.label}.${spec.property} conflicts with an existing definition.`,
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

function firstBoundValue(result: unknown, binding: string): unknown {
  const record = asRecord(result);
  const bound = record[binding] ?? result;
  return Array.isArray(bound) ? bound[0] : bound;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function assertToken(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HelixVectorIndexError(
      "invalid_vector_index_input",
      `Vector index ${field} must be a non-empty string.`
    );
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
