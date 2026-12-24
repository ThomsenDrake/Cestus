import { g, NodeRef, Order, Predicate, readBatch, sub, type ReadBatch, type Traversal } from "@helix-db/helix-db";
import { isDeepStrictEqual } from "node:util";
import {
  HELIX_HYBRID_DEFAULT_RRF_K, HELIX_HYBRID_MAX_ARM_K,
  HELIX_MAX_FILTER_POINT_READS, HELIX_TEXT_SEARCH_LIMIT, HelixHybridSearchError,
  executeHybridSearchBatch, helixTextQueryTokens, helixTextTokens,
  isUnsupportedRangeQueryError, isValidContentHash, queryNodeRangePage,
  searchNodeTextIndexBatch, sha256ContentHash, storedNodesFromReadRows, type ContentHash,
  type HelixRawReadClient, type HelixReadClient, type HybridSearchQuery,
  type NodeTextSearchQuery, type RangePaginationCursor, type RankedTextHit, type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import type { KnowledgeEvent } from "./contracts.js";
import { containsCredentialShapedEvidenceText } from "./evidence-service.js";
import { extractionMediaType } from "./extraction-contracts.js";
import { buildGovernanceProjection } from "./governance-projection.js";
import { buildGraphProjection } from "./graph-projection.js";
import type { ReadOnlyBlobStore } from "./helix-adapter.js";
import { HELIX_IDENTIFIER_HUBS_VERSION, bridgeKinds, investigativeBridgeLabel, investigativeProjectionKey, investigativeProjectionLabel, mentionBridgeKind,
  normalizeBridgeValue, quoteNamesBridge, type BridgeKind } from "./helix-bridge.js";
import {
  COUNTY_NA_BLINDSPOT_KIND,
  HELIX_STRUCTURED_PROPERTIES_VERSION,
  canonicalIsoDate,
  canonicalNumericAmount,
  extractProposalIsoDate,
  extractProposalNumericAmount,
  helixPassageStableKey
} from "./helix-knowledge-replay.js";
import { CESTUS_HELIX_ALLOWLIST, CESTUS_PASSAGE_VECTOR_PROPERTY } from "./helix-schema.js";
import {
  HelixEmbeddingError,
  embedBatchValidated,
  validateEmbeddingProviderIdentity,
  type LocalEmbeddingProvider
} from "./helix-embeddings.js";
import {
  assertHelixWatermarkCurrent, ledgerWatermarkFromEvents, readHelixWatermark,
  type HelixWatermarkView, type LedgerWatermarkView
} from "./helix-watermark.js";
import { projectIngestionProducers } from "./ingestion-producer.js";
import type { KnowledgeCitation } from "./knowledge-contracts.js";
import { matchGroundedValue, usesUSDateOrder } from "./knowledge-grounding.js";
import type { ReviewedKnowledgeProposal } from "./knowledge-projection.js";
import { diffTabularSnapshotsBounded, tabularSheetFromArtifact } from "./knowledge-table.js";
import {
  createVerifiedExtractionCache, type VerifiedExtractionCache, type VerifiedExtractionEntry
} from "./verified-extraction-cache.js";

type Nodes = Traversal<"nodes", "read">;
type Edges = Traversal<"edges", "read">;
type ScopedGraph = ReturnType<typeof scopedGraph>;

interface InvestigativeEventIndex {
  readonly byId: ReadonlyMap<string, KnowledgeEvent>;
  readonly ingestedByEvidenceAndHash: ReadonlyMap<string, Extract<KnowledgeEvent, { type: "evidence.ingested" }>>;
  readonly parseCompletedByKey: ReadonlyMap<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>;
  getKnowledge(): ReturnType<typeof buildGraphProjection>["knowledge"];
  getAcceptedDateProposal(workspaceId: string, authorityId: string): ReviewedKnowledgeProposal | undefined;
  usesUSDateOrder(workspaceId: string, authorityId: string): boolean;
}

export interface InvestigativeReadSnapshot {
  readonly databaseName: string;
  readonly workspaceId: string;
  readonly includeRedactionRequiredEvidence: boolean;
  readonly hasStructuredProperties: boolean;
  readonly hasIdentifierHubs: boolean;
  readonly embeddingModelId?: string;
  readonly embeddingDimensions?: number;
  readonly embeddingMaxInputChars?: number;
  readonly events: readonly KnowledgeEvent[];
  readonly head: LedgerWatermarkView;
  readonly projectionHead: LedgerWatermarkView;
  readonly watermark: HelixWatermarkView | undefined;
  readonly verifiedForAssertionReads: boolean;
  readonly graph: ScopedGraph;
  readonly extractionCache: VerifiedExtractionCache;
  readonly eventIndex: InvestigativeEventIndex;
}

export interface InvestigativeReadScope {
  readonly client: HelixReadClient;
  readonly databaseName: string;
  readonly workspaceId: string;
  readonly readEvents: () => Promise<readonly KnowledgeEvent[]>;
  readonly blobStore: ReadOnlyBlobStore;
  readonly derivativeStore: ReadOnlyBlobStore;
  readonly evidenceIds?: readonly string[];
  readonly allowAgentLedgerTail?: boolean;
  /** Specialist model-input reads only. Output and export paths keep redaction-required evidence hidden. */
  readonly includeRedactionRequiredEvidence?: boolean;
  /** Trusted local callers must enforce workspace-wide read access. Not an export or transfer grant. */
  readonly authorizeLocalRead: (events: readonly KnowledgeEvent[]) => void | Promise<void>;
  readonly extractionCache?: VerifiedExtractionCache | undefined;
  readonly readSnapshot?: InvestigativeReadSnapshot | undefined;
  readonly skipCredentialShapedExtractions?: boolean | undefined;
  readonly embeddingProvider?: LocalEmbeddingProvider | undefined;
}

export interface BridgeSource {
  readonly assertionId: string;
  readonly reviewState: "proposed" | "accepted";
  readonly agency: string;
  readonly agencyId: string;
  readonly sourceCollectionId: string;
  readonly value: string;
  readonly mentionId: string | null;
  readonly boundEntityId: string | null;
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly extractionId: string;
  readonly locator: KnowledgeCitation["locator"];
  readonly quote: string;
  readonly sourceEventIds: readonly string[];
}

const filterChunkSize = HELIX_MAX_FILTER_POINT_READS;
const defaultPageSize = HELIX_MAX_FILTER_POINT_READS;
const bridgeMaxScanRows = 4_096;
const bridgeMaxSourcesPerGroup = 200;
const gapMaxScanRows = 10_000;
const neighborhoodBatchSize = 8;
const limitFor = (limit = 20) => {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("limit must be between 1 and 50.");
  return limit;
};
const ordered = (nodes: Nodes, limit: number) => nodes.dedup().orderBy("stableKey", Order.Asc).limit(limit);
const isAgentLedgerTailEvent = (event: KnowledgeEvent) => event.type.startsWith("agent.");
const isSpecialistGraphTailEvent = (event: KnowledgeEvent) =>
  isAgentLedgerTailEvent(event) || event.type === "assertion.proposed" || event.type === "assertion.accepted";

function chunkValues<T>(values: readonly T[], size = filterChunkSize): readonly (readonly T[])[] {
  if (values.length === 0) return [];
  const chunks: (readonly T[])[] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    chunks.push(values.slice(offset, offset + size));
  }
  return chunks;
}

function dedupSortedNodes(rows: readonly StoredHelixNode[]): StoredHelixNode[] {
  const byKey = new Map<string, StoredHelixNode>();
  for (const row of rows) {
    if (!byKey.has(row.stableKey)) byKey.set(row.stableKey, row);
  }
  return [...byKey.values()].sort((left, right) => left.stableKey.localeCompare(right.stableKey));
}

async function paginateOrderedNodes(input: {
  readonly scope: InvestigativeReadScope;
  readonly label: string;
  readonly binding: string;
  readonly buildBatch: (afterStableKey: string | undefined, fetchLimit: number) => ReadBatch;
  readonly pageSize?: number;
  readonly maxRows: number;
}): Promise<{ readonly rows: StoredHelixNode[]; readonly scanTruncated: boolean }> {
  const pageSize = input.pageSize ?? defaultPageSize;
  const collected: StoredHelixNode[] = [];
  let afterStableKey: string | undefined;
  let scanTruncated = false;
  while (true) {
    const remaining = input.maxRows - collected.length;
    if (remaining <= 0) {
      scanTruncated = true;
      break;
    }
    const fetchLimit = Math.min(pageSize, remaining + 1);
    const batch = input.buildBatch(afterStableKey, fetchLimit);
    const result = await input.scope.client.executeRead<Record<string, unknown>>(batch);
    const page = decode(result, input.binding, input.scope, input.label, fetchLimit);
    if (page.length === 0) break;
    if (collected.length + page.length > input.maxRows) {
      collected.push(...page.slice(0, input.maxRows - collected.length));
      scanTruncated = true;
      break;
    }
    collected.push(...page);
    if (page.length < fetchLimit) break;
    const lastKey = page.at(-1)!.stableKey;
    if (afterStableKey !== undefined && lastKey <= afterStableKey) {
      scanTruncated = true;
      break;
    }
    afterStableKey = lastKey;
  }
  return { rows: collected, scanTruncated };
}

function createInvestigativeEventIndex(events: readonly KnowledgeEvent[]): InvestigativeEventIndex {
  const byId = new Map<string, KnowledgeEvent>();
  const ingestedByEvidenceAndHash = new Map<string, Extract<KnowledgeEvent, { type: "evidence.ingested" }>>();
  const parseCompletedByKey = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
  for (const event of events) {
    byId.set(event.id, event);
    if (event.type === "evidence.ingested") {
      const key = `${event.payload.evidenceId}\0${event.payload.contentHash}`;
      if (!ingestedByEvidenceAndHash.has(key)) ingestedByEvidenceAndHash.set(key, event);
    } else if (event.type === "ingestion.parse.completed" && event.payload.outputMediaType === extractionMediaType) {
      const key = `${event.payload.evidenceId}\0${event.payload.parseJobId}\0${event.payload.outputHash}`;
      if (!parseCompletedByKey.has(key)) parseCompletedByKey.set(key, event);
    }
  }
  let knowledgeCache: ReturnType<typeof buildGraphProjection>["knowledge"] | undefined;
  let acceptedDateProposals: Map<string, ReviewedKnowledgeProposal> | undefined;
  const usDateOrderCache = new Map<string, boolean>();
  const getKnowledge = () => {
    if (knowledgeCache === undefined) knowledgeCache = buildGraphProjection(events).knowledge;
    return knowledgeCache;
  };
  return {
    byId,
    ingestedByEvidenceAndHash,
    parseCompletedByKey,
    getKnowledge,
    getAcceptedDateProposal(workspaceId: string, authorityId: string) {
      if (acceptedDateProposals === undefined) {
        acceptedDateProposals = new Map();
        for (const proposal of getKnowledge().proposals) {
          if (proposal.reviewState !== "accepted") continue;
          const acceptedId = proposal.history.findLast(entry => entry.action === "accept")?.eventId;
          if (acceptedId === undefined) continue;
          const key = `${proposal.workspaceId}\0${acceptedId}`;
          if (!acceptedDateProposals.has(key)) acceptedDateProposals.set(key, proposal);
        }
      }
      return acceptedDateProposals.get(`${workspaceId}\0${authorityId}`);
    },
    usesUSDateOrder(workspaceId: string, authorityId: string) {
      const key = `${workspaceId}\0${authorityId}`;
      let value = usDateOrderCache.get(key);
      if (value === undefined) {
        value = usesUSDateOrder(events, workspaceId, authorityId);
        usDateOrderCache.set(key, value);
      }
      return value;
    }
  };
}

function projectionEventsForTail(
  events: readonly KnowledgeEvent[],
  watermark: HelixWatermarkView | undefined,
  allowAgentLedgerTail: boolean | undefined,
  readsAssertionNodes: boolean
): readonly KnowledgeEvent[] {
  const tailAllowed = readsAssertionNodes ? isAgentLedgerTailEvent : isSpecialistGraphTailEvent;
  return allowAgentLedgerTail && watermark && watermark.revision > 0 &&
    watermark.revision < events.length && events.slice(watermark.revision).every(tailAllowed)
    ? events.slice(0, watermark.revision)
    : events;
}

export async function beginInvestigativeReadSnapshot(
  scope: InvestigativeReadScope,
  options: {
    readonly readsAssertionNodes?: boolean;
    readonly extractionCache?: VerifiedExtractionCache;
    readonly precomputedEvents?: readonly KnowledgeEvent[];
    readonly precomputedGovernance?: ReturnType<typeof buildGovernanceProjection>;
  } = {}
): Promise<InvestigativeReadSnapshot> {
  const events = options.precomputedEvents ?? await scope.readEvents();
  await scope.authorizeLocalRead(events);
  const head = ledgerWatermarkFromEvents(events);
  const watermark = await readHelixWatermark(scope.client, scope.databaseName, { requireProvenance: true });
  const readsAssertionNodes = options.readsAssertionNodes === true;
  const projectionEvents = projectionEventsForTail(events, watermark, scope.allowAgentLedgerTail, readsAssertionNodes);
  const projectionHead = ledgerWatermarkFromEvents(projectionEvents);
  assertHelixWatermarkCurrent(scope.databaseName, projectionHead, watermark);
  const strictTailEvents = projectionEventsForTail(events, watermark, scope.allowAgentLedgerTail, true);
  const verifiedForAssertionReads = strictTailEvents.length === projectionEvents.length;
  const includeRedactionRequiredEvidence = scope.includeRedactionRequiredEvidence === true;
  const markerGraph = scopedGraph(
    scope.databaseName,
    events,
    includeRedactionRequiredEvidence,
    options.precomputedGovernance,
    false
  );
  const marker = readBatch().varAs("marker", markerGraph.start(investigativeProjectionLabel)
    .has("stableKey", investigativeProjectionKey).limit(2).valueMap()).returning(["marker"]);
  const markers = decode(await scope.client.executeRead(marker), "marker", scope, investigativeProjectionLabel, 2);
  const firstEventId = events[0]?.id;
  if (!firstEventId || markers.length !== 1 || markers[0]!.properties.authorityId !== firstEventId ||
      markers[0]!.properties.sourceEventId !== firstEventId || markers[0]!.properties.sourceId !== scope.databaseName)
    throw new Error("Investigative projection is not initialized; sync the ledger before querying.");
  const hasStructuredProperties =
    markers[0]!.properties.structuredPropertiesVersion === HELIX_STRUCTURED_PROPERTIES_VERSION;
  const hasIdentifierHubs =
    markers[0]!.properties.identifierHubsVersion === HELIX_IDENTIFIER_HUBS_VERSION;
  const rawEmbeddingModelId = markers[0]!.properties.embeddingModelId;
  const embeddingModelId =
    typeof rawEmbeddingModelId === "string" && rawEmbeddingModelId.trim().length > 0
      ? rawEmbeddingModelId
      : undefined;
  const rawEmbeddingDimensions = markers[0]!.properties.embeddingDimensions;
  const embeddingDimensions =
    typeof rawEmbeddingDimensions === "number" &&
    Number.isSafeInteger(rawEmbeddingDimensions) &&
    rawEmbeddingDimensions > 0
      ? rawEmbeddingDimensions
      : undefined;
  const rawEmbeddingMaxInputChars = markers[0]!.properties.embeddingMaxInputChars;
  const embeddingMaxInputChars =
    typeof rawEmbeddingMaxInputChars === "number" &&
    Number.isSafeInteger(rawEmbeddingMaxInputChars) &&
    rawEmbeddingMaxInputChars > 0
      ? rawEmbeddingMaxInputChars
      : undefined;
  const graph = scopedGraph(
    scope.databaseName,
    events,
    includeRedactionRequiredEvidence,
    options.precomputedGovernance,
    hasStructuredProperties
  );
  return Object.freeze({
    databaseName: scope.databaseName,
    workspaceId: scope.workspaceId,
    includeRedactionRequiredEvidence,
    hasStructuredProperties,
    hasIdentifierHubs,
    ...(embeddingModelId === undefined ? {} : { embeddingModelId }),
    ...(embeddingDimensions === undefined ? {} : { embeddingDimensions }),
    ...(embeddingMaxInputChars === undefined ? {} : { embeddingMaxInputChars }),
    events,
    head,
    projectionHead,
    watermark,
    verifiedForAssertionReads,
    graph,
    extractionCache: options.extractionCache ?? scope.extractionCache ?? createVerifiedExtractionCache(),
    eventIndex: createInvestigativeEventIndex(events)
  });
}

export async function verifyInvestigativeReadSnapshot(
  scope: InvestigativeReadScope,
  snapshot: InvestigativeReadSnapshot
): Promise<void> {
  assertHelixWatermarkCurrent(
    scope.databaseName,
    snapshot.projectionHead,
    await readHelixWatermark(scope.client, scope.databaseName, { requireProvenance: true })
  );
  const current = await scope.readEvents();
  await scope.authorizeLocalRead(current);
  assertHelixWatermarkCurrent(scope.databaseName, ledgerWatermarkFromEvents(current), {
    revision: snapshot.head.revision,
    lastAuthorityId: snapshot.head.lastEventId,
    logDigest: snapshot.head.logDigest
  });
}

async function currentRead<T>(
  scope: InvestigativeReadScope,
  run: (
    events: readonly KnowledgeEvent[],
    graph: ScopedGraph,
    eventIndex: InvestigativeEventIndex,
    snapshot: InvestigativeReadSnapshot
  ) => Promise<T>,
  options: { readonly readsAssertionNodes?: boolean } = {}
): Promise<T> {
  const snapshot = scope.readSnapshot;
  if (snapshot !== undefined) {
    if (
      snapshot.databaseName !== scope.databaseName ||
      snapshot.workspaceId !== scope.workspaceId ||
      snapshot.includeRedactionRequiredEvidence !== (scope.includeRedactionRequiredEvidence === true)
    ) {
      throw new Error("Investigative read snapshot does not match the requested scope.");
    }
    if (options.readsAssertionNodes === true && !snapshot.verifiedForAssertionReads) {
      const strictHead = ledgerWatermarkFromEvents(
        projectionEventsForTail(snapshot.events, snapshot.watermark, scope.allowAgentLedgerTail, true)
      );
      assertHelixWatermarkCurrent(scope.databaseName, strictHead, snapshot.watermark);
    }
    return await run(snapshot.events, snapshot.graph, snapshot.eventIndex, snapshot);
  }
  const fresh = await beginInvestigativeReadSnapshot(scope, options);
  const result = await run(fresh.events, fresh.graph, fresh.eventIndex, fresh);
  await verifyInvestigativeReadSnapshot(scope, fresh);
  return result;
}

function scopedGraph(
  databaseName: string,
  events: readonly KnowledgeEvent[],
  includeRedactionRequired = false,
  precomputedGovernance?: ReturnType<typeof buildGovernanceProjection>,
  hasStructuredProperties = false
) {
  const governance = precomputedGovernance ?? buildGovernanceProjection(events);
  const hidden = [...governance.evidenceGovernance.values()]
    .filter(state => state.quarantined || state.tombstoned || state.currentTags.get("credential_risk")?.status === "active")
    .map(state => state.evidenceId);
  if (!includeRedactionRequired) {
    for (const event of events) if (event.type === "evidence.redaction.applied") hidden.push(event.payload.evidenceId);
  }
  const uniqueHidden = [...new Set(hidden)];
  const visible = uniqueHidden.length === 0
    ? undefined
    : uniqueHidden.length <= filterChunkSize
      ? Predicate.not(Predicate.isIn("sourceId", uniqueHidden))
      : Predicate.and(chunkValues(uniqueHidden).map(chunk => Predicate.not(Predicate.isIn("sourceId", [...chunk]))));
  const nodes = (start: Nodes): Nodes => {
    const scoped = start.has("_db", databaseName);
    return visible ? scoped.where(visible) : scoped;
  };
  const edges = (start: Edges): Edges => {
    const scoped = start.edgeHas("_db", databaseName);
    return visible ? scoped.where(visible) : scoped;
  };
  const relationshipEdges = new Set(["RELATES_TO", "paid", "awarded", "employed_by", "owns", "associated_with"]);
  const hop = (start: Nodes, direction: "out" | "in", label: string, evidence?: Predicate) => {
    let next = edges(direction === "out" ? start.outE(label) : start.inE(label));
    if (evidence) next = next.where(evidence);
    if (relationshipEdges.has(label)) next = next.edgeHas("reviewState", "accepted");
    return nodes(direction === "out" ? next.outN() : next.inN());
  };
  return {
    nodes,
    edges,
    hop,
    start: (label: string) => nodes(g().nWithLabel(label)),
    hidden: new Set(hidden),
    hasStructuredProperties
  };
}

function decode(rows: Record<string, unknown>, binding: string, scope: InvestigativeReadScope, label: string, max: number): readonly StoredHelixNode[] {
  const raw = rows[binding];
  if (!Array.isArray(raw) || raw.length > max) throw new Error("Invalid bounded Helix result.");
  const nodes = storedNodesFromReadRows(raw, scope.databaseName, label);
  for (const node of nodes) {
    if (node.properties._db !== scope.databaseName || node.label !== label || !node.stableKey)
      throw new Error("Helix result is outside the requested graph scope.");
  }
  return nodes;
}

export interface InvestigativePassageQuery {
  readonly text: string;
  readonly evidenceId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface InvestigativePassageHit {
  readonly passageId: string;
  readonly score: number;
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly extractionId: string;
  readonly quote: string;
  readonly locator: KnowledgeCitation["locator"];
  readonly sourceEventIds: readonly string[];
  readonly retrieval?: "bm25" | "hybrid";
  readonly rrfScore?: number;
  readonly vectorDistance?: number;
  readonly bm25Score?: number;
}

export interface InvestigativePassageSearchStats {
  readonly exact: { readonly queries: number; readonly hits: number };
  readonly bm25: { readonly queries: number; readonly hits: number };
  readonly hybrid: { readonly queries: number; readonly hits: number };
}

export interface InvestigativePassageSearchResult {
  readonly hits: readonly InvestigativePassageHit[];
  readonly truncated: boolean;
  readonly retrievalMode?: "bm25" | "hybrid";
  readonly stats?: InvestigativePassageSearchStats;
}

interface RankedPassageCandidate {
  readonly node: RankedTextHit["node"];
  readonly score: number;
  readonly retrieval: "bm25" | "hybrid";
  readonly rrfScore?: number;
  readonly vectorDistance?: number;
  readonly bm25Score?: number;
}

const maxPassageBatchQueries = 128;
const passageBatchReadSize = 12;
const passageBatchChunkConcurrency = 4;
const narrowScopeMaxDocs = 2;
const narrowScopeMaxInitialK = 64;
const passageSearchProperties = [
  "evidenceId", "sourceId", "contentHash", "extractionId", "extractionContentHash", "authorityId", "passageIndex", "locator"
] as const;

function oversampledPassageSearchK(
  limit: number,
  candidateExtractionCount: number,
  totalExtractions: number,
  narrowScope: boolean
): number {
  const target = limit + 1;
  if (totalExtractions <= candidateExtractionCount) {
    return Math.min(narrowScope ? narrowScopeMaxInitialK : HELIX_TEXT_SEARCH_LIMIT, target);
  }
  if (narrowScope) {
    return Math.min(
      narrowScopeMaxInitialK,
      Math.max(target * Math.min(totalExtractions, 16) * 2, 32)
    );
  }
  const excluded = Math.max(1, totalExtractions - candidateExtractionCount);
  const ratio = totalExtractions / Math.max(1, candidateExtractionCount);
  return Math.min(
    HELIX_TEXT_SEARCH_LIMIT,
    Math.max(Math.ceil(target * ratio * 2), target + excluded * 8, 64)
  );
}

async function runChunkedTextSearchBatches(
  client: HelixReadClient,
  databaseName: string,
  items: readonly { readonly text: string; readonly k: number }[]
): Promise<readonly (readonly RankedPassageCandidate[])[]> {
  if (items.length === 0) return [];
  const chunks: (readonly { readonly text: string; readonly k: number }[])[] = [];
  for (let index = 0; index < items.length; index += passageBatchReadSize) {
    chunks.push(items.slice(index, index + passageBatchReadSize));
  }
  const results: (readonly RankedPassageCandidate[])[] = [];
  for (let offset = 0; offset < chunks.length; offset += passageBatchChunkConcurrency) {
    const wave = chunks.slice(offset, offset + passageBatchChunkConcurrency);
    const waveResults = await Promise.all(wave.map(async (chunk) => {
      const queries: NodeTextSearchQuery[] = chunk.map((item, chunkIndex) => ({
        label: "Passage",
        property: "text",
        tenantValue: databaseName,
        queryText: item.text,
        k: item.k,
        binding: chunk.length === 1 ? "passages" : `passages_${chunkIndex}`,
        properties: passageSearchProperties
      }));
      const batches = await searchNodeTextIndexBatch(client, queries);
      return batches.map((hits) =>
        hits.map((hit): RankedPassageCandidate => ({
          node: hit.node,
          score: hit.score,
          retrieval: "bm25",
          bm25Score: hit.score
        }))
      );
    }));
    for (const chunkResult of waveResults) {
      for (const hits of chunkResult) results.push(hits);
    }
  }
  return results;
}

async function runChunkedHybridSearchBatches(
  client: HelixRawReadClient,
  databaseName: string,
  items: readonly { readonly text: string; readonly queryVector: readonly number[]; readonly k: number }[]
): Promise<readonly (readonly RankedPassageCandidate[])[]> {
  if (items.length === 0) return [];
  const chunks: (readonly { readonly text: string; readonly queryVector: readonly number[]; readonly k: number }[])[] = [];
  for (let index = 0; index < items.length; index += passageBatchReadSize) {
    chunks.push(items.slice(index, index + passageBatchReadSize));
  }
  const results: (readonly RankedPassageCandidate[])[] = [];
  for (let offset = 0; offset < chunks.length; offset += passageBatchChunkConcurrency) {
    const wave = chunks.slice(offset, offset + passageBatchChunkConcurrency);
    const waveResults = await Promise.all(wave.map(async (chunk) => {
      const queries: HybridSearchQuery[] = chunk.map((item, chunkIndex) => {
        const boundedK = Math.min(item.k, HELIX_HYBRID_MAX_ARM_K);
        return {
          target: "nodes",
          label: "Passage",
          tenantValue: databaseName,
          vector: {
            property: CESTUS_PASSAGE_VECTOR_PROPERTY,
            queryVector: item.queryVector,
            k: boundedK
          },
          text: {
            property: "text",
            queryText: item.text,
            k: boundedK
          },
          rrfK: HELIX_HYBRID_DEFAULT_RRF_K,
          limit: boundedK,
          binding: chunk.length === 1 ? "passages" : `passages_${chunkIndex}`,
          properties: passageSearchProperties
        };
      });
      const batches = await executeHybridSearchBatch(client, queries);
      return batches.map((hits) =>
        hits.map((hit): RankedPassageCandidate => ({
          node: {
            ...(hit.engineId === undefined ? {} : { engineId: hit.engineId }),
            label: hit.label,
            databaseName: hit.databaseName,
            stableKey: hit.stableKey,
            properties: hit.properties
          },
          score: hit.rrfScore,
          retrieval: "hybrid",
          rrfScore: hit.rrfScore,
          ...(hit.distance === undefined ? {} : { vectorDistance: hit.distance }),
          ...(hit.score === undefined ? {} : { bm25Score: hit.score })
        }))
      );
    }));
    for (const chunkResult of waveResults) {
      for (const hits of chunkResult) results.push(hits);
    }
  }
  return results;
}

export async function searchInvestigativePassagesBatch(
  scope: InvestigativeReadScope,
  queries: readonly InvestigativePassageQuery[]
): Promise<readonly InvestigativePassageSearchResult[]> {
  if (queries.length > maxPassageBatchQueries) throw new Error("Passage search batch exceeds the query limit.");
  const normalized = queries.map(query => {
    const limit = limitFor(query.limit);
    if (!query.text.trim() || query.text.length > 500) throw new Error("Invalid passage search query.");
    return { text: query.text, evidenceId: query.evidenceId, limit };
  });
  const preselected = new Set(scope.evidenceIds);
  if (scope.evidenceIds === undefined ||
      normalized.some(query => query.evidenceId !== undefined && !preselected.has(query.evidenceId)))
    throw new Error("Passage search requires a bounded selected evidence scope.");
  if (normalized.length === 0) return [];
  return currentRead(scope, async (events, graph, _eventIndex, snapshot) => {
    const selected = new Set(scope.evidenceIds);
    if (scope.evidenceIds === undefined ||
        normalized.some(query => query.evidenceId !== undefined && !selected.has(query.evidenceId)))
      throw new Error("Passage search requires a bounded selected evidence scope.");
    const permits = (id: string) => selected.has(id) && !graph.hidden.has(id);
    const originals = new Map<string, Extract<KnowledgeEvent, { type: "evidence.ingested" }>>();
    const latest = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
    const terminal = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
    let totalExtractions = 0;
    for (const event of events) {
      if (event.type === "ingestion.parse.completed") totalExtractions += 1;
      if (event.type === "evidence.ingested" && permits(event.payload.evidenceId))
        originals.set(event.payload.evidenceId, event);
      if ((event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") && permits(event.payload.evidenceId)) {
        const key = JSON.stringify([event.payload.evidenceId, event.payload.parseJobId]);
        terminal.delete(key);
        if (event.type === "ingestion.parse.completed") terminal.set(key, event);
      }
    }
    for (const event of terminal.values()) latest.set(event.payload.evidenceId, event);
    const allEvidenceIds = [...latest.keys()];
    const allExtractionIds = [...new Set([...latest.values()].map(event => event.payload.parseJobId))];
    const allExtractionSet = new Set(allExtractionIds);
    const reads = canonicalCitationReads(scope, "Helix passage bytes do not match canonical hashes.");

    interface PlannedPassageQuery {
      readonly index: number;
      readonly query: typeof normalized[number];
      readonly candidateEvidenceIds: readonly string[];
      readonly candidateExtractionSet: ReadonlySet<string>;
      readonly isNarrowScope: boolean;
      readonly initialK: number;
    }

    const planned: PlannedPassageQuery[] = [];
    for (let index = 0; index < normalized.length; index += 1) {
      const query = normalized[index]!;
      let candidateEvidenceIds: readonly string[];
      let candidateExtractionSet: ReadonlySet<string>;
      if (query.evidenceId !== undefined) {
        const extraction = latest.get(query.evidenceId);
        if (!extraction) continue;
        candidateEvidenceIds = [query.evidenceId];
        candidateExtractionSet = new Set([extraction.payload.parseJobId]);
      } else {
        if (allExtractionSet.size === 0) continue;
        candidateEvidenceIds = allEvidenceIds;
        candidateExtractionSet = allExtractionSet;
      }
      const isNarrowScope = candidateEvidenceIds.length <= narrowScopeMaxDocs;
      planned.push({
        index,
        query,
        candidateEvidenceIds,
        candidateExtractionSet,
        isNarrowScope,
        initialK: oversampledPassageSearchK(
          query.limit,
          candidateExtractionSet.size,
          totalExtractions,
          isNarrowScope
        )
      });
    }

    const emptyStats: InvestigativePassageSearchStats = {
      exact: { queries: 0, hits: 0 },
      bm25: { queries: 0, hits: 0 },
      hybrid: { queries: 0, hits: 0 }
    };
    const results: InvestigativePassageSearchResult[] = normalized.map(() => ({
      hits: [],
      truncated: false,
      retrievalMode: "bm25",
      stats: emptyStats
    }));
    if (planned.length === 0) return results;

    const filterInScope = (
      ranked: readonly RankedPassageCandidate[],
      requestedK: number,
      candidateExtractionSet: ReadonlySet<string>
    ): RankedPassageCandidate[] => {
      if (ranked.length > requestedK) throw new Error("Invalid bounded Helix passage result.");
      const kept: RankedPassageCandidate[] = [];
      for (const hit of ranked) {
        const { node } = hit;
        const extractionId = node.properties.extractionId;
        if (node.label !== "Passage" || node.properties._db !== scope.databaseName || typeof extractionId !== "string") {
          throw new Error("Helix passage has no current selected evidence provenance.");
        }
        if (!candidateExtractionSet.has(extractionId)) continue;
        kept.push(hit);
      }
      kept.sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey));
      return kept;
    };

    const skipCredential = scope.skipCredentialShapedExtractions === true;
    const verifyRankedHits = async (
      query: typeof normalized[number],
      inScope: readonly RankedPassageCandidate[]
    ): Promise<{ readonly hits: InvestigativePassageHit[]; readonly omitted: boolean }> => {
      const hits: InvestigativePassageHit[] = [];
      let omitted = false;
      for (const candidate of inScope) {
        const { node, score } = candidate;
        const { evidenceId, sourceId, contentHash, extractionId, extractionContentHash, authorityId, passageIndex, locator } = node.properties;
        const original = typeof evidenceId === "string" ? originals.get(evidenceId) : undefined;
        const extraction = typeof evidenceId === "string" ? latest.get(evidenceId) : undefined;
        if (node.label !== "Passage" || node.properties._db !== scope.databaseName || !original || !extraction ||
            typeof evidenceId !== "string" || (query.evidenceId !== undefined && evidenceId !== query.evidenceId) ||
            sourceId !== evidenceId || contentHash !== original.payload.contentHash ||
            typeof contentHash !== "string" || !isValidContentHash(contentHash) ||
            extractionId !== extraction.payload.parseJobId || extractionContentHash !== extraction.payload.outputHash ||
            typeof extractionContentHash !== "string" || !isValidContentHash(extractionContentHash) ||
            extraction.payload.outputMediaType !== extractionMediaType || authorityId !== extraction.id ||
            typeof passageIndex !== "number" || !Number.isSafeInteger(passageIndex) || passageIndex < 0 ||
            node.stableKey !== helixPassageStableKey(evidenceId, extractionId, passageIndex))
          throw new Error("Helix passage has no current selected evidence provenance.");
        if (hits.length === query.limit) {
          omitted = true;
          continue;
        }
        const [sourceOk, canonical] = await Promise.all([
          reads.sourceMatches(contentHash), reads.extraction(extractionContentHash)
        ]);
        if (!sourceOk) throw new Error("Helix passage bytes do not match canonical hashes.");
        const { artifact, textHasCredential } = canonical;
        const passage = artifact.passages[passageIndex];
        if (!passage || artifact.evidenceId !== evidenceId || artifact.extractionId !== extractionId ||
            artifact.sourceContentHash !== contentHash || JSON.stringify(passage.locator) !== locator ||
            passage.text !== node.properties.text)
          throw new Error("Helix passage does not match a safe canonical passage.");
        if (textHasCredential || containsCredentialShapedEvidenceText(passage.text)) {
          if (skipCredential) continue;
          throw new Error("Helix passage does not match a safe canonical passage.");
        }
        if (passage.text.length > 2_000) {
          omitted = true;
          continue;
        }
        hits.push({
          passageId: node.stableKey,
          score,
          evidenceId,
          contentHash,
          extractionId,
          quote: passage.text,
          locator: structuredClone(passage.locator),
          sourceEventIds: [original.id, extraction.id],
          retrieval: candidate.retrieval,
          ...(candidate.rrfScore === undefined ? {} : { rrfScore: candidate.rrfScore }),
          ...(candidate.vectorDistance === undefined ? {} : { vectorDistance: candidate.vectorDistance }),
          ...(candidate.bm25Score === undefined ? {} : { bm25Score: candidate.bm25Score })
        });
      }
      return { hits, omitted };
    };

    const recoverSaturatedCanonicalHits = async (
      query: typeof normalized[number],
      candidateEvidenceIds: readonly string[],
      existingHits: readonly InvestigativePassageHit[]
    ): Promise<{ readonly hits: InvestigativePassageHit[]; readonly omitted: boolean }> => {
      const queryTokens = helixTextQueryTokens(query.text);
      if (queryTokens.length === 0) return { hits: [...existingHits], omitted: false };
      const queryTokenSet = new Set(queryTokens);
      const seenPassageIds = new Set(existingHits.map((hit) => hit.passageId));
      const fallbackCandidates: Array<{ readonly hit: InvestigativePassageHit; readonly fallbackScore: number }> = [];
      let omitted = false;
      for (const evidenceId of candidateEvidenceIds) {
        const original = originals.get(evidenceId);
        const extraction = latest.get(evidenceId);
        if (!original || !extraction || extraction.payload.outputMediaType !== extractionMediaType) continue;
        const contentHash = original.payload.contentHash;
        const extractionContentHash = extraction.payload.outputHash;
        if (!isValidContentHash(contentHash) || !isValidContentHash(extractionContentHash)) continue;
        const [sourceOk, canonical] = await Promise.all([
          reads.sourceMatches(contentHash), reads.extraction(extractionContentHash)
        ]);
        if (!sourceOk) throw new Error("Helix passage bytes do not match canonical hashes.");
        const { artifact, textHasCredential } = canonical;
        const extractionId = extraction.payload.parseJobId;
        if (artifact.evidenceId !== evidenceId || artifact.extractionId !== extractionId ||
            artifact.sourceContentHash !== contentHash)
          throw new Error("Helix passage does not match a safe canonical passage.");
        if (textHasCredential && skipCredential) continue;
        for (let passageIndex = 0; passageIndex < artifact.passages.length; passageIndex += 1) {
          const passage = artifact.passages[passageIndex]!;
          const passageId = helixPassageStableKey(evidenceId, extractionId, passageIndex);
          if (seenPassageIds.has(passageId)) continue;
          const passageTokens = helixTextTokens(passage.text);
          if (passageTokens.length === 0) continue;
          const matchedDistinct = new Set<string>();
          let matchedTotal = 0;
          for (const token of passageTokens) {
            if (queryTokenSet.has(token)) {
              matchedDistinct.add(token);
              matchedTotal += 1;
            }
          }
          if (matchedDistinct.size === 0) continue;
          if (textHasCredential || containsCredentialShapedEvidenceText(passage.text)) {
            if (skipCredential) continue;
            throw new Error("Helix passage does not match a safe canonical passage.");
          }
          if (passage.text.length > 2_000) {
            omitted = true;
            continue;
          }
          const fallbackScore = matchedDistinct.size + matchedTotal / (passageTokens.length + 10);
          fallbackCandidates.push({
            fallbackScore,
            hit: {
              passageId,
              score: fallbackScore,
              evidenceId,
              contentHash,
              extractionId,
              quote: passage.text,
              locator: structuredClone(passage.locator),
              sourceEventIds: [original.id, extraction.id]
            }
          });
        }
      }
      fallbackCandidates.sort((left, right) =>
        right.fallbackScore - left.fallbackScore || left.hit.passageId.localeCompare(right.hit.passageId)
      );
      const minExistingScore = existingHits.length > 0
        ? Math.min(...existingHits.map((hit) => hit.score))
        : undefined;
      const maxFallbackScore = fallbackCandidates.length > 0 ? fallbackCandidates[0]!.fallbackScore : 1;
      const merged = [...existingHits];
      for (const candidate of fallbackCandidates) {
        if (merged.length === query.limit) {
          omitted = true;
          break;
        }
        const scaledScore = minExistingScore !== undefined && minExistingScore > 0
          ? (minExistingScore * 0.5) * (candidate.fallbackScore / Math.max(maxFallbackScore, 1))
          : candidate.fallbackScore;
        merged.push({ ...candidate.hit, score: scaledScore > 0 ? scaledScore : 1e-6 });
      }
      return { hits: merged, omitted };
    };

    const rawClient: HelixRawReadClient | undefined =
      typeof scope.client.executeRawRead === "function"
        ? { executeRawRead: scope.client.executeRawRead.bind(scope.client) }
        : undefined;
    const queryVectorsByText = new Map<string, readonly number[]>();
    let activeRetrievalMode: "hybrid" | "bm25" = "bm25";
    if (scope.embeddingProvider !== undefined && rawClient !== undefined) {
      validateEmbeddingProviderIdentity(scope.embeddingProvider);
      const embeddingIdentityMatches =
        snapshot.embeddingModelId === scope.embeddingProvider.modelId &&
        snapshot.embeddingDimensions === scope.embeddingProvider.dimensions &&
        snapshot.embeddingMaxInputChars === scope.embeddingProvider.maxInputChars;
      if (embeddingIdentityMatches) {
        const distinctTexts = [...new Set(planned.map((entry) => entry.query.text))];
        try {
          const embedded = await embedBatchValidated(scope.embeddingProvider, distinctTexts);
          for (let i = 0; i < distinctTexts.length; i += 1) {
            queryVectorsByText.set(distinctTexts[i]!, Array.from(embedded[i]!));
          }
          activeRetrievalMode = "hybrid";
        } catch (error) {
          if (
            error instanceof HelixEmbeddingError &&
            (error.code === "embedding_endpoint_error" || error.code === "embedding_timeout")
          ) {
            activeRetrievalMode = "bm25";
          } else {
            throw error;
          }
        }
      }
    }

    const executePlannedBatches = async (
      items: readonly { readonly text: string; readonly k: number }[]
    ): Promise<readonly (readonly RankedPassageCandidate[])[]> => {
      if (activeRetrievalMode === "hybrid" && rawClient !== undefined) {
        try {
          return await runChunkedHybridSearchBatches(
            rawClient,
            scope.databaseName,
            items.map((item) => ({
              text: item.text,
              queryVector: queryVectorsByText.get(item.text)!,
              k: item.k
            }))
          );
        } catch (error) {
          if (error instanceof HelixHybridSearchError && error.code === "index_not_found") {
            activeRetrievalMode = "bm25";
          } else {
            throw error;
          }
        }
      }
      return await runChunkedTextSearchBatches(scope.client, scope.databaseName, items);
    };

    const initialBatches = await executePlannedBatches(
      planned.map((entry) => ({ text: entry.query.text, k: entry.initialK }))
    );

    const rawByPlannedIndex: (readonly RankedPassageCandidate[])[] = [...initialBatches];
    const finalKByPlannedIndex: number[] = planned.map((entry) => entry.initialK);
    const verifiedByPlannedIndex: Array<{ readonly hits: InvestigativePassageHit[]; readonly omitted: boolean }> = [];
    for (let plannedIndex = 0; plannedIndex < planned.length; plannedIndex += 1) {
      const entry = planned[plannedIndex]!;
      const inScope = filterInScope(rawByPlannedIndex[plannedIndex]!, entry.initialK, entry.candidateExtractionSet);
      verifiedByPlannedIndex.push(await verifyRankedHits(entry.query, inScope));
    }

    const retryPlannedIndices: number[] = [];
    for (let plannedIndex = 0; plannedIndex < planned.length; plannedIndex += 1) {
      const entry = planned[plannedIndex]!;
      const raw = rawByPlannedIndex[plannedIndex]!;
      const verified = verifiedByPlannedIndex[plannedIndex]!;
      if (
        !entry.isNarrowScope &&
        (verified.hits.length < entry.query.limit || (!verified.omitted && verified.hits.length === entry.query.limit)) &&
        raw.length >= entry.initialK &&
        entry.initialK < HELIX_TEXT_SEARCH_LIMIT
      ) {
        retryPlannedIndices.push(plannedIndex);
      }
    }
    if (retryPlannedIndices.length > 0) {
      const retryBatches = await executePlannedBatches(
        retryPlannedIndices.map((plannedIndex) => ({ text: planned[plannedIndex]!.query.text, k: HELIX_TEXT_SEARCH_LIMIT }))
      );
      for (let retryOffset = 0; retryOffset < retryPlannedIndices.length; retryOffset += 1) {
        const plannedIndex = retryPlannedIndices[retryOffset]!;
        const entry = planned[plannedIndex]!;
        const retryRaw = retryBatches[retryOffset]!;
        rawByPlannedIndex[plannedIndex] = retryRaw;
        finalKByPlannedIndex[plannedIndex] = HELIX_TEXT_SEARCH_LIMIT;
        const inScope = filterInScope(retryRaw, HELIX_TEXT_SEARCH_LIMIT, entry.candidateExtractionSet);
        verifiedByPlannedIndex[plannedIndex] = await verifyRankedHits(entry.query, inScope);
      }
    }

    const canonicalFallbackMaxDocs = 16;
    for (let plannedIndex = 0; plannedIndex < planned.length; plannedIndex += 1) {
      const entry = planned[plannedIndex]!;
      const { index, query, isNarrowScope } = entry;
      let verified = verifiedByPlannedIndex[plannedIndex]!;
      const initialHitsCount = verified.hits.length;
      const raw = rawByPlannedIndex[plannedIndex]!;
      const finalK = finalKByPlannedIndex[plannedIndex]!;
      const modeForQuery: "hybrid" | "bm25" =
        raw.some((candidate) => candidate.retrieval === "hybrid") || activeRetrievalMode === "hybrid"
          ? "hybrid"
          : "bm25";
      let ranCanonicalRecovery = false;
      let recoveredExhaustively = false;
      let exactRecoveredHits = 0;
      const shouldRecoverCanonical = isNarrowScope
        ? raw.length >= finalK && verified.hits.length < query.limit
        : finalK === HELIX_TEXT_SEARCH_LIMIT && raw.length >= HELIX_TEXT_SEARCH_LIMIT && verified.hits.length < query.limit;
      if (shouldRecoverCanonical) {
        const candidateEvidenceIds = isNarrowScope
          ? entry.candidateEvidenceIds
          : (entry.candidateEvidenceIds.length <= canonicalFallbackMaxDocs ? entry.candidateEvidenceIds : []);
        if (candidateEvidenceIds.length > 0) {
          const recovered = await recoverSaturatedCanonicalHits(query, candidateEvidenceIds, verified.hits);
          exactRecoveredHits = Math.max(0, recovered.hits.length - initialHitsCount);
          verified = { hits: recovered.hits, omitted: verified.omitted || recovered.omitted };
          ranCanonicalRecovery = true;
          recoveredExhaustively = modeForQuery === "bm25";
        }
      }
      const stats: InvestigativePassageSearchStats = {
        exact: { queries: ranCanonicalRecovery ? 1 : 0, hits: exactRecoveredHits },
        bm25: { queries: modeForQuery === "bm25" ? 1 : 0, hits: modeForQuery === "bm25" ? initialHitsCount : 0 },
        hybrid: { queries: modeForQuery === "hybrid" ? 1 : 0, hits: modeForQuery === "hybrid" ? initialHitsCount : 0 }
      };
      results[index] = {
        hits: verified.hits,
        truncated: verified.omitted || (!recoveredExhaustively && raw.length >= finalK && (isNarrowScope || finalK === HELIX_TEXT_SEARCH_LIMIT)),
        retrievalMode: modeForQuery,
        stats
      };
    }
    return results;
  });
}

export async function searchInvestigativePassages(scope: InvestigativeReadScope, query: InvestigativePassageQuery) {
  return (await searchInvestigativePassagesBatch(scope, [query]))[0]!;
}

export async function findCrossAgencyBridges(scope: InvestigativeReadScope, query: {
  readonly kinds: readonly BridgeKind[];
  readonly value?: string;
  readonly limit?: number;
  readonly acceptedOnly?: boolean;
  readonly cursor?: string;
}) {
  const limit = limitFor(query.limit);
  const kinds = [...new Set(query.kinds)];
  if (!kinds.length || kinds.some(kind => !bridgeKinds.includes(kind)) ||
      (query.value !== undefined && (query.value.length > 200 || kinds.some(kind => !normalizeBridgeValue(kind, query.value!)))))
    throw new Error("Invalid bridge query.");
  return currentRead(scope, async (events, graph, eventIndex) => {
    const cursorScope = sha256ContentHash(JSON.stringify([
      scope.workspaceId, scope.databaseName, ledgerWatermarkFromEvents(events),
      scope.evidenceIds, kinds, query.value, query.acceptedOnly === true
    ]));
    const offset = query.cursor === undefined ? 0 : Number(query.cursor.split("/")[1]);
    if (query.cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 ||
        query.cursor !== `${cursorScope}/${offset}`))
      throw new Error("Invalid or stale bridge cursor.");
    const knowledge = eventIndex.getKnowledge();
    const selectedEvidenceSet = scope.evidenceIds ? new Set(scope.evidenceIds) : undefined;
    const eligibleAuthorities = [...new Set(knowledge.proposals.flatMap(proposal => {
      if (proposal.workspaceId !== scope.workspaceId || proposal.evidence.some(citation => graph.hidden.has(citation.evidenceId))) return [];
      if (selectedEvidenceSet && proposal.evidence.some(citation => !selectedEvidenceSet.has(citation.evidenceId))) return [];
      const mentionKind = proposal.kind === "entity" ? mentionBridgeKind(proposal.entityType) : undefined;
      if (mentionKind && kinds.includes(mentionKind) && proposal.value.type === "string" &&
          (proposal.reviewState === "accepted" || (!query.acceptedOnly && proposal.reviewState === "proposed")) &&
          (query.value === undefined || normalizeBridgeValue(mentionKind, proposal.value.value) === normalizeBridgeValue(mentionKind, query.value)))
        return [proposal.proposalEventId];
      if (kinds.includes("date") && proposal.reviewState === "accepted" &&
          (proposal.kind === "occurrence" || (proposal.kind === "fact" && proposal.value.type === "date"))) {
        const accepted = proposal.history.findLast(item => item.action === "accept");
        if (accepted) return [accepted.eventId];
      }
      return [];
    }))];
    const matches = kinds.map(kind => query.value === undefined ? Predicate.eq("kind", kind) : Predicate.and([
      Predicate.eq("kind", kind), Predicate.eq("normalizedValue", normalizeBridgeValue(kind, query.value))
    ]));
    const kindMatch = matches.length === 1 ? matches[0]! : Predicate.or(matches);
    const verify = bridgeVerifier(scope, events, graph.hidden, knowledge, eventIndex);
    const groups = new Map<string, {
      kind: BridgeKind;
      normalizedValue: string;
      sources: BridgeSource[];
      agencyCounts: Map<string, number>;
    }>();
    let scanTruncated = false;
    let omittedSourceCount = 0;
    if (eligibleAuthorities.length) {
      const authorityChunks = chunkValues(eligibleAuthorities, filterChunkSize);
      const rawRows: StoredHelixNode[] = [];
      for (const authChunk of authorityChunks) {
        const remainingBudget = bridgeMaxScanRows - rawRows.length;
        if (remainingBudget <= 0) {
          scanTruncated = true;
          break;
        }
        const paged = await paginateOrderedNodes({
          scope,
          label: investigativeBridgeLabel,
          binding: "bridges",
          maxRows: remainingBudget,
          buildBatch: (afterStableKey, fetchLimit) => {
            let candidates = graph.start(investigativeBridgeLabel)
              .where(Predicate.isIn("authorityId", [...authChunk]))
              .where(kindMatch);
            if (afterStableKey !== undefined) {
              candidates = candidates.where(Predicate.gt("stableKey", afterStableKey));
            }
            return readBatch().varAs("bridges", ordered(candidates, fetchLimit).valueMap()).returning(["bridges"]);
          }
        });
        rawRows.push(...paged.rows);
        scanTruncated ||= paged.scanTruncated;
      }
      const rows = dedupSortedNodes(rawRows);
      for (const row of rows) {
        const candidate = await verify(row);
        if (candidate === undefined) continue;
        const { kind, normalizedValue, sources, omittedSources } = candidate;
        if (query.acceptedOnly && sources.some(source => source.reviewState !== "accepted"))
          throw new Error("Helix bridge is outside the requested review state.");
        omittedSourceCount += omittedSources;
        const key = JSON.stringify([kind, normalizedValue]);
        const group = groups.get(key) ?? { kind, normalizedValue, sources: [], agencyCounts: new Map<string, number>() };
        omittedSourceCount += appendBoundedBridgeSources(group, sources, bridgeMaxSourcesPerGroup);
        groups.set(key, group);
      }
    }
    const hits = [...groups.values()].filter(group => group.agencyCounts.size >= 2)
      .map(({ kind, normalizedValue, sources }) => ({ kind, normalizedValue, sources }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.normalizedValue.localeCompare(b.normalizedValue));
    const reviews = rankBridgeReviews(hits);
    const end = offset + limit;
    const pageHits = hits.slice(offset, end);
    const pageReviews = reviews.slice(offset, end);
    const hasMorePages = hits.length > end || reviews.length > end;
    const truncated = hasMorePages || scanTruncated || omittedSourceCount > 0;
    return {
      hits: pageHits,
      reviews: pageReviews,
      truncated,
      totalCount: hits.length,
      omittedCount: Math.max(0, hits.length - pageHits.length),
      totalReviewCount: reviews.length,
      omittedReviewCount: Math.max(0, reviews.length - pageReviews.length),
      ...(omittedSourceCount > 0 ? { omittedSourceCount } : {}),
      ...(hasMorePages ? { nextCursor: `${cursorScope}/${end}` } : {})
    };
  });
}

function boundSourcesPreservingAgencies<T extends { readonly agencyId: string }>(
  sources: readonly T[],
  limit: number
): { readonly kept: T[]; readonly omitted: number } {
  if (sources.length <= limit) return { kept: [...sources], omitted: 0 };
  const kept: T[] = [];
  const seenAgencies = new Set<string>();
  const deferred: T[] = [];
  for (const source of sources) {
    if (!seenAgencies.has(source.agencyId)) {
      if (kept.length < limit) {
        seenAgencies.add(source.agencyId);
        kept.push(source);
      }
    } else {
      deferred.push(source);
    }
  }
  for (const source of deferred) {
    if (kept.length >= limit) break;
    kept.push(source);
  }
  return { kept, omitted: Math.max(0, sources.length - kept.length) };
}

function appendBoundedBridgeSources(
  group: {
    readonly sources: BridgeSource[];
    readonly agencyCounts: Map<string, number>;
  },
  incoming: readonly BridgeSource[],
  limit: number
): number {
  let omitted = 0;
  for (const source of incoming) {
    if (group.sources.length < limit) {
      group.sources.push(source);
      group.agencyCounts.set(source.agencyId, (group.agencyCounts.get(source.agencyId) ?? 0) + 1);
      continue;
    }
    if (!group.agencyCounts.has(source.agencyId)) {
      let replaceIndex = -1;
      for (let index = group.sources.length - 1; index >= 0; index -= 1) {
        const existingAgency = group.sources[index]!.agencyId;
        if ((group.agencyCounts.get(existingAgency) ?? 0) > 1) {
          replaceIndex = index;
          break;
        }
      }
      if (replaceIndex !== -1) {
        const evictedAgency = group.sources[replaceIndex]!.agencyId;
        group.agencyCounts.set(evictedAgency, (group.agencyCounts.get(evictedAgency) ?? 1) - 1);
        group.sources[replaceIndex] = source;
        group.agencyCounts.set(source.agencyId, 1);
      }
    }
    omitted += 1;
  }
  return omitted;
}

function rankBridgeReviews(hits: readonly { kind: BridgeKind; normalizedValue: string; sources: readonly BridgeSource[] }[]) {
  const reviews = new Map<string, {
    kind: Exclude<BridgeKind, "date">; normalizedValue: string; signal: "same" | "not-same" | "unresolved";
    score: number; left: BridgeSource; right: BridgeSource;
  }>();
  for (const { kind, normalizedValue, sources } of hits) {
    if (kind === "date") continue;
    const references = sources.map(source => ({
      source, agency: source.agencyId,
      identity: source.mentionId === null ? `assertion:${source.assertionId}` : `mention:${source.mentionId}`
    }));
    for (const [index, left] of references.entries()) {
      for (let i = index + 1; i < references.length; i += 1) {
        const right = references[i]!;
        if (left.agency === right.agency || left.identity === right.identity) continue;
        const key = JSON.stringify([kind, ...[left.identity, right.identity].sort()]);
        const leftEntity = left.source.boundEntityId;
        const rightEntity = right.source.boundEntityId;
        const signal = leftEntity && rightEntity ? leftEntity === rightEntity ? "same" : "not-same" : "unresolved";
        const score = signal === "unresolved" ? 1 : 2;
        if (score > (reviews.get(key)?.score ?? 0))
          reviews.set(key, { kind, normalizedValue, signal, score, left: left.source, right: right.source });
      }
    }
  }
  return [...reviews.values()].sort((a, b) => b.score - a.score);
}

function bridgeVerifier(
  scope: InvestigativeReadScope,
  events: readonly KnowledgeEvent[],
  hidden: ReadonlySet<string>,
  knowledge: ReturnType<typeof buildGraphProjection>["knowledge"],
  eventIndex: InvestigativeEventIndex
) {
  const proposals = new Map(knowledge.proposals.map(item => [item.assertionId, item]));
  const bindings = new Map(knowledge.bindings.map(item => [item.mentionId, item]));
  const originals = new Map<string, Extract<KnowledgeEvent, { type: "evidence.ingested" }>>();
  type Producer = Pick<BridgeSource, "sourceCollectionId" | "agencyId" | "agency" | "sourceEventIds">;
  const productions = new Map<string, Map<string, Map<string, Producer>>>();
  const { agencies, byLink, attributions } = projectIngestionProducers(events);
  const registrationIds = new Map<string, string>();
  const extractions = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
  for (const event of events) {
    if (event.type === "evidence.ingested") originals.set(event.payload.evidenceId, event);
    if (event.type === "ingestion.source.registered") registrationIds.set(event.payload.sourceCollectionId, event.id);
    if (event.type === "ingestion.evidence.linked") {
      const { evidenceId, sourceCollectionId, contentHash } = event.payload;
      const producer = byLink.get(event.id);
      if (!producer) continue;
      const registrationId = registrationIds.get(sourceCollectionId);
      const agencyRegistrationId = agencies.get(producer.agencyId)?.registration.id;
      if (registrationId === undefined || agencyRegistrationId === undefined)
        throw new Error("Helix bridge producer has no canonical registration.");
      const byHash = productions.get(evidenceId) ?? new Map<string, Map<string, Producer>>();
      const collections = byHash.get(contentHash) ?? new Map<string, Producer>();
      if (!collections.has(sourceCollectionId)) collections.set(sourceCollectionId, {
        sourceCollectionId, agencyId: producer.agencyId, agency: producer.name,
        sourceEventIds: [...new Set([
          registrationId, agencyRegistrationId, attributions.get(sourceCollectionId)?.id ?? registrationId, event.id
        ])]
      });
      byHash.set(contentHash, collections);
      productions.set(evidenceId, byHash);
    }
    if (event.type === "ingestion.parse.completed")
      extractions.set(JSON.stringify([event.payload.evidenceId, event.payload.parseJobId]), event);
    if (event.type === "ingestion.parse.failed")
      extractions.delete(JSON.stringify([event.payload.evidenceId, event.payload.parseJobId]));
  }
  const reads = canonicalCitationReads(scope, "Helix bridge citation bytes do not match canonical hashes.");
  const skipCredential = scope.skipCredentialShapedExtractions === true;
  return async (row: StoredHelixNode) => {
    const p = row.properties;
    const proposal = typeof p.assertionId === "string" ? proposals.get(p.assertionId) : undefined;
    const index = p.citationIndex;
    if (!proposal || proposal.workspaceId !== scope.workspaceId ||
        typeof index !== "number" || !Number.isInteger(index) || typeof p.role !== "string")
      throw new Error("Helix bridge has no current review authority.");
    const { reviewState } = proposal;
    if (reviewState !== "proposed" && reviewState !== "accepted") return undefined;
    const citation = proposal.evidence[index];
    const acceptanceId = reviewState === "accepted" ? proposal.history.findLast(item => item.action === "accept")?.eventId : undefined;
    if (reviewState === "accepted" && acceptanceId === undefined)
      throw new Error("Helix bridge has no acceptance decision.");
    const authorityId = p.role === "name" ? proposal.proposalEventId : acceptanceId;
    if (!citation || citation.workspaceId !== scope.workspaceId || !authorityId || p.authorityId !== authorityId ||
        row.stableKey !== `bridge:${authorityId}:${p.role}:${index}` ||
        p.evidenceId !== citation.evidenceId || p.sourceId !== citation.evidenceId ||
        p.contentHash !== citation.sourceContentHash || p.quoteHash !== sha256ContentHash(citation.quote) ||
        p.locator !== JSON.stringify(citation.locator))
      throw new Error("Helix bridge citation does not match ledger authority.");
    if (hidden.has(citation.evidenceId)) return undefined;
    const value = bridgeValue(proposal, p.role, citation, index,
      acceptanceId !== undefined && eventIndex.usesUSDateOrder(proposal.workspaceId, acceptanceId));
    if (!value || p.kind !== value.kind || p.normalizedValue !== normalizeBridgeValue(value.kind, value.value))
      throw new Error("Helix bridge value is not grounded by its citation.");
    const production = productions.get(citation.evidenceId)?.get(citation.sourceContentHash);
    if (!production?.size) return undefined;
    const allProducers = [...production.values()];
    allProducers.sort((a, b) => a.sourceCollectionId < b.sourceCollectionId ? -1 : a.sourceCollectionId > b.sourceCollectionId ? 1 : 0);
    const { kept: producers, omitted: omittedSources } = boundSourcesPreservingAgencies(allProducers, bridgeMaxSourcesPerGroup);
    const original = originals.get(citation.evidenceId);
    const extraction = extractions.get(JSON.stringify([citation.evidenceId, citation.extractionId]));
    if (!original || original.payload.contentHash !== citation.sourceContentHash ||
        extraction?.payload.outputHash !== citation.extractionContentHash || extraction.payload.outputMediaType !== extractionMediaType)
      throw new Error("Helix bridge citation has no canonical original and derivative.");
    if (citation.provenanceEventIds.length !== 2 ||
        !citation.provenanceEventIds.includes(original.id) || !citation.provenanceEventIds.includes(extraction.id))
      throw new Error("Helix bridge citation has invalid source event references.");
    const { sourceContentHash, extractionContentHash } = citation;
    if (!isValidContentHash(sourceContentHash) || !isValidContentHash(extractionContentHash))
      throw new Error("Invalid bridge citation hash.");
    const [sourceOk, canonical] = await Promise.all([
      reads.sourceMatches(sourceContentHash), reads.extraction(extractionContentHash)
    ]);
    if (!sourceOk)
      throw new Error("Helix bridge citation bytes do not match canonical hashes.");
    const { artifact, textHasCredential } = canonical;
    if (textHasCredential) {
      if (skipCredential) return undefined;
      throw new Error("Helix bridge content requires credential-risk review.");
    }
    const passage = artifact.passages[citation.passageIndex];
    if (artifact.evidenceId !== citation.evidenceId || artifact.sourceContentHash !== citation.sourceContentHash ||
        artifact.extractionId !== citation.extractionId || !passage || !passage.text.includes(citation.quote) ||
        JSON.stringify(passage.locator) !== JSON.stringify(citation.locator))
      throw new Error("Helix bridge quote and locator do not match the canonical passage.");
    if (containsCredentialShapedEvidenceText(passage.text)) {
      if (skipCredential) return undefined;
      throw new Error("Helix bridge content requires credential-risk review.");
    }
    const mentionId = value.kind !== "date" ? proposal.mentionId ?? null : null;
    const binding = mentionId === null ? undefined : bindings.get(mentionId);
    const sources = producers.map((producer): BridgeSource => ({
      ...producer, assertionId: proposal.assertionId, reviewState, value: value.value, mentionId,
      boundEntityId: binding?.assertionId === proposal.assertionId ? binding.entityId : null,
      evidenceId: citation.evidenceId, contentHash: sourceContentHash, extractionId: citation.extractionId,
      locator: citation.locator, quote: citation.quote,
      sourceEventIds: [...new Set([
        proposal.proposalEventId, ...(acceptanceId === undefined ? [] : [acceptanceId]),
        ...citation.provenanceEventIds, ...producer.sourceEventIds
      ])]
    }));
    return { kind: value.kind, normalizedValue: normalizeBridgeValue(value.kind, value.value), sources, omittedSources };
  };
}

function bridgeValue(proposal: ReviewedKnowledgeProposal, role: string, citation: KnowledgeCitation, index: number, usDateOrder: boolean):
  { kind: BridgeKind; value: string } | undefined {
  if (role === "name" && proposal.kind === "entity" && proposal.value.type === "string") {
    const kind = mentionBridgeKind(proposal.entityType);
    if (kind && quoteNamesBridge(kind, proposal.value.value, citation.quote)) return { kind, value: proposal.value.value };
    return undefined;
  }
  const time = role.startsWith("occurred-") ? proposal.occurredTime : proposal.publicationTime;
  const date = role === "fact" && proposal.kind === "fact" && proposal.value.type === "date" ? proposal.value :
    proposal.kind !== "occurrence" || !time ? undefined :
    role === "occurred-start" || role === "published-start" ? { value: time.start, normalization: time.startNormalization } :
    role === "occurred-end" || role === "published-end" ? { value: time.end, normalization: time.endNormalization } : undefined;
  if (date?.value &&
      (!date.normalization || date.normalization.citationIndex === index) &&
      matchGroundedValue({ type: "date", value: date.value, ...(date.normalization ? { normalization: date.normalization } : {}) },
        citation.quote, usDateOrder) !== undefined) return { kind: "date", value: date.value };
  return undefined;
}

export interface InvestigativeHop {
  readonly edge: string;
  readonly direction: "out" | "in";
  readonly toLabel: string;
}

type NeighborhoodCitation = {
  readonly sourceEventIds: readonly string[];
  readonly evidenceId?: string;
  readonly contentHash?: ContentHash;
  readonly locator?: KnowledgeCitation["locator"];
};

const neighborhoodProperties = new Set([
  "name", "producerAgencyId", "sourceCollectionId", "importBatchId", "entityId", "entityType",
  "canonicalLabel", "date", "isoDate", "numericAmount", "predicate", "reviewState", "role",
  "occurrenceId", "assertionId", "caseId", "evidenceId", "extractionId", "passageIndex", "mediaType"
]);

interface CanonicalCitationReads {
  sourceMatches(contentHash: ContentHash): Promise<boolean>;
  extraction(extractionContentHash: ContentHash): Promise<VerifiedExtractionEntry>;
}

function canonicalCitationReads(
  scope: InvestigativeReadScope,
  extractionHashError = "Neighborhood extraction hash changed."
): CanonicalCitationReads {
  const cache = scope.extractionCache ?? scope.readSnapshot?.extractionCache ?? createVerifiedExtractionCache();
  return {
    sourceMatches(contentHash) {
      return cache.sourceMatches(contentHash, hash => scope.blobStore.get(hash));
    },
    extraction(extractionContentHash) {
      return cache.getExtraction(extractionContentHash, hash => scope.derivativeStore.get(hash), extractionHashError);
    }
  };
}

async function verifyNeighborhoodReference(
  scope: InvestigativeReadScope,
  eventIndex: InvestigativeEventIndex,
  ref: KnowledgeCitation,
  reads: CanonicalCitationReads
): Promise<readonly string[] | undefined> {
  const original = eventIndex.ingestedByEvidenceAndHash.get(`${ref.evidenceId}\0${ref.sourceContentHash}`);
  const parse = eventIndex.parseCompletedByKey.get(`${ref.evidenceId}\0${ref.extractionId}\0${ref.extractionContentHash}`);
  if (!original || !parse || ref.provenanceEventIds.length !== 2 ||
      !ref.provenanceEventIds.includes(original.id) || !ref.provenanceEventIds.includes(parse.id) ||
      !isValidContentHash(ref.extractionContentHash))
    throw new Error("Neighborhood citation lacks canonical extraction provenance.");
  const { artifact, textHasCredential } = await reads.extraction(ref.extractionContentHash);
  const passage = artifact.passages[ref.passageIndex];
  if (!passage || artifact.evidenceId !== ref.evidenceId || artifact.sourceContentHash !== ref.sourceContentHash ||
      artifact.extractionId !== ref.extractionId || !isDeepStrictEqual(passage.locator, ref.locator) ||
      !passage.text.includes(ref.quote))
    throw new Error("Neighborhood citation does not match a safe canonical passage.");
  if (textHasCredential || containsCredentialShapedEvidenceText(passage.text)) {
    if (scope.skipCredentialShapedExtractions === true) return undefined;
    throw new Error("Neighborhood citation does not match a safe canonical passage.");
  }
  return [original.id, parse.id];
}

async function citeNeighborhoodNode(
  scope: InvestigativeReadScope,
  eventIndex: InvestigativeEventIndex,
  row: StoredHelixNode,
  hidden: ReadonlySet<string>,
  reads: CanonicalCitationReads
) {
  const { sourceId, contentHash, authorityId, sourceEventId, locator } = row.properties;
  const authority = typeof authorityId === "string" ? eventIndex.byId.get(authorityId) : undefined;
  if (!authority || typeof sourceId !== "string" || (sourceEventId !== undefined && sourceEventId !== authorityId))
    throw new Error("Neighborhood node has no ledger authority.");
  let citation: NeighborhoodCitation;
  let quote: string | undefined;
  let citedEvents: readonly string[] = [];
  if (typeof contentHash === "string" && isValidContentHash(contentHash)) {
    const original = eventIndex.ingestedByEvidenceAndHash.get(`${sourceId}\0${contentHash}`);
    if (!original || hidden.has(sourceId) || !await reads.sourceMatches(contentHash))
      throw new Error("Neighborhood evidence does not match the ledger.");
    let verifiedLocator: KnowledgeCitation["locator"] | undefined;
    if (row.label === "Passage") {
      const { extractionId, extractionContentHash, passageIndex } = row.properties;
      if (authority.type !== "ingestion.parse.completed" || authority.payload.evidenceId !== sourceId ||
          authority.payload.parseJobId !== extractionId || authority.payload.outputHash !== extractionContentHash ||
          authority.payload.outputMediaType !== extractionMediaType ||
          typeof extractionContentHash !== "string" || !isValidContentHash(extractionContentHash) ||
          typeof passageIndex !== "number" || !Number.isSafeInteger(passageIndex) ||
          row.stableKey !== helixPassageStableKey(sourceId, authority.payload.parseJobId, passageIndex))
        throw new Error("Neighborhood passage authority does not match the ledger.");
      const { artifact, textHasCredential } = await reads.extraction(extractionContentHash);
      const passage = artifact.passages[passageIndex];
      if (!passage || artifact.evidenceId !== sourceId || artifact.sourceContentHash !== contentHash ||
          artifact.extractionId !== extractionId || JSON.stringify(passage.locator) !== locator)
        throw new Error("Neighborhood passage locator does not match the extraction.");
      if (textHasCredential || containsCredentialShapedEvidenceText(passage.text)) {
        if (scope.skipCredentialShapedExtractions === true) return undefined;
        throw new Error("Neighborhood passage locator does not match the extraction.");
      }
      verifiedLocator = structuredClone(passage.locator);
      if (passage.text.length <= 2_000 && !containsCredentialShapedEvidenceText(passage.text))
        quote = passage.text;
    } else if (row.label === "Date") {
      const proposal = typeof authorityId === "string"
        ? eventIndex.getAcceptedDateProposal(scope.workspaceId, authorityId)
        : undefined;
      const date = row.properties.date;
      const role = row.properties.role;
      const supporting = proposal?.evidence.find((item, index) => typeof role === "string" && typeof date === "string" &&
        item.evidenceId === sourceId && item.sourceContentHash === contentHash && JSON.stringify(item.locator) === locator &&
        bridgeValue(proposal, role, item, index, eventIndex.usesUSDateOrder(scope.workspaceId, authority.id))?.value === date);
      if (!proposal || !supporting || row.stableKey !== `date:${proposal.assertionId}:${role}`)
        throw new Error("Neighborhood date does not match an accepted cited date.");
      const verifiedRef = await verifyNeighborhoodReference(scope, eventIndex, supporting, reads);
      if (verifiedRef === undefined) return undefined;
      citedEvents = [proposal.proposalEventId, ...verifiedRef];
      verifiedLocator = supporting.locator;
      if (supporting.quote.length <= 2_000 && !containsCredentialShapedEvidenceText(supporting.quote))
        quote = supporting.quote;
    }
    citation = { evidenceId: sourceId, contentHash, sourceEventIds: [...new Set([original.id, authority.id, ...citedEvents])],
      ...(verifiedLocator === undefined ? {} : { locator: verifiedLocator }) };
  } else {
    if (scope.evidenceIds !== undefined || sourceEventId !== authorityId)
      throw new Error("Neighborhood node is outside the selected evidence.");
    citation = { sourceEventIds: [authority.id] };
  }
  return {
    label: row.label, stableKey: row.stableKey,
    properties: Object.fromEntries(Object.entries(row.properties).filter(([key, value]) =>
      neighborhoodProperties.has(key) && (typeof value !== "string" ||
        (value.length <= 500 && !containsCredentialShapedEvidenceText(value))) &&
      (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))),
    citation, ...(quote === undefined ? {} : { quote })
  };
}

function validateNeighborhoodQuery(
  startLabel: string,
  hops: readonly InvestigativeHop[],
  limit?: number
): number {
  const checkedLimit = limitFor(limit);
  if (hops.length < 1 || hops.length > 3)
    throw new Error("Neighborhood requires a scoped start and one to three hops.");
  let from = startLabel;
  for (const hop of hops) {
    if (!CESTUS_HELIX_ALLOWLIST.rules.some(rule => rule.edgeLabel === hop.edge && (
      hop.direction === "out" ? rule.fromLabel === from && rule.toLabel === hop.toLabel :
        hop.direction === "in" && rule.toLabel === from && rule.fromLabel === hop.toLabel
    ))) throw new Error("Neighborhood hop is not in the accepted graph schema.");
    from = hop.toLabel;
  }
  return checkedLimit;
}

async function readChunkedNeighborhoodForStart(input: {
  readonly scope: InvestigativeReadScope;
  readonly graph: ScopedGraph;
  readonly eventIndex: InvestigativeEventIndex;
  readonly reads: CanonicalCitationReads;
  readonly start: { readonly label: string; readonly stableKey: string };
  readonly hops: readonly InvestigativeHop[];
  readonly limit: number;
  readonly evidenceIds: ReadonlySet<string>;
  readonly evidenceChunks: readonly (readonly string[])[];
}) {
  const seedBatch = readBatch()
    .varAs("seed", input.graph.start(input.start.label).has("stableKey", input.start.stableKey).limit(1).valueMap())
    .returning(["seed"]);
  const seedRows = decode(
    await input.scope.client.executeRead<Record<string, unknown>>(seedBatch),
    "seed",
    input.scope,
    input.start.label,
    1
  );
  const seed = seedRows[0];
  if (seed === undefined || typeof seed.properties.sourceId !== "string" || !input.evidenceIds.has(seed.properties.sourceId)) {
    return { layers: input.hops.map(() => []), truncated: false };
  }
  let prevLabel = input.start.label;
  let prevKeys = [seed.stableKey];
  let truncated = false;
  const layers: NonNullable<Awaited<ReturnType<typeof citeNeighborhoodNode>>>[][] = [];
  for (const hop of input.hops) {
    if (prevKeys.length === 0) {
      layers.push([]);
      prevLabel = hop.toLabel;
      continue;
    }
    const collected: StoredHelixNode[] = [];
    for (const chunk of input.evidenceChunks) {
      const evidencePred = Predicate.isIn("sourceId", [...chunk]);
      const prevNodes = input.graph.start(prevLabel).where(Predicate.isIn("stableKey", prevKeys));
      const hopNodes = ordered(
        input.graph.hop(prevNodes, hop.direction, hop.edge, evidencePred).hasLabel(hop.toLabel).where(evidencePred),
        input.limit + 1
      );
      const batch = readBatch().varAs("hop", hopNodes.valueMap()).returning(["hop"]);
      const rows = decode(
        await input.scope.client.executeRead<Record<string, unknown>>(batch),
        "hop",
        input.scope,
        hop.toLabel,
        input.limit + 1
      );
      if (rows.some(row => typeof row.properties.sourceId !== "string" || !input.evidenceIds.has(row.properties.sourceId)))
        throw new Error("Helix neighborhood result is outside the selected evidence.");
      collected.push(...rows);
    }
    const merged = dedupSortedNodes(collected);
    truncated ||= merged.length > input.limit;
    const bounded = merged.slice(0, input.limit);
    const cited = await Promise.all(bounded.map(row =>
      citeNeighborhoodNode(input.scope, input.eventIndex, row, input.graph.hidden, input.reads)
    ));
    layers.push(cited.filter((item): item is NonNullable<typeof item> => item !== undefined));
    prevLabel = hop.toLabel;
    prevKeys = bounded.map(row => row.stableKey);
  }
  return { layers, truncated };
}

export async function readInvestigativeNeighborhood(scope: InvestigativeReadScope, query: {
  readonly start: { readonly label: string; readonly stableKey: string };
  readonly hops: readonly InvestigativeHop[];
  readonly limit?: number;
}) {
  if (!query.start.stableKey || query.start.stableKey.length > 500)
    throw new Error("Neighborhood requires a scoped start and one to three hops.");
  const limit = validateNeighborhoodQuery(query.start.label, query.hops, query.limit);
  const readsAssertionNodes = query.start.label === "Assertion" || query.hops.some(hop => hop.toLabel === "Assertion");
  return currentRead(scope, async (_events, graph, eventIndex) => {
    const evidenceIds = scope.evidenceIds === undefined ? undefined : new Set(scope.evidenceIds);
    if (evidenceIds?.size === 0) return { layers: query.hops.map(() => []), truncated: false };
    const reads = canonicalCitationReads(scope);
    if (evidenceIds !== undefined && evidenceIds.size > filterChunkSize) {
      return await readChunkedNeighborhoodForStart({
        scope,
        graph,
        eventIndex,
        reads,
        start: query.start,
        hops: query.hops,
        limit,
        evidenceIds,
        evidenceChunks: chunkValues([...evidenceIds], filterChunkSize)
      });
    }
    const evidence = evidenceIds && Predicate.isIn("sourceId", [...evidenceIds]);
    const withinEvidence = (nodes: Nodes) => evidence ? nodes.where(evidence) : nodes;
    let batch = readBatch().varAs("seed", withinEvidence(graph.start(query.start.label))
      .has("stableKey", query.start.stableKey).limit(1));
    let previous = "seed";
    const names: string[] = [];
    for (const [index, hop] of query.hops.entries()) {
      const window = `hop${index}`;
      batch = batch.varAs(window, ordered(withinEvidence(
        graph.hop(g().n(NodeRef.var(previous)).limit(limit), hop.direction, hop.edge, evidence).hasLabel(hop.toLabel)
      ), limit + 1));
      previous = window;
      names.push(`result${index}`);
      batch = batch.varAs(names[index]!, g().n(NodeRef.var(window)).valueMap());
    }
    const result = await scope.client.executeRead(batch.returning(names));
    let truncated = false;
    const layers = await Promise.all(names.map(async (name, index) => {
      const rows = decode(result, name, scope, query.hops[index]!.toLabel, limit + 1);
      if (evidenceIds && rows.some(row => typeof row.properties.sourceId !== "string" || !evidenceIds.has(row.properties.sourceId)))
        throw new Error("Helix neighborhood result is outside the selected evidence.");
      truncated ||= rows.length > limit;
      const cited = await Promise.all(rows.slice(0, limit).map(row => citeNeighborhoodNode(scope, eventIndex, row, graph.hidden, reads)));
      return cited.filter((item): item is NonNullable<typeof item> => item !== undefined);
    }));
    return { layers, truncated };
  }, { readsAssertionNodes });
}

export async function readInvestigativeNeighborhoodBatch(scope: InvestigativeReadScope, query: {
  readonly starts: readonly { readonly label: string; readonly stableKey: string }[];
  readonly hops: readonly InvestigativeHop[];
  readonly limit?: number;
}) {
  if (query.starts.length === 0) return [];
  const startLabel = query.starts[0]!.label;
  if (query.starts.some(start => start.label !== startLabel || !start.stableKey || start.stableKey.length > 500))
    throw new Error("Neighborhood batch requires scoped starts sharing one label.");
  const limit = validateNeighborhoodQuery(startLabel, query.hops, query.limit);
  const readsAssertionNodes = startLabel === "Assertion" || query.hops.some(hop => hop.toLabel === "Assertion");
  return currentRead(scope, async (_events, graph, eventIndex) => {
    const evidenceIds = scope.evidenceIds === undefined ? undefined : new Set(scope.evidenceIds);
    if (evidenceIds?.size === 0) {
      return query.starts.map(start => ({ start, layers: query.hops.map(() => []), truncated: false }));
    }
    const reads = canonicalCitationReads(scope);
    const results: Array<{
      readonly start: { readonly label: string; readonly stableKey: string };
      readonly layers: NonNullable<Awaited<ReturnType<typeof citeNeighborhoodNode>>>[][];
      readonly truncated: boolean;
    }> = [];
    if (evidenceIds !== undefined && evidenceIds.size > filterChunkSize) {
      const evidenceChunks = chunkValues([...evidenceIds], filterChunkSize);
      for (const wave of chunkValues(query.starts, neighborhoodBatchSize)) {
        const waveResults = await Promise.all(wave.map(async (start) => {
          const single = await readChunkedNeighborhoodForStart({
            scope,
            graph,
            eventIndex,
            reads,
            start,
            hops: query.hops,
            limit,
            evidenceIds,
            evidenceChunks
          });
          return { start, ...single };
        }));
        results.push(...waveResults);
      }
      return results;
    }
    const evidence = evidenceIds && Predicate.isIn("sourceId", [...evidenceIds]);
    const withinEvidence = (nodes: Nodes) => evidence ? nodes.where(evidence) : nodes;
    for (const wave of chunkValues(query.starts, neighborhoodBatchSize)) {
      let batch = readBatch();
      const returningNames: string[] = [];
      const perStartNames: string[][] = [];
      for (let startIndex = 0; startIndex < wave.length; startIndex += 1) {
        const start = wave[startIndex]!;
        const seedVar = `seed_${startIndex}`;
        batch = batch.varAs(seedVar, withinEvidence(graph.start(start.label))
          .has("stableKey", start.stableKey).limit(1));
        let previous = seedVar;
        const names: string[] = [];
        for (const [hopIndex, hop] of query.hops.entries()) {
          const windowVar = `hop_${startIndex}_${hopIndex}`;
          const resultVar = `result_${startIndex}_${hopIndex}`;
          batch = batch.varAs(windowVar, ordered(withinEvidence(
            graph.hop(g().n(NodeRef.var(previous)).limit(limit), hop.direction, hop.edge, evidence).hasLabel(hop.toLabel)
          ), limit + 1));
          previous = windowVar;
          names.push(resultVar);
          returningNames.push(resultVar);
          batch = batch.varAs(resultVar, g().n(NodeRef.var(windowVar)).valueMap());
        }
        perStartNames.push(names);
      }
      const raw = await scope.client.executeRead<Record<string, unknown>>(batch.returning(returningNames));
      for (let startIndex = 0; startIndex < wave.length; startIndex += 1) {
        const start = wave[startIndex]!;
        const names = perStartNames[startIndex]!;
        let truncated = false;
        const layers = await Promise.all(names.map(async (name, hopIndex) => {
          const rows = decode(raw, name, scope, query.hops[hopIndex]!.toLabel, limit + 1);
          if (evidenceIds && rows.some(row => typeof row.properties.sourceId !== "string" || !evidenceIds.has(row.properties.sourceId)))
            throw new Error("Helix neighborhood result is outside the selected evidence.");
          truncated ||= rows.length > limit;
          const cited = await Promise.all(rows.slice(0, limit).map(row =>
            citeNeighborhoodNode(scope, eventIndex, row, graph.hidden, reads)
          ));
          return cited.filter((item): item is NonNullable<typeof item> => item !== undefined);
        }));
        results.push({ start, layers, truncated });
      }
    }
    return results;
  }, { readsAssertionNodes });
}

export type InvestigativeGap = "missing-employment" | "missing-grounded-date" | "missing-place" |
  "roster-agency-without-production" | "agreement-without-invoice" | "county-na-blindspots";

export async function compareInvestigativeTabularSnapshots(scope: InvestigativeReadScope, query: {
  readonly beforeEvidenceId: string;
  readonly afterEvidenceId: string;
  readonly beforeExtractionId?: string;
  readonly afterExtractionId?: string;
  readonly sheet: string;
  readonly headerRow: number;
  readonly priorSheet?: string;
  readonly priorHeaderRow?: number;
  readonly keyColumns: readonly number[];
  readonly limit?: number;
  readonly maxStreamingRows?: number;
}) {
  const limit = limitFor(query.limit);
  const ids = [query.beforeEvidenceId, query.afterEvidenceId];
  const priorSheet = query.priorSheet ?? query.sheet;
  const priorHeaderRow = query.priorHeaderRow ?? query.headerRow;
  if (ids[0] === ids[1] || ids.some(id => !scope.evidenceIds?.includes(id)) ||
      !query.sheet.trim() || query.sheet.length > 500 || !Number.isSafeInteger(query.headerRow) || query.headerRow < 1 ||
      !priorSheet.trim() || priorSheet.length > 500 || !Number.isSafeInteger(priorHeaderRow) || priorHeaderRow < 1 ||
      query.keyColumns.length < 1 || query.keyColumns.length > 16 ||
      new Set(query.keyColumns).size !== query.keyColumns.length ||
      query.keyColumns.some(column => !Number.isSafeInteger(column) || column < 1) ||
      (query.maxStreamingRows !== undefined && (!Number.isSafeInteger(query.maxStreamingRows) || query.maxStreamingRows < 1)))
    throw new Error("Comparison requires two selected workbooks and a bounded row key.");
  return currentRead(scope, async (events, graph) => {
    if (ids.some(id => graph.hidden.has(id))) throw new Error("Workbook evidence is unavailable.");
    const pagedSnapshots = await paginateOrderedNodes({
      scope,
      label: "ExtractionRecord",
      binding: "snapshots",
      maxRows: gapMaxScanRows,
      buildBatch: (afterStableKey, fetchLimit) => {
        let base = graph.start("ExtractionRecord").where(Predicate.isIn("evidenceId", ids));
        if (afterStableKey !== undefined) {
          base = base.where(Predicate.gt("stableKey", afterStableKey));
        }
        return readBatch().varAs("snapshots", ordered(base, fetchLimit).valueMap()).returning(["snapshots"]);
      }
    });
    const rows = pagedSnapshots.rows;
    if (rows.some(row => !ids.some(id => row.properties.evidenceId === id)))
      throw new Error("Invalid bounded workbook snapshot result.");
    const reads = canonicalCitationReads(scope, "Workbook bytes do not match canonical hashes.");
    const load = async (evidenceId: string, sheet: string, headerRow: number, expectedExtractionId?: string) => {
      const original = events.findLast(event => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId);
      const terminal = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
      for (const event of events) {
        if ((event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") &&
            event.payload.evidenceId === evidenceId) {
          terminal.delete(event.payload.parseJobId);
          if (event.type === "ingestion.parse.completed") terminal.set(event.payload.parseJobId, event);
        }
      }
      const extraction = expectedExtractionId === undefined ? [...terminal.values()].at(-1) : terminal.get(expectedExtractionId);
      if (original?.type !== "evidence.ingested" || extraction?.type !== "ingestion.parse.completed" ||
          extraction.payload.outputMediaType !== extractionMediaType)
        throw new Error("Workbook has no canonical extraction.");
      const contentHash = original.payload.contentHash;
      const extractionHash = extraction.payload.outputHash;
      const extractionId = extraction.payload.parseJobId;
      const matching = rows.filter(row => row.stableKey === `extraction:${evidenceId}:${extractionId}`);
      const node = matching[0]?.properties;
      if (matching.length !== 1 || !node || node.sourceId !== evidenceId || node.evidenceId !== evidenceId ||
          node.authorityId !== extraction.id || node.extractionId !== extractionId || node.contentHash !== contentHash ||
          node.extractionHash !== extractionHash || !isValidContentHash(contentHash) || !isValidContentHash(extractionHash))
        throw new Error("Helix workbook snapshot does not match canonical provenance.");
      const [sourceOk, canonical] = await Promise.all([
        reads.sourceMatches(contentHash), reads.extraction(extractionHash)
      ]);
      if (!sourceOk) throw new Error("Workbook bytes do not match canonical hashes.");
      const { artifact, textHasCredential } = canonical;
      if (artifact.evidenceId !== evidenceId || artifact.extractionId !== extractionId ||
          artifact.sourceContentHash !== contentHash || textHasCredential)
        throw new Error("Workbook does not match a safe canonical extraction.");
      const table = tabularSheetFromArtifact(artifact, sheet, headerRow);
      if (query.keyColumns.some(column => column < table.columnStart || column > table.columnEnd))
        throw new Error("Workbook comparison has a key outside the mapped columns.");
      if (table.rows.some(row => containsCredentialShapedEvidenceText(row.text) ||
          row.cells.some(cell => containsCredentialShapedEvidenceText(cell.value))))
        throw new Error("Workbook does not match a safe canonical extraction.");
      return { table, citation: { evidenceId, contentHash, extractionId, sourceEventIds: [original.id, extraction.id] } };
    };
    const [before, after] = await Promise.all([
      load(query.beforeEvidenceId, priorSheet, priorHeaderRow, query.beforeExtractionId),
      load(query.afterEvidenceId, query.sheet, query.headerRow, query.afterExtractionId)
    ]);
    const snapshots = { before: before.citation, after: after.citation, sheet: query.sheet, headerRow: query.headerRow, priorSheet, priorHeaderRow };
    const diff = diffTabularSnapshotsBounded(before.table, after.table, query.keyColumns, {
      limit,
      ...(query.maxStreamingRows === undefined ? {} : { maxIndexedRows: query.maxStreamingRows })
    });
    return {
      ...snapshots,
      added: diff.added,
      removed: diff.removed,
      changed: diff.changed,
      totalAdded: diff.totalAdded,
      totalRemoved: diff.totalRemoved,
      totalChanged: diff.totalChanged,
      beforeRowCount: diff.beforeRowCount,
      afterRowCount: diff.afterRowCount,
      comparedBeforeRowCount: diff.comparedBeforeRowCount,
      comparedAfterRowCount: diff.comparedAfterRowCount,
      sampled: diff.sampled,
      truncated: diff.truncated,
      skippedReason: undefined
    };
  });
}

export async function findInvestigativeGaps(scope: InvestigativeReadScope, query: {
  readonly kind: InvestigativeGap;
  readonly limit?: number;
  readonly cursor?: string;
}) {
  const limit = limitFor(query.limit);
  if (query.kind === "roster-agency-without-production" || query.kind === "agreement-without-invoice" ||
      query.kind === "county-na-blindspots") return findDocumentaryGaps(scope, query.kind, limit, query.cursor);
  return currentRead(scope, async (events, graph) => {
    const cursorScope = sha256ContentHash(JSON.stringify([
      scope.workspaceId, scope.databaseName, ledgerWatermarkFromEvents(events),
      scope.evidenceIds, query.kind
    ]));
    const offset = query.cursor === undefined ? 0 : Number(query.cursor.split("/")[1]);
    if (query.cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 ||
        query.cursor !== `${cursorScope}/${offset}`))
      throw new Error("Invalid or stale gap cursor.");
    if (scope.evidenceIds?.length === 0) return { gaps: [], truncated: false, totalCount: 0, omittedCount: 0 };
    const { start, hop, edges, nodes } = graph;
    let label: string;
    let grounded: Nodes;
    switch (query.kind) {
      case "missing-employment":
        label = "Person";
        grounded = hop(hop(start(label), "out", "employed_by"), "in", "employed_by").hasLabel(label);
        break;
      case "missing-grounded-date":
        label = "Document";
        grounded = hop(hop(start("Date"), "out", "CITES").hasLabel("Passage"), "in", "HAS_PASSAGE").hasLabel(label);
        break;
      case "missing-place": {
        label = "Occurrence";
        const places = hop(start(label), "in", "PARTICIPATED_IN")
          .union([sub().hasLabel("Address"), sub().hasLabel("Facility")]);
        grounded = nodes(edges(places.outE("PARTICIPATED_IN")).edgeHas("role", "place").outN()).hasLabel(label);
        break;
      }
      default: throw new Error("Unknown investigative gap.");
    }
    const evidenceSet = scope.evidenceIds ? new Set(scope.evidenceIds) : undefined;
    const evidenceChunks: readonly (readonly string[] | undefined)[] = evidenceSet
      ? chunkValues([...evidenceSet], filterChunkSize)
      : [undefined];
    const collectedRows: StoredHelixNode[] = [];
    let scanTruncated = false;
    for (const chunk of evidenceChunks) {
      const remainingBudget = gapMaxScanRows - collectedRows.length;
      if (remainingBudget <= 0) {
        scanTruncated = true;
        break;
      }
      const paged = await paginateOrderedNodes({
        scope,
        label,
        binding: "gaps",
        maxRows: remainingBudget,
        buildBatch: (afterStableKey, fetchLimit) => {
          let candidates = chunk ? start(label).where(Predicate.isIn("sourceId", [...chunk])) : start(label);
          if (afterStableKey !== undefined) {
            candidates = candidates.where(Predicate.gt("stableKey", afterStableKey));
          }
          return readBatch()
            .varAs("grounded", grounded)
            .varAs("gaps", ordered(candidates.without("grounded"), fetchLimit).valueMap())
            .returning(["gaps"]);
        }
      });
      collectedRows.push(...paged.rows);
      scanTruncated ||= paged.scanTruncated;
    }
    const rows = dedupSortedNodes(collectedRows);
    const originals = new Map(events.flatMap(event =>
      event.type === "evidence.ingested" ? [[event.payload.evidenceId, event] as const] : []));
    const allGaps = rows.map(row => {
      const { evidenceId, sourceId, contentHash } = row.properties;
      const original = typeof evidenceId === "string" ? originals.get(evidenceId) : undefined;
      if (typeof evidenceId !== "string" || evidenceId !== sourceId || graph.hidden.has(evidenceId) ||
          (evidenceSet && !evidenceSet.has(evidenceId)) ||
          typeof contentHash !== "string" || !isValidContentHash(contentHash) ||
          original?.payload.contentHash !== contentHash || (label === "Document" && row.properties.authorityId !== original.id))
        throw new Error("Helix gap has no current evidence provenance.");
      return { label: row.label, stableKey: row.stableKey, evidenceId, contentHash, sourceEventId: original.id };
    });
    const end = offset + limit;
    const pageGaps = allGaps.slice(offset, end);
    const hasMore = allGaps.length > end;
    const truncated = hasMore || scanTruncated;
    return {
      gaps: pageGaps,
      truncated,
      totalCount: allGaps.length,
      omittedCount: Math.max(0, allGaps.length - pageGaps.length),
      ...(hasMore ? { nextCursor: `${cursorScope}/${end}` } : {})
    };
  });
}

async function findDocumentaryGaps(
  scope: InvestigativeReadScope,
  kind: "roster-agency-without-production" | "agreement-without-invoice" | "county-na-blindspots",
  limit: number,
  cursor?: string
) {
  return currentRead(scope, async (events, graph, eventIndex) => {
    const cursorScope = sha256ContentHash(JSON.stringify([
      scope.workspaceId, scope.databaseName, ledgerWatermarkFromEvents(events),
      scope.evidenceIds, kind
    ]));
    const offset = cursor === undefined ? 0 : Number(cursor.split("/")[1]);
    if (cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 ||
        cursor !== `${cursorScope}/${offset}`))
      throw new Error("Invalid or stale gap cursor.");
    if (scope.evidenceIds?.length === 0) return { gaps: [], truncated: false, totalCount: 0, omittedCount: 0 };
    const label = kind === "county-na-blindspots" ? "Passage" : kind === "agreement-without-invoice" ? "Agreement" : "Agency";
    const evidenceSet = scope.evidenceIds ? new Set(scope.evidenceIds) : undefined;
    const evidenceChunks: readonly (readonly string[] | undefined)[] = evidenceSet
      ? chunkValues([...evidenceSet], filterChunkSize)
      : [undefined];

    const buildCandidateBatch = (
      chunk: readonly string[] | undefined,
      afterStableKey: string | undefined,
      fetchLimit: number,
      includeProducers: boolean,
      useIndexedBlindspot: boolean
    ) => {
      let candidates: Nodes;
      let batch = readBatch();
      if (kind === "county-na-blindspots") {
        if (useIndexedBlindspot) {
          candidates = graph.nodes(g().nWithLabel("Passage").has("blindspotKind", COUNTY_NA_BLINDSPOT_KIND));
          if (chunk) candidates = candidates.where(Predicate.isIn("sourceId", [...chunk]));
        } else {
          candidates = chunk ? graph.start(label).where(Predicate.isIn("sourceId", [...chunk])) : graph.start(label);
          candidates = candidates.where(Predicate.isIn("locatorKind", ["csv", "xlsx"]));
        }
      } else if (kind === "agreement-without-invoice") {
        candidates = chunk ? graph.start(label).where(Predicate.isIn("sourceId", [...chunk])) : graph.start(label);
        const invoices = graph.start("Entity").has("entityType", "invoice").has("reviewState", "accepted");
        const linked = invoices.union([
          sub().inE("RELATES_TO").edgeHas("_db", scope.databaseName).edgeHas("reviewState", "accepted").inN(),
          sub().outE("RELATES_TO").edgeHas("_db", scope.databaseName).edgeHas("reviewState", "accepted").outN()
        ]).has("_db", scope.databaseName).hasLabel("Agreement");
        batch = batch.varAs("linked", linked);
        candidates = candidates.has("reviewState", "accepted").without("linked");
      } else {
        candidates = chunk ? graph.start(label).where(Predicate.isIn("sourceId", [...chunk])) : graph.start(label);
        candidates = candidates.has("entityType", "agency").has("reviewState", "accepted");
        if (includeProducers) {
          const producers = graph.hop(graph.start("Production"), "in", "PRODUCED").hasLabel("Agency");
          batch = batch.varAs("producers", ordered(producers, defaultPageSize).valueMap());
        }
      }
      if (afterStableKey !== undefined) {
        candidates = candidates.where(Predicate.gt("stableKey", afterStableKey));
      }
      return batch
        .varAs("documentaryGaps", ordered(candidates, fetchLimit).valueMap())
        .returning(includeProducers ? ["documentaryGaps", "producers"] : ["documentaryGaps"]);
    };

    const collectedRows: StoredHelixNode[] = [];
    const collectedProducers: StoredHelixNode[] = [];
    let scanTruncated = false;
    let producersInitialized = kind !== "roster-agency-without-production";
    let useIndexedBlindspot = kind === "county-na-blindspots" && graph.hasStructuredProperties;

    const runCandidateScan = async (indexedBlindspot: boolean): Promise<void> => {
      collectedRows.length = 0;
      scanTruncated = false;
      for (const chunk of evidenceChunks) {
        let afterStableKey: string | undefined;
        while (true) {
          const remainingBudget = gapMaxScanRows - collectedRows.length;
          if (remainingBudget <= 0) {
            scanTruncated = true;
            break;
          }
          const fetchLimit = Math.min(defaultPageSize, remainingBudget + 1);
          const includeProducers = !producersInitialized;
          const result = await scope.client.executeRead<Record<string, unknown>>(
            buildCandidateBatch(chunk, afterStableKey, fetchLimit, includeProducers, indexedBlindspot)
          );
          if (includeProducers) {
            producersInitialized = true;
            const firstProducerPage = decode(result, "producers", scope, "Agency", defaultPageSize);
            collectedProducers.push(...firstProducerPage);
            if (firstProducerPage.length === defaultPageSize) {
              let afterProducerKey = firstProducerPage.at(-1)!.stableKey;
              while (collectedProducers.length < gapMaxScanRows) {
                const remainingProducers = gapMaxScanRows - collectedProducers.length;
                const producerFetchLimit = Math.min(defaultPageSize, remainingProducers + 1);
                const producersBase = graph.hop(graph.start("Production"), "in", "PRODUCED")
                  .hasLabel("Agency")
                  .where(Predicate.gt("stableKey", afterProducerKey));
                const producerBatch = readBatch()
                  .varAs("producers", ordered(producersBase, producerFetchLimit).valueMap())
                  .returning(["producers"]);
                const nextProducerPage = decode(
                  await scope.client.executeRead<Record<string, unknown>>(producerBatch),
                  "producers",
                  scope,
                  "Agency",
                  producerFetchLimit
                );
                if (nextProducerPage.length === 0) break;
                if (collectedProducers.length + nextProducerPage.length > gapMaxScanRows) {
                  collectedProducers.push(...nextProducerPage.slice(0, gapMaxScanRows - collectedProducers.length));
                  scanTruncated = true;
                  break;
                }
                collectedProducers.push(...nextProducerPage);
                if (nextProducerPage.length < producerFetchLimit) break;
                const nextLastKey = nextProducerPage.at(-1)!.stableKey;
                if (nextLastKey <= afterProducerKey) {
                  scanTruncated = true;
                  break;
                }
                afterProducerKey = nextLastKey;
              }
            }
          }
          const page = decode(result, "documentaryGaps", scope, label, fetchLimit);
          if (page.length === 0) break;
          if (collectedRows.length + page.length > gapMaxScanRows) {
            collectedRows.push(...page.slice(0, gapMaxScanRows - collectedRows.length));
            scanTruncated = true;
            break;
          }
          collectedRows.push(...page);
          if (page.length < fetchLimit) break;
          const lastKey = page.at(-1)!.stableKey;
          if (afterStableKey !== undefined && lastKey <= afterStableKey) {
            scanTruncated = true;
            break;
          }
          afterStableKey = lastKey;
        }
      }
    };

    try {
      await runCandidateScan(useIndexedBlindspot);
    } catch (error) {
      if (useIndexedBlindspot && isUnsupportedRangeQueryError(error)) {
        useIndexedBlindspot = false;
        await runCandidateScan(false);
      } else {
        throw error;
      }
    }

    const rows = dedupSortedNodes(collectedRows);
    const agencies = kind === "roster-agency-without-production" ? projectIngestionProducers(events).agencies : undefined;
    const producerNames = new Set(!agencies ? [] :
      dedupSortedNodes(collectedProducers).map(row => {
        const { sourceId, authorityId, sourceEventId, producerAgencyId, name, role } = row.properties;
        const agency = agencies.get(String(producerAgencyId));
        if (!agency || agency.registration.id !== authorityId || sourceEventId !== authorityId || role !== "producer" ||
            sourceId !== producerAgencyId || row.stableKey !== `agency:${producerAgencyId}` ||
            typeof name !== "string" || agency.producer.name !== name)
          throw new Error("Helix producer does not match the ledger.");
        return normalizeBridgeValue("organization", name);
      }));
    const knowledge = kind === "county-na-blindspots" ? undefined : eventIndex.getKnowledge();
    const allGaps = [];
    const reads = canonicalCitationReads(scope);
    for (const row of rows) {
      if (evidenceSet && (typeof row.properties.sourceId !== "string" || !evidenceSet.has(row.properties.sourceId)))
        throw new Error("Helix gap is outside the selected evidence.");
      const cited = await citeNeighborhoodNode(scope, eventIndex, row, graph.hidden, reads);
      if (cited === undefined) continue;
      const { citation } = cited;
      const { evidenceId, contentHash, sourceEventIds } = citation;
      if (!evidenceId || !contentHash) throw new Error("Helix gap has no evidence citation.");
      let locator = citation.locator;
      let quote: string | undefined;
      if (kind === "county-na-blindspots") {
        if (locator?.kind !== "csv" && locator?.kind !== "xlsx") continue;
        if (!("cells" in locator) || !locator.cells.some(cell =>
          cell.header.trim().toLowerCase() === "county" && /^n\s*\/\s*a$/i.test(cell.value.trim()))) continue;
        quote = cited.quote;
        if (quote === undefined) continue;
      } else {
        const entityId = row.properties.entityId;
        const proposal = knowledge?.proposals.find(item => item.workspaceId === scope.workspaceId &&
          item.reviewState === "accepted" && item.kind === "entity" &&
          item.entityType === (kind === "agreement-without-invoice" ? "agreement" : "agency") &&
          item.mentionId !== undefined && knowledge.bindings.some(binding =>
            binding.mentionId === item.mentionId && binding.entityId === entityId) &&
          item.evidence.some(ref => ref.evidenceId === evidenceId && ref.sourceContentHash === contentHash &&
            (kind !== "roster-agency-without-production" || ref.locator.kind === "csv" || ref.locator.kind === "xlsx")));
        const ref = proposal?.evidence.find(ref => ref.evidenceId === evidenceId && ref.sourceContentHash === contentHash &&
          (kind !== "roster-agency-without-production" || ref.locator.kind === "csv" || ref.locator.kind === "xlsx"));
        if (!proposal || !ref || proposal.value.type !== "string") continue;
        if (kind === "roster-agency-without-production" &&
            producerNames.has(normalizeBridgeValue("organization", proposal.value.value))) continue;
        const supporting = await verifyNeighborhoodReference(scope, eventIndex, ref, reads);
        if (supporting === undefined) continue;
        locator = ref.locator;
        quote = ref.quote;
        if (quote.length > 2_000 || containsCredentialShapedEvidenceText(quote)) continue;
        allGaps.push({ label, stableKey: row.stableKey, evidenceId, contentHash, sourceEventId: sourceEventIds[0]!,
          sourceEventIds: [...new Set([...sourceEventIds, ...supporting, proposal.proposalEventId,
            ...proposal.history.filter(entry => entry.action === "accept").slice(-1).map(entry => entry.eventId)])], locator, quote });
        continue;
      }
      allGaps.push({ label, stableKey: row.stableKey, evidenceId, contentHash, sourceEventId: sourceEventIds[0]!,
        sourceEventIds, locator, quote });
    }
    const end = offset + limit;
    const pageGaps = allGaps.slice(offset, end);
    const hasMore = allGaps.length > end;
    const truncated = hasMore || scanTruncated;
    return {
      gaps: pageGaps,
      truncated,
      totalCount: allGaps.length,
      omittedCount: Math.max(0, allGaps.length - pageGaps.length),
      ...(hasMore ? { nextCursor: `${cursorScope}/${end}` } : {})
    };
  });
}

export type DateRangeTargetLabel = "Date" | "Assertion" | "Occurrence";

export interface InvestigativeDateWindowQuery {
  readonly label?: DateRangeTargetLabel | undefined;
  readonly fromIsoDate?: string | undefined;
  readonly toIsoDate?: string | undefined;
  readonly order?: "asc" | "desc" | undefined;
  readonly limit?: number | undefined;
  readonly after?: RangePaginationCursor | undefined;
}

export interface InvestigativeDateWindowItem {
  readonly label: DateRangeTargetLabel;
  readonly stableKey: string;
  readonly isoDate: string;
  readonly properties: Readonly<Record<string, string | number | boolean>>;
  readonly citation: NeighborhoodCitation;
  readonly quote?: string | undefined;
}

export interface InvestigativeDateWindowResult {
  readonly items: readonly InvestigativeDateWindowItem[];
  readonly truncated: boolean;
  readonly nextCursor?: RangePaginationCursor | undefined;
}

export interface InvestigativeTopAmountsQuery {
  readonly minAmount?: number | undefined;
  readonly maxAmount?: number | undefined;
  readonly order?: "desc" | "asc" | undefined;
  readonly limit?: number | undefined;
  readonly after?: RangePaginationCursor | undefined;
}

export interface InvestigativeTopAmountItem {
  readonly label: "Assertion";
  readonly stableKey: string;
  readonly assertionId: string;
  readonly predicate: string;
  readonly numericAmount: number;
  readonly properties: Readonly<Record<string, string | number | boolean>>;
  readonly citation: NeighborhoodCitation;
  readonly quote?: string | undefined;
}

export interface InvestigativeTopAmountsResult {
  readonly items: readonly InvestigativeTopAmountItem[];
  readonly truncated: boolean;
  readonly nextCursor?: RangePaginationCursor | undefined;
}

const rangeMaxScanRows = 4_096;
const dateRangeLabels = new Set<DateRangeTargetLabel>(["Date", "Assertion", "Occurrence"]);

async function citeRangeNode(
  scope: InvestigativeReadScope,
  eventIndex: InvestigativeEventIndex,
  row: StoredHelixNode,
  hidden: ReadonlySet<string>,
  reads: CanonicalCitationReads
): Promise<NonNullable<Awaited<ReturnType<typeof citeNeighborhoodNode>>> | undefined> {
  const base = await citeNeighborhoodNode(scope, eventIndex, row, hidden, reads);
  if (base === undefined) return undefined;
  if (row.label !== "Assertion" && row.label !== "Occurrence") {
    return base;
  }
  const knowledge = eventIndex.getKnowledge();
  let proposal: ReviewedKnowledgeProposal | undefined;
  if (row.label === "Assertion" && typeof row.properties.assertionId === "string") {
    proposal = knowledge.proposals.find(
      (item) => item.assertionId === row.properties.assertionId && item.workspaceId === scope.workspaceId
    );
  } else if (row.label === "Occurrence" && typeof row.properties.occurrenceId === "string") {
    proposal = knowledge.proposals.find(
      (item) =>
        item.kind === "occurrence" &&
        item.occurrenceId === row.properties.occurrenceId &&
        item.reviewState === "accepted" &&
        item.workspaceId === scope.workspaceId
    );
  }
  if (proposal === undefined) {
    return base;
  }
  if (proposal.reviewState !== "accepted") {
    return undefined;
  }
  const supporting = proposal.evidence.find(
    (item) =>
      item.evidenceId === base.citation.evidenceId &&
      item.sourceContentHash === base.citation.contentHash &&
      (row.properties.locator === undefined || JSON.stringify(item.locator) === row.properties.locator)
  ) ?? proposal.evidence.find(
    (item) => item.evidenceId === base.citation.evidenceId && item.sourceContentHash === base.citation.contentHash
  );
  if (supporting === undefined) {
    return undefined;
  }
  const verifiedRef = await verifyNeighborhoodReference(scope, eventIndex, supporting, reads);
  if (verifiedRef === undefined) return undefined;
  const quote =
    supporting.quote.length <= 2_000 && !containsCredentialShapedEvidenceText(supporting.quote)
      ? supporting.quote
      : undefined;
  return {
    ...base,
    citation: {
      ...base.citation,
      locator: supporting.locator,
      sourceEventIds: [...new Set([...base.citation.sourceEventIds, proposal.proposalEventId, ...verifiedRef])]
    },
    ...(quote === undefined ? {} : { quote })
  };
}

function compareEngineIds(left: string | bigint | number, right: string | bigint | number): number {
  const leftStr = String(left);
  const rightStr = String(right);
  if (/^\d+$/.test(leftStr) && /^\d+$/.test(rightStr)) {
    const lb = BigInt(leftStr);
    const rb = BigInt(rightStr);
    return lb < rb ? -1 : lb > rb ? 1 : 0;
  }
  return leftStr < rightStr ? -1 : leftStr > rightStr ? 1 : 0;
}

function passesRangeCursor(
  value: string | number,
  engineId: string | undefined,
  stableKey: string,
  order: "asc" | "desc",
  after: RangePaginationCursor | undefined
): boolean {
  if (after === undefined) return true;
  if (typeof value !== typeof after.value) return true;
  if (value !== after.value) {
    return order === "desc" ? value < after.value : value > after.value;
  }
  return compareEngineIds(engineId ?? stableKey, after.engineId) > 0;
}

function fallbackIsoDateForRow(
  row: StoredHelixNode,
  label: DateRangeTargetLabel,
  proposalsByAssertionId: ReadonlyMap<string, ReviewedKnowledgeProposal>,
  proposalsByOccurrenceId: ReadonlyMap<string, ReviewedKnowledgeProposal>
): string | undefined {
  const direct = canonicalIsoDate(row.properties.isoDate);
  if (direct !== undefined) return direct;
  if (label === "Date") {
    return canonicalIsoDate(row.properties.date);
  }
  if (label === "Occurrence") {
    if (typeof row.properties.occurrenceId === "string") {
      const proposal = proposalsByOccurrenceId.get(row.properties.occurrenceId);
      if (proposal !== undefined) {
        const fromProposal = extractProposalIsoDate(proposal);
        if (fromProposal !== undefined) return fromProposal;
      }
    }
    for (const key of ["occurredTimeJson", "publicationTimeJson"] as const) {
      const raw = row.properties[key];
      if (typeof raw !== "string") continue;
      try {
        const parsed = JSON.parse(raw) as { start?: unknown };
        const iso = canonicalIsoDate(parsed?.start);
        if (iso !== undefined) return iso;
        if (key === "occurredTimeJson") return undefined;
      } catch {
        continue;
      }
    }
    return undefined;
  }
  if (typeof row.properties.assertionId === "string") {
    const proposal = proposalsByAssertionId.get(row.properties.assertionId);
    if (proposal !== undefined) {
      return extractProposalIsoDate(proposal);
    }
  }
  if (typeof row.properties.objectJson === "string") {
    try {
      return canonicalIsoDate(JSON.parse(row.properties.objectJson));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function fallbackNumericAmountForRow(
  row: StoredHelixNode,
  proposalsByAssertionId: ReadonlyMap<string, ReviewedKnowledgeProposal>
): number | undefined {
  const direct = canonicalNumericAmount(row.properties.numericAmount);
  if (direct !== undefined) return direct;
  if (typeof row.properties.assertionId === "string") {
    const proposal = proposalsByAssertionId.get(row.properties.assertionId);
    if (proposal !== undefined) {
      return extractProposalNumericAmount(proposal);
    }
  }
  if (typeof row.properties.objectJson === "string") {
    try {
      const predicate = typeof row.properties.predicate === "string" ? row.properties.predicate : undefined;
      return canonicalNumericAmount(JSON.parse(row.properties.objectJson), predicate);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export async function queryInvestigativeDateWindow(
  scope: InvestigativeReadScope,
  query: InvestigativeDateWindowQuery = {}
): Promise<InvestigativeDateWindowResult> {
  const label: DateRangeTargetLabel = query.label ?? "Date";
  if (!dateRangeLabels.has(label)) {
    throw new Error("Invalid date range target label.");
  }
  const order: "asc" | "desc" = query.order ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new Error("Invalid date range order.");
  }
  const limit = limitFor(query.limit);
  if (query.fromIsoDate !== undefined && canonicalIsoDate(query.fromIsoDate) !== query.fromIsoDate) {
    throw new Error("Invalid date window start bound.");
  }
  if (query.toIsoDate !== undefined && canonicalIsoDate(query.toIsoDate) !== query.toIsoDate) {
    throw new Error("Invalid date window end bound.");
  }
  if (query.fromIsoDate !== undefined && query.toIsoDate !== undefined && query.fromIsoDate > query.toIsoDate) {
    throw new Error("Date window start must not exceed end.");
  }
  if (query.after !== undefined && (typeof query.after.value !== "string" || canonicalIsoDate(query.after.value) !== query.after.value)) {
    throw new Error("Invalid date window cursor value.");
  }

  return currentRead(scope, async (_events, graph, eventIndex) => {
    const evidenceIds = scope.evidenceIds === undefined ? undefined : new Set(scope.evidenceIds);
    if (evidenceIds?.size === 0) return { items: [], truncated: false };
    const reads = canonicalCitationReads(scope);

    const runFallback = async (): Promise<InvestigativeDateWindowResult> => {
      const knowledge = eventIndex.getKnowledge();
      const proposalsByAssertionId = new Map<string, ReviewedKnowledgeProposal>();
      const proposalsByOccurrenceId = new Map<string, ReviewedKnowledgeProposal>();
      for (const proposal of knowledge.proposals) {
        if (proposal.workspaceId !== scope.workspaceId || proposal.reviewState !== "accepted") continue;
        proposalsByAssertionId.set(proposal.assertionId, proposal);
        if (proposal.kind === "occurrence" && proposal.occurrenceId && !proposalsByOccurrenceId.has(proposal.occurrenceId)) {
          proposalsByOccurrenceId.set(proposal.occurrenceId, proposal);
        }
      }
      const evidenceChunks: readonly (readonly string[] | undefined)[] = evidenceIds
        ? chunkValues([...evidenceIds], filterChunkSize)
        : [undefined];
      const scannedRows: StoredHelixNode[] = [];
      let scanTruncated = false;
      for (const chunk of evidenceChunks) {
        const remainingBudget = rangeMaxScanRows - scannedRows.length;
        if (remainingBudget <= 0) {
          scanTruncated = true;
          break;
        }
        const paged = await paginateOrderedNodes({
          scope,
          label,
          binding: "rows",
          maxRows: remainingBudget,
          buildBatch: (afterStableKey, fetchLimit) => {
            let candidates = chunk ? graph.start(label).where(Predicate.isIn("sourceId", [...chunk])) : graph.start(label);
            if (afterStableKey !== undefined) {
              candidates = candidates.where(Predicate.gt("stableKey", afterStableKey));
            }
            return readBatch().varAs("rows", ordered(candidates, fetchLimit).valueMap()).returning(["rows"]);
          }
        });
        scannedRows.push(...paged.rows);
        scanTruncated ||= paged.scanTruncated;
      }
      const candidates: Array<{ readonly row: StoredHelixNode; readonly isoDate: string }> = [];
      for (const row of dedupSortedNodes(scannedRows)) {
        const sourceId = row.properties.sourceId;
        if (typeof sourceId !== "string" || graph.hidden.has(sourceId)) continue;
        if (evidenceIds && !evidenceIds.has(sourceId)) continue;
        if (label === "Assertion" && row.properties.reviewState !== "accepted") continue;
        const isoDate = fallbackIsoDateForRow(row, label, proposalsByAssertionId, proposalsByOccurrenceId);
        if (isoDate === undefined) continue;
        if (query.fromIsoDate !== undefined && isoDate < query.fromIsoDate) continue;
        if (query.toIsoDate !== undefined && isoDate > query.toIsoDate) continue;
        if (!passesRangeCursor(isoDate, row.engineId, row.stableKey, order, query.after)) continue;
        candidates.push({ row, isoDate });
      }
      candidates.sort((left, right) => {
        if (left.isoDate !== right.isoDate) {
          const cmp = left.isoDate < right.isoDate ? -1 : 1;
          return order === "desc" ? -cmp : cmp;
        }
        return compareEngineIds(left.row.engineId ?? left.row.stableKey, right.row.engineId ?? right.row.stableKey);
      });
      const items: InvestigativeDateWindowItem[] = [];
      let truncated = scanTruncated;
      let lastCursor: RangePaginationCursor | undefined;
      for (const candidate of candidates) {
        const cited = await citeRangeNode(scope, eventIndex, candidate.row, graph.hidden, reads);
        if (cited === undefined) continue;
        if (items.length === limit) {
          truncated = true;
          break;
        }
        items.push({
          label,
          stableKey: cited.stableKey,
          isoDate: candidate.isoDate,
          properties: cited.properties,
          citation: cited.citation,
          ...(cited.quote === undefined ? {} : { quote: cited.quote })
        });
        if (candidate.row.engineId !== undefined) {
          lastCursor = Object.freeze({ value: candidate.isoDate, engineId: candidate.row.engineId });
        }
      }
      return {
        items,
        truncated,
        ...(truncated && lastCursor !== undefined ? { nextCursor: lastCursor } : {})
      };
    };

    if (!graph.hasStructuredProperties) {
      return await runFallback();
    }

    try {
      const items: InvestigativeDateWindowItem[] = [];
      const pageSize = Math.min(defaultPageSize, Math.max(limit + 1, 64));
      let cursor = query.after;
      let totalScanned = 0;
      let truncated = false;
      let lastIncludedCursor: RangePaginationCursor | undefined;
      while (true) {
        const page = await queryNodeRangePage(scope.client, {
          label,
          databaseName: scope.databaseName,
          property: "isoDate",
          order,
          ...(query.fromIsoDate === undefined ? {} : { gte: query.fromIsoDate }),
          ...(query.toIsoDate === undefined ? {} : { lte: query.toIsoDate }),
          ...(cursor === undefined ? {} : { after: cursor }),
          limit: pageSize,
          binding: "rangeRows"
        });
        if (page.items.length > pageSize) {
          throw new Error("Invalid bounded Helix result.");
        }
        for (const row of page.items) {
          totalScanned += 1;
          if (row.properties._db !== scope.databaseName || row.label !== label || !row.stableKey) {
            throw new Error("Helix result is outside the requested graph scope.");
          }
          const isoDate = canonicalIsoDate(row.properties.isoDate);
          if (isoDate === undefined) continue;
          if (query.fromIsoDate !== undefined && isoDate < query.fromIsoDate) continue;
          if (query.toIsoDate !== undefined && isoDate > query.toIsoDate) continue;
          const sourceId = row.properties.sourceId;
          if (typeof sourceId !== "string" || graph.hidden.has(sourceId)) continue;
          if (evidenceIds && !evidenceIds.has(sourceId)) continue;
          if (label === "Assertion" && row.properties.reviewState !== "accepted") continue;
          const cited = await citeRangeNode(scope, eventIndex, row, graph.hidden, reads);
          if (cited === undefined) continue;
          if (items.length === limit) {
            truncated = true;
            break;
          }
          items.push({
            label,
            stableKey: cited.stableKey,
            isoDate,
            properties: cited.properties,
            citation: cited.citation,
            ...(cited.quote === undefined ? {} : { quote: cited.quote })
          });
          if (row.engineId !== undefined) {
            lastIncludedCursor = Object.freeze({ value: isoDate, engineId: row.engineId });
          }
        }
        if (truncated || page.nextCursor === undefined) break;
        if (totalScanned >= rangeMaxScanRows) {
          truncated = true;
          lastIncludedCursor ??= page.nextCursor;
          break;
        }
        cursor = page.nextCursor;
      }
      return {
        items,
        truncated,
        ...(truncated && lastIncludedCursor !== undefined ? { nextCursor: lastIncludedCursor } : {})
      };
    } catch (error) {
      if (isUnsupportedRangeQueryError(error)) {
        return await runFallback();
      }
      throw error;
    }
  }, { readsAssertionNodes: label === "Assertion" });
}

export async function queryInvestigativeTopAmounts(
  scope: InvestigativeReadScope,
  query: InvestigativeTopAmountsQuery = {}
): Promise<InvestigativeTopAmountsResult> {
  const order: "desc" | "asc" = query.order ?? "desc";
  if (order !== "desc" && order !== "asc") {
    throw new Error("Invalid top amounts order.");
  }
  const limit = limitFor(query.limit);
  if (query.minAmount !== undefined && (typeof query.minAmount !== "number" || !Number.isFinite(query.minAmount))) {
    throw new Error("Invalid minimum amount bound.");
  }
  if (query.maxAmount !== undefined && (typeof query.maxAmount !== "number" || !Number.isFinite(query.maxAmount))) {
    throw new Error("Invalid maximum amount bound.");
  }
  if (query.minAmount !== undefined && query.maxAmount !== undefined && query.minAmount > query.maxAmount) {
    throw new Error("Minimum amount must not exceed maximum amount.");
  }
  if (query.after !== undefined && (typeof query.after.value !== "number" || !Number.isFinite(query.after.value))) {
    throw new Error("Invalid amount cursor value.");
  }

  return currentRead(scope, async (_events, graph, eventIndex) => {
    const evidenceIds = scope.evidenceIds === undefined ? undefined : new Set(scope.evidenceIds);
    if (evidenceIds?.size === 0) return { items: [], truncated: false };
    const reads = canonicalCitationReads(scope);

    const runFallback = async (): Promise<InvestigativeTopAmountsResult> => {
      const knowledge = eventIndex.getKnowledge();
      const proposalsByAssertionId = new Map<string, ReviewedKnowledgeProposal>();
      for (const proposal of knowledge.proposals) {
        if (proposal.workspaceId === scope.workspaceId && proposal.reviewState === "accepted") {
          proposalsByAssertionId.set(proposal.assertionId, proposal);
        }
      }
      const evidenceChunks: readonly (readonly string[] | undefined)[] = evidenceIds
        ? chunkValues([...evidenceIds], filterChunkSize)
        : [undefined];
      const scannedRows: StoredHelixNode[] = [];
      let scanTruncated = false;
      for (const chunk of evidenceChunks) {
        const remainingBudget = rangeMaxScanRows - scannedRows.length;
        if (remainingBudget <= 0) {
          scanTruncated = true;
          break;
        }
        const paged = await paginateOrderedNodes({
          scope,
          label: "Assertion",
          binding: "rows",
          maxRows: remainingBudget,
          buildBatch: (afterStableKey, fetchLimit) => {
            let candidates = chunk
              ? graph.start("Assertion").where(Predicate.isIn("sourceId", [...chunk]))
              : graph.start("Assertion");
            if (afterStableKey !== undefined) {
              candidates = candidates.where(Predicate.gt("stableKey", afterStableKey));
            }
            return readBatch().varAs("rows", ordered(candidates, fetchLimit).valueMap()).returning(["rows"]);
          }
        });
        scannedRows.push(...paged.rows);
        scanTruncated ||= paged.scanTruncated;
      }
      const candidates: Array<{
        readonly row: StoredHelixNode;
        readonly assertionId: string;
        readonly predicate: string;
        readonly numericAmount: number;
      }> = [];
      for (const row of dedupSortedNodes(scannedRows)) {
        const sourceId = row.properties.sourceId;
        const assertionId = row.properties.assertionId;
        const predicate = row.properties.predicate;
        if (
          typeof sourceId !== "string" ||
          typeof assertionId !== "string" ||
          typeof predicate !== "string" ||
          graph.hidden.has(sourceId) ||
          row.properties.reviewState !== "accepted"
        ) {
          continue;
        }
        if (evidenceIds && !evidenceIds.has(sourceId)) continue;
        const numericAmount = fallbackNumericAmountForRow(row, proposalsByAssertionId);
        if (numericAmount === undefined) continue;
        if (query.minAmount !== undefined && numericAmount < query.minAmount) continue;
        if (query.maxAmount !== undefined && numericAmount > query.maxAmount) continue;
        if (!passesRangeCursor(numericAmount, row.engineId, row.stableKey, order, query.after)) continue;
        candidates.push({ row, assertionId, predicate, numericAmount });
      }
      candidates.sort((left, right) => {
        if (left.numericAmount !== right.numericAmount) {
          const cmp = left.numericAmount < right.numericAmount ? -1 : 1;
          return order === "desc" ? -cmp : cmp;
        }
        return compareEngineIds(left.row.engineId ?? left.row.stableKey, right.row.engineId ?? right.row.stableKey);
      });
      const items: InvestigativeTopAmountItem[] = [];
      let truncated = scanTruncated;
      let lastCursor: RangePaginationCursor | undefined;
      for (const candidate of candidates) {
        const cited = await citeRangeNode(scope, eventIndex, candidate.row, graph.hidden, reads);
        if (cited === undefined) continue;
        if (items.length === limit) {
          truncated = true;
          break;
        }
        items.push({
          label: "Assertion",
          stableKey: cited.stableKey,
          assertionId: candidate.assertionId,
          predicate: candidate.predicate,
          numericAmount: candidate.numericAmount,
          properties: cited.properties,
          citation: cited.citation,
          ...(cited.quote === undefined ? {} : { quote: cited.quote })
        });
        if (candidate.row.engineId !== undefined) {
          lastCursor = Object.freeze({ value: candidate.numericAmount, engineId: candidate.row.engineId });
        }
      }
      return {
        items,
        truncated,
        ...(truncated && lastCursor !== undefined ? { nextCursor: lastCursor } : {})
      };
    };

    if (!graph.hasStructuredProperties) {
      return await runFallback();
    }

    try {
      const items: InvestigativeTopAmountItem[] = [];
      const pageSize = Math.min(defaultPageSize, Math.max(limit + 1, 64));
      let cursor = query.after;
      let totalScanned = 0;
      let truncated = false;
      let lastIncludedCursor: RangePaginationCursor | undefined;
      while (true) {
        const page = await queryNodeRangePage(scope.client, {
          label: "Assertion",
          databaseName: scope.databaseName,
          property: "numericAmount",
          order,
          ...(query.minAmount === undefined ? {} : { gte: query.minAmount }),
          ...(query.maxAmount === undefined ? {} : { lte: query.maxAmount }),
          ...(cursor === undefined ? {} : { after: cursor }),
          limit: pageSize,
          binding: "rangeRows"
        });
        if (page.items.length > pageSize) {
          throw new Error("Invalid bounded Helix result.");
        }
        for (const row of page.items) {
          totalScanned += 1;
          if (row.properties._db !== scope.databaseName || row.label !== "Assertion" || !row.stableKey) {
            throw new Error("Helix result is outside the requested graph scope.");
          }
          const numericAmount = canonicalNumericAmount(row.properties.numericAmount);
          const assertionId = row.properties.assertionId;
          const predicate = row.properties.predicate;
          const sourceId = row.properties.sourceId;
          if (
            numericAmount === undefined ||
            typeof assertionId !== "string" ||
            typeof predicate !== "string" ||
            typeof sourceId !== "string" ||
            graph.hidden.has(sourceId) ||
            row.properties.reviewState !== "accepted"
          ) {
            continue;
          }
          if (query.minAmount !== undefined && numericAmount < query.minAmount) continue;
          if (query.maxAmount !== undefined && numericAmount > query.maxAmount) continue;
          if (evidenceIds && !evidenceIds.has(sourceId)) continue;
          const cited = await citeRangeNode(scope, eventIndex, row, graph.hidden, reads);
          if (cited === undefined) continue;
          if (items.length === limit) {
            truncated = true;
            break;
          }
          items.push({
            label: "Assertion",
            stableKey: cited.stableKey,
            assertionId,
            predicate,
            numericAmount,
            properties: cited.properties,
            citation: cited.citation,
            ...(cited.quote === undefined ? {} : { quote: cited.quote })
          });
          if (row.engineId !== undefined) {
            lastIncludedCursor = Object.freeze({ value: numericAmount, engineId: row.engineId });
          }
        }
        if (truncated || page.nextCursor === undefined) break;
        if (totalScanned >= rangeMaxScanRows) {
          truncated = true;
          lastIncludedCursor ??= page.nextCursor;
          break;
        }
        cursor = page.nextCursor;
      }
      return {
        items,
        truncated,
        ...(truncated && lastIncludedCursor !== undefined ? { nextCursor: lastIncludedCursor } : {})
      };
    } catch (error) {
      if (isUnsupportedRangeQueryError(error)) {
        return await runFallback();
      }
      throw error;
    }
  }, { readsAssertionNodes: true });
}

export {
  findInvestigativeConnectionPaths,
  type ConnectionPathEvidenceRef,
  type ConnectionPathHop,
  type ConnectionPathNode,
  type ConnectionSeedRef,
  type ConnectionTargetHubFilter,
  type InvestigativeConnectionPath,
  type InvestigativeConnectionPathsQuery,
  type InvestigativeConnectionPathsResult
} from "./helix-connection-paths.js";
export {
  buildConflictSeedQueries,
  findAdvisoryConflictSeeds,
  type AdvisoryConflictKind,
  type AdvisoryConflictSeed,
  type AdvisoryConflictSeedsQuery,
  type AdvisoryConflictSeedsResult,
  type BuildConflictSeedQueriesOptions,
  type ConflictSeedEvidenceRef,
  type ConflictSeedRetrievalQuery
} from "./helix-conflict-seeds.js";
