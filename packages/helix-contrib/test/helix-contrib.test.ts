import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildCitationEdge,
  AppendOnlyHelixWriter,
  EndpointAllowlist,
  HelixAllowlistError,
  HelixAppendOnlyError,
  HelixClient,
  HelixClientError,
  HelixProvenanceError,
  HelixTelemetryPreconditionError,
  HttpHelixGraphTransport,
  HelixWatermarkReadError,
  InMemoryHelixGraphTransport,
  assertTelemetryDisabled,
  isTelemetryDisabledEnv,
  latestStoredWatermark,
  prepareTextSpanNode,
  sha256ContentHash,
  validateProvenanceRecord,
  type ProvenanceRecord,
  type ReplayLogEntry,
  type StoredHelixNode
} from "../src/index.js";

const SAMPLE_HASH = sha256ContentHash("sample-source-bytes");
const OTHER_HASH = sha256ContentHash("different-source-bytes");

const BASE_PROVENANCE: ProvenanceRecord = {
  sourceId: "source_001",
  contentHash: SAMPLE_HASH,
  authorityId: "auth_001"
};

const ALLOWLIST = new EndpointAllowlist([
  { fromLabel: "Record", edgeLabel: "HAS_SPAN", toLabel: "TextSpan" },
  { fromLabel: "Batch", edgeLabel: "CONTAINS", toLabel: "Record" }
]);

describe("helix-contrib provenance and text spans", () => {
  it("validates required provenance fields and rejects malformed hashes", () => {
    expect(validateProvenanceRecord(BASE_PROVENANCE)).toEqual(BASE_PROVENANCE);

    expect(() =>
      validateProvenanceRecord({ ...BASE_PROVENANCE, sourceId: "   " })
    ).toThrow(HelixProvenanceError);
    expect(() =>
      validateProvenanceRecord({ ...BASE_PROVENANCE, contentHash: "sha256:not-hex" })
    ).toThrow(HelixProvenanceError);
    expect(() =>
      validateProvenanceRecord({ ...BASE_PROVENANCE, authorityId: "" })
    ).toThrow(HelixProvenanceError);
  });

  it("prepares generic text-span nodes with locator and sha256 spanHash", () => {
    const span = prepareTextSpanNode({
      stableKey: "span:1",
      locator: "page=1;block=1;start=0;end=12",
      text: "Hello world.",
      provenance: BASE_PROVENANCE
    });

    expect(span.label).toBe("TextSpan");
    expect(span.spanHash).toBe(sha256ContentHash("Hello world."));
    expect(span.provenance.locator).toBe("page=1;block=1;start=0;end=12");
    expect(span.properties.locator).toBe("page=1;block=1;start=0;end=12");
  });

  it("records a citation as a quote hash and does not copy the quote onto the edge", () => {
    const quote = "48 dollars per diem";
    const edge = buildCitationEdge({
      edgeLabel: "CITES",
      stableKey: "cites:record:span",
      from: { label: "Record", stableKey: "record:1" },
      to: { label: "TextSpan", stableKey: "span:1" },
      provenance: BASE_PROVENANCE,
      quote,
      properties: { passageKey: "span:1" }
    });
    expect(edge.properties?.quoteHash).toBe(sha256ContentHash(quote));
    expect(edge.properties?.passageKey).toBe("span:1");
    expect(JSON.stringify(edge)).not.toContain(quote);
    expect(() => buildCitationEdge({ ...edge, quote: "" })).toThrow(HelixProvenanceError);
  });
});

describe("helix-contrib telemetry precondition", () => {
  it("requires both DO_NOT_TRACK and HELIX_TELEMETRY_LEVEL=off before writes", async () => {
    expect(isTelemetryDisabledEnv({ DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" })).toBe(true);
    expect(isTelemetryDisabledEnv({ DO_NOT_TRACK: "true", HELIX_TELEMETRY_LEVEL: "OFF" })).toBe(true);
    expect(isTelemetryDisabledEnv({ DO_NOT_TRACK: "1" })).toBe(false);
    expect(isTelemetryDisabledEnv({ HELIX_TELEMETRY_LEVEL: "off" })).toBe(false);
    expect(isTelemetryDisabledEnv({ DO_NOT_TRACK: "0", HELIX_TELEMETRY_LEVEL: "off" })).toBe(false);

    expect(() => assertTelemetryDisabled({ DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "basic" })).toThrow(
      HelixTelemetryPreconditionError
    );

    const transport = new InMemoryHelixGraphTransport({
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "basic" }
    });
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_telemetry_test",
      allowlist: ALLOWLIST
    });

    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:1",
        provenance: BASE_PROVENANCE
      })
    ).rejects.toThrow(HelixTelemetryPreconditionError);
  });
});

describe("helix-contrib fresh edge transport", () => {
  it("returns and validates the inserted edge from a single traversal", async () => {
    const client = new HelixClient({ url: "http://127.0.0.1:1" });
    const transport = new HttpHelixGraphTransport(client);
    const edge = {
      databaseName: "replay", edgeLabel: "HAS_SPAN", stableKey: "edge:1",
      fromLabel: "Record", fromStableKey: "record:1", fromEngineId: "1",
      toLabel: "TextSpan", toStableKey: "span:1", toEngineId: "2",
      properties: { authorityId: "auth:1" }
    };
    const returned = {
      $id: 3, $label: edge.edgeLabel, $from: 1, $to: 2,
      _db: edge.databaseName, stableKey: edge.stableKey,
      _fromStableKey: edge.fromStableKey, _toStableKey: edge.toStableKey,
      ...edge.properties
    };
    const write = vi.spyOn(client, "executeWrite")
      .mockResolvedValueOnce({ r0: [returned] })
      .mockResolvedValueOnce({ r0: [{ ...returned, $to: 9 }] });
    try {
      await expect(transport.insertFreshReplayEdges([edge])).resolves.toMatchObject([{
        stableKey: edge.stableKey, engineId: "3", fromEngineId: "1", toEngineId: "2",
        properties: edge.properties
      }]);
      expect(write.mock.calls[0]?.[0].queries).toHaveLength(1);
      await expect(transport.insertFreshReplayEdges([edge])).rejects.toThrow(/endpoints do not match/);
    } finally {
      await transport.close();
    }
  });
});

describe("helix-contrib append-only writer", () => {
  it("replays a group in order after a server transaction conflict", async () => {
    const attempts: string[] = [];
    class ConflictingTransport extends InMemoryHelixGraphTransport {
      override async insertNode(...args: Parameters<InMemoryHelixGraphTransport["insertNode"]>) {
        attempts.push(args[2]);
        if (attempts.length === 1)
          throw new HelixClientError("Helix write query failed: Transaction error: transaction conflict");
        return super.insertNode(...args);
      }
    }
    const writer = new AppendOnlyHelixWriter({ transport: new ConflictingTransport(), databaseName: "replay", allowlist: ALLOWLIST });
    const entry = { kind: "node", label: "Record", stableKey: "record", provenance: BASE_PROVENANCE } as const;
    const result = await writer.writeBatch([entry, entry, { ...entry, stableKey: "other" }]);
    expect(attempts).toEqual(["record", "other", "record"]);
    expect(result.map(write => write.inserted)).toEqual([true, false, true]);
  });

  it("refuses drop, setProperty, and removeProperty on recorded elements", () => {
    const writer = new AppendOnlyHelixWriter({
      transport: new InMemoryHelixGraphTransport(),
      databaseName: "db_append_only",
      allowlist: ALLOWLIST
    });

    expect(() => writer.drop("Record", "rec:1")).toThrow(HelixAppendOnlyError);
    expect(() => writer.setProperty("Record", "rec:1", "authorityId", "auth_mutated")).toThrow(
      HelixAppendOnlyError
    );
    expect(() => writer.removeProperty("Record", "rec:1", "contentHash")).toThrow(
      HelixAppendOnlyError
    );
  });

  it("enforces idempotent node and edge keys and endpoint allowlist", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_idempotent",
      allowlist: ALLOWLIST
    });

    const firstNode = await writer.appendNode({
      label: "Record",
      stableKey: "rec:1",
      provenance: BASE_PROVENANCE,
      properties: { title: "Record One" }
    });
    const duplicateNode = await writer.appendNode({
      label: "Record",
      stableKey: "rec:1",
      provenance: BASE_PROVENANCE,
      properties: { title: "Record One" }
    });

    expect(firstNode.inserted).toBe(true);
    expect(duplicateNode.inserted).toBe(false);
    expect(await writer.findNodesByLabel("Record")).toHaveLength(1);

    await expect(writer.appendNode({
      label: "Record",
      stableKey: "rec:1",
      provenance: BASE_PROVENANCE,
      properties: { title: "Conflicting title" }
    })).rejects.toThrow(/conflicting properties/);

    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:1",
        provenance: { ...BASE_PROVENANCE, contentHash: OTHER_HASH }
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    await writer.appendTextSpan({
      stableKey: "span:1",
      locator: "line:1",
      text: "Quoted line",
      provenance: BASE_PROVENANCE
    });

    const firstEdge = await writer.appendEdge({
      edgeLabel: "HAS_SPAN",
      stableKey: "edge:rec:1:span:1",
      from: { label: "Record", stableKey: "rec:1" },
      to: { label: "TextSpan", stableKey: "span:1" },
      provenance: BASE_PROVENANCE
    });
    const duplicateEdge = await writer.appendEdge({
      edgeLabel: "HAS_SPAN",
      stableKey: "edge:rec:1:span:1",
      from: { label: "Record", stableKey: "rec:1" },
      to: { label: "TextSpan", stableKey: "span:1" },
      provenance: BASE_PROVENANCE
    });

    expect(firstEdge.inserted).toBe(true);
    expect(duplicateEdge.inserted).toBe(false);
    expect(await writer.findEdgesByLabel("HAS_SPAN")).toHaveLength(1);

    await expect(
      writer.appendEdge({
        edgeLabel: "UNAUTHORIZED_EDGE",
        stableKey: "edge:bad",
        from: { label: "Record", stableKey: "rec:1" },
        to: { label: "TextSpan", stableKey: "span:1" },
        provenance: BASE_PROVENANCE
      })
    ).rejects.toThrow(HelixAllowlistError);
  });

  it("stores and replays structural provenance without an evidence hash", async () => {
    const writer = new AppendOnlyHelixWriter({
      transport: new InMemoryHelixGraphTransport(),
      databaseName: "db_structural",
      allowlist: ALLOWLIST
    });
    const input = {
      label: "Batch",
      stableKey: "batch:1",
      provenance: { sourceId: "batch_1", authorityId: "authority_1", sourceEventId: "event_1" }
    };
    const { record } = await writer.appendNode(input);
    expect(record.properties).toMatchObject(input.provenance);
    expect(record.properties).not.toHaveProperty("contentHash");
    expect((await writer.appendNode(input)).inserted).toBe(false);
    await expect(writer.appendNode({
      ...input, provenance: { ...input.provenance, sourceEventId: "event_2" }
    })).rejects.toThrow(/conflicting provenance/);
  });

  it("allows provenance-chained node supersession while refusing conflicting or forged overwrites", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_supersede",
      allowlist: ALLOWLIST
    });

    await writer.appendNode({
      label: "Record",
      stableKey: "rec:1",
      provenance: BASE_PROVENANCE,
      properties: { title: "Initial Title", note: "old-only" }
    });
    await writer.appendTextSpan({
      stableKey: "span:1",
      locator: "line:1",
      text: "Anchored span",
      provenance: BASE_PROVENANCE
    });
    await writer.appendEdge({
      edgeLabel: "HAS_SPAN",
      stableKey: "edge:rec:1:span:1",
      from: { label: "Record", stableKey: "rec:1" },
      to: { label: "TextSpan", stableKey: "span:1" },
      provenance: BASE_PROVENANCE
    });

    // Refuses overwrite with unrelated authority or mismatched sourceId or self-supersede.
    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:1",
        provenance: { sourceId: "source_001", contentHash: OTHER_HASH, authorityId: "auth_002" },
        supersedesAuthorityIds: ["auth_unrelated"],
        properties: { title: "Forged Title" }
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:1",
        provenance: { sourceId: "source_other", contentHash: OTHER_HASH, authorityId: "auth_002" },
        supersedesAuthorityIds: ["auth_001"],
        properties: { title: "Hijacked Source" }
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:1",
        provenance: { sourceId: "source_001", contentHash: OTHER_HASH, authorityId: "auth_001" },
        supersedesAuthorityIds: ["auth_001"],
        properties: { title: "Tampered Same Authority" }
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    // Valid causal supersession advances the node, clears stale properties, and keeps edges intact.
    const revised = await writer.appendNode({
      label: "Record",
      stableKey: "rec:1",
      provenance: { sourceId: "source_001", contentHash: OTHER_HASH, authorityId: "auth_002" },
      supersedesAuthorityIds: ["auth_001"],
      properties: { title: "Corrected Title" }
    });
    expect(revised.inserted).toBe(false);
    expect(revised.superseded).toBe(true);
    expect(revised.record.properties.title).toBe("Corrected Title");
    expect(revised.record.properties.authorityId).toBe("auth_002");
    expect(revised.record.properties.note).toBeUndefined();
    expect(await writer.findNodesByLabel("Record")).toHaveLength(1);
    expect(await writer.findEdgesByLabel("HAS_SPAN")).toHaveLength(1);

    // Replaying the same revision is idempotent; replaying the older authority is refused.
    const idempotent = await writer.appendNode({
      label: "Record",
      stableKey: "rec:1",
      provenance: { sourceId: "source_001", contentHash: OTHER_HASH, authorityId: "auth_002" },
      supersedesAuthorityIds: ["auth_001"],
      properties: { title: "Corrected Title" }
    });
    expect(idempotent.inserted).toBe(false);
    expect(idempotent.superseded).toBe(false);

    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:1",
        provenance: BASE_PROVENANCE,
        properties: { title: "Initial Title" }
      })
    ).rejects.toThrow(HelixAppendOnlyError);
  });

  it("rebuilds only the exact target database and reproduces an engine-id-independent fingerprint", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: "db_rebuild",
      allowlist: ALLOWLIST
    });

    const log: readonly ReplayLogEntry[] = [
      {
        kind: "node",
        label: "Record",
        stableKey: "rec:1",
        provenance: BASE_PROVENANCE
      },
      {
        kind: "text-span",
        stableKey: "span:1",
        locator: "block=1",
        text: "Replayable span",
        provenance: BASE_PROVENANCE
      },
      {
        kind: "edge",
        edgeLabel: "HAS_SPAN",
        stableKey: "edge:1",
        from: { label: "Record", stableKey: "rec:1" },
        to: { label: "TextSpan", stableKey: "span:1" },
        provenance: BASE_PROVENANCE
      }
    ];

    await expect(writer.rebuild("db_other", log)).rejects.toThrow(HelixAppendOnlyError);

    const first = await writer.rebuild("db_rebuild", log);
    const firstNode = await writer.findNodeByStableKey("Record", "rec:1");
    const second = await writer.rebuild("db_rebuild", log);
    const secondNode = await writer.findNodeByStableKey("Record", "rec:1");

    expect(firstNode?.engineId).not.toBe(secondNode?.engineId);
    expect(second).toEqual(first);
    expect(second.sourceIds).toEqual(["source_001"]);
    expect(second.contentHashes).toEqual([SAMPLE_HASH]);
    expect(second.authorityIds).toEqual(["auth_001"]);
  });

  it("reports health failure cleanly when Helix endpoint is unreachable", async () => {
    const client = new HelixClient({
      url: "http://127.0.0.1:1",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" },
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      }
    });
    const health = await client.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.ready).toBe(false);
    expect(health.detail).toContain("ECONNREFUSED");
  });
});

describe("helix-contrib package boundaries", () => {
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

  it("ships Apache-2.0 LICENSE and imports no Cestus packages or domain symbols", () => {
    const license = readFileSync(join(packageRoot, "LICENSE"), "utf8");
    expect(license).toContain("Apache License");
    expect(license).toContain("Version 2.0, January 2004");

    const srcDir = join(packageRoot, "src");
    const sourceFiles = readdirSync(srcDir).filter((file) => file.endsWith(".ts"));
    expect(sourceFiles.length).toBeGreaterThan(0);

    for (const file of sourceFiles) {
      const content = readFileSync(join(srcDir, file), "utf8");
      expect(content).not.toMatch(/from\s+["'](?:\.\.\/){2,}(?:ontology|ingestion|prr|agent|ui|local-runtime|workspace|workspace-ops|operator-status)/);
      expect(content).not.toMatch(/\b(?:Cestus|investigation\.v1|Seminole|Osceola|Orange County|prr\.)\b/);
    }
  });
});

const liveUrl = process.env.HELIX_LIVE_TEST_URL;

describe.runIf(Boolean(liveUrl))("helix-contrib live Helix server integration", () => {
  it("writes, idempotently re-writes, and rebuilds against live HelixDB", async () => {
    const transport = new HttpHelixGraphTransport({
      url: liveUrl!,
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" }
    });
    const health = await transport.healthCheck();
    expect(health.ok).toBe(true);

    const dbName = `helix_contrib_live_${Date.now()}`;
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName: dbName,
      allowlist: ALLOWLIST
    });

    const log: readonly ReplayLogEntry[] = [
      {
        kind: "node",
        label: "Record",
        stableKey: "rec:live:1",
        provenance: BASE_PROVENANCE,
        properties: { title: "Live record" }
      },
      {
        kind: "text-span",
        stableKey: "span:live:1",
        locator: "page=1;block=1;start=0;end=10",
        text: "Live quote",
        provenance: BASE_PROVENANCE
      },
      {
        kind: "edge",
        edgeLabel: "HAS_SPAN",
        stableKey: "edge:live:1",
        from: { label: "Record", stableKey: "rec:live:1" },
        to: { label: "TextSpan", stableKey: "span:live:1" },
        provenance: BASE_PROVENANCE
      }
    ];

    const watermark = {
      revision: 1, lastAuthorityId: "auth_live_1", logDigest: SAMPLE_HASH,
      provenance: { sourceId: dbName, authorityId: "auth_live_1", sourceEventId: "auth_live_1" }
    };
    const fp1 = await writer.rebuild(dbName, log, watermark);
    const initialHead = await writer.readLatestWatermark();
    expect(initialHead).toMatchObject({ revision: 1, lastAuthorityId: "auth_live_1", logDigest: SAMPLE_HASH });
    const watermarkNode = await writer.findNodeByStableKey("_AppendOnlyWatermark", initialHead!.stableKey);
    expect(watermarkNode?.properties).toMatchObject(watermark.provenance);
    expect(await writer.appendWatermark(watermark)).toMatchObject({ inserted: false, record: initialHead });
    await expect(writer.appendWatermark({
      ...watermark, provenance: { ...watermark.provenance, sourceId: "foreign_workspace" }
    })).rejects.toThrow(HelixAppendOnlyError);
    const dupNode = await writer.appendNode({
      label: "Record",
      stableKey: "rec:live:1",
      provenance: BASE_PROVENANCE
    });
    expect(dupNode.inserted).toBe(false);

    const dupEdge = await writer.appendEdge({
      edgeLabel: "HAS_SPAN",
      stableKey: "edge:live:1",
      from: { label: "Record", stableKey: "rec:live:1" },
      to: { label: "TextSpan", stableKey: "span:live:1" },
      provenance: BASE_PROVENANCE
    });
    expect(dupEdge.inserted).toBe(false);

    // Provenance-chained supersession updates live node properties while conflicting overwrites fail.
    await expect(
      writer.appendNode({
        label: "Record",
        stableKey: "rec:live:1",
        provenance: { sourceId: "source_001", contentHash: OTHER_HASH, authorityId: "auth_live_conflict" },
        properties: { title: "Conflict" }
      })
    ).rejects.toThrow(HelixAppendOnlyError);

    const revised = await writer.appendNode({
      label: "Record",
      stableKey: "rec:live:1",
      provenance: { sourceId: "source_001", contentHash: OTHER_HASH, authorityId: "auth_live_2" },
      supersedesAuthorityIds: ["auth_001"],
      properties: { title: "Live record revised" }
    });
    expect(revised.superseded).toBe(true);
    expect(revised.record.properties.title).toBe("Live record revised");
    expect(revised.record.properties.authorityId).toBe("auth_live_2");

    const fp2 = await writer.rebuild(dbName, log, watermark);
    expect(fp2).toEqual(fp1);

    const legacy = new AppendOnlyHelixWriter({
      transport: new Proxy(transport, {
        get(target, key, receiver) {
          if (key === "insertFreshReplayNodes" || key === "insertFreshReplayEdges") return undefined;
          return Reflect.get(target, key, receiver);
        }
      }),
      databaseName: dbName,
      allowlist: ALLOWLIST
    });
    expect(await legacy.rebuild(dbName, log, watermark)).toEqual(fp1);
    expect(await legacy.readLatestWatermark()).toEqual(initialHead);

    // Clean up test database namespace
    await transport.dropDatabase(dbName);
  });
});

describe("latestStoredWatermark", () => {
  const digestA = sha256ContentHash("head-a");
  const digestB = sha256ContentHash("head-b");

  function node(
    revision: number | string,
    lastAuthorityId: string,
    logDigest: string,
    stableKey = `watermark:${revision}:${lastAuthorityId}`
  ): StoredHelixNode {
    return {
      label: "_AppendOnlyWatermark",
      databaseName: "ws",
      stableKey,
      properties: { revision, lastAuthorityId, logDigest }
    };
  }

  it("returns the single highest readable head and ignores an older unreadable node", () => {
    expect(latestStoredWatermark([])).toBeUndefined();
    expect(
      latestStoredWatermark([
        node(1, "evt_old", digestA, "old"),
        node("not-a-revision", "evt_junk", digestB, "junk"),
        node(2, "evt_new", digestB, "new")
      ])
    ).toMatchObject({ revision: 2, lastAuthorityId: "evt_new", logDigest: digestB });
  });

  it("fails closed when the same revision has two heads, in either order", () => {
    const first = node(4, "evt_a", digestA, "a");
    const second = node(4, "evt_b", digestB, "b");
    expect(() => latestStoredWatermark([first, second])).toThrow(HelixWatermarkReadError);
    expect(() => latestStoredWatermark([second, first])).toThrow(/disagree at revision 4/);
    expect(latestStoredWatermark([first, { ...first, stableKey: "a-copy" }])).toMatchObject({
      revision: 4,
      lastAuthorityId: "evt_a",
      logDigest: digestA
    });
  });

  it("fails closed when a higher node is not a readable checkpoint", () => {
    const current = node(2, "evt_current", digestA, "current");
    expect(() => latestStoredWatermark([current, node(9, "evt_bad", "not-a-hash", "bad")])).toThrow(
      /above revision 2/
    );
    expect(() => latestStoredWatermark([node(3.5, "evt_bad", digestA, "fraction")])).toThrow(
      HelixWatermarkReadError
    );
    expect(() => latestStoredWatermark([node(1, "evt_bad", "sha256:zz", "short")])).toThrow(
      /not a readable checkpoint/
    );
  });
});
