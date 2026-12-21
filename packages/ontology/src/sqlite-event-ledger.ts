import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateKnowledgeEvent, type KnowledgeEvent, type KnowledgeEventType } from "./contracts.js";
import {
  ConcurrencyConflictError,
  prepareAppendBatch,
  readLedgerTail,
  type AppendBatchOptions,
  type AppendableKnowledgeEvent,
  type AppendOptions,
  type EventLedger,
  type IndexedKnowledgeEvent,
  type KnowledgeReviewSnapshot,
  type LedgerTail
} from "./event-ledger.js";

type ResidentApprovalDraft = Omit<AppendableKnowledgeEvent<"agent.resident-domain.human-approved.v1">, "payload"> & {
  readonly payload: Omit<AppendableKnowledgeEvent<"agent.resident-domain.human-approved.v1">["payload"], "decisionEventId">;
};
type GuardedAppendEvent = AppendableKnowledgeEvent | ResidentApprovalDraft;

export interface PrecommitGuardedEventLedger extends EventLedger {
  appendWithPrecommitGuard(
    event: GuardedAppendEvent,
    options: AppendOptions,
    guard: () => void
  ): Promise<KnowledgeEvent>;
}

export function hasPrecommitGuardedAppend(
  ledger: EventLedger
): ledger is PrecommitGuardedEventLedger {
  return typeof (ledger as Partial<PrecommitGuardedEventLedger>).appendWithPrecommitGuard === "function";
}

interface StoredEventRow {
  id: string;
  type: string;
  version: number;
  stream_id: string;
  stream_sequence: number;
  context_json: string;
  payload_json: string;
}

interface ValidatedStoredEvent {
  readonly row: StoredEventRow;
  readonly event: KnowledgeEvent;
}

function cloneSnapshot<T>(value: T): T {
  return structuredClone(value);
}

function sameStoredEventRow(left: StoredEventRow, right: StoredEventRow): boolean {
  return left.id === right.id &&
    left.type === right.type &&
    left.version === right.version &&
    left.stream_id === right.stream_id &&
    left.stream_sequence === right.stream_sequence &&
    left.context_json === right.context_json &&
    left.payload_json === right.payload_json;
}

function storedEventRowSnapshot(row: StoredEventRow): StoredEventRow {
  return Object.freeze({
    id: row.id,
    type: row.type,
    version: row.version,
    stream_id: row.stream_id,
    stream_sequence: row.stream_sequence,
    context_json: row.context_json,
    payload_json: row.payload_json
  });
}

const immutableStoredEvents = new WeakSet<object>();

export function isImmutableStoredLedgerEvent(value: unknown): boolean {
  return value !== null && typeof value === "object" && immutableStoredEvents.has(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertSynchronousPrecommitGuard(guard: (() => void) | undefined): void {
  if (guard !== undefined && guard() !== undefined) {
    throw new Error("SQLite event precommit guard must complete synchronously.");
  }
}

export function guardedDecisionEventId(decisionId: string, ordinal: number): string {
  return `evt_${createHash("sha256").update("guarded-ontology-decision.v1\n").update(decisionId).update("\n")
    .update(String(ordinal)).digest("hex")}`;
}

function eventId(): string {
  return `evt_${randomUUID().replaceAll("-", "")}`;
}

export interface ReadOnlyEventLedger {
  readAll(): Promise<KnowledgeEvent[]>;
  close(): void;
}

export function openReadOnlyEventLedger(dbPath: string): ReadOnlyEventLedger {
  return new SQLiteEventLedger(dbPath, { readOnly: true });
}

export class SQLiteEventLedger implements PrecommitGuardedEventLedger {
  private readonly db: DatabaseSync;
  private validatedEvents = new Map<string, ValidatedStoredEvent>();

  constructor(dbPath: string, options?: { readonly readOnly?: boolean }) {
    if (options?.readOnly === true) {
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      return;
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ontology_events (
        global_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        version INTEGER NOT NULL,
        stream_id TEXT NOT NULL,
        stream_sequence INTEGER NOT NULL,
        context_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        committed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(stream_id, stream_sequence)
      );
      CREATE TABLE IF NOT EXISTS ontology_decisions (
        decision_id TEXT PRIMARY KEY,
        content_fingerprint TEXT NOT NULL,
        event_ids_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ontology_events_type_sequence ON ontology_events(type, global_sequence);
    `);
  }

  async appendBatch(events: AppendableKnowledgeEvent[], options: AppendBatchOptions): Promise<KnowledgeEvent[]> {
    return await this.appendBatchInTransaction(events, options);
  }

  async appendBatchWithPrecommitGuard(
    events: AppendableKnowledgeEvent[],
    options: AppendBatchOptions,
    guard: () => void
  ): Promise<KnowledgeEvent[]> {
    return await this.appendBatchInTransaction(events, options, guard);
  }

  async appendLinkedBatchWithPrecommitGuard(
    events: AppendableKnowledgeEvent[],
    options: AppendBatchOptions,
    guard: () => void
  ): Promise<KnowledgeEvent[]> {
    return await this.appendBatchInTransaction(events, options, guard, true);
  }

  private async appendBatchInTransaction(
    events: AppendableKnowledgeEvent[],
    options: AppendBatchOptions,
    precommitGuard?: () => void,
    linked = false
  ): Promise<KnowledgeEvent[]> {
    const prepared = prepareAppendBatch(events, options);
    const fingerprint = linked ? `linked:${prepared.fingerprint}` : prepared.fingerprint;
    let transactionOpen = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;
      const receipt = this.db.prepare(
        "SELECT content_fingerprint, event_ids_json FROM ontology_decisions WHERE decision_id = ?"
      ).get(prepared.receiptKey) as { content_fingerprint: string; event_ids_json: string } | undefined;
      if (receipt) {
        if (receipt.content_fingerprint !== fingerprint) {
          throw new ConcurrencyConflictError("Concurrency conflict: decision identity already has different content.");
        }
        const ids: unknown = JSON.parse(receipt.event_ids_json);
        if (!Array.isArray(ids) || ids.length !== prepared.events.length || ids.some((id) => typeof id !== "string")) {
          throw new Error("Invalid stored decision receipt.");
        }
        const result = ids.map((id: string) => {
          const row = this.db.prepare(`SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json
            FROM ontology_events WHERE id = ?`).get(id) as StoredEventRow | undefined;
          if (!row) throw new Error("Stored decision is missing an event.");
          return this.eventFromRow(row);
        });
        this.db.exec("COMMIT");
        transactionOpen = false;
        return result;
      }
      if (options.expectedGlobalEventCount !== this.globalEventCount()) {
        throw new ConcurrencyConflictError("Concurrency conflict: batch global revision is stale.");
      }
      for (const [stream, expected] of Object.entries(options.expectedNextSequences ?? {})) {
        if (this.nextSequence(stream) !== expected) {
          throw new ConcurrencyConflictError("Concurrency conflict: batch stream revision is stale.");
        }
      }
      const committed = prepared.events.map((event, ordinal) => {
        const id = linked ? guardedDecisionEventId(prepared.receiptKey, ordinal) : eventId();
        const result = validateKnowledgeEvent({ ...event, id, sequence: this.nextSequence(event.streamId) });
        if (!result.success) throw new Error(`Invalid knowledge event: ${result.error.message}`);
        const stored = cloneSnapshot(result.data);
        this.db.prepare(`INSERT INTO ontology_events
          (id, type, version, stream_id, stream_sequence, context_json, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(stored.id, stored.type, stored.version, stored.streamId,
          stored.sequence, JSON.stringify(stored.context), JSON.stringify(stored.payload));
        return stored;
      });
      this.db.prepare(`INSERT INTO ontology_decisions (decision_id, content_fingerprint, event_ids_json)
        VALUES (?, ?, ?)`).run(prepared.receiptKey, fingerprint, JSON.stringify(committed.map((event) => event.id)));
      assertSynchronousPrecommitGuard(precommitGuard);
      this.db.exec("COMMIT");
      transactionOpen = false;
      return cloneSnapshot(committed);
    } catch (error) {
      if (transactionOpen) this.rollbackTransaction();
      if (this.isContentionError(error) || this.isConstraintError(error)) {
        throw new ConcurrencyConflictError("Concurrency conflict: SQLite batch contention.");
      }
      throw error;
    }
  }

  async append(event: AppendableKnowledgeEvent, options: AppendOptions = {}): Promise<KnowledgeEvent> {
    return await this.appendInTransaction(event, options);
  }

  async appendWithPrecommitGuard(
    event: GuardedAppendEvent,
    options: AppendOptions,
    guard: () => void
  ): Promise<KnowledgeEvent> {
    return await this.appendInTransaction(event, options, guard);
  }

  private async appendInTransaction(
    event: GuardedAppendEvent,
    options: AppendOptions,
    precommitGuard?: (() => void) | undefined
  ): Promise<KnowledgeEvent> {
    let transactionOpen = false;

    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionOpen = true;

      const globalEventCount = this.globalEventCount();
      const nextSequence = this.nextSequence(event.streamId);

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

      const draft = cloneSnapshot(event);
      const id = eventId();
      const candidate = {
        ...draft,
        id,
        sequence: nextSequence,
        ...(precommitGuard !== undefined && draft.type === "agent.resident-domain.human-approved.v1"
          ? { payload: { ...draft.payload, decisionEventId: id } }
          : {})
      };
      const result = validateKnowledgeEvent(candidate);

      if (!result.success) {
        throw new Error(`Invalid knowledge event: ${result.error.message}`);
      }

      const committed = cloneSnapshot(result.data);

      try {
        this.db
          .prepare(`
            INSERT INTO ontology_events (id, type, version, stream_id, stream_sequence, context_json, payload_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            committed.id,
            committed.type,
            committed.version,
            committed.streamId,
            committed.sequence,
            JSON.stringify(committed.context),
            JSON.stringify(committed.payload)
          );
      } catch (error) {
        if (this.isConstraintError(error)) {
          throw new ConcurrencyConflictError(
            `Concurrency conflict for ${event.streamId}: sequence ${nextSequence} already exists`
          );
        }
        throw error;
      }

      assertSynchronousPrecommitGuard(precommitGuard);

      this.db.exec("COMMIT");
      transactionOpen = false;

      return cloneSnapshot(committed);
    } catch (error) {
      if (transactionOpen) {
        this.rollbackTransaction();
      }
      if (this.isContentionError(error)) {
        throw new ConcurrencyConflictError(`Concurrency conflict for ${event.streamId}: SQLite database contention`);
      }
      throw error;
    }
  }

  async readStream(streamId: string): Promise<KnowledgeEvent[]> {
    const rows = this.db
      .prepare(`
        SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json
        FROM ontology_events
        WHERE stream_id = ?
        ORDER BY stream_sequence ASC
      `)
      .all(streamId) as unknown as StoredEventRow[];

    return rows.map((row) => this.eventFromRow(row));
  }

  async readAll(): Promise<KnowledgeEvent[]> {
    const rows = this.db
      .prepare(`
        SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json
        FROM ontology_events
        ORDER BY global_sequence ASC
      `)
      .all() as unknown as StoredEventRow[];

    const validated = new Map<string, ValidatedStoredEvent>();
    const events = rows.map((row) => {
      const entry = this.validatedStoredEvent(row);
      validated.set(row.id, entry);
      return entry.event;
    });
    this.validatedEvents = validated;
    return events;
  }

  async readKnowledgeReviewSnapshot(decisionStream: string): Promise<KnowledgeReviewSnapshot> {
    this.db.exec("BEGIN");
    try {
      const ids = this.db.prepare("SELECT id FROM ontology_events ORDER BY global_sequence ASC");
      let lastEventId = "empty";
      const digest = createHash("sha256");
      const ordinals = new Map<string, number>();
      for (const row of ids.iterate()) {
        if (ordinals.size) digest.update("\n");
        lastEventId = String(row.id);
        digest.update(lastEventId);
        ordinals.set(lastEventId, ordinals.size);
      }
      const rows = this.db.prepare(`
        SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json
        FROM ontology_events
        WHERE type NOT IN ('document.processing.previewed', 'document.processing.approved', 'document.processing.state.changed')
          OR stream_id = ?
        ORDER BY global_sequence ASC
      `).all(decisionStream) as unknown as StoredEventRow[];
      const entries = rows.map(row => ({ ordinal: ordinals.get(row.id)!, event: this.eventFromRow(row) }));
      this.db.exec("COMMIT");
      return { revision: ordinals.size, lastEventId, logDigest: `sha256:${digest.digest("hex")}`, entries };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async readTail(revision: number, expectedPrefix: { lastEventId: string; logDigest: string }): Promise<LedgerTail> {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid ledger revision.");
    this.db.exec("BEGIN");
    try {
      const boundary = revision === 0 ? undefined : this.db.prepare(
        "SELECT global_sequence FROM ontology_events ORDER BY global_sequence LIMIT 1 OFFSET ?"
      ).get(revision - 1);
      const sequence = boundary?.global_sequence ?? 0;
      if (typeof sequence !== "number") throw new Error("Invalid ledger sequence.");
      const prefix = this.db.prepare("SELECT id FROM ontology_events WHERE global_sequence <= ? ORDER BY global_sequence");
      const rows = this.db.prepare(`
        SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json
        FROM ontology_events WHERE global_sequence > ? ORDER BY global_sequence
      `).all(sequence) as unknown as StoredEventRow[];
      const tail = readLedgerTail((function* () {
        for (const row of prefix.iterate(sequence)) yield String(row.id);
      })(), revision, expectedPrefix, rows.map(row => this.eventFromRow(row)));
      this.db.exec("COMMIT");
      return tail;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async readProjectionDependencies(
    throughEventId: string, types: readonly KnowledgeEventType[], references?: readonly string[],
    options?: { readonly eventIds?: readonly string[]; readonly latestOnly?: boolean }
  ): Promise<IndexedKnowledgeEvent[]> {
    const boundary = this.db.prepare("SELECT global_sequence FROM ontology_events WHERE id = ?").get(throughEventId);
    if (typeof boundary?.global_sequence !== "number") throw new ConcurrencyConflictError("Projection dependency boundary is missing.");
    const rows = this.db.prepare(`
      SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json, global_sequence
      FROM ontology_events AS event
      WHERE global_sequence <= ? AND ((type IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM json_tree(event.payload_json) AS ref
          WHERE ref.type = 'text' AND ref.atom IN (SELECT value FROM json_each(?))
        ))) OR id IN (SELECT value FROM json_each(?)))
      ORDER BY global_sequence ${options?.latestOnly ? "DESC LIMIT 1" : "ASC"}
    `).all(boundary.global_sequence, JSON.stringify(types), references ? JSON.stringify(references) : null,
      references ? JSON.stringify(references) : null, JSON.stringify(options?.eventIds ?? [])) as unknown as Array<StoredEventRow & { global_sequence: number }>;
    return rows.map(row => ({ ordinal: row.global_sequence - 1, event: this.eventFromRow(row) }));
  }

  close(): void {
    this.db.close();
  }

  private nextSequence(streamId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(stream_sequence), 0) + 1 AS next_sequence FROM ontology_events WHERE stream_id = ?")
      .get(streamId) as { next_sequence: number | bigint } | undefined;

    return Number(row?.next_sequence ?? 1);
  }

  private globalEventCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS event_count FROM ontology_events")
      .get() as { event_count: number | bigint } | undefined;

    return Number(row?.event_count ?? 0);
  }

  private eventFromRow(row: StoredEventRow): KnowledgeEvent {
    return cloneSnapshot(this.validatedStoredEvent(row).event);
  }

  private validatedStoredEvent(row: StoredEventRow): ValidatedStoredEvent {
    const cached = this.validatedEvents.get(row.id);
    if (cached !== undefined && sameStoredEventRow(cached.row, row)) return cached;
    const entry = Object.freeze({ row: storedEventRowSnapshot(row), event: this.validateStoredRow(row) });
    this.validatedEvents.set(row.id, entry);
    return entry;
  }

  private validateStoredRow(row: StoredEventRow): KnowledgeEvent {
    let context: unknown;
    let payload: unknown;

    try {
      context = JSON.parse(row.context_json);
      payload = JSON.parse(row.payload_json);
    } catch (error) {
      throw new Error(`Stored knowledge event ${row.id} is invalid JSON: ${(error as Error).message}`);
    }

    const result = validateKnowledgeEvent({
      id: row.id,
      type: row.type,
      version: row.version,
      streamId: row.stream_id,
      sequence: row.stream_sequence,
      context,
      payload
    });

    if (!result.success) {
      throw new Error(`Stored knowledge event ${row.id} is invalid: ${result.error.message}`);
    }

    const event = deepFreeze(cloneSnapshot(result.data));
    immutableStoredEvents.add(event);
    return event;
  }

  private isConstraintError(error: unknown): boolean {
    return (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR" &&
      error.message.includes("constraint")
    );
  }

  private isContentionError(error: unknown): boolean {
    return error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR" &&
      /database is (?:busy|locked)|SQLITE_(?:BUSY|LOCKED)/i.test(error.message);
  }

  private rollbackTransaction(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failures while preserving the original append error.
    }
  }
}
