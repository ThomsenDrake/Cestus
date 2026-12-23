import {
  helixTextQueryTokens, helixTextTokens, type ContentHash, type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { containsCredentialShapedEvidenceText } from "../../ontology/src/credential-text.js";
import { extractionMediaType } from "../../ontology/src/extraction-contracts.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { restrictedExportTags } from "../../ontology/src/governance-policy.js";
import {
  buildConflictSeedQueries,
  findAdvisoryConflictSeeds,
  type AdvisoryConflictKind
} from "../../ontology/src/helix-conflict-seeds.js";
import {
  resolveLocalEmbeddingProviderFromEnv,
  type LocalEmbeddingProvider
} from "../../ontology/src/helix-embeddings.js";
import {
  beginInvestigativeReadSnapshot, compareInvestigativeTabularSnapshots, findCrossAgencyBridges, findInvestigativeGaps,
  queryInvestigativeDateWindow, queryInvestigativeTopAmounts,
  readInvestigativeNeighborhood, readInvestigativeNeighborhoodBatch, searchInvestigativePassages,
  searchInvestigativePassagesBatch, verifyInvestigativeReadSnapshot, type InvestigativeReadScope,
  type InvestigativeReadSnapshot
} from "../../ontology/src/helix-investigation.js";
import {
  assertHelixWatermarkCurrent, ledgerWatermarkFromEvents, readHelixWatermark
} from "../../ontology/src/helix-watermark.js";
import { knowledgeTimeSchema } from "../../ontology/src/knowledge-dates.js";
import type { VerifiedExtractionCache } from "../../ontology/src/verified-extraction-cache.js";
import type { LocalRuntimeHandle } from "./runtime-factory.js";
import type {
  CorpusPassageBatchSearch,
  CorpusPassageSearch,
  CorpusPassageSearchHit,
  CorpusPassagesSource
} from "../../agent/src/investigative-specialist-tools.js";
import {
  createMountedModelInputRestrictionCache,
  mountedModelInputRestriction,
  type MountedModelInputRestriction,
  type MountedModelInputRestrictionCache
} from "./mounted-model-input-restriction.js";
import { modelInputRestrictedEvidenceIds } from "../../ontology/src/model-input-restriction.js";

const isSpecialistGraphTailEvent = (event: KnowledgeEvent) =>
  event.type.startsWith("agent.") || event.type === "assertion.proposed" || event.type === "assertion.accepted";

export async function assertMountedCorpusSnapshotCurrent(input: {
  readonly graph: MountedSpecialistGraph;
  readonly workspaceId: string;
  readonly preparedEvents: readonly KnowledgeEvent[];
  readonly currentEvents: readonly KnowledgeEvent[];
}): Promise<void> {
  const source = ledgerWatermarkFromEvents(input.preparedEvents);
  const prefix = ledgerWatermarkFromEvents(input.currentEvents.slice(0, source.revision));
  if (
    prefix.revision !== source.revision ||
    prefix.logDigest !== source.logDigest ||
    input.currentEvents.slice(source.revision).some((event) => !isSpecialistGraphTailEvent(event))
  ) {
    throw new Error("Specialist graph source revision changed.");
  }
  const databaseName = input.graph.databaseName ?? input.workspaceId;
  const watermark = await readHelixWatermark(input.graph.client, databaseName, { requireProvenance: true });
  const projectionEvents = watermark && watermark.revision > 0 &&
    watermark.revision < input.currentEvents.length &&
    input.currentEvents.slice(watermark.revision).every(isSpecialistGraphTailEvent)
    ? input.currentEvents.slice(0, watermark.revision)
    : input.currentEvents;
  assertHelixWatermarkCurrent(databaseName, ledgerWatermarkFromEvents(projectionEvents), watermark);
}

export interface MountedContextBuildReadSnapshot {
  readonly events: readonly KnowledgeEvent[];
  readonly governance: ReturnType<typeof buildGovernanceProjection>;
  readonly restrictionCache: MountedModelInputRestrictionCache;
  readonly restriction?: MountedModelInputRestriction | undefined;
  readonly readSourceArtifact: (contentHash: ContentHash) => Promise<Buffer>;
  readonly conflictSeedQueries?: readonly string[] | undefined;
}

const contextBuildConflictSeedQueries = new WeakMap<MountedContextBuildReadSnapshot, readonly string[]>();
interface CachedMountedConflictSeeds {
  readonly sourceRevision: number;
  readonly sourceLogDigest: string;
  readonly queries: readonly string[];
}
const clientConflictSeedCache = new WeakMap<object, Map<string, CachedMountedConflictSeeds>>();
const CLIENT_CONFLICT_SEED_CACHE_MAX = 16;
const CONFLICT_SEED_FETCH_LIMIT = 12;
const CONFLICT_SEED_QUERY_LIMIT = 6;
const CONFLICT_SEED_MAX_QUERY_LENGTH = 160;

function conflictSeedScopeKey(
  databaseName: string,
  workspaceId: string,
  evidence: readonly { readonly evidenceId: string; readonly contentHash: ContentHash }[]
): string {
  const bindings = evidence
    .map((item) => `${item.evidenceId}:${item.contentHash}`)
    .sort()
    .join("\0");
  return `${databaseName}\0${workspaceId}\0${bindings}`;
}

function storeConflictSeedCache(
  owner: object,
  scopeKey: string,
  entry: CachedMountedConflictSeeds | undefined
): void {
  let map = clientConflictSeedCache.get(owner);
  if (entry === undefined) {
    map?.delete(scopeKey);
    return;
  }
  if (map === undefined) {
    map = new Map();
    clientConflictSeedCache.set(owner, map);
  }
  map.delete(scopeKey);
  map.set(scopeKey, entry);
  while (map.size > CLIENT_CONFLICT_SEED_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function readValidConflictSeedCache(
  owner: object,
  scopeKey: string,
  currentEvents: readonly KnowledgeEvent[]
): readonly string[] | undefined {
  const map = clientConflictSeedCache.get(owner);
  const entry = map?.get(scopeKey);
  if (entry === undefined) return undefined;
  if (currentEvents.length < entry.sourceRevision) {
    map!.delete(scopeKey);
    return undefined;
  }
  const prefix = ledgerWatermarkFromEvents(currentEvents.slice(0, entry.sourceRevision));
  if (
    prefix.revision !== entry.sourceRevision ||
    prefix.logDigest !== entry.sourceLogDigest ||
    currentEvents.slice(entry.sourceRevision).some((event) => !isSpecialistGraphTailEvent(event))
  ) {
    map!.delete(scopeKey);
    return undefined;
  }
  return entry.queries;
}

function conflictKindsForRunType(runType: string | undefined): readonly AdvisoryConflictKind[] | undefined {
  if (runType === "timeline-builder") return ["date-divergence"];
  if (runType === "contradiction-finder") return ["quantitative-divergence", "date-divergence"];
  return undefined;
}

async function readAdvisoryConflictSeedQueries(
  scope: InvestigativeReadScope,
  runType: string | undefined,
  withheldPassage: (text: string | undefined) => boolean
): Promise<readonly string[]> {
  const conflictKinds = conflictKindsForRunType(runType);
  if (conflictKinds === undefined) return Object.freeze([]);
  let result: Awaited<ReturnType<typeof findAdvisoryConflictSeeds>>;
  try {
    result = await findAdvisoryConflictSeeds(scope, {
      conflictKinds,
      limit: CONFLICT_SEED_FETCH_LIMIT
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "Invalid bounded Helix result." ||
        error.message === "Unexpected Helix binding: hubs")
    ) {
      return Object.freeze([]);
    }
    throw error;
  }
  if (result.seeds.length === 0) return Object.freeze([]);
  const orderedSeeds = runType === "contradiction-finder"
    ? [...result.seeds].sort((left, right) =>
        Number(right.conflictKind === "quantitative-divergence") -
        Number(left.conflictKind === "quantitative-divergence")
      )
    : result.seeds;
  const built = buildConflictSeedQueries(orderedSeeds, {
    maxQueries: CONFLICT_SEED_QUERY_LIMIT * 2,
    maxQueryLength: CONFLICT_SEED_MAX_QUERY_LENGTH
  });
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const item of built) {
    const normalized = item.queryText.replace(/\s+/g, " ").trim();
    if (normalized.length === 0 || withheldPassage(normalized)) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(normalized);
    if (queries.length >= CONFLICT_SEED_QUERY_LIMIT) break;
  }
  return Object.freeze(queries);
}

export interface MountedSpecialistGraph {
  readonly client: HelixReadClient;
  readonly databaseName?: string | undefined;
  readonly embeddingProvider?: LocalEmbeddingProvider | undefined;
}

export interface SpecialistGraphFindingSummary {
  readonly narrative: string;
  readonly sourceEventIds: readonly string[];
  readonly missingGroundedDate: boolean;
  readonly documentaryGaps?: readonly string[];
}

export const SPECIALIST_PROMPT_EVIDENCE_CARD_LIMIT = 100;
export const SPECIALIST_NEIGHBORHOOD_EVIDENCE_LIMIT = 24;

export interface SpecialistNeighborhoodSelectionSummary {
  readonly selectedCount: number;
  readonly totalCandidateCount: number;
  readonly omittedCount: number;
}

export interface MountedSpecialistGraphContext {
  readonly findings: ReadonlyMap<string, SpecialistGraphFindingSummary>;
  readonly passageHitCount: number;
  readonly totalEvidenceCount: number;
  readonly omittedEvidenceCount: number;
  readonly totalFindingCount: number;
  readonly omittedFindingCount: number;
  readonly neighborhoodSelection: SpecialistNeighborhoodSelectionSummary;
  readonly dates: readonly { readonly stableKey: string; readonly date: string; readonly assertionId: string;
    readonly sources: readonly { readonly evidenceId: string; readonly contentHash: ContentHash;
      readonly quote?: string; readonly locator?: unknown }[];
    readonly rangeEnd?: string; readonly rangeEndQuote?: string; readonly rangeEndLocator?: unknown;
    readonly uncertain: boolean;
    readonly rangeEndpointRefs?: Readonly<{ start: string; end: string; kind: "occurred" | "published";
      proposalEventId: string; acceptedEventId: string }> }[];
  readonly incompleteDateEvidenceIds: ReadonlySet<string>;
  readonly boundedDateEvidenceIds: ReadonlySet<string>;
  readonly comparisons: readonly Awaited<ReturnType<typeof compareInvestigativeTabularSnapshots>>[];
  readonly conflictSeedQueries?: readonly string[] | undefined;
  readonly assertCurrent: (events: readonly KnowledgeEvent[]) => void;
}

export function bindSpecialistReads(scope: InvestigativeReadScope) {
  const bind = <Query, Result>(read: (scope: InvestigativeReadScope, query: Query) => Promise<Result>) =>
    (query: Query) => read(scope, query);
  return {
    helix_search_passages: bind(searchInvestigativePassages),
    helix_search_passages_batch: bind(searchInvestigativePassagesBatch),
    helix_cross_agency_bridges: bind(findCrossAgencyBridges),
    helix_traverse_neighborhood: bind(readInvestigativeNeighborhood),
    helix_traverse_neighborhood_batch: bind(readInvestigativeNeighborhoodBatch),
    helix_find_structural_gaps: bind(findInvestigativeGaps),
    helix_find_advisory_conflict_seeds: bind(findAdvisoryConflictSeeds),
    helix_compare_tabular_snapshots: bind(compareInvestigativeTabularSnapshots),
    helix_query_date_window: bind(queryInvestigativeDateWindow),
    helix_query_top_amounts: bind(queryInvestigativeTopAmounts)
  };
}

interface MountedSpecialistReadInput {
  readonly graph: MountedSpecialistGraph;
  readonly handle: Pick<LocalRuntimeHandle, "ledger">;
  readonly revalidate: () => Promise<void>;
  readonly readSourceArtifact: (contentHash: ContentHash) => Promise<Buffer>;
}

interface SpecialistEvidencePolicy {
  readonly exportableOnly: boolean;
  readonly includeRedactionRequired: boolean;
}

const modelInputPolicy: SpecialistEvidencePolicy = Object.freeze({ exportableOnly: false, includeRedactionRequired: true });

async function eligibleSpecialistEvidence(
  snapshot: readonly KnowledgeEvent[],
  evidence: readonly { evidenceId: string }[],
  policy: SpecialistEvidencePolicy,
  handle: { readonly mountedWorkspace?: { readonly paths: { readonly derivativeRoot: string } } },
  revalidate: (() => Promise<void>) | undefined,
  restrictionCache?: MountedModelInputRestrictionCache,
  precomputedRestriction?: MountedModelInputRestriction,
  precomputedGovernance?: ReturnType<typeof buildGovernanceProjection>
): Promise<{
  readonly evidenceIds: string[];
  readonly restriction: MountedModelInputRestriction | undefined;
  readonly governance: ReturnType<typeof buildGovernanceProjection>;
}> {
  const governance = precomputedGovernance ?? buildGovernanceProjection(snapshot);
  const restriction = precomputedRestriction !== undefined
    ? precomputedRestriction
    : policy === modelInputPolicy
      ? await mountedModelInputRestriction({
        events: snapshot, evidenceIds: evidence.map(({ evidenceId }) => evidenceId),
        derivativeRoot: handle.mountedWorkspace?.paths.derivativeRoot,
        ...(revalidate === undefined ? {} : { revalidate }),
        ...(restrictionCache === undefined ? {} : { cache: restrictionCache })
      })
      : undefined;
  const withheld = restriction?.withheldEvidenceIds ?? modelInputRestrictedEvidenceIds(snapshot);
  const seenEvidence = new Set<string>();
  const evidenceIds: string[] = [];
  for (const { evidenceId } of evidence) {
    if (seenEvidence.has(evidenceId)) continue;
    const state = governance.evidenceGovernance.get(evidenceId);
    if (withheld.has(evidenceId) ||
        (!policy.includeRedactionRequired &&
          snapshot.some(event => event.type === "evidence.redaction.applied" && event.payload.evidenceId === evidenceId))) continue;
    if (policy.exportableOnly) {
      const tag = state?.currentTags.get("public_safe");
      const allowed = tag?.status === "active" && tag.source === "human" &&
        snapshot.some(event => event.id === tag.eventId && event.type === "evidence.governance.reviewed") &&
        !restrictedExportTags.some(restrictedTag => state?.currentTags.get(restrictedTag)?.status === "active");
      if (!allowed) continue;
    }
    seenEvidence.add(evidenceId);
    evidenceIds.push(evidenceId);
  }
  return { evidenceIds, restriction, governance };
}

function mountedSpecialistReadScope(
  input: MountedSpecialistReadInput,
  workspace: { readonly workspaceId: string; readonly paths: { readonly derivativeRoot: string } },
  events: readonly KnowledgeEvent[],
  evidenceIds: readonly string[],
  policy: SpecialistEvidencePolicy,
  options: {
    readonly extractionCache: VerifiedExtractionCache;
    readonly readSourceArtifact?: (contentHash: ContentHash) => Promise<Buffer>;
    readonly readSnapshot?: InvestigativeReadSnapshot;
  }
): InvestigativeReadScope {
  const derivativeBlobStore = new FileBlobStore(workspace.paths.derivativeRoot);
  const embeddingProvider = input.graph.embeddingProvider ?? resolveLocalEmbeddingProviderFromEnv(process.env);
  return {
    client: input.graph.client,
    databaseName: input.graph.databaseName ?? workspace.workspaceId,
    workspaceId: workspace.workspaceId,
    readEvents: () => input.handle.ledger.readAll(),
    blobStore: { get: options.readSourceArtifact ?? input.readSourceArtifact },
    derivativeStore: { get: (contentHash) => derivativeBlobStore.get(contentHash) },
    evidenceIds: [...evidenceIds],
    allowAgentLedgerTail: true,
    extractionCache: options.extractionCache,
    ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
    ...(options.readSnapshot === undefined ? {} : { readSnapshot: options.readSnapshot }),
    ...(policy === modelInputPolicy ? { skipCredentialShapedExtractions: true } : {}),
    ...(policy.includeRedactionRequired ? { includeRedactionRequiredEvidence: true } : {}),
    authorizeLocalRead: async current => {
      await input.revalidate();
      if (current.length !== events.length || current.at(-1)?.id !== events.at(-1)?.id)
        throw new Error("Specialist graph source revision changed.");
    }
  };
}

async function workbookEvidenceIsCredentialFree(
  derivativeRoot: string,
  events: readonly KnowledgeEvent[],
  evidenceId: string,
  extractionCache: VerifiedExtractionCache
): Promise<boolean> {
  const store = new FileBlobStore(derivativeRoot);
  const outputHashes = new Set(events.flatMap(event =>
    event.type === "ingestion.parse.completed" && event.payload.evidenceId === evidenceId &&
      event.payload.outputMediaType === extractionMediaType ? [event.payload.outputHash] : []));
  for (const outputHash of outputHashes) {
    const entry = await extractionCache.getExtraction(outputHash as ContentHash, (hash) => store.get(hash));
    if (entry.textHasCredential || entry.artifact.passages.some(passage => containsCredentialShapedEvidenceText(passage.text))) {
      return false;
    }
  }
  return true;
}

type MountedCorpusPassageInput = MountedSpecialistReadInput & {
  readonly handle: MountedSpecialistReadInput["handle"] & {
    readonly mountedWorkspace?: {
      readonly workspaceId: string;
      readonly paths: { readonly derivativeRoot: string };
    };
  };
  readonly evidence: readonly { evidenceId: string; contentHash: ContentHash }[];
  readonly restrictionCache?: MountedModelInputRestrictionCache;
  readonly contextBuildSnapshot?: MountedContextBuildReadSnapshot | undefined;
  readonly runType?: string | undefined;
  readonly conflictSeedQueries?: readonly string[] | undefined;
};

export function createMountedCorpusPassageBatchSearch(input: MountedCorpusPassageInput & {
  readonly readSnapshot?: () => Promise<{
    readonly events: readonly KnowledgeEvent[];
    readonly restriction?: MountedModelInputRestriction;
    readonly governance?: ReturnType<typeof buildGovernanceProjection>;
    readonly readSourceArtifact?: (contentHash: ContentHash) => Promise<Buffer>;
    readonly fromContextBuildSnapshot?: boolean;
  }>;
}): CorpusPassageBatchSearch {
  const restrictionCache = input.contextBuildSnapshot?.restrictionCache ?? input.restrictionCache ?? createMountedModelInputRestrictionCache();
  return async (queries) => {
    if (queries.length === 0) return [];
    const workspace = input.handle.mountedWorkspace;
    if (!workspace) throw new Error("Specialist graph requires a mounted workspace.");
    let snapshot: {
      readonly events: readonly KnowledgeEvent[];
      readonly restriction?: MountedModelInputRestriction | undefined;
      readonly governance?: ReturnType<typeof buildGovernanceProjection> | undefined;
      readonly readSourceArtifact?: ((contentHash: ContentHash) => Promise<Buffer>) | undefined;
      readonly fromContextBuildSnapshot?: boolean | undefined;
    };
    if (input.readSnapshot !== undefined) {
      snapshot = await input.readSnapshot();
    } else if (input.contextBuildSnapshot !== undefined) {
      snapshot = {
        events: input.contextBuildSnapshot.events,
        restriction: input.contextBuildSnapshot.restriction,
        governance: input.contextBuildSnapshot.governance,
        readSourceArtifact: input.contextBuildSnapshot.readSourceArtifact,
        fromContextBuildSnapshot: true
      };
    } else {
      await input.revalidate();
      snapshot = { events: await input.handle.ledger.readAll() };
    }
    const events = snapshot.events;
    const { evidenceIds, restriction, governance } = await eligibleSpecialistEvidence(
      events,
      input.evidence,
      modelInputPolicy,
      input.handle,
      snapshot.fromContextBuildSnapshot === true ? undefined : input.revalidate,
      restrictionCache,
      snapshot.restriction,
      snapshot.governance
    );
    if (evidenceIds.length === 0) return queries.map(() => []);
    const evidenceIdSet = new Set(evidenceIds);
    const selected = new Map(input.evidence.map(binding => [binding.evidenceId, binding.contentHash]));
    const runnableIndices: number[] = [];
    const runnableQueries: { readonly text: string; readonly evidenceId?: string; readonly limit: number }[] = [];
    for (let index = 0; index < queries.length; index += 1) {
      const query = queries[index]!;
      if (query.evidenceId !== undefined && !evidenceIdSet.has(query.evidenceId)) continue;
      runnableIndices.push(index);
      runnableQueries.push({
        text: query.text.slice(0, 500),
        limit: query.limit,
        ...(query.evidenceId === undefined ? {} : { evidenceId: query.evidenceId })
      });
    }
    if (runnableQueries.length === 0) return queries.map(() => []);
    const baseScope = mountedSpecialistReadScope(input, workspace, events, evidenceIds, modelInputPolicy, {
      extractionCache: restrictionCache.verifiedExtractions,
      ...(snapshot.readSourceArtifact === undefined ? {} : { readSourceArtifact: snapshot.readSourceArtifact })
    });
    const readSnapshot = await beginInvestigativeReadSnapshot(baseScope, {
      extractionCache: restrictionCache.verifiedExtractions,
      precomputedEvents: events,
      precomputedGovernance: governance
    });
    const readScope: InvestigativeReadScope = { ...baseScope, readSnapshot };
    const batchResults = await searchInvestigativePassagesBatch(readScope, runnableQueries);
    const mapHits = (hits: readonly Awaited<ReturnType<typeof searchInvestigativePassagesBatch>>[number]["hits"][number][], maxClean: number): readonly CorpusPassageSearchHit[] => {
      const mapped: CorpusPassageSearchHit[] = [];
      let cleanCount = 0;
      for (const hit of hits) {
        if (!evidenceIdSet.has(hit.evidenceId) || selected.get(hit.evidenceId) !== hit.contentHash)
          throw new Error("Specialist graph result is outside its exact evidence scope.");
        if (restriction?.isWithheldPassage(hit.quote) === true) {
          mapped.push({
            passageId: hit.passageId,
            evidenceId: hit.evidenceId,
            contentHash: hit.contentHash,
            text: "",
            score: hit.score,
            governanceWithheld: true
          });
          continue;
        }
        if (cleanCount >= maxClean) continue;
        cleanCount += 1;
        const locator = JSON.stringify(hit.locator);
        mapped.push({
          passageId: hit.passageId,
          evidenceId: hit.evidenceId,
          contentHash: hit.contentHash,
          text: hit.quote,
          ...(locator.length <= 500 ? { locator } : {}),
          ...(hit.retrieval === undefined ? {} : { retrieval: hit.retrieval }),
          score: hit.score
        });
      }
      return mapped;
    };
    const output: (readonly CorpusPassageSearchHit[])[] = queries.map(() => []);
    const topUpResultIndices: number[] = [];
    const topUpQueries: { readonly text: string; readonly evidenceId?: string; readonly limit: number }[] = [];
    for (let resultIndex = 0; resultIndex < batchResults.length; resultIndex += 1) {
      const queryIndex = runnableIndices[resultIndex]!;
      const query = runnableQueries[resultIndex]!;
      const result = batchResults[resultIndex]!;
      const mapped = mapHits(result.hits, query.limit);
      output[queryIndex] = mapped;
      const withheldCount = mapped.filter(hit => hit.governanceWithheld === true).length;
      if (withheldCount > 0 && result.truncated && query.limit < 50) {
        topUpResultIndices.push(resultIndex);
        topUpQueries.push({
          ...query,
          limit: Math.min(50, query.limit + withheldCount * 2)
        });
      }
    }
    if (topUpQueries.length > 0) {
      const topUpResults = await searchInvestigativePassagesBatch(readScope, topUpQueries);
      for (let index = 0; index < topUpResults.length; index += 1) {
        const resultIndex = topUpResultIndices[index]!;
        const queryIndex = runnableIndices[resultIndex]!;
        const originalLimit = runnableQueries[resultIndex]!.limit;
        output[queryIndex] = mapHits(topUpResults[index]!.hits, originalLimit);
      }
    }
    await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
    return output;
  };
}

export function createMountedCorpusPassagesSource(input: MountedCorpusPassageInput): CorpusPassagesSource {
  let snapshotConsumed = false;
  let activeBuild: {
    readonly events: readonly KnowledgeEvent[];
    restriction?: MountedModelInputRestriction;
    governance?: ReturnType<typeof buildGovernanceProjection>;
    readSourceArtifact?: (contentHash: ContentHash) => Promise<Buffer>;
    fromContextBuildSnapshot?: boolean;
  } | undefined;
  const restrictionCache = input.contextBuildSnapshot?.restrictionCache ?? input.restrictionCache ?? createMountedModelInputRestrictionCache();
  const readRestriction = async (events: readonly KnowledgeEvent[], evidenceIds: readonly string[]) => {
    if (activeBuild?.events === events && activeBuild.restriction !== undefined) {
      return activeBuild.restriction;
    }
    const restriction = await mountedModelInputRestriction({
      events,
      evidenceIds,
      derivativeRoot: input.handle.mountedWorkspace?.paths.derivativeRoot,
      ...(activeBuild?.events === events && activeBuild.fromContextBuildSnapshot === true ? {} : { revalidate: input.revalidate }),
      cache: restrictionCache
    });
    if (activeBuild?.events === events) activeBuild.restriction = restriction;
    return restriction;
  };
  return {
    readEvents: async () => {
      if (input.contextBuildSnapshot !== undefined && !snapshotConsumed) {
        snapshotConsumed = true;
        activeBuild = {
          events: input.contextBuildSnapshot.events,
          ...(input.contextBuildSnapshot.restriction === undefined ? {} : { restriction: input.contextBuildSnapshot.restriction }),
          governance: input.contextBuildSnapshot.governance,
          readSourceArtifact: input.contextBuildSnapshot.readSourceArtifact,
          fromContextBuildSnapshot: true
        };
        return input.contextBuildSnapshot.events;
      }
      await input.revalidate();
      const events = await input.handle.ledger.readAll();
      activeBuild = { events };
      return events;
    },
    readModelInputRestriction: readRestriction,
    readWithheldEvidenceIds: async (events, evidenceIds) => (await readRestriction(events, evidenceIds)).withheldEvidenceIds,
    readConflictSeedQueries: async (events, evidenceIds) => {
      if (input.conflictSeedQueries !== undefined) return input.conflictSeedQueries;
      const fromContextBuild = input.contextBuildSnapshot?.conflictSeedQueries ??
        (input.contextBuildSnapshot === undefined ? undefined : contextBuildConflictSeedQueries.get(input.contextBuildSnapshot));
      if (fromContextBuild !== undefined) return fromContextBuild;
      const workspace = input.handle.mountedWorkspace;
      if (!workspace || evidenceIds.length === 0) return [];
      if (input.runType === undefined || conflictKindsForRunType(input.runType) !== undefined) {
        const scopeKey = conflictSeedScopeKey(input.graph.databaseName ?? workspace.workspaceId, workspace.workspaceId, input.evidence);
        const cached =
          readValidConflictSeedCache(input.graph.client, scopeKey, events) ??
          readValidConflictSeedCache(input.handle.ledger, scopeKey, events);
        if (cached !== undefined) {
          if (cached.length === 0) return [];
          const restriction = await readRestriction(events, evidenceIds);
          return Object.freeze(cached.filter((query) => !restriction.isWithheldPassage(query)));
        }
      }
      if (conflictKindsForRunType(input.runType) === undefined) return [];
      const restriction = await readRestriction(events, evidenceIds);
      const governance = activeBuild?.events === events && activeBuild.governance !== undefined
        ? activeBuild.governance
        : buildGovernanceProjection(events);
      const baseScope = mountedSpecialistReadScope(input, workspace, events, evidenceIds, modelInputPolicy, {
        extractionCache: restrictionCache.verifiedExtractions,
        ...(activeBuild?.events === events && activeBuild.readSourceArtifact !== undefined
          ? { readSourceArtifact: activeBuild.readSourceArtifact }
          : {})
      });
      const readSnapshot = await beginInvestigativeReadSnapshot(baseScope, {
        extractionCache: restrictionCache.verifiedExtractions,
        precomputedEvents: events,
        precomputedGovernance: governance
      });
      const queries = await readAdvisoryConflictSeedQueries(
        { ...baseScope, readSnapshot },
        input.runType,
        (text) => text !== undefined && restriction.isWithheldPassage(text)
      );
      await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
      return queries;
    },
    searchPassagesBatch: createMountedCorpusPassageBatchSearch({
      ...input,
      contextBuildSnapshot: undefined,
      restrictionCache,
      readSnapshot: async () => activeBuild ?? { events: await input.handle.ledger.readAll() }
    })
  };
}

export function createMountedCorpusPassageSearch(input: MountedCorpusPassageInput): CorpusPassageSearch {
  const searchBatch = createMountedCorpusPassageBatchSearch(input);
  return async (queryText, limit) => (await searchBatch([{ text: queryText, limit }]))[0] ?? [];
}

function scoreNeighborhoodCandidates(input: {
  readonly evidenceIds: readonly string[];
  readonly events: readonly KnowledgeEvent[];
  readonly searchText: string;
  readonly knowledge: ReturnType<InvestigativeReadSnapshot["eventIndex"]["getKnowledge"]>;
  readonly bridgeHits: readonly Awaited<ReturnType<typeof findCrossAgencyBridges>>["hits"][number][];
  readonly bridgeReviews: readonly Awaited<ReturnType<typeof findCrossAgencyBridges>>["reviews"][number][];
  readonly passageHits: readonly Awaited<ReturnType<typeof searchInvestigativePassages>>["hits"][number][];
  readonly comparisonEvidenceIds: ReadonlySet<string>;
  readonly withheldPassage: (text: string | undefined) => boolean;
}): ReadonlyMap<string, number> {
  const scores = new Map<string, number>(input.evidenceIds.map((id) => [id, 0]));
  const add = (evidenceId: string, delta: number) => {
    const current = scores.get(evidenceId);
    if (current !== undefined) scores.set(evidenceId, current + delta);
  };
  for (const hit of input.bridgeHits) {
    for (const source of hit.sources) {
      if (!input.withheldPassage(source.quote)) add(source.evidenceId, 5);
    }
  }
  for (const review of input.bridgeReviews) {
    if (input.withheldPassage(review.left.quote) || input.withheldPassage(review.right.quote)) continue;
    add(review.left.evidenceId, 3);
    add(review.right.evidenceId, 3);
  }
  for (const hit of input.passageHits) {
    if (!input.withheldPassage(hit.quote)) add(hit.evidenceId, 4);
  }
  for (const proposal of input.knowledge.proposals) {
    if (proposal.reviewState !== "accepted") continue;
    for (const citation of proposal.evidence) {
      add(citation.evidenceId, 3);
    }
  }
  for (const entity of input.knowledge.entities) {
    for (const evidenceId of entity.evidenceIds) {
      add(evidenceId, 2);
    }
  }
  for (const evidenceId of input.comparisonEvidenceIds) {
    add(evidenceId, 2);
  }
  const seedTokens = new Set(helixTextQueryTokens(input.searchText));
  if (seedTokens.size > 0) {
    for (const event of input.events) {
      if (event.type !== "evidence.ingested" || !scores.has(event.payload.evidenceId)) continue;
      const label = event.payload.source.label;
      if (typeof label !== "string" || label.length === 0) continue;
      const matched = new Set<string>();
      for (const token of helixTextTokens(label)) {
        if (seedTokens.has(token)) matched.add(token);
      }
      if (matched.size > 0) add(event.payload.evidenceId, matched.size * 2);
    }
  }
  return scores;
}

export async function readMountedSpecialistGraph(input: {
  readonly graph: MountedSpecialistGraph;
  readonly handle: Pick<LocalRuntimeHandle, "ledger"> & {
    readonly mountedWorkspace?: {
      readonly workspaceId: string;
      readonly paths: { readonly derivativeRoot: string };
    };
  };
  readonly evidence: readonly { evidenceId: string; contentHash: ContentHash }[];
  readonly revalidate: () => Promise<void>;
  readonly readSourceArtifact: (contentHash: ContentHash) => Promise<Buffer>;
  readonly exportableOnly: boolean;
  readonly planner: boolean;
  readonly modelInput?: boolean;
  readonly searchText: string;
  readonly runType?: string | undefined;
  readonly restrictionCache?: MountedModelInputRestrictionCache;
  readonly contextBuildSnapshot?: MountedContextBuildReadSnapshot | undefined;
  readonly neighborhoodEvidenceLimit?: number | undefined;
  readonly maxPromptFindings?: number | undefined;
}): Promise<MountedSpecialistGraphContext> {
  const workspace = input.handle.mountedWorkspace;
  if (!workspace) throw new Error("Specialist graph requires a mounted workspace.");
  const restrictionCache = input.contextBuildSnapshot?.restrictionCache ?? input.restrictionCache ?? createMountedModelInputRestrictionCache();
  const events = input.contextBuildSnapshot?.events ?? await input.handle.ledger.readAll();
  const source = ledgerWatermarkFromEvents(events);
  const assertCurrent = (current: readonly KnowledgeEvent[]) => {
    const prefix = ledgerWatermarkFromEvents(current.slice(0, source.revision));
    if (prefix.revision !== source.revision || prefix.logDigest !== source.logDigest ||
        current.slice(source.revision).some(event => !isSpecialistGraphTailEvent(event))) {
      throw new Error("Specialist graph source revision changed.");
    }
  };
  const policy: SpecialistEvidencePolicy = input.planner || input.modelInput === true
    ? modelInputPolicy
    : Object.freeze({ exportableOnly: input.exportableOnly, includeRedactionRequired: false });
  const { evidenceIds, restriction, governance } = await eligibleSpecialistEvidence(
    events,
    input.evidence,
    policy,
    input.handle,
    input.contextBuildSnapshot === undefined ? input.revalidate : undefined,
    restrictionCache,
    policy === modelInputPolicy ? input.contextBuildSnapshot?.restriction : undefined,
    input.contextBuildSnapshot?.governance
  );
  const evidenceIdSet = new Set(evidenceIds);
  const withheldPassage = (text: string | undefined) => text !== undefined && restriction?.isWithheldPassage(text) === true;
  const baseScope = mountedSpecialistReadScope(input, workspace, events, evidenceIds, policy, {
    extractionCache: restrictionCache.verifiedExtractions,
    ...(input.contextBuildSnapshot === undefined ? {} : { readSourceArtifact: input.contextBuildSnapshot.readSourceArtifact })
  });
  const readSnapshot = await beginInvestigativeReadSnapshot(baseScope, {
    extractionCache: restrictionCache.verifiedExtractions,
    precomputedEvents: events,
    precomputedGovernance: governance
  });
  const scope: InvestigativeReadScope = { ...baseScope, readSnapshot };
  const tools = bindSpecialistReads(scope);
  const comparisonInputs = new Map<string, Parameters<typeof tools.helix_compare_tabular_snapshots>[0]>();
  const comparisonEvidenceIds = new Set<string>();
  if (input.runType === "contradiction-finder" || input.runType === "report-builder") {
    for (const event of events) {
      if (event.type !== "knowledge.table.source_changed" || event.payload.workspaceId !== workspace.workspaceId) continue;
      const { prior, current, keyColumns } = event.payload;
      if (prior.evidenceId === current.evidenceId || !evidenceIdSet.has(prior.evidenceId) ||
          !evidenceIdSet.has(current.evidenceId) || !keyColumns || comparisonInputs.size >= 4) continue;
      if (policy === modelInputPolicy) {
        const [beforeSafe, afterSafe] = await Promise.all([
          workbookEvidenceIsCredentialFree(workspace.paths.derivativeRoot, events, prior.evidenceId, restrictionCache.verifiedExtractions),
          workbookEvidenceIsCredentialFree(workspace.paths.derivativeRoot, events, current.evidenceId, restrictionCache.verifiedExtractions)
        ]);
        if (!beforeSafe || !afterSafe) continue;
      }
      const comparison = { beforeEvidenceId: prior.evidenceId, afterEvidenceId: current.evidenceId,
        beforeExtractionId: prior.extractionId, afterExtractionId: current.extractionId,
        sheet: current.sheet, headerRow: current.headerRow, priorSheet: prior.sheet, priorHeaderRow: prior.headerRow,
        keyColumns, limit: 8 };
      comparisonInputs.set(JSON.stringify(comparison), comparison);
      comparisonEvidenceIds.add(prior.evidenceId);
      comparisonEvidenceIds.add(current.evidenceId);
    }
  }
  const [bridges, gaps, passages, comparisons, documentary, conflictSeedQueries] = await Promise.all([
    tools.helix_cross_agency_bridges({ kinds: ["person", "organization", "facility", "contract", "address", "date"], limit: 8, acceptedOnly: true }),
    input.planner ? tools.helix_find_structural_gaps({ kind: "missing-grounded-date", limit: 8 }) : undefined,
    tools.helix_search_passages({ text: input.searchText, limit: 8 }),
    Promise.all([...comparisonInputs.values()].map(query => tools.helix_compare_tabular_snapshots(query))),
    input.planner ? Promise.all((["roster-agency-without-production", "agreement-without-invoice", "county-na-blindspots"] as const)
      .map(async kind => ({ kind, result: await tools.helix_find_structural_gaps({ kind, limit: 8 }) }))) : [],
    readAdvisoryConflictSeedQueries(scope, input.runType, withheldPassage)
  ]);
  const conflictScopeKey = conflictSeedScopeKey(input.graph.databaseName ?? workspace.workspaceId, workspace.workspaceId, input.evidence);
  if (conflictKindsForRunType(input.runType) !== undefined) {
    if (input.contextBuildSnapshot !== undefined) {
      contextBuildConflictSeedQueries.set(input.contextBuildSnapshot, conflictSeedQueries);
    }
    const cacheEntry: CachedMountedConflictSeeds = {
      sourceRevision: source.revision,
      sourceLogDigest: source.logDigest,
      queries: conflictSeedQueries
    };
    storeConflictSeedCache(input.graph.client, conflictScopeKey, cacheEntry);
    storeConflictSeedCache(input.handle.ledger, conflictScopeKey, cacheEntry);
  } else {
    storeConflictSeedCache(input.graph.client, conflictScopeKey, undefined);
    storeConflictSeedCache(input.handle.ledger, conflictScopeKey, undefined);
  }
  const relevanceScores = scoreNeighborhoodCandidates({
    evidenceIds,
    events,
    searchText: input.searchText,
    knowledge: readSnapshot.eventIndex.getKnowledge(),
    bridgeHits: bridges.hits,
    bridgeReviews: bridges.reviews,
    passageHits: passages.hits,
    comparisonEvidenceIds,
    withheldPassage
  });
  const sourced = input.runType === "timeline-builder" || input.runType === "contradiction-finder" || input.runType === "report-builder";
  const neighborhoodEvidenceLimit = Math.max(
    1,
    input.neighborhoodEvidenceLimit ?? SPECIALIST_NEIGHBORHOOD_EVIDENCE_LIMIT
  );
  const rankedNeighborhoodCandidates = sourced
    ? [...evidenceIds].sort((left, right) =>
        (relevanceScores.get(right) ?? 0) - (relevanceScores.get(left) ?? 0) ||
        left.localeCompare(right)
      )
    : [];
  const selectedNeighborhoodIds = rankedNeighborhoodCandidates.slice(0, neighborhoodEvidenceLimit);
  const boundedDateEvidenceIds = new Set(rankedNeighborhoodCandidates.slice(neighborhoodEvidenceLimit));
  const neighborhoodSelection: SpecialistNeighborhoodSelectionSummary = Object.freeze({
    selectedCount: selectedNeighborhoodIds.length,
    totalCandidateCount: rankedNeighborhoodCandidates.length,
    omittedCount: Math.max(0, rankedNeighborhoodCandidates.length - selectedNeighborhoodIds.length)
  });
  const neighborhood: Array<{
    readonly evidenceId: string;
    readonly result: Awaited<ReturnType<typeof tools.helix_traverse_neighborhood>>;
  }> = [];
  if (sourced && selectedNeighborhoodIds.length > 0) {
    const waveSize = 8;
    for (let offset = 0; offset < selectedNeighborhoodIds.length; offset += waveSize) {
      const wave = selectedNeighborhoodIds.slice(offset, offset + waveSize);
      const waveResults = await Promise.all(wave.map(async (evidenceId) => {
        const result = await tools.helix_traverse_neighborhood({
          start: { label: "Document", stableKey: `doc:${evidenceId}` },
          hops: [{ direction: "out", edge: "HAS_PASSAGE", toLabel: "Passage" },
            { direction: "in", edge: "CITES", toLabel: "Date" }],
          limit: 8
        });
        return { evidenceId, result };
      }));
      neighborhood.push(...waveResults);
    }
  }
  for (const { evidenceId, result } of neighborhood) {
    if (result.truncated) boundedDateEvidenceIds.add(evidenceId);
  }
  const selected = new Map(input.evidence.map(binding => [binding.evidenceId, binding.contentHash]));
  const findings = new Map<string, { messages: Set<string>; sourceEventIds: Set<string>; missingGroundedDate: boolean;
    documentaryGaps: Set<string> }>();
  const record = (evidenceId: string, contentHash: ContentHash, finding: string, sourceEventIds: readonly string[], missingGroundedDate = false) => {
    if (!evidenceIdSet.has(evidenceId) || selected.get(evidenceId) !== contentHash)
      throw new Error("Specialist graph result is outside its exact evidence scope.");
    const values = findings.get(evidenceId) ?? { messages: new Set<string>(), sourceEventIds: new Set<string>(),
      missingGroundedDate: false, documentaryGaps: new Set<string>() };
    values.messages.add(finding);
    for (const id of sourceEventIds) values.sourceEventIds.add(id);
    values.missingGroundedDate ||= missingGroundedDate;
    findings.set(evidenceId, values);
  };
  for (const hit of bridges.hits) {
    const sources = hit.sources;
    const sourceEventIds = sources.flatMap(source => source.sourceEventIds);
    for (const source of sources) {
      if (withheldPassage(source.quote)) continue;
      record(source.evidenceId, source.contentHash, JSON.stringify({
        kind: hit.kind, value: source.value, agency: source.agency, locator: source.locator,
        quote: source.quote, evidenceId: source.evidenceId, contentHash: source.contentHash,
        sourceEventIds: source.sourceEventIds
      }), sourceEventIds);
    }
  }
  for (const review of bridges.reviews) {
    if (withheldPassage(review.left.quote) || withheldPassage(review.right.quote)) continue;
    const sourceEventIds = [...review.left.sourceEventIds, ...review.right.sourceEventIds];
    const cited = (source: typeof review.left) => ({
      agency: source.agency, evidenceId: source.evidenceId, contentHash: source.contentHash,
      locator: source.locator, quote: source.quote, sourceEventIds: source.sourceEventIds
    });
    const candidate = JSON.stringify({
      kind: "same_as_candidate", signal: review.signal, humanReviewRequired: true,
      left: cited(review.left), right: cited(review.right)
    });
    for (const source of [review.left, review.right])
      record(source.evidenceId, source.contentHash, candidate, sourceEventIds);
  }
  for (const gap of gaps?.gaps ?? []) {
    await scope.blobStore.get(gap.contentHash);
    record(gap.evidenceId, gap.contentHash, "The graph has no grounded date for this document; review the source before drawing conclusions.", [gap.sourceEventId], true);
  }
  let allowedPassages = passages.hits.filter(passage => !withheldPassage(passage.quote));
  if (restriction !== undefined && passages.truncated && allowedPassages.length < passages.hits.length) {
    const withheldCount = passages.hits.length - allowedPassages.length;
    const expanded = await tools.helix_search_passages({
      text: input.searchText,
      limit: Math.min(50, 8 + withheldCount * 2)
    });
    allowedPassages = expanded.hits.filter(passage => !withheldPassage(passage.quote)).slice(0, 8);
  }
  for (const passage of allowedPassages)
    record(passage.evidenceId, passage.contentHash, JSON.stringify(passage), passage.sourceEventIds);
  const dateRows = neighborhood.flatMap(({ result }) => result.layers[1] ?? []);
  const dates: MountedSpecialistGraphContext["dates"][number][] = [];
  const incompleteDateEvidenceIds = new Set<string>();
  const eventsById = new Map(events.map(event => [event.id, event]));
  const times = new Map<string, {
    readonly assertionId: string;
    readonly kind: "occurred" | "published";
    readonly proposalEventId: string;
    readonly acceptedEventId: string;
    readonly time: NonNullable<Extract<KnowledgeEvent, { type: "knowledge.proposed" }>["payload"]["occurredTime"]>;
    start?: MountedSpecialistGraphContext["dates"][number]["sources"][number];
    end?: MountedSpecialistGraphContext["dates"][number]["sources"][number];
  }>();
  for (const row of dateRows) {
    const { evidenceId, contentHash, sourceEventIds } = row.citation;
    const { date, role } = row.properties;
    const proposal = sourceEventIds.map(id => eventsById.get(id)).find(event => event?.type === "knowledge.proposed");
    if (!evidenceId || !contentHash || typeof date !== "string" || typeof role !== "string" || !row.quote ||
        withheldPassage(row.quote) || proposal?.type !== "knowledge.proposed") continue;
    const { assertionId, occurredTime, publicationTime } = proposal.payload;
    record(evidenceId, contentHash, JSON.stringify(row), sourceEventIds);
    const source = {
      evidenceId,
      contentHash,
      quote: row.quote,
      ...(row.citation.locator === undefined ? {} : { locator: row.citation.locator })
    };
    if (role === "fact") {
      dates.push({ stableKey: row.stableKey, date, assertionId, sources: [source], uncertain: false });
      continue;
    }
    const match = /^(occurred|published)-(start|end)$/.exec(role);
    if (!match) continue;
    const kind = match[1] === "occurred" ? "occurred" : "published";
    const time = kind === "occurred" ? occurredTime : publicationTime;
    const endpoint = match[2] === "start" ? "start" : "end";
    const prefix = `date:${assertionId}:${kind}-`;
    if (!time || time[endpoint] !== date || row.stableKey !== `${prefix}${endpoint}`) continue;
    const accepted = sourceEventIds.map(id => eventsById.get(id)).find(event =>
      event?.type === "knowledge.reviewed" && event.context.actor.kind === "human" &&
      event.payload.action === "accept" && event.payload.proposalEventId === proposal.id &&
      event.payload.assertionId === assertionId);
    if (!accepted) continue;
    const key = `${prefix}start`;
    const group = times.get(key) ?? { assertionId, time, kind, proposalEventId: proposal.id, acceptedEventId: accepted.id };
    group[endpoint] ??= source;
    times.set(key, group);
  }
  for (const [stableKey, { assertionId, time, start, end, kind, proposalEventId, acceptedEventId }] of times) {
    if (!start || (time.end !== undefined && !end) || !knowledgeTimeSchema.safeParse(time).success) {
      if (start) incompleteDateEvidenceIds.add(start.evidenceId);
      if (end) incompleteDateEvidenceIds.add(end.evidenceId);
      continue;
    }
    dates.push({
      stableKey, date: time.start, assertionId, uncertain: time.uncertain,
      sources: end && end.evidenceId !== start.evidenceId ? [start, end] : [start],
      ...(time.end !== undefined && end ? {
        rangeEnd: time.end,
        ...(end.evidenceId === start.evidenceId && end.quote !== start.quote ? {
          rangeEndQuote: end.quote,
          ...(end.locator === undefined ? {} : { rangeEndLocator: end.locator })
        } : {}),
        rangeEndpointRefs: { start: start.evidenceId, end: end.evidenceId, kind, proposalEventId, acceptedEventId }
      } : {})
    });
  }
  for (const { kind, result } of documentary) {
    for (const gap of result.gaps) {
      if ("quote" in gap && typeof gap.quote === "string" && withheldPassage(gap.quote)) continue;
      record(gap.evidenceId, gap.contentHash, JSON.stringify({ kind, ...gap }),
        "sourceEventIds" in gap ? gap.sourceEventIds as readonly string[] : [gap.sourceEventId]);
      findings.get(gap.evidenceId)!.documentaryGaps.add(kind);
    }
  }
  for (const comparison of comparisons) {
    const description = { kind: "tabular-comparison", sheet: comparison.sheet, headerRow: comparison.headerRow,
      priorSheet: comparison.priorSheet, priorHeaderRow: comparison.priorHeaderRow, before: comparison.before,
      after: comparison.after, added: comparison.added.length, removed: comparison.removed.length,
      changed: comparison.changed.length, totalAdded: comparison.totalAdded, totalRemoved: comparison.totalRemoved,
      totalChanged: comparison.totalChanged, sampled: comparison.sampled, truncated: comparison.truncated };
    for (const source of [comparison.before, comparison.after])
      record(source.evidenceId, source.contentHash, comparison.skippedReason ?? JSON.stringify(description),
        [...comparison.before.sourceEventIds, ...comparison.after.sourceEventIds]);
  }
  await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
  const promptCardLimit = Math.max(1, input.maxPromptFindings ?? SPECIALIST_PROMPT_EVIDENCE_CARD_LIMIT);
  const totalEvidenceCount = evidenceIds.length;
  const omittedEvidenceCount = Math.max(0, totalEvidenceCount - Math.min(totalEvidenceCount, promptCardLimit));
  const totalFindingCount = findings.size;
  const rankedFindingEntries = [...findings.entries()].sort(([leftId, left], [rightId, right]) => {
    const leftScore = (relevanceScores.get(leftId) ?? 0) + left.messages.size + left.documentaryGaps.size * 2 +
      (left.missingGroundedDate ? 1 : 0);
    const rightScore = (relevanceScores.get(rightId) ?? 0) + right.messages.size + right.documentaryGaps.size * 2 +
      (right.missingGroundedDate ? 1 : 0);
    return rightScore - leftScore || leftId.localeCompare(rightId);
  });
  const keptFindingEntries = rankedFindingEntries.slice(0, promptCardLimit);
  const omittedFindingCount = Math.max(0, totalFindingCount - keptFindingEntries.length);
  return {
    assertCurrent,
    dates,
    incompleteDateEvidenceIds,
    boundedDateEvidenceIds,
    comparisons,
    conflictSeedQueries,
    passageHitCount: allowedPassages.length,
    totalEvidenceCount,
    omittedEvidenceCount,
    totalFindingCount,
    omittedFindingCount,
    neighborhoodSelection,
    findings: new Map(keptFindingEntries.map(([id, finding]) => [id, Object.freeze({
      narrative: [...finding.messages].sort().join(" "),
      sourceEventIds: Object.freeze([...finding.sourceEventIds].sort()),
      missingGroundedDate: finding.missingGroundedDate,
      ...(finding.documentaryGaps.size ? { documentaryGaps: [...finding.documentaryGaps].sort() } : {})
    })]))
  };
}
