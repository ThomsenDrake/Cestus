import {
  BatchCondition,
  HelixError,
  NodeRef,
  Order,
  Predicate,
  PropertyValue,
  g,
  parseJson,
  readBatch,
  writeBatch,
  type PropertyValueInput,
  type ReadBatch,
  type Traversal,
  type WriteBatch
} from "@helix-db/helix-db";
import {
  executeInMemoryRawRead,
  executeInMemoryRead,
  executeInMemoryTextIndexWrite
} from "./in-memory-read.js";
import {
  assertStableKeyEqualityIndexSpec,
  createStableKeyEqualityIndex,
  dropStableKeyEqualityIndex as dropStableKeyEqualityIndexOnServer,
  stableKeyEqualityIndexKey,
  type StableKeyEqualityIndexSpec
} from "./equality-index.js";
import {
  assertRangeIndexSpec,
  buildRangePaginationBatch,
  createRangeIndex,
  dropRangeIndex as dropRangeIndexOnServer,
  queryNodeRangePage,
  rangeIndexKey,
  type NormalizedRangeIndexSpec,
  type RangeIndexSpec,
  type RangePaginationQuery
} from "./range-index.js";
import {
  InMemoryTextIndexRegistry,
  createNodeTextIndex,
  dropNodeTextIndex as dropNodeTextIndexOnServer,
  recreateNodeTextIndex as recreateNodeTextIndexOnServer,
  type NodeTextIndexSpec,
  type TextIndexActivationControl
} from "./text-index.js";
import type { ScalarPropertyValue, VectorPropertyValue } from "./text-span.js";
import {
  InMemoryVectorIndexRegistry,
  assertNodeVectorIndexSpec,
  dropNodeVectorIndex as dropNodeVectorIndexOnServer,
  ensureNodeVectorIndex as ensureNodeVectorIndexOnServer,
  isFiniteF32Array,
  nodeVectorIndexKey,
  type NodeVectorIndexSpec
} from "./vector-index.js";

export type HelixEnv = Readonly<Record<string, string | undefined>>;

export interface HelixHealthStatus {
  readonly ok: boolean;
  readonly ready: boolean;
  readonly mode?: string;
  readonly storage?: string;
  readonly indexRuntime?: string;
  readonly statusCode: number;
  readonly detail?: string;
}

export interface HelixDiagnosticCheck {
  readonly id: string;
  readonly category: string;
  readonly summary: string;
  readonly status: string;
  readonly detail?: string;
}

export interface HelixDiagnosticsReport {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly uptimeSecs?: number;
  readonly checks: readonly HelixDiagnosticCheck[];
  readonly storageDurableOnDisk: boolean;
}

export interface StoredHelixNode {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
  readonly vectors?: Readonly<Record<string, VectorPropertyValue>>;
}

export interface StoredHelixEdge {
  readonly engineId?: string;
  readonly label: string;
  readonly databaseName: string;
  readonly stableKey: string;
  readonly fromEngineId?: string;
  readonly toEngineId?: string;
  readonly fromStableKey?: string;
  readonly toStableKey?: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

export interface InsertHelixEdgeInput {
  readonly databaseName: string;
  readonly fromLabel: string;
  readonly fromStableKey: string;
  readonly edgeLabel: string;
  readonly stableKey: string;
  readonly toLabel: string;
  readonly toStableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
}

export interface FreshReplayNode {
  readonly label: string;
  readonly stableKey: string;
  readonly properties: Readonly<Record<string, ScalarPropertyValue>>;
  readonly vectors?: Readonly<Record<string, VectorPropertyValue>>;
}

export interface HelixNodeSelector {
  readonly label: string;
  readonly stableKey?: string;
}

export interface FreshReplayEdge extends InsertHelixEdgeInput {
  readonly fromEngineId: string;
  readonly toEngineId: string;
}

export interface BulkWriteOptions {
  readonly echoProperties?: boolean;
}

export interface InsertDeltaOptions extends BulkWriteOptions {
  readonly knownNodeEngineIds?: ReadonlyMap<string, string>;
}

export interface HelixPropertyFilter {
  readonly label: string;
  readonly property: string;
  readonly values: readonly string[];
}

export interface HelixEdgeKeySelector {
  readonly edgeLabel: string;
  readonly stableKey: string;
}

export interface FindNodesByPropertyOptions {
  readonly limitPerFilter?: number;
}

export function helixNodeLookupKey(label: string, stableKey: string): string {
  return JSON.stringify([label, stableKey]);
}

const BULK_NODE_CONFIRMATION_PROPERTIES = Object.freeze(["$id", "$label", "_db", "stableKey"] as const);
const MAX_FILTER_VALUES_PER_PREDICATE = 256;
const MAX_BATCH_ENTRIES_PER_FILTER_RPC = 64;
const DROP_DATABASE_SCAN_PAGE_SIZE = 1024;
const DROP_DATABASE_DROP_CHUNK_SIZE = 256;
const MAX_DROP_DATABASE_ANCHOR_RESETS = 8;

export interface HttpHelixGraphTransportOptions {
  readonly dropDatabasePageSize?: number;
}

export interface LabelPageOptions {
  readonly afterStableKey?: string | undefined;
  readonly limit: number;
}

export interface PropertyPageOptions {
  readonly property: string;
  readonly value: ScalarPropertyValue;
  readonly afterStableKey?: string | undefined;
  readonly limit: number;
}

export interface HelixGraphTransport {
  readonly endpoint: string;
  healthCheck(): Promise<HelixHealthStatus>;
  diagnostics(): Promise<HelixDiagnosticsReport>;
  assertWritePreconditions(): void;
  findNode(databaseName: string, label: string, stableKey: string): Promise<StoredHelixNode | undefined>;
  findNodesByLabel(databaseName: string, label: string): Promise<readonly StoredHelixNode[]>;
  findNodesByLabelPage?(
    databaseName: string,
    label: string,
    options: LabelPageOptions
  ): Promise<readonly StoredHelixNode[]>;
  findNodesByPropertyPage?(
    databaseName: string,
    label: string,
    options: PropertyPageOptions
  ): Promise<readonly StoredHelixNode[]>;
  findNodeGroups?(databaseName: string, selectors: readonly HelixNodeSelector[]): Promise<readonly (readonly StoredHelixNode[])[]>;
  findNodesByProperty?(
    databaseName: string,
    filters: readonly HelixPropertyFilter[],
    options?: FindNodesByPropertyOptions
  ): Promise<readonly StoredHelixNode[]>;
  findNodesByRange?(query: Omit<RangePaginationQuery, "kind">): Promise<readonly StoredHelixNode[]>;
  findWatermarksAtRevision?(databaseName: string, revision: number): Promise<readonly StoredHelixNode[]>;
  insertNodeIfAbsent?(databaseName: string, entry: FreshReplayNode): Promise<{ inserted: boolean; record: StoredHelixNode }>;
  insertNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, ScalarPropertyValue>>,
    vectors?: Readonly<Record<string, VectorPropertyValue>>
  ): Promise<StoredHelixNode>;
  supersedeNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, ScalarPropertyValue>>,
    removePropertyKeys?: readonly string[],
    vectors?: Readonly<Record<string, VectorPropertyValue>>
  ): Promise<StoredHelixNode>;
  findEdge(databaseName: string, edgeLabel: string, stableKey: string): Promise<StoredHelixEdge | undefined>;
  findEdgesByLabel(databaseName: string, edgeLabel: string): Promise<readonly StoredHelixEdge[]>;
  findEdgesByLabelPage?(
    databaseName: string,
    edgeLabel: string,
    options: LabelPageOptions
  ): Promise<readonly StoredHelixEdge[]>;
  insertEdge(input: InsertHelixEdgeInput): Promise<StoredHelixEdge>;
  insertFreshReplayNodes?(
    databaseName: string,
    entries: readonly FreshReplayNode[],
    options?: BulkWriteOptions
  ): Promise<readonly StoredHelixNode[]>;
  insertFreshReplayEdges?(entries: readonly FreshReplayEdge[]): Promise<readonly StoredHelixEdge[]>;
  insertNewDelta?(
    databaseName: string,
    nodes: readonly FreshReplayNode[],
    edges: readonly InsertHelixEdgeInput[],
    options?: InsertDeltaOptions
  ): Promise<{ nodes: readonly StoredHelixNode[]; edges: readonly StoredHelixEdge[] } | undefined>;
  dropDatabase(databaseName: string): Promise<void>;
  dropNodesByProperty?(databaseName: string, filters: readonly HelixPropertyFilter[]): Promise<void>;
  dropEdgesByStableKeys?(databaseName: string, selectors: readonly HelixEdgeKeySelector[]): Promise<void>;
  dropWatermarksBelowRevision?(databaseName: string, exclusiveUpperRevision: number): Promise<void>;
  dropSyntheticNode(databaseName: string, label: string, stableKey: string): Promise<void>;
  ensureNodeTextIndex(spec: NodeTextIndexSpec): Promise<void>;
  dropNodeTextIndex(spec: NodeTextIndexSpec): Promise<void>;
  recreateNodeTextIndex(spec: NodeTextIndexSpec): Promise<void>;
  ensureStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void>;
  dropStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void>;
  recreateStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void>;
  ensureRangeIndex?(spec: RangeIndexSpec): Promise<void>;
  dropRangeIndex?(spec: RangeIndexSpec): Promise<void>;
  recreateRangeIndex?(spec: RangeIndexSpec): Promise<void>;
  ensureNodeVectorIndex?(spec: NodeVectorIndexSpec): Promise<void>;
  dropNodeVectorIndex?(spec: NodeVectorIndexSpec): Promise<void>;
  recreateNodeVectorIndex?(spec: NodeVectorIndexSpec, previousSpec?: NodeVectorIndexSpec): Promise<void>;
  hasOtherTenantNodes?(databaseName: string, label: string, tenantProperty?: string): Promise<boolean>;
}

export class HelixTelemetryPreconditionError extends Error {
  readonly code = "HELIX_TELEMETRY_NOT_DISABLED";

  constructor(message: string) {
    super(message);
    this.name = "HelixTelemetryPreconditionError";
  }
}

export class HelixClientError extends Error {
  readonly code = "HELIX_CLIENT_ERROR";

  constructor(message: string, readonly causeError?: unknown) {
    super(message);
    this.name = "HelixClientError";
  }
}

const TRUTHY_DNT_VALUES = new Set(["1", "true", "yes", "on"]);

export function isTelemetryDisabledEnv(env: HelixEnv = process.env): boolean {
  const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
  const level = env.HELIX_TELEMETRY_LEVEL?.trim().toLowerCase();
  return dnt !== undefined && TRUTHY_DNT_VALUES.has(dnt) && level === "off";
}

export function assertTelemetryDisabled(env: HelixEnv = process.env): void {
  if (!isTelemetryDisabledEnv(env)) {
    throw new HelixTelemetryPreconditionError(
      "Refusing Helix write: set DO_NOT_TRACK=1 and HELIX_TELEMETRY_LEVEL=off in the process environment before sending writes."
    );
  }
}

export interface HelixRetryOptions {
  readonly maxRetries?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly backoffMultiplier?: number;
  readonly retryPreCommitWrites?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface HelixRawReadClient {
  executeRawRead<R = Record<string, unknown>>(
    payload: string | Readonly<Record<string, unknown>>
  ): Promise<R>;
}

export interface HelixClientOptions {
  readonly url: string;
  readonly env?: HelixEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly retry?: HelixRetryOptions;
  readonly textIndexActivation?: TextIndexActivationControl;
}

interface NormalizedRetryPolicy {
  readonly maxRetries: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffMultiplier: number;
  readonly retryPreCommitWrites: boolean;
  readonly sleep: (ms: number) => Promise<void>;
}

const DEFAULT_QUERY_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 100;
const DEFAULT_MAX_RETRY_DELAY_MS = 2_000;
const DEFAULT_BACKOFF_MULTIPLIER = 2;

export class HelixClient implements HelixRawReadClient {
  readonly endpoint: string;
  private readonly env: HelixEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retry: NormalizedRetryPolicy;
  readonly textIndexActivation: TextIndexActivationControl;
  private readonly readyEqualityIndexes = new Set<string>();
  private readonly readyRangeIndexes = new Set<string>();
  private readonly readyVectorIndexes = new Set<string>();

  constructor(options: HelixClientOptions) {
    const parsed = parseBaseUrl(options.url);
    this.endpoint = parsed.toString().replace(/\/+$/, "");
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new HelixClientError("Helix client timeoutMs must be a positive safe integer.");
    }
    this.timeoutMs = timeoutMs;
    this.retry = normalizeRetryPolicy(options.retry);
    const deadline = this.env.CESTUS_HELIX_INDEX_WAIT_MS;
    this.textIndexActivation = options.textIndexActivation ?? (deadline === undefined ? {} : { timeoutMs: Number(deadline) });
  }

  assertWritePreconditions(): void {
    assertTelemetryDisabled(this.env);
  }

  async healthCheck(): Promise<HelixHealthStatus> {
    try {
      const response = await this.fetchWithTimeout(`${this.endpoint}/readyz`);
      const text = await response.text();
      let payload: Record<string, unknown> | undefined;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        payload = undefined;
      }
      const ready = payload?.ready === true;
      const storage = typeof payload?.storage === "string" ? payload.storage : undefined;
      const mode = typeof payload?.mode === "string" ? payload.mode : undefined;
      const indexRuntime = typeof payload?.index_runtime === "string" ? payload.index_runtime : undefined;
      return Object.freeze({
        ok: response.ok && ready && (storage === undefined || storage === "open"),
        ready,
        statusCode: response.status,
        ...(mode === undefined ? {} : { mode }),
        ...(storage === undefined ? {} : { storage }),
        ...(indexRuntime === undefined ? {} : { indexRuntime }),
        ...(response.ok ? {} : { detail: `Helix /readyz returned HTTP ${response.status}.` })
      });
    } catch (error) {
      return Object.freeze({
        ok: false,
        ready: false,
        statusCode: 0,
        detail: error instanceof Error ? error.message : "Helix health check failed."
      });
    }
  }

  async diagnostics(): Promise<HelixDiagnosticsReport> {
    try {
      const response = await this.fetchWithTimeout(`${this.endpoint}/v2/diagnostics`);
      const raw = (await response.json()) as {
        uptime_secs?: unknown;
        checks?: Array<{
          id?: unknown;
          category?: unknown;
          summary?: unknown;
          status?: unknown;
          detail?: unknown;
        }>;
      };
      const checks: HelixDiagnosticCheck[] = Array.isArray(raw.checks)
        ? raw.checks
            .filter((item): item is NonNullable<typeof item> => item !== null && typeof item === "object")
            .map((item) => ({
              id: String(item.id ?? ""),
              category: String(item.category ?? ""),
              summary: String(item.summary ?? ""),
              status: String(item.status ?? ""),
              ...(typeof item.detail === "string" ? { detail: item.detail } : {})
            }))
        : [];
      const durability = checks.find((check) => check.id === "storage.durability");
      const storageDurableOnDisk =
        durability !== undefined &&
        durability.status === "pass" &&
        /local disk|s3|gcs|azure|HELIX_DATA_DIR/i.test(`${durability.summary} ${durability.detail ?? ""}`);
      return Object.freeze({
        ok: response.ok,
        statusCode: response.status,
        ...(typeof raw.uptime_secs === "number" ? { uptimeSecs: raw.uptime_secs } : {}),
        checks: Object.freeze(checks),
        storageDurableOnDisk
      });
    } catch {
      return Object.freeze({
        ok: false,
        statusCode: 0,
        checks: Object.freeze([]),
        storageDurableOnDisk: false
      });
    }
  }

  async executeRead<R = Record<string, unknown>>(batch: ReadBatch): Promise<R> {
    return this.postQuery<R>(batch.toQueryRequest().toJsonString(), { kind: "read" });
  }

  async executeRawRead<R = Record<string, unknown>>(
    payload: string | Readonly<Record<string, unknown>>
  ): Promise<R> {
    const serialized = serializeReadOnlyRawQuery(payload);
    return this.postQuery<R>(serialized, { kind: "read" });
  }

  async executeWrite<R = Record<string, unknown>>(batch: WriteBatch): Promise<R> {
    this.assertWritePreconditions();
    return this.postQuery<R>(batch.toQueryRequest().toJsonString(), {
      kind: "write",
      awaitDurable: true
    });
  }

  hasReadyEqualityIndex(spec: StableKeyEqualityIndexSpec): boolean {
    return this.readyEqualityIndexes.has(stableKeyEqualityIndexKey(spec));
  }

  rememberEqualityIndex(spec: StableKeyEqualityIndexSpec): void {
    this.readyEqualityIndexes.add(stableKeyEqualityIndexKey(spec));
  }

  forgetEqualityIndex(spec: StableKeyEqualityIndexSpec): void {
    this.readyEqualityIndexes.delete(stableKeyEqualityIndexKey(spec));
  }

  hasReadyRangeIndex(spec: RangeIndexSpec): boolean {
    return this.readyRangeIndexes.has(rangeIndexKey(spec));
  }

  rememberRangeIndex(spec: RangeIndexSpec): void {
    this.readyRangeIndexes.add(rangeIndexKey(spec));
  }

  forgetRangeIndex(spec: RangeIndexSpec): void {
    this.readyRangeIndexes.delete(rangeIndexKey(spec));
  }

  hasReadyVectorIndex(spec: NodeVectorIndexSpec): boolean {
    return this.readyVectorIndexes.has(nodeVectorIndexKey(spec));
  }

  rememberVectorIndex(spec: NodeVectorIndexSpec): void {
    this.readyVectorIndexes.add(nodeVectorIndexKey(spec));
  }

  forgetVectorIndex(spec: NodeVectorIndexSpec): void {
    this.readyVectorIndexes.delete(nodeVectorIndexKey(spec));
  }

  async close(): Promise<void> {}

  private async postQuery<R>(
    body: string,
    options: { readonly kind: "read" | "write"; readonly awaitDurable?: boolean }
  ): Promise<R> {
    const url = new URL("/v2/query", this.endpoint).toString();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      accept: "application/json",
      ...(options.awaitDurable ? { "x-helix-await-durable": "true" } : {})
    };
    const errorPrefix = options.kind === "read" ? "Helix read query failed" : "Helix write query failed";
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.executeSingleQueryAttempt<R>(url, headers, body, options.kind);
      } catch (error) {
        const shouldRetry =
          attempt < this.retry.maxRetries &&
          error instanceof HelixError &&
          (options.kind === "read"
            ? isRetryableReadHelixError(error)
            : this.retry.retryPreCommitWrites && isRetryablePreCommitWriteHelixError(error));
        if (!shouldRetry) {
          throw wrapSdkError(errorPrefix, error);
        }
        const backoffMs = computeRetryDelayMs(this.retry, attempt);
        await this.retry.sleep(backoffMs);
      }
    }
  }

  private async executeSingleQueryAttempt<R>(
    url: string,
    headers: Record<string, string>,
    body: string,
    kind: "read" | "write"
  ): Promise<R> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`request timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
    });
    const runAttempt = async (): Promise<R> => {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal
      });
      if (response.status === 204) {
        return undefined as R;
      }
      if (response.status === 200) {
        const text = await response.text();
        try {
          return parseJson(text) as R;
        } catch (error) {
          throw HelixError.serialization(error instanceof Error ? error.message : String(error));
        }
      }
      let errorBody = "";
      try {
        errorBody = await response.text();
      } catch {
        errorBody = "";
      }
      throw HelixError.remote(
        response.status,
        errorBody,
        response.statusText || `unknown error with code: ${response.status}`
      );
    };
    const attemptPromise = runAttempt();
    attemptPromise.catch(() => {});
    try {
      return await Promise.race([attemptPromise, timeoutPromise]);
    } catch (error) {
      if (error instanceof HelixError) {
        throw error;
      }
      if (timedOut) {
        const message = `request timed out after ${this.timeoutMs}ms`;
        throw new HelixClientError(
          `Helix ${kind} query timed out after ${this.timeoutMs}ms.`,
          HelixError.network(message, url)
        );
      }
      throw HelixError.network(error instanceof Error ? error.message : String(error), url);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async fetchWithTimeout(url: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export class HttpHelixGraphTransport implements HelixGraphTransport {
  readonly endpoint: string;
  private readonly client: HelixClient;
  private readonly dropDatabasePageSize: number;

  constructor(
    options: HelixClientOptions | HelixClient,
    transportOptions?: HttpHelixGraphTransportOptions
  ) {
    this.client = options instanceof HelixClient ? options : new HelixClient(options);
    this.endpoint = this.client.endpoint;
    const pageSize = transportOptions?.dropDatabasePageSize ?? DROP_DATABASE_SCAN_PAGE_SIZE;
    if (!Number.isSafeInteger(pageSize) || pageSize < 2) {
      throw new HelixClientError("HttpHelixGraphTransport dropDatabasePageSize must be an integer >= 2.");
    }
    this.dropDatabasePageSize = pageSize;
  }

  assertWritePreconditions(): void {
    this.client.assertWritePreconditions();
  }

  healthCheck(): Promise<HelixHealthStatus> {
    return this.client.healthCheck();
  }

  diagnostics(): Promise<HelixDiagnosticsReport> {
    return this.client.diagnostics();
  }

  async findNode(databaseName: string, label: string, stableKey: string): Promise<StoredHelixNode | undefined> {
    const batch = readBatch()
      .varAs(
        "nodes",
        g().nWithLabel(label).has("_db", databaseName).has("stableKey", stableKey).valueMap()
      )
      .returning(["nodes"]);
    const result = await this.client.executeRead<{ nodes?: unknown[] }>(batch);
    const first = Array.isArray(result.nodes) ? result.nodes[0] : undefined;
    return first === undefined ? undefined : decodeStoredNode(first, databaseName, label);
  }

  async findNodesByLabel(databaseName: string, label: string): Promise<readonly StoredHelixNode[]> {
    const batch = readBatch()
      .varAs("nodes", g().nWithLabel(label).has("_db", databaseName).valueMap())
      .returning(["nodes"]);
    const result = await this.client.executeRead<{ nodes?: unknown[] }>(batch);
    if (!Array.isArray(result.nodes)) {
      return [];
    }
    return result.nodes.map((row) => decodeStoredNode(row, databaseName, label));
  }

  async findNodesByLabelPage(
    databaseName: string,
    label: string,
    options: LabelPageOptions
  ): Promise<readonly StoredHelixNode[]> {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new HelixClientError("findNodesByLabelPage limit must be a positive safe integer.");
    }
    let query = g().nWithLabel(label).has("_db", databaseName);
    if (options.afterStableKey !== undefined) {
      query = query.where(Predicate.gt("stableKey", options.afterStableKey));
    }
    const batch = readBatch()
      .varAs("nodes", query.orderBy("stableKey", Order.Asc).limit(options.limit).valueMap())
      .returning(["nodes"]);
    const result = await this.client.executeRead<{ nodes?: unknown[] }>(batch);
    if (!Array.isArray(result.nodes)) {
      return [];
    }
    return result.nodes.map((row) => decodeStoredNode(row, databaseName, label));
  }

  async findNodesByPropertyPage(
    databaseName: string,
    label: string,
    options: PropertyPageOptions
  ): Promise<readonly StoredHelixNode[]> {
    if (options.property.trim().length === 0) {
      throw new HelixClientError("findNodesByPropertyPage property must be a non-empty string.");
    }
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new HelixClientError("findNodesByPropertyPage limit must be a positive safe integer.");
    }
    let query = g().nWithLabel(label).has(options.property, options.value).has("_db", databaseName);
    if (options.afterStableKey !== undefined) {
      query = query.where(Predicate.gt("stableKey", options.afterStableKey));
    }
    const batch = readBatch()
      .varAs("nodes", query.orderBy("stableKey", Order.Asc).limit(options.limit).valueMap())
      .returning(["nodes"]);
    const result = await this.client.executeRead<{ nodes?: unknown[] }>(batch);
    if (!Array.isArray(result.nodes)) {
      return [];
    }
    return result.nodes.map((row) => decodeStoredNode(row, databaseName, label));
  }

  async findNodeGroups(databaseName: string, selectors: readonly HelixNodeSelector[]) {
    let batch = readBatch();
    const bindings = selectors.map(({ label, stableKey }, index) => {
      const binding = `nodes${index}`;
      const nodes = g().nWithLabel(label).has("_db", databaseName);
      batch = batch.varAs(binding, (stableKey === undefined ? nodes : nodes.has("stableKey", stableKey)).valueMap());
      return binding;
    });
    const result = await this.client.executeRead(batch.returning(bindings));
    return selectors.map(({ label, stableKey }, index) => {
      const rows = result[bindings[index]!];
      if (!Array.isArray(rows)) throw new HelixClientError("Helix did not return the requested node group.");
      return rows.map(row => {
        const decoded = decodeStoredNode(row, databaseName, label);
        if (stableKey !== undefined && decoded.stableKey !== stableKey) {
          throw new HelixClientError("Helix returned a mismatched node key.");
        }
        return decoded;
      });
    });
  }

  async insertNodeIfAbsent(databaseName: string, { label, stableKey, properties, vectors }: FreshReplayNode) {
    const result = await this.client.executeWrite(writeBatch()
      .varAs("existing", g().nWithLabel(label).has("_db", databaseName).has("stableKey", stableKey).valueMap())
      .varAsIf("created", BatchCondition.varEmpty("existing"), g().addN(label, encodeNodePayload(properties, databaseName, stableKey, vectors)).valueMap())
      .returning(["existing", "created"]));
    const inserted = Array.isArray(result.existing) && result.existing.length === 0;
    if (!Array.isArray(result.existing) || !Array.isArray(result.created) || (!inserted && result.created.length !== 0)) {
      throw new HelixClientError("Helix did not return the guarded node write.");
    }
    return { inserted, record: decodeReplayRow(inserted ? result.created : result.existing, databaseName, label, stableKey, decodeStoredNode) };
  }

  async insertNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, ScalarPropertyValue>>,
    vectors?: Readonly<Record<string, VectorPropertyValue>>
  ): Promise<StoredHelixNode> {
    const payload = encodeNodePayload(properties, databaseName, stableKey, vectors);
    const batch = writeBatch()
      .varAs("created", g().addN(label, payload))
      .returning(["created"]);
    await this.client.executeWrite(batch);
    const stored = await this.findNode(databaseName, label, stableKey);
    if (stored === undefined) {
      throw new HelixClientError(`Inserted node (${label}:${stableKey}) could not be read back from Helix.`);
    }
    return stored;
  }

  async insertFreshReplayNodes(
    databaseName: string,
    entries: readonly FreshReplayNode[],
    options?: BulkWriteOptions
  ): Promise<readonly StoredHelixNode[]> {
    if (entries.length === 0) return [];
    const echoProperties = options?.echoProperties === true;
    let batch = writeBatch();
    const names = entries.map(({ label, stableKey, properties, vectors }, index) => {
      const name = `n${index}`;
      const add = g().addN(label, encodeNodePayload(properties, databaseName, stableKey, vectors));
      batch = batch.varAs(
        name,
        echoProperties ? add.valueMap() : add.valueMap([...BULK_NODE_CONFIRMATION_PROPERTIES])
      );
      return name;
    });
    const result = await this.client.executeWrite(batch.returning(names));
    return entries.map(({ label, stableKey, properties, vectors }, index) => {
      const stored = decodeReplayRow(result[names[index]!], databaseName, label, stableKey, decodeStoredNode);
      return echoProperties ? stored : hydrateConfirmedNode(stored, databaseName, stableKey, properties, vectors);
    });
  }

  async supersedeNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, ScalarPropertyValue>>,
    removePropertyKeys: readonly string[] = [],
    vectors?: Readonly<Record<string, VectorPropertyValue>>
  ): Promise<StoredHelixNode> {
    const payload = encodeNodePayload(properties, databaseName, stableKey, vectors);
    const entries = Object.entries(payload);
    const [firstKey, firstValue] = entries[0]!;
    let traversal: Traversal<"nodes", "write"> = g()
      .nWithLabel(label)
      .has("_db", databaseName)
      .has("stableKey", stableKey)
      .setProperty(firstKey, firstValue);
    for (const [key, value] of entries.slice(1)) {
      traversal = traversal.setProperty(key, value);
    }
    for (const key of removePropertyKeys) {
      if (key === "_db" || key === "stableKey" || Object.hasOwn(payload, key)) {
        continue;
      }
      traversal = traversal.removeProperty(key);
    }
    const batch = writeBatch()
      .varAs("updated", traversal)
      .returning(["updated"]);
    const writeResult = await this.client.executeWrite<{ updated?: unknown[] }>(batch);
    if (!Array.isArray(writeResult.updated) || writeResult.updated.length === 0) {
      throw new HelixClientError(`Node (${label}:${stableKey}) not found when superseding properties.`);
    }
    const stored = await this.findNode(databaseName, label, stableKey);
    if (stored === undefined) {
      throw new HelixClientError(`Superseded node (${label}:${stableKey}) could not be read back from Helix.`);
    }
    return stored;
  }

  async findEdge(databaseName: string, edgeLabel: string, stableKey: string): Promise<StoredHelixEdge | undefined> {
    const batch = readBatch()
      .varAs(
        "edges",
        g().eWithLabel(edgeLabel).has("_db", databaseName).has("stableKey", stableKey).edgeProperties()
      )
      .returning(["edges"]);
    const result = await this.client.executeRead<{ edges?: unknown[] }>(batch);
    const first = Array.isArray(result.edges) ? result.edges[0] : undefined;
    return first === undefined ? undefined : decodeStoredEdge(first, databaseName, edgeLabel);
  }

  async findEdgesByLabel(databaseName: string, edgeLabel: string): Promise<readonly StoredHelixEdge[]> {
    const batch = readBatch()
      .varAs("edges", g().eWithLabel(edgeLabel).has("_db", databaseName).edgeProperties())
      .returning(["edges"]);
    const result = await this.client.executeRead<{ edges?: unknown[] }>(batch);
    if (!Array.isArray(result.edges)) {
      return [];
    }
    return result.edges.map((row) => decodeStoredEdge(row, databaseName, edgeLabel));
  }

  async findEdgesByLabelPage(
    databaseName: string,
    edgeLabel: string,
    options: LabelPageOptions
  ): Promise<readonly StoredHelixEdge[]> {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new HelixClientError("findEdgesByLabelPage limit must be a positive safe integer.");
    }
    let query = g().eWithLabel(edgeLabel).has("_db", databaseName);
    if (options.afterStableKey !== undefined) {
      query = query.where(Predicate.gt("stableKey", options.afterStableKey));
    }
    const batch = readBatch()
      .varAs("edges", query.orderBy("stableKey", Order.Asc).limit(options.limit).edgeProperties())
      .returning(["edges"]);
    const result = await this.client.executeRead<{ edges?: unknown[] }>(batch);
    if (!Array.isArray(result.edges)) {
      return [];
    }
    return result.edges.map((row) => decodeStoredEdge(row, databaseName, edgeLabel));
  }

  async insertEdge(input: InsertHelixEdgeInput): Promise<StoredHelixEdge> {
    const payload: Record<string, ScalarPropertyValue> = {
      ...input.properties,
      _db: input.databaseName,
      stableKey: input.stableKey,
      _fromStableKey: input.fromStableKey,
      _toStableKey: input.toStableKey
    };
    const batch = writeBatch()
      .varAs(
        "fromNode",
        g().nWithLabel(input.fromLabel).has("_db", input.databaseName).has("stableKey", input.fromStableKey)
      )
      .varAs(
        "toNode",
        g().nWithLabel(input.toLabel).has("_db", input.databaseName).has("stableKey", input.toStableKey)
      )
      .varAs("edgeWrite", g().n(NodeRef.var("fromNode")).addE(input.edgeLabel, NodeRef.var("toNode"), payload))
      .returning(["fromNode", "toNode"]);
    const writeResult = await this.client.executeWrite<{ fromNode?: unknown[]; toNode?: unknown[] }>(batch);
    if (!Array.isArray(writeResult.fromNode) || writeResult.fromNode.length === 0) {
      throw new HelixClientError(
        `Source node (${input.fromLabel}:${input.fromStableKey}) not found when inserting edge ${input.edgeLabel}.`
      );
    }
    if (!Array.isArray(writeResult.toNode) || writeResult.toNode.length === 0) {
      throw new HelixClientError(
        `Target node (${input.toLabel}:${input.toStableKey}) not found when inserting edge ${input.edgeLabel}.`
      );
    }
    const stored = await this.findEdge(input.databaseName, input.edgeLabel, input.stableKey);
    if (stored === undefined) {
      throw new HelixClientError(
        `Inserted edge (${input.edgeLabel}:${input.stableKey}) could not be read back from Helix.`
      );
    }
    return stored;
  }

  async insertFreshReplayEdges(entries: readonly FreshReplayEdge[]): Promise<readonly StoredHelixEdge[]> {
    let batch = writeBatch();
    const names = entries.map((entry, index) => {
      const name = `r${index}`;
      const from = NodeRef.id(BigInt(entry.fromEngineId));
      const to = NodeRef.id(BigInt(entry.toEngineId));
      batch = batch.varAs(name, g().n(from).addE(entry.edgeLabel, to, {
        ...entry.properties, _db: entry.databaseName, stableKey: entry.stableKey,
        _fromStableKey: entry.fromStableKey, _toStableKey: entry.toStableKey
      }).edgeProperties());
      return name;
    });
    const result = await this.client.executeWrite(batch.returning(names));
    return entries.map((entry, index) => {
      const stored = decodeReplayRow(result[names[index]!], entry.databaseName, entry.edgeLabel, entry.stableKey, decodeStoredEdge);
      if (stored.fromEngineId !== entry.fromEngineId || stored.toEngineId !== entry.toEngineId ||
          stored.fromStableKey !== entry.fromStableKey || stored.toStableKey !== entry.toStableKey) {
        throw new HelixClientError("Fresh replay edge endpoints do not match.");
      }
      return stored;
    });
  }

  async insertNewDelta(
    databaseName: string,
    nodes: readonly FreshReplayNode[],
    edges: readonly InsertHelixEdgeInput[],
    options?: InsertDeltaOptions
  ) {
    if (nodes.length === 0 && edges.length === 0) return { nodes: [], edges: [] };
    const echoProperties = options?.echoProperties === true;
    const nodeVars = new Map(nodes.map((node, i) => [helixNodeLookupKey(node.label, node.stableKey), `node${i}`]));
    const engineIds = new Map<string, string>();
    if (options?.knownNodeEngineIds !== undefined) {
      for (const [lookupKey, id] of options.knownNodeEngineIds.entries()) {
        if (!nodeVars.has(lookupKey) && /^\d+$/.test(id)) {
          engineIds.set(lookupKey, id);
        }
      }
    }
    const externalKeysByLabel = new Map<string, string[]>();
    const externalSeen = new Set<string>();
    const rememberExternal = (label: string, stableKey: string) => {
      const id = helixNodeLookupKey(label, stableKey);
      if (nodeVars.has(id) || engineIds.has(id) || externalSeen.has(id)) return;
      externalSeen.add(id);
      const keys = externalKeysByLabel.get(label);
      if (keys) keys.push(stableKey);
      else externalKeysByLabel.set(label, [stableKey]);
    };
    for (const edge of edges) {
      rememberExternal(edge.fromLabel, edge.fromStableKey);
      rememberExternal(edge.toLabel, edge.toStableKey);
    }
    const nodeKeysByLabel = new Map<string, string[]>();
    for (const { label, stableKey } of nodes) {
      const keys = nodeKeysByLabel.get(label);
      if (keys) keys.push(stableKey);
      else nodeKeysByLabel.set(label, [stableKey]);
    }
    const edgeKeysByLabel = new Map<string, string[]>();
    for (const { edgeLabel, stableKey } of edges) {
      const keys = edgeKeysByLabel.get(edgeLabel);
      if (keys) keys.push(stableKey);
      else edgeKeysByLabel.set(edgeLabel, [stableKey]);
    }
    let read = readBatch();
    const absence: string[] = [];
    for (const [label, keys] of nodeKeysByLabel.entries()) {
      for (const slice of chunkStrings(keys, MAX_FILTER_VALUES_PER_PREDICATE)) {
        const binding = `absent${absence.length}`;
        const matches = g().nWithLabel(label).has("_db", databaseName);
        const filtered = slice.length === 1
          ? matches.has("stableKey", slice[0]!)
          : matches.where(Predicate.isIn("stableKey", [...slice]));
        read = read.varAs(binding, filtered.limit(1).valueMap(["stableKey"]));
        absence.push(binding);
      }
    }
    for (const [label, keys] of edgeKeysByLabel.entries()) {
      for (const slice of chunkStrings(keys, MAX_FILTER_VALUES_PER_PREDICATE)) {
        const binding = `absent${absence.length}`;
        const matches = g().eWithLabel(label).has("_db", databaseName);
        const filtered = slice.length === 1
          ? matches.has("stableKey", slice[0]!)
          : matches.where(Predicate.isIn("stableKey", [...slice]));
        read = read.varAs(binding, filtered.limit(1).edgeProperties());
        absence.push(binding);
      }
    }
    const externalLookups: { label: string; keys: readonly string[]; binding: string }[] = [];
    for (const [label, keys] of externalKeysByLabel.entries()) {
      for (const slice of chunkStrings(keys, MAX_FILTER_VALUES_PER_PREDICATE)) {
        const binding = `endpoint${externalLookups.length}`;
        const matches = g().nWithLabel(label).has("_db", databaseName);
        const filtered = slice.length === 1
          ? matches.has("stableKey", slice[0]!)
          : matches.where(Predicate.isIn("stableKey", [...slice]));
        read = read.varAs(binding, filtered.valueMap([...BULK_NODE_CONFIRMATION_PROPERTIES]));
        externalLookups.push({ label, keys: slice, binding });
      }
    }
    const found = await this.client.executeRead(read.returning([
      ...absence,
      ...externalLookups.map((lookup) => lookup.binding)
    ]));
    if (absence.some((binding) => !Array.isArray(found[binding]) || found[binding].length !== 0)) return undefined;
    for (const { label, keys, binding } of externalLookups) {
      const rows = found[binding];
      if (!Array.isArray(rows)) {
        throw new HelixClientError("Fresh replay element could not be verified in the write result.");
      }
      const matched = new Map<string, string>();
      for (const rawRow of rows) {
        const raw = asRecord(rawRow);
        const record = decodeStoredNode(raw, "", "");
        if (
          record.databaseName !== databaseName ||
          record.label !== label ||
          record.stableKey.length === 0 ||
          record.engineId === undefined ||
          !/^\d+$/.test(record.engineId) ||
          (typeof raw.$id === "number" && !Number.isSafeInteger(raw.$id)) ||
          matched.has(record.stableKey)
        ) {
          throw new HelixClientError("Fresh replay element could not be verified in the write result.");
        }
        matched.set(record.stableKey, record.engineId);
      }
      for (const stableKey of keys) {
        const engineId = matched.get(stableKey);
        if (engineId === undefined) {
          throw new HelixClientError("Fresh replay element could not be verified in the write result.");
        }
        engineIds.set(helixNodeLookupKey(label, stableKey), engineId);
      }
    }
    const nodeRef = (label: string, stableKey: string) => {
      const id = helixNodeLookupKey(label, stableKey);
      const binding = nodeVars.get(id);
      return binding === undefined ? NodeRef.id(BigInt(engineIds.get(id)!)) : NodeRef.var(binding);
    };
    let write = writeBatch();
    const nodeResults = nodes.map(({ label, stableKey, properties, vectors }, i) => {
      const binding = `nr${i}`;
      const add = g().addN(label, encodeNodePayload(properties, databaseName, stableKey, vectors));
      if (edges.length === 0) {
        write = write.varAs(
          binding,
          echoProperties ? add.valueMap() : add.valueMap([...BULK_NODE_CONFIRMATION_PROPERTIES])
        );
      } else {
        const created = `node${i}`;
        const confirm = g().n(NodeRef.var(created));
        write = write
          .varAs(created, add)
          .varAs(
            binding,
            echoProperties ? confirm.valueMap() : confirm.valueMap([...BULK_NODE_CONFIRMATION_PROPERTIES])
          );
      }
      return binding;
    });
    const edgeResults = edges.map((edge, i) => {
      const binding = `er${i}`;
      write = write.varAs(
        binding,
        g().n(nodeRef(edge.fromLabel, edge.fromStableKey))
          .addE(edge.edgeLabel, nodeRef(edge.toLabel, edge.toStableKey), {
            ...edge.properties,
            _db: databaseName,
            stableKey: edge.stableKey,
            _fromStableKey: edge.fromStableKey,
            _toStableKey: edge.toStableKey
          })
          .edgeProperties()
      );
      return binding;
    });
    const result = await this.client.executeWrite(write.returning([...nodeResults, ...edgeResults]));
    const writtenNodes = nodes.map(({ label, stableKey, properties, vectors }, i) => {
      const stored = decodeReplayRow(result[nodeResults[i]!], databaseName, label, stableKey, decodeStoredNode);
      engineIds.set(helixNodeLookupKey(label, stableKey), stored.engineId!);
      return echoProperties ? stored : hydrateConfirmedNode(stored, databaseName, stableKey, properties, vectors);
    });
    const writtenEdges = edges.map((edge, i) => {
      const stored = decodeReplayRow(result[edgeResults[i]!], databaseName, edge.edgeLabel, edge.stableKey, decodeStoredEdge);
      if (
        stored.fromEngineId !== engineIds.get(helixNodeLookupKey(edge.fromLabel, edge.fromStableKey)) ||
        stored.toEngineId !== engineIds.get(helixNodeLookupKey(edge.toLabel, edge.toStableKey)) ||
        stored.fromStableKey !== edge.fromStableKey ||
        stored.toStableKey !== edge.toStableKey
      ) {
        throw new HelixClientError("Delta edge endpoints do not match.");
      }
      return stored;
    });
    return { nodes: writtenNodes, edges: writtenEdges };
  }

  async dropDatabase(databaseName: string): Promise<void> {
    this.assertWritePreconditions();
    if (databaseName.trim().length === 0) {
      throw new HelixClientError("databaseName must be a non-empty string.");
    }
    await this.client.executeWrite(
      writeBatch()
        .varAs(
          "droppedWatermarks",
          g().nWithLabel("_AppendOnlyWatermark").has("_db", databaseName).drop()
        )
        .returning(["droppedWatermarks"])
    );
    const pageSize = this.dropDatabasePageSize;
    let skippedForeignNodes = 0;
    let lastForeignId: bigint | undefined;
    let anchorResets = 0;
    let lastDroppedIds = new Set<bigint>();

    for (;;) {
      const hasAnchor = skippedForeignNodes > 0;
      const scanStart = hasAnchor ? skippedForeignNodes - 1 : 0;
      const scanEnd = scanStart + pageSize;
      const scanTraversal =
        scanStart === 0
          ? g().n(NodeRef.all()).limit(pageSize).valueMap(["$id", "_db"])
          : g().n(NodeRef.all()).range(scanStart, scanEnd).valueMap(["$id", "_db"]);
      const readResult = await this.client.executeRead<{ nodes?: unknown }>(
        readBatch().varAs("nodes", scanTraversal).returning(["nodes"])
      );
      if (!Array.isArray(readResult.nodes)) {
        throw new HelixClientError("Helix did not return node rows during dropDatabase.");
      }
      const rows = readResult.nodes;

      if (hasAnchor) {
        const firstRow = rows[0];
        const firstRecord = firstRow === undefined ? undefined : asRecord(firstRow);
        const firstId = firstRecord === undefined ? undefined : parseDropNodeId(firstRecord.$id);
        if (firstRecord !== undefined && firstId === undefined) {
          throw new HelixClientError("Helix returned a node without a valid integer $id during dropDatabase.");
        }
        if (firstId !== lastForeignId || firstRecord?._db === databaseName) {
          anchorResets += 1;
          if (anchorResets > MAX_DROP_DATABASE_ANCHOR_RESETS) {
            throw new HelixClientError(
              `Helix dropDatabase("${databaseName}") could not stabilize pagination across concurrent foreign mutations.`
            );
          }
          skippedForeignNodes = 0;
          lastForeignId = undefined;
          continue;
        }
      }

      const startIndex = hasAnchor ? 1 : 0;
      const matchingIds: bigint[] = [];
      let foreignCountInPage = 0;
      let nextForeignId = lastForeignId;

      for (let index = startIndex; index < rows.length; index += 1) {
        const record = asRecord(rows[index]);
        const nodeId = parseDropNodeId(record.$id);
        if (nodeId === undefined) {
          throw new HelixClientError("Helix returned a node without a valid integer $id during dropDatabase.");
        }
        if (record._db === databaseName) {
          if (lastDroppedIds.has(nodeId)) {
            throw new HelixClientError(
              `Helix dropDatabase("${databaseName}") observed previously dropped node ID ${nodeId.toString()} again.`
            );
          }
          matchingIds.push(nodeId);
        } else {
          foreignCountInPage += 1;
          nextForeignId = nodeId;
        }
      }

      if (matchingIds.length > 0) {
        await this.dropNodeIdsForDatabase(databaseName, matchingIds);
        lastDroppedIds = new Set(matchingIds);
      }

      if (rows.length < pageSize) {
        return;
      }

      skippedForeignNodes += foreignCountInPage;
      lastForeignId = nextForeignId;
    }
  }

  private async dropNodeIdsForDatabase(databaseName: string, nodeIds: readonly bigint[]): Promise<void> {
    const idsPerRpc = DROP_DATABASE_DROP_CHUNK_SIZE * MAX_BATCH_ENTRIES_PER_FILTER_RPC;
    for (let start = 0; start < nodeIds.length; start += idsPerRpc) {
      const rpcIds = nodeIds.slice(start, start + idsPerRpc);
      let batch = writeBatch();
      const bindings: string[] = [];
      for (let chunkStart = 0; chunkStart < rpcIds.length; chunkStart += DROP_DATABASE_DROP_CHUNK_SIZE) {
        const chunk = rpcIds.slice(chunkStart, chunkStart + DROP_DATABASE_DROP_CHUNK_SIZE);
        const binding = `drop${bindings.length}`;
        batch = batch.varAs(binding, g().n(NodeRef.ids(chunk)).has("_db", databaseName).drop());
        bindings.push(binding);
      }
      await this.client.executeWrite(batch.returning(bindings));
    }
  }

  async dropNodesByProperty(databaseName: string, filters: readonly HelixPropertyFilter[]): Promise<void> {
    const slices = expandPropertyFilterSlices(filters);
    if (slices.length === 0) return;
    for (let start = 0; start < slices.length; start += MAX_BATCH_ENTRIES_PER_FILTER_RPC) {
      const group = slices.slice(start, start + MAX_BATCH_ENTRIES_PER_FILTER_RPC);
      let batch = writeBatch();
      const bindings: string[] = [];
      for (const [index, slice] of group.entries()) {
        const binding = `drop${index}`;
        const matches = g().nWithLabel(slice.label).has("_db", databaseName);
        const filtered = slice.values.length === 1
          ? matches.has(slice.property, slice.values[0]!)
          : matches.where(Predicate.isIn(slice.property, [...slice.values]));
        batch = batch.varAs(binding, filtered.drop());
        bindings.push(binding);
      }
      await this.client.executeWrite(batch.returning(bindings));
    }
  }

  async dropEdgesByStableKeys(databaseName: string, selectors: readonly HelixEdgeKeySelector[]): Promise<void> {
    const byLabel = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const selector of selectors) {
      if (selector.edgeLabel.trim().length === 0 || selector.stableKey.trim().length === 0) {
        throw new HelixClientError("Edge drop selector requires non-empty edgeLabel and stableKey.");
      }
      const dedupeKey = JSON.stringify([selector.edgeLabel, selector.stableKey]);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const list = byLabel.get(selector.edgeLabel);
      if (list) list.push(selector.stableKey);
      else byLabel.set(selector.edgeLabel, [selector.stableKey]);
    }
    const slices: { edgeLabel: string; values: readonly string[] }[] = [];
    for (const [edgeLabel, keys] of byLabel.entries()) {
      for (const values of chunkStrings(keys, MAX_FILTER_VALUES_PER_PREDICATE)) {
        slices.push({ edgeLabel, values });
      }
    }
    if (slices.length === 0) return;
    for (let start = 0; start < slices.length; start += MAX_BATCH_ENTRIES_PER_FILTER_RPC) {
      const group = slices.slice(start, start + MAX_BATCH_ENTRIES_PER_FILTER_RPC);
      let batch = writeBatch();
      const bindings: string[] = [];
      for (const [index, slice] of group.entries()) {
        const binding = `dropEdge${index}`;
        const matches = g().eWithLabel(slice.edgeLabel).has("_db", databaseName);
        const filtered = slice.values.length === 1
          ? matches.has("stableKey", slice.values[0]!)
          : matches.where(Predicate.isIn("stableKey", [...slice.values]));
        batch = batch.varAs(binding, filtered.drop());
        bindings.push(binding);
      }
      await this.client.executeWrite(batch.returning(bindings));
    }
  }

  async findNodesByProperty(
    databaseName: string,
    filters: readonly HelixPropertyFilter[],
    options?: FindNodesByPropertyOptions
  ): Promise<readonly StoredHelixNode[]> {
    const limitPerFilter = options?.limitPerFilter;
    if (limitPerFilter !== undefined && (!Number.isSafeInteger(limitPerFilter) || limitPerFilter < 1)) {
      throw new HelixClientError("findNodesByProperty limitPerFilter must be a positive safe integer.");
    }
    const slices = expandPropertyFilterSlices(filters);
    if (slices.length === 0) return [];
    const found: StoredHelixNode[] = [];
    for (let start = 0; start < slices.length; start += MAX_BATCH_ENTRIES_PER_FILTER_RPC) {
      const group = slices.slice(start, start + MAX_BATCH_ENTRIES_PER_FILTER_RPC);
      let batch = readBatch();
      const bindings: string[] = [];
      for (const [index, slice] of group.entries()) {
        const binding = `match${index}`;
        const matches = g().nWithLabel(slice.label).has("_db", databaseName);
        const filtered = slice.values.length === 1
          ? matches.has(slice.property, slice.values[0]!)
          : matches.where(Predicate.isIn(slice.property, [...slice.values]));
        const bounded = limitPerFilter === undefined ? filtered : filtered.limit(limitPerFilter);
        batch = batch.varAs(binding, bounded.valueMap([...BULK_NODE_CONFIRMATION_PROPERTIES]));
        bindings.push(binding);
      }
      const result = await this.client.executeRead(batch.returning(bindings));
      for (const [index, slice] of group.entries()) {
        const rows = result[bindings[index]!];
        if (!Array.isArray(rows)) {
          throw new HelixClientError("Helix did not return the requested node property lookup.");
        }
        for (const row of rows) {
          const decoded = decodeStoredNode(row, databaseName, slice.label);
          if (decoded.databaseName !== databaseName || decoded.label !== slice.label) {
            throw new HelixClientError("Helix returned a node outside the requested tenant or label.");
          }
          found.push(decoded);
        }
      }
    }
    return found;
  }

  async dropSyntheticNode(databaseName: string, label: string, stableKey: string): Promise<void> {
    if (!label.startsWith("Synthetic")) {
      throw new HelixClientError(
        `dropSyntheticNode only permits Synthetic* labels, received "${label}".`
      );
    }
    const batch = writeBatch()
      .varAs(
        "dropped",
        g().nWithLabel(label).has("_db", databaseName).has("stableKey", stableKey).drop()
      )
      .returning(["dropped"]);
    await this.client.executeWrite(batch);
  }

  async ensureNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    await createNodeTextIndex(this.client, spec, this.client.textIndexActivation);
  }

  dropNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    return dropNodeTextIndexOnServer(this.client, spec, this.client.textIndexActivation);
  }

  recreateNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    return recreateNodeTextIndexOnServer(this.client, spec, this.client.textIndexActivation);
  }

  async ensureStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    const checked = assertStableKeyEqualityIndexSpec(spec);
    if (this.client.hasReadyEqualityIndex(checked)) return;
    await createStableKeyEqualityIndex(this.client, checked, this.client.textIndexActivation);
    this.client.rememberEqualityIndex(checked);
  }

  async dropStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    const checked = assertStableKeyEqualityIndexSpec(spec);
    this.client.forgetEqualityIndex(checked);
    await dropStableKeyEqualityIndexOnServer(this.client, checked, this.client.textIndexActivation);
  }

  async recreateStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    await this.dropStableKeyEqualityIndex(spec);
    await this.ensureStableKeyEqualityIndex(spec);
  }

  async ensureRangeIndex(spec: RangeIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    const checked = assertRangeIndexSpec(spec);
    if (this.client.hasReadyRangeIndex(checked)) return;
    await createRangeIndex(this.client, checked, this.client.textIndexActivation);
    this.client.rememberRangeIndex(checked);
  }

  async dropRangeIndex(spec: RangeIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    const checked = assertRangeIndexSpec(spec);
    this.client.forgetRangeIndex(checked);
    await dropRangeIndexOnServer(this.client, checked, this.client.textIndexActivation);
  }

  async recreateRangeIndex(spec: RangeIndexSpec): Promise<void> {
    await this.dropRangeIndex(spec);
    await this.ensureRangeIndex(spec);
  }

  async ensureNodeVectorIndex(spec: NodeVectorIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    const checked = assertNodeVectorIndexSpec(spec);
    if (this.client.hasReadyVectorIndex(checked)) return;
    await ensureNodeVectorIndexOnServer(this.client, checked, this.client.textIndexActivation);
    this.client.rememberVectorIndex(checked);
  }

  async dropNodeVectorIndex(spec: NodeVectorIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    const checked = assertNodeVectorIndexSpec(spec);
    this.client.forgetVectorIndex(checked);
    await dropNodeVectorIndexOnServer(this.client, checked, this.client.textIndexActivation);
  }

  async recreateNodeVectorIndex(spec: NodeVectorIndexSpec, previousSpec?: NodeVectorIndexSpec): Promise<void> {
    await this.dropNodeVectorIndex(previousSpec ?? spec);
    await this.ensureNodeVectorIndex(spec);
  }

  async hasOtherTenantNodes(databaseName: string, label: string, tenantProperty = "_db"): Promise<boolean> {
    const batch = readBatch()
      .varAs(
        "other",
        g().nWithLabel(label).where(Predicate.neq(tenantProperty, databaseName)).limit(1).valueMap([tenantProperty])
      )
      .returning(["other"]);
    const result = await this.client.executeRead<Record<string, unknown>>(batch);
    return Array.isArray(result.other) && result.other.length > 0;
  }

  async findNodesByRange(query: Omit<RangePaginationQuery, "kind">): Promise<readonly StoredHelixNode[]> {
    const page = await queryNodeRangePage(this.client, {
      ...query,
      binding: query.binding ?? "nodes"
    });
    return page.items;
  }

  async findWatermarksAtRevision(databaseName: string, revision: number): Promise<readonly StoredHelixNode[]> {
    const batch = readBatch()
      .varAs(
        "nodes",
        g()
          .nWithLabel("_AppendOnlyWatermark")
          .has("_db", databaseName)
          .where(Predicate.eq("revision", revision))
          .valueMap()
      )
      .returning(["nodes"]);
    const result = await this.client.executeRead<{ nodes?: unknown }>(batch);
    return storedNodesFromReadRows(result.nodes, databaseName, "_AppendOnlyWatermark");
  }

  async dropWatermarksBelowRevision(databaseName: string, exclusiveUpperRevision: number): Promise<void> {
    this.assertWritePreconditions();
    if (databaseName.trim().length === 0) {
      throw new HelixClientError("databaseName must be a non-empty string.");
    }
    if (!Number.isSafeInteger(exclusiveUpperRevision) || exclusiveUpperRevision < 1) {
      throw new HelixClientError("Watermark prune exclusiveUpperRevision must be a positive safe integer.");
    }
    const batch = writeBatch()
      .varAs(
        "pruned",
        g()
          .nWithLabel("_AppendOnlyWatermark")
          .has("_db", databaseName)
          .where(
            Predicate.and([
              Predicate.gte("revision", 0),
              Predicate.lt("revision", exclusiveUpperRevision)
            ])
          )
          .drop()
      )
      .returning(["pruned"]);
    await this.client.executeWrite(batch);
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

export class InMemoryHelixGraphTransport implements HelixGraphTransport, HelixRawReadClient {
  readonly endpoint: string;
  private readonly env: HelixEnv;
  private healthy = true;
  private nextEngineId = 1;
  private readonly nodes: StoredHelixNode[] = [];
  private readonly edges: StoredHelixEdge[] = [];
  private readonly textIndexes = new InMemoryTextIndexRegistry();
  private readonly vectorIndexes = new InMemoryVectorIndexRegistry();
  private readonly equalityIndexes: StableKeyEqualityIndexSpec[] = [];
  private readonly rangeIndexes: NormalizedRangeIndexSpec[] = [];

  constructor(options: { readonly endpoint?: string; readonly env?: HelixEnv } = {}) {
    this.endpoint = options.endpoint ?? "memory://helix-test";
    this.env = options.env ?? { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };
  }

  setHealthy(healthy: boolean): void {
    this.healthy = healthy;
  }

  assertWritePreconditions(): void {
    assertTelemetryDisabled(this.env);
  }

  async healthCheck(): Promise<HelixHealthStatus> {
    return Object.freeze({
      ok: this.healthy,
      ready: this.healthy,
      mode: "writer",
      storage: this.healthy ? "open" : "closed",
      indexRuntime: this.healthy ? "ready" : "unavailable",
      statusCode: this.healthy ? 200 : 503
    });
  }

  async diagnostics(): Promise<HelixDiagnosticsReport> {
    return Object.freeze({
      ok: this.healthy,
      statusCode: this.healthy ? 200 : 503,
      uptimeSecs: 1,
      checks: Object.freeze([
        {
          id: "storage.durability",
          category: "storage",
          summary: "In-memory test transport",
          status: "pass"
        }
      ]),
      storageDurableOnDisk: false
    });
  }

  async findNode(databaseName: string, label: string, stableKey: string): Promise<StoredHelixNode | undefined> {
    this.assertHealthy();
    return this.nodes.find(
      (node) => node.databaseName === databaseName && node.label === label && node.stableKey === stableKey
    );
  }

  async findNodesByLabel(databaseName: string, label: string): Promise<readonly StoredHelixNode[]> {
    this.assertHealthy();
    return this.nodes.filter((node) => node.databaseName === databaseName && node.label === label);
  }

  async findNodesByLabelPage(
    databaseName: string,
    label: string,
    options: LabelPageOptions
  ): Promise<readonly StoredHelixNode[]> {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new HelixClientError("findNodesByLabelPage limit must be a positive safe integer.");
    }
    const nodes = await this.findNodesByLabel(databaseName, label);
    return nodes
      .filter((node) => options.afterStableKey === undefined || node.stableKey > options.afterStableKey)
      .sort((left, right) => left.stableKey < right.stableKey ? -1 : left.stableKey > right.stableKey ? 1 : 0)
      .slice(0, options.limit);
  }

  async findNodesByPropertyPage(
    databaseName: string,
    label: string,
    options: PropertyPageOptions
  ): Promise<readonly StoredHelixNode[]> {
    this.assertHealthy();
    if (options.property.trim().length === 0) {
      throw new HelixClientError("findNodesByPropertyPage property must be a non-empty string.");
    }
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new HelixClientError("findNodesByPropertyPage limit must be a positive safe integer.");
    }
    return this.nodes
      .filter(
        (node) =>
          node.databaseName === databaseName &&
          node.label === label &&
          node.properties[options.property] === options.value &&
          (options.afterStableKey === undefined || node.stableKey > options.afterStableKey)
      )
      .sort((left, right) => left.stableKey < right.stableKey ? -1 : left.stableKey > right.stableKey ? 1 : 0)
      .slice(0, options.limit);
  }

  async findNodeGroups(
    databaseName: string,
    selectors: readonly HelixNodeSelector[]
  ): Promise<readonly (readonly StoredHelixNode[])[]> {
    const byLabel = new Map<string, readonly StoredHelixNode[]>();
    const results: (readonly StoredHelixNode[])[] = [];
    for (const { label, stableKey } of selectors) {
      let nodes = byLabel.get(label);
      if (nodes === undefined) {
        nodes = await this.findNodesByLabel(databaseName, label);
        byLabel.set(label, nodes);
      }
      results.push(stableKey === undefined ? nodes : nodes.filter((node) => node.stableKey === stableKey));
    }
    return results;
  }

  async insertNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, ScalarPropertyValue>>,
    vectors?: Readonly<Record<string, VectorPropertyValue>>
  ): Promise<StoredHelixNode> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const frozenVectors = freezeVectors(vectors);
    const node: StoredHelixNode = Object.freeze({
      engineId: String(this.nextEngineId++),
      label,
      databaseName,
      stableKey,
      properties: Object.freeze({ ...properties, _db: databaseName, stableKey }),
      ...(frozenVectors === undefined ? {} : { vectors: frozenVectors })
    });
    this.nodes.push(node);
    return node;
  }

  async supersedeNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Readonly<Record<string, ScalarPropertyValue>>,
    removePropertyKeys: readonly string[] = [],
    vectors?: Readonly<Record<string, VectorPropertyValue>>
  ): Promise<StoredHelixNode> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const index = this.nodes.findIndex(
      (node) => node.databaseName === databaseName && node.label === label && node.stableKey === stableKey
    );
    if (index < 0) {
      throw new HelixClientError(`Node (${label}:${stableKey}) not found when superseding properties.`);
    }
    const existing = this.nodes[index]!;
    const nextProps: Record<string, ScalarPropertyValue> = { ...existing.properties };
    const nextVectors: Record<string, VectorPropertyValue> = { ...(existing.vectors ?? {}) };
    for (const key of removePropertyKeys) {
      if (key !== "_db" && key !== "stableKey") {
        delete nextProps[key];
        delete nextVectors[key];
      }
    }
    for (const [key, value] of Object.entries(properties)) {
      nextProps[key] = value;
    }
    if (vectors !== undefined) {
      for (const [key, value] of Object.entries(vectors)) {
        nextVectors[key] = Object.freeze(value.map((entry) => Math.fround(entry)));
      }
    }
    nextProps._db = databaseName;
    nextProps.stableKey = stableKey;
    const frozenVectors = freezeVectors(nextVectors);
    const updated: StoredHelixNode = Object.freeze({
      ...(existing.engineId === undefined ? {} : { engineId: existing.engineId }),
      label,
      databaseName,
      stableKey,
      properties: Object.freeze(nextProps),
      ...(frozenVectors === undefined ? {} : { vectors: frozenVectors })
    });
    this.nodes[index] = updated;
    return updated;
  }

  async findEdge(databaseName: string, edgeLabel: string, stableKey: string): Promise<StoredHelixEdge | undefined> {
    this.assertHealthy();
    return this.edges.find(
      (edge) => edge.databaseName === databaseName && edge.label === edgeLabel && edge.stableKey === stableKey
    );
  }

  async findEdgesByLabel(databaseName: string, edgeLabel: string): Promise<readonly StoredHelixEdge[]> {
    this.assertHealthy();
    return this.edges.filter((edge) => edge.databaseName === databaseName && edge.label === edgeLabel);
  }

  async findEdgesByLabelPage(
    databaseName: string,
    edgeLabel: string,
    options: LabelPageOptions
  ): Promise<readonly StoredHelixEdge[]> {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new HelixClientError("findEdgesByLabelPage limit must be a positive safe integer.");
    }
    const edges = await this.findEdgesByLabel(databaseName, edgeLabel);
    return edges
      .filter((edge) => options.afterStableKey === undefined || edge.stableKey > options.afterStableKey)
      .sort((left, right) => left.stableKey < right.stableKey ? -1 : left.stableKey > right.stableKey ? 1 : 0)
      .slice(0, options.limit);
  }

  async insertEdge(input: InsertHelixEdgeInput): Promise<StoredHelixEdge> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const from = await this.findNode(input.databaseName, input.fromLabel, input.fromStableKey);
    if (from === undefined) {
      throw new HelixClientError(`Source node (${input.fromLabel}:${input.fromStableKey}) not found.`);
    }
    const to = await this.findNode(input.databaseName, input.toLabel, input.toStableKey);
    if (to === undefined) {
      throw new HelixClientError(`Target node (${input.toLabel}:${input.toStableKey}) not found.`);
    }
    const edge: StoredHelixEdge = Object.freeze({
      engineId: String(this.nextEngineId++),
      label: input.edgeLabel,
      databaseName: input.databaseName,
      stableKey: input.stableKey,
      ...(from.engineId === undefined ? {} : { fromEngineId: from.engineId }),
      ...(to.engineId === undefined ? {} : { toEngineId: to.engineId }),
      fromStableKey: input.fromStableKey,
      toStableKey: input.toStableKey,
      properties: Object.freeze({
        ...input.properties,
        _db: input.databaseName,
        stableKey: input.stableKey,
        _fromStableKey: input.fromStableKey,
        _toStableKey: input.toStableKey
      })
    });
    this.edges.push(edge);
    return edge;
  }

  async ensureNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    this.textIndexes.ensure(spec);
  }

  async dropNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    this.textIndexes.drop(spec);
  }

  async recreateNodeTextIndex(spec: NodeTextIndexSpec): Promise<void> {
    await this.dropNodeTextIndex(spec);
    await this.ensureNodeTextIndex(spec);
  }

  async ensureStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const checked = assertStableKeyEqualityIndexSpec(spec);
    const key = stableKeyEqualityIndexKey(checked);
    if (this.equalityIndexes.some((existing) => stableKeyEqualityIndexKey(existing) === key)) return;
    this.equalityIndexes.push(checked);
  }

  async dropStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const key = stableKeyEqualityIndexKey(assertStableKeyEqualityIndexSpec(spec));
    const index = this.equalityIndexes.findIndex((existing) => stableKeyEqualityIndexKey(existing) === key);
    if (index >= 0) this.equalityIndexes.splice(index, 1);
  }

  async recreateStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    await this.dropStableKeyEqualityIndex(spec);
    await this.ensureStableKeyEqualityIndex(spec);
  }

  installedStableKeyEqualityIndexes(): readonly StableKeyEqualityIndexSpec[] {
    return Object.freeze([...this.equalityIndexes]);
  }

  async ensureRangeIndex(spec: RangeIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const checked = assertRangeIndexSpec(spec);
    const key = rangeIndexKey(checked);
    if (this.rangeIndexes.some((existing) => rangeIndexKey(existing) === key)) return;
    this.rangeIndexes.push(checked);
  }

  async dropRangeIndex(spec: RangeIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const key = rangeIndexKey(assertRangeIndexSpec(spec));
    const index = this.rangeIndexes.findIndex((existing) => rangeIndexKey(existing) === key);
    if (index >= 0) this.rangeIndexes.splice(index, 1);
  }

  async recreateRangeIndex(spec: RangeIndexSpec): Promise<void> {
    await this.dropRangeIndex(spec);
    await this.ensureRangeIndex(spec);
  }

  installedRangeIndexes(): readonly NormalizedRangeIndexSpec[] {
    return Object.freeze([...this.rangeIndexes]);
  }

  async ensureNodeVectorIndex(spec: NodeVectorIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    this.vectorIndexes.ensure(spec);
  }

  async dropNodeVectorIndex(spec: NodeVectorIndexSpec): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    this.vectorIndexes.drop(spec);
  }

  async recreateNodeVectorIndex(spec: NodeVectorIndexSpec, previousSpec?: NodeVectorIndexSpec): Promise<void> {
    await this.dropNodeVectorIndex(previousSpec ?? spec);
    await this.ensureNodeVectorIndex(spec);
  }

  hasActiveNodeVectorIndex(label: string, property: string): boolean {
    return this.vectorIndexes.isActive(label, property);
  }

  installedVectorIndexes(): readonly NodeVectorIndexSpec[] {
    return this.vectorIndexes.listActive();
  }

  async hasOtherTenantNodes(databaseName: string, label: string, _tenantProperty = "_db"): Promise<boolean> {
    this.assertHealthy();
    return this.nodes.some((node) => node.databaseName !== databaseName && node.label === label);
  }

  async findNodesByRange(query: Omit<RangePaginationQuery, "kind">): Promise<readonly StoredHelixNode[]> {
    this.assertHealthy();
    const binding = query.binding ?? "nodes";
    const batch = buildRangePaginationBatch({ ...query, kind: "node", binding });
    const result = await this.executeRead<Record<string, unknown>>(batch);
    return storedNodesFromReadRows(result[binding], query.databaseName, query.label);
  }

  async findWatermarksAtRevision(databaseName: string, revision: number): Promise<readonly StoredHelixNode[]> {
    this.assertHealthy();
    const batch = readBatch()
      .varAs(
        "nodes",
        g()
          .nWithLabel("_AppendOnlyWatermark")
          .has("_db", databaseName)
          .where(Predicate.eq("revision", revision))
          .valueMap()
      )
      .returning(["nodes"]);
    const result = await this.executeRead<{ nodes?: unknown }>(batch);
    return storedNodesFromReadRows(result.nodes, databaseName, "_AppendOnlyWatermark");
  }

  async dropWatermarksBelowRevision(databaseName: string, exclusiveUpperRevision: number): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    if (databaseName.trim().length === 0) {
      throw new HelixClientError("databaseName must be a non-empty string.");
    }
    if (!Number.isSafeInteger(exclusiveUpperRevision) || exclusiveUpperRevision < 1) {
      throw new HelixClientError("Watermark prune exclusiveUpperRevision must be a positive safe integer.");
    }
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      const candidate = this.nodes[i];
      if (
        candidate === undefined ||
        candidate.databaseName !== databaseName ||
        candidate.label !== "_AppendOnlyWatermark"
      ) {
        continue;
      }
      const revision = candidate.properties.revision;
      if (typeof revision === "number" && Number.isFinite(revision) && revision >= 0 && revision < exclusiveUpperRevision) {
        this.nodes.splice(i, 1);
      }
    }
  }

  hasActiveNodeTextIndex(label: string, property: string): boolean {
    return this.textIndexes.isActive(label, property);
  }

  async executeRead<R = Record<string, unknown>>(batch: ReadBatch): Promise<R> {
    this.assertHealthy();
    return executeInMemoryRead(this.nodes, batch, this.edges, {
      textIndexes: this.textIndexes,
      vectorIndexes: this.vectorIndexes
    }) as R;
  }

  async executeRawRead<R = Record<string, unknown>>(
    payload: string | Readonly<Record<string, unknown>>
  ): Promise<R> {
    this.assertHealthy();
    const serialized = serializeReadOnlyRawQuery(payload);
    return executeInMemoryRawRead(this.nodes, serialized, this.edges, {
      textIndexes: this.textIndexes,
      vectorIndexes: this.vectorIndexes
    }) as R;
  }

  async executeWrite<R = Record<string, unknown>>(batch: WriteBatch): Promise<R> {
    this.assertWritePreconditions();
    this.assertHealthy();
    return executeInMemoryTextIndexWrite(this.textIndexes, batch, this.vectorIndexes) as R;
  }

  async dropDatabase(databaseName: string): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      if (this.nodes[i]?.databaseName === databaseName) {
        this.nodes.splice(i, 1);
      }
    }
    for (let i = this.edges.length - 1; i >= 0; i -= 1) {
      if (this.edges[i]?.databaseName === databaseName) {
        this.edges.splice(i, 1);
      }
    }
  }

  async dropNodesByProperty(databaseName: string, filters: readonly HelixPropertyFilter[]): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const normalized = expandPropertyFilterSlices(filters);
    if (normalized.length === 0) return;
    const matchers = normalized.map((slice) => ({
      label: slice.label,
      property: slice.property,
      values: new Set(slice.values)
    }));
    const removedIds = new Set<string>();
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      const candidate = this.nodes[i];
      if (candidate === undefined || candidate.databaseName !== databaseName) continue;
      const matches = matchers.some((matcher) => {
        if (candidate.label !== matcher.label) return false;
        const propValue = candidate.properties[matcher.property];
        return typeof propValue === "string" && matcher.values.has(propValue);
      });
      if (!matches) continue;
      if (candidate.engineId !== undefined) removedIds.add(candidate.engineId);
      this.nodes.splice(i, 1);
    }
    if (removedIds.size === 0) return;
    for (let i = this.edges.length - 1; i >= 0; i -= 1) {
      const edge = this.edges[i];
      if (
        edge !== undefined &&
        edge.databaseName === databaseName &&
        ((edge.fromEngineId !== undefined && removedIds.has(edge.fromEngineId)) ||
          (edge.toEngineId !== undefined && removedIds.has(edge.toEngineId)))
      ) {
        this.edges.splice(i, 1);
      }
    }
  }

  async dropEdgesByStableKeys(databaseName: string, selectors: readonly HelixEdgeKeySelector[]): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    const targets = new Set<string>();
    for (const selector of selectors) {
      if (selector.edgeLabel.trim().length === 0 || selector.stableKey.trim().length === 0) {
        throw new HelixClientError("Edge drop selector requires non-empty edgeLabel and stableKey.");
      }
      targets.add(JSON.stringify([selector.edgeLabel, selector.stableKey]));
    }
    if (targets.size === 0) return;
    for (let i = this.edges.length - 1; i >= 0; i -= 1) {
      const edge = this.edges[i];
      if (
        edge !== undefined &&
        edge.databaseName === databaseName &&
        targets.has(JSON.stringify([edge.label, edge.stableKey]))
      ) {
        this.edges.splice(i, 1);
      }
    }
  }

  async findNodesByProperty(
    databaseName: string,
    filters: readonly HelixPropertyFilter[],
    options?: FindNodesByPropertyOptions
  ): Promise<readonly StoredHelixNode[]> {
    this.assertHealthy();
    const limitPerFilter = options?.limitPerFilter;
    if (limitPerFilter !== undefined && (!Number.isSafeInteger(limitPerFilter) || limitPerFilter < 1)) {
      throw new HelixClientError("findNodesByProperty limitPerFilter must be a positive safe integer.");
    }
    const normalized = expandPropertyFilterSlices(filters);
    if (normalized.length === 0) return [];
    const results: StoredHelixNode[] = [];
    for (const slice of normalized) {
      const values = new Set(slice.values);
      let count = 0;
      for (const candidate of this.nodes) {
        if (candidate.databaseName !== databaseName || candidate.label !== slice.label) continue;
        const propValue = candidate.properties[slice.property];
        if (typeof propValue !== "string" || !values.has(propValue)) continue;
        results.push(candidate);
        count += 1;
        if (limitPerFilter !== undefined && count >= limitPerFilter) break;
      }
    }
    return results;
  }

  async dropSyntheticNode(databaseName: string, label: string, stableKey: string): Promise<void> {
    this.assertWritePreconditions();
    this.assertHealthy();
    if (!label.startsWith("Synthetic")) {
      throw new HelixClientError(`dropSyntheticNode only permits Synthetic* labels, received "${label}".`);
    }
    const removedIds = new Set<string>();
    for (let i = this.nodes.length - 1; i >= 0; i -= 1) {
      const candidate = this.nodes[i];
      if (
        candidate !== undefined &&
        candidate.databaseName === databaseName &&
        candidate.label === label &&
        candidate.stableKey === stableKey
      ) {
        if (candidate.engineId !== undefined) {
          removedIds.add(candidate.engineId);
        }
        this.nodes.splice(i, 1);
      }
    }
    for (let i = this.edges.length - 1; i >= 0; i -= 1) {
      const edge = this.edges[i];
      if (
        edge !== undefined &&
        edge.databaseName === databaseName &&
        ((edge.fromEngineId !== undefined && removedIds.has(edge.fromEngineId)) ||
          (edge.toEngineId !== undefined && removedIds.has(edge.toEngineId)))
      ) {
        this.edges.splice(i, 1);
      }
    }
  }

  private assertHealthy(): void {
    if (!this.healthy) {
      throw new HelixClientError("Helix transport is unavailable.");
    }
  }
}

function normalizeRetryPolicy(options: HelixRetryOptions | undefined): NormalizedRetryPolicy {
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new HelixClientError("Helix retry maxRetries must be a non-negative safe integer.");
  }
  const initialDelayMs = options?.initialDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS;
  if (!Number.isSafeInteger(initialDelayMs) || initialDelayMs < 0) {
    throw new HelixClientError("Helix retry initialDelayMs must be a non-negative safe integer.");
  }
  const maxDelayMs = options?.maxDelayMs ?? Math.max(DEFAULT_MAX_RETRY_DELAY_MS, initialDelayMs);
  if (!Number.isSafeInteger(maxDelayMs) || maxDelayMs < initialDelayMs) {
    throw new HelixClientError("Helix retry maxDelayMs must be a safe integer >= initialDelayMs.");
  }
  const backoffMultiplier = options?.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER;
  if (typeof backoffMultiplier !== "number" || !Number.isFinite(backoffMultiplier) || backoffMultiplier < 1) {
    throw new HelixClientError("Helix retry backoffMultiplier must be a finite number >= 1.");
  }
  return Object.freeze({
    maxRetries,
    initialDelayMs,
    maxDelayMs,
    backoffMultiplier,
    retryPreCommitWrites: options?.retryPreCommitWrites ?? false,
    sleep: options?.sleep ?? sleepMs
  });
}

function isRetryableReadHelixError(error: HelixError): boolean {
  if (error.kind !== "Remote" || error.retryable === false) {
    return false;
  }
  if (error.statusCode === 429) {
    return (
      error.code === "index_backpressure" ||
      error.code === "query_memory_limit_exceeded" ||
      (error.code === undefined && error.retryable === true)
    );
  }
  if (error.statusCode === 408) {
    return true;
  }
  return false;
}

function isRetryablePreCommitWriteHelixError(error: HelixError): boolean {
  if (error.kind !== "Remote" || error.retryable === false) {
    return false;
  }
  if (error.statusCode === 429 && error.code === "index_backpressure") {
    return true;
  }
  if (error.statusCode === 409 && error.code === "transaction_conflict" && error.retryable === true) {
    return true;
  }
  return false;
}

function computeRetryDelayMs(policy: NormalizedRetryPolicy, attempt: number): number {
  const scaled = Math.round(policy.initialDelayMs * policy.backoffMultiplier ** attempt);
  return Math.min(policy.maxDelayMs, Math.max(0, scaled));
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function serializeReadOnlyRawQuery(payload: string | Readonly<Record<string, unknown>>): string {
  let parsed: unknown;
  let serialized: string;
  if (typeof payload === "string") {
    serialized = payload;
    try {
      parsed = JSON.parse(payload);
    } catch (error) {
      throw new HelixClientError("Raw Helix read query must be valid JSON.", error);
    }
  } else {
    parsed = payload;
    try {
      serialized = JSON.stringify(payload);
    } catch (error) {
      throw new HelixClientError("Raw Helix read query could not be serialized to JSON.", error);
    }
  }
  const record = asRecord(parsed);
  if (record.request_type !== "read") {
    throw new HelixClientError("executeRawRead only permits read requests (request_type === \"read\").");
  }
  const query = asRecord(record.query);
  if (query.read === undefined || query.write !== undefined) {
    throw new HelixClientError("executeRawRead only permits query.read batches.");
  }
  return serialized;
}

function parseBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw new HelixClientError(`Invalid Helix URL "${rawUrl}".`, error);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HelixClientError(`Helix URL must use http or https, received "${parsed.protocol}".`);
  }
  return parsed;
}

function wrapSdkError(prefix: string, error: unknown): HelixClientError {
  if (error instanceof HelixClientError) {
    return error;
  }
  if (error instanceof HelixError) {
    return new HelixClientError(`${prefix}: ${error.message}`, error);
  }
  return new HelixClientError(
    `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
    error
  );
}

export function storedNodesFromReadRows(
  rows: unknown,
  databaseName: string,
  label: string
): readonly StoredHelixNode[] {
  if (!Array.isArray(rows)) {
    return Object.freeze([]);
  }
  return Object.freeze(rows.map((row) => decodeStoredNode(row, databaseName, label)));
}

function decodeStoredNode(raw: unknown, fallbackDb: string, fallbackLabel: string): StoredHelixNode {
  const record = asRecord(raw);
  const properties = extractScalarProperties(record);
  const vectors = extractVectorProperties(record);
  const engineId = stringifyEngineId(record.$id);
  const label = typeof record.$label === "string" ? record.$label : fallbackLabel;
  const databaseName = typeof properties._db === "string" ? properties._db : fallbackDb;
  const stableKey = typeof properties.stableKey === "string" ? properties.stableKey : "";
  return Object.freeze({
    ...(engineId === undefined ? {} : { engineId }),
    label,
    databaseName,
    stableKey,
    properties,
    ...(vectors === undefined ? {} : { vectors })
  });
}

function decodeReplayRow<T extends StoredHelixNode | StoredHelixEdge>(
  rows: unknown, databaseName: string, label: string, stableKey: string,
  decode: (raw: unknown, databaseName: string, label: string) => T
): T {
  const raw = Array.isArray(rows) && rows.length === 1 ? asRecord(rows[0]) : {};
  const record = decode(raw, "", "");
  if (record.databaseName !== databaseName || record.label !== label || record.stableKey !== stableKey ||
      record.engineId === undefined || !/^\d+$/.test(record.engineId) ||
      (typeof raw.$id === "number" && !Number.isSafeInteger(raw.$id))) {
    throw new HelixClientError("Fresh replay element could not be verified in the write result.");
  }
  return record;
}

function hydrateConfirmedNode(
  stored: StoredHelixNode,
  databaseName: string,
  stableKey: string,
  submittedProperties: Readonly<Record<string, ScalarPropertyValue>>,
  submittedVectors?: Readonly<Record<string, VectorPropertyValue>>
): StoredHelixNode {
  const mergedVectors = freezeVectors({ ...(submittedVectors ?? {}), ...(stored.vectors ?? {}) });
  return Object.freeze({
    ...stored,
    properties: Object.freeze({
      ...submittedProperties,
      _db: databaseName,
      stableKey,
      ...stored.properties
    }),
    ...(mergedVectors === undefined ? {} : { vectors: mergedVectors })
  });
}

function encodeNodePayload(
  properties: Readonly<Record<string, ScalarPropertyValue>>,
  databaseName: string,
  stableKey: string,
  vectors?: Readonly<Record<string, VectorPropertyValue>>
): Record<string, PropertyValueInput> {
  const encoded: Record<string, PropertyValueInput> = {
    ...properties,
    _db: databaseName,
    stableKey
  };
  if (vectors !== undefined) {
    for (const [key, value] of Object.entries(vectors)) {
      if (key === "_db" || key === "stableKey" || Object.hasOwn(properties, key)) {
        throw new HelixClientError(`Vector property "${key}" collides with a scalar or reserved node property.`);
      }
      if (!isFiniteF32Array(value)) {
        throw new HelixClientError(`Vector node property "${key}" must be a non-empty array of finite f32 numbers.`);
      }
      encoded[key] = PropertyValue.f32Array(value.map((entry) => Math.fround(entry)));
    }
  }
  return encoded;
}

function freezeVectors(
  vectors: Readonly<Record<string, VectorPropertyValue>> | undefined
): Readonly<Record<string, VectorPropertyValue>> | undefined {
  if (vectors === undefined) return undefined;
  const entries = Object.entries(vectors);
  if (entries.length === 0) return undefined;
  const frozen: Record<string, VectorPropertyValue> = {};
  for (const [key, value] of entries) {
    if (!isFiniteF32Array(value)) {
      throw new HelixClientError(`Vector node property "${key}" must be a non-empty array of finite f32 numbers.`);
    }
    frozen[key] = Object.freeze(value.map((entry) => Math.fround(entry)));
  }
  return Object.freeze(frozen);
}

function chunkStrings(values: readonly string[], maxChunkSize: number): readonly (readonly string[])[] {
  const chunks: (readonly string[])[] = [];
  for (let start = 0; start < values.length; start += maxChunkSize) {
    chunks.push(values.slice(start, start + maxChunkSize));
  }
  return chunks;
}

function expandPropertyFilterSlices(
  filters: readonly HelixPropertyFilter[]
): readonly { readonly label: string; readonly property: string; readonly values: readonly string[] }[] {
  const grouped = new Map<string, { label: string; property: string; values: string[]; seen: Set<string> }>();
  for (const filter of filters) {
    if (filter.label.trim().length === 0) {
      throw new HelixClientError("Node property filter requires a non-empty label.");
    }
    if (filter.property.trim().length === 0 || filter.property === "_db") {
      throw new HelixClientError(`Node property filter cannot target "${filter.property}".`);
    }
    const groupKey = `${filter.label}\u0000${filter.property}`;
    let group = grouped.get(groupKey);
    if (group === undefined) {
      group = { label: filter.label, property: filter.property, values: [], seen: new Set() };
      grouped.set(groupKey, group);
    }
    for (const value of filter.values) {
      if (typeof value !== "string" || value.length === 0 || group.seen.has(value)) continue;
      group.seen.add(value);
      group.values.push(value);
    }
  }
  const slices: { label: string; property: string; values: readonly string[] }[] = [];
  for (const group of grouped.values()) {
    if (group.values.length === 0) continue;
    for (const values of chunkStrings(group.values, MAX_FILTER_VALUES_PER_PREDICATE)) {
      slices.push({ label: group.label, property: group.property, values });
    }
  }
  return slices;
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

function parseDropNodeId(value: unknown): bigint | undefined {
  if (typeof value === "bigint") {
    return value >= 0n ? value : undefined;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return undefined;
}

function extractVectorProperties(record: Record<string, unknown>): Readonly<Record<string, VectorPropertyValue>> | undefined {
  const result: Record<string, VectorPropertyValue> = {};
  let found = false;
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith("$")) {
      continue;
    }
    if (isFiniteF32Array(value)) {
      result[key] = Object.freeze(value.map((entry) => Math.fround(entry)));
      found = true;
    }
  }
  return found ? Object.freeze(result) : undefined;
}

function extractScalarProperties(record: Record<string, unknown>): Readonly<Record<string, ScalarPropertyValue>> {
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
