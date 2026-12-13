import { createHash, randomUUID } from "node:crypto";
import {
  validateKnowledgeEvent,
  type AppendableKnowledgeEvent,
  type KnowledgeEvent,
  type KnowledgeEventType
} from "./contracts.js";

export type { AppendableKnowledgeEvent } from "./contracts.js";

export interface AppendOptions {
  expectedNextSequence?: number;
  expectedGlobalEventCount?: number;
}

export interface AppendBatchOptions {
  decisionId: string;
  decisionScope?: string;
  expectedGlobalEventCount: number;
  /** Expected next sequence before this decision, for each guarded stream. */
  expectedNextSequences?: Record<string, number>;
}

/** Validate bounds and fingerprint canonical JSON, independent of object-key order. */
export function prepareAppendBatch(events: AppendableKnowledgeEvent[], options: AppendBatchOptions): {
  events: AppendableKnowledgeEvent[];
  fingerprint: string;
  receiptKey: string;
} {
  if (!Array.isArray(events) || events.length < 1 || events.length > 160 ||
    !options || typeof options.decisionId !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(options.decisionId) ||
    !Number.isSafeInteger(options.expectedGlobalEventCount) || options.expectedGlobalEventCount < 0) {
    throw new Error("Invalid batch: require 1–160 events, a stable decision identity, and a nonnegative revision.");
  }
  if (options.expectedNextSequences !== undefined &&
    (options.expectedNextSequences === null || typeof options.expectedNextSequences !== "object" ||
      Array.isArray(options.expectedNextSequences) || Object.keys(options.expectedNextSequences).length > 100 ||
      Object.entries(options.expectedNextSequences).some(([stream, sequence]) =>
        !stream || !Number.isSafeInteger(sequence) || sequence < 1))) {
    throw new Error("Invalid batch: stream preconditions must be positive integer sequences.");
  }
  if (options.decisionScope !== undefined &&
    (typeof options.decisionScope !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(options.decisionScope))) {
    throw new Error("Invalid batch: decision scope must be a stable identity.");
  }
  const snapshot = cloneSnapshot(events);
  const serialized = JSON.stringify(snapshot, (_key, value: unknown) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
    }
    return value;
  });
  if (Buffer.byteLength(serialized, "utf8") > 2 * 1024 * 1024) {
    throw new Error("Invalid batch: serialized events exceed 2 MiB.");
  }
  return {
    events: snapshot,
    fingerprint: createHash("sha256").update(serialized).digest("hex"),
    receiptKey: options.decisionScope === undefined ? options.decisionId : `${options.decisionScope}/${options.decisionId}`
  };
}

export interface EventLedger {
  append(event: AppendableKnowledgeEvent, options?: AppendOptions): Promise<KnowledgeEvent>;
  /** Retry with identical event content returns the original committed decision. */
  appendBatch?(events: AppendableKnowledgeEvent[], options: AppendBatchOptions): Promise<KnowledgeEvent[]>;
  readStream(streamId: string): Promise<KnowledgeEvent[]>;
  readAll(): Promise<KnowledgeEvent[]>;
  readKnowledgeReviewSnapshot?(decisionStream: string): Promise<KnowledgeReviewSnapshot>;
  readTail?(revision: number, expectedPrefix: { lastEventId: string; logDigest: string }): Promise<LedgerTail>;
  readProjectionDependencies?(
    throughEventId: string, types: readonly KnowledgeEventType[], references?: readonly string[],
    options?: { readonly eventIds?: readonly string[]; readonly latestOnly?: boolean }
  ): Promise<IndexedKnowledgeEvent[]>;
}

export interface IndexedKnowledgeEvent {
  readonly ordinal: number;
  readonly event: KnowledgeEvent;
}

function containsReference(payload: unknown, refs: ReadonlySet<string>): boolean {
  if (typeof payload === "string") return refs.has(payload);
  return payload !== null && typeof payload === "object" &&
    Object.values(payload).some(value => containsReference(value, refs));
}

interface LedgerDigest { lastEventId: string; logDigest: `sha256:${string}` }
export interface KnowledgeReviewSnapshot extends LedgerDigest {
  readonly revision: number;
  readonly entries: readonly IndexedKnowledgeEvent[];
}

export interface LedgerTail extends LedgerDigest {
  events: KnowledgeEvent[];
  revision: number;
}

export function readLedgerTail(
  ids: Iterable<string>, revision: number, expected: { lastEventId: string; logDigest: string }, events: KnowledgeEvent[]
): LedgerTail {
  const digest = createHash("sha256");
  let count = 0;
  let lastEventId = "empty";
  for (const id of ids) {
    if (count++) digest.update("\n");
    digest.update(id);
    lastEventId = id;
  }
  if (count !== revision || expected.lastEventId !== lastEventId ||
      expected.logDigest !== `sha256:${digest.copy().digest("hex")}`)
    throw new ConcurrencyConflictError("Stored projection watermark does not match the ledger prefix.");
  for (const event of events) {
    if (count++) digest.update("\n");
    digest.update(event.id);
    lastEventId = event.id;
  }
  return { events, revision: count, lastEventId, logDigest: `sha256:${digest.digest("hex")}` };
}

/** Restricted adapters may intentionally omit atomic write authority. */
export interface AtomicEventLedger extends EventLedger {
  appendBatch(events: AppendableKnowledgeEvent[], options: AppendBatchOptions): Promise<KnowledgeEvent[]>;
}
export function hasAtomicAppendBatch(ledger: EventLedger): ledger is AtomicEventLedger {
  return typeof ledger.appendBatch === "function";
}

export class ConcurrencyConflictError extends Error {
  readonly code = "CONCURRENCY_CONFLICT" as const;

  constructor(message: string) {
    super(message);
    this.name = "ConcurrencyConflictError";
  }
}

export function isConcurrencyConflict(error: unknown): error is ConcurrencyConflictError {
  return error instanceof ConcurrencyConflictError;
}

function cloneSnapshot<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryEventLedger implements AtomicEventLedger {
  private readonly events: KnowledgeEvent[] = [];
  private readonly decisions = new Map<string, { fingerprint: string; events: KnowledgeEvent[] }>();

  async appendBatch(events: AppendableKnowledgeEvent[], options: AppendBatchOptions): Promise<KnowledgeEvent[]> {
    const prepared = prepareAppendBatch(events, options);
    const receipt = this.decisions.get(prepared.receiptKey);
    if (receipt) {
      if (receipt.fingerprint !== prepared.fingerprint) {
        throw new ConcurrencyConflictError("Concurrency conflict: decision identity already has different content.");
      }
      return cloneSnapshot(receipt.events);
    }
    if (options.expectedGlobalEventCount !== this.events.length) {
      throw new ConcurrencyConflictError("Concurrency conflict: batch global revision is stale.");
    }
    const sequences = new Map<string, number>();
    for (const stored of this.events) sequences.set(stored.streamId, stored.sequence + 1);
    for (const [stream, expected] of Object.entries(options.expectedNextSequences ?? {})) {
      if ((sequences.get(stream) ?? 1) !== expected) {
        throw new ConcurrencyConflictError("Concurrency conflict: batch stream revision is stale.");
      }
    }
    const committed = prepared.events.map((event) => {
      const sequence = sequences.get(event.streamId) ?? 1;
      const result = validateKnowledgeEvent({ ...event, id: `evt_${randomUUID().replaceAll("-", "")}`, sequence });
      if (!result.success) throw new Error(`Invalid knowledge event: ${result.error.message}`);
      sequences.set(event.streamId, sequence + 1);
      return cloneSnapshot(result.data);
    });
    // No await or externally supplied callback between preparation and commit.
    this.events.push(...committed);
    this.decisions.set(prepared.receiptKey, { fingerprint: prepared.fingerprint, events: committed });
    return cloneSnapshot(committed);
  }

  async append(event: AppendableKnowledgeEvent, options: AppendOptions = {}): Promise<KnowledgeEvent> {
    const globalEventCount = this.events.length;
    const nextSequence = this.events.filter((stored) => stored.streamId === event.streamId).length + 1;

    if (options.expectedGlobalEventCount !== undefined && options.expectedGlobalEventCount !== globalEventCount) {
      throw new ConcurrencyConflictError(
        `Concurrency conflict for ${event.streamId}: expected global event count ${options.expectedGlobalEventCount}, current global event count ${globalEventCount}`
      );
    }

    if (options.expectedNextSequence !== undefined && options.expectedNextSequence !== nextSequence) {
      throw new ConcurrencyConflictError(
        `Concurrency conflict for ${event.streamId}: expected sequence ${options.expectedNextSequence}, next sequence ${nextSequence}`
      );
    }

    const candidate = {
      ...cloneSnapshot(event),
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      sequence: nextSequence
    };
    const result = validateKnowledgeEvent(candidate);

    if (!result.success) {
      throw new Error(`Invalid knowledge event: ${result.error.message}`);
    }

    const committed = cloneSnapshot(result.data);
    this.events.push(committed);
    return cloneSnapshot(committed);
  }

  async readStream(streamId: string): Promise<KnowledgeEvent[]> {
    return this.events
      .filter((event) => event.streamId === streamId)
      .map((event) => cloneSnapshot(event));
  }

  async readAll(): Promise<KnowledgeEvent[]> {
    return this.events.map((event) => cloneSnapshot(event));
  }

  async readTail(revision: number, expectedPrefix: { lastEventId: string; logDigest: string }): Promise<LedgerTail> {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid ledger revision.");
    const events = this.events;
    return readLedgerTail((function* () {
      for (let i = 0; i < Math.min(revision, events.length); i++) yield events[i]!.id;
    })(), revision, expectedPrefix, cloneSnapshot(events.slice(revision)));
  }

  async readProjectionDependencies(
    throughEventId: string, types: readonly KnowledgeEventType[], references?: readonly string[],
    options?: { readonly eventIds?: readonly string[]; readonly latestOnly?: boolean }
  ): Promise<IndexedKnowledgeEvent[]> {
    const boundary = this.events.findIndex(event => event.id === throughEventId);
    if (boundary < 0) throw new ConcurrencyConflictError("Projection dependency boundary is missing.");
    const selectedTypes = new Set(types);
    const refs = references && new Set(references);
    const ids = new Set(options?.eventIds);
    const matches = (event: KnowledgeEvent) => ids.has(event.id) ||
      (selectedTypes.has(event.type) && (!refs || containsReference(event.payload, refs)));
    if (options?.latestOnly) {
      for (let ordinal = boundary; ordinal >= 0; ordinal--) {
        const event = this.events[ordinal]!;
        if (matches(event)) return [{ ordinal, event: cloneSnapshot(event) }];
      }
      return [];
    }
    return this.events.flatMap((event, ordinal) =>
      ordinal <= boundary && matches(event)
        ? [{ ordinal, event: cloneSnapshot(event) }] : []);
  }
}
