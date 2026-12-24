import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export type HelixEmbeddingErrorCode =
  | "non_loopback_endpoint"
  | "invalid_embedding_config"
  | "invalid_embedding_vector"
  | "embedding_dimension_mismatch"
  | "embedding_batch_mismatch"
  | "embedding_timeout"
  | "embedding_endpoint_error";

export class HelixEmbeddingError extends Error {
  readonly code: HelixEmbeddingErrorCode;

  constructor(
    code: HelixEmbeddingErrorCode,
    message: string,
    readonly causeError?: unknown
  ) {
    super(message);
    this.name = "HelixEmbeddingError";
    this.code = code;
  }
}

export const EMBEDDING_INPUT_POLICY_VERSION = "trunc-v1";

export interface LocalEmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  readonly maxInputChars?: number;
  embedBatch(texts: readonly string[]): Promise<readonly Float32Array[]>;
}

export interface LoopbackEmbeddingProviderOptions {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly dimensions: number;
  readonly maxBatchSize?: number;
  readonly maxInputChars?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface PassageEmbeddingCacheKeyInput {
  readonly modelId: string;
  readonly dimensions: number;
  readonly extractionContentHash: string;
  readonly passageIndex: number;
  readonly text: string;
  readonly maxInputChars?: number;
}

export interface EmbeddingCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly writes: number;
  readonly evictions: number;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DEFAULT_MAX_BATCH_SIZE = 32;
export const DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_CHARS = 1_200;
const MAX_PAYLOAD_TOO_LARGE_TRUNCATION_ATTEMPTS = 6;
const DEFAULT_TIMEOUT_MS = 30_000;
const CACHE_KEY_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CACHE_MAGIC = Buffer.from("CEV1", "ascii");
const CACHE_FORMAT_VERSION = 1;
const CACHE_HEADER_BYTES = 16;

class EmbeddingPayloadTooLargeError extends Error {
  constructor() {
    super("Local embedding endpoint returned HTTP 413.");
    this.name = "EmbeddingPayloadTooLargeError";
  }
}

function isHighSurrogateCodeUnit(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function safeUtf16SliceEnd(text: string, maxChars: number): number {
  let end = Math.min(text.length, maxChars);
  if (end > 1 && end < text.length && isHighSurrogateCodeUnit(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end;
}

export function truncateEmbeddingInputText(text: string, maxChars: number): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Embedding maxInputChars must be a positive safe integer."
    );
  }
  if (text.length <= maxChars) {
    return text;
  }
  const hardEnd = safeUtf16SliceEnd(text, maxChars);
  const minBoundary = Math.floor(hardEnd * 0.8);
  let cut = hardEnd;
  for (let index = hardEnd - 1; index >= minBoundary; index -= 1) {
    if (/\s/.test(text[index]!)) {
      cut = index;
      break;
    }
  }
  const trimmed = text.slice(0, cut).trimEnd();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return text.slice(0, hardEnd);
}

export function assertLoopbackEmbeddingUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new HelixEmbeddingError(
      "non_loopback_endpoint",
      "Local embedding endpoint URL must be a non-empty loopback URL (127.0.0.1, ::1, or localhost)."
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error) {
    throw new HelixEmbeddingError(
      "non_loopback_endpoint",
      "Local embedding endpoint URL is malformed.",
      error
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HelixEmbeddingError(
      "non_loopback_endpoint",
      `Local embedding endpoint must use http or https, received "${parsed.protocol}".`
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new HelixEmbeddingError(
      "non_loopback_endpoint",
      "Local embedding endpoint URL must not embed credentials."
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    throw new HelixEmbeddingError(
      "non_loopback_endpoint",
      `Refusing non-loopback embedding endpoint host "${parsed.hostname}". Only 127.0.0.1, ::1, and localhost are permitted.`
    );
  }
  return parsed;
}

export function validateEmbeddingVector(
  vector: Float32Array | readonly number[],
  expectedDimensions: number
): Float32Array {
  if (!Number.isSafeInteger(expectedDimensions) || expectedDimensions < 1) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Expected embedding dimensions must be a positive safe integer."
    );
  }
  if (!(vector instanceof Float32Array) && !Array.isArray(vector)) {
    throw new HelixEmbeddingError(
      "invalid_embedding_vector",
      "Embedding vector must be a Float32Array or numeric array."
    );
  }
  if (vector.length !== expectedDimensions) {
    throw new HelixEmbeddingError(
      "embedding_dimension_mismatch",
      `Embedding vector dimension mismatch: expected ${expectedDimensions}, received ${vector.length}.`
    );
  }
  const out = new Float32Array(expectedDimensions);
  let normSq = 0;
  for (let index = 0; index < expectedDimensions; index += 1) {
    const raw = vector[index];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new HelixEmbeddingError(
        "invalid_embedding_vector",
        `Embedding vector contains a non-finite component at index ${index}.`
      );
    }
    const f32 = Math.fround(raw);
    if (!Number.isFinite(f32)) {
      throw new HelixEmbeddingError(
        "invalid_embedding_vector",
        `Embedding vector overflows f32 precision at index ${index}.`
      );
    }
    out[index] = f32;
    normSq += f32 * f32;
  }
  if (normSq === 0 || !Number.isFinite(normSq)) {
    throw new HelixEmbeddingError(
      "invalid_embedding_vector",
      "Embedding vector must have a finite non-zero L2 norm."
    );
  }
  return out;
}

export function validateEmbeddingProviderIdentity(provider: Pick<LocalEmbeddingProvider, "modelId" | "dimensions">): void {
  if (typeof provider.modelId !== "string" || provider.modelId.trim().length === 0) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Embedding provider modelId must be a non-empty string."
    );
  }
  if (!Number.isSafeInteger(provider.dimensions) || provider.dimensions < 1) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Embedding provider dimensions must be a positive safe integer."
    );
  }
}

export async function embedBatchValidated(
  provider: LocalEmbeddingProvider,
  texts: readonly string[]
): Promise<readonly Float32Array[]> {
  validateEmbeddingProviderIdentity(provider);
  if (texts.length === 0) {
    return Object.freeze([]);
  }
  const rawVectors = await provider.embedBatch(texts);
  if (!Array.isArray(rawVectors) || rawVectors.length !== texts.length) {
    throw new HelixEmbeddingError(
      "embedding_batch_mismatch",
      `Embedding provider returned ${Array.isArray(rawVectors) ? rawVectors.length : "non-array"} vectors for ${texts.length} inputs.`
    );
  }
  const validated: Float32Array[] = [];
  for (const vector of rawVectors) {
    validated.push(validateEmbeddingVector(vector, provider.dimensions));
  }
  return Object.freeze(validated);
}

export class LoopbackHttpEmbeddingProvider implements LocalEmbeddingProvider {
  readonly modelId: string;
  readonly dimensions: number;
  readonly endpointUrl: string;
  readonly maxInputChars: number;
  private readonly maxBatchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LoopbackEmbeddingProviderOptions) {
    const parsedBase = assertLoopbackEmbeddingUrl(options.baseUrl);
    validateEmbeddingProviderIdentity({ modelId: options.modelId, dimensions: options.dimensions });
    const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize < 1) {
      throw new HelixEmbeddingError(
        "invalid_embedding_config",
        "Embedding maxBatchSize must be a positive safe integer."
      );
    }
    const maxInputChars = options.maxInputChars ?? DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_CHARS;
    if (!Number.isSafeInteger(maxInputChars) || maxInputChars < 1) {
      throw new HelixEmbeddingError(
        "invalid_embedding_config",
        "Embedding maxInputChars must be a positive safe integer."
      );
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new HelixEmbeddingError(
        "invalid_embedding_config",
        "Embedding timeoutMs must be a positive safe integer."
      );
    }
    const normalizedPath = parsedBase.pathname.replace(/\/+$/, "");
    const targetPath = normalizedPath.endsWith("/v1/embeddings")
      ? normalizedPath
      : `${normalizedPath}/v1/embeddings`;
    const resolved = new URL(targetPath, parsedBase.origin);
    assertLoopbackEmbeddingUrl(resolved.toString());

    this.modelId = options.modelId.trim();
    this.dimensions = options.dimensions;
    this.endpointUrl = resolved.toString();
    this.maxInputChars = maxInputChars;
    this.maxBatchSize = maxBatchSize;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async embedBatch(texts: readonly string[]): Promise<readonly Float32Array[]> {
    if (texts.length === 0) {
      return Object.freeze([]);
    }
    const boundedTexts = texts.map((text) => truncateEmbeddingInputText(text, this.maxInputChars));
    const allVectors: Float32Array[] = [];
    for (let offset = 0; offset < boundedTexts.length; offset += this.maxBatchSize) {
      const chunk = boundedTexts.slice(offset, offset + this.maxBatchSize);
      const chunkVectors = await this.embedChunkWithPayloadFallback(chunk);
      allVectors.push(...chunkVectors);
    }
    return Object.freeze(allVectors);
  }

  private async embedChunkWithPayloadFallback(chunk: readonly string[]): Promise<readonly Float32Array[]> {
    try {
      return await this.embedSingleChunk(chunk);
    } catch (error) {
      if (!(error instanceof EmbeddingPayloadTooLargeError)) {
        throw error;
      }
      if (chunk.length > 1) {
        const midpoint = Math.floor(chunk.length / 2);
        const left = await this.embedChunkWithPayloadFallback(chunk.slice(0, midpoint));
        const right = await this.embedChunkWithPayloadFallback(chunk.slice(midpoint));
        return Object.freeze([...left, ...right]);
      }
      return await this.embedSingleItemWithProgressiveTruncation(chunk[0]!);
    }
  }

  private async embedSingleItemWithProgressiveTruncation(initialText: string): Promise<readonly Float32Array[]> {
    let current = initialText;
    for (let attempt = 0; attempt < MAX_PAYLOAD_TOO_LARGE_TRUNCATION_ATTEMPTS; attempt += 1) {
      const nextLimit = Math.floor(current.length * 0.5);
      if (nextLimit < 1 || nextLimit >= current.length) {
        break;
      }
      let shrunk = truncateEmbeddingInputText(current, nextLimit);
      if (shrunk.length >= current.length) {
        const hardEnd = safeUtf16SliceEnd(current, nextLimit);
        shrunk = hardEnd < current.length && hardEnd > 0 ? current.slice(0, hardEnd) : "";
      }
      if (shrunk.length === 0 || shrunk.length >= current.length) {
        break;
      }
      current = shrunk;
      try {
        return await this.embedSingleChunk([current]);
      } catch (error) {
        if (!(error instanceof EmbeddingPayloadTooLargeError)) {
          throw error;
        }
      }
    }
    throw new HelixEmbeddingError(
      "embedding_endpoint_error",
      "Local embedding endpoint returned HTTP 413 after bounded progressive truncation fallback."
    );
  }

  private async embedSingleChunk(chunk: readonly string[]): Promise<readonly Float32Array[]> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.endpointUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify({
            model: this.modelId,
            input: chunk
          }),
          redirect: "error",
          signal: controller.signal
        });
      } catch (error) {
        if (timedOut || controller.signal.aborted) {
          throw new HelixEmbeddingError(
            "embedding_timeout",
            `Local embedding request timed out after ${this.timeoutMs}ms.`,
            error
          );
        }
        throw new HelixEmbeddingError(
          "embedding_endpoint_error",
          `Local embedding request failed: ${error instanceof Error ? error.message : String(error)}`,
          error
        );
      }

      if (!response.ok) {
        await cancelResponseBodyQuietly(response);
        if (response.status === 413) {
          throw new EmbeddingPayloadTooLargeError();
        }
        throw new HelixEmbeddingError(
          "embedding_endpoint_error",
          `Local embedding endpoint returned HTTP ${response.status}.`
        );
      }

      let payload: unknown;
      try {
        payload = await readJsonWithAbortSignal(response, controller.signal, this.timeoutMs);
      } catch (error) {
        if (error instanceof HelixEmbeddingError) {
          throw error;
        }
        if (timedOut || controller.signal.aborted) {
          throw new HelixEmbeddingError(
            "embedding_timeout",
            `Local embedding response body timed out after ${this.timeoutMs}ms.`,
            error
          );
        }
        throw new HelixEmbeddingError(
          "embedding_endpoint_error",
          "Local embedding endpoint returned invalid JSON.",
          error
        );
      }

      return parseOpenAiEmbeddingsPayload(payload, chunk.length, this.dimensions);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function cancelResponseBodyQuietly(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    return;
  }
}

async function readJsonWithAbortSignal(
  response: Response,
  signal: AbortSignal,
  timeoutMs: number
): Promise<unknown> {
  if (signal.aborted) {
    await cancelResponseBodyQuietly(response);
    throw new HelixEmbeddingError(
      "embedding_timeout",
      `Local embedding response body timed out after ${timeoutMs}ms.`
    );
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void cancelResponseBodyQuietly(response);
      reject(
        new HelixEmbeddingError(
          "embedding_timeout",
          `Local embedding response body timed out after ${timeoutMs}ms.`
        )
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const jsonPromise = response.json();
  void jsonPromise.catch(() => undefined);
  try {
    return await Promise.race([jsonPromise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export const DEFAULT_LOCAL_EMBEDDING_MODEL = "BAAI/bge-small-en-v1.5";
export const DEFAULT_LOCAL_EMBEDDING_DIMENSIONS = 384;

function parseOptionalPositiveIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): number | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      `Environment variable ${name} must be a positive integer.`
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      `Environment variable ${name} must be a positive safe integer.`
    );
  }
  return parsed;
}

export function resolveLocalEmbeddingProviderFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fetchImpl?: typeof fetch
): LoopbackHttpEmbeddingProvider | undefined {
  const baseUrl = env.CESTUS_EMBEDDINGS_BASE_URL?.trim();
  if (baseUrl === undefined || baseUrl.length === 0) {
    return undefined;
  }
  const modelId = env.CESTUS_EMBEDDINGS_MODEL?.trim() || DEFAULT_LOCAL_EMBEDDING_MODEL;
  const dimensions =
    parseOptionalPositiveIntEnv(env, "CESTUS_EMBEDDINGS_DIMENSIONS") ??
    DEFAULT_LOCAL_EMBEDDING_DIMENSIONS;
  const timeoutMs = parseOptionalPositiveIntEnv(env, "CESTUS_EMBEDDINGS_TIMEOUT_MS");
  const maxBatchSize = parseOptionalPositiveIntEnv(env, "CESTUS_EMBEDDINGS_BATCH_SIZE");
  const maxInputChars = parseOptionalPositiveIntEnv(env, "CESTUS_EMBEDDINGS_MAX_INPUT_CHARS");
  return createLoopbackEmbeddingProvider({
    baseUrl,
    modelId,
    dimensions,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxBatchSize === undefined ? {} : { maxBatchSize }),
    ...(maxInputChars === undefined ? {} : { maxInputChars }),
    ...(fetchImpl === undefined ? {} : { fetchImpl })
  });
}

export function resolveEmbeddingCacheFromEnv(
  projectionRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): ContentAddressedEmbeddingCache | undefined {
  const explicitDir = env.CESTUS_EMBEDDINGS_CACHE_DIR?.trim();
  if (explicitDir !== undefined && explicitDir.length > 0) {
    return new ContentAddressedEmbeddingCache(explicitDir);
  }
  if (projectionRoot !== undefined && projectionRoot.trim().length > 0) {
    return new ContentAddressedEmbeddingCache(path.join(projectionRoot, "embeddings-cache"));
  }
  return undefined;
}

export function createLoopbackEmbeddingProvider(
  options: LoopbackEmbeddingProviderOptions
): LoopbackHttpEmbeddingProvider {
  return new LoopbackHttpEmbeddingProvider(options);
}

function parseOpenAiEmbeddingsPayload(
  payload: unknown,
  expectedCount: number,
  expectedDimensions: number
): readonly Float32Array[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new HelixEmbeddingError(
      "embedding_endpoint_error",
      "Local embedding response payload must be a JSON object."
    );
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new HelixEmbeddingError(
      "embedding_batch_mismatch",
      `Local embedding response returned ${Array.isArray(data) ? data.length : "invalid"} items for ${expectedCount} inputs.`
    );
  }
  const ordered: Array<Float32Array | undefined> = new Array(expectedCount);
  for (let position = 0; position < data.length; position += 1) {
    const item = data[position];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new HelixEmbeddingError(
        "embedding_endpoint_error",
        `Local embedding response entry at position ${position} is malformed.`
      );
    }
    const record = item as { index?: unknown; embedding?: unknown };
    const slot = record.index === undefined ? position : record.index;
    if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0 || slot >= expectedCount) {
      throw new HelixEmbeddingError(
        "embedding_batch_mismatch",
        `Local embedding response entry has out-of-range index ${String(slot)}.`
      );
    }
    if (ordered[slot] !== undefined) {
      throw new HelixEmbeddingError(
        "embedding_batch_mismatch",
        `Local embedding response contains duplicate index ${slot}.`
      );
    }
    ordered[slot] = validateEmbeddingVector(
      record.embedding as readonly number[],
      expectedDimensions
    );
  }
  const result: Float32Array[] = [];
  for (let slot = 0; slot < expectedCount; slot += 1) {
    const vec = ordered[slot];
    if (vec === undefined) {
      throw new HelixEmbeddingError(
        "embedding_batch_mismatch",
        `Local embedding response is missing index ${slot}.`
      );
    }
    result.push(vec);
  }
  return Object.freeze(result);
}

export function normalizePassageTextForEmbeddingCache(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function computePassageEmbeddingCacheKey(input: PassageEmbeddingCacheKeyInput): string {
  validateEmbeddingProviderIdentity({ modelId: input.modelId, dimensions: input.dimensions });
  if (typeof input.extractionContentHash !== "string" || input.extractionContentHash.trim().length === 0) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Embedding cache key requires a non-empty extractionContentHash."
    );
  }
  if (!Number.isSafeInteger(input.passageIndex) || input.passageIndex < 0) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Embedding cache key requires a non-negative safe integer passageIndex."
    );
  }
  if (input.maxInputChars !== undefined) {
    const effectiveText = truncateEmbeddingInputText(input.text, input.maxInputChars);
    const normalizedEffectiveTextHash = createHash("sha256")
      .update(normalizePassageTextForEmbeddingCache(effectiveText), "utf8")
      .digest("hex");
    return createHash("sha256")
      .update(
        `${input.modelId.trim()}:${input.dimensions}:${EMBEDDING_INPUT_POLICY_VERSION}:${input.maxInputChars}:${input.extractionContentHash}:${input.passageIndex}:${normalizedEffectiveTextHash}`,
        "utf8"
      )
      .digest("hex");
  }
  const normalizedPassageTextHash = createHash("sha256")
    .update(normalizePassageTextForEmbeddingCache(input.text), "utf8")
    .digest("hex");
  return createHash("sha256")
    .update(
      `${input.modelId.trim()}:${input.dimensions}:${input.extractionContentHash}:${input.passageIndex}:${normalizedPassageTextHash}`,
      "utf8"
    )
    .digest("hex");
}

export class ContentAddressedEmbeddingCache {
  readonly cacheDir: string;
  private hitCount = 0;
  private missCount = 0;
  private writeCount = 0;
  private evictionCount = 0;

  constructor(cacheDir: string) {
    if (typeof cacheDir !== "string" || cacheDir.trim().length === 0) {
      throw new HelixEmbeddingError(
        "invalid_embedding_config",
        "Embedding cacheDir must be a non-empty directory path."
      );
    }
    this.cacheDir = path.resolve(cacheDir);
  }

  stats(): EmbeddingCacheStats {
    return Object.freeze({
      hits: this.hitCount,
      misses: this.missCount,
      writes: this.writeCount,
      evictions: this.evictionCount
    });
  }

  async get(cacheKey: string, expectedDimensions: number): Promise<Float32Array | undefined> {
    assertValidCacheKey(cacheKey);
    const filePath = this.entryPath(cacheKey);
    let raw: Buffer;
    try {
      raw = await readFile(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.missCount += 1;
        return undefined;
      }
      this.missCount += 1;
      return undefined;
    }
    const decoded = decodeCachedVector(raw, expectedDimensions);
    if (decoded === undefined) {
      this.missCount += 1;
      await unlink(filePath).catch(() => {});
      return undefined;
    }
    this.hitCount += 1;
    return decoded;
  }

  async set(cacheKey: string, vector: Float32Array | readonly number[]): Promise<void> {
    assertValidCacheKey(cacheKey);
    const dimensions = vector.length;
    const validated = validateEmbeddingVector(vector, dimensions);
    const filePath = this.entryPath(cacheKey);
    const shardDir = path.dirname(filePath);
    await mkdir(shardDir, { recursive: true });
    const encoded = encodeCachedVector(validated);
    const tempPath = path.join(shardDir, `.${cacheKey}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      await writeFile(tempPath, encoded);
      await rename(tempPath, filePath);
      this.writeCount += 1;
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  async delete(cacheKey: string): Promise<boolean> {
    assertValidCacheKey(cacheKey);
    const filePath = this.entryPath(cacheKey);
    try {
      await unlink(filePath);
      this.evictionCount += 1;
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  async deleteMany(cacheKeys: Iterable<string>): Promise<number> {
    let removed = 0;
    for (const key of cacheKeys) {
      if (await this.delete(key)) {
        removed += 1;
      }
    }
    return removed;
  }

  async clear(): Promise<void> {
    await rm(this.cacheDir, { recursive: true, force: true });
  }

  private entryPath(cacheKey: string): string {
    return path.join(this.cacheDir, cacheKey.slice(0, 2), `${cacheKey}.f32`);
  }
}

function assertValidCacheKey(cacheKey: string): void {
  if (typeof cacheKey !== "string" || !CACHE_KEY_HEX_PATTERN.test(cacheKey)) {
    throw new HelixEmbeddingError(
      "invalid_embedding_config",
      "Embedding cache key must be a 64-character lowercase hex SHA-256 digest."
    );
  }
}

function encodeCachedVector(vector: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(CACHE_HEADER_BYTES + vector.length * 4);
  CACHE_MAGIC.copy(buf, 0);
  buf.writeUInt32LE(CACHE_FORMAT_VERSION, 4);
  buf.writeUInt32LE(vector.length, 8);
  buf.writeUInt32LE(0, 12);
  for (let index = 0; index < vector.length; index += 1) {
    buf.writeFloatLE(vector[index]!, CACHE_HEADER_BYTES + index * 4);
  }
  return buf;
}

function decodeCachedVector(raw: Buffer, expectedDimensions: number): Float32Array | undefined {
  if (raw.length !== CACHE_HEADER_BYTES + expectedDimensions * 4) {
    return undefined;
  }
  if (!raw.subarray(0, 4).equals(CACHE_MAGIC)) {
    return undefined;
  }
  if (raw.readUInt32LE(4) !== CACHE_FORMAT_VERSION) {
    return undefined;
  }
  if (raw.readUInt32LE(8) !== expectedDimensions) {
    return undefined;
  }
  const values = new Float32Array(expectedDimensions);
  for (let index = 0; index < expectedDimensions; index += 1) {
    values[index] = raw.readFloatLE(CACHE_HEADER_BYTES + index * 4);
  }
  try {
    return validateEmbeddingVector(values, expectedDimensions);
  } catch {
    return undefined;
  }
}
