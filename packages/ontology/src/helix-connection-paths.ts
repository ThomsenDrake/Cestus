import { Order, Predicate, readBatch } from "@helix-db/helix-db";
import {
  HELIX_MAX_FILTER_POINT_READS,
  WATERMARK_NODE_LABEL,
  isUnsupportedShortestPathError,
  isValidContentHash,
  readIncidentEdgesByPointIds,
  readNodesByPointIds,
  readShortestPath,
  sha256ContentHash,
  storedNodesFromReadRows,
  type ContentHash,
  type ScalarPropertyValue,
  type StoredHelixEdge,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import type { KnowledgeEvent } from "./contracts.js";
import { containsCredentialShapedEvidenceText } from "./evidence-service.js";
import { extractionMediaType } from "./extraction-contracts.js";
import {
  canonicalHubDisplayValue,
  identifierHubKinds,
  identifierHubLabel,
  identifierHubStableKey,
  investigativeProjectionLabel,
  linkedToHubEdgeLabel,
  normalizeIdentifierHubValue,
  type IdentifierHubKind
} from "./helix-bridge.js";
import {
  beginInvestigativeReadSnapshot,
  verifyInvestigativeReadSnapshot,
  type InvestigativeReadScope,
  type InvestigativeReadSnapshot
} from "./helix-investigation.js";
import { helixPassageStableKey } from "./helix-knowledge-replay.js";
import { helixEntityLabel, helixEntityLabels } from "./helix-schema.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents } from "./helix-watermark.js";
import { projectIngestionProducers } from "./ingestion-producer.js";
import type { KnowledgeCitation } from "./knowledge-contracts.js";
import { createVerifiedExtractionCache } from "./verified-extraction-cache.js";

export type ConnectionSeedRef =
  | { readonly kind: "entity"; readonly entityId: string; readonly entityType?: string | undefined }
  | { readonly kind: "agency"; readonly producerAgencyId: string }
  | { readonly kind: "hub"; readonly hubKind: IdentifierHubKind; readonly value: string }
  | { readonly kind: "node"; readonly label: string; readonly stableKey: string };

export interface ConnectionTargetHubFilter {
  readonly hubKind: IdentifierHubKind;
  readonly value?: string | undefined;
}

export interface InvestigativeConnectionPathsQuery {
  readonly source: ConnectionSeedRef;
  readonly target?: ConnectionSeedRef | undefined;
  readonly targetHubs?: readonly ConnectionTargetHubFilter[] | undefined;
  readonly minHops?: number | undefined;
  readonly maxHops?: number | undefined;
  readonly allowedEdgeLabels?: readonly string[] | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

export interface ConnectionPathNode {
  readonly engineId: string;
  readonly label: string;
  readonly stableKey: string;
  readonly displayLabel: string;
  readonly hubKind?: IdentifierHubKind | undefined;
  readonly normalizedValue?: string | undefined;
  readonly entityId?: string | undefined;
  readonly producerAgencyId?: string | undefined;
  readonly evidenceId?: string | undefined;
  readonly documentId?: string | undefined;
  readonly contentHash?: ContentHash | undefined;
  readonly locator?: KnowledgeCitation["locator"] | undefined;
}

export interface ConnectionPathHop {
  readonly hopIndex: number;
  readonly edgeLabel: string;
  readonly edgeStableKey: string;
  readonly direction: "out" | "in";
  readonly from: ConnectionPathNode;
  readonly to: ConnectionPathNode;
  readonly evidenceId?: string | undefined;
  readonly documentId?: string | undefined;
  readonly contentHash?: ContentHash | undefined;
  readonly locator?: KnowledgeCitation["locator"] | undefined;
  readonly sourceEventIds: readonly string[];
}

export interface ConnectionPathEvidenceRef {
  readonly evidenceId: string;
  readonly documentId: string;
  readonly contentHash: ContentHash;
  readonly extractionId?: string | undefined;
  readonly locator?: KnowledgeCitation["locator"] | undefined;
  readonly sourceEventIds: readonly string[];
}

export interface InvestigativeConnectionPath {
  readonly pathId: string;
  readonly hopCount: number;
  readonly viaShortestPath: boolean;
  readonly source: ConnectionPathNode;
  readonly target: ConnectionPathNode;
  readonly nodes: readonly ConnectionPathNode[];
  readonly hops: readonly ConnectionPathHop[];
  readonly evidenceRefs: readonly ConnectionPathEvidenceRef[];
  readonly agencies: readonly string[];
  readonly hubKeys: readonly string[];
}

export interface InvestigativeConnectionPathsResult {
  readonly paths: readonly InvestigativeConnectionPath[];
  readonly totalCount: number;
  readonly omittedCount: number;
  readonly truncated: boolean;
  readonly nextCursor?: string | undefined;
}

const DEFAULT_ALLOWED_EDGE_LABELS = new Set<string>([
  linkedToHubEdgeLabel,
  "PRODUCED",
  "INCLUDES",
  "HAS_PASSAGE",
  "RELATES_TO",
  "BOUND_TO",
  "CITES",
  "HAS_DATE",
  "PARTICIPATED_IN",
  "SUPPORTS_OCCURRENCE",
  "MATTER_INCLUDES",
  "paid",
  "awarded",
  "employed_by",
  "owns",
  "associated_with"
]);

const RELATIONSHIP_EDGE_LABELS = new Set<string>([
  "RELATES_TO",
  "paid",
  "awarded",
  "employed_by",
  "owns",
  "associated_with"
]);

const MAX_CONNECTION_HOPS = 4;
const MAX_TARGET_HUB_ROWS = 128;
const MAX_SHORTEST_PATH_TARGETS = 32;
const MAX_FRONTIER_PER_HOP = 128;
const MAX_ACTIVE_PATHS = 256;
const MAX_FOUND_PATHS = 128;

interface VerifiedPathNode {
  readonly raw: StoredHelixNode;
  readonly dto: ConnectionPathNode;
  readonly sourceEventIds: readonly string[];
  readonly extractionId?: string | undefined;
  readonly agencyLabel?: string | undefined;
}

interface VerifiedPathEdge {
  readonly raw: StoredHelixEdge;
  readonly evidenceId?: string | undefined;
  readonly documentId?: string | undefined;
  readonly contentHash?: ContentHash | undefined;
  readonly extractionId?: string | undefined;
  readonly locator?: KnowledgeCitation["locator"] | undefined;
  readonly sourceEventIds: readonly string[];
}

export async function findInvestigativeConnectionPaths(
  scope: InvestigativeReadScope,
  query: InvestigativeConnectionPathsQuery
): Promise<InvestigativeConnectionPathsResult> {
  const limit = validateLimit(query.limit);
  const minHops = query.minHops ?? 1;
  const maxHops = query.maxHops ?? MAX_CONNECTION_HOPS;
  if (!Number.isInteger(minHops) || minHops < 1 || minHops > MAX_CONNECTION_HOPS) {
    throw new Error(`minHops must be an integer between 1 and ${MAX_CONNECTION_HOPS}.`);
  }
  if (!Number.isInteger(maxHops) || maxHops < minHops || maxHops > MAX_CONNECTION_HOPS) {
    throw new Error(`maxHops must be an integer between ${minHops} and ${MAX_CONNECTION_HOPS}.`);
  }
  if (query.target === undefined && (query.targetHubs === undefined || query.targetHubs.length === 0)) {
    throw new Error("Connection path query requires a target or at least one targetHub.");
  }
  if (query.targetHubs !== undefined) {
    for (const filter of query.targetHubs) {
      if (!identifierHubKinds.includes(filter.hubKind)) {
        throw new Error("Invalid targetHub hubKind.");
      }
      if (filter.value !== undefined && normalizeIdentifierHubValue(filter.hubKind, filter.value).length === 0) {
        throw new Error("Invalid targetHub value.");
      }
    }
  }
  const allowedEdgeSet =
    query.allowedEdgeLabels === undefined
      ? DEFAULT_ALLOWED_EDGE_LABELS
      : new Set(query.allowedEdgeLabels.map((label) => label.trim()).filter((label) => label.length > 0));
  if (allowedEdgeSet.size === 0) {
    throw new Error("allowedEdgeLabels must contain at least one edge label.");
  }

  return await withReadSnapshot(scope, async (snapshot) => {
    if (!snapshot.hasIdentifierHubs) {
      throw new Error("Investigative projection identifier hubs require an explicit ledger rebuild.");
    }
    const { events, graph, eventIndex } = snapshot;
    const cursorScope = sha256ContentHash(
      JSON.stringify([
        scope.workspaceId,
        scope.databaseName,
        ledgerWatermarkFromEvents(events),
        scope.evidenceIds,
        query.source,
        query.target,
        query.targetHubs,
        minHops,
        maxHops,
        [...allowedEdgeSet].sort()
      ])
    );
    const offset = query.cursor === undefined ? 0 : Number(query.cursor.split("/")[1]);
    if (
      query.cursor !== undefined &&
      (!Number.isSafeInteger(offset) || offset < 1 || query.cursor !== `${cursorScope}/${offset}`)
    ) {
      throw new Error("Invalid or stale connection path cursor.");
    }

    const selectedEvidenceSet = scope.evidenceIds === undefined ? undefined : new Set(scope.evidenceIds);
    if (selectedEvidenceSet?.size === 0) {
      return { paths: [], totalCount: 0, omittedCount: 0, truncated: false };
    }

    const cache = scope.extractionCache ?? snapshot.extractionCache ?? createVerifiedExtractionCache();
    const latestExtractionByEvidence = indexLatestExtractions(events);
    const producerByEvidence = indexProducersByEvidence(events);
    const agencyNameById = new Map<string, string>();
    for (const { producer } of projectIngestionProducers(events).agencies.values()) {
      agencyNameById.set(producer.agencyId, producer.name);
    }

    const nodeCache = new Map<string, StoredHelixNode>();
    const verifiedNodeCache = new Map<string, VerifiedPathNode | null>();
    const verifiedEdgeCache = new Map<string, VerifiedPathEdge | null>();
    const docCredentialSafeCache = new Map<string, boolean>();

    const isDocumentCredentialSafe = async (evidenceId: string): Promise<boolean> => {
      const cached = docCredentialSafeCache.get(evidenceId);
      if (cached !== undefined) return cached;
      const latest = latestExtractionByEvidence.get(evidenceId);
      if (latest === undefined || latest.payload.outputMediaType !== extractionMediaType) {
        docCredentialSafeCache.set(evidenceId, true);
        return true;
      }
      const outputHash = latest.payload.outputHash;
      if (!isValidContentHash(outputHash)) {
        docCredentialSafeCache.set(evidenceId, false);
        return false;
      }
      try {
        const entry = await cache.getExtraction(
          outputHash,
          (hash) => scope.derivativeStore.get(hash),
          "Connection path extraction hash changed."
        );
        const safe = !entry.textHasCredential;
        docCredentialSafeCache.set(evidenceId, safe);
        return safe;
      } catch {
        docCredentialSafeCache.set(evidenceId, false);
        return false;
      }
    };

    const verifyNode = async (raw: StoredHelixNode): Promise<VerifiedPathNode | null> => {
      const engineId = raw.engineId;
      if (engineId === undefined || raw.databaseName !== scope.databaseName || raw.properties._db !== scope.databaseName) {
        return null;
      }
      if (verifiedNodeCache.has(engineId)) {
        return verifiedNodeCache.get(engineId)!;
      }
      if (raw.label === WATERMARK_NODE_LABEL || raw.label === investigativeProjectionLabel) {
        verifiedNodeCache.set(engineId, null);
        return null;
      }
      if (raw.label === "Assertion" && raw.properties.reviewState !== "accepted") {
        verifiedNodeCache.set(engineId, null);
        return null;
      }

      if (raw.label === identifierHubLabel) {
        const hubKind = stringProp(raw.properties.hubKind);
        const normalizedValue = stringProp(raw.properties.normalizedValue);
        if (
          raw.properties.derivedAdvisory !== true ||
          hubKind === undefined ||
          !identifierHubKinds.includes(hubKind as IdentifierHubKind) ||
          normalizedValue === undefined ||
          raw.stableKey !== identifierHubStableKey(hubKind as IdentifierHubKind, normalizedValue)
        ) {
          verifiedNodeCache.set(engineId, null);
          return null;
        }
        const displayValue =
          stringProp(raw.properties.displayValue) ??
          canonicalHubDisplayValue(hubKind as IdentifierHubKind, normalizedValue);
        if (containsCredentialShapedEvidenceText(displayValue)) {
          verifiedNodeCache.set(engineId, null);
          return null;
        }
        const verified: VerifiedPathNode = {
          raw,
          dto: {
            engineId,
            label: raw.label,
            stableKey: raw.stableKey,
            displayLabel: displayValue,
            hubKind: hubKind as IdentifierHubKind,
            normalizedValue
          },
          sourceEventIds: []
        };
        verifiedNodeCache.set(engineId, verified);
        return verified;
      }

      const sourceId = stringProp(raw.properties.sourceId);
      const authorityId = stringProp(raw.properties.authorityId);
      const contentHash = hashProp(raw.properties.contentHash);
      const authority = authorityId === undefined ? undefined : eventIndex.byId.get(authorityId);
      if (sourceId === undefined || authority === undefined) {
        verifiedNodeCache.set(engineId, null);
        return null;
      }

      let evidenceId: string | undefined;
      let documentId: string | undefined;
      let extractionId: string | undefined;
      let verifiedLocator: KnowledgeCitation["locator"] | undefined;
      let sourceEventIds: string[] = [authority.id];

      if (contentHash !== undefined) {
        if (graph.hidden.has(sourceId) || (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(sourceId))) {
          verifiedNodeCache.set(engineId, null);
          return null;
        }
        const original = eventIndex.ingestedByEvidenceAndHash.get(`${sourceId}\0${contentHash}`);
        if (original === undefined) {
          verifiedNodeCache.set(engineId, null);
          return null;
        }
        const sourceOk = await cache.sourceMatches(contentHash, (hash) => scope.blobStore.get(hash));
        if (!sourceOk) {
          verifiedNodeCache.set(engineId, null);
          return null;
        }
        if (!(await isDocumentCredentialSafe(sourceId))) {
          verifiedNodeCache.set(engineId, null);
          return null;
        }
        evidenceId = sourceId;
        documentId = `doc:${sourceId}`;
        sourceEventIds = [...new Set([original.id, authority.id])];

        if (raw.label === "Passage") {
          const extId = stringProp(raw.properties.extractionId);
          const extHash = hashProp(raw.properties.extractionContentHash);
          const passageIndex = numberProp(raw.properties.passageIndex);
          const locatorRaw = stringProp(raw.properties.locator);
          if (
            extId === undefined ||
            extHash === undefined ||
            passageIndex === undefined ||
            !Number.isSafeInteger(passageIndex) ||
            raw.stableKey !== helixPassageStableKey(sourceId, extId, passageIndex)
          ) {
            verifiedNodeCache.set(engineId, null);
            return null;
          }
          try {
            const entry = await cache.getExtraction(
              extHash,
              (hash) => scope.derivativeStore.get(hash),
              "Connection path passage hash changed."
            );
            const passage = entry.artifact.passages[passageIndex];
            if (
              entry.textHasCredential ||
              passage === undefined ||
              entry.artifact.evidenceId !== sourceId ||
              entry.artifact.sourceContentHash !== contentHash ||
              entry.artifact.extractionId !== extId ||
              JSON.stringify(passage.locator) !== locatorRaw ||
              containsCredentialShapedEvidenceText(passage.text)
            ) {
              verifiedNodeCache.set(engineId, null);
              return null;
            }
            extractionId = extId;
            verifiedLocator = structuredClone(passage.locator);
          } catch {
            verifiedNodeCache.set(engineId, null);
            return null;
          }
        } else {
          verifiedLocator = parseLocatorJson(stringProp(raw.properties.locator));
        }
      }

      const producerAgencyId = stringProp(raw.properties.producerAgencyId);
      const entityId = stringProp(raw.properties.entityId);
      const displayLabel =
        stringProp(raw.properties.canonicalLabel) ??
        stringProp(raw.properties.name) ??
        stringProp(raw.properties.sourceLabel) ??
        stringProp(raw.properties.predicate) ??
        raw.stableKey;
      if (containsCredentialShapedEvidenceText(displayLabel)) {
        verifiedNodeCache.set(engineId, null);
        return null;
      }

      const agencyLabel =
        (producerAgencyId === undefined ? undefined : agencyNameById.get(producerAgencyId)) ??
        (evidenceId === undefined ? undefined : producerByEvidence.get(evidenceId)?.agency);

      const verified: VerifiedPathNode = {
        raw,
        dto: {
          engineId,
          label: raw.label,
          stableKey: raw.stableKey,
          displayLabel,
          ...(entityId === undefined ? {} : { entityId }),
          ...(producerAgencyId === undefined ? {} : { producerAgencyId }),
          ...(evidenceId === undefined ? {} : { evidenceId }),
          ...(documentId === undefined ? {} : { documentId }),
          ...(contentHash === undefined ? {} : { contentHash }),
          ...(verifiedLocator === undefined ? {} : { locator: verifiedLocator })
        },
        sourceEventIds,
        ...(extractionId === undefined ? {} : { extractionId }),
        ...(agencyLabel === undefined ? {} : { agencyLabel })
      };
      verifiedNodeCache.set(engineId, verified);
      return verified;
    };

    const verifyEdge = async (raw: StoredHelixEdge): Promise<VerifiedPathEdge | null> => {
      const cacheKey = `${raw.label}\0${raw.engineId ?? raw.stableKey}\0${raw.fromEngineId ?? ""}\0${raw.toEngineId ?? ""}`;
      if (verifiedEdgeCache.has(cacheKey)) {
        return verifiedEdgeCache.get(cacheKey)!;
      }
      if (
        raw.databaseName !== scope.databaseName ||
        raw.properties._db !== scope.databaseName ||
        !allowedEdgeSet.has(raw.label) ||
        raw.fromEngineId === undefined ||
        raw.toEngineId === undefined
      ) {
        verifiedEdgeCache.set(cacheKey, null);
        return null;
      }
      if (RELATIONSHIP_EDGE_LABELS.has(raw.label) && raw.properties.reviewState !== "accepted") {
        verifiedEdgeCache.set(cacheKey, null);
        return null;
      }

      const sourceId = stringProp(raw.properties.sourceId);
      const authorityId = stringProp(raw.properties.authorityId);
      const contentHash = hashProp(raw.properties.contentHash);
      const authority = authorityId === undefined ? undefined : eventIndex.byId.get(authorityId);
      if (sourceId === undefined || authority === undefined) {
        verifiedEdgeCache.set(cacheKey, null);
        return null;
      }

      let evidenceId: string | undefined;
      let documentId: string | undefined;
      let extractionId: string | undefined;
      let verifiedLocator: KnowledgeCitation["locator"] | undefined;
      let sourceEventIds: string[] = [authority.id];

      if (contentHash !== undefined) {
        if (graph.hidden.has(sourceId) || (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(sourceId))) {
          verifiedEdgeCache.set(cacheKey, null);
          return null;
        }
        const original = eventIndex.ingestedByEvidenceAndHash.get(`${sourceId}\0${contentHash}`);
        if (original === undefined) {
          verifiedEdgeCache.set(cacheKey, null);
          return null;
        }
        const sourceOk = await cache.sourceMatches(contentHash, (hash) => scope.blobStore.get(hash));
        if (!sourceOk) {
          verifiedEdgeCache.set(cacheKey, null);
          return null;
        }
        if (!(await isDocumentCredentialSafe(sourceId))) {
          verifiedEdgeCache.set(cacheKey, null);
          return null;
        }
        evidenceId = sourceId;
        documentId = `doc:${sourceId}`;
        extractionId = stringProp(raw.properties.extractionId);
        verifiedLocator = parseLocatorJson(stringProp(raw.properties.locator));
        sourceEventIds = [...new Set([original.id, authority.id])];
      }

      const verified: VerifiedPathEdge = {
        raw,
        ...(evidenceId === undefined ? {} : { evidenceId }),
        ...(documentId === undefined ? {} : { documentId }),
        ...(contentHash === undefined ? {} : { contentHash }),
        ...(extractionId === undefined ? {} : { extractionId }),
        ...(verifiedLocator === undefined ? {} : { locator: verifiedLocator }),
        sourceEventIds
      };
      verifiedEdgeCache.set(cacheKey, verified);
      return verified;
    };

    const hydrateNodesByIds = async (engineIds: readonly string[]): Promise<void> => {
      const missing = [...new Set(engineIds)].filter((id) => !nodeCache.has(id));
      if (missing.length === 0) return;
      const fetched = await readNodesByPointIds(scope.client, {
        databaseName: scope.databaseName,
        engineIds: missing,
        chunkSize: HELIX_MAX_FILTER_POINT_READS
      });
      for (const node of fetched) {
        if (node.engineId !== undefined && node.databaseName === scope.databaseName) {
          nodeCache.set(node.engineId, node);
        }
      }
    };

    const sourceNodes = await resolveSeedNodes(scope, graph, query.source);
    if (sourceNodes.length === 0) {
      return { paths: [], totalCount: 0, omittedCount: 0, truncated: false };
    }
    const sourceNode = sourceNodes[0]!;
    if (sourceNode.engineId === undefined) {
      return { paths: [], totalCount: 0, omittedCount: 0, truncated: false };
    }
    nodeCache.set(sourceNode.engineId, sourceNode);
    const verifiedSource = await verifyNode(sourceNode);
    if (verifiedSource === null) {
      return { paths: [], totalCount: 0, omittedCount: 0, truncated: false };
    }

    const targetRawNodes: StoredHelixNode[] = [];
    let scanTruncated = false;
    if (query.target !== undefined) {
      targetRawNodes.push(...(await resolveSeedNodes(scope, graph, query.target)));
    }
    if (query.targetHubs !== undefined && query.targetHubs.length > 0) {
      const resolvedHubs = await resolveTargetHubNodes(scope, graph, query.targetHubs);
      targetRawNodes.push(...resolvedHubs.nodes);
      scanTruncated ||= resolvedHubs.truncated;
    }

    const verifiedTargets = new Map<string, VerifiedPathNode>();
    for (const rawTarget of targetRawNodes) {
      if (rawTarget.engineId === undefined || rawTarget.engineId === sourceNode.engineId) continue;
      nodeCache.set(rawTarget.engineId, rawTarget);
      const verified = await verifyNode(rawTarget);
      if (verified !== null) {
        verifiedTargets.set(rawTarget.engineId, verified);
      }
    }
    if (verifiedTargets.size === 0) {
      return { paths: [], totalCount: 0, omittedCount: 0, truncated: scanTruncated };
    }

    const foundById = new Map<string, InvestigativeConnectionPath>();
    const recordPath = (
      nodeChain: readonly VerifiedPathNode[],
      edgeChain: readonly VerifiedPathEdge[],
      viaShortestPath: boolean
    ) => {
      const path = assembleConnectionPath(nodeChain, edgeChain, viaShortestPath);
      const existing = foundById.get(path.pathId);
      if (existing === undefined || (!existing.viaShortestPath && path.viaShortestPath)) {
        foundById.set(path.pathId, path);
      }
    };

    const shortestTargets = [...verifiedTargets.keys()].slice(0, MAX_SHORTEST_PATH_TARGETS);
    for (const targetEngineId of shortestTargets) {
      let spResult;
      try {
        spResult = await readShortestPath(scope.client, {
          sourceEngineId: sourceNode.engineId,
          targetEngineId,
          maxDepth: maxHops,
          direction: "both"
        });
      } catch (error) {
        if (isUnsupportedShortestPathError(error)) {
          break;
        }
        throw error;
      }
      if (
        !spResult.found ||
        spResult.nodeEngineIds.length < 2 ||
        spResult.hopCount === undefined ||
        spResult.hopCount < minHops ||
        spResult.hopCount > maxHops
      ) {
        continue;
      }
      await hydrateNodesByIds(spResult.nodeEngineIds);
      const verifiedChain: VerifiedPathNode[] = [];
      let chainOk = true;
      for (const id of spResult.nodeEngineIds) {
        const raw = nodeCache.get(id);
        const verified = raw === undefined ? null : await verifyNode(raw);
        if (verified === null) {
          chainOk = false;
          break;
        }
        verifiedChain.push(verified);
      }
      if (!chainOk) continue;

      const incidentEdges = await readIncidentEdgesByPointIds(scope.client, {
        databaseName: scope.databaseName,
        nodeEngineIds: spResult.nodeEngineIds,
        direction: "both",
        chunkSize: HELIX_MAX_FILTER_POINT_READS
      });
      const verifiedEdges: VerifiedPathEdge[] = [];
      for (let hopIndex = 0; hopIndex < spResult.nodeEngineIds.length - 1; hopIndex += 1) {
        const leftId = spResult.nodeEngineIds[hopIndex]!;
        const rightId = spResult.nodeEngineIds[hopIndex + 1]!;
        const matching = incidentEdges
          .filter(
            (edge) =>
              (edge.fromEngineId === leftId && edge.toEngineId === rightId) ||
              (edge.fromEngineId === rightId && edge.toEngineId === leftId)
          )
          .sort((a, b) => a.label.localeCompare(b.label) || a.stableKey.localeCompare(b.stableKey));
        let selectedEdge: VerifiedPathEdge | null = null;
        for (const candidate of matching) {
          const verified = await verifyEdge(candidate);
          if (verified !== null) {
            selectedEdge = verified;
            break;
          }
        }
        if (selectedEdge === null) {
          chainOk = false;
          break;
        }
        verifiedEdges.push(selectedEdge);
      }
      if (chainOk && verifiedEdges.length === verifiedChain.length - 1) {
        recordPath(verifiedChain, verifiedEdges, true);
      }
    }

    interface ActivePath {
      readonly nodeIds: readonly string[];
      readonly edges: readonly VerifiedPathEdge[];
    }

    let activePaths: ActivePath[] = [{ nodeIds: [sourceNode.engineId], edges: [] }];
    for (let depth = 0; depth < maxHops && activePaths.length > 0; depth += 1) {
      if (foundById.size >= MAX_FOUND_PATHS) {
        scanTruncated = true;
        break;
      }
      const frontierIds = [...new Set(activePaths.map((item) => item.nodeIds.at(-1)!))];
      let boundedFrontier = frontierIds;
      if (frontierIds.length > MAX_FRONTIER_PER_HOP) {
        boundedFrontier = frontierIds.slice(0, MAX_FRONTIER_PER_HOP);
        scanTruncated = true;
      }
      const frontierSet = new Set(boundedFrontier);
      const rawIncidentEdges = await readIncidentEdgesByPointIds(scope.client, {
        databaseName: scope.databaseName,
        nodeEngineIds: boundedFrontier,
        direction: "both",
        chunkSize: HELIX_MAX_FILTER_POINT_READS
      });

      const incidentByNode = new Map<string, { readonly neighborId: string; readonly edge: VerifiedPathEdge }[]>();
      const neighborIdsToHydrate: string[] = [];
      for (const rawEdge of rawIncidentEdges) {
        const verifiedEdge = await verifyEdge(rawEdge);
        if (verifiedEdge === null) continue;
        const fromId = verifiedEdge.raw.fromEngineId!;
        const toId = verifiedEdge.raw.toEngineId!;
        if (frontierSet.has(fromId)) {
          const list = incidentByNode.get(fromId) ?? [];
          list.push({ neighborId: toId, edge: verifiedEdge });
          incidentByNode.set(fromId, list);
          neighborIdsToHydrate.push(toId);
        }
        if (frontierSet.has(toId) && toId !== fromId) {
          const list = incidentByNode.get(toId) ?? [];
          list.push({ neighborId: fromId, edge: verifiedEdge });
          incidentByNode.set(toId, list);
          neighborIdsToHydrate.push(fromId);
        }
      }

      await hydrateNodesByIds(neighborIdsToHydrate);

      const nextActive: ActivePath[] = [];
      for (const current of activePaths) {
        const tip = current.nodeIds.at(-1)!;
        if (!frontierSet.has(tip)) continue;
        const neighbors = (incidentByNode.get(tip) ?? []).sort(
          (a, b) =>
            a.edge.raw.label.localeCompare(b.edge.raw.label) ||
            a.edge.raw.stableKey.localeCompare(b.edge.raw.stableKey) ||
            a.neighborId.localeCompare(b.neighborId)
        );
        for (const { neighborId, edge } of neighbors) {
          if (current.nodeIds.includes(neighborId)) continue;
          const neighborRaw = nodeCache.get(neighborId);
          if (neighborRaw === undefined) continue;
          const neighborVerified = await verifyNode(neighborRaw);
          if (neighborVerified === null) continue;
          const nextNodeIds = [...current.nodeIds, neighborId];
          const nextEdges = [...current.edges, edge];
          const hopCount = nextEdges.length;

          const isTarget = verifiedTargets.has(neighborId);
          if (isTarget && hopCount >= minHops) {
            const nodeChain: VerifiedPathNode[] = [];
            for (const id of nextNodeIds) {
              const verified = verifiedNodeCache.get(id);
              if (verified) nodeChain.push(verified);
            }
            if (nodeChain.length === nextNodeIds.length) {
              recordPath(nodeChain, nextEdges, false);
              if (foundById.size >= MAX_FOUND_PATHS) {
                scanTruncated = true;
                break;
              }
            }
          }

          const hasUnvisitedTarget =
            !isTarget ||
            [...verifiedTargets.keys()].some((targetId) => !nextNodeIds.includes(targetId));
          if (depth + 1 < maxHops && hasUnvisitedTarget) {
            if (nextActive.length < MAX_ACTIVE_PATHS) {
              nextActive.push({ nodeIds: nextNodeIds, edges: nextEdges });
            } else {
              scanTruncated = true;
            }
          }
        }
        if (foundById.size >= MAX_FOUND_PATHS) break;
      }
      activePaths = nextActive;
    }

    const allPaths = [...foundById.values()].sort(
      (left, right) =>
        left.hopCount - right.hopCount ||
        (left.viaShortestPath === right.viaShortestPath ? 0 : left.viaShortestPath ? -1 : 1) ||
        left.pathId.localeCompare(right.pathId)
    );
    const end = offset + limit;
    const pagePaths = allPaths.slice(offset, end);
    const hasMore = allPaths.length > end;
    return {
      paths: pagePaths,
      totalCount: allPaths.length,
      omittedCount: Math.max(0, allPaths.length - pagePaths.length),
      truncated: hasMore || scanTruncated,
      ...(hasMore ? { nextCursor: `${cursorScope}/${end}` } : {})
    };
  }, { readsAssertionNodes: true });
}

function assembleConnectionPath(
  nodeChain: readonly VerifiedPathNode[],
  edgeChain: readonly VerifiedPathEdge[],
  viaShortestPath: boolean
): InvestigativeConnectionPath {
  const pathId = sha256ContentHash(
    JSON.stringify([
      nodeChain.map((node) => `${node.dto.label}:${node.dto.stableKey}`),
      edgeChain.map((edge) => `${edge.raw.label}:${edge.raw.stableKey}`)
    ])
  );

  const hops: ConnectionPathHop[] = [];
  const evidenceByKey = new Map<string, ConnectionPathEvidenceRef>();
  const agencies = new Set<string>();
  const hubKeys = new Set<string>();

  const collectEvidence = (input: {
    readonly evidenceId?: string | undefined;
    readonly documentId?: string | undefined;
    readonly contentHash?: ContentHash | undefined;
    readonly extractionId?: string | undefined;
    readonly locator?: KnowledgeCitation["locator"] | undefined;
    readonly sourceEventIds: readonly string[];
  }) => {
    if (input.evidenceId === undefined || input.documentId === undefined || input.contentHash === undefined) return;
    const key = `${input.evidenceId}\0${input.contentHash}\0${input.extractionId ?? ""}\0${input.locator ? JSON.stringify(input.locator) : ""}`;
    const existing = evidenceByKey.get(key);
    if (existing === undefined) {
      evidenceByKey.set(key, {
        evidenceId: input.evidenceId,
        documentId: input.documentId,
        contentHash: input.contentHash,
        ...(input.extractionId === undefined ? {} : { extractionId: input.extractionId }),
        ...(input.locator === undefined ? {} : { locator: input.locator }),
        sourceEventIds: [...new Set(input.sourceEventIds)].sort()
      });
    } else {
      evidenceByKey.set(key, {
        ...existing,
        sourceEventIds: [...new Set([...existing.sourceEventIds, ...input.sourceEventIds])].sort()
      });
    }
  };

  for (const node of nodeChain) {
    if (node.agencyLabel !== undefined) agencies.add(node.agencyLabel);
    if (node.dto.label === identifierHubLabel) hubKeys.add(node.dto.stableKey);
    collectEvidence({
      evidenceId: node.dto.evidenceId,
      documentId: node.dto.documentId,
      contentHash: node.dto.contentHash,
      extractionId: node.extractionId,
      locator: node.dto.locator,
      sourceEventIds: node.sourceEventIds
    });
  }

  for (let hopIndex = 0; hopIndex < edgeChain.length; hopIndex += 1) {
    const fromNode = nodeChain[hopIndex]!;
    const toNode = nodeChain[hopIndex + 1]!;
    const edge = edgeChain[hopIndex]!;
    const direction: "out" | "in" = edge.raw.fromEngineId === fromNode.dto.engineId ? "out" : "in";
    hops.push({
      hopIndex,
      edgeLabel: edge.raw.label,
      edgeStableKey: edge.raw.stableKey,
      direction,
      from: fromNode.dto,
      to: toNode.dto,
      ...(edge.evidenceId === undefined ? {} : { evidenceId: edge.evidenceId }),
      ...(edge.documentId === undefined ? {} : { documentId: edge.documentId }),
      ...(edge.contentHash === undefined ? {} : { contentHash: edge.contentHash }),
      ...(edge.locator === undefined ? {} : { locator: edge.locator }),
      sourceEventIds: edge.sourceEventIds
    });
    collectEvidence({
      evidenceId: edge.evidenceId,
      documentId: edge.documentId,
      contentHash: edge.contentHash,
      extractionId: edge.extractionId,
      locator: edge.locator,
      sourceEventIds: edge.sourceEventIds
    });
  }

  const evidenceRefs = [...evidenceByKey.values()].sort(
    (left, right) =>
      left.evidenceId.localeCompare(right.evidenceId) ||
      left.contentHash.localeCompare(right.contentHash) ||
      JSON.stringify(left.locator ?? null).localeCompare(JSON.stringify(right.locator ?? null))
  );

  return {
    pathId,
    hopCount: hops.length,
    viaShortestPath,
    source: nodeChain[0]!.dto,
    target: nodeChain.at(-1)!.dto,
    nodes: nodeChain.map((node) => node.dto),
    hops,
    evidenceRefs,
    agencies: [...agencies].sort(),
    hubKeys: [...hubKeys].sort()
  };
}

async function resolveSeedNodes(
  scope: InvestigativeReadScope,
  graph: InvestigativeReadSnapshot["graph"],
  seed: ConnectionSeedRef
): Promise<readonly StoredHelixNode[]> {
  if (seed.kind === "agency") {
    if (seed.producerAgencyId.trim().length === 0) throw new Error("Invalid agency seed.");
    return await readNodesByStableKey(scope, graph, "Agency", `agency:${seed.producerAgencyId}`);
  }
  if (seed.kind === "hub") {
    if (!identifierHubKinds.includes(seed.hubKind)) throw new Error("Invalid hub seed kind.");
    const normalized = normalizeIdentifierHubValue(seed.hubKind, seed.value);
    if (normalized.length === 0) return [];
    return await readNodesByStableKey(scope, graph, identifierHubLabel, identifierHubStableKey(seed.hubKind, normalized));
  }
  if (seed.kind === "node") {
    if (
      seed.label.trim().length === 0 ||
      seed.stableKey.trim().length === 0 ||
      seed.label === WATERMARK_NODE_LABEL ||
      seed.label === investigativeProjectionLabel
    ) {
      throw new Error("Invalid node seed.");
    }
    return await readNodesByStableKey(scope, graph, seed.label, seed.stableKey);
  }
  if (seed.entityId.trim().length === 0) throw new Error("Invalid entity seed.");
  const stableKey = `entity:${seed.entityId}`;
  const labels = seed.entityType !== undefined ? [helixEntityLabel(seed.entityType)] : helixEntityLabels;
  for (const label of labels) {
    const found = await readNodesByStableKey(scope, graph, label, stableKey);
    if (found.length > 0) return found;
  }
  return [];
}

async function resolveTargetHubNodes(
  scope: InvestigativeReadScope,
  graph: InvestigativeReadSnapshot["graph"],
  filters: readonly ConnectionTargetHubFilter[]
): Promise<{ readonly nodes: readonly StoredHelixNode[]; readonly truncated: boolean }> {
  const byKey = new Map<string, StoredHelixNode>();
  let truncated = false;
  for (const filter of filters) {
    if (byKey.size >= MAX_TARGET_HUB_ROWS) {
      truncated = true;
      break;
    }
    if (filter.value !== undefined) {
      const normalized = normalizeIdentifierHubValue(filter.hubKind, filter.value);
      if (normalized.length === 0) continue;
      const rows = await readNodesByStableKey(
        scope,
        graph,
        identifierHubLabel,
        identifierHubStableKey(filter.hubKind, normalized)
      );
      for (const row of rows) byKey.set(row.stableKey, row);
      continue;
    }
    const remaining = MAX_TARGET_HUB_ROWS - byKey.size;
    const fetchLimit = remaining + 1;
    const batch = readBatch()
      .varAs(
        "hubs",
        graph
          .start(identifierHubLabel)
          .has("hubKind", filter.hubKind)
          .dedup()
          .orderBy("stableKey", Order.Asc)
          .limit(fetchLimit)
          .valueMap()
      )
      .returning(["hubs"]);
    const result = await scope.client.executeRead<Record<string, unknown>>(batch);
    const rows = decodeNodes(result.hubs, scope.databaseName, identifierHubLabel, fetchLimit);
    if (rows.length > remaining) {
      truncated = true;
    }
    for (const row of rows.slice(0, remaining)) {
      byKey.set(row.stableKey, row);
    }
  }
  return { nodes: [...byKey.values()], truncated };
}

async function readNodesByStableKey(
  scope: InvestigativeReadScope,
  graph: InvestigativeReadSnapshot["graph"],
  label: string,
  stableKey: string
): Promise<readonly StoredHelixNode[]> {
  const batch = readBatch()
    .varAs("nodes", graph.start(label).where(Predicate.eq("stableKey", stableKey)).limit(2).valueMap())
    .returning(["nodes"]);
  const result = await scope.client.executeRead<Record<string, unknown>>(batch);
  return decodeNodes(result.nodes, scope.databaseName, label, 2);
}

function decodeNodes(
  raw: unknown,
  databaseName: string,
  label: string,
  max: number
): readonly StoredHelixNode[] {
  if (!Array.isArray(raw) || raw.length > max) {
    throw new Error("Invalid bounded Helix result.");
  }
  const nodes = storedNodesFromReadRows(raw, databaseName, label);
  for (const node of nodes) {
    if (node.properties._db !== databaseName || node.label !== label || !node.stableKey) {
      throw new Error("Helix result is outside the requested graph scope.");
    }
  }
  return nodes;
}

async function withReadSnapshot<T>(
  scope: InvestigativeReadScope,
  run: (snapshot: InvestigativeReadSnapshot) => Promise<T>,
  options: { readonly readsAssertionNodes?: boolean } = {}
): Promise<T> {
  if (scope.readSnapshot !== undefined) {
    if (
      scope.readSnapshot.databaseName !== scope.databaseName ||
      scope.readSnapshot.workspaceId !== scope.workspaceId ||
      scope.readSnapshot.includeRedactionRequiredEvidence !== (scope.includeRedactionRequiredEvidence === true)
    ) {
      throw new Error("Investigative read snapshot does not match the requested scope.");
    }
    if (options.readsAssertionNodes === true && !scope.readSnapshot.verifiedForAssertionReads) {
      const wm = scope.readSnapshot.watermark;
      const strictEvents =
        scope.allowAgentLedgerTail &&
        wm !== undefined &&
        wm.revision > 0 &&
        wm.revision < scope.readSnapshot.events.length &&
        scope.readSnapshot.events.slice(wm.revision).every((event) => event.type.startsWith("agent."))
          ? scope.readSnapshot.events.slice(0, wm.revision)
          : scope.readSnapshot.events;
      assertHelixWatermarkCurrent(scope.databaseName, ledgerWatermarkFromEvents(strictEvents), wm);
    }
    return await run(scope.readSnapshot);
  }
  const fresh = await beginInvestigativeReadSnapshot(scope, options);
  const result = await run(fresh);
  await verifyInvestigativeReadSnapshot(scope, fresh);
  return result;
}

function indexLatestExtractions(
  events: readonly KnowledgeEvent[]
): Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>> {
  const terminal = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
  for (const event of events) {
    if (event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") {
      const key = `${event.payload.evidenceId}\0${event.payload.parseJobId}`;
      terminal.delete(key);
      if (event.type === "ingestion.parse.completed") terminal.set(key, event);
    }
  }
  const latest = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
  for (const event of terminal.values()) {
    latest.set(event.payload.evidenceId, event);
  }
  return latest;
}

function indexProducersByEvidence(
  events: readonly KnowledgeEvent[]
): Map<string, { readonly agencyId: string; readonly agency: string }> {
  const { byLink } = projectIngestionProducers(events);
  const map = new Map<string, { readonly agencyId: string; readonly agency: string }>();
  for (const event of events) {
    if (event.type !== "ingestion.evidence.linked") continue;
    const producer = byLink.get(event.id);
    if (producer !== undefined && !map.has(event.payload.evidenceId)) {
      map.set(event.payload.evidenceId, { agencyId: producer.agencyId, agency: producer.name });
    }
  }
  return map;
}

function validateLimit(limit = 20): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("limit must be between 1 and 50.");
  }
  return limit;
}

function stringProp(value: ScalarPropertyValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberProp(value: ScalarPropertyValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function hashProp(value: ScalarPropertyValue | undefined): ContentHash | undefined {
  return typeof value === "string" && isValidContentHash(value) ? value : undefined;
}

function parseLocatorJson(raw: string | undefined): KnowledgeCitation["locator"] | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as KnowledgeCitation["locator"]) : undefined;
  } catch {
    return undefined;
  }
}
