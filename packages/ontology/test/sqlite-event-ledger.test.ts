import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ConcurrencyConflictError, isConcurrencyConflict } from "../src/event-ledger.js";
import { ledgerWatermarkFromEvents } from "../src/helix-watermark.js";
import {
  guardedDecisionEventId,
  isImmutableStoredLedgerEvent,
  openReadOnlyEventLedger,
  SQLiteEventLedger
} from "../src/sqlite-event-ledger.js";
import { describeEventLedgerContract, evidenceEvent } from "./ledger-contract.test-helper.js";

const dirs: string[] = [];

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "cestus-ledger-"));
  dirs.push(dir);
  return join(dir, "ontology.db");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describeEventLedgerContract("SQLiteEventLedger", {
  createLedger: () => {
    const ledger = new SQLiteEventLedger(dbPath());
    return {
      ledger,
      cleanup: () => ledger.close()
    };
  }
});

describe("SQLiteEventLedger", () => {
  it("retains global ordinals and digest when review snapshots omit processing payloads", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    try {
      const first = await ledger.append(evidenceEvent("ev_first"));
      const processing = await ledger.append({
        type: "document.processing.state.changed",
        version: 1,
        streamId: "document_processing_inv_scope_test",
        context: first.context,
        payload: { invocationId: "inv_scope_test", state: "running", reason: "submission-started" }
      });
      const last = await ledger.append(evidenceEvent("ev_last"));
      const head = ledgerWatermarkFromEvents([first, processing, last]);
      await expect(ledger.readKnowledgeReviewSnapshot("knowledge-decision:review")).resolves.toEqual({
        ...head, entries: [{ ordinal: 0, event: first }, { ordinal: 2, event: last }]
      });
    } finally {
      ledger.close();
    }
  });

  it("validates the watermark prefix and returns only the ordered event tail", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    try {
      const first = await ledger.append(evidenceEvent("ev_prefix"));
      const second = await ledger.append(evidenceEvent("ev_tail"));
      const prefix = ledgerWatermarkFromEvents([first]);
      const head = ledgerWatermarkFromEvents([first, second]);
      await expect(ledger.readTail(prefix.revision, prefix)).resolves.toEqual({ ...head, events: [second] });
      await expect(ledger.readTail(head.revision, head)).resolves.toEqual({ ...head, events: [] });
      await expect(ledger.readProjectionDependencies(first.id, ["evidence.ingested"], ["ev_prefix", "ev_tail"]))
        .resolves.toEqual([{ ordinal: 0, event: first }]);
      await expect(ledger.readProjectionDependencies(second.id, ["evidence.ingested"], ["ev_tail"]))
        .resolves.toEqual([{ ordinal: 1, event: second }]);
      await expect(ledger.readProjectionDependencies(first.id, [], undefined, { eventIds: [first.id, second.id] }))
        .resolves.toEqual([{ ordinal: 0, event: first }]);
      await expect(ledger.readProjectionDependencies(second.id, ["evidence.ingested"], undefined, { latestOnly: true }))
        .resolves.toEqual([{ ordinal: 1, event: second }]);
      await expect(ledger.readTail(prefix.revision, { ...prefix, logDigest: head.logDigest }))
        .rejects.toThrow("does not match the ledger prefix");
    } finally {
      ledger.close();
    }
  });

  it("reads an existing ledger read-only without creating or rewriting it", async () => {
    const path = dbPath();
    const writer = new SQLiteEventLedger(path);
    const committed = await writer.append(evidenceEvent("ev_readonly"));
    writer.close();
    const before = readFileSync(path);

    const reader = openReadOnlyEventLedger(path);
    const events = await reader.readAll();
    reader.close();

    expect(events.map((event) => event.id)).toEqual([committed.id]);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(() => openReadOnlyEventLedger(join(dirname(path), "missing.sqlite"))).toThrow();
  });

  it.each(["second event", "decision receipt"])("rolls back the whole batch when SQLite interrupts the %s write", async (point) => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    const injection = new DatabaseSync(path);
    const target = point === "second event" ? "ontology_events" : "ontology_decisions";
    const condition = point === "second event" ? "WHEN NEW.stream_id = 'evidence_ev_interrupt_second'" : "";
    injection.exec(`CREATE TRIGGER interrupt_decision BEFORE INSERT ON ${target} ${condition}
      BEGIN SELECT RAISE(ABORT, 'injected transaction interruption'); END;`);
    const events = [evidenceEvent("ev_interrupt_first"), evidenceEvent("ev_interrupt_second")];
    const decision = { decisionId: "decision_interrupt", expectedGlobalEventCount: 0 };
    await expect(ledger.appendBatch(events, decision)).rejects.toThrow("injected transaction interruption");
    expect(await ledger.readAll()).toEqual([]);
    expect(injection.prepare("SELECT COUNT(*) AS n FROM ontology_decisions").get()).toEqual({ n: 0 });
    injection.exec("DROP TRIGGER interrupt_decision");
    injection.close();
    ledger.close();

    const reopened = new SQLiteEventLedger(path);
    const committed = await reopened.appendBatch(events, decision);
    expect(committed.map((event) => event.sequence)).toEqual([1, 1]);
    expect(await reopened.appendBatch(events, decision)).toEqual(committed);
    expect(await reopened.readAll()).toEqual(committed);
    reopened.close();
  });

  it("recovers without half a decision after the writer process exits immediately before COMMIT", async () => {
    const path = dbPath();
    const events = [evidenceEvent("ev_crash_first"), evidenceEvent("ev_crash_second")];
    const decision = { decisionId: "decision_process_crash", expectedGlobalEventCount: 0 };
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { SQLiteEventLedger } from ${JSON.stringify(new URL("../src/sqlite-event-ledger.ts", import.meta.url).href)};
      const ledger = new SQLiteEventLedger(process.argv[1]);
      const originalExec = ledger.db.exec.bind(ledger.db);
      ledger.db.exec = (statement) => {
        if (statement === "COMMIT") process.exit(71);
        return originalExec(statement);
      };
      await ledger.appendBatch(JSON.parse(process.argv[2]), JSON.parse(process.argv[3]));
    `, path, JSON.stringify(events), JSON.stringify(decision)], { encoding: "utf8", timeout: 10_000 });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(71);
    const recovered = new SQLiteEventLedger(path);
    expect(await recovered.readAll()).toEqual([]);
    const committed = await recovered.appendBatch(events, decision);
    expect(committed.map((event) => event.sequence)).toEqual([1, 1]);
    expect(await recovered.appendBatch(events, decision)).toEqual(committed);
    expect(await recovered.readAll()).toHaveLength(2);
    recovered.close();
  });

  it("recovers decision receipts and rejects competing connections at a stale revision", async () => {
    const path = dbPath();
    const first = new SQLiteEventLedger(path);
    const second = new SQLiteEventLedger(path);
    const events = [evidenceEvent("ev_restart_first"), evidenceEvent("ev_restart_second")];
    const decision = { decisionId: "decision_restart", expectedGlobalEventCount: 0 };
    const committed = await first.appendBatch(events, decision);
    await expect(second.appendBatch([evidenceEvent("ev_competitor")], {
      decisionId: "decision_competitor", expectedGlobalEventCount: 0
    })).rejects.toBeInstanceOf(ConcurrencyConflictError);
    first.close();
    second.close();
    const reopened = new SQLiteEventLedger(path);
    await reopened.append(evidenceEvent("ev_after_restart"));
    expect(await reopened.appendBatch(events, decision)).toEqual(committed);
    expect(await reopened.readAll()).toHaveLength(3);
    reopened.close();
  });

  it("rolls back a guarded append when its synchronous precommit guard fails", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    const guardFailure = new Error("mounted workspace is no longer current");

    await expect(ledger.appendWithPrecommitGuard(
      evidenceEvent("ev_sqlite_guarded_rollback"),
      { expectedGlobalEventCount: 0, expectedNextSequence: 1 },
      () => {
        throw guardFailure;
      }
    )).rejects.toBe(guardFailure);
    expect(await ledger.readAll()).toEqual([]);

    const committed = await ledger.append(evidenceEvent("ev_sqlite_guarded_rollback"), {
      expectedGlobalEventCount: 0,
      expectedNextSequence: 1
    });
    expect(committed.sequence).toBe(1);
    ledger.close();
  });

  it("rolls back all guarded batch events and their decision receipt when the guard fails", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    try {
      const events = [evidenceEvent("ev_guarded_batch_first"), evidenceEvent("ev_guarded_batch_second")];
      const options = { decisionId: "guarded_batch", expectedGlobalEventCount: 0 };
      const guardFailure = new Error("mounted workspace is no longer current");
      await expect(ledger.appendBatchWithPrecommitGuard(events, options, () => {
        throw guardFailure;
      })).rejects.toBe(guardFailure);
      expect(await ledger.readAll()).toEqual([]);

      const committed = await ledger.appendBatchWithPrecommitGuard(events, options, () => undefined);
      expect(committed).toHaveLength(2);
      await expect(ledger.appendBatchWithPrecommitGuard(events, options, () => {
        throw new Error("replay must not attempt a second commit");
      })).resolves.toEqual(committed);
      expect(await ledger.readAll()).toEqual(committed);
    } finally {
      ledger.close();
    }
  });

  it("replays a linked guarded decision after reopening without another write", async () => {
    const path = dbPath();
    const options = { decisionId: "linked_guarded_batch", expectedGlobalEventCount: 0 };
    const first = evidenceEvent("ev_linked_first");
    const second = evidenceEvent("ev_linked_second");
    const eventId = guardedDecisionEventId(options.decisionId, 0);
    const events = [first, { ...second, context: { ...second.context, causationId: eventId } }];
    const ledger = new SQLiteEventLedger(path);
    const stale = () => { throw new Error("stale mount"); };
    const committed = await (async () => {
      await expect(ledger.appendLinkedBatchWithPrecommitGuard(events, options, stale)).rejects.toThrow("stale mount");
      expect(await ledger.readAll()).toEqual([]);
      return await ledger.appendLinkedBatchWithPrecommitGuard(events, options, () => undefined);
    })().finally(() => ledger.close());
    expect(committed[0]?.id).toBe(eventId);
    expect(committed[1]?.context.causationId).toBe(eventId);
    const reopened = new SQLiteEventLedger(path);
    try {
      await expect(reopened.appendLinkedBatchWithPrecommitGuard(events, options, stale)).resolves.toEqual(committed);
      await expect(reopened.appendLinkedBatchWithPrecommitGuard([first], options, stale)).rejects.toThrow(
        "decision identity already has different content"
      );
      expect(await reopened.readAll()).toEqual(committed);
    } finally {
      reopened.close();
    }
  });

  it("commits a guarded append through the canonical event path after its guard succeeds", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    let guardCalls = 0;

    const committed = await ledger.appendWithPrecommitGuard(
      evidenceEvent("ev_sqlite_guarded_commit"),
      { expectedGlobalEventCount: 0, expectedNextSequence: 1 },
      () => {
        guardCalls += 1;
      }
    );

    expect(guardCalls).toBe(1);
    expect(await ledger.readAll()).toEqual([committed]);
    ledger.close();
  });

  it("throws a structured concurrency error while preserving the message", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    await ledger.append(evidenceEvent("ev_sqlite_conflict"));

    await expect(ledger.append(evidenceEvent("ev_sqlite_conflict"), { expectedNextSequence: 1 }))
      .rejects.toBeInstanceOf(ConcurrencyConflictError);
    await expect(ledger.append(evidenceEvent("ev_sqlite_conflict"), { expectedNextSequence: 1 }))
      .rejects.toThrow("Concurrency conflict");

    ledger.close();
  });

  it("normalizes BEGIN IMMEDIATE locked errors as structured concurrency conflicts", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    const db = (ledger as unknown as { db: { exec(statement: string): void } }).db;
    const originalExec = db.exec.bind(db);

    db.exec = (statement: string) => {
      if (statement === "BEGIN IMMEDIATE") {
        throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR" });
      }
      originalExec(statement);
    };

    try {
      await ledger.append(evidenceEvent("ev_sqlite_locked"));
      throw new Error("expected SQLite contention to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ConcurrencyConflictError);
      expect(isConcurrencyConflict(error)).toBe(true);
      expect((error as Error).message).toBe("Concurrency conflict for evidence_ev_sqlite_locked: SQLite database contention");
    } finally {
      ledger.close();
    }
  });

  it("persists and reopens committed events", async () => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    const committed = await ledger.append(evidenceEvent("ev_sqlite_001"));
    ledger.close();

    const reopened = new SQLiteEventLedger(path);
    const events = await reopened.readAll();
    reopened.close();

    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(committed.id);
    expect(events[0]?.sequence).toBe(1);
  });

  it("allocates the next stream sequence from the stored max sequence", async () => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    await ledger.append(evidenceEvent("ev_sqlite_002"));
    await ledger.append(evidenceEvent("ev_sqlite_002"));
    ledger.close();

    const db = new DatabaseSync(path);
    db.prepare("DELETE FROM ontology_events WHERE stream_id = ? AND stream_sequence = ?").run(
      "evidence_ev_sqlite_002",
      1
    );
    db.close();

    const reopened = new SQLiteEventLedger(path);
    const committed = await reopened.append(evidenceEvent("ev_sqlite_002"));
    reopened.close();

    expect(committed.sequence).toBe(3);
  });

  it("rejects invalid persisted payloads at read time", async () => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    const committed = await ledger.append(evidenceEvent("ev_sqlite_003"));
    ledger.close();

    const db = new DatabaseSync(path);
    db.prepare("UPDATE ontology_events SET payload_json = ? WHERE id = ?").run(
      JSON.stringify({ evidenceId: "not-valid" }),
      committed.id
    );
    db.close();

    const reopened = new SQLiteEventLedger(path);
    await expect(reopened.readAll()).rejects.toThrow(`Stored knowledge event ${committed.id} is invalid`);
    reopened.close();
  });

  it("keeps stream sequence uniqueness at the SQLite constraint layer", async () => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    const committed = await ledger.append(evidenceEvent("ev_sqlite_004"));
    ledger.close();

    const db = new DatabaseSync(path);

    expect(() => {
      db.prepare(`
        INSERT INTO ontology_events (id, type, version, stream_id, stream_sequence, context_json, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        "evt_direct_duplicate_sequence",
        committed.type,
        committed.version,
        committed.streamId,
        committed.sequence,
        JSON.stringify(committed.context),
        JSON.stringify(committed.payload)
      );
    }).toThrow(/constraint/i);

    db.close();
  });

  it("blocks interleaved SQLite writers from slipping past expected global event count guards", async () => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    await ledger.append(evidenceEvent("ev_sqlite_005a"));

    const otherDb = new DatabaseSync(path);
    const originalNextSequence = (
      ledger as unknown as { nextSequence: (streamId: string) => number }
    ).nextSequence.bind(ledger);
    let interleavedOutcome: "blocked" | "committed" | undefined;

    (ledger as unknown as { nextSequence: (streamId: string) => number }).nextSequence = (streamId: string) => {
      try {
        const interleaved = evidenceEvent("ev_sqlite_005b");
        otherDb
          .prepare(`
            INSERT INTO ontology_events (id, type, version, stream_id, stream_sequence, context_json, payload_json)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            "evt_interleaved_global_count_guard",
            interleaved.type,
            interleaved.version,
            interleaved.streamId,
            1,
            JSON.stringify(interleaved.context),
            JSON.stringify(interleaved.payload)
          );
        interleavedOutcome = "committed";
      } catch {
        interleavedOutcome = "blocked";
      }

      return originalNextSequence(streamId);
    };

    const committed = await ledger.append(evidenceEvent("ev_sqlite_005c"), {
      expectedGlobalEventCount: 1
    });

    const allEvents = await ledger.readAll();

    expect(committed.sequence).toBe(1);
    expect(interleavedOutcome).toBe("blocked");
    expect(allEvents.map((event) => event.payload)).toEqual([
      expect.objectContaining({ evidenceId: "ev_sqlite_005a" }),
      expect.objectContaining({ evidenceId: "ev_sqlite_005c" })
    ]);

    otherDb.close();
    ledger.close();
  });

  it("reuses validated events across reads of a large synthetic ledger and revalidates only changed rows", async () => {
    const path = dbPath();
    const ledger = new SQLiteEventLedger(path);
    const otherDb = new DatabaseSync(path);
    try {
      for (let index = 0; index < 500; index += 1) {
        await ledger.append(evidenceEvent(`ev_sqlite_cache_${index}`));
      }
      const first = await ledger.readAll();
      const second = await ledger.readAll();
      expect(second).toHaveLength(500);
      expect(second).not.toBe(first);
      expect(second.every((event, index) => event === first[index])).toBe(true);
      expect(second.every((event) => isImmutableStoredLedgerEvent(event) && Object.isFrozen(event) &&
        Object.isFrozen(event.payload) && Object.isFrozen(event.context))).toBe(true);
      expect(() => {
        (second[0]!.payload as { sizeBytes: number }).sizeBytes = 1;
      }).toThrow(TypeError);

      const appended = await ledger.append(evidenceEvent("ev_sqlite_cache_appended"));
      const third = await ledger.readAll();
      expect(third).toHaveLength(501);
      expect(third.slice(0, 500).every((event, index) => event === first[index])).toBe(true);
      expect(third[500]?.id).toBe(appended.id);

      const changed = first[7]!;
      otherDb.prepare("UPDATE ontology_events SET payload_json = ? WHERE id = ?").run(
        JSON.stringify({ ...changed.payload, sizeBytes: 4_096 }),
        changed.id
      );
      const afterChange = await ledger.readAll();
      expect(afterChange[7]).not.toBe(changed);
      expect(afterChange[7]?.payload).toMatchObject({ sizeBytes: 4_096 });
      expect(afterChange.every((event, index) => index === 7 || event === third[index])).toBe(true);

      otherDb.prepare("UPDATE ontology_events SET payload_json = ? WHERE id = ?").run(
        JSON.stringify({ evidenceId: "not-valid" }),
        changed.id
      );
      await expect(ledger.readAll()).rejects.toThrow(`Stored knowledge event ${changed.id} is invalid`);
      await expect(ledger.readStream(changed.streamId)).rejects.toThrow(`Stored knowledge event ${changed.id} is invalid`);

      otherDb.prepare("UPDATE ontology_events SET payload_json = ? WHERE id = ?").run(
        JSON.stringify(changed.payload),
        changed.id
      );
      otherDb.prepare("DELETE FROM ontology_events WHERE id = ?").run(first[3]!.id);
      const afterDelete = await ledger.readAll();
      expect(afterDelete).toHaveLength(500);
      expect(afterDelete.map((event) => event.id)).not.toContain(first[3]!.id);
      expect(afterDelete[6]?.payload).toEqual(changed.payload);
    } finally {
      otherDb.close();
      ledger.close();
    }
  }, 30_000);

  it("keeps stream reads as mutable copies that cannot alter later reads", async () => {
    const ledger = new SQLiteEventLedger(dbPath());
    try {
      const committed = await ledger.append(evidenceEvent("ev_sqlite_stream_copy"));
      await ledger.readAll();
      const [streamed] = await ledger.readStream(committed.streamId);
      expect(isImmutableStoredLedgerEvent(streamed)).toBe(false);
      (streamed!.payload as { sizeBytes: number }).sizeBytes = 1;
      const [reread] = await ledger.readAll();
      expect(reread?.payload).toMatchObject({ sizeBytes: 128 });
    } finally {
      ledger.close();
    }
  });
});
