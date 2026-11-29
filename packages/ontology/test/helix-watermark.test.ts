import type { ReadBatch } from "@helix-db/helix-db";
import { describe, expect, it } from "vitest";
import type { HelixReadClient } from "../../helix-contrib/src/index.js";
import { sha256ContentHash } from "../../helix-contrib/src/index.js";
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
});
