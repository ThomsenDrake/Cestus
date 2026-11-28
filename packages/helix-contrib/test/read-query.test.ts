import { Predicate, g, readBatch, type ReadBatch } from "@helix-db/helix-db";
import { describe, expect, it } from "vitest";
import {
  buildPropertyContainsAnyBatch,
  readNodesByLabel,
  readNodesContainingAny,
  type HelixReadClient
} from "../src/index.js";

const CORRIDOR_TERMS = ["287(g)", "287g", "WSO", "Task Force Model"] as const;

describe("helix read query helper", () => {
  it("builds the same OR contains traversal used for cross-agency passage search", () => {
    const expected = readBatch()
      .varAs(
        "passages",
        g()
          .nWithLabel("Passage")
          .has("_db", "ws_i4_corridor")
          .where(Predicate.or(CORRIDOR_TERMS.map((term) => Predicate.contains("text", term))))
          .valueMap()
      )
      .returning(["passages"]);

    const batch = buildPropertyContainsAnyBatch({
      label: "Passage",
      databaseName: "ws_i4_corridor",
      property: "text",
      terms: CORRIDOR_TERMS,
      binding: "passages"
    });

    expect(batch.toQueryJson()).toBe(expected.toQueryJson());
    expect(JSON.parse(batch.toQueryJson()).request_type).toBe("read");
  });

  it("uses a single contains predicate when only one term is given", () => {
    const expected = readBatch()
      .varAs("nodes", g().nWithLabel("Note").has("_db", "db1").where(Predicate.contains("body", "alpha")).valueMap())
      .returning(["nodes"]);

    expect(
      buildPropertyContainsAnyBatch({
        label: "Note",
        databaseName: "db1",
        property: "body",
        terms: ["alpha"]
      }).toQueryJson()
    ).toBe(expected.toQueryJson());
  });

  it("rejects an empty contains query", () => {
    expect(() =>
      buildPropertyContainsAnyBatch({
        label: "Note",
        databaseName: "db1",
        property: "body",
        terms: []
      })
    ).toThrow(/at least one term/);
    expect(() =>
      buildPropertyContainsAnyBatch({
        label: "Note",
        databaseName: "db1",
        property: "body",
        terms: [""]
      })
    ).toThrow(/non-empty/);
  });

  it("decodes value maps from a read-only client", async () => {
    const calls: ReadBatch[] = [];
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        calls.push(batch);
        const json = batch.toQueryJson();
        if (json.includes('"string":"Note"') && json.includes("contains")) {
          return {
            nodes: [
              {
                $id: 7,
                $label: "Note",
                stableKey: "note:1",
                text: "alpha",
                _db: "db_a"
              }
            ]
          } as R;
        }
        if (json.includes('"string":"Note"')) {
          return { nodes: "not-an-array" } as R;
        }
        throw new Error(`unexpected query ${json}`);
      }
    };

    const matches = await readNodesContainingAny(client, {
      label: "Note",
      databaseName: "db_a",
      property: "text",
      terms: ["alpha"]
    });
    expect(matches).toEqual([
      {
        engineId: "7",
        label: "Note",
        databaseName: "db_a",
        stableKey: "note:1",
        properties: {
          stableKey: "note:1",
          text: "alpha",
          _db: "db_a"
        }
      }
    ]);

    const empty = await readNodesByLabel(client, "db_a", "Note");
    expect(empty).toEqual([]);
    expect(calls).toHaveLength(2);
    for (const batch of calls) {
      expect(JSON.parse(batch.toQueryJson()).request_type).toBe("read");
    }
  });
});
