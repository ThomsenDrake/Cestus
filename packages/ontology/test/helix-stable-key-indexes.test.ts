import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it } from "vitest";
import {
  AppendOnlyHelixWriter,
  HelixClient,
  HelixTextIndexError,
  HttpHelixGraphTransport,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  buildCreateRangeIndexBatch,
  buildCreateStableKeyEqualityIndexBatch,
  helixTextQueryTokens,
  helixTextTokens,
  type HelixReadClient,
  type RangeIndexSpec,
  type StableKeyEqualityIndexSpec
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../src/blob-store.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import {
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../src/helix-adapter.js";
import {
  HELIX_IDENTIFIER_HUBS_VERSION,
  identifierHubLabel,
  investigativeBridgeLabel,
  investigativeProjectionKey,
  investigativeProjectionLabel,
  linkedToHubEdgeLabel
} from "../src/helix-bridge.js";
import { HelixProjectionLagError, ledgerWatermarkFromEvents } from "../src/helix-watermark.js";
import {
  CESTUS_ASSERTION_ISO_DATE_RANGE_INDEX,
  CESTUS_ASSERTION_NUMERIC_AMOUNT_RANGE_INDEX,
  CESTUS_DATE_ISO_DATE_RANGE_INDEX,
  CESTUS_EQUALITY_INDEXES,
  CESTUS_HELIX_ALLOWLIST,
  CESTUS_OCCURRENCE_ISO_DATE_RANGE_INDEX,
  CESTUS_PROPERTY_EQUALITY_INDEXES,
  CESTUS_RANGE_INDEXES,
  CESTUS_STABLE_KEY_EQUALITY_INDEXES,
  CESTUS_WATERMARK_REVISION_RANGE_INDEX,
  helixEntityLabels
} from "../src/helix-schema.js";
import { queryHelixPassages, queryHelixPassagesByBm25 } from "../src/helix-text-query.js";

const actor = { id: "actor_test", kind: "human" as const, label: "Test Investigator" };
const producer = { agencyId: "agency_seminole", name: "Seminole County Sheriff" };
const repoRoot = join(import.meta.dirname, "../../..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("default stableKey equality indexes", () => {
  it("declares 23 node and 9 edge non-unique stableKey indexes, Passage and IdentifierHub property equality indexes, and v0.0.23 range indexes", () => {
    const nodes = CESTUS_STABLE_KEY_EQUALITY_INDEXES.filter((index) => index.kind === "node").map((index) => index.label);
    const edges = CESTUS_STABLE_KEY_EQUALITY_INDEXES.filter((index) => index.kind === "edge").map((index) => index.label);
    expect(nodes).toEqual([
      ...helixEntityLabels,
      "EvidenceProducer",
      "Production",
      "Document",
      "ExtractionRecord",
      "Passage",
      "Assertion",
      "Mention",
      "Date",
      "Occurrence",
      "Matter",
      "Hypothesis",
      investigativeBridgeLabel,
      investigativeProjectionLabel,
      identifierHubLabel,
      WATERMARK_NODE_LABEL
    ]);
    expect(edges).toEqual([
      "PRODUCED",
      "INCLUDES",
      "HAS_EXTRACTION",
      "HAS_PASSAGE",
      "RELATES_TO",
      "BOUND_TO",
      "CITES",
      "HAS_DATE",
      linkedToHubEdgeLabel
    ]);
    expect(nodes).toHaveLength(23);
    expect(edges).toHaveLength(9);
    expect(new Set(CESTUS_STABLE_KEY_EQUALITY_INDEXES.map(indexKey)).size).toBe(32);
    expect(CESTUS_PROPERTY_EQUALITY_INDEXES).toEqual([
      { kind: "node", label: "Passage", property: "extractionId" },
      { kind: "node", label: "Passage", property: "evidenceId" },
      { kind: "node", label: "Passage", property: "blindspotKind" },
      { kind: "node", label: identifierHubLabel, property: "hubKind" },
      { kind: "node", label: identifierHubLabel, property: "normalizedValue" },
      { kind: "node", label: investigativeProjectionLabel, property: "_db" },
      { kind: "node", label: WATERMARK_NODE_LABEL, property: "_db" }
    ]);
    expect(new Set(CESTUS_EQUALITY_INDEXES.map(indexKey)).size).toBe(39);
    expect(CESTUS_RANGE_INDEXES).toEqual([
      CESTUS_WATERMARK_REVISION_RANGE_INDEX,
      CESTUS_DATE_ISO_DATE_RANGE_INDEX,
      CESTUS_ASSERTION_ISO_DATE_RANGE_INDEX,
      CESTUS_OCCURRENCE_ISO_DATE_RANGE_INDEX,
      CESTUS_ASSERTION_NUMERIC_AMOUNT_RANGE_INDEX
    ]);
    expect(CESTUS_WATERMARK_REVISION_RANGE_INDEX).toEqual({
      kind: "node",
      label: WATERMARK_NODE_LABEL,
      property: "revision",
      direction: "desc"
    });
    for (const spec of CESTUS_RANGE_INDEXES) {
      const rangeJson = buildCreateRangeIndexBatch(spec).toQueryJson();
      expect(rangeJson).toContain(`"node_range"`);
      expect(rangeJson).toContain(`"label":"${spec.label}"`);
      expect(rangeJson).toContain(`"property":"${spec.property}"`);
      expect(rangeJson).toContain(`"direction":"${spec.direction ?? "asc"}"`);
      expect(rangeJson).toContain(`"if_not_exists":true`);
    }
  });

  it("serializes non-unique equality specs and never a unique edge index", () => {
    for (const spec of CESTUS_EQUALITY_INDEXES) {
      const json = buildCreateStableKeyEqualityIndexBatch(spec).toQueryJson();
      expect(json).toContain(`"property":"${spec.property ?? "stableKey"}"`);
      expect(json).toContain(`"label":"${spec.label}"`);
      expect(json).toContain(`"if_not_exists":true`);
      expect(json).not.toContain("edge_unique_equality");
      expect(json).not.toContain(`"unique":true`);
      if (spec.kind === "node") {
        expect(json).toContain(`"node_equality"`);
        expect(json).toContain(`"unique":false`);
      } else {
        expect(json).toContain(`"edge_equality"`);
        expect(json).not.toContain(`"unique"`);
      }
    }
  });

  it("installs the indexes during sync before writes and during rebuild before BM25", async () => {
    const transport = new RecordingTransport();
    const { events, projection } = await projectPassage(transport, "ws_stable_key");
    const syncEvents = transport.events.splice(0);
    expect(syncEvents.filter((event) => event === "equality-ensure")).toHaveLength(CESTUS_EQUALITY_INDEXES.length);
    expect(syncEvents.filter((event) => event === "range-ensure")).toHaveLength(CESTUS_RANGE_INDEXES.length);
    expect(syncEvents.indexOf("row")).toBeGreaterThan(syncEvents.lastIndexOf("equality-ensure"));
    expect(syncEvents.indexOf("row")).toBeGreaterThan(syncEvents.lastIndexOf("range-ensure"));
    expect(syncEvents.indexOf("text")).toBeGreaterThan(syncEvents.lastIndexOf("row"));
    expect(syncEvents.indexOf("watermark")).toBeGreaterThan(syncEvents.indexOf("text"));
    expect(transport.installedStableKeyEqualityIndexes().map(indexKey)).toEqual(
      CESTUS_EQUALITY_INDEXES.map(indexKey)
    );
    expect(transport.installedRangeIndexes()).toEqual(CESTUS_RANGE_INDEXES);

    const before = await retrieval(transport, "ws_stable_key");
    const graphBefore = await graphSnapshot(transport, "ws_stable_key");
    await rebuildHelixFromLedger({ ...projection, events });
    const rebuildEvents = transport.events.splice(0);
    expect(rebuildEvents.indexOf("row")).toBeGreaterThanOrEqual(0);
    expect(rebuildEvents.indexOf("equality-ensure")).toBeGreaterThan(rebuildEvents.lastIndexOf("row"));
    expect(rebuildEvents.filter((event) => event === "equality-ensure")).toHaveLength(CESTUS_EQUALITY_INDEXES.length);
    expect(rebuildEvents.filter((event) => event === "equality-recreate")).toHaveLength(0);
    expect(rebuildEvents.filter((event) => event === "range-ensure")).toHaveLength(CESTUS_RANGE_INDEXES.length);
    expect(rebuildEvents.filter((event) => event === "range-recreate")).toHaveLength(0);
    expect(rebuildEvents.indexOf("text")).toBeGreaterThan(rebuildEvents.lastIndexOf("equality-ensure"));
    expect(rebuildEvents.indexOf("text")).toBeGreaterThan(rebuildEvents.lastIndexOf("range-ensure"));
    expect(rebuildEvents.indexOf("watermark")).toBeGreaterThan(rebuildEvents.indexOf("text"));
    expect(await retrieval(transport, "ws_stable_key")).toEqual(before);
    expect(await graphSnapshot(transport, "ws_stable_key")).toEqual(graphBefore);
  });

  it("installs missing stableKey indexes when a current projection syncs a source rename", async () => {
    const transport = new InMemoryHelixGraphTransport();
    const databaseName = "ws_label_only";
    const ledger = new InMemoryEventLedger();
    const registered = await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_seminole",
      context: ctx("corr_reg"),
      payload: {
        sourceCollectionId: "src_seminole",
        label: "Seminole County Sheriff",
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/seminole",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);
    const writer = new AppendOnlyHelixWriter({
      transport,
      databaseName,
      allowlist: CESTUS_HELIX_ALLOWLIST
    });
    await writer.appendNode({
      label: investigativeProjectionLabel,
      stableKey: investigativeProjectionKey,
      provenance: { sourceId: databaseName, sourceEventId: registered.id, authorityId: registered.id },
      properties: { identifierHubsVersion: HELIX_IDENTIFIER_HUBS_VERSION }
    });
    const head = ledgerWatermarkFromEvents(await ledger.readAll());
    await writer.appendWatermark({
      revision: head.revision,
      lastAuthorityId: head.lastEventId,
      logDigest: head.logDigest,
      provenance: { sourceId: databaseName, sourceEventId: registered.id, authorityId: registered.id }
    });
    expect(transport.installedStableKeyEqualityIndexes()).toEqual([]);

    await ledger.append({
      type: "ingestion.source.label.updated",
      version: 1,
      streamId: "ingestion_source_src_seminole",
      context: { ...ctx("corr_label"), causationId: registered.id },
      payload: {
        sourceCollectionId: "src_seminole",
        label: "Seminole County Sheriff's Office",
        previousLabel: "Seminole County Sheriff",
        rationale: "Use the office name",
        actor
      }
    } as AppendableKnowledgeEvent<"ingestion.source.label.updated">, { expectedNextSequence: 2 });

    const synced = await syncLedgerToHelix({ transport, databaseName, ledger });
    expect(synced).toMatchObject({ nodesInserted: 0, edgesInserted: 0, ledgerEventCount: 2 });
    expect(transport.installedStableKeyEqualityIndexes().map(indexKey)).toEqual(
      CESTUS_EQUALITY_INDEXES.map(indexKey)
    );
    expect(transport.installedRangeIndexes()).toEqual(CESTUS_RANGE_INDEXES);
  });

  it("produces zero unanswered unbounded-scan or missing-index diagnostics across HTTP rebuilds on a non-empty multi-workspace store", async () => {
    interface SimNode {
      readonly $id: number;
      readonly $label: string;
      readonly props: Record<string, unknown>;
    }
    const store: SimNode[] = [
      {
        $id: 1,
        $label: "Document",
        props: { _db: "ws_foreign", stableKey: "doc:foreign" }
      },
      {
        $id: 2,
        $label: investigativeProjectionLabel,
        props: { _db: "ws_diag", stableKey: investigativeProjectionKey }
      },
      {
        $id: 3,
        $label: WATERMARK_NODE_LABEL,
        props: { _db: "ws_diag", stableKey: "watermark:0:old", revision: 0 }
      }
    ];
    let nextId = 4;
    const activeNodeEq = new Set<string>();
    const unboundedScans: string[] = [];
    const missingIndexes: Array<{ readonly label: string; readonly property: string }> = [];

    function auditTraversal(root: Record<string, unknown>): void {
      const hasProps: string[] = [];
      let label: string | undefined;
      let cursor: Record<string, unknown> | undefined = root;
      let sawStaticWindowBeforeAll = false;
      while (cursor !== undefined) {
        if (cursor.value_map !== undefined) {
          cursor = (cursor.value_map as { input?: Record<string, unknown> }).input;
        } else if (cursor.drop !== undefined) {
          cursor = (cursor.drop as { input?: Record<string, unknown> }).input;
        } else if (cursor.has !== undefined) {
          const has = cursor.has as { input?: Record<string, unknown>; property?: string };
          if (typeof has.property === "string") hasProps.push(has.property);
          cursor = has.input;
        } else if (cursor.has_label !== undefined) {
          const hl = cursor.has_label as { input?: Record<string, unknown>; label?: string };
          if (typeof hl.label === "string") label = hl.label;
          cursor = hl.input;
        } else if (cursor.nodes_where !== undefined) {
          const eq = (
            cursor.nodes_where as {
              predicate?: { eq?: { left?: { property?: string }; right?: { constant?: { string?: string } } } };
            }
          ).predicate?.eq;
          if (eq?.left?.property === "$label" && typeof eq.right?.constant?.string === "string") {
            label = eq.right.constant.string;
          }
          if (label !== undefined) {
            for (const prop of hasProps) {
              if (!activeNodeEq.has(`${label}.${prop}`)) {
                missingIndexes.push({ label, property: prop });
              }
            }
          } else if (!sawStaticWindowBeforeAll) {
            unboundedScans.push(`all:${hasProps.sort().join(",")}`);
          }
          cursor = undefined;
        } else if (cursor.limit !== undefined) {
          const lim = cursor.limit as { input?: Record<string, unknown>; count?: { literal?: unknown } };
          if (typeof lim.count?.literal === "number" && hasProps.length === 0) {
            sawStaticWindowBeforeAll = true;
          }
          cursor = lim.input;
        } else if (cursor.range !== undefined) {
          const rng = cursor.range as {
            input?: Record<string, unknown>;
            start?: { literal?: unknown };
            end?: { literal?: unknown };
          };
          if (typeof rng.start?.literal === "number" && typeof rng.end?.literal === "number" && hasProps.length === 0) {
            sawStaticWindowBeforeAll = true;
          }
          cursor = rng.input;
        } else if (cursor.nodes !== undefined) {
          const ref = (cursor.nodes as { reference?: unknown }).reference;
          if (ref === "all") {
            if (label !== undefined) {
              for (const prop of hasProps) {
                if (!activeNodeEq.has(`${label}.${prop}`)) {
                  missingIndexes.push({ label, property: prop });
                }
              }
            } else if (!sawStaticWindowBeforeAll) {
              unboundedScans.push(`all:${hasProps.sort().join(",")}`);
            }
          }
          cursor = undefined;
        } else {
          cursor = undefined;
        }
      }
    }

    function evalNodes(root: Record<string, unknown>): Record<string, unknown>[] {
      const valueMap = root.value_map as { input?: Record<string, unknown>; properties?: string[] } | undefined;
      const inner = valueMap?.input ?? root;
      const filters: Array<{ property: string; value: unknown }> = [];
      let label: string | undefined;
      let limit: number | undefined;
      let range: readonly [number, number] | undefined;
      let ids: Set<number> | undefined;
      let cursor: Record<string, unknown> | undefined = inner;
      while (cursor !== undefined) {
        if (cursor.has !== undefined) {
          const has = cursor.has as { input?: Record<string, unknown>; property: string; value: { string?: string } };
          filters.push({ property: has.property, value: has.value.string });
          cursor = has.input;
        } else if (cursor.has_label !== undefined) {
          const hl = cursor.has_label as { input?: Record<string, unknown>; label: string };
          label = hl.label;
          cursor = hl.input;
        } else if (cursor.nodes_where !== undefined) {
          const eq = (
            cursor.nodes_where as {
              predicate?: { eq?: { left?: { property?: string }; right?: { constant?: { string?: string } } } };
            }
          ).predicate?.eq;
          if (eq?.left?.property === "$label" && typeof eq.right?.constant?.string === "string") {
            label = eq.right.constant.string;
          }
          cursor = undefined;
        } else if (cursor.limit !== undefined) {
          const lim = cursor.limit as { input?: Record<string, unknown>; count: { literal: number } };
          limit = lim.count.literal;
          cursor = lim.input;
        } else if (cursor.range !== undefined) {
          const rng = cursor.range as { input?: Record<string, unknown>; start: { literal: number }; end: { literal: number } };
          range = [rng.start.literal, rng.end.literal];
          cursor = rng.input;
        } else if (cursor.nodes !== undefined) {
          const ref = (cursor.nodes as { reference?: unknown }).reference;
          if (ref !== null && typeof ref === "object" && Array.isArray((ref as { ids?: unknown[] }).ids)) {
            ids = new Set((ref as { ids: number[] }).ids);
          }
          cursor = undefined;
        } else {
          cursor = undefined;
        }
      }
      let rows = store.filter((node) => {
        if (ids !== undefined && !ids.has(node.$id)) return false;
        if (label !== undefined && node.$label !== label) return false;
        return filters.every((f) => node.props[f.property] === f.value);
      });
      if (range !== undefined) rows = rows.slice(range[0], range[1]);
      if (limit !== undefined) rows = rows.slice(0, limit);
      return rows.map((node) => ({ $id: node.$id, $label: node.$label, ...node.props }));
    }

    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "")) as Record<string, unknown>;
      if (body.request_type === "read") {
        const entries = (body.query as { read: { entries: Array<{ query: { name: string; root: Record<string, unknown> } }> } })
          .read.entries;
        const out: Record<string, unknown> = {};
        for (const entry of entries) {
          if (entry.query.root.get_index_operation !== undefined) {
            out[entry.query.name] = [
              {
                operation_id: "00000000-0000-0000-0000-000000000001",
                operation_kind: "drop",
                family: "text",
                index_id: "1",
                generation: "1",
                attempt: 1,
                status: "succeeded",
                stage: "finalize",
                progress: { entities: "0", input_bytes: "0", output_operations: "0", output_bytes: "0" }
              }
            ];
            continue;
          }
          auditTraversal(entry.query.root);
          out[entry.query.name] = evalNodes(entry.query.root);
        }
        return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
      }
      const entries = (
        body.query as {
          write: {
            entries: Array<{
              query: { name: string; root: Record<string, unknown> };
              condition?: { var_empty?: string };
            }>;
          };
        }
      ).write.entries;
      const out: Record<string, unknown> = {};
      for (const entry of entries) {
        if (entry.condition?.var_empty !== undefined) {
          const bound = out[entry.condition.var_empty];
          if (Array.isArray(bound) && bound.length > 0) {
            out[entry.query.name] = [];
            continue;
          }
        }
        const root = entry.query.root;
        if (root.create_index !== undefined) {
          const spec = (root.create_index as { spec: Record<string, { label?: string; property?: string }> }).spec;
          if (spec.node_equality?.label && spec.node_equality?.property) {
            activeNodeEq.add(`${spec.node_equality.label}.${spec.node_equality.property}`);
          }
          out[entry.query.name] = [{ kind: "already_active", index_id: "1", generation: "1" }];
        } else if (root.drop_index !== undefined) {
          out[entry.query.name] = [{ kind: "accepted", operation_id: "00000000-0000-0000-0000-000000000001", index_id: "1", generation: "1" }];
        } else if (root.drop !== undefined) {
          auditTraversal(root);
          const matched = evalNodes((root.drop as { input: Record<string, unknown> }).input);
          const matchedIds = new Set(matched.map((row) => row.$id as number));
          for (let i = store.length - 1; i >= 0; i -= 1) {
            if (matchedIds.has(store[i]!.$id)) store.splice(i, 1);
          }
          out[entry.query.name] = [matchedIds.size];
        } else if (root.value_map !== undefined && (root.value_map as { input: Record<string, unknown> }).input.add_n !== undefined) {
          const addNode = (
            root.value_map as {
              input: { add_n: { label: string; properties: Array<[string, Record<string, unknown>]> } };
            }
          ).input.add_n;
          const props: Record<string, unknown> = {};
          for (const [k, rawVal] of addNode.properties) {
            const v = (rawVal.value as Record<string, unknown> | undefined) ?? rawVal;
            props[k] = v.string ?? v.i64 ?? v.f64 ?? v.bool ?? v;
          }
          const created: SimNode = { $id: nextId++, $label: addNode.label, props };
          store.push(created);
          out[entry.query.name] = [{ $id: created.$id, $label: created.$label, ...created.props }];
        } else if (root.edge_properties !== undefined) {
          const addEdge = (
            root.edge_properties as {
              input: {
                add_e: {
                  input: { nodes: { reference: { ids?: number[]; id?: number } } };
                  label: string;
                  to: { id?: number; ids?: number[] };
                  properties: Array<[string, Record<string, unknown>]>;
                };
              };
            }
          ).input.add_e;
          const props: Record<string, unknown> = {};
          for (const [k, rawVal] of addEdge.properties) {
            const v = (rawVal.value as Record<string, unknown> | undefined) ?? rawVal;
            props[k] = v.string ?? v.i64 ?? v.f64 ?? v.bool ?? v;
          }
          const fromId = addEdge.input.nodes.reference.id ?? addEdge.input.nodes.reference.ids?.[0] ?? 1;
          const toId = addEdge.to.id ?? addEdge.to.ids?.[0] ?? 1;
          out[entry.query.name] = [{ $id: nextId++, $label: addEdge.label, $from: fromId, $to: toId, ...props }];
        } else {
          auditTraversal(root);
          out[entry.query.name] = evalNodes(root);
        }
      }
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" },
      fetchImpl
    });
    const transport = new HttpHelixGraphTransport(client, { dropDatabasePageSize: 2 });
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-rebuild-diag-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_seminole",
      context: ctx("corr_reg"),
      payload: {
        sourceCollectionId: "src_seminole",
        label: "Seminole County Sheriff",
        producer,
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/seminole",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);
    await ingestPassage(ledger, blobStore, derivativeStore, "ev_diag", "The task force agreement covers detention.");
    const events = await ledger.readAll();

    await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_diag",
      events,
      blobStore,
      derivativeStore
    });

    const unansweredAfterFirst = missingIndexes.filter((entry) => !activeNodeEq.has(`${entry.label}.${entry.property}`));
    expect(unboundedScans).toEqual([]);
    expect(unansweredAfterFirst).toEqual([]);
    expect(activeNodeEq.has(`${investigativeProjectionLabel}._db`)).toBe(true);
    expect(activeNodeEq.has(`${WATERMARK_NODE_LABEL}._db`)).toBe(true);
    expect(store.some((node) => node.props._db === "ws_foreign" && node.props.stableKey === "doc:foreign")).toBe(true);

    missingIndexes.length = 0;
    await rebuildHelixFromLedger({
      transport,
      databaseName: "ws_diag",
      events,
      blobStore,
      derivativeStore
    });

    expect(unboundedScans).toEqual([]);
    expect(missingIndexes).toEqual([]);
    expect(store.some((node) => node.props._db === "ws_foreign" && node.props.stableKey === "doc:foreign")).toBe(true);
  });

  it("invalidates watermarks before the first data-page deletion so an interrupted rebuild fails closed for readers and forces sync repair", async () => {
    interface SimNode {
      readonly $id: number;
      readonly $label: string;
      readonly props: Record<string, unknown>;
    }
    interface SimEdge {
      readonly $id: number;
      readonly $label: string;
      readonly $from: number;
      readonly $to: number;
      readonly props: Record<string, unknown>;
    }
    const store: SimNode[] = [];
    const edges: SimEdge[] = [];
    let nextId = 1;
    let failOnDataPageDropNumber: number | undefined;
    let dataPageDropCount = 0;

    function unwrapProps(entries: Array<[string, Record<string, unknown>]>): Record<string, unknown> {
      const props: Record<string, unknown> = {};
      for (const [k, rawVal] of entries) {
        const v = (rawVal.value as Record<string, unknown> | undefined) ?? rawVal;
        props[k] = v.string ?? v.i64 ?? v.f64 ?? v.bool ?? v;
      }
      return props;
    }

    function evalPredicate(props: Record<string, unknown>, predicate: Record<string, unknown>): boolean {
      if (predicate.and !== undefined) {
        const items = (predicate.and as { predicates: Record<string, unknown>[] }).predicates;
        return items.every((item) => evalPredicate(props, item));
      }
      if (predicate.gt !== undefined) {
        const cmp = predicate.gt as { left: { property: string }; right: { constant: Record<string, unknown> } };
        const rhs = cmp.right.constant.string ?? cmp.right.constant.i64;
        const lhs = props[cmp.left.property];
        return typeof lhs === typeof rhs && (lhs as string | number) > (rhs as string | number);
      }
      if (predicate.gte !== undefined) {
        const cmp = predicate.gte as { left: { property: string }; right: { constant: Record<string, unknown> } };
        const rhs = cmp.right.constant.i64 ?? cmp.right.constant.string;
        const lhs = props[cmp.left.property];
        return typeof lhs === typeof rhs && (lhs as string | number) >= (rhs as string | number);
      }
      if (predicate.lt !== undefined) {
        const cmp = predicate.lt as { left: { property: string }; right: { constant: Record<string, unknown> } };
        const rhs = cmp.right.constant.i64 ?? cmp.right.constant.string;
        const lhs = props[cmp.left.property];
        return typeof lhs === typeof rhs && (lhs as string | number) < (rhs as string | number);
      }
      if (predicate.eq !== undefined) {
        const cmp = predicate.eq as { left: { property: string }; right: { constant: Record<string, unknown> } };
        const rhs = cmp.right.constant.i64 ?? cmp.right.constant.string;
        return props[cmp.left.property] === rhs;
      }
      if (predicate.is_in !== undefined) {
        const cmp = predicate.is_in as {
          value: { property: string };
          values: { constant: { string_array?: string[] } };
        };
        const list = cmp.values.constant.string_array ?? [];
        return typeof props[cmp.value.property] === "string" && list.includes(props[cmp.value.property] as string);
      }
      return true;
    }

    function evalTraversal(root: Record<string, unknown>): Record<string, unknown>[] {
      const isEdge = root.edge_properties !== undefined;
      const inner = (root.value_map as { input?: Record<string, unknown> } | undefined)?.input ??
        (root.edge_properties as { input?: Record<string, unknown> } | undefined)?.input ??
        root;
      const filters: Array<{ property: string; value: unknown }> = [];
      const predicates: Record<string, unknown>[] = [];
      let label: string | undefined;
      let limit: number | undefined;
      let range: readonly [number, number] | undefined;
      let orderBy: { property: string; order: string } | undefined;
      let ids: Set<number> | undefined;
      let cursor: Record<string, unknown> | undefined = inner;
      while (cursor !== undefined) {
        if (cursor.has !== undefined) {
          const has = cursor.has as { input?: Record<string, unknown>; property: string; value: Record<string, unknown> };
          filters.push({ property: has.property, value: has.value.string ?? has.value.i64 ?? has.value.bool });
          cursor = has.input;
        } else if (cursor.where !== undefined) {
          const wh = cursor.where as { input?: Record<string, unknown>; predicate: Record<string, unknown> };
          predicates.push(wh.predicate);
          cursor = wh.input;
        } else if (cursor.has_label !== undefined || cursor.edge_has_label !== undefined) {
          const hl = (cursor.has_label ?? cursor.edge_has_label) as { input?: Record<string, unknown>; label: string };
          label = hl.label;
          cursor = hl.input;
        } else if (cursor.nodes_where !== undefined || cursor.edges_where !== undefined) {
          const eq = (
            (cursor.nodes_where ?? cursor.edges_where) as {
              predicate?: { eq?: { left?: { property?: string }; right?: { constant?: { string?: string } } } };
            }
          ).predicate?.eq;
          if (eq?.left?.property === "$label" && typeof eq.right?.constant?.string === "string") {
            label = eq.right.constant.string;
          }
          cursor = undefined;
        } else if (cursor.order_by !== undefined) {
          const ob = cursor.order_by as { input?: Record<string, unknown>; property: string; order: string };
          orderBy = { property: ob.property, order: ob.order };
          cursor = ob.input;
        } else if (cursor.order_by_multiple !== undefined) {
          const obm = cursor.order_by_multiple as {
            input?: Record<string, unknown>;
            orderings: Array<[string, string]>;
          };
          if (obm.orderings[0] !== undefined) {
            orderBy = { property: obm.orderings[0][0], order: obm.orderings[0][1] };
          }
          cursor = obm.input;
        } else if (cursor.limit !== undefined) {
          const lim = cursor.limit as { input?: Record<string, unknown>; count: { literal: number } };
          limit = lim.count.literal;
          cursor = lim.input;
        } else if (cursor.range !== undefined) {
          const rng = cursor.range as { input?: Record<string, unknown>; start: { literal: number }; end: { literal: number } };
          range = [rng.start.literal, rng.end.literal];
          cursor = rng.input;
        } else if (cursor.nodes !== undefined || cursor.edges !== undefined) {
          const ref = ((cursor.nodes ?? cursor.edges) as { reference?: unknown }).reference;
          if (ref !== null && typeof ref === "object" && Array.isArray((ref as { ids?: unknown[] }).ids)) {
            ids = new Set((ref as { ids: number[] }).ids);
          }
          cursor = undefined;
        } else {
          cursor = undefined;
        }
      }
      let rows: Record<string, unknown>[] = isEdge
        ? edges
            .filter((edge) => {
              if (ids !== undefined && !ids.has(edge.$id)) return false;
              if (label !== undefined && edge.$label !== label) return false;
              return filters.every((f) => edge.props[f.property] === f.value) &&
                predicates.every((p) => evalPredicate(edge.props, p));
            })
            .map((edge) => ({ $id: edge.$id, $label: edge.$label, $from: edge.$from, $to: edge.$to, ...edge.props }))
        : store
            .filter((node) => {
              if (ids !== undefined && !ids.has(node.$id)) return false;
              if (label !== undefined && node.$label !== label) return false;
              return filters.every((f) => node.props[f.property] === f.value) &&
                predicates.every((p) => evalPredicate(node.props, p));
            })
            .map((node) => ({ $id: node.$id, $label: node.$label, ...node.props }));
      if (orderBy !== undefined) {
        const { property, order } = orderBy;
        rows = [...rows].sort((left, right) => {
          const lv = left[property];
          const rv = right[property];
          if (lv === rv) return 0;
          const cmp = (lv as string | number) < (rv as string | number) ? -1 : 1;
          return order === "desc" ? -cmp : cmp;
        });
      }
      if (range !== undefined) rows = rows.slice(range[0], range[1]);
      if (limit !== undefined) rows = rows.slice(0, limit);
      return rows;
    }

    const fetchImpl: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/healthz") || urlStr.endsWith("/readyz")) {
        return new Response(
          JSON.stringify({ ready: true, mode: "writer", storage: "open", index_runtime: "ready" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const body = JSON.parse(String(init?.body ?? "")) as Record<string, unknown>;
      if (body.request_type === "read") {
        const entries = (body.query as { read: { entries: Array<{ query: { name: string; root: Record<string, unknown> } }> } })
          .read.entries;
        const out: Record<string, unknown> = {};
        for (const entry of entries) {
          if (entry.query.root.get_index_operation !== undefined) {
            out[entry.query.name] = [
              {
                operation_id: "00000000-0000-0000-0000-000000000001",
                operation_kind: "drop",
                family: "text",
                index_id: "1",
                generation: "1",
                attempt: 1,
                status: "succeeded",
                stage: "finalize",
                progress: { entities: "0", input_bytes: "0", output_operations: "0", output_bytes: "0" }
              }
            ];
            continue;
          }
          out[entry.query.name] = evalTraversal(entry.query.root);
        }
        return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
      }
      const entries = (
        body.query as {
          write: {
            entries: Array<{
              query: { name: string; root: Record<string, unknown> };
              condition?: { var_empty?: string };
            }>;
          };
        }
      ).write.entries;
      const out: Record<string, unknown> = {};
      for (const entry of entries) {
        if (entry.condition?.var_empty !== undefined) {
          const bound = out[entry.condition.var_empty];
          if (Array.isArray(bound) && bound.length > 0) {
            out[entry.query.name] = [];
            continue;
          }
        }
        const root = entry.query.root;
        if (root.create_index !== undefined) {
          out[entry.query.name] = [{ kind: "already_active", index_id: "1", generation: "1" }];
        } else if (root.drop_index !== undefined) {
          out[entry.query.name] = [
            { kind: "accepted", operation_id: "00000000-0000-0000-0000-000000000001", index_id: "1", generation: "1" }
          ];
        } else if (root.drop !== undefined) {
          const isPointIdDrop = JSON.stringify(root).includes(`"ids"`);
          if (isPointIdDrop) {
            dataPageDropCount += 1;
            if (failOnDataPageDropNumber !== undefined && dataPageDropCount === failOnDataPageDropNumber) {
              throw new Error("simulated failure after first data-page deletion commit");
            }
          }
          const matched = evalTraversal((root.drop as { input: Record<string, unknown> }).input);
          const matchedIds = new Set(matched.map((row) => row.$id as number));
          for (let i = store.length - 1; i >= 0; i -= 1) {
            if (matchedIds.has(store[i]!.$id)) store.splice(i, 1);
          }
          for (let i = edges.length - 1; i >= 0; i -= 1) {
            if (matchedIds.has(edges[i]!.$from) || matchedIds.has(edges[i]!.$to)) edges.splice(i, 1);
          }
          out[entry.query.name] = [matchedIds.size];
        } else if (root.add_n !== undefined) {
          const addNode = root.add_n as { label: string; properties: Array<[string, Record<string, unknown>]> };
          const created: SimNode = { $id: nextId++, $label: addNode.label, props: unwrapProps(addNode.properties) };
          store.push(created);
          out[entry.query.name] = [{ $id: created.$id, $label: created.$label, ...created.props }];
        } else if (root.value_map !== undefined && (root.value_map as { input: Record<string, unknown> }).input.add_n !== undefined) {
          const addNode = (
            root.value_map as {
              input: { add_n: { label: string; properties: Array<[string, Record<string, unknown>]> } };
            }
          ).input.add_n;
          const created: SimNode = { $id: nextId++, $label: addNode.label, props: unwrapProps(addNode.properties) };
          store.push(created);
          out[entry.query.name] = [{ $id: created.$id, $label: created.$label, ...created.props }];
        } else if (root.value_map !== undefined && (root.value_map as { input: { nodes?: { reference?: { var?: string } } } }).input.nodes?.reference?.var !== undefined) {
          const varName = (root.value_map as { input: { nodes: { reference: { var: string } } } }).input.nodes.reference.var;
          out[entry.query.name] = out[varName] ?? [];
        } else if (root.add_e !== undefined || root.edge_properties !== undefined) {
          const addEdge = (
            root.add_e ??
            (root.edge_properties as { input: { add_e: unknown } }).input.add_e
          ) as {
            input: { nodes: { reference: { ids?: number[]; id?: number; var?: string } } };
            label: string;
            to: { id?: number; ids?: number[]; var?: string };
            properties: Array<[string, Record<string, unknown>]>;
          };
          const resolveEndpoint = (ref: { ids?: number[]; id?: number; var?: string }): number => {
            if (ref.var !== undefined) {
              const rows = out[ref.var] as Array<{ $id: number }> | undefined;
              return rows?.[0]?.$id ?? 1;
            }
            return ref.id ?? ref.ids?.[0] ?? 1;
          };
          const created: SimEdge = {
            $id: nextId++,
            $label: addEdge.label,
            $from: resolveEndpoint(addEdge.input.nodes.reference),
            $to: resolveEndpoint(addEdge.to),
            props: unwrapProps(addEdge.properties)
          };
          edges.push(created);
          out[entry.query.name] = [{ $id: created.$id, $label: created.$label, $from: created.$from, $to: created.$to, ...created.props }];
        } else {
          out[entry.query.name] = evalTraversal(root);
        }
      }
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = new HelixClient({
      url: "http://127.0.0.1:6969",
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" },
      fetchImpl
    });
    const transport = new HttpHelixGraphTransport(client, { dropDatabasePageSize: 2 });
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-rebuild-interrupt-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_seminole",
      context: ctx("corr_reg"),
      payload: {
        sourceCollectionId: "src_seminole",
        label: "Seminole County Sheriff",
        producer,
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/seminole",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);
    await ingestPassage(ledger, blobStore, derivativeStore, "ev_first", "First 287(g) document text.");
    await ingestPassage(ledger, blobStore, derivativeStore, "ev_second", "Second 287(g) document text.");
    const events = await ledger.readAll();

    await rebuildHelixFromLedger({ transport, databaseName: "ws_interrupt", events, blobStore, derivativeStore });
    const baseline = await readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_interrupt", ledger });
    expect(baseline.documents).toHaveLength(2);

    dataPageDropCount = 0;
    failOnDataPageDropNumber = 2;
    await expect(
      rebuildHelixFromLedger({ transport, databaseName: "ws_interrupt", events, blobStore, derivativeStore })
    ).rejects.toThrow(/simulated failure after first data-page deletion commit/);

    expect(store.some((node) => node.$label === WATERMARK_NODE_LABEL && node.props._db === "ws_interrupt")).toBe(false);
    expect(store.some((node) => node.$label === investigativeProjectionLabel && node.props._db === "ws_interrupt")).toBe(true);

    await expect(
      readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_interrupt", ledger })
    ).rejects.toThrow(HelixProjectionLagError);

    failOnDataPageDropNumber = undefined;
    const repaired = await syncLedgerToHelix({ transport, databaseName: "ws_interrupt", ledger, blobStore, derivativeStore });
    expect(repaired.nodesInserted).toBeGreaterThan(0);

    const restored = await readOntologyWorkspaceFromHelix({ transport, databaseName: "ws_interrupt", ledger });
    expect(restored.documents).toHaveLength(2);
  });
});

describe("WAL flush default", () => {
  it("leaves Compose on the server default and documents the opt-in crash tradeoff", () => {
    const compose = readFileSync(join(repoRoot, "ops/helix/docker-compose.yml"), "utf8");
    const assigned = compose.split("\n").some((line) => /^\s*HELIX_WAL_FLUSH_INTERVAL_MS\s*[:=]/.test(line));
    expect(assigned).toBe(false);
    const runbook = readFileSync(join(repoRoot, "docs/ops/helix-t5600.md"), "utf8");
    expect(runbook).toContain("### WAL flush interval");
    expect(runbook).toContain("HELIX_WAL_FLUSH_INTERVAL_MS");
    expect(runbook.toLowerCase()).toContain("opt-in");
    expect(runbook.toLowerCase()).toContain("crash");
  });
});

describe("HelixDB fork image pin", () => {
  const pinnedForkRef =
    "ghcr.io/thomsendrake/helix-db@sha256:f66d89b7e09b759fe308ec38f7597a9a2272394134ab0def963be1f37982bf8c";
  const officialRollbackRef =
    "ghcr.io/helixdb/helixdb:v0.0.23@sha256:9c1678ad89746689eac5da74927476267737a26345a08313db27c674afe553ac";

  it("pins the verified ThomsenDrake/helix-db fork digest in Compose and documents upstream PRs and rollback", () => {
    const compose = readFileSync(join(repoRoot, "ops/helix/docker-compose.yml"), "utf8");
    expect(compose).toContain(`image: ${pinnedForkRef}`);
    expect(compose).toContain('HELIX_SST_COMPRESSION: "zstd"');
    expect(compose).toContain('127.0.0.1:${HELIX_HOST_PORT:-6969}:8080');
    expect(compose).toContain('DO_NOT_TRACK: "1"');
    expect(compose).toContain('HELIX_TELEMETRY_LEVEL: "off"');

    const runbook = readFileSync(join(repoRoot, "docs/ops/helix-t5600.md"), "utf8");
    expect(runbook).toContain(pinnedForkRef);
    expect(runbook).toContain("ThomsenDrake/helix-db@cestus-deploy");
    expect(runbook).toContain("507434d2");
    for (const pr of ["#1401", "#1402", "#1479", "#1482", "#1483"]) {
      expect(runbook).toContain(pr);
    }
    expect(runbook).toContain("ghcr.io/helixdb/helixdb");
    expect(runbook).toContain(officialRollbackRef);
    expect(runbook).toContain("ops/helix/docker-compose.arm64.yml");

    const arm64Override = readFileSync(join(repoRoot, "ops/helix/docker-compose.arm64.yml"), "utf8");
    expect(arm64Override).toContain(`image: ${officialRollbackRef}`);

    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    expect(readme).toContain("ops/helix/docker-compose.arm64.yml");
  });
});

const liveUrl = process.env.HELIX_LIVE_TEST_URL;

describe.runIf(Boolean(liveUrl))("live stableKey index parity", () => {
  it("keeps passage graph rows and BM25 hits across a rebuild that installs the indexes", async () => {
    const env = { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };
    const client = new HelixClient({ url: liveUrl!, env });
    const transport = new HttpHelixGraphTransport(client);
    const databaseName = `ws_stable_key_live_${Date.now()}`;
    const { events, projection } = await projectPassage(transport, databaseName);
    const contains = () => queryHelixPassages(client, { databaseName, terms: ["task force"] });
    const bm25 = () => queryHelixPassagesByBm25(client, { databaseName, query: "task force" });
    const beforeContains = await contains();
    const beforeBm25 = await bm25();
    const beforeGraph = await graphSnapshot(transport, databaseName);
    expect(beforeContains.hits.length).toBeGreaterThan(0);
    expect(beforeBm25.hits.length).toBeGreaterThan(0);
    await rebuildHelixFromLedger({ ...projection, events });
    expect(await contains()).toEqual(beforeContains);
    expect(await bm25()).toEqual(beforeBm25);
    expect(await graphSnapshot(transport, databaseName)).toEqual(beforeGraph);
    await client.close();
  });
});

class RecordingTransport extends InMemoryHelixGraphTransport {
  readonly events: string[] = [];

  override async ensureStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    this.events.push("equality-ensure");
    await super.ensureStableKeyEqualityIndex(spec);
  }

  override async recreateStableKeyEqualityIndex(spec: StableKeyEqualityIndexSpec): Promise<void> {
    this.events.push("equality-recreate");
    await super.recreateStableKeyEqualityIndex(spec);
  }

  override async ensureRangeIndex(spec: RangeIndexSpec): Promise<void> {
    this.events.push("range-ensure");
    await super.ensureRangeIndex(spec);
  }

  override async recreateRangeIndex(spec: RangeIndexSpec): Promise<void> {
    this.events.push("range-recreate");
    await super.recreateRangeIndex(spec);
  }

  override async ensureNodeTextIndex(spec: Parameters<InMemoryHelixGraphTransport["ensureNodeTextIndex"]>[0]): Promise<void> {
    this.events.push("text");
    await super.ensureNodeTextIndex(spec);
  }

  override async recreateNodeTextIndex(spec: Parameters<InMemoryHelixGraphTransport["recreateNodeTextIndex"]>[0]): Promise<void> {
    this.events.push("text");
    await super.recreateNodeTextIndex(spec);
  }

  override async insertNode(
    databaseName: string,
    label: string,
    stableKey: string,
    properties: Parameters<InMemoryHelixGraphTransport["insertNode"]>[3]
  ) {
    this.events.push(label === WATERMARK_NODE_LABEL ? "watermark" : "row");
    return super.insertNode(databaseName, label, stableKey, properties);
  }
}

function indexKey(spec: StableKeyEqualityIndexSpec): string {
  return spec.property === undefined || spec.property === "stableKey"
    ? `${spec.kind}:${spec.label}`
    : `${spec.kind}:${spec.label}:${spec.property}`;
}

async function projectPassage(transport: InMemoryHelixGraphTransport | HttpHelixGraphTransport, databaseName: string) {
  const ledger = new InMemoryEventLedger();
  const dir = mkdtempSync(join(tmpdir(), "cestus-stable-key-"));
  tempDirs.push(dir);
  const blobStore = new FileBlobStore(join(dir, "blobs"));
  const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
  await ledger.append({
    type: "ingestion.source.registered",
    version: 1,
    streamId: "ingestion_source_src_seminole",
    context: ctx("corr_reg"),
    payload: {
      sourceCollectionId: "src_seminole",
      label: "Seminole County Sheriff",
      producer,
      mode: "read-only",
      adapter: { name: "local-filesystem", version: "1.0.0" },
      rootUri: "file:///synthetic/seminole",
      workspaceUri: "file:///synthetic/workspace"
    }
  } as AppendableKnowledgeEvent<"ingestion.source.registered">);
  await ingestPassage(ledger, blobStore, derivativeStore, "ev_statute", "The 287(g) task force agreement covers detention.");
  const events = await ledger.readAll();
  const projection = { transport, databaseName, events, blobStore, derivativeStore, incrementalOnly: true as const };
  await syncLedgerToHelix(projection);
  return { events, projection };
}

async function retrieval(transport: InMemoryHelixGraphTransport, databaseName: string) {
  const client = stubbedBm25Client(transport, databaseName);
  const contains = await queryHelixPassages(client, { databaseName, terms: ["task force"] });
  const bm25 = await queryHelixPassagesByBm25(client, { databaseName, query: "task force" });
  return {
    contains: contains.hits.map((hit) => ({ passageId: hit.passageId, evidenceId: hit.evidenceId })),
    bm25: bm25.hits.map((hit) => ({ passageId: hit.passageId, score: hit.score }))
  };
}

async function graphSnapshot(transport: InMemoryHelixGraphTransport | HttpHelixGraphTransport, databaseName: string) {
  const nodes = [];
  for (const spec of CESTUS_STABLE_KEY_EQUALITY_INDEXES) {
    if (spec.kind !== "node") continue;
    for (const node of await transport.findNodesByLabel(databaseName, spec.label)) {
      nodes.push({ label: node.label, stableKey: node.stableKey, properties: node.properties });
    }
  }
  const edges = [];
  for (const spec of CESTUS_STABLE_KEY_EQUALITY_INDEXES) {
    if (spec.kind !== "edge") continue;
    for (const edge of await transport.findEdgesByLabel(databaseName, spec.label)) {
      edges.push({
        label: edge.label,
        stableKey: edge.stableKey,
        fromStableKey: edge.fromStableKey,
        toStableKey: edge.toStableKey,
        properties: edge.properties
      });
    }
  }
  const ordered = (rows: readonly unknown[]) =>
    [...rows].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return { nodes: ordered(nodes), edges: ordered(edges) };
}

function stubbedBm25Client(transport: InMemoryHelixGraphTransport, databaseName: string): HelixReadClient {
  return {
    async executeRead<R>(batch: ReadBatch): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes("text_search_nodes")) {
        if (!transport.hasActiveNodeTextIndex("Passage", "text")) {
          throw new HelixTextIndexError("index_not_found", "Helix text index Passage.text is not active (index_not_found).");
        }
        const queryText = /"query_text":\{"value":\{"string":"((?:\\.|[^"\\])*)"\}/.exec(json)?.[1] ?? "";
        const tokens = new Set(helixTextQueryTokens(queryText));
        const passages = (await transport.findNodesByLabel(databaseName, "Passage"))
          .filter((node) => node.databaseName === databaseName)
          .filter((node) => helixTextTokens(String(node.properties.text ?? "")).some((token) => tokens.has(token)))
          .sort((left, right) => left.stableKey.localeCompare(right.stableKey))
          .map((node) => ({ $id: node.engineId, $label: node.label, $score: 1, ...node.properties }));
        return { passages } as R;
      }
      return transport.executeRead(batch);
    }
  };
}

async function ingestPassage(
  ledger: InMemoryEventLedger,
  blobStore: FileBlobStore,
  derivativeStore: FileBlobStore,
  evidenceId: string,
  text: string
): Promise<void> {
  const storedBlob = await blobStore.put(Buffer.from(text, "utf8"));
  const parseJobId = `parse_${evidenceId}`;
  const artifact = {
    schemaVersion: "evidence-extraction.v1" as const,
    extractionId: parseJobId,
    evidenceId,
    sourceContentHash: storedBlob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "text" as const,
    text,
    passages: [{ locator: { kind: "text" as const, block: 1, start: 0, end: text.length }, text }]
  };
  const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${evidenceId}`,
    context: ctx(`corr_${evidenceId}`),
    payload: {
      evidenceId,
      source: { kind: "file", label: `${evidenceId}.txt`, uri: `file:///synthetic/${evidenceId}.txt` },
      contentHash: storedBlob.contentHash,
      mediaType: "text/plain",
      sizeBytes: storedBlob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_src_seminole_${evidenceId}`,
    context: ctx(`corr_link_${evidenceId}`),
    payload: {
      sourceCollectionId: "src_seminole",
      importBatchId: "imp_001",
      evidenceId,
      contentHash: storedBlob.contentHash,
      producer,
      occurrenceIds: [`occ_${evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId: "src_seminole",
      importBatchId: "imp_001",
      evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: storedDerivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-11-28T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
}

function ctx(correlationId: string) {
  return {
    actor,
    occurredAt: "2026-11-28T00:00:00.000Z",
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}
