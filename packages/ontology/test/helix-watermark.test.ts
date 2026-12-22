import { HelixError, type ReadBatch } from "@helix-db/helix-db";
import { describe, expect, it } from "vitest";
import {
  HelixClientError,
  HelixWatermarkReadError,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  sha256ContentHash,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { readHelixPassageTexts } from "../src/helix-text-query.js";
import {
  HelixProjectionLagError,
  assertHelixWatermarkCurrent,
  helixWatermarkIsCurrent,
  ledgerLogDigest,
  ledgerWatermarkFromEvents,
  readHelixWatermark
} from "../src/helix-watermark.js";

const events = [{ id: "evt_one" }, { id: "evt_two" }] as const;

describe("helix watermark", () => {
  it("matches the workspace predicate and refuses a stale projection", () => {
    const ledger = ledgerWatermarkFromEvents(events);
    expect(ledger.revision).toBe(2);
    expect(ledger.lastEventId).toBe("evt_two");
    expect(ledger.logDigest).toBe(ledgerLogDigest(events));

    const current = {
      revision: 2,
      lastAuthorityId: "evt_two",
      logDigest: ledger.logDigest
    };
    expect(helixWatermarkIsCurrent(ledger, current)).toBe(true);
    expect(() => assertHelixWatermarkCurrent("ws_i4_corridor", ledger, current)).not.toThrow();

    const empty = ledgerWatermarkFromEvents([]);
    expect(helixWatermarkIsCurrent(empty, undefined)).toBe(true);
    expect(
      helixWatermarkIsCurrent(empty, {
        revision: 0,
        lastAuthorityId: "empty",
        logDigest: empty.logDigest
      })
    ).toBe(true);
    expect(
      helixWatermarkIsCurrent(empty, {
        revision: 1,
        lastAuthorityId: "evt_other",
        logDigest: empty.logDigest
      })
    ).toBe(false);
    expect(helixWatermarkIsCurrent(ledger, undefined)).toBe(false);
    expect(helixWatermarkIsCurrent(ledger, { ...current, revision: 1 })).toBe(false);
    expect(helixWatermarkIsCurrent(ledger, { ...current, revision: 9 })).toBe(false);
    expect(helixWatermarkIsCurrent(ledger, { ...current, lastAuthorityId: "evt_one" })).toBe(false);
    expect(helixWatermarkIsCurrent(ledger, { ...current, logDigest: sha256ContentHash("other") })).toBe(false);

    expect(() => assertHelixWatermarkCurrent("ws_i4_corridor", ledger, { ...current, revision: 1 })).toThrow(
      HelixProjectionLagError
    );
    try {
      assertHelixWatermarkCurrent("ws_i4_corridor", ledger, undefined);
    } catch (error) {
      expect(error).toBeInstanceOf(HelixProjectionLagError);
      expect((error as HelixProjectionLagError).ledgerHighWaterMark).toBe(2);
      expect((error as HelixProjectionLagError).helixHighWaterMark).toBe(0);
      expect((error as HelixProjectionLagError).message).toContain("ws_i4_corridor");
      expect((error as HelixProjectionLagError).message).toContain("HELIX_PROJECTION_LAG");
      expect((error as HelixProjectionLagError).message).toContain(
        `Ledger head: revision=2 lastAuthorityId=evt_two logDigest=${ledger.logDigest}`
      );
      expect((error as HelixProjectionLagError).message).toContain("Projection watermark: none");
    }
  });

  it("reads the highest watermark revision and the full passage text", async () => {
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes('"_AppendOnlyWatermark"')) {
          return {
            nodes: [
              { stableKey: "watermark:1", _db: "ws_demo", revision: 1, lastAuthorityId: "evt_one", logDigest: sha256ContentHash("aa") },
              { stableKey: "watermark:4", _db: "ws_demo", revision: 4, lastAuthorityId: "evt_four", logDigest: sha256ContentHash("bb") },
              { stableKey: "watermark:bad", _db: "ws_demo", revision: "9", lastAuthorityId: "evt_nine", logDigest: "sha256:cc" }
            ]
          } as R;
        }
        if (json.includes('"string":"Passage"')) {
          return {
            nodes: [
              {
                stableKey: "passage:ev_demo:parse:0",
                _db: "ws_demo",
                evidenceId: "ev_demo",
                extractionId: "parse_demo",
                locator: "{\"kind\":\"pdf\",\"page\":4}",
                text: `${"x".repeat(200)} 48 hours ${"y".repeat(200)}`,
                spanHash: "sha256:dd",
                contentHash: "sha256:ee"
              }
            ]
          } as R;
        }
        throw new Error(`unexpected read ${json}`);
      }
    };

    const watermark = await readHelixWatermark(client, "ws_demo");
    expect(watermark).toEqual({
      revision: 4,
      lastAuthorityId: "evt_four",
      logDigest: sha256ContentHash("bb")
    });

    const passages = await readHelixPassageTexts(client, "ws_demo");
    expect(passages).toHaveLength(1);
    expect(passages[0]?.text.startsWith("x".repeat(200))).toBe(true);
    expect(passages[0]?.text.endsWith("y".repeat(200))).toBe(true);
    expect(passages[0]?.text.length).toBeGreaterThan(160);
  });

  it("fails closed when watermark heads tie or a higher node is unreadable", async () => {
    const digestA = sha256ContentHash("left");
    const digestB = sha256ContentHash("right");
    const clientFor = (nodes: readonly Record<string, unknown>[]): HelixReadClient => ({
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        expect(batch.toQueryJson()).toContain("_AppendOnlyWatermark");
        return { nodes } as R;
      }
    });

    await expect(
      readHelixWatermark(
        clientFor([
          { stableKey: "watermark:a", _db: "ws_demo", revision: 4, lastAuthorityId: "evt_a", logDigest: digestA },
          { stableKey: "watermark:b", _db: "ws_demo", revision: 4, lastAuthorityId: "evt_b", logDigest: digestB }
        ]),
        "ws_demo"
      )
    ).rejects.toThrow(/disagree at revision 4/);

    await expect(
      readHelixWatermark(
        clientFor([
          { stableKey: "watermark:old", _db: "ws_demo", revision: 2, lastAuthorityId: "evt_old", logDigest: digestA },
          { stableKey: "watermark:bad", _db: "ws_demo", revision: 9, lastAuthorityId: "evt_bad", logDigest: "not-a-hash" }
        ]),
        "ws_demo"
      )
    ).rejects.toThrow(/above revision 2/);
  });

  it("queries top-2 descending watermark nodes via range scan and preserves tie/provenance invariants", async () => {
    const capturedQueries: string[] = [];
    const transport = new InMemoryHelixGraphTransport();
    const db = "ws_range_wm";
    for (let rev = 1; rev <= 12; rev += 1) {
      const digest = sha256ContentHash(`rev_${rev}`);
      await transport.insertNode(db, WATERMARK_NODE_LABEL, `watermark:${rev}:evt_${rev}:${digest}`, {
        revision: rev,
        lastAuthorityId: `evt_${rev}`,
        logDigest: digest,
        sourceId: db,
        sourceEventId: `evt_${rev}`,
        authorityId: `evt_${rev}`
      });
    }

    const spyClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        capturedQueries.push(batch.toQueryJson());
        return transport.executeRead<R>(batch);
      }
    };

    const head = await readHelixWatermark(spyClient, db, { requireProvenance: true });
    expect(head).toEqual({
      revision: 12,
      lastAuthorityId: "evt_12",
      logDigest: sha256ContentHash("rev_12")
    });
    expect(capturedQueries).toHaveLength(1);
    const parsed = JSON.parse(capturedQueries[0]!);
    const limitStep = parsed.query.read.entries[0].query.root.value_map.input;
    expect(limitStep.limit.count).toEqual({ literal: 2 });
    expect(limitStep.limit.input.order_by_multiple.orderings).toEqual([
      ["revision", "desc"],
      ["$id", "asc"]
    ]);
    expect(limitStep.limit.input.order_by_multiple.input.where.predicate).toEqual({
      gte: { left: { property: "revision" }, right: { constant: { i64: 0 } } }
    });

    const conflictingDigest = sha256ContentHash("rev_12_fork");
    await transport.insertNode(db, WATERMARK_NODE_LABEL, `watermark:12:evt_12_fork:${conflictingDigest}`, {
      revision: 12,
      lastAuthorityId: "evt_12_fork",
      logDigest: conflictingDigest,
      sourceId: db,
      sourceEventId: "evt_12_fork",
      authorityId: "evt_12_fork"
    });
    await expect(readHelixWatermark(spyClient, db, { requireProvenance: true })).rejects.toThrow(
      HelixWatermarkReadError
    );

    const dbBadProv = "ws_range_bad_prov";
    const digestProv = sha256ContentHash("rev_3");
    await transport.insertNode(dbBadProv, WATERMARK_NODE_LABEL, `watermark:3:evt_3:${digestProv}`, {
      revision: 3,
      lastAuthorityId: "evt_3",
      logDigest: digestProv,
      sourceId: "ws_foreign",
      sourceEventId: "evt_3",
      authorityId: "evt_3"
    });
    await expect(readHelixWatermark(transport, dbBadProv, { requireProvenance: true })).rejects.toThrow(
      /provenance does not match/
    );

    const dbThreeConflict = "ws_three_tied_conflict";
    const digestAgreed = sha256ContentHash("rev_12_agreed");
    const digestThird = sha256ContentHash("rev_12_third_conflict");
    await transport.insertNode(dbThreeConflict, WATERMARK_NODE_LABEL, "watermark:12:copy1", {
      revision: 12,
      lastAuthorityId: "evt_12",
      logDigest: digestAgreed,
      sourceId: dbThreeConflict,
      sourceEventId: "evt_12",
      authorityId: "evt_12"
    });
    await transport.insertNode(dbThreeConflict, WATERMARK_NODE_LABEL, "watermark:12:copy2", {
      revision: 12,
      lastAuthorityId: "evt_12",
      logDigest: digestAgreed,
      sourceId: dbThreeConflict,
      sourceEventId: "evt_12",
      authorityId: "evt_12"
    });
    await transport.insertNode(dbThreeConflict, WATERMARK_NODE_LABEL, "watermark:12:conflict3", {
      revision: 12,
      lastAuthorityId: "evt_12_fork",
      logDigest: digestThird,
      sourceId: dbThreeConflict,
      sourceEventId: "evt_12_fork",
      authorityId: "evt_12_fork"
    });
    await expect(readHelixWatermark(transport, dbThreeConflict, { requireProvenance: true })).rejects.toThrow(
      HelixWatermarkReadError
    );

    const dbThreeBadProv = "ws_three_tied_bad_prov";
    await transport.insertNode(dbThreeBadProv, WATERMARK_NODE_LABEL, "watermark:12:ok1", {
      revision: 12,
      lastAuthorityId: "evt_12",
      logDigest: digestAgreed,
      sourceId: dbThreeBadProv,
      sourceEventId: "evt_12",
      authorityId: "evt_12"
    });
    await transport.insertNode(dbThreeBadProv, WATERMARK_NODE_LABEL, "watermark:12:ok2", {
      revision: 12,
      lastAuthorityId: "evt_12",
      logDigest: digestAgreed,
      sourceId: dbThreeBadProv,
      sourceEventId: "evt_12",
      authorityId: "evt_12"
    });
    await transport.insertNode(dbThreeBadProv, WATERMARK_NODE_LABEL, "watermark:12:badprov3", {
      revision: 12,
      lastAuthorityId: "evt_12",
      logDigest: digestAgreed,
      sourceId: "ws_foreign",
      sourceEventId: "evt_12",
      authorityId: "evt_12"
    });
    await expect(readHelixWatermark(transport, dbThreeBadProv, { requireProvenance: true })).rejects.toThrow(
      /provenance does not match/
    );
  });

  it("falls back to label scan when a mock or pre-upgrade client rejects range queries, without masking network errors", async () => {
    const digest = sha256ContentHash("fallback_ok");
    let calls = 0;
    const preUpgradeClient: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        calls += 1;
        const json = batch.toQueryJson();
        if (json.includes("order_by_multiple")) {
          throw new HelixClientError(
            "Helix read query failed: unsupported step order_by_multiple",
            HelixError.remote(400, JSON.stringify({ error: "unsupported", msg: "order_by_multiple" }), "Bad Request")
          );
        }
        return {
          nodes: [
            {
              stableKey: `watermark:5:evt_5:${digest}`,
              _db: "ws_legacy",
              revision: 5,
              lastAuthorityId: "evt_5",
              logDigest: digest,
              sourceId: "ws_legacy",
              sourceEventId: "evt_5",
              authorityId: "evt_5"
            }
          ]
        } as R;
      }
    };

    const head = await readHelixWatermark(preUpgradeClient, "ws_legacy", { requireProvenance: true });
    expect(calls).toBe(2);
    expect(head).toEqual({
      revision: 5,
      lastAuthorityId: "evt_5",
      logDigest: digest
    });

    let networkCalls = 0;
    const unreachableClient: HelixReadClient = {
      async executeRead<R>(): Promise<R> {
        networkCalls += 1;
        throw new HelixClientError(
          "Helix read query failed: ECONNREFUSED",
          HelixError.network("connect ECONNREFUSED", "http://127.0.0.1:6969/v2/query")
        );
      }
    };
    await expect(readHelixWatermark(unreachableClient, "ws_legacy")).rejects.toThrow(/ECONNREFUSED/);
    expect(networkCalls).toBe(1);
  });
});

describe("cached incremental ledgerLogDigest cryptographic identity", () => {
  const referenceDigest = (list: readonly { readonly id: string }[]) =>
    sha256ContentHash(list.map((event) => event.id).join("\n"));

  const makeEvents = (count: number, prefix = "evt") =>
    Array.from({ length: count }, (_, index) => ({ id: `${prefix}_${String(index).padStart(5, "0")}` }));

  it("matches full SHA-256 byte-for-byte on fresh arrays, frozen refs, appended tails, and truncated prefixes", () => {
    expect(ledgerLogDigest([])).toBe(referenceDigest([]));
    expect(ledgerWatermarkFromEvents([])).toEqual({
      revision: 0,
      lastEventId: "empty",
      logDigest: referenceDigest([])
    });

    const special = [{ id: "" }, { id: "line1\nline2" }, { id: "evt_unicode_αβγ_🚀" }];
    expect(ledgerLogDigest(special)).toBe(referenceDigest(special));
    expect(ledgerWatermarkFromEvents([{ id: "" }])).toEqual({
      revision: 1,
      lastEventId: "",
      logDigest: referenceDigest([{ id: "" }])
    });

    const frozen = Object.freeze(makeEvents(300, "frz").map((event) => Object.freeze(event)));
    const firstFrozen = ledgerWatermarkFromEvents(frozen);
    expect(firstFrozen.logDigest).toBe(referenceDigest(frozen));
    expect(ledgerWatermarkFromEvents(frozen)).toBe(firstFrozen);

    const base = makeEvents(600, "chain");
    const baseWatermark = ledgerWatermarkFromEvents(base);
    expect(baseWatermark.revision).toBe(600);
    expect(baseWatermark.lastEventId).toBe("chain_00599");
    expect(baseWatermark.logDigest).toBe(referenceDigest(base));

    const freshCopy = base.map((event) => ({ id: event.id }));
    expect(ledgerWatermarkFromEvents(freshCopy)).toEqual(baseWatermark);

    const extended1 = [...base, { id: "chain_00600" }];
    expect(ledgerLogDigest(extended1)).toBe(referenceDigest(extended1));
    const extended2 = [...extended1, ...makeEvents(310, "tail")];
    expect(ledgerWatermarkFromEvents(extended2)).toEqual({
      revision: extended2.length,
      lastEventId: extended2.at(-1)!.id,
      logDigest: referenceDigest(extended2)
    });

    for (const cut of [1, 17, 255, 256, 257, 512, 600, 601, 777, extended2.length - 1]) {
      const prefix = extended2.slice(0, cut);
      const wm = ledgerWatermarkFromEvents(prefix);
      expect(wm.revision).toBe(cut);
      expect(wm.lastEventId).toBe(prefix.at(-1)!.id);
      expect(wm.logDigest).toBe(referenceDigest(prefix));
    }

    const filtered = extended2.filter((_, index) => index % 7 !== 3);
    expect(ledgerLogDigest(filtered)).toBe(referenceDigest(filtered));
    expect(ledgerLogDigest(extended2)).toBe(referenceDigest(extended2));
  });

  it("detects mutated middle entries on fresh arrays and in-place mutations on mutable or getter-backed arrays", () => {
    const base = makeEvents(520, "mut");
    const baseline = ledgerLogDigest(base);
    expect(baseline).toBe(referenceDigest(base));

    for (const index of [0, 1, 128, 255, 256, 257, 400, base.length - 2, base.length - 1]) {
      const mutated = base.map((event, i) => (i === index ? { id: `${event.id}_altered` } : { id: event.id }));
      const digest = ledgerLogDigest(mutated);
      expect(digest).toBe(referenceDigest(mutated));
      expect(digest).not.toBe(baseline);
    }

    const inPlace = makeEvents(40, "inplace");
    const beforePush = ledgerLogDigest(inPlace);
    expect(beforePush).toBe(referenceDigest(inPlace));

    inPlace.push({ id: "inplace_00040" }, { id: "inplace_00041" });
    expect(ledgerLogDigest(inPlace)).toBe(referenceDigest(inPlace));

    inPlace[19] = { id: "inplace_middle_tampered" };
    expect(ledgerLogDigest(inPlace)).toBe(referenceDigest(inPlace));

    inPlace[5]!.id = "inplace_prop_tampered";
    expect(ledgerLogDigest(inPlace)).toBe(referenceDigest(inPlace));

    inPlace.length = 12;
    expect(ledgerLogDigest(inPlace)).toBe(referenceDigest(inPlace));

    const mutableElement = { id: "evt_before" };
    const shallowFrozen = Object.freeze([mutableElement, Object.freeze({ id: "evt_tail" })]);
    expect(ledgerLogDigest(shallowFrozen)).toBe(referenceDigest(shallowFrozen));
    mutableElement.id = "evt_after";
    expect(ledgerLogDigest(shallowFrozen)).toBe(referenceDigest(shallowFrozen));

    let getterValue = "getter_v1";
    const getterEvent = Object.freeze({
      get id() {
        return getterValue;
      }
    });
    const getterArray = Object.freeze([getterEvent]);
    expect(ledgerLogDigest(getterArray)).toBe(sha256ContentHash("getter_v1"));
    getterValue = "getter_v2";
    expect(ledgerLogDigest(getterArray)).toBe(sha256ContentHash("getter_v2"));
  });
});
