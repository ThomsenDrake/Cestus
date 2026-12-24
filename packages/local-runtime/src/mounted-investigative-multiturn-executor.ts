import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Predicate, readBatch } from "@helix-db/helix-db";
import {
  HELIX_MAX_FILTER_POINT_READS,
  readIncidentEdgesByPointIds,
  readNodesByPointIds,
  storedNodesFromReadRows,
  type ContentHash,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { containsCredentialShapedEvidenceText } from "../../ontology/src/credential-text.js";
import { extractionMediaType, type EvidenceLocator, type ExtractionArtifact } from "../../ontology/src/extraction-contracts.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import {
  canonicalHubDisplayValue,
  extractIdentifierHubsFromTableCells,
  extractIdentifierHubsFromText,
  identifierHubKinds,
  identifierHubLabel,
  identifierHubStableKey,
  linkedToHubEdgeLabel,
  normalizeIdentifierHubValue,
  type IdentifierHubKind
} from "../../ontology/src/helix-bridge.js";
import {
  findInvestigativeConnectionPaths,
  type ConnectionSeedRef,
  type ConnectionTargetHubFilter,
  type InvestigativeConnectionPath
} from "../../ontology/src/helix-connection-paths.js";
import { resolveLocalEmbeddingProviderFromEnv } from "../../ontology/src/helix-embeddings.js";
import {
  beginInvestigativeReadSnapshot,
  searchInvestigativePassagesBatch,
  verifyInvestigativeReadSnapshot,
  type InvestigativeReadScope
} from "../../ontology/src/helix-investigation.js";
import { helixPassageStableKey } from "../../ontology/src/helix-knowledge-replay.js";
import { projectIngestionProducers } from "../../ontology/src/ingestion-producer.js";
import {
  TABULAR_COMPARISON_MAX_INDEXED_ROWS,
  diffTabularSnapshotsBounded,
  tabularSheetFromArtifact,
  type TabularRow,
  type TabularRowChunk,
  type TabularSheet
} from "../../ontology/src/knowledge-table.js";
import { modelInputRestrictedEvidenceIds } from "../../ontology/src/model-input-restriction.js";
import {
  MAX_INVESTIGATIVE_CONNECTION_HOPS,
  MAX_INVESTIGATIVE_CONNECTION_PATHS,
  MAX_INVESTIGATIVE_PASSAGE_SEARCH_LIMIT,
  MAX_INVESTIGATIVE_PASSAGE_TEXT_CHARACTERS,
  MAX_INVESTIGATIVE_TABULAR_ROWS,
  sanitizeMultiDocHubHints,
  type InvestigativeConnectionPathSummary,
  type InvestigativeConnectionPathsQuery,
  type InvestigativeConnectionPathsResult,
  type InvestigativeFollowUpPassage,
  type InvestigativeMultiDocHubHint,
  type InvestigativeMultiTurnQueryExecutor,
  type InvestigativeQueryExecutionContext,
  type InvestigativeSearchPassagesQuery,
  type InvestigativeSearchPassagesResult,
  type InvestigativeTabularCellSummary,
  type InvestigativeTabularDiffSummary,
  type InvestigativeTabularLookupQuery,
  type InvestigativeTabularLookupResult,
  type InvestigativeTabularRowSummary
} from "../../agent/src/investigative-multiturn-contracts.js";
import { resolveProducerAgencyByEvidence } from "../../agent/src/investigative-specialist-tools.js";
import { isAgentSecretSafeText } from "../../agent/src/secret-safety.js";
import {
  mountedModelInputRestriction,
  type MountedModelInputRestriction,
  type MountedModelInputRestrictionCache
} from "./mounted-model-input-restriction.js";
import type { LocalRuntimeHandle } from "./runtime-factory.js";
import {
  assertMountedCorpusSnapshotCurrent,
  type MountedSpecialistGraph
} from "./specialist-graph-context.js";

export interface MountedMultiTurnEvidenceBinding {
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly ingestionEventId: string;
}

export interface CreateMountedInvestigativeMultiTurnExecutorInput {
  readonly handle: LocalRuntimeHandle;
  readonly graph: MountedSpecialistGraph | undefined;
  readonly evidence: readonly MountedMultiTurnEvidenceBinding[];
  readonly preparedEvents: readonly KnowledgeEvent[];
  readonly restrictionCache: MountedModelInputRestrictionCache;
  readonly revalidateAuthority: () => Promise<void>;
  readonly readSourceArtifact: (contentHash: ContentHash) => Promise<Buffer>;
  readonly assertTaskRunning: () => Promise<readonly KnowledgeEvent[]>;
  readonly onBeforeTurn?: (() => Promise<void>) | undefined;
  readonly onFollowUpPassagesOffered?: ((passages: readonly InvestigativeFollowUpPassage[]) => void) | undefined;
}

interface LiveQueryState {
  readonly events: readonly KnowledgeEvent[];
  readonly governance: ReturnType<typeof buildGovernanceProjection>;
  readonly restriction: MountedModelInputRestriction;
  readonly eligibleEvidenceIds: readonly string[];
  readonly eligibleEvidenceIdSet: ReadonlySet<string>;
  readonly selectedHashByEvidence: ReadonlyMap<string, ContentHash>;
  readonly producerAgencyByEvidence: ReadonlyMap<string, string>;
  readonly derivativeRoot: string | undefined;
}

interface LatestExtractionRef {
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly outputHash: ContentHash;
}

const MAX_SCANNED_HUB_NODES = 256;

export function createMountedInvestigativeMultiTurnExecutor(
  input: CreateMountedInvestigativeMultiTurnExecutorInput
): InvestigativeMultiTurnQueryExecutor {
  const selectedHashByEvidence = new Map<string, ContentHash>(
    input.evidence.map((binding) => [binding.evidenceId, binding.contentHash])
  );

  const prepareLiveQueryState = async (): Promise<LiveQueryState> => {
    await input.revalidateAuthority();
    await input.onBeforeTurn?.();
    const liveEvents = await input.assertTaskRunning();
    const workspace = input.handle.mountedWorkspace;
    if (input.graph !== undefined && workspace !== undefined) {
      await assertMountedCorpusSnapshotCurrent({
        graph: input.graph,
        workspaceId: workspace.workspaceId,
        preparedEvents: input.preparedEvents,
        currentEvents: liveEvents
      });
    }
    const governance = buildGovernanceProjection(liveEvents);
    const restriction = await mountedModelInputRestriction({
      events: liveEvents,
      evidenceIds: input.evidence.map((binding) => binding.evidenceId),
      derivativeRoot: workspace?.paths.derivativeRoot,
      revalidate: input.revalidateAuthority,
      cache: input.restrictionCache
    });
    const restrictedIds = modelInputRestrictedEvidenceIds(liveEvents);
    const eligibleEvidenceIds: string[] = [];
    const seen = new Set<string>();
    for (const binding of input.evidence) {
      if (seen.has(binding.evidenceId)) continue;
      if (restriction.isWithheldEvidence(binding.evidenceId) || restrictedIds.has(binding.evidenceId)) {
        continue;
      }
      seen.add(binding.evidenceId);
      eligibleEvidenceIds.push(binding.evidenceId);
    }
    return Object.freeze({
      events: liveEvents,
      governance,
      restriction,
      eligibleEvidenceIds: Object.freeze(eligibleEvidenceIds),
      eligibleEvidenceIdSet: new Set(eligibleEvidenceIds),
      selectedHashByEvidence,
      producerAgencyByEvidence: resolveProducerAgencyByEvidence(liveEvents, selectedHashByEvidence),
      derivativeRoot: workspace?.paths.derivativeRoot
    });
  };

  const buildReadScope = (
    state: LiveQueryState,
    scopedEvidenceIds: readonly string[]
  ): InvestigativeReadScope => {
    const workspace = input.handle.mountedWorkspace;
    if (input.graph === undefined || workspace === undefined) {
      throw new Error("Specialist graph requires a mounted workspace.");
    }
    const derivativeBlobStore = new FileBlobStore(workspace.paths.derivativeRoot);
    const embeddingProvider = input.graph.embeddingProvider ?? resolveLocalEmbeddingProviderFromEnv(process.env);
    return {
      client: input.graph.client,
      databaseName: input.graph.databaseName ?? workspace.workspaceId,
      workspaceId: workspace.workspaceId,
      readEvents: () => input.handle.ledger.readAll(),
      blobStore: { get: input.readSourceArtifact },
      derivativeStore: { get: (contentHash) => derivativeBlobStore.get(contentHash) },
      evidenceIds: [...scopedEvidenceIds],
      allowAgentLedgerTail: true,
      extractionCache: input.restrictionCache.verifiedExtractions,
      ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
      skipCredentialShapedExtractions: true,
      includeRedactionRequiredEvidence: true,
      authorizeLocalRead: async (current) => {
        await input.revalidateAuthority();
        if (current.length !== state.events.length || current.at(-1)?.id !== state.events.at(-1)?.id) {
          throw new Error("Specialist graph source revision changed.");
        }
      }
    };
  };

  const searchPassages = async (
    query: InvestigativeSearchPassagesQuery,
    context: InvestigativeQueryExecutionContext
  ): Promise<InvestigativeSearchPassagesResult> => {
    const state = await prepareLiveQueryState();
    const limit = Math.min(
      MAX_INVESTIGATIVE_PASSAGE_SEARCH_LIMIT,
      Math.max(1, query.limit ?? 6),
      Math.max(1, context.remainingPassageBudget)
    );
    let omittedCount = 0;
    let targetEvidenceIds = [...state.eligibleEvidenceIds];

    if (query.evidenceIds !== undefined) {
      const filtered: string[] = [];
      for (const evidenceId of query.evidenceIds) {
        if (state.eligibleEvidenceIdSet.has(evidenceId)) {
          filtered.push(evidenceId);
        } else {
          omittedCount += 1;
        }
      }
      targetEvidenceIds = filtered;
    }

    if (query.agency !== undefined) {
      const agencyNeedle = normalizeAgencyLookup(query.agency);
      const producers = projectIngestionProducers(state.events);
      const agencyNameById = new Map<string, string>();
      for (const { producer } of producers.agencies.values()) {
        agencyNameById.set(producer.agencyId, producer.name);
      }
      targetEvidenceIds = targetEvidenceIds.filter((evidenceId) => {
        const agencyKey = state.producerAgencyByEvidence.get(evidenceId);
        if (agencyKey === undefined) return false;
        const resolvedName = agencyNameById.get(agencyKey);
        return (
          normalizeAgencyLookup(agencyKey).includes(agencyNeedle) ||
          (resolvedName !== undefined && normalizeAgencyLookup(resolvedName).includes(agencyNeedle))
        );
      });
    }

    if (input.graph === undefined || input.handle.mountedWorkspace === undefined) {
      return Object.freeze({
        kind: "search_passages" as const,
        query: query.query,
        retrievalMode: "unavailable" as const,
        passages: Object.freeze([]),
        omittedCount,
        note: "Mounted Helix passage index is unavailable."
      });
    }
    if (targetEvidenceIds.length === 0 || context.remainingPassageBudget <= 0) {
      return Object.freeze({
        kind: "search_passages" as const,
        query: query.query,
        retrievalMode: "bm25" as const,
        passages: Object.freeze([]),
        omittedCount,
        note: targetEvidenceIds.length === 0 ? "No eligible in-scope evidence matched the requested filter." : undefined
      });
    }

    const baseScope = buildReadScope(state, targetEvidenceIds);
    const readSnapshot = await beginInvestigativeReadSnapshot(baseScope, {
      extractionCache: input.restrictionCache.verifiedExtractions,
      precomputedEvents: state.events,
      precomputedGovernance: state.governance
    });
    const readScope: InvestigativeReadScope = { ...baseScope, readSnapshot };
    const fetchLimit = Math.min(50, limit * 3 + Math.min(20, context.alreadyOfferedPassageIds.size));
    const [batchResult] = await searchInvestigativePassagesBatch(readScope, [{
      text: query.query.slice(0, 500),
      limit: fetchLimit
    }]);
    await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);

    const targetSet = new Set(targetEvidenceIds);
    const passages: InvestigativeFollowUpPassage[] = [];
    const seenInQuery = new Set<string>();
    let usedBytes = 0;
    let sawHybrid = false;

    for (const hit of batchResult?.hits ?? []) {
      if (passages.length >= limit) break;
      if (!targetSet.has(hit.evidenceId) || state.selectedHashByEvidence.get(hit.evidenceId) !== hit.contentHash) {
        omittedCount += 1;
        continue;
      }
      if (context.alreadyOfferedPassageIds.has(hit.passageId) || seenInQuery.has(hit.passageId)) {
        continue;
      }
      if (!isPassageCleanForModelInput(hit.quote, hit.passageId, hit.evidenceId, state.restriction)) {
        omittedCount += 1;
        continue;
      }
      const locator = safeLocatorString(hit.locator);
      const agency = safeAgencyLabel(state.producerAgencyByEvidence.get(hit.evidenceId), state.restriction);
      const retrievalMode: "hybrid-rrf" | "bm25" = hit.retrieval === "hybrid" ? "hybrid-rrf" : "bm25";
      if (retrievalMode === "hybrid-rrf") sawHybrid = true;
      const passageIndex = parsePassageIndexFromId(hit.passageId);
      const candidate: InvestigativeFollowUpPassage = Object.freeze({
        passageId: hit.passageId,
        evidenceId: hit.evidenceId,
        contentHash: hit.contentHash,
        ...(passageIndex === undefined ? {} : { passageIndex }),
        ...(locator === undefined ? {} : { locator }),
        ...(agency === undefined ? {} : { agency }),
        matchedBy: Object.freeze(["bm25"] as const),
        retrievalMode,
        textSha256: sha256Text(hit.quote),
        text: hit.quote
      });
      const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
      if (usedBytes + candidateBytes > context.remainingByteBudget) {
        omittedCount += 1;
        continue;
      }
      usedBytes += candidateBytes;
      seenInQuery.add(hit.passageId);
      passages.push(candidate);
    }

    return Object.freeze({
      kind: "search_passages" as const,
      query: query.query,
      retrievalMode: sawHybrid ? "hybrid-rrf" : "bm25",
      passages: Object.freeze(passages),
      omittedCount
    });
  };

  const connectionPaths = async (
    query: InvestigativeConnectionPathsQuery,
    context: InvestigativeQueryExecutionContext
  ): Promise<InvestigativeConnectionPathsResult> => {
    const state = await prepareLiveQueryState();
    if (input.graph === undefined || input.handle.mountedWorkspace === undefined) {
      return Object.freeze({
        kind: "connection_paths" as const,
        paths: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "Mounted Helix graph is unavailable."
      });
    }
    if (state.eligibleEvidenceIds.length === 0) {
      return Object.freeze({
        kind: "connection_paths" as const,
        paths: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "No eligible in-scope evidence is available for connection path lookup."
      });
    }

    const baseScope = buildReadScope(state, state.eligibleEvidenceIds);
    const readSnapshot = await beginInvestigativeReadSnapshot(baseScope, {
      extractionCache: input.restrictionCache.verifiedExtractions,
      precomputedEvents: state.events,
      precomputedGovernance: state.governance
    });
    const readScope: InvestigativeReadScope = { ...baseScope, readSnapshot };

    if (!readSnapshot.hasIdentifierHubs) {
      await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
      return Object.freeze({
        kind: "connection_paths" as const,
        paths: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "Identifier hubs are not indexed on the current Helix snapshot."
      });
    }

    const hubs = await loadScopedIdentifierHubs(
      readScope,
      state.eligibleEvidenceIds,
      state.selectedHashByEvidence
    );
    const sourceSeeds = resolveConnectionSeedCandidates(query.sourceHubKey, query.sourceQuery, hubs, state.events, state.producerAgencyByEvidence);
    if (sourceSeeds.length === 0) {
      await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
      return Object.freeze({
        kind: "connection_paths" as const,
        paths: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "No matching source identifier hub was found in the mounted snapshot."
      });
    }

    const resolvedTargets = resolveConnectionTargets(query, hubs, state.events, state.producerAgencyByEvidence);
    if (resolvedTargets.target === undefined && (resolvedTargets.targetHubs === undefined || resolvedTargets.targetHubs.length === 0)) {
      await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
      return Object.freeze({
        kind: "connection_paths" as const,
        paths: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "No matching target identifier hubs were found in the mounted snapshot."
      });
    }

    const maxHops = Math.min(
      MAX_INVESTIGATIVE_CONNECTION_HOPS,
      Math.max(1, query.maxHops ?? MAX_INVESTIGATIVE_CONNECTION_HOPS)
    );
    const maxPaths = Math.min(MAX_INVESTIGATIVE_CONNECTION_PATHS, Math.max(1, query.maxPaths ?? 5));

    const collectedRawPaths: InvestigativeConnectionPath[] = [];
    const seenRawPathIds = new Set<string>();
    let rawOmittedCount = 0;
    let hadSuccessfulLookup = false;
    for (const sourceSeed of sourceSeeds) {
      if (collectedRawPaths.length >= maxPaths) break;
      try {
        const candidateResult = await findInvestigativeConnectionPaths(readScope, {
          source: sourceSeed,
          ...(resolvedTargets.target === undefined ? {} : { target: resolvedTargets.target }),
          ...(resolvedTargets.targetHubs === undefined ? {} : { targetHubs: resolvedTargets.targetHubs }),
          maxHops,
          limit: maxPaths - collectedRawPaths.length
        });
        hadSuccessfulLookup = true;
        rawOmittedCount += candidateResult.omittedCount;
        for (const path of candidateResult.paths) {
          if (seenRawPathIds.has(path.pathId)) continue;
          seenRawPathIds.add(path.pathId);
          collectedRawPaths.push(path);
          if (collectedRawPaths.length >= maxPaths) break;
        }
      } catch {
        continue;
      }
    }
    if (!hadSuccessfulLookup) {
      await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
      return Object.freeze({
        kind: "connection_paths" as const,
        paths: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "Connection path lookup could not resolve the requested hub endpoints."
      });
    }
    const rawResult = { paths: collectedRawPaths, omittedCount: rawOmittedCount };

    await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);

    const latestExtractions = indexLatestExtractions(state.events);
    const derivativeStore = state.derivativeRoot === undefined ? undefined : new FileBlobStore(state.derivativeRoot);
    const safePaths: InvestigativeConnectionPathSummary[] = [];
    const linkedPassages: InvestigativeFollowUpPassage[] = [];
    const seenPassages = new Set<string>();
    let omittedCount = rawResult.omittedCount;
    let usedPassageBytes = 0;

    for (const path of rawResult.paths) {
      const checked = sanitizeConnectionPath(path, state);
      if (checked === undefined) {
        omittedCount += 1;
        continue;
      }
      safePaths.push(checked);

      if (derivativeStore === undefined || linkedPassages.length >= context.remainingPassageBudget) continue;
      for (const ref of path.evidenceRefs) {
        if (linkedPassages.length >= context.remainingPassageBudget) break;
        if (!state.eligibleEvidenceIdSet.has(ref.evidenceId)) continue;
        const extractionRef = latestExtractions.get(ref.evidenceId);
        if (extractionRef === undefined) continue;
        const loaded = await loadVerifiedExtraction(derivativeStore, extractionRef.outputHash, input.restrictionCache);
        if (loaded === undefined || loaded.textHasCredential || state.restriction.isWithheldDocumentText(loaded.artifact.text)) {
          omittedCount += 1;
          continue;
        }
        const matchedIndex = findBestMatchingPassageIndex(loaded.artifact, ref.locator, state.restriction, {
          evidenceId: ref.evidenceId,
          extractionId: extractionRef.extractionId,
          alreadyOfferedPassageIds: context.alreadyOfferedPassageIds,
          seenPassages,
          preferredHubKeys: checked.hubKeys
        });
        if (matchedIndex === undefined) continue;
        const rawPassage = loaded.artifact.passages[matchedIndex]!;
        const passageId = helixPassageStableKey(ref.evidenceId, extractionRef.extractionId, matchedIndex);
        if (context.alreadyOfferedPassageIds.has(passageId) || seenPassages.has(passageId)) continue;
        if (!isPassageCleanForModelInput(rawPassage.text, passageId, ref.evidenceId, state.restriction)) {
          omittedCount += 1;
          continue;
        }
        const locator = safeLocatorString(rawPassage.locator);
        const agency = safeAgencyLabel(state.producerAgencyByEvidence.get(ref.evidenceId), state.restriction);
        const candidate: InvestigativeFollowUpPassage = Object.freeze({
          passageId,
          evidenceId: ref.evidenceId,
          contentHash: ref.contentHash,
          passageIndex: matchedIndex,
          ...(locator === undefined ? {} : { locator }),
          ...(agency === undefined ? {} : { agency }),
          matchedBy: Object.freeze(["exact"] as const),
          retrievalMode: "connection-path" as const,
          textSha256: sha256Text(rawPassage.text),
          text: rawPassage.text
        });
        const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
        if (usedPassageBytes + candidateBytes > context.remainingByteBudget) {
          omittedCount += 1;
          continue;
        }
        usedPassageBytes += candidateBytes;
        seenPassages.add(passageId);
        linkedPassages.push(candidate);
      }
    }

    return Object.freeze({
      kind: "connection_paths" as const,
      paths: Object.freeze(safePaths),
      passages: Object.freeze(linkedPassages),
      omittedCount
    });
  };

  const tabularLookup = async (
    query: InvestigativeTabularLookupQuery,
    context: InvestigativeQueryExecutionContext
  ): Promise<InvestigativeTabularLookupResult> => {
    const state = await prepareLiveQueryState();
    const limit = Math.min(MAX_INVESTIGATIVE_TABULAR_ROWS, Math.max(1, query.limit ?? 8));
    if (state.derivativeRoot === undefined) {
      return Object.freeze({
        kind: "tabular_lookup" as const,
        rows: Object.freeze([]),
        passages: Object.freeze([]),
        omittedCount: 0,
        note: "Mounted derivative artifact store is unavailable."
      });
    }
    const derivativeStore = new FileBlobStore(state.derivativeRoot);
    const latestExtractions = indexLatestExtractions(state.events);
    let omittedCount = 0;
    const rows: InvestigativeTabularRowSummary[] = [];
    const passages: InvestigativeFollowUpPassage[] = [];
    const seenPassageIds = new Set<string>();
    let usedPassageBytes = 0;

    const tryRecordRowChunks = (
      evidenceId: string,
      extractionId: string,
      row: TabularRow,
      sheetName: string,
      headerRow: number,
      collectRowSummary: boolean,
      options?: {
        readonly filterByQuery?: boolean;
        readonly requiredColumns?: ReadonlySet<number>;
      }
    ): {
      readonly chunks: readonly { readonly passageId: string; readonly chunk: TabularRowChunk }[];
      readonly passageIdByColumn: ReadonlyMap<number, string>;
    } => {
      const contentHash = state.selectedHashByEvidence.get(evidenceId);
      if (contentHash === undefined) return { chunks: [], passageIdByColumn: new Map() };
      const allChunks = tabularRowChunks(row);
      const selectedChunks = allChunks.filter((chunk) => {
        if (options?.requiredColumns !== undefined && options.requiredColumns.size > 0) {
          return chunk.cells.some((cell) => options.requiredColumns!.has(cell.column));
        }
        if (options?.filterByQuery === true && (query.columnQuery !== undefined || query.valueQuery !== undefined)) {
          return chunkMatchesTabularFilters(chunk, query.columnQuery, query.valueQuery);
        }
        return true;
      });
      const agency = safeAgencyLabel(state.producerAgencyByEvidence.get(evidenceId), state.restriction);
      const recordedChunks: Array<{ readonly passageId: string; readonly chunk: TabularRowChunk }> = [];
      const passageIdByColumn = new Map<number, string>();

      for (const chunk of selectedChunks) {
        const passageId = helixPassageStableKey(evidenceId, extractionId, chunk.passageIndex);
        if (!isTabularChunkClean(chunk, passageId, evidenceId, state.restriction)) {
          omittedCount += 1;
          continue;
        }
        const locator = safeLocatorString(chunk.locator);
        const alreadyOffered = context.alreadyOfferedPassageIds.has(passageId) || seenPassageIds.has(passageId);
        let passageAvailable = alreadyOffered;
        if (!alreadyOffered && passages.length < context.remainingPassageBudget) {
          const candidate: InvestigativeFollowUpPassage = Object.freeze({
            passageId,
            evidenceId,
            contentHash,
            passageIndex: chunk.passageIndex,
            ...(locator === undefined ? {} : { locator }),
            ...(agency === undefined ? {} : { agency }),
            matchedBy: Object.freeze(["exact"] as const),
            retrievalMode: "tabular" as const,
            textSha256: sha256Text(chunk.text),
            text: chunk.text
          });
          const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
          if (usedPassageBytes + candidateBytes <= context.remainingByteBudget) {
            usedPassageBytes += candidateBytes;
            seenPassageIds.add(passageId);
            passages.push(candidate);
            passageAvailable = true;
          } else {
            omittedCount += 1;
          }
        }
        if (!passageAvailable) continue;
        recordedChunks.push({ passageId, chunk });
        for (const cell of chunk.cells) {
          if (!passageIdByColumn.has(cell.column)) {
            passageIdByColumn.set(cell.column, passageId);
          }
        }
        if (collectRowSummary && rows.length < limit) {
          rows.push(Object.freeze({
            evidenceId,
            contentHash,
            sheet: sheetName,
            headerRow,
            row: row.row,
            passageId,
            passageIndex: chunk.passageIndex,
            ...(locator === undefined ? {} : { locator }),
            ...(agency === undefined ? {} : { agency }),
            cells: Object.freeze(chunk.cells.map((cell) => Object.freeze({
              column: cell.column,
              header: cell.header,
              value: cell.value
            }))),
            quote: chunk.text
          }));
        }
      }
      return { chunks: recordedChunks, passageIdByColumn };
    };

    let diffSummary: InvestigativeTabularDiffSummary | undefined;
    if (query.compareEvidenceIds !== undefined) {
      const [beforeId, afterId] = query.compareEvidenceIds;
      if (!state.eligibleEvidenceIdSet.has(beforeId) || !state.eligibleEvidenceIdSet.has(afterId)) {
        omittedCount += 1;
        return Object.freeze({
          kind: "tabular_lookup" as const,
          rows: Object.freeze([]),
          passages: Object.freeze([]),
          omittedCount,
          note: "One or both requested comparison evidence IDs are out of scope or withheld by governance."
        });
      }
      const beforeRef = latestExtractions.get(beforeId);
      const afterRef = latestExtractions.get(afterId);
      if (beforeRef === undefined || afterRef === undefined) {
        return Object.freeze({
          kind: "tabular_lookup" as const,
          rows: Object.freeze([]),
          passages: Object.freeze([]),
          omittedCount,
          note: "Structured extraction artifacts were unavailable for one or both comparison documents."
        });
      }
      const [beforeLoaded, afterLoaded] = await Promise.all([
        loadVerifiedExtraction(derivativeStore, beforeRef.outputHash, input.restrictionCache),
        loadVerifiedExtraction(derivativeStore, afterRef.outputHash, input.restrictionCache)
      ]);
      if (
        beforeLoaded === undefined ||
        afterLoaded === undefined ||
        beforeLoaded.textHasCredential ||
        afterLoaded.textHasCredential ||
        state.restriction.isWithheldDocumentText(beforeLoaded.artifact.text) ||
        state.restriction.isWithheldDocumentText(afterLoaded.artifact.text)
      ) {
        omittedCount += 1;
        return Object.freeze({
          kind: "tabular_lookup" as const,
          rows: Object.freeze([]),
          passages: Object.freeze([]),
          omittedCount,
          note: "Comparison snapshots are withheld from model input by governance."
        });
      }
      const sheetPair = findComparableSheetPair(beforeLoaded.artifact, afterLoaded.artifact, query.sheet);
      if (sheetPair === undefined) {
        return Object.freeze({
          kind: "tabular_lookup" as const,
          rows: Object.freeze([]),
          passages: Object.freeze([]),
          omittedCount,
          note: "No compatible tabular sheet header pair was found across the compared documents."
        });
      }
      const keyColumns = resolveComparisonKeyColumns(state.events, beforeId, afterId, sheetPair.beforeSheet, sheetPair.afterSheet);
      if (keyColumns === undefined) {
        return Object.freeze({
          kind: "tabular_lookup" as const,
          rows: Object.freeze([]),
          passages: Object.freeze([]),
          omittedCount,
          note: "No unique key column was found to diff the compared snapshots."
        });
      }
      try {
        const hasFilter = query.columnQuery !== undefined || query.valueQuery !== undefined;
        const diffRetentionLimit = hasFilter
          ? Math.min(
              TABULAR_COMPARISON_MAX_INDEXED_ROWS,
              Math.max(limit, sheetPair.beforeSheet.rows.length, sheetPair.afterSheet.rows.length)
            )
          : limit;
        const diff = diffTabularSnapshotsBounded(
          sheetPair.beforeSheet,
          sheetPair.afterSheet,
          keyColumns,
          { limit: diffRetentionLimit }
        );
        const addedRows: InvestigativeTabularDiffSummary["addedRows"][number][] = [];
        const removedRows: InvestigativeTabularDiffSummary["removedRows"][number][] = [];
        const changedRows: InvestigativeTabularDiffSummary["changedRows"][number][] = [];
        let matchedAddedTotal = 0;
        let matchedRemovedTotal = 0;
        let matchedChangedTotal = 0;

        for (const item of diff.added) {
          if (!rowMatchesTabularFilters(item.row, query.columnQuery, query.valueQuery)) continue;
          matchedAddedTotal += 1;
          if (addedRows.length >= limit) continue;
          const res = tryRecordRowChunks(afterId, afterRef.extractionId, item.row, sheetPair.afterSheet.sheet, sheetPair.afterSheet.headerRow, true, { filterByQuery: true });
          for (const entry of res.chunks) {
            if (addedRows.length >= limit) break;
            addedRows.push(Object.freeze({
              key: item.key,
              row: item.row.row,
              passageId: entry.passageId,
              cells: Object.freeze(entry.chunk.cells.map((cell) => Object.freeze({ column: cell.column, header: cell.header, value: cell.value })))
            }));
          }
        }
        for (const item of diff.removed) {
          if (!rowMatchesTabularFilters(item.row, query.columnQuery, query.valueQuery)) continue;
          matchedRemovedTotal += 1;
          if (removedRows.length >= limit) continue;
          const res = tryRecordRowChunks(beforeId, beforeRef.extractionId, item.row, sheetPair.beforeSheet.sheet, sheetPair.beforeSheet.headerRow, true, { filterByQuery: true });
          for (const entry of res.chunks) {
            if (removedRows.length >= limit) break;
            removedRows.push(Object.freeze({
              key: item.key,
              row: item.row.row,
              passageId: entry.passageId,
              cells: Object.freeze(entry.chunk.cells.map((cell) => Object.freeze({ column: cell.column, header: cell.header, value: cell.value })))
            }));
          }
        }
        for (const item of diff.changed) {
          const matches =
            rowMatchesTabularFilters(item.before, query.columnQuery, query.valueQuery) ||
            rowMatchesTabularFilters(item.after, query.columnQuery, query.valueQuery);
          if (!matches) continue;
          matchedChangedTotal += 1;
          if (changedRows.length >= limit) continue;
          const relevantCols = new Set(item.cells.map((cell) => cell.column));
          const beforeRes = tryRecordRowChunks(beforeId, beforeRef.extractionId, item.before, sheetPair.beforeSheet.sheet, sheetPair.beforeSheet.headerRow, true, { requiredColumns: relevantCols });
          const afterRes = tryRecordRowChunks(afterId, afterRef.extractionId, item.after, sheetPair.afterSheet.sheet, sheetPair.afterSheet.headerRow, true, { requiredColumns: relevantCols });
          const groupedChanges = new Map<string, {
            readonly beforePassageId: string;
            readonly afterPassageId: string;
            readonly changes: Array<{ readonly column: number; readonly header: string; readonly before: string; readonly after: string }>;
          }>();
          for (const cell of item.cells) {
            const beforePassageId = beforeRes.passageIdByColumn.get(cell.column);
            const afterPassageId = afterRes.passageIdByColumn.get(cell.column);
            if (beforePassageId === undefined || afterPassageId === undefined) continue;
            const pairKey = `${beforePassageId}\0${afterPassageId}`;
            let group = groupedChanges.get(pairKey);
            if (group === undefined) {
              group = { beforePassageId, afterPassageId, changes: [] };
              groupedChanges.set(pairKey, group);
            }
            group.changes.push(Object.freeze({
              column: cell.column,
              header: cell.header,
              before: cell.before,
              after: cell.after
            }));
          }
          for (const group of groupedChanges.values()) {
            if (changedRows.length >= limit) break;
            changedRows.push(Object.freeze({
              key: item.key,
              beforeRow: item.before.row,
              afterRow: item.after.row,
              beforePassageId: group.beforePassageId,
              afterPassageId: group.afterPassageId,
              changes: Object.freeze(group.changes)
            }));
          }
        }

        diffSummary = Object.freeze({
          beforeEvidenceId: beforeId,
          afterEvidenceId: afterId,
          sheet: sheetPair.afterSheet.sheet,
          headerRow: sheetPair.afterSheet.headerRow,
          totalAdded: hasFilter ? matchedAddedTotal : diff.totalAdded,
          totalRemoved: hasFilter ? matchedRemovedTotal : diff.totalRemoved,
          totalChanged: hasFilter ? matchedChangedTotal : diff.totalChanged,
          sampled: diff.sampled,
          truncated: hasFilter
            ? diff.truncated || matchedAddedTotal > addedRows.length || matchedRemovedTotal > removedRows.length || matchedChangedTotal > changedRows.length
            : diff.truncated,
          addedRows: Object.freeze(addedRows),
          removedRows: Object.freeze(removedRows),
          changedRows: Object.freeze(changedRows)
        });
      } catch {
        return Object.freeze({
          kind: "tabular_lookup" as const,
          rows: Object.freeze([]),
          passages: Object.freeze([]),
          omittedCount,
          note: "Tabular snapshot diff could not be computed cleanly for the requested pair."
        });
      }
      return Object.freeze({
        kind: "tabular_lookup" as const,
        rows: Object.freeze(rows),
        ...(diffSummary === undefined ? {} : { diff: diffSummary }),
        passages: Object.freeze(passages),
        omittedCount
      });
    }

    let targetEvidenceIds = [...state.eligibleEvidenceIds];
    if (query.evidenceIds !== undefined) {
      const filtered: string[] = [];
      for (const evidenceId of query.evidenceIds) {
        if (state.eligibleEvidenceIdSet.has(evidenceId)) {
          filtered.push(evidenceId);
        } else {
          omittedCount += 1;
        }
      }
      targetEvidenceIds = filtered;
    }

    for (const evidenceId of targetEvidenceIds) {
      if (rows.length >= limit) break;
      const extractionRef = latestExtractions.get(evidenceId);
      if (extractionRef === undefined) continue;
      const loaded = await loadVerifiedExtraction(derivativeStore, extractionRef.outputHash, input.restrictionCache);
      if (loaded === undefined) continue;
      if (loaded.textHasCredential || state.restriction.isWithheldDocumentText(loaded.artifact.text)) {
        omittedCount += 1;
        continue;
      }
      const sheets = extractMatchingSheets(loaded.artifact, query.sheet);
      for (const sheet of sheets) {
        if (rows.length >= limit) break;
        for (const row of sheet.rows) {
          if (rows.length >= limit) break;
          if (!rowMatchesTabularFilters(row, query.columnQuery, query.valueQuery)) continue;
          tryRecordRowChunks(evidenceId, extractionRef.extractionId, row, sheet.sheet, sheet.headerRow, true, { filterByQuery: true });
        }
      }
    }

    return Object.freeze({
      kind: "tabular_lookup" as const,
      rows: Object.freeze(rows),
      passages: Object.freeze(passages),
      omittedCount
    });
  };

  const listMultiDocHubHints = async (): Promise<readonly InvestigativeMultiDocHubHint[]> => {
    const state = await prepareLiveQueryState();
    if (
      input.graph === undefined ||
      input.handle.mountedWorkspace === undefined ||
      state.eligibleEvidenceIds.length === 0
    ) {
      return Object.freeze([]);
    }
    const baseScope = buildReadScope(state, state.eligibleEvidenceIds);
    const readSnapshot = await beginInvestigativeReadSnapshot(baseScope, {
      extractionCache: input.restrictionCache.verifiedExtractions,
      precomputedEvents: state.events,
      precomputedGovernance: state.governance
    });
    const readScope: InvestigativeReadScope = { ...baseScope, readSnapshot };
    if (!readSnapshot.hasIdentifierHubs) {
      await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
      return Object.freeze([]);
    }
    const latestExtractions = indexLatestExtractions(state.events);
    const derivativeStore = state.derivativeRoot === undefined ? undefined : new FileBlobStore(state.derivativeRoot);
    const cleanEvidenceIds: string[] = [];
    for (const evidenceId of state.eligibleEvidenceIds) {
      const extractionRef = latestExtractions.get(evidenceId);
      if (extractionRef !== undefined) {
        if (derivativeStore === undefined) continue;
        const loaded = await loadVerifiedExtraction(derivativeStore, extractionRef.outputHash, input.restrictionCache);
        if (
          loaded === undefined ||
          loaded.textHasCredential ||
          state.restriction.isWithheldDocumentText(loaded.artifact.text)
        ) {
          continue;
        }
      }
      cleanEvidenceIds.push(evidenceId);
    }
    const scopedEntries = await loadScopedIdentifierHubEntries(
      readScope,
      cleanEvidenceIds,
      state.selectedHashByEvidence,
      { minDistinctDocuments: 2 }
    );
    await verifyInvestigativeReadSnapshot(baseScope, readSnapshot);
    const candidates: InvestigativeMultiDocHubHint[] = [];
    for (const { node, distinctDocumentCount } of scopedEntries) {
      if (distinctDocumentCount < 2) continue;
      if (
        node.label !== identifierHubLabel ||
        node.databaseName !== readScope.databaseName ||
        node.properties._db !== readScope.databaseName ||
        node.properties.derivedAdvisory !== true
      ) {
        continue;
      }
      const hubKind = node.properties.hubKind;
      const normalizedValue = node.properties.normalizedValue;
      if (
        typeof hubKind !== "string" ||
        !identifierHubKinds.includes(hubKind as IdentifierHubKind) ||
        typeof normalizedValue !== "string" ||
        normalizedValue.length === 0
      ) {
        continue;
      }
      const typedKind = hubKind as IdentifierHubKind;
      if (node.stableKey !== identifierHubStableKey(typedKind, normalizedValue)) {
        continue;
      }
      const rawDisplay = node.properties.displayValue;
      const displayValue =
        typeof rawDisplay === "string" && rawDisplay.trim().length > 0
          ? rawDisplay.trim()
          : canonicalHubDisplayValue(typedKind, normalizedValue);
      candidates.push({
        hubKey: node.stableKey,
        hubKind: typedKind,
        displayValue,
        distinctDocumentCount
      });
    }
    return sanitizeMultiDocHubHints(candidates, state.restriction.isWithheldPassage);
  };

  return Object.freeze({
    beforeTurn: async () => {
      await input.revalidateAuthority();
      await input.onBeforeTurn?.();
      await input.assertTaskRunning();
    },
    searchPassages,
    connectionPaths,
    tabularLookup,
    listMultiDocHubHints,
    ...(input.onFollowUpPassagesOffered === undefined
      ? {}
      : { onFollowUpPassagesOffered: input.onFollowUpPassagesOffered })
  });
}

function isPassageCleanForModelInput(
  text: string,
  passageId: string,
  evidenceId: string,
  restriction: MountedModelInputRestriction
): boolean {
  if (text.length === 0 || text.length > MAX_INVESTIGATIVE_PASSAGE_TEXT_CHARACTERS) return false;
  if (restriction.isWithheldEvidence(evidenceId)) return false;
  if (restriction.isWithheldPassage(text) || restriction.isWithheldDocumentText(text)) return false;
  if (containsCredentialShapedEvidenceText(text)) return false;
  if (!isAgentSecretSafeText(text) || !isAgentSecretSafeText(passageId)) return false;
  return true;
}

function tabularRowChunks(row: TabularRow): readonly TabularRowChunk[] {
  if (row.chunks !== undefined && row.chunks.length > 0) {
    return row.chunks;
  }
  return [{
    passageIndex: row.passageIndex,
    text: row.text,
    cells: row.cells,
    locator: row.locator
  }];
}

function isTabularChunkClean(
  chunk: TabularRowChunk,
  passageId: string,
  evidenceId: string,
  restriction: MountedModelInputRestriction
): boolean {
  if (!isPassageCleanForModelInput(chunk.text, passageId, evidenceId, restriction)) return false;
  for (const cell of chunk.cells) {
    if (
      restriction.isWithheldPassage(cell.header) ||
      restriction.isWithheldPassage(cell.value) ||
      containsCredentialShapedEvidenceText(cell.header) ||
      containsCredentialShapedEvidenceText(cell.value) ||
      !isAgentSecretSafeText(cell.header) ||
      !isAgentSecretSafeText(cell.value)
    ) {
      return false;
    }
  }
  return true;
}

function chunkMatchesTabularFilters(
  chunk: TabularRowChunk,
  columnQuery: string | undefined,
  valueQuery: string | undefined
): boolean {
  const colNeedle = columnQuery?.trim().toLowerCase();
  const valNeedle = valueQuery?.trim().toLowerCase();
  if (colNeedle === undefined && valNeedle === undefined) return true;
  if (colNeedle !== undefined && valNeedle !== undefined) {
    return chunk.cells.some(
      (cell) => cell.header.toLowerCase().includes(colNeedle) && cell.value.toLowerCase().includes(valNeedle)
    );
  }
  if (colNeedle !== undefined) {
    return chunk.cells.some((cell) => cell.header.toLowerCase().includes(colNeedle));
  }
  return (
    chunk.text.toLowerCase().includes(valNeedle!) ||
    chunk.cells.some((cell) => cell.value.toLowerCase().includes(valNeedle!))
  );
}

function safeLocatorString(locator: EvidenceLocator | undefined): string | undefined {
  if (locator === undefined) return undefined;
  const serialized = JSON.stringify(locator);
  if (serialized.length > 500 || !isAgentSecretSafeText(serialized) || containsCredentialShapedEvidenceText(serialized)) {
    return undefined;
  }
  return serialized;
}

function safeAgencyLabel(
  agency: string | undefined,
  restriction: MountedModelInputRestriction
): string | undefined {
  if (agency === undefined || agency.length === 0 || agency.length > 200) return undefined;
  if (
    restriction.isWithheldPassage(agency) ||
    containsCredentialShapedEvidenceText(agency) ||
    !isAgentSecretSafeText(agency)
  ) {
    return undefined;
  }
  return agency;
}

function parsePassageIndexFromId(passageId: string): number | undefined {
  const lastColon = passageId.lastIndexOf(":");
  if (lastColon < 0) return undefined;
  const tail = passageId.slice(lastColon + 1);
  if (!/^(?:0|[1-9][0-9]*)$/.test(tail)) return undefined;
  const parsed = Number(tail);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function normalizeAgencyLookup(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function indexLatestExtractions(events: readonly KnowledgeEvent[]): ReadonlyMap<string, LatestExtractionRef> {
  const terminal = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
  for (const event of events) {
    if (event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") {
      const key = `${event.payload.evidenceId}\0${event.payload.parseJobId}`;
      terminal.delete(key);
      if (event.type === "ingestion.parse.completed" && event.payload.outputMediaType === extractionMediaType) {
        terminal.set(key, event);
      }
    }
  }
  const byEvidence = new Map<string, LatestExtractionRef>();
  for (const event of terminal.values()) {
    byEvidence.set(event.payload.evidenceId, {
      evidenceId: event.payload.evidenceId,
      extractionId: event.payload.parseJobId,
      outputHash: event.payload.outputHash as ContentHash
    });
  }
  return byEvidence;
}

async function loadVerifiedExtraction(
  store: FileBlobStore,
  outputHash: ContentHash,
  cache: MountedModelInputRestrictionCache
): Promise<{ readonly artifact: ExtractionArtifact; readonly textHasCredential: boolean } | undefined> {
  try {
    const entry = await cache.verifiedExtractions.getExtraction(outputHash, (hash) => store.get(hash));
    return { artifact: entry.artifact, textHasCredential: entry.textHasCredential };
  } catch {
    return undefined;
  }
}

interface ScopedIdentifierHubEntry {
  readonly node: StoredHelixNode;
  readonly distinctDocumentCount: number;
}

async function loadScopedIdentifierHubEntries(
  scope: InvestigativeReadScope,
  eligibleEvidenceIds: readonly string[],
  selectedHashByEvidence?: ReadonlyMap<string, ContentHash>,
  options?: { readonly minDistinctDocuments?: number }
): Promise<readonly ScopedIdentifierHubEntry[]> {
  const graph = scope.readSnapshot?.graph;
  if (graph === undefined || eligibleEvidenceIds.length === 0) return [];
  const docEngineIds: string[] = [];
  const evidenceIdByDocEngineId = new Map<string, string>();
  const batchChunkSize = Math.max(1, Math.min(24, HELIX_MAX_FILTER_POINT_READS));
  const minDistinctDocuments = Math.max(1, options?.minDistinctDocuments ?? 1);
  try {
    for (let offset = 0; offset < eligibleEvidenceIds.length; offset += batchChunkSize) {
      const slice = eligibleEvidenceIds.slice(offset, offset + batchChunkSize);
      let batch = readBatch();
      const bindingNames: string[] = [];
      for (let idx = 0; idx < slice.length; idx += 1) {
        const name = `doc_${idx}`;
        bindingNames.push(name);
        batch = batch.varAs(
          name,
          graph.start("Document").where(Predicate.eq("stableKey", `doc:${slice[idx]!}`)).limit(1).valueMap()
        );
      }
      const result = await scope.client.executeRead<Record<string, unknown>>(batch.returning(bindingNames));
      for (let idx = 0; idx < bindingNames.length; idx += 1) {
        const name = bindingNames[idx]!;
        const evidenceId = slice[idx]!;
        const expectedHash = selectedHashByEvidence?.get(evidenceId);
        const nodes = storedNodesFromReadRows(result[name], scope.databaseName, "Document");
        for (const node of nodes) {
          if (node.engineId === undefined || evidenceIdByDocEngineId.has(node.engineId)) continue;
          if (node.stableKey !== `doc:${evidenceId}`) continue;
          if (expectedHash !== undefined && node.properties.contentHash !== expectedHash) continue;
          evidenceIdByDocEngineId.set(node.engineId, evidenceId);
          docEngineIds.push(node.engineId);
        }
      }
    }
    if (docEngineIds.length === 0) return [];
    const incidentEdges = await readIncidentEdgesByPointIds(scope.client, {
      databaseName: scope.databaseName,
      nodeEngineIds: docEngineIds,
      direction: "out",
      chunkSize: HELIX_MAX_FILTER_POINT_READS
    });
    const evidenceIdsByHubEngineId = new Map<string, Set<string>>();
    const edgeHubKindByEngineId = new Map<string, string>();
    const edgeHubKeyByEngineId = new Map<string, string>();
    for (const edge of incidentEdges) {
      if (edge.label !== linkedToHubEdgeLabel) continue;
      if (edge.toEngineId === undefined || edge.fromEngineId === undefined) continue;
      const evidenceId = evidenceIdByDocEngineId.get(edge.fromEngineId);
      if (evidenceId === undefined) continue;
      const expectedHash = selectedHashByEvidence?.get(evidenceId);
      if (
        expectedHash !== undefined &&
        edge.properties.contentHash !== undefined &&
        edge.properties.contentHash !== expectedHash
      ) {
        continue;
      }
      let docSet = evidenceIdsByHubEngineId.get(edge.toEngineId);
      if (docSet === undefined) {
        docSet = new Set<string>();
        evidenceIdsByHubEngineId.set(edge.toEngineId, docSet);
      }
      docSet.add(evidenceId);
      if (!edgeHubKindByEngineId.has(edge.toEngineId) && typeof edge.properties.hubKind === "string") {
        edgeHubKindByEngineId.set(edge.toEngineId, edge.properties.hubKind);
      }
      if (!edgeHubKeyByEngineId.has(edge.toEngineId)) {
        const edgeHubKey =
          typeof edge.properties.hubKey === "string" && edge.properties.hubKey.length > 0
            ? edge.properties.hubKey
            : edge.toStableKey;
        if (edgeHubKey !== undefined && edgeHubKey.length > 0) {
          edgeHubKeyByEngineId.set(edge.toEngineId, edgeHubKey);
        }
      }
    }
    const candidateHubEngineIds = [...evidenceIdsByHubEngineId.entries()]
      .filter(([, docSet]) => docSet.size >= minDistinctDocuments)
      .sort(([leftId, leftDocs], [rightId, rightDocs]) => {
        const leftAgencyRank = edgeHubKindByEngineId.get(leftId) === "agency" ? 1 : 0;
        const rightAgencyRank = edgeHubKindByEngineId.get(rightId) === "agency" ? 1 : 0;
        if (leftAgencyRank !== rightAgencyRank) return leftAgencyRank - rightAgencyRank;
        if (leftDocs.size !== rightDocs.size) return rightDocs.size - leftDocs.size;
        const leftKey = edgeHubKeyByEngineId.get(leftId);
        const rightKey = edgeHubKeyByEngineId.get(rightId);
        if (leftKey !== undefined && rightKey !== undefined && leftKey !== rightKey) {
          return leftKey.localeCompare(rightKey);
        }
        if (leftKey !== undefined && rightKey === undefined) return -1;
        if (leftKey === undefined && rightKey !== undefined) return 1;
        return leftId.localeCompare(rightId);
      })
      .slice(0, MAX_SCANNED_HUB_NODES)
      .map(([engineId]) => engineId);
    if (candidateHubEngineIds.length === 0) return [];
    const fetched = await readNodesByPointIds(scope.client, {
      databaseName: scope.databaseName,
      engineIds: candidateHubEngineIds,
      chunkSize: HELIX_MAX_FILTER_POINT_READS
    });
    return fetched
      .filter((node) => node.label === identifierHubLabel && node.databaseName === scope.databaseName && node.engineId !== undefined)
      .map((node) => ({
        node,
        distinctDocumentCount: evidenceIdsByHubEngineId.get(node.engineId!)?.size ?? 0
      }))
      .filter((entry) => entry.distinctDocumentCount >= minDistinctDocuments)
      .sort((a, b) => a.node.stableKey.localeCompare(b.node.stableKey));
  } catch {
    return [];
  }
}

async function loadScopedIdentifierHubs(
  scope: InvestigativeReadScope,
  eligibleEvidenceIds: readonly string[],
  selectedHashByEvidence?: ReadonlyMap<string, ContentHash>
): Promise<readonly StoredHelixNode[]> {
  const entries = await loadScopedIdentifierHubEntries(scope, eligibleEvidenceIds, selectedHashByEvidence);
  return entries.map((entry) => entry.node);
}

function parseExplicitHubSeed(rawKey: string): { readonly hubKind: IdentifierHubKind; readonly value: string } | undefined {
  const trimmed = rawKey.trim();
  const match = /^(?:hub:)?(contract|vendor|agency|facility|address|prr):(.+)$/i.exec(trimmed);
  if (match === null) return undefined;
  const hubKind = match[1]!.toLowerCase() as IdentifierHubKind;
  const value = match[2]!.trim();
  if (value.length === 0 || normalizeIdentifierHubValue(hubKind, value).length === 0) return undefined;
  return { hubKind, value };
}

function findMatchingHubNodes(
  rawQuery: string,
  hubs: readonly StoredHelixNode[],
  maxMatches: number
): readonly { readonly hubKind: IdentifierHubKind; readonly value: string }[] {
  const trimmed = rawQuery.trim();
  const exactScoped = hubs.find((node) => node.stableKey === trimmed);
  if (exactScoped !== undefined) {
    const hubKind = exactScoped.properties.hubKind;
    const normalizedValue = exactScoped.properties.normalizedValue;
    if (
      typeof hubKind === "string" &&
      identifierHubKinds.includes(hubKind as IdentifierHubKind) &&
      typeof normalizedValue === "string" &&
      normalizedValue.length > 0
    ) {
      return [{ hubKind: hubKind as IdentifierHubKind, value: normalizedValue }];
    }
  }
  const explicit = parseExplicitHubSeed(rawQuery);
  if (explicit !== undefined) return [explicit];
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return [];
  const scored: Array<{ readonly hubKind: IdentifierHubKind; readonly value: string; readonly stableKey: string; readonly score: number }> = [];
  for (const node of hubs) {
    const hubKind = node.properties.hubKind;
    const normalizedValue = node.properties.normalizedValue;
    const displayValue = node.properties.displayValue;
    if (typeof hubKind !== "string" || !identifierHubKinds.includes(hubKind as IdentifierHubKind)) continue;
    if (typeof normalizedValue !== "string" || normalizedValue.length === 0) continue;
    const candidateNormalized = normalizeIdentifierHubValue(hubKind as IdentifierHubKind, rawQuery);
    const displayLower = typeof displayValue === "string" ? displayValue.toLowerCase() : "";
    let score = 0;
    if (candidateNormalized.length > 0 && normalizedValue === candidateNormalized) score = 100;
    else if (node.stableKey.toLowerCase() === needle || displayLower === needle) score = 90;
    else if (candidateNormalized.length >= 3 && (normalizedValue.includes(candidateNormalized) || candidateNormalized.includes(normalizedValue))) score = 60;
    else if (displayLower.includes(needle) || (displayLower.length >= 3 && needle.includes(displayLower))) score = 40;
    if (score > 0) {
      scored.push({
        hubKind: hubKind as IdentifierHubKind,
        value: normalizedValue,
        stableKey: node.stableKey,
        score
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.stableKey.localeCompare(b.stableKey));
  return scored.slice(0, maxMatches).map(({ hubKind, value }) => ({ hubKind, value }));
}

function resolveConnectionSeedCandidates(
  sourceHubKey: string | undefined,
  sourceQuery: string | undefined,
  hubs: readonly StoredHelixNode[],
  events: readonly KnowledgeEvent[],
  producerAgencyByEvidence: ReadonlyMap<string, string>
): readonly ConnectionSeedRef[] {
  const candidates: ConnectionSeedRef[] = [];
  const seen = new Set<string>();
  const pushCandidate = (seed: ConnectionSeedRef) => {
    const key = JSON.stringify(seed);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(seed);
  };
  if (sourceHubKey !== undefined) {
    for (const parsed of findMatchingHubNodes(sourceHubKey, hubs, 4)) {
      pushCandidate({ kind: "hub", hubKind: parsed.hubKind, value: parsed.value });
    }
  }
  if (sourceQuery !== undefined) {
    for (const matchedHub of findMatchingHubNodes(sourceQuery, hubs, 4)) {
      pushCandidate({ kind: "hub", hubKind: matchedHub.hubKind, value: matchedHub.value });
    }
    const eligibleAgencyIds = new Set(producerAgencyByEvidence.values());
    const agencyNeedle = normalizeAgencyLookup(sourceQuery);
    for (const { producer } of projectIngestionProducers(events).agencies.values()) {
      if (!eligibleAgencyIds.has(producer.agencyId)) continue;
      if (
        normalizeAgencyLookup(producer.name).includes(agencyNeedle) ||
        normalizeAgencyLookup(producer.agencyId) === agencyNeedle
      ) {
        pushCandidate({ kind: "agency", producerAgencyId: producer.agencyId });
      }
    }
  }
  return candidates.slice(0, 4);
}

function resolveConnectionTargets(
  query: InvestigativeConnectionPathsQuery,
  hubs: readonly StoredHelixNode[],
  events: readonly KnowledgeEvent[],
  producerAgencyByEvidence: ReadonlyMap<string, string>
): {
  readonly target?: ConnectionSeedRef | undefined;
  readonly targetHubs?: readonly ConnectionTargetHubFilter[] | undefined;
} {
  const targetHubs: ConnectionTargetHubFilter[] = [];
  const seenHubFilter = new Set<string>();
  const pushHubFilter = (filter: ConnectionTargetHubFilter) => {
    const key = `${filter.hubKind}:${filter.value ?? "*"}`;
    if (seenHubFilter.has(key)) return;
    seenHubFilter.add(key);
    targetHubs.push(filter);
  };
  for (const key of query.targetHubKeys ?? []) {
    for (const parsed of findMatchingHubNodes(key, hubs, 4)) {
      pushHubFilter({ hubKind: parsed.hubKind, value: parsed.value });
    }
  }
  const orderedKinds = [...(query.targetHubKinds ?? [])].sort(
    (left, right) => (left === "agency" ? 1 : 0) - (right === "agency" ? 1 : 0)
  );
  for (const kind of orderedKinds) {
    pushHubFilter({ hubKind: kind });
  }
  if (query.targetQuery !== undefined) {
    for (const matchedHub of findMatchingHubNodes(query.targetQuery, hubs, 8)) {
      pushHubFilter({ hubKind: matchedHub.hubKind, value: matchedHub.value });
    }
  }
  if (targetHubs.length > 0) {
    return { targetHubs };
  }
  if (query.targetQuery !== undefined) {
    const targetSeeds = resolveConnectionSeedCandidates(undefined, query.targetQuery, hubs, events, producerAgencyByEvidence);
    if (targetSeeds.length > 0) {
      return { target: targetSeeds[0]! };
    }
  }
  return {};
}

function sanitizeConnectionPath(
  path: InvestigativeConnectionPath,
  state: LiveQueryState
): InvestigativeConnectionPathSummary | undefined {
  const evidenceIds = new Set<string>();
  for (const ref of path.evidenceRefs) {
    if (
      !state.eligibleEvidenceIdSet.has(ref.evidenceId) ||
      state.selectedHashByEvidence.get(ref.evidenceId) !== ref.contentHash
    ) {
      return undefined;
    }
    evidenceIds.add(ref.evidenceId);
  }
  const hops = [];
  for (const hop of path.hops) {
    if (hop.evidenceId !== undefined && !state.eligibleEvidenceIdSet.has(hop.evidenceId)) {
      return undefined;
    }
    if (hop.evidenceId !== undefined) evidenceIds.add(hop.evidenceId);
    const fields = [hop.edgeLabel, hop.from.displayLabel, hop.from.stableKey, hop.to.displayLabel, hop.to.stableKey];
    if (fields.some((field) =>
      state.restriction.isWithheldPassage(field) ||
      containsCredentialShapedEvidenceText(field) ||
      !isAgentSecretSafeText(field)
    )) {
      return undefined;
    }
    hops.push(Object.freeze({
      hopIndex: hop.hopIndex,
      edgeLabel: hop.edgeLabel,
      direction: hop.direction,
      fromLabel: hop.from.displayLabel,
      fromKey: hop.from.stableKey,
      toLabel: hop.to.displayLabel,
      toKey: hop.to.stableKey,
      ...(hop.evidenceId === undefined ? {} : { evidenceId: hop.evidenceId })
    }));
  }
  const agencies = path.agencies.filter((agency) => safeAgencyLabel(agency, state.restriction) !== undefined);
  const hubKeys = path.hubKeys.filter((key) =>
    !state.restriction.isWithheldPassage(key) &&
    !containsCredentialShapedEvidenceText(key) &&
    isAgentSecretSafeText(key)
  );
  return Object.freeze({
    pathId: path.pathId,
    hopCount: path.hopCount,
    viaShortestPath: path.viaShortestPath,
    hops: Object.freeze(hops),
    agencies: Object.freeze(agencies),
    hubKeys: Object.freeze(hubKeys),
    evidenceIds: Object.freeze([...evidenceIds].sort())
  });
}

function findBestMatchingPassageIndex(
  artifact: ExtractionArtifact,
  locator: EvidenceLocator | undefined,
  restriction: MountedModelInputRestriction,
  selection?: {
    readonly evidenceId: string;
    readonly extractionId: string;
    readonly alreadyOfferedPassageIds: ReadonlySet<string>;
    readonly seenPassages: ReadonlySet<string>;
    readonly preferredHubKeys: readonly string[];
  }
): number | undefined {
  const isClean = (text: string): boolean =>
    text.length > 0 &&
    text.length <= MAX_INVESTIGATIVE_PASSAGE_TEXT_CHARACTERS &&
    !restriction.isWithheldPassage(text) &&
    !containsCredentialShapedEvidenceText(text) &&
    isAgentSecretSafeText(text);

  if (locator !== undefined) {
    const targetJson = JSON.stringify(locator);
    for (let index = 0; index < artifact.passages.length; index += 1) {
      const passage = artifact.passages[index]!;
      if (JSON.stringify(passage.locator) === targetJson && isClean(passage.text)) {
        return index;
      }
    }
  }
  const preferredHubKeySet = new Set(selection?.preferredHubKeys ?? []);
  const preferredNeedles = (selection?.preferredHubKeys ?? [])
    .map((hubKey) => {
      const value = parseExplicitHubSeed(hubKey)?.value.toLowerCase();
      if (value === undefined) return undefined;
      return value.startsWith("ein:") ? value.slice(4) : value;
    })
    .filter((value): value is string => value !== undefined && value.length >= 3);

  let firstUnofferedClean: number | undefined;
  let firstSubstringMatch: number | undefined;
  let firstClean: number | undefined;
  let sawMatchingHubPassage = false;
  for (let index = 0; index < artifact.passages.length; index += 1) {
    const passage = artifact.passages[index]!;
    if (!isClean(passage.text)) continue;
    if (firstClean === undefined) firstClean = index;
    if (selection === undefined) return index;
    const passageId = helixPassageStableKey(selection.evidenceId, selection.extractionId, index);
    const alreadySeen =
      selection.alreadyOfferedPassageIds.has(passageId) || selection.seenPassages.has(passageId);

    if (preferredHubKeySet.size > 0) {
      let matchesPreferredHub = false;
      for (const extracted of extractIdentifierHubsFromText(passage.text)) {
        if (preferredHubKeySet.has(extracted.stableKey)) {
          matchesPreferredHub = true;
          break;
        }
      }
      if (
        !matchesPreferredHub &&
        (passage.locator.kind === "csv" || passage.locator.kind === "xlsx") &&
        "cells" in passage.locator
      ) {
        for (const extracted of extractIdentifierHubsFromTableCells(passage.locator.cells)) {
          if (preferredHubKeySet.has(extracted.stableKey)) {
            matchesPreferredHub = true;
            break;
          }
        }
      }
      if (matchesPreferredHub) {
        sawMatchingHubPassage = true;
        if (!alreadySeen) return index;
        continue;
      }
    }
    if (alreadySeen) continue;
    if (firstUnofferedClean === undefined) firstUnofferedClean = index;
    if (firstSubstringMatch === undefined && preferredNeedles.length > 0) {
      const lowered = passage.text.toLowerCase();
      if (preferredNeedles.some((needle) => lowered.includes(needle))) {
        firstSubstringMatch = index;
      }
    }
  }
  if (sawMatchingHubPassage) return undefined;
  return firstSubstringMatch ?? firstUnofferedClean ?? firstClean;
}

function extractMatchingSheets(artifact: ExtractionArtifact, sheetFilter: string | undefined): readonly TabularSheet[] {
  const candidates: Array<{ readonly sheet: string; readonly headerRow: number }> = [];
  const seen = new Set<string>();
  for (const header of artifact.tableHeaders ?? []) {
    const key = `${header.sheet}\0${header.headerRow}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ sheet: header.sheet, headerRow: header.headerRow });
    }
  }
  if (candidates.length === 0) {
    for (const passage of artifact.passages) {
      const loc = passage.locator;
      if ((loc.kind === "csv" || loc.kind === "xlsx") && "headerRow" in loc) {
        const key = `${loc.sheet}\0${loc.headerRow}`;
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push({ sheet: loc.sheet, headerRow: loc.headerRow });
        }
      }
    }
  }
  const sheetNeedle = sheetFilter?.trim().toLowerCase();
  const sheets: TabularSheet[] = [];
  for (const candidate of candidates) {
    if (sheetNeedle !== undefined && !candidate.sheet.toLowerCase().includes(sheetNeedle)) continue;
    try {
      sheets.push(tabularSheetFromArtifact(artifact, candidate.sheet, candidate.headerRow));
    } catch {
      continue;
    }
  }
  return sheets;
}

function findComparableSheetPair(
  beforeArtifact: ExtractionArtifact,
  afterArtifact: ExtractionArtifact,
  sheetFilter: string | undefined
): { readonly beforeSheet: TabularSheet; readonly afterSheet: TabularSheet } | undefined {
  const beforeSheets = extractMatchingSheets(beforeArtifact, sheetFilter);
  const afterSheets = extractMatchingSheets(afterArtifact, sheetFilter);
  for (const afterSheet of afterSheets) {
    const exactName = beforeSheets.find(
      (candidate) =>
        candidate.sheet === afterSheet.sheet &&
        candidate.headers.length === afterSheet.headers.length &&
        candidate.headers.every((header, idx) => header === afterSheet.headers[idx])
    );
    if (exactName !== undefined) return { beforeSheet: exactName, afterSheet };
  }
  for (const afterSheet of afterSheets) {
    const sameHeaders = beforeSheets.find(
      (candidate) =>
        candidate.headers.length === afterSheet.headers.length &&
        candidate.headers.every((header, idx) => header === afterSheet.headers[idx])
    );
    if (sameHeaders !== undefined) return { beforeSheet: sameHeaders, afterSheet };
  }
  return undefined;
}

function resolveComparisonKeyColumns(
  events: readonly KnowledgeEvent[],
  beforeEvidenceId: string,
  afterEvidenceId: string,
  beforeSheet: TabularSheet,
  afterSheet: TabularSheet
): readonly number[] | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (
      event.type === "knowledge.table.source_changed" &&
      event.payload.prior.evidenceId === beforeEvidenceId &&
      event.payload.current.evidenceId === afterEvidenceId &&
      event.payload.prior.sheet === beforeSheet.sheet &&
      event.payload.prior.headerRow === beforeSheet.headerRow &&
      event.payload.current.sheet === afterSheet.sheet &&
      event.payload.current.headerRow === afterSheet.headerRow &&
      event.payload.keyColumns !== undefined &&
      event.payload.keyColumns.length > 0
    ) {
      return event.payload.keyColumns;
    }
  }
  for (let column = beforeSheet.columnStart; column <= beforeSheet.columnEnd; column += 1) {
    if (columnIsUniqueKey(beforeSheet.rows, column) && columnIsUniqueKey(afterSheet.rows, column)) {
      return [column];
    }
  }
  return undefined;
}

function columnIsUniqueKey(rows: readonly TabularRow[], column: number): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    const cell = row.cells.find((candidate) => candidate.column === column);
    const key = cell?.value.trim() ?? "";
    if (key.length === 0 || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function rowMatchesTabularFilters(
  row: TabularRow,
  columnQuery: string | undefined,
  valueQuery: string | undefined
): boolean {
  const colNeedle = columnQuery?.trim().toLowerCase();
  const valNeedle = valueQuery?.trim().toLowerCase();
  if (colNeedle === undefined && valNeedle === undefined) return true;
  if (colNeedle !== undefined && valNeedle !== undefined) {
    return row.cells.some(
      (cell) => cell.header.toLowerCase().includes(colNeedle) && cell.value.toLowerCase().includes(valNeedle)
    );
  }
  if (colNeedle !== undefined) {
    return row.cells.some((cell) => cell.header.toLowerCase().includes(colNeedle));
  }
  return (
    row.text.toLowerCase().includes(valNeedle!) ||
    row.cells.some((cell) => cell.value.toLowerCase().includes(valNeedle!))
  );
}

function sha256Text(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
