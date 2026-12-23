import { g, Order, Predicate, readBatch } from "@helix-db/helix-db";
import { describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  HelixEqualityIndexError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  assertStableKeyEqualityIndexSpec,
  buildCreateStableKeyEqualityIndexBatch,
  normalizeStableKeyEqualityIndexSpecs,
  stableKeyEqualityIndexKey
} from "../src/index.js";
import { executeInMemoryRead } from "../src/in-memory-read.js";

describe("C7 property equality indexes and paginated property reads", () => {
  it("normalizes and serializes non-unique node/edge property equality indexes while keeping stableKey backward-compatible", () => {
    expect(stableKeyEqualityIndexKey({ kind: "node", label: "Item" })).toBe("node:Item");
    expect(stableKeyEqualityIndexKey({ kind: "node", label: "Item", property: "stableKey" })).toBe("node:Item");
    expect(stableKeyEqualityIndexKey({ kind: "node", label: "Item", property: "category" })).toBe("node:Item:category");

    const normalized = normalizeStableKeyEqualityIndexSpecs([
      { kind: "node", label: "Item" },
      { kind: "node", label: "Item", property: "category" },
      { kind: "edge", label: "LINKED", property: "role" }
    ]);
    expect(normalized).toEqual([
      { kind: "node", label: "Item" },
      { kind: "node", label: "Item", property: "category" },
      { kind: "edge", label: "LINKED", property: "role" }
    ]);

    expect(() =>
      normalizeStableKeyEqualityIndexSpecs([
        { kind: "node", label: "Item" },
        { kind: "node", label: "Item", property: "stableKey" }
      ])
    ).toThrow(HelixEqualityIndexError);

    expect(() =>
      assertStableKeyEqualityIndexSpec({ kind: "node", label: "Item", property: "   " })
    ).toThrow(HelixEqualityIndexError);

    const nodeJson = buildCreateStableKeyEqualityIndexBatch({
      kind: "node",
      label: "Item",
      property: "category"
    }).toQueryJson();
    expect(nodeJson).toContain(`"node_equality"`);
    expect(nodeJson).toContain(`"label":"Item"`);
    expect(nodeJson).toContain(`"property":"category"`);
    expect(nodeJson).toContain(`"unique":false`);
    expect(nodeJson).toContain(`"if_not_exists":true`);

    const edgeJson = buildCreateStableKeyEqualityIndexBatch({
      kind: "edge",
      label: "LINKED",
      property: "role"
    }).toQueryJson();
    expect(edgeJson).toContain(`"edge_equality"`);
    expect(edgeJson).toContain(`"label":"LINKED"`);
    expect(edgeJson).toContain(`"property":"role"`);
    expect(edgeJson).not.toContain(`"unique":true`);
  });

  it("issues indexed property-first keyset pagination over HttpHelixGraphTransport and InMemoryHelixGraphTransport", async () => {
    const capturedBodies: string[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({
          nodes: [
            {
              $id: 10,
              $label: "Record",
              _db: "tenant_a",
              stableKey: "rec:002",
              groupId: "grp_1"
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" },
      fetchImpl
    });
    const http = new HttpHelixGraphTransport(client);
    const page = await http.findNodesByPropertyPage("tenant_a", "Record", {
      property: "groupId",
      value: "grp_1",
      afterStableKey: "rec:001",
      limit: 25
    });
    expect(page).toHaveLength(1);
    expect(page[0]?.stableKey).toBe("rec:002");
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toContain(`"property":"groupId"`);
    expect(capturedBodies[0]).toContain(`"string":"grp_1"`);
    expect(capturedBodies[0]).toContain(`"property":"_db"`);
    expect(capturedBodies[0]).toContain(`"property":"stableKey"`);
    expect(capturedBodies[0]).toContain(`"literal":25`);

    const mem = new InMemoryHelixGraphTransport();
    await mem.insertNode("tenant_a", "Record", "rec:001", { groupId: "grp_1" });
    await mem.insertNode("tenant_a", "Record", "rec:002", { groupId: "grp_1" });
    await mem.insertNode("tenant_a", "Record", "rec:003", { groupId: "grp_2" });
    await mem.insertNode("tenant_a", "Record", "rec:004", { groupId: "grp_1" });

    const page1 = await mem.findNodesByPropertyPage("tenant_a", "Record", {
      property: "groupId",
      value: "grp_1",
      limit: 2
    });
    expect(page1.map((n) => n.stableKey)).toEqual(["rec:001", "rec:002"]);

    const page2 = await mem.findNodesByPropertyPage("tenant_a", "Record", {
      property: "groupId",
      value: "grp_1",
      afterStableKey: page1.at(-1)!.stableKey,
      limit: 2
    });
    expect(page2.map((n) => n.stableKey)).toEqual(["rec:004"]);
  });

  it("evaluates dedup, not, and is_in predicates in executeInMemoryRead", () => {
    const nodes = [
      { engineId: "1", label: "Entry", databaseName: "db1", stableKey: "e:1", properties: { _db: "db1", stableKey: "e:1", tag: "a", group: "x" } },
      { engineId: "2", label: "Entry", databaseName: "db1", stableKey: "e:2", properties: { _db: "db1", stableKey: "e:2", tag: "b", group: "y" } },
      { engineId: "3", label: "Entry", databaseName: "db1", stableKey: "e:3", properties: { _db: "db1", stableKey: "e:3", tag: "a", group: "z" } }
    ];
    const batch = readBatch()
      .varAs(
        "rows",
        g()
          .nWithLabel("Entry")
          .has("tag", "a")
          .has("_db", "db1")
          .where(Predicate.not(Predicate.isIn("group", ["z"])))
          .where(Predicate.isIn("group", ["x", "y"]))
          .dedup()
          .orderBy("stableKey", Order.Asc)
          .limit(5)
          .valueMap()
      )
      .returning(["rows"]);
    const result = executeInMemoryRead(nodes, batch);
    expect((result.rows as Array<{ stableKey: string }>).map((r) => r.stableKey)).toEqual(["e:1"]);
  });
});
