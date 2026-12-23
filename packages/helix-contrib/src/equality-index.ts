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
import type { HelixTextIndexReader, HelixTextIndexWriter, TextIndexActivationControl } from "./text-index.js";

/**
 * Non-unique equality index on `stableKey`.
 * `IndexSpec.nodeEquality` sends `unique: false`. `IndexSpec.edgeEquality`
 * is the non-unique edge spec. Unique edge indexes are a different storage
 * format and are not used here.
 */
export interface StableKeyEqualityIndexSpec {
  readonly kind: "node" | "edge";
  readonly label: string;
  readonly property?: string;
}

export type HelixEqualityIndexErrorCode =
  | "index_not_found"
  | "index_operation_blocked"
  | "invalid_search_input"
  | "equality_index_error";

export class HelixEqualityIndexError extends Error {
  readonly code: HelixEqualityIndexErrorCode;

  constructor(
    code: HelixEqualityIndexErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixEqualityIndexError";
    this.code = code;
  }
}

const DEFAULT_INDEX_POLL_INTERVAL_MS = 25;
const DEFAULT_INDEX_MAX_POLL_INTERVAL_MS = 100;
const DEFAULT_INDEX_TIMEOUT_MS = 15 * 60 * 1_000;
const STABLE_KEY_PROPERTY = "stableKey";

export function stableKeyEqualityIndexKey(spec: StableKeyEqualityIndexSpec): string {
  const property = spec.property ?? STABLE_KEY_PROPERTY;
  return property === STABLE_KEY_PROPERTY ? `${spec.kind}:${spec.label}` : `${spec.kind}:${spec.label}:${property}`;
}

export function assertStableKeyEqualityIndexSpec(spec: StableKeyEqualityIndexSpec): StableKeyEqualityIndexSpec {
  if (spec.kind !== "node" && spec.kind !== "edge") {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index kind must be node or edge.");
  }
  if (typeof spec.label !== "string" || spec.label.trim().length === 0) {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index label must be a non-empty string.");
  }
  if (spec.property !== undefined && (typeof spec.property !== "string" || spec.property.trim().length === 0)) {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index property must be a non-empty string.");
  }
  return spec.property === undefined || spec.property === STABLE_KEY_PROPERTY
    ? Object.freeze({ kind: spec.kind, label: spec.label })
    : Object.freeze({ kind: spec.kind, label: spec.label, property: spec.property });
}

export function normalizeStableKeyEqualityIndexSpecs(
  specs: readonly StableKeyEqualityIndexSpec[]
): readonly StableKeyEqualityIndexSpec[] {
  const seen = new Set<string>();
  const normalized: StableKeyEqualityIndexSpec[] = [];
  for (const spec of specs) {
    const checked = assertStableKeyEqualityIndexSpec(spec);
    const key = stableKeyEqualityIndexKey(checked);
    const property = checked.property ?? STABLE_KEY_PROPERTY;
    if (seen.has(key)) {
      throw new HelixEqualityIndexError(
        "invalid_search_input",
        `Equality index ${checked.kind} ${checked.label}.${property} is declared more than once.`
      );
    }
    seen.add(key);
    normalized.push(checked);
  }
  return Object.freeze(normalized);
}

export function buildCreateStableKeyEqualityIndexBatch(spec: StableKeyEqualityIndexSpec): WriteBatch {
  return writeBatch()
    .varAs("index", g().createIndexIfNotExists(equalityIndexSpec(spec)))
    .returning(["index"]);
}

export function buildDropStableKeyEqualityIndexBatch(spec: StableKeyEqualityIndexSpec): WriteBatch {
  return writeBatch()
    .varAs("dropped", g().dropIndex(equalityIndexSpec(spec)))
    .returning(["dropped"]);
}

export async function createStableKeyEqualityIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: StableKeyEqualityIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<IndexDdlReceipt> {
  const written = await client.executeWrite<Record<string, unknown>>(buildCreateStableKeyEqualityIndexBatch(spec));
  const receipt = readDdlReceipt(written);
  if (receipt.kind === "already_active") return receipt;
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
  return receipt;
}

export async function dropStableKeyEqualityIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: StableKeyEqualityIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  let written: unknown;
  try {
    written = await client.executeWrite(buildDropStableKeyEqualityIndexBatch(spec));
  } catch (error) {
    const visible = visibleEqualityIndexFailure(error);
    if (visible instanceof HelixEqualityIndexError && visible.code === "index_not_found") return;
    throw visible;
  }
  const receipt = readDdlReceipt(written, "dropped");
  if (receipt.kind === "already_active") {
    const property = spec.property ?? STABLE_KEY_PROPERTY;
    throw new HelixEqualityIndexError(
      "equality_index_error",
      `Helix equality index ${spec.kind} ${spec.label}.${property} drop reported the index still active.`
    );
  }
  await waitUntilIndexBuildSucceeded(client, receipt.operation_id, control);
}

export async function recreateStableKeyEqualityIndex(
  client: HelixTextIndexReader & HelixTextIndexWriter,
  spec: StableKeyEqualityIndexSpec,
  control: TextIndexActivationControl = {}
): Promise<void> {
  await dropStableKeyEqualityIndex(client, spec, control);
  await createStableKeyEqualityIndex(client, spec, control);
}

function equalityIndexSpec(spec: StableKeyEqualityIndexSpec): IndexSpec {
  const checked = assertStableKeyEqualityIndexSpec(spec);
  const property = checked.property ?? STABLE_KEY_PROPERTY;
  return checked.kind === "node"
    ? IndexSpec.nodeEquality(checked.label, property)
    : IndexSpec.edgeEquality(checked.label, property);
}

async function waitUntilIndexBuildSucceeded(
  client: HelixTextIndexReader,
  operationId: string,
  control: TextIndexActivationControl
): Promise<void> {
  const sleep = control.sleep ?? delay;
  const initialInterval = control.pollIntervalMs ?? DEFAULT_INDEX_POLL_INTERVAL_MS;
  if (typeof initialInterval !== "number" || !Number.isFinite(initialInterval) || initialInterval < 0) {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index readiness pollIntervalMs must be a non-negative finite number.");
  }
  const maxInterval =
    control.maxPollIntervalMs ??
    (control.pollIntervalMs !== undefined ? control.pollIntervalMs : DEFAULT_INDEX_MAX_POLL_INTERVAL_MS);
  if (typeof maxInterval !== "number" || !Number.isFinite(maxInterval) || maxInterval < initialInterval) {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index readiness maxPollIntervalMs must be a finite number >= pollIntervalMs.");
  }
  const maxPolls = control.maxPolls ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maxPolls) || maxPolls < 1) {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index readiness maxPolls must be a positive integer.");
  }
  const timeout = control.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw new HelixEqualityIndexError("invalid_search_input", "Equality index readiness timeout must be a positive integer.");
  }
  const deadline = performance.now() + timeout;
  for (let attempt = 0; attempt < maxPolls && performance.now() < deadline; attempt += 1) {
    const status = await readIndexOperation(client, operationId);
    control.onProgress?.(status);
    if (status.status === "succeeded") return;
    if (status.status === "blocked") {
      const detail = status.message ? ` ${status.message}` : "";
      throw new HelixEqualityIndexError(
        "index_operation_blocked",
        `Helix equality index build is blocked (${status.blocker_code}).${detail} The projection is not ready.`
      );
    }
    if (status.status === "aborted") {
      throw new HelixEqualityIndexError("equality_index_error", "Helix equality index build was aborted. The projection is not ready.");
    }
    if (attempt + 1 < maxPolls) {
      const nextInterval = Math.min(maxInterval, Math.round(initialInterval * 2 ** Math.min(attempt, 30)));
      await sleep(Math.max(0, Math.min(nextInterval, deadline - performance.now())));
    }
  }
  throw new HelixEqualityIndexError(
    "equality_index_error",
    "Helix equality index build did not succeed before the readiness wait ended. The projection is not ready."
  );
}

async function readIndexOperation(client: HelixTextIndexReader, operationId: string): Promise<IndexOperationStatus> {
  const result = await client.executeRead<Record<string, unknown>>(
    readBatch().varAs("operation", g().getIndexOperation(operationId)).returning(["operation"])
  );
  try {
    return parseIndexOperationStatus(firstBoundValue(result, "operation"));
  } catch (error) {
    throw new HelixEqualityIndexError(
      "equality_index_error",
      `Helix index operation status was not readable. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function readDdlReceipt(result: unknown, binding = "index"): IndexDdlReceipt {
  try {
    return parseIndexDdlReceipt(firstBoundValue(result, binding));
  } catch (error) {
    throw new HelixEqualityIndexError(
      "equality_index_error",
      `Helix equality index create did not return a DDL receipt. The projection is not ready. ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

function firstBoundValue(result: unknown, binding: string): unknown {
  const record = asRecord(result);
  const bound = record[binding] ?? result;
  return Array.isArray(bound) ? bound[0] : bound;
}

function visibleEqualityIndexFailure(error: unknown): unknown {
  if (error instanceof HelixEqualityIndexError) return error;
  const code = readHelixErrorCode(error);
  if (code === "index_not_found" || errorMentions(error, "index_not_found")) {
    return new HelixEqualityIndexError("index_not_found", "Helix equality index is not active (index_not_found).", error);
  }
  return error;
}

function readHelixErrorCode(error: unknown): string | undefined {
  if (error instanceof HelixError && typeof error.code === "string" && error.code.length > 0) return error.code;
  if (error instanceof Error && "causeError" in error) {
    return readHelixErrorCode((error as { causeError?: unknown }).causeError);
  }
  if (error instanceof Error && "code" in error && typeof error.code === "string" && error.code.length > 0) {
    return error.code;
  }
  return undefined;
}

function errorMentions(error: unknown, needle: string): boolean {
  if (error instanceof Error && error.message.includes(needle)) return true;
  if (error instanceof Error && "causeError" in error) {
    return errorMentions((error as { causeError?: unknown }).causeError, needle);
  }
  return false;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
