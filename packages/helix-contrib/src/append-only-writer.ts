import { Predicate, g, readBatch } from "@helix-db/helix-db";
import { EndpointAllowlist, type EndpointAllowlistRule } from "./allowlist.js";
import {
  HelixClientError,
  helixNodeLookupKey,
  storedNodesFromReadRows,
  type FreshReplayEdge,
  type FreshReplayNode,
  type HelixEdgeKeySelector,
  type HelixGraphTransport,
  type HelixHealthStatus,
  type HelixNodeSelector,
  type HelixPropertyFilter,
  type StoredHelixEdge,
  type StoredHelixNode
} from "./client.js";
import {
  isValidContentHash,
  provenanceRecordsEqual,
  sha256ContentHash,
  validateElementProvenance,
  type ContentHash,
  type ElementProvenance
} from "./provenance.js";
import {
  prepareTextSpanNode,
  type ScalarPropertyValue,
  type TextSpanNodeInput,
  type VectorPropertyValue
} from "./text-span.js";
import {
  HelixVectorIndexError,
  f32ArraysEqual,
  normalizeNodeVectorIndexSpecs,
  type NodeVectorIndexSpec
} from "./vector-index.js";
import {
  normalizeStableKeyEqualityIndexSpecs,
  type StableKeyEqualityIndexSpec
} from "./equality-index.js";
import {
  isUnsupportedRangeQueryError,
  normalizeRangeIndexSpecs,
  queryNodeRangePage,
  type NormalizedRangeIndexSpec,
  type RangeIndexSpec
} from "./range-index.js";
import { readNodesByLabel, type HelixReadClient } from "./read-query.js";
import {
  normalizeNodeTextIndexSpecs,
  type NodeTextIndexSpec
} from "./text-index.js";

export const PROVENANCE_PROPERTY_KEYS = Object.freeze([
  "_db",
  "stableKey",
  "sourceId",
  "sourceEventId",
  "contentHash",
  "authorityId",
  "locator"
] as const);

export const WATERMARK_NODE_LABEL = "_AppendOnlyWatermark";
export const DEFAULT_WATERMARK_AUDIT_TAIL = 5;
export const REPLAY_CHUNK_MAX_ENTRIES = 1024;
export const REPLAY_CHUNK_MAX_BYTES = 768 * 1024;
const REPLAY_CHUNK_ENTRY_OVERHEAD_BYTES = 512;

export interface RebuildOptions {
  readonly recreateEqualityIndexes?: boolean;
  readonly recreateRangeIndexes?: boolean;
  readonly recreateVectorIndexes?: boolean;
  readonly previousVectorIndexes?: readonly NodeVectorIndexSpec[];
  readonly dropUnusedVectorIndexes?: readonly NodeVectorIndexSpec[];
}

export interface PruneWatermarksResult {
  readonly pruned: boolean;
  readonly cutoffRevision?: number;
}

export interface DropDerivedElementsInput {
  readonly databaseName: string;
  readonly nodeFilters: readonly HelixPropertyFilter[];
  readonly edgeSelectors?: readonly HelixEdgeKeySelector[];
  readonly verifyZeroNodeFilters: readonly HelixPropertyFilter[];
}

export interface DropDerivedElementsResult {
  readonly verifiedClean: boolean;
  readonly residualNodeCount: number;
}

export class HelixAppendOnlyError extends Error {
  readonly code = "HELIX_APPEND_ONLY_VIOLATION";

  constructor(message: string) {
    super(message);
    this.name = "HelixAppendOnlyError";
  }
}

export class HelixWatermarkReadError extends Error {
  readonly code = "HELIX_WATERMARK_UNREADABLE";

  constructor(message: string) {
    super(message);
    this.name = "HelixWatermarkReadError";
  }
}

export interface AppendNodeInput {
  readonly label: string;
  readonly stableKey: string;
  readonly provenance: ElementProvenance;
  readonly properties?: Readonly<Record<string, ScalarPropertyValue>>;
  readonly vectors?: Readonly<Record<string, VectorPropertyValue>>;
  readonly supersedesAuthorityIds?: readonly string[];
}

export interface AppendEdgeInput {
  readonly edgeLabel: string;
  readonly stableKey: string;
  readonly from: {
    readonly label: string;
    readonly stableKey: string;
  };
  readonly to: {
    readonly label: string;
    readonly stableKey: string;
  };
  readonly provenance: ElementProvenance;
  readonly properties?: Readonly<Record<string, ScalarPropertyValue>>;
}

export type ReplayLogEntry =
  | ({ readonly kind: "node" } & AppendNodeInput)
  | ({ readonly kind: "text-span" } & TextSpanNodeInput)
  | ({ readonly kind: "edge" } & AppendEdgeInput);

export interface AppendWriteResult<T> {
  readonly inserted: boolean;
  readonly superseded?: boolean;
  readonly record: T;
}

export interface WatermarkRecordInput {
  readonly revision: number;
  readonly lastAuthorityId: string;
  readonly logDigest: ContentHash;
  readonly provenance: ElementProvenance;
}

export interface StoredWatermarkRecord {
  readonly revision: number;
  readonly lastAuthorityId: string;
  readonly logDigest: ContentHash;
  readonly stableKey: string;
}

export interface RebuildFingerprint {
  readonly databaseName: string;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly nodeCountsByLabel: Readonly<Record<string, number>>;
  readonly edgeCountsByLabel: Readonly<Record<string, number>>;
  readonly provenanceDigest: ContentHash;
  readonly sourceIds: readonly string[];
  readonly contentHashes: readonly ContentHash[];
  readonly authorityIds: readonly string[];
}

export interface AppendOnlyHelixWriterOptions {
  readonly transport: HelixGraphTransport;
  readonly databaseName: string;
  readonly allowlist: EndpointAllowlist | readonly EndpointAllowlistRule[];
  readonly textIndexes?: readonly NodeTextIndexSpec[];
  readonly equalityIndexes?: readonly StableKeyEqualityIndexSpec[];
  readonly rangeIndexes?: readonly RangeIndexSpec[];
  readonly vectorIndexes?: readonly NodeVectorIndexSpec[];
}

export class AppendOnlyHelixWriter {
  readonly databaseName: string;
  readonly endpoint: string;
  private readonly transport: HelixGraphTransport;
  private readonly allowlist: EndpointAllowlist;
  private readonly textIndexes: readonly NodeTextIndexSpec[];
  private readonly equalityIndexes: readonly StableKeyEqualityIndexSpec[];
  private readonly rangeIndexes: readonly NormalizedRangeIndexSpec[];
  private readonly vectorIndexes: readonly NodeVectorIndexSpec[];

  constructor(options: AppendOnlyHelixWriterOptions) {
    if (options.databaseName.trim().length === 0) {
      throw new HelixAppendOnlyError("databaseName must be a non-empty string.");
    }
    this.databaseName = options.databaseName;
    this.transport = options.transport;
    this.endpoint = options.transport.endpoint;
    this.allowlist =
      options.allowlist instanceof EndpointAllowlist
        ? options.allowlist
        : new EndpointAllowlist(options.allowlist);
    this.textIndexes = normalizeNodeTextIndexSpecs(options.textIndexes ?? []);
    this.equalityIndexes = normalizeStableKeyEqualityIndexSpecs(options.equalityIndexes ?? []);
    this.rangeIndexes = normalizeRangeIndexSpecs(options.rangeIndexes ?? []);
    this.vectorIndexes = normalizeNodeVectorIndexSpecs(options.vectorIndexes ?? []);
  }

  healthCheck(): Promise<HelixHealthStatus> {
    return this.transport.healthCheck();
  }

  async appendNode(input: AppendNodeInput): Promise<AppendWriteResult<StoredHelixNode>> {
    this.transport.assertWritePreconditions();
    assertNonEmpty("label", input.label);
    assertNonEmpty("stableKey", input.stableKey);
    if (input.label === WATERMARK_NODE_LABEL) {
      throw new HelixAppendOnlyError("Use appendWatermark() for watermark records.");
    }
    const provenance = validateElementProvenance(input.provenance);
    const properties = buildElementProperties(provenance, input.properties);
    const vectors = validateElementVectors(input.vectors, properties);
    const supersedes = validateSupersedesAuthorityIds(input.supersedesAuthorityIds, provenance.authorityId);
    const existing = await this.transport.findNode(this.databaseName, input.label, input.stableKey);
    if (existing !== undefined) {
      const existingProvenance = extractElementProvenance(existing.properties);
      if (existingProvenance !== undefined && provenanceRecordsEqual(existingProvenance, provenance)) {
        assertReplayProperties(existing.properties, properties);
        assertReplayVectors(existing.vectors, vectors);
        return Object.freeze({ inserted: false, superseded: false, record: existing });
      }
      if (
        existingProvenance !== undefined &&
        existingProvenance.sourceId === provenance.sourceId &&
        existingProvenance.authorityId !== provenance.authorityId &&
        supersedes.includes(existingProvenance.authorityId)
      ) {
        const stalePropertyKeys = [
          ...Object.keys(existing.properties).filter(
            (key) => key !== "_db" && key !== "stableKey" && !Object.hasOwn(properties, key)
          ),
          ...Object.keys(existing.vectors ?? {}).filter(
            (key) => vectors === undefined || !Object.hasOwn(vectors, key)
          )
        ];
        const updated = await this.transport.supersedeNode(
          this.databaseName,
          input.label,
          input.stableKey,
          properties,
          stalePropertyKeys,
          vectors
        );
        return Object.freeze({ inserted: false, superseded: true, record: updated });
      }
      throw new HelixAppendOnlyError(
        `Refusing to overwrite recorded node (${input.label}:${input.stableKey}) with conflicting provenance.`
      );
    }
    const inserted = await this.transport.insertNode(
      this.databaseName,
      input.label,
      input.stableKey,
      properties,
      vectors
    );
    return Object.freeze({ inserted: true, superseded: false, record: inserted });
  }

  async appendTextSpan(input: TextSpanNodeInput): Promise<AppendWriteResult<StoredHelixNode>> {
    const prepared = prepareTextSpanNode(input);
    return this.appendNode({
      label: prepared.label,
      stableKey: prepared.stableKey,
      provenance: prepared.provenance,
      properties: prepared.properties,
      ...(prepared.vectors === undefined ? {} : { vectors: prepared.vectors })
    });
  }

  async appendEdge(input: AppendEdgeInput): Promise<AppendWriteResult<StoredHelixEdge>> {
    this.transport.assertWritePreconditions();
    assertNonEmpty("edgeLabel", input.edgeLabel);
    assertNonEmpty("stableKey", input.stableKey);
    assertNonEmpty("from.label", input.from.label);
    assertNonEmpty("from.stableKey", input.from.stableKey);
    assertNonEmpty("to.label", input.to.label);
    assertNonEmpty("to.stableKey", input.to.stableKey);

    this.allowlist.assertAllowed(input.from.label, input.edgeLabel, input.to.label);
    const provenance = validateElementProvenance(input.provenance);
    const properties = buildElementProperties(provenance, input.properties);

    const existing = await this.transport.findEdge(this.databaseName, input.edgeLabel, input.stableKey);
    if (existing !== undefined) {
      const existingProvenance = extractElementProvenance(existing.properties);
      if (
        existingProvenance === undefined ||
        !provenanceRecordsEqual(existingProvenance, provenance) ||
        (existing.fromStableKey !== undefined && existing.fromStableKey !== input.from.stableKey) ||
        (existing.toStableKey !== undefined && existing.toStableKey !== input.to.stableKey)
      ) {
        throw new HelixAppendOnlyError(
          `Refusing to overwrite recorded edge (${input.edgeLabel}:${input.stableKey}) with conflicting provenance or endpoints.`
        );
      }
      assertReplayProperties(existing.properties, properties);
      return Object.freeze({ inserted: false, record: existing });
    }

    const inserted = await this.transport.insertEdge({
      databaseName: this.databaseName,
      fromLabel: input.from.label,
      fromStableKey: input.from.stableKey,
      edgeLabel: input.edgeLabel,
      stableKey: input.stableKey,
      toLabel: input.to.label,
      toStableKey: input.to.stableKey,
      properties
    });
    return Object.freeze({ inserted: true, record: inserted });
  }

  async appendWatermark(input: WatermarkRecordInput): Promise<AppendWriteResult<StoredWatermarkRecord>> {
    this.transport.assertWritePreconditions();
    const { stableKey, properties } = this.prepareWatermark(input);
    let inserted: boolean;
    if (this.transport.insertNodeIfAbsent) {
      const result = await this.transport.insertNodeIfAbsent(this.databaseName, { label: WATERMARK_NODE_LABEL, stableKey, properties });
      assertReplayProperties(result.record.properties, properties);
      inserted = result.inserted;
    } else {
      const existing = await this.transport.findNode(this.databaseName, WATERMARK_NODE_LABEL, stableKey);
      inserted = existing === undefined;
      if (existing !== undefined) {
        assertReplayProperties(existing.properties, properties);
      } else if (this.transport.insertFreshReplayNodes) {
        const [record] = await this.transport.insertFreshReplayNodes(
          this.databaseName,
          [{ label: WATERMARK_NODE_LABEL, stableKey, properties }],
          { echoProperties: true }
        );
        if (!record) throw new HelixClientError("Watermark is missing from the write result.");
        assertReplayProperties(record.properties, properties);
      } else {
        await this.transport.insertNode(this.databaseName, WATERMARK_NODE_LABEL, stableKey, properties);
      }
    }
    return Object.freeze({
      inserted,
      record: Object.freeze({
        revision: input.revision,
        lastAuthorityId: input.lastAuthorityId,
        logDigest: input.logDigest,
        stableKey
      })
    });
  }

  private prepareWatermark(input: WatermarkRecordInput): FreshReplayNode {
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
      throw new HelixAppendOnlyError("Watermark revision must be a non-negative safe integer.");
    }
    const provenance = validateElementProvenance(input.provenance);
    const stableKey = `watermark:${input.revision}:${input.lastAuthorityId}:${input.logDigest}`;
    const properties = buildElementProperties(provenance, {
      revision: input.revision,
      lastAuthorityId: input.lastAuthorityId,
      logDigest: input.logDigest
    });
    return { label: WATERMARK_NODE_LABEL, stableKey, properties };
  }

  async readLatestWatermark(): Promise<StoredWatermarkRecord | undefined> {
    const nodes = await this.readTopWatermarkNodes(2);
    const initial = latestStoredWatermark(nodes);
    const tiedRevision = tiedHeadRevision(nodes);
    if (tiedRevision === undefined) {
      return initial;
    }
    const expanded = await this.readWatermarksAtRevision(tiedRevision);
    return latestStoredWatermark(expanded);
  }

  async pruneSupersededWatermarks(
    committedRevision: number,
    keepLatest = DEFAULT_WATERMARK_AUDIT_TAIL
  ): Promise<PruneWatermarksResult> {
    this.transport.assertWritePreconditions();
    if (!Number.isSafeInteger(committedRevision) || committedRevision < 0) {
      throw new HelixAppendOnlyError("Watermark prune committedRevision must be a non-negative safe integer.");
    }
    if (!Number.isSafeInteger(keepLatest) || keepLatest < 1) {
      throw new HelixAppendOnlyError("Watermark prune keepLatest must be a positive safe integer.");
    }
    if (!this.transport.dropWatermarksBelowRevision) {
      return Object.freeze({ pruned: false });
    }
    const topNodes = await this.readTopWatermarkNodes(keepLatest + 1);
    const head = latestStoredWatermark(topNodes);
    if (head === undefined || head.revision < committedRevision) {
      throw new HelixAppendOnlyError(
        `Refusing to prune watermarks before revision ${committedRevision} is durably committed.`
      );
    }
    if (topNodes.length >= 2 && topNodes[0]?.properties.revision === topNodes[1]?.properties.revision) {
      const expandedHead = await this.readWatermarksAtRevision(head.revision);
      latestStoredWatermark(expandedHead);
    }
    if (topNodes.length <= keepLatest) {
      return Object.freeze({ pruned: false });
    }
    const distinctRevisions = [...new Set(
      topNodes
        .map((node) => acceptableWatermark(node)?.revision)
        .filter((revision): revision is number => revision !== undefined && revision <= head.revision)
    )].sort((left, right) => right - left);
    if (distinctRevisions.length < keepLatest) {
      return Object.freeze({ pruned: false });
    }
    const cutoffRevision = Math.min(distinctRevisions[keepLatest - 1]!, committedRevision);
    if (cutoffRevision <= 0) {
      return Object.freeze({ pruned: false });
    }
    await this.transport.dropWatermarksBelowRevision(this.databaseName, cutoffRevision);
    return Object.freeze({ pruned: true, cutoffRevision });
  }

  private async readWatermarksAtRevision(revision: number): Promise<readonly StoredHelixNode[]> {
    if (this.transport.findWatermarksAtRevision) {
      try {
        return await this.transport.findWatermarksAtRevision(this.databaseName, revision);
      } catch (error) {
        if (!isUnsupportedRangeQueryError(error)) {
          throw error;
        }
      }
    }
    return this.transport.findNodesByLabel(this.databaseName, WATERMARK_NODE_LABEL);
  }

  private async readTopWatermarkNodes(limit: number): Promise<readonly StoredHelixNode[]> {
    if (this.transport.findNodesByRange) {
      try {
        return await this.transport.findNodesByRange({
          label: WATERMARK_NODE_LABEL,
          databaseName: this.databaseName,
          property: "revision",
          gte: 0,
          order: "desc",
          limit,
          binding: "nodes"
        });
      } catch (error) {
        if (!isUnsupportedRangeQueryError(error)) {
          throw error;
        }
      }
    }
    return this.transport.findNodesByLabel(this.databaseName, WATERMARK_NODE_LABEL);
  }

  drop(_label?: string, _stableKey?: string): never {
    throw new HelixAppendOnlyError(
      "Append-only writer forbids drop() on recorded elements; use explicit rebuild(databaseName, entries) instead."
    );
  }

  setProperty(_label: string, _stableKey: string, property: string, _value: ScalarPropertyValue): never {
    throw new HelixAppendOnlyError(
      `Append-only writer forbids setProperty("${property}") on recorded elements; append a new authority-bearing element instead.`
    );
  }

  removeProperty(_label: string, _stableKey: string, property: string): never {
    throw new HelixAppendOnlyError(
      `Append-only writer forbids removeProperty("${property}") on recorded elements.`
    );
  }

  async writeBatch(entries: readonly ReplayLogEntry[]): Promise<readonly AppendWriteResult<StoredHelixNode | StoredHelixEdge>[]> {
    const results: AppendWriteResult<StoredHelixNode | StoredHelixEdge>[] = [];
    const append = (entry: ReplayLogEntry) => entry.kind === "node" ? this.appendNode(entry)
      : entry.kind === "text-span" ? this.appendTextSpan(entry) : this.appendEdge(entry);
    for (const edges of [false, true]) {
      const byKey = new Map<string, { entry: ReplayLogEntry; index: number }[]>();
      for (const [index, entry] of entries.entries()) {
        if ((entry.kind === "edge") !== edges) continue;
        const label = entry.kind === "edge" ? entry.edgeLabel : entry.label ?? "TextSpan";
        const key = JSON.stringify([label, entry.stableKey]);
        const group = byKey.get(key) ?? [];
        group.push({ entry, index });
        byKey.set(key, group);
      }
      const groups = [...byKey.values()];
      for (let offset = 0; offset < groups.length; offset += 16) {
        const batch = groups.slice(offset, offset + 16);
        const settled = await Promise.allSettled(batch.map(async group => {
          for (const { entry, index } of group) {
            try {
              results[index] = await append(entry);
            } catch (error) {
              if (!(error instanceof HelixClientError) ||
                  !error.message.endsWith("Transaction error: transaction conflict")) throw error;
              break;
            }
          }
        }));
        const failure = settled.find(item => item.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        for (const group of batch) {
          for (const { entry, index } of group) {
            if (results[index]) continue;
            results[index] = await append(entry);
          }
        }
      }
    }
    return results;
  }

  async rebuild(
    targetDatabaseName: string,
    entries: readonly ReplayLogEntry[],
    watermark?: WatermarkRecordInput,
    options?: RebuildOptions
  ): Promise<RebuildFingerprint> {
    this.transport.assertWritePreconditions();
    if (targetDatabaseName !== this.databaseName) {
      throw new HelixAppendOnlyError(
        `Rebuild target "${targetDatabaseName}" does not match configured database "${this.databaseName}".`
      );
    }

    let shouldRecreateVectorIndexes = options?.recreateVectorIndexes === true;
    let vectorIndexesEnsured = false;
    if (this.vectorIndexes.length > 0) {
      if (shouldRecreateVectorIndexes) {
        await this.assertVectorIndexesSafeToReplace(targetDatabaseName);
      } else {
        try {
          await this.ensureVectorIndexes();
          vectorIndexesEnsured = true;
        } catch (error) {
          if (
            error instanceof HelixVectorIndexError &&
            error.code === "index_definition_conflict" &&
            options?.previousVectorIndexes !== undefined &&
            options.previousVectorIndexes.length > 0
          ) {
            await this.assertVectorIndexesSafeToReplace(targetDatabaseName);
            shouldRecreateVectorIndexes = true;
          } else {
            throw error;
          }
        }
      }
    }

    await this.transport.dropDatabase(targetDatabaseName);

    const nodeCounts: Record<string, number> = {};
    const edgeCounts: Record<string, number> = {};
    const fingerprintRecords: string[] = [];
    const sourceIdSet = new Set<string>();
    const contentHashSet = new Set<ContentHash>();
    const authorityIdSet = new Set<string>();
    let totalNodes = 0;
    let totalEdges = 0;

    const results = await this.writeFreshReplay(entries);
    for (const [index, entry] of entries.entries()) {
      const result = results[index]!;
      if (entry.kind === "node") {
        if (result.inserted) {
          totalNodes += 1;
          nodeCounts[entry.label] = (nodeCounts[entry.label] ?? 0) + 1;
          recordProvenanceLine(
            fingerprintRecords,
            sourceIdSet,
            contentHashSet,
            authorityIdSet,
            "node",
            entry.label,
            entry.stableKey,
            entry.provenance
          );
        }
      } else if (entry.kind === "text-span") {
        const prepared = prepareTextSpanNode(entry);
        if (result.inserted) {
          totalNodes += 1;
          nodeCounts[prepared.label] = (nodeCounts[prepared.label] ?? 0) + 1;
          recordProvenanceLine(
            fingerprintRecords,
            sourceIdSet,
            contentHashSet,
            authorityIdSet,
            "node",
            prepared.label,
            prepared.stableKey,
            prepared.provenance
          );
        }
      } else {
        if (result.inserted) {
          totalEdges += 1;
          edgeCounts[entry.edgeLabel] = (edgeCounts[entry.edgeLabel] ?? 0) + 1;
          recordProvenanceLine(
            fingerprintRecords,
            sourceIdSet,
            contentHashSet,
            authorityIdSet,
            "edge",
            entry.edgeLabel,
            entry.stableKey,
            entry.provenance
          );
        }
      }
    }

    if (options?.recreateEqualityIndexes) {
      await this.recreateEqualityIndexes();
    } else {
      await this.ensureEqualityIndexes();
    }
    if (options?.recreateRangeIndexes) {
      await this.recreateRangeIndexes();
    } else {
      await this.ensureRangeIndexes();
    }
    if (shouldRecreateVectorIndexes) {
      await this.recreateVectorIndexes(options?.previousVectorIndexes);
    } else if (this.vectorIndexes.length > 0 && !vectorIndexesEnsured) {
      await this.ensureVectorIndexes();
    }
    if (options?.dropUnusedVectorIndexes !== undefined && options.dropUnusedVectorIndexes.length > 0) {
      await this.dropUnusedVectorIndexesIfUnshared(targetDatabaseName, options.dropUnusedVectorIndexes);
    }
    await this.recreateTextIndexes();

    if (watermark !== undefined) {
      await this.appendWatermark(watermark);
    }

    fingerprintRecords.sort((a, b) => a.localeCompare(b));
    const sortedNodeCounts: Record<string, number> = {};
    for (const key of Object.keys(nodeCounts).sort((a, b) => a.localeCompare(b))) {
      sortedNodeCounts[key] = nodeCounts[key]!;
    }
    const sortedEdgeCounts: Record<string, number> = {};
    for (const key of Object.keys(edgeCounts).sort((a, b) => a.localeCompare(b))) {
      sortedEdgeCounts[key] = edgeCounts[key]!;
    }

    return Object.freeze({
      databaseName: this.databaseName,
      nodeCount: totalNodes,
      edgeCount: totalEdges,
      nodeCountsByLabel: Object.freeze(sortedNodeCounts),
      edgeCountsByLabel: Object.freeze(sortedEdgeCounts),
      provenanceDigest: sha256ContentHash(fingerprintRecords.join("\n")),
      sourceIds: Object.freeze([...sourceIdSet].sort((a, b) => a.localeCompare(b))),
      contentHashes: Object.freeze([...contentHashSet].sort((a, b) => a.localeCompare(b))),
      authorityIds: Object.freeze([...authorityIdSet].sort((a, b) => a.localeCompare(b)))
    });
  }

  private prepareReplay(entries: readonly ReplayLogEntry[]) {
    const nodes: { index: number; input: FreshReplayNode }[] = [];
    const edges: { index: number; input: Omit<FreshReplayEdge, "fromEngineId" | "toEngineId"> }[] = [];
    const nodeKeys = new Set<string>();
    const edgeKeys = new Set<string>();
    const key = (label: string, stableKey: string) => JSON.stringify([label, stableKey]);
    for (const [index, entry] of entries.entries()) {
      if (entry.kind === "edge") {
        const { edgeLabel, stableKey, from, to } = entry;
        assertNonEmpty("edgeLabel", edgeLabel);
        assertNonEmpty("stableKey", stableKey);
        assertNonEmpty("from.label", from.label);
        assertNonEmpty("from.stableKey", from.stableKey);
        assertNonEmpty("to.label", to.label);
        assertNonEmpty("to.stableKey", to.stableKey);
        this.allowlist.assertAllowed(from.label, edgeLabel, to.label);
        const edgeKey = key(edgeLabel, stableKey);
        if (edgeKeys.has(edgeKey)) return undefined;
        edgeKeys.add(edgeKey);
        edges.push({ index, input: { databaseName: this.databaseName, edgeLabel, stableKey,
          fromLabel: from.label, fromStableKey: from.stableKey, toLabel: to.label, toStableKey: to.stableKey,
          properties: buildElementProperties(validateElementProvenance(entry.provenance), entry.properties) } });
      } else {
        const node = entry.kind === "text-span" ? prepareTextSpanNode(entry) : entry;
        const { label, stableKey } = node;
        assertNonEmpty("label", label);
        assertNonEmpty("stableKey", stableKey);
        if (label === WATERMARK_NODE_LABEL) throw new HelixAppendOnlyError("Use appendWatermark() for watermark records.");
        const provenance = validateElementProvenance(node.provenance);
        if (entry.kind === "node") validateSupersedesAuthorityIds(entry.supersedesAuthorityIds, provenance.authorityId);
        const nodeKey = key(label, stableKey);
        if (nodeKeys.has(nodeKey)) return undefined;
        nodeKeys.add(nodeKey);
        const nodeProperties = buildElementProperties(provenance, node.properties);
        const nodeVectors = validateElementVectors(node.vectors, nodeProperties);
        nodes.push({
          index,
          input: {
            label,
            stableKey,
            properties: nodeProperties,
            ...(nodeVectors === undefined ? {} : { vectors: nodeVectors })
          }
        });
      }
    }
    return { nodes, edges, nodeKeys, key };
  }

  async writeDelta(entries: readonly ReplayLogEntry[]): Promise<readonly AppendWriteResult<StoredHelixNode | StoredHelixEdge>[]> {
    if (entries.length === 0) return [];
    if (!this.transport.insertNewDelta) return this.writeBatch(entries);
    this.transport.assertWritePreconditions();
    const plan = this.prepareReplay(entries);
    if (!plan) return this.writeBatch(entries);
    const { nodes, edges } = plan;
    const totalBytes = serializedEntriesBytes(nodes) + serializedEntriesBytes(edges);
    if (nodes.length + edges.length <= REPLAY_CHUNK_MAX_ENTRIES && totalBytes <= REPLAY_CHUNK_MAX_BYTES) {
      const written = await this.transport.insertNewDelta(
        this.databaseName,
        nodes.map(({ input }) => input),
        edges.map(({ input }) => input)
      );
      if (written) {
        const results: AppendWriteResult<StoredHelixNode | StoredHelixEdge>[] = [];
        for (const [offset, { index, input }] of nodes.entries()) {
          const record = written.nodes[offset];
          if (record === undefined) throw new HelixClientError("Delta node is missing from the write result.");
          assertReplayProperties(record.properties, input.properties);
          assertReplayVectors(record.vectors, input.vectors);
          results[index] = { inserted: true, superseded: false, record };
        }
        for (const [offset, { index, input }] of edges.entries()) {
          const record = written.edges[offset];
          if (record === undefined) throw new HelixClientError("Delta edge is missing from the write result.");
          assertReplayProperties(record.properties, input.properties);
          results[index] = { inserted: true, record };
        }
        return results;
      }
      return this.writeBatch(entries);
    }

    const results: AppendWriteResult<StoredHelixNode | StoredHelixEdge>[] = [];
    const knownNodeEngineIds = new Map<string, string>();
    for (const chunk of replayChunks(nodes)) {
      const oversized = chunk.length === 1 && serializedEntriesBytes(chunk) > REPLAY_CHUNK_MAX_BYTES;
      const written = oversized
        ? undefined
        : await this.transport.insertNewDelta(
            this.databaseName,
            chunk.map(({ input }) => input),
            []
          );
      if (written) {
        for (const [offset, { index, input }] of chunk.entries()) {
          const record = written.nodes[offset];
          if (record === undefined) throw new HelixClientError("Delta node is missing from the write result.");
          assertReplayProperties(record.properties, input.properties);
          assertReplayVectors(record.vectors, input.vectors);
          if (record.engineId !== undefined) {
            knownNodeEngineIds.set(helixNodeLookupKey(input.label, input.stableKey), record.engineId);
          }
          results[index] = { inserted: true, superseded: false, record };
        }
      } else {
        const fallback = await this.writeBatch(chunk.map(({ index }) => entries[index]!));
        for (const [offset, { index, input }] of chunk.entries()) {
          const write = fallback[offset]!;
          results[index] = write;
          if (write.record.engineId !== undefined) {
            knownNodeEngineIds.set(helixNodeLookupKey(input.label, input.stableKey), write.record.engineId);
          }
        }
      }
    }
    for (const chunk of replayChunks(edges)) {
      const oversized = chunk.length === 1 && serializedEntriesBytes(chunk) > REPLAY_CHUNK_MAX_BYTES;
      const written = oversized
        ? undefined
        : await this.transport.insertNewDelta(
            this.databaseName,
            [],
            chunk.map(({ input }) => input),
            { knownNodeEngineIds }
          );
      if (written) {
        for (const [offset, { index, input }] of chunk.entries()) {
          const record = written.edges[offset];
          if (record === undefined) throw new HelixClientError("Delta edge is missing from the write result.");
          assertReplayProperties(record.properties, input.properties);
          results[index] = { inserted: true, record };
        }
      } else {
        const fallback = await this.writeBatch(chunk.map(({ index }) => entries[index]!));
        for (const [offset, { index }] of chunk.entries()) {
          results[index] = fallback[offset]!;
        }
      }
    }
    return results;
  }

  async dropDerivedElements(input: DropDerivedElementsInput): Promise<DropDerivedElementsResult> {
    this.transport.assertWritePreconditions();
    if (input.databaseName !== this.databaseName) {
      throw new HelixAppendOnlyError(
        `Targeted drop target "${input.databaseName}" does not match configured database "${this.databaseName}".`
      );
    }
    for (const filter of [...input.nodeFilters, ...input.verifyZeroNodeFilters]) {
      if (filter.label === WATERMARK_NODE_LABEL) {
        throw new HelixAppendOnlyError("Targeted drop cannot remove watermark records.");
      }
      if (filter.property === "_db") {
        throw new HelixAppendOnlyError("Targeted drop cannot filter on reserved tenant property _db.");
      }
    }
    const edgeSelectors = input.edgeSelectors ?? [];
    if (
      !this.transport.dropNodesByProperty ||
      !this.transport.findNodesByProperty ||
      (edgeSelectors.length > 0 && !this.transport.dropEdgesByStableKeys)
    ) {
      return Object.freeze({ verifiedClean: false, residualNodeCount: 0 });
    }
    if (input.nodeFilters.length > 0) {
      await this.transport.dropNodesByProperty(this.databaseName, input.nodeFilters);
    }
    if (edgeSelectors.length > 0) {
      await this.transport.dropEdgesByStableKeys!(this.databaseName, edgeSelectors);
    }
    const residual = input.verifyZeroNodeFilters.length > 0
      ? await this.transport.findNodesByProperty(this.databaseName, input.verifyZeroNodeFilters, { limitPerFilter: 1 })
      : [];
    return Object.freeze({
      verifiedClean: residual.length === 0,
      residualNodeCount: residual.length
    });
  }

  private async writeFreshReplay(entries: readonly ReplayLogEntry[]): Promise<readonly AppendWriteResult<StoredHelixNode | StoredHelixEdge>[]> {
    if (!this.transport.insertFreshReplayNodes || !this.transport.insertFreshReplayEdges) return this.writeBatch(entries);
    const plan = this.prepareReplay(entries);
    if (!plan) return this.writeBatch(entries);
    const { nodes, edges, nodeKeys, key } = plan;
    for (const { input } of edges) {
      if (!nodeKeys.has(key(input.fromLabel, input.fromStableKey)) ||
          !nodeKeys.has(key(input.toLabel, input.toStableKey))) {
        throw new HelixAppendOnlyError("Fresh replay edge endpoint is absent from the node plan.");
      }
    }

    const results: AppendWriteResult<StoredHelixNode | StoredHelixEdge>[] = [];
    const nodeIds = new Map<string, string>();
    for (const chunk of replayChunks(nodes)) {
      const written = await this.transport.insertFreshReplayNodes(this.databaseName, chunk.map(({ input }) => input));
      for (const [offset, { index, input }] of chunk.entries()) {
        const record = written[offset];
        if (record?.engineId === undefined) throw new HelixClientError("Fresh replay node has no engine ID.");
        assertReplayProperties(record.properties, input.properties);
        assertReplayVectors(record.vectors, input.vectors);
        nodeIds.set(key(input.label, input.stableKey), record.engineId);
        results[index] = { inserted: true, superseded: false, record };
      }
    }
    for (const chunk of replayChunks(edges)) {
      const written = await this.transport.insertFreshReplayEdges(chunk.map(({ input }) => ({
        ...input,
        fromEngineId: nodeIds.get(key(input.fromLabel, input.fromStableKey))!,
        toEngineId: nodeIds.get(key(input.toLabel, input.toStableKey))!
      })));
      for (const [offset, { index, input }] of chunk.entries()) {
        const record = written[offset];
        if (record === undefined) throw new HelixClientError("Fresh replay edge is missing from the write result.");
        assertReplayProperties(record.properties, input.properties);
        results[index] = { inserted: true, record };
      }
    }
    return results;
  }

  async ensureEqualityIndexes(): Promise<void> {
    if (this.equalityIndexes.length === 0) return;
    this.transport.assertWritePreconditions();
    for (const spec of this.equalityIndexes) await this.transport.ensureStableKeyEqualityIndex(spec);
  }

  async recreateEqualityIndexes(): Promise<void> {
    if (this.equalityIndexes.length === 0) return;
    this.transport.assertWritePreconditions();
    for (const spec of this.equalityIndexes) await this.transport.recreateStableKeyEqualityIndex(spec);
  }

  async ensureRangeIndexes(): Promise<void> {
    if (this.rangeIndexes.length === 0 || !this.transport.ensureRangeIndex) return;
    this.transport.assertWritePreconditions();
    for (const spec of this.rangeIndexes) await this.transport.ensureRangeIndex(spec);
  }

  async recreateRangeIndexes(): Promise<void> {
    if (this.rangeIndexes.length === 0 || !this.transport.recreateRangeIndex) return;
    this.transport.assertWritePreconditions();
    for (const spec of this.rangeIndexes) await this.transport.recreateRangeIndex(spec);
  }

  async ensureTextIndexes(): Promise<void> {
    for (const spec of this.textIndexes) {
      await this.transport.ensureNodeTextIndex(spec);
    }
  }

  async recreateTextIndexes(): Promise<void> {
    for (const spec of this.textIndexes) {
      await this.transport.recreateNodeTextIndex(spec);
    }
  }

  async ensureVectorIndexes(): Promise<void> {
    if (this.vectorIndexes.length === 0 || !this.transport.ensureNodeVectorIndex) return;
    this.transport.assertWritePreconditions();
    for (const spec of this.vectorIndexes) {
      await this.transport.ensureNodeVectorIndex(spec);
    }
  }

  async recreateVectorIndexes(previousSpecs?: readonly NodeVectorIndexSpec[]): Promise<void> {
    if (this.vectorIndexes.length === 0) return;
    this.transport.assertWritePreconditions();
    const prevByTarget = new Map<string, NodeVectorIndexSpec>();
    for (const prev of previousSpecs ?? []) {
      prevByTarget.set(`${prev.label}\u0000${prev.property}`, prev);
    }
    for (const spec of this.vectorIndexes) {
      const previous = prevByTarget.get(`${spec.label}\u0000${spec.property}`);
      if (this.transport.recreateNodeVectorIndex) {
        await this.transport.recreateNodeVectorIndex(spec, previous);
      } else if (this.transport.dropNodeVectorIndex && this.transport.ensureNodeVectorIndex) {
        await this.transport.dropNodeVectorIndex(previous ?? spec);
        await this.transport.ensureNodeVectorIndex(spec);
      }
    }
  }

  private async assertVectorIndexesSafeToReplace(targetDatabaseName: string): Promise<void> {
    if (!this.transport.hasOtherTenantNodes) return;
    for (const spec of this.vectorIndexes) {
      const shared = await this.transport.hasOtherTenantNodes(
        targetDatabaseName,
        spec.label,
        spec.tenantProperty
      );
      if (shared) {
        throw new HelixVectorIndexError(
          "index_definition_conflict",
          `Cannot replace vector index ${spec.label}.${spec.property} because another tenant on this Helix server still has ${spec.label} nodes.`
        );
      }
    }
  }

  private async dropUnusedVectorIndexesIfUnshared(
    targetDatabaseName: string,
    specs: readonly NodeVectorIndexSpec[]
  ): Promise<void> {
    if (!this.transport.dropNodeVectorIndex) return;
    for (const spec of normalizeNodeVectorIndexSpecs(specs)) {
      if (
        this.transport.hasOtherTenantNodes &&
        await this.transport.hasOtherTenantNodes(targetDatabaseName, spec.label, spec.tenantProperty)
      ) {
        continue;
      }
      try {
        await this.transport.dropNodeVectorIndex(spec);
      } catch (error) {
        if (error instanceof HelixVectorIndexError && error.code === "index_not_found") {
          continue;
        }
        throw error;
      }
    }
  }

  findNodeByStableKey(label: string, stableKey: string): Promise<StoredHelixNode | undefined> {
    return this.transport.findNode(this.databaseName, label, stableKey);
  }

  findNodesByLabel(label: string): Promise<readonly StoredHelixNode[]> {
    return this.transport.findNodesByLabel(this.databaseName, label);
  }

  async findNodeGroups(selectors: readonly HelixNodeSelector[]): Promise<readonly (readonly StoredHelixNode[])[]> {
    if (this.transport.findNodeGroups) {
      const groups = [];
      for (let start = 0; start < selectors.length; start += 64) {
        groups.push(...await this.transport.findNodeGroups(this.databaseName, selectors.slice(start, start + 64)));
      }
      return groups;
    }
    return Promise.all(selectors.map(async ({ label, stableKey }) => {
      if (stableKey === undefined) return this.findNodesByLabel(label);
      const record = await this.findNodeByStableKey(label, stableKey);
      return record ? [record] : [];
    }));
  }

  findEdgeByStableKey(edgeLabel: string, stableKey: string): Promise<StoredHelixEdge | undefined> {
    return this.transport.findEdge(this.databaseName, edgeLabel, stableKey);
  }

  findEdgesByLabel(edgeLabel: string): Promise<readonly StoredHelixEdge[]> {
    return this.transport.findEdgesByLabel(this.databaseName, edgeLabel);
  }
}

function assertNonEmpty(field: string, value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HelixAppendOnlyError(`${field} must be a non-empty string.`);
  }
}

function validateSupersedesAuthorityIds(
  ids: readonly string[] | undefined,
  currentAuthorityId: string
): readonly string[] {
  if (ids === undefined || ids.length === 0) {
    return [];
  }
  const normalized: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new HelixAppendOnlyError("supersedesAuthorityIds entries must be non-empty strings.");
    }
    if (id === currentAuthorityId) {
      throw new HelixAppendOnlyError("A node revision cannot supersede its own authorityId.");
    }
    normalized.push(id);
  }
  return normalized;
}

export async function readLatestWatermarkNodes(
  client: HelixReadClient,
  databaseName: string
): Promise<readonly StoredHelixNode[]> {
  let nodes: readonly StoredHelixNode[];
  try {
    const page = await queryNodeRangePage(client, {
      label: WATERMARK_NODE_LABEL,
      databaseName,
      property: "revision",
      gte: 0,
      order: "desc",
      limit: 2,
      binding: "nodes"
    });
    nodes = page.items;
  } catch (error) {
    if (!isUnsupportedRangeQueryError(error)) {
      throw error;
    }
    return readNodesByLabel(client, databaseName, WATERMARK_NODE_LABEL);
  }
  const tiedRevision = tiedHeadRevision(nodes);
  if (tiedRevision === undefined) {
    return nodes;
  }
  latestStoredWatermark(nodes);
  try {
    const batch = readBatch()
      .varAs(
        "nodes",
        g()
          .nWithLabel(WATERMARK_NODE_LABEL)
          .has("_db", databaseName)
          .where(Predicate.eq("revision", tiedRevision))
          .valueMap()
      )
      .returning(["nodes"]);
    const result = await client.executeRead<{ nodes?: unknown }>(batch);
    return storedNodesFromReadRows(result.nodes, databaseName, WATERMARK_NODE_LABEL);
  } catch (error) {
    if (!isUnsupportedRangeQueryError(error)) {
      throw error;
    }
    return readNodesByLabel(client, databaseName, WATERMARK_NODE_LABEL);
  }
}

function tiedHeadRevision(nodes: readonly StoredHelixNode[]): number | undefined {
  if (nodes.length !== 2) {
    return undefined;
  }
  const first = nodes[0]?.properties.revision;
  const second = nodes[1]?.properties.revision;
  if (typeof first === "number" && Number.isFinite(first) && first === second) {
    return first;
  }
  return undefined;
}

export function latestStoredWatermark(
  nodes: readonly StoredHelixNode[]
): StoredWatermarkRecord | undefined {
  const acceptable: StoredWatermarkRecord[] = [];
  const unreadableRevisions: number[] = [];
  for (const node of nodes) {
    const parsed = acceptableWatermark(node);
    if (parsed !== undefined) {
      acceptable.push(parsed);
      continue;
    }
    const revision = node.properties.revision;
    if (typeof revision === "number") {
      unreadableRevisions.push(revision);
    }
  }
  if (acceptable.length === 0) {
    if (unreadableRevisions.length > 0) {
      throw new HelixWatermarkReadError(
        `Helix watermark node at revision ${formatRevision(unreadableRevisions[0])} is not a readable checkpoint.`
      );
    }
    return undefined;
  }
  const maxRevision = acceptable.reduce((max, record) => Math.max(max, record.revision), 0);
  if (unreadableRevisions.some((revision) => revision > maxRevision)) {
    throw new HelixWatermarkReadError(
      `Helix watermark node above revision ${maxRevision} is not a readable checkpoint.`
    );
  }
  const heads = acceptable.filter((record) => record.revision === maxRevision);
  const distinct = new Set(heads.map((record) => `${record.lastAuthorityId}\n${record.logDigest}`));
  const head = heads[0];
  if (head === undefined || distinct.size !== 1) {
    throw new HelixWatermarkReadError(`Helix watermark nodes disagree at revision ${maxRevision}.`);
  }
  return head;
}

function acceptableWatermark(node: StoredHelixNode): StoredWatermarkRecord | undefined {
  const revision = node.properties.revision;
  const lastAuthorityId = node.properties.lastAuthorityId;
  const logDigest = node.properties.logDigest;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof lastAuthorityId !== "string" ||
    lastAuthorityId.length === 0 ||
    typeof logDigest !== "string" ||
    !isValidContentHash(logDigest)
  ) {
    return undefined;
  }
  return Object.freeze({
    revision,
    lastAuthorityId,
    logDigest,
    stableKey: node.stableKey
  });
}

function formatRevision(revision: number | undefined): string {
  return revision === undefined ? "unknown" : String(revision);
}

function buildElementProperties(
  provenance: ElementProvenance,
  extra?: Readonly<Record<string, ScalarPropertyValue>>
): Readonly<Record<string, ScalarPropertyValue>> {
  const merged: Record<string, ScalarPropertyValue> = {};
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (key === "_db" || key === "stableKey" || key === "_fromStableKey" || key === "_toStableKey") {
        throw new HelixAppendOnlyError(`Reserved internal property "${key}" cannot be supplied directly.`);
      }
      merged[key] = value;
    }
  }
  merged.sourceId = provenance.sourceId;
  if ("sourceEventId" in provenance) merged.sourceEventId = provenance.sourceEventId;
  else merged.contentHash = provenance.contentHash;
  merged.authorityId = provenance.authorityId;
  if (provenance.locator !== undefined) {
    merged.locator = provenance.locator;
  }
  return Object.freeze(merged);
}

function validateElementVectors(
  vectors: Readonly<Record<string, VectorPropertyValue>> | undefined,
  properties: Readonly<Record<string, ScalarPropertyValue>>
): Readonly<Record<string, VectorPropertyValue>> | undefined {
  if (vectors === undefined) return undefined;
  const entries = Object.entries(vectors);
  if (entries.length === 0) return undefined;
  const validated: Record<string, VectorPropertyValue> = {};
  for (const [key, value] of entries) {
    if (
      key === "_db" ||
      key === "stableKey" ||
      key === "_fromStableKey" ||
      key === "_toStableKey" ||
      Object.hasOwn(properties, key)
    ) {
      throw new HelixAppendOnlyError(`Vector property "${key}" collides with a reserved or scalar property.`);
    }
    if (!Array.isArray(value) || value.length === 0) {
      throw new HelixAppendOnlyError(`Vector property "${key}" must be a non-empty array of finite f32 numbers.`);
    }
    const f32: number[] = [];
    for (const component of value) {
      if (typeof component !== "number" || !Number.isFinite(component) || !Number.isFinite(Math.fround(component))) {
        throw new HelixAppendOnlyError(`Vector property "${key}" contains a non-finite value.`);
      }
      f32.push(Math.fround(component));
    }
    validated[key] = Object.freeze(f32);
  }
  return Object.freeze(validated);
}

function assertReplayProperties(
  stored: Readonly<Record<string, ScalarPropertyValue>>,
  expected: Readonly<Record<string, ScalarPropertyValue>>
): void {
  if (Object.entries(expected).some(([key, value]) => stored[key] !== value)) {
    throw new HelixAppendOnlyError("Refusing to replay a stable key with conflicting properties.");
  }
}

function assertReplayVectors(
  stored: Readonly<Record<string, VectorPropertyValue>> | undefined,
  expected: Readonly<Record<string, VectorPropertyValue>> | undefined
): void {
  if (expected === undefined) return;
  for (const [key, value] of Object.entries(expected)) {
    const existing = stored?.[key];
    if (existing === undefined || !f32ArraysEqual(existing, value)) {
      throw new HelixAppendOnlyError("Refusing to replay a stable key with conflicting vector properties.");
    }
  }
}

function serializedEntrySize(input: unknown): number {
  return Buffer.byteLength(JSON.stringify(input)) + REPLAY_CHUNK_ENTRY_OVERHEAD_BYTES;
}

function serializedEntriesBytes<T extends { input: unknown }>(entries: readonly T[]): number {
  let bytes = 0;
  for (const entry of entries) {
    bytes += serializedEntrySize(entry.input);
  }
  return bytes;
}

function* replayChunks<T extends { input: unknown }>(entries: readonly T[]): Generator<readonly T[]> {
  let chunk: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = serializedEntrySize(entry.input);
    if (chunk.length === REPLAY_CHUNK_MAX_ENTRIES || (chunk.length && bytes + size > REPLAY_CHUNK_MAX_BYTES)) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(entry);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

export function extractElementProvenance(
  properties: Readonly<Record<string, ScalarPropertyValue>>
): ElementProvenance | undefined {
  const sourceId = properties.sourceId;
  const contentHash = properties.contentHash;
  const authorityId = properties.authorityId;
  const locator = properties.locator;
  const sourceEventId = properties.sourceEventId;
  if (contentHash === undefined && typeof sourceEventId === "string" &&
      typeof sourceId === "string" && typeof authorityId === "string") {
    return { sourceId, authorityId, sourceEventId };
  }
  if (
    typeof sourceId !== "string" ||
    typeof contentHash !== "string" ||
    !contentHash.startsWith("sha256:") ||
    typeof authorityId !== "string"
  ) {
    return undefined;
  }
  return {
    sourceId,
    contentHash: contentHash as ContentHash,
    authorityId,
    ...(typeof locator === "string" ? { locator } : {})
  };
}

function recordProvenanceLine(
  lines: string[],
  sourceIds: Set<string>,
  contentHashes: Set<ContentHash>,
  authorityIds: Set<string>,
  kind: "node" | "edge",
  label: string,
  stableKey: string,
  provenance: ElementProvenance
): void {
  sourceIds.add(provenance.sourceId);
  if (provenance.contentHash !== undefined) contentHashes.add(provenance.contentHash);
  authorityIds.add(provenance.authorityId);
  lines.push(
    JSON.stringify([
      kind,
      label,
      stableKey,
      provenance.sourceId,
      provenance.contentHash ?? null,
      provenance.authorityId,
      provenance.locator ?? null,
      ...("sourceEventId" in provenance ? [provenance.sourceEventId] : [])
    ])
  );
}
