import { Order, Predicate, readBatch } from "@helix-db/helix-db";
import {
  HELIX_MAX_FILTER_POINT_READS,
  isValidContentHash,
  readIncidentEdgesByPointIds,
  readNodesByPointIds,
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
import { mergeTabularRowCellsLossless, tabularRowChunkGroupKey } from "./knowledge-table.js";
import {
  buildConflictSeedQueries,
  canonicalHubDisplayValue,
  dateFieldGroupForLabel,
  extractIdentifierHubsFromTableCells,
  extractIdentifierHubsFromText,
  extractStructuredMetricsFromTableCells,
  identifierHubKinds,
  identifierHubLabel,
  identifierHubStableKey,
  linkedToHubEdgeLabel,
  normalizeMetricUnit,
  quantitativeFieldGroupForLabel,
  type AdvisoryConflictKind,
  type AdvisoryConflictSeed,
  type AdvisoryConflictSeedsResult,
  type BuildConflictSeedQueriesOptions,
  type ConflictSeedEvidenceRef,
  type ConflictSeedRetrievalQuery,
  type IdentifierHubKind
} from "./helix-bridge.js";
import {
  beginInvestigativeReadSnapshot,
  verifyInvestigativeReadSnapshot,
  type InvestigativeReadScope,
  type InvestigativeReadSnapshot
} from "./helix-investigation.js";
import {
  canonicalIsoDate,
  canonicalNumericAmount,
  extractProposalDateMetric,
  extractProposalNumericMetric,
  helixPassageStableKey
} from "./helix-knowledge-replay.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents } from "./helix-watermark.js";
import { projectIngestionProducers } from "./ingestion-producer.js";
import type { KnowledgeCitation, KnowledgeValue } from "./knowledge-contracts.js";
import { matchGroundedValue } from "./knowledge-grounding.js";
import type { ReviewedKnowledgeProposal } from "./knowledge-projection.js";
import { createVerifiedExtractionCache } from "./verified-extraction-cache.js";

export {
  buildConflictSeedQueries,
  type AdvisoryConflictKind,
  type AdvisoryConflictSeed,
  type AdvisoryConflictSeedsResult,
  type BuildConflictSeedQueriesOptions,
  type ConflictSeedEvidenceRef,
  type ConflictSeedRetrievalQuery
};

export interface AdvisoryConflictSeedsQuery {
  readonly hubKinds?: readonly IdentifierHubKind[] | undefined;
  readonly hubKeys?: readonly string[] | undefined;
  readonly conflictKinds?: readonly AdvisoryConflictKind[] | undefined;
  readonly minDistinctDocuments?: number | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

const ALL_CONFLICT_KINDS: readonly AdvisoryConflictKind[] = Object.freeze([
  "quantitative-divergence",
  "date-divergence"
]);

const CONFLICT_SEED_HUB_KIND_ORDER: readonly IdentifierHubKind[] = Object.freeze([
  "contract",
  "vendor",
  "facility",
  "prr",
  "address",
  "agency"
]);

const MAX_SCANNED_HUBS = 512;
const MAX_REFS_PER_SEED = 50;

interface VerifiedHubRecord {
  readonly engineId: string;
  readonly stableKey: string;
  readonly hubKind: IdentifierHubKind;
  readonly normalizedValue: string;
  readonly displayValue: string;
}

interface VerifiedObservation {
  readonly hub: VerifiedHubRecord;
  readonly conflictKind: AdvisoryConflictKind;
  readonly fieldGroup: string;
  readonly unit?: string | undefined;
  readonly value: number | string;
  readonly evidenceRef: ConflictSeedEvidenceRef;
}

export async function findAdvisoryConflictSeeds(
  scope: InvestigativeReadScope,
  query: AdvisoryConflictSeedsQuery = {}
): Promise<AdvisoryConflictSeedsResult> {
  const limit = validateLimit(query.limit);
  const minDistinctDocuments = query.minDistinctDocuments ?? 2;
  if (!Number.isSafeInteger(minDistinctDocuments) || minDistinctDocuments < 2) {
    throw new Error("minDistinctDocuments must be a safe integer >= 2.");
  }

  const hubKinds = query.hubKinds === undefined ? undefined : [...new Set(query.hubKinds)];
  if (hubKinds !== undefined && (hubKinds.length === 0 || hubKinds.some((k) => !identifierHubKinds.includes(k)))) {
    throw new Error("Invalid conflict seed hubKinds filter.");
  }

  const hubKeys = query.hubKeys === undefined ? undefined : [...new Set(query.hubKeys)];
  if (hubKeys !== undefined && (hubKeys.length === 0 || hubKeys.some((k) => k.trim().length === 0))) {
    throw new Error("Invalid conflict seed hubKeys filter.");
  }

  const conflictKinds = query.conflictKinds === undefined ? [...ALL_CONFLICT_KINDS] : [...new Set(query.conflictKinds)];
  if (conflictKinds.length === 0 || conflictKinds.some((k) => !ALL_CONFLICT_KINDS.includes(k))) {
    throw new Error("Invalid conflictKinds filter.");
  }
  const conflictKindSet = new Set(conflictKinds);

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
        hubKinds,
        hubKeys,
        conflictKinds,
        minDistinctDocuments
      ])
    );
    const offset = query.cursor === undefined ? 0 : Number(query.cursor.split("/")[1]);
    if (
      query.cursor !== undefined &&
      (!Number.isSafeInteger(offset) || offset < 1 || query.cursor !== `${cursorScope}/${offset}`)
    ) {
      throw new Error("Invalid or stale conflict seed cursor.");
    }

    const selectedEvidenceSet = scope.evidenceIds === undefined ? undefined : new Set(scope.evidenceIds);
    if (selectedEvidenceSet?.size === 0) {
      return { seeds: [], totalCount: 0, omittedCount: 0, truncated: false };
    }

    const { hubs: rawHubs, truncated: hubScanTruncated } = await readIndexedHubs(scope, graph, hubKeys, hubKinds);
    const hubsByEngineId = new Map<string, VerifiedHubRecord>();
    for (const raw of rawHubs) {
      const verified = verifyHubNode(raw);
      if (verified !== undefined) {
        hubsByEngineId.set(verified.engineId, verified);
      }
    }
    if (hubsByEngineId.size === 0) {
      return { seeds: [], totalCount: 0, omittedCount: 0, truncated: hubScanTruncated };
    }

    const knowledge = eventIndex.getKnowledge();
    const acceptedProposalsByAssertionId = new Map<string, ReviewedKnowledgeProposal>();
    for (const proposal of knowledge.proposals) {
      if (proposal.workspaceId !== scope.workspaceId || proposal.reviewState !== "accepted") continue;
      acceptedProposalsByAssertionId.set(proposal.assertionId, proposal);
    }

    const incomingEdges = await readIncidentEdgesByPointIds(scope.client, {
      databaseName: scope.databaseName,
      nodeEngineIds: [...hubsByEngineId.keys()],
      direction: "in",
      edgeLabel: linkedToHubEdgeLabel,
      chunkSize: HELIX_MAX_FILTER_POINT_READS
    });

    const edgesByHub = new Map<string, StoredHelixEdge[]>();
    const candidateDocsByHub = new Map<string, Set<string>>();
    for (const edge of incomingEdges) {
      if (
        edge.databaseName !== scope.databaseName ||
        edge.properties._db !== scope.databaseName ||
        edge.fromEngineId === undefined ||
        edge.toEngineId === undefined ||
        !hubsByEngineId.has(edge.toEngineId)
      ) {
        continue;
      }
      const sourceKind = stringProp(edge.properties.sourceKind);
      if (sourceKind !== "assertion" && sourceKind !== "occurrence" && sourceKind !== "tabular-row") {
        continue;
      }
      if (!edgeMatchesConflictKinds(edge, conflictKindSet)) continue;

      const edgeEvidenceId = stringProp(edge.properties.evidenceId) ?? stringProp(edge.properties.sourceId);
      if (edgeEvidenceId === undefined || graph.hidden.has(edgeEvidenceId)) continue;
      if (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(edgeEvidenceId)) continue;

      let hubEdges = edgesByHub.get(edge.toEngineId);
      if (hubEdges === undefined) {
        hubEdges = [];
        edgesByHub.set(edge.toEngineId, hubEdges);
      }
      hubEdges.push(edge);

      let docKeys = candidateDocsByHub.get(edge.toEngineId);
      if (docKeys === undefined) {
        docKeys = new Set<string>();
        candidateDocsByHub.set(edge.toEngineId, docKeys);
      }
      if (sourceKind === "tabular-row") {
        docKeys.add(hashProp(edge.properties.contentHash) ?? edgeEvidenceId);
      } else {
        const edgeAssertionId = stringProp(edge.properties.assertionId);
        const proposal =
          edgeAssertionId === undefined ? undefined : acceptedProposalsByAssertionId.get(edgeAssertionId);
        if (proposal !== undefined) {
          for (const citation of proposal.evidence) {
            if (graph.hidden.has(citation.evidenceId)) continue;
            if (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(citation.evidenceId)) continue;
            if (isValidContentHash(citation.sourceContentHash)) {
              docKeys.add(citation.sourceContentHash);
            }
          }
        } else {
          docKeys.add(hashProp(edge.properties.contentHash) ?? edgeEvidenceId);
        }
      }
    }

    const candidateEdges: StoredHelixEdge[] = [];
    const endpointIds = new Set<string>();
    for (const [hubEngineId, hubEdges] of edgesByHub.entries()) {
      const docKeys = candidateDocsByHub.get(hubEngineId);
      if (docKeys === undefined || docKeys.size < minDistinctDocuments) {
        continue;
      }
      for (const edge of hubEdges) {
        candidateEdges.push(edge);
        endpointIds.add(edge.fromEngineId!);
      }
    }

    if (candidateEdges.length === 0) {
      return { seeds: [], totalCount: 0, omittedCount: 0, truncated: hubScanTruncated };
    }

    const hydratedEndpoints = await readNodesByPointIds(scope.client, {
      databaseName: scope.databaseName,
      engineIds: [...endpointIds],
      chunkSize: HELIX_MAX_FILTER_POINT_READS
    });
    const endpointById = new Map<string, StoredHelixNode>();
    for (const node of hydratedEndpoints) {
      if (node.engineId !== undefined && node.databaseName === scope.databaseName) {
        endpointById.set(node.engineId, node);
      }
    }

    const cache = scope.extractionCache ?? snapshot.extractionCache ?? createVerifiedExtractionCache();
    const producerByEvidence = indexProducersByEvidence(events);
    const chunkGroupsByExtraction = new Map<
      ContentHash,
      Map<string, readonly { readonly locator: KnowledgeCitation["locator"]; readonly text: string }[]>
    >();

    const grouped = new Map<string, VerifiedObservation[]>();
    const seenObsKeys = new Set<string>();

    const recordObservation = (obs: VerifiedObservation) => {
      const unitKey = obs.unit ?? "";
      const dedupeKey = `${obs.hub.stableKey}\0${obs.conflictKind}\0${obs.fieldGroup}\0${unitKey}\0${obs.evidenceRef.contentHash}\0${obs.evidenceRef.nodeStableKey}\0${obs.evidenceRef.assertionId ?? ""}\0${String(obs.value)}`;
      if (seenObsKeys.has(dedupeKey)) return;
      seenObsKeys.add(dedupeKey);
      const groupKey = `${obs.hub.stableKey}\0${obs.conflictKind}\0${obs.fieldGroup}\0${unitKey}`;
      const list = grouped.get(groupKey);
      if (list) list.push(obs);
      else grouped.set(groupKey, [obs]);
    };

    for (const edge of candidateEdges) {
      const hub = hubsByEngineId.get(edge.toEngineId!);
      const endpoint = endpointById.get(edge.fromEngineId!);
      if (hub === undefined || endpoint === undefined) continue;

      if (endpoint.label === "Passage") {
        const sourceId = stringProp(endpoint.properties.sourceId);
        const contentHash = hashProp(endpoint.properties.contentHash);
        const authorityId = stringProp(endpoint.properties.authorityId);
        if (sourceId === undefined || contentHash === undefined || authorityId === undefined) continue;
        if (graph.hidden.has(sourceId)) continue;
        if (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(sourceId)) continue;

        const original = eventIndex.ingestedByEvidenceAndHash.get(`${sourceId}\0${contentHash}`);
        const authority = eventIndex.byId.get(authorityId);
        if (original === undefined || authority === undefined) continue;
        const sourceOk = await cache.sourceMatches(contentHash, (hash) => scope.blobStore.get(hash));
        if (!sourceOk) continue;

        const producer = producerByEvidence.get(sourceId);
        const extractionId = stringProp(endpoint.properties.extractionId);
        const extractionContentHash = hashProp(endpoint.properties.extractionContentHash);
        const passageIndex = numberProp(endpoint.properties.passageIndex);
        const locatorRaw = stringProp(endpoint.properties.locator);
        if (
          extractionId === undefined ||
          extractionContentHash === undefined ||
          passageIndex === undefined ||
          !Number.isSafeInteger(passageIndex) ||
          endpoint.stableKey !== helixPassageStableKey(sourceId, extractionId, passageIndex) ||
          authority.type !== "ingestion.parse.completed" ||
          authority.payload.outputMediaType !== extractionMediaType ||
          authority.payload.outputHash !== extractionContentHash
        ) {
          continue;
        }
        let entry;
        try {
          entry = await cache.getExtraction(
            extractionContentHash,
            (hash) => scope.derivativeStore.get(hash),
            "Conflict seed extraction hash changed."
          );
        } catch {
          continue;
        }
        const passage = entry.artifact.passages[passageIndex];
        if (
          entry.textHasCredential ||
          passage === undefined ||
          entry.artifact.evidenceId !== sourceId ||
          entry.artifact.sourceContentHash !== contentHash ||
          entry.artifact.extractionId !== extractionId ||
          JSON.stringify(passage.locator) !== locatorRaw ||
          containsCredentialShapedEvidenceText(passage.text)
        ) {
          continue;
        }
        if ((passage.locator.kind !== "csv" && passage.locator.kind !== "xlsx") || !("cells" in passage.locator)) {
          continue;
        }
        const chunkGroupKey = tabularRowChunkGroupKey(passage.locator);
        if (chunkGroupKey !== undefined) {
          let groups = chunkGroupsByExtraction.get(extractionContentHash);
          if (groups === undefined) {
            const built = new Map<string, { readonly locator: KnowledgeCitation["locator"]; readonly text: string }[]>();
            for (const candidate of entry.artifact.passages) {
              const key = tabularRowChunkGroupKey(candidate.locator);
              if (key === undefined) continue;
              const list = built.get(key);
              if (list !== undefined) list.push(candidate);
              else built.set(key, [candidate]);
            }
            groups = built;
            chunkGroupsByExtraction.set(extractionContentHash, groups);
          }
          const siblings = groups.get(chunkGroupKey) ?? [];
          const mergedCells = mergeTabularRowCellsLossless(
            siblings.flatMap((sibling) =>
              "cells" in sibling.locator
                ? [{ chunkIndex: "chunkIndex" in sibling.locator ? sibling.locator.chunkIndex : undefined, cells: sibling.locator.cells }]
                : []
            )
          );
          const reassembledLines = mergedCells.map((cell) => `${cell.header}: ${cell.value}`).join("\n");
          const reassembledValues = mergedCells.map((cell) => cell.value).join(" ");
          if (
            siblings.some((sibling) => containsCredentialShapedEvidenceText(sibling.text)) ||
            containsCredentialShapedEvidenceText(reassembledLines) ||
            containsCredentialShapedEvidenceText(reassembledValues)
          ) {
            continue;
          }
          const rowHubs = [
            ...extractIdentifierHubsFromTableCells(mergedCells),
            ...siblings.flatMap((sibling) => extractIdentifierHubsFromText(sibling.text))
          ];
          if (!rowHubs.some((candidate) => candidate.stableKey === hub.stableKey)) {
            continue;
          }
        }
        const metrics = extractStructuredMetricsFromTableCells(passage.locator.cells);
        const quote = passage.text.length <= 2_000 ? passage.text : undefined;
        const sourceEventIds = [...new Set([original.id, authority.id])].sort();
        for (const metric of metrics) {
          if (metric.kind === "numeric" && metric.numericAmount !== undefined && conflictKindSet.has("quantitative-divergence")) {
            recordObservation({
              hub,
              conflictKind: "quantitative-divergence",
              fieldGroup: metric.fieldGroup,
              ...(metric.unit === undefined ? {} : { unit: metric.unit }),
              value: metric.numericAmount,
              evidenceRef: {
                evidenceId: sourceId,
                documentId: `doc:${sourceId}`,
                contentHash,
                extractionId,
                sourceKind: "tabular-row",
                nodeStableKey: endpoint.stableKey,
                fieldLabel: metric.fieldLabel,
                value: metric.numericAmount,
                ...(metric.unit === undefined ? {} : { unit: metric.unit }),
                locator: structuredClone(passage.locator),
                ...(quote === undefined ? {} : { quote }),
                ...(producer === undefined ? {} : { agencyId: producer.agencyId, agency: producer.agency }),
                sourceEventIds
              }
            });
          } else if (metric.kind === "date" && metric.isoDate !== undefined && conflictKindSet.has("date-divergence")) {
            recordObservation({
              hub,
              conflictKind: "date-divergence",
              fieldGroup: metric.fieldGroup,
              value: metric.isoDate,
              evidenceRef: {
                evidenceId: sourceId,
                documentId: `doc:${sourceId}`,
                contentHash,
                extractionId,
                sourceKind: "tabular-row",
                nodeStableKey: endpoint.stableKey,
                fieldLabel: metric.fieldLabel,
                value: metric.isoDate,
                locator: structuredClone(passage.locator),
                ...(quote === undefined ? {} : { quote }),
                ...(producer === undefined ? {} : { agencyId: producer.agencyId, agency: producer.agency }),
                sourceEventIds
              }
            });
          }
        }
        continue;
      }

      if (endpoint.label === "Assertion" || endpoint.label === "Occurrence") {
        if (endpoint.label === "Assertion" && endpoint.properties.reviewState !== "accepted") {
          continue;
        }
        const sourceId =
          stringProp(edge.properties.sourceId) ??
          stringProp(edge.properties.evidenceId) ??
          stringProp(endpoint.properties.sourceId);
        const contentHash =
          hashProp(edge.properties.contentHash) ?? hashProp(endpoint.properties.contentHash);
        const authorityId =
          stringProp(edge.properties.authorityId) ?? stringProp(endpoint.properties.authorityId);
        if (sourceId === undefined || contentHash === undefined || authorityId === undefined) continue;
        if (graph.hidden.has(sourceId)) continue;
        if (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(sourceId)) continue;

        const original = eventIndex.ingestedByEvidenceAndHash.get(`${sourceId}\0${contentHash}`);
        const authority = eventIndex.byId.get(authorityId);
        if (original === undefined || authority === undefined) continue;
        const sourceOk = await cache.sourceMatches(contentHash, (hash) => scope.blobStore.get(hash));
        if (!sourceOk) continue;

        const producer = producerByEvidence.get(sourceId);
        const edgeAssertionId = stringProp(edge.properties.assertionId);
        const assertionId = edgeAssertionId ?? stringProp(endpoint.properties.assertionId);
        const occurrenceId = stringProp(endpoint.properties.occurrenceId);

        const proposal =
          endpoint.label === "Occurrence"
            ? edgeAssertionId === undefined
              ? undefined
              : acceptedProposalsByAssertionId.get(edgeAssertionId)
            : assertionId === undefined
              ? undefined
              : acceptedProposalsByAssertionId.get(assertionId);

        if (endpoint.label === "Occurrence") {
          if (
            proposal === undefined ||
            proposal.kind !== "occurrence" ||
            occurrenceId === undefined ||
            proposal.occurrenceId !== occurrenceId
          ) {
            continue;
          }
        }

        const predicate =
          proposal?.predicate ??
          stringProp(edge.properties.predicate) ??
          stringProp(endpoint.properties.predicate) ??
          stringProp(endpoint.properties.occurrenceType) ??
          "amount";

        let verifiedLocator: KnowledgeCitation["locator"] | undefined;
        let verifiedExtractionId: string | undefined;
        let verifiedQuote: string | undefined;
        let sourceEventIds: string[] = [...new Set([original.id, authority.id])];
        let verifiedEdgeCitation:
          | {
              readonly citation: ReviewedKnowledgeProposal["evidence"][number];
              readonly citationIndex: number;
              readonly passage: { readonly locator: KnowledgeCitation["locator"]; readonly text: string };
              readonly evidenceId: string;
              readonly contentHash: ContentHash;
              readonly extractionId: string;
              readonly locator: KnowledgeCitation["locator"];
              readonly quote?: string | undefined;
              readonly producer?: { readonly agencyId: string; readonly agency: string } | undefined;
              readonly sourceEventIds: readonly string[];
            }
          | undefined;

        const verifyProposalCitation = async (
          targetProposal: ReviewedKnowledgeProposal,
          citation: ReviewedKnowledgeProposal["evidence"][number],
          citationIndex: number
        ) => {
          if (graph.hidden.has(citation.evidenceId)) return undefined;
          if (selectedEvidenceSet !== undefined && !selectedEvidenceSet.has(citation.evidenceId)) return undefined;
          if (
            !isValidContentHash(citation.sourceContentHash) ||
            !isValidContentHash(citation.extractionContentHash)
          ) {
            return undefined;
          }
          const citationOriginal = eventIndex.ingestedByEvidenceAndHash.get(
            `${citation.evidenceId}\0${citation.sourceContentHash}`
          );
          if (citationOriginal === undefined) return undefined;
          const citationSourceOk = await cache.sourceMatches(citation.sourceContentHash, (hash) =>
            scope.blobStore.get(hash)
          );
          if (!citationSourceOk) return undefined;
          let entry;
          try {
            entry = await cache.getExtraction(
              citation.extractionContentHash,
              (hash) => scope.derivativeStore.get(hash),
              "Conflict seed citation hash changed."
            );
          } catch {
            return undefined;
          }
          const passage = entry.artifact.passages[citation.passageIndex];
          if (
            entry.textHasCredential ||
            passage === undefined ||
            entry.artifact.evidenceId !== citation.evidenceId ||
            entry.artifact.sourceContentHash !== citation.sourceContentHash ||
            entry.artifact.extractionId !== citation.extractionId ||
            !passage.text.includes(citation.quote) ||
            containsCredentialShapedEvidenceText(passage.text) ||
            containsCredentialShapedEvidenceText(citation.quote)
          ) {
            return undefined;
          }
          const citationProducer = producerByEvidence.get(citation.evidenceId);
          return {
            citation,
            citationIndex,
            passage,
            evidenceId: citation.evidenceId,
            contentHash: citation.sourceContentHash,
            extractionId: citation.extractionId,
            locator: structuredClone(citation.locator),
            ...(citation.quote.length <= 2_000 ? { quote: citation.quote } : {}),
            ...(citationProducer === undefined ? {} : { producer: citationProducer }),
            sourceEventIds: [
              ...new Set([
                citationOriginal.id,
                authority.id,
                targetProposal.proposalEventId,
                ...citation.provenanceEventIds
              ])
            ].sort()
          };
        };

        if (proposal !== undefined) {
          const edgeLocatorRaw = stringProp(edge.properties.locator);
          const supportingIndex =
            edgeLocatorRaw !== undefined
              ? proposal.evidence.findIndex(
                  (item) =>
                    item.evidenceId === sourceId &&
                    item.sourceContentHash === contentHash &&
                    JSON.stringify(item.locator) === edgeLocatorRaw
                )
              : proposal.evidence.findIndex(
                  (item) => item.evidenceId === sourceId && item.sourceContentHash === contentHash
                );
          if (supportingIndex < 0) {
            continue;
          }
          const verified = await verifyProposalCitation(
            proposal,
            proposal.evidence[supportingIndex]!,
            supportingIndex
          );
          if (verified === undefined) {
            continue;
          }
          verifiedEdgeCitation = verified;
          verifiedLocator = verified.locator;
          verifiedExtractionId = verified.extractionId;
          verifiedQuote = verified.quote;
          sourceEventIds = [...verified.sourceEventIds];
        } else {
          const packVersionsRaw = stringProp(endpoint.properties.packVersionsJson);
          if (packVersionsRaw?.includes('"knowledge"')) {
            continue;
          }
          const objectRaw = stringProp(endpoint.properties.objectJson);
          if (objectRaw !== undefined && containsCredentialShapedEvidenceText(objectRaw)) {
            continue;
          }
          verifiedLocator = parseLocatorJson(stringProp(edge.properties.locator));
        }

        const resolveProposalMetricCitation = async (
          targetProposal: ReviewedKnowledgeProposal,
          groundedValue: Exclude<KnowledgeValue, { type: "entity" }>
        ) => {
          const usDateOrder = eventIndex.usesUSDateOrder(scope.workspaceId, authorityId);
          const dateIndex =
            groundedValue.type === "date" ? groundedValue.normalization?.citationIndex : undefined;
          const matchesCitation = (
            citationIndex: number,
            quote: string,
            passageText: string
          ): boolean =>
            (dateIndex === undefined || dateIndex === citationIndex) &&
            matchGroundedValue(groundedValue, quote, usDateOrder, passageText) !== undefined;

          if (
            verifiedEdgeCitation !== undefined &&
            matchesCitation(
              verifiedEdgeCitation.citationIndex,
              verifiedEdgeCitation.citation.quote,
              verifiedEdgeCitation.passage.text
            )
          ) {
            return verifiedEdgeCitation;
          }
          for (const [citationIndex, candidate] of targetProposal.evidence.entries()) {
            if (verifiedEdgeCitation !== undefined && citationIndex === verifiedEdgeCitation.citationIndex) {
              continue;
            }
            if (dateIndex !== undefined && dateIndex !== citationIndex) continue;
            const verified = await verifyProposalCitation(targetProposal, candidate, citationIndex);
            if (
              verified !== undefined &&
              matchesCitation(citationIndex, verified.citation.quote, verified.passage.text)
            ) {
              return verified;
            }
          }
          return undefined;
        };

        const proposalNumericMetric =
          proposal === undefined ? undefined : extractProposalNumericMetric(proposal);
        const numericAmount =
          proposal !== undefined
            ? proposalNumericMetric?.numericAmount
            : (canonicalNumericAmount(endpoint.properties.numericAmount) ??
                canonicalNumericAmount(edge.properties.numericAmount));
        const numericUnit =
          proposal !== undefined
            ? proposalNumericMetric?.unit
            : normalizeMetricUnit(stringProp(edge.properties.numericUnit), predicate);
        const proposalDateMetric =
          proposal === undefined ? undefined : extractProposalDateMetric(proposal);
        const isoDate =
          proposal !== undefined
            ? proposalDateMetric?.isoDate
            : (canonicalIsoDate(endpoint.properties.isoDate) ?? canonicalIsoDate(edge.properties.isoDate));

        const sortedEventIds = [...new Set(sourceEventIds)].sort();
        const sourceKind: "assertion" | "occurrence" = endpoint.label === "Occurrence" ? "occurrence" : "assertion";

        if (numericAmount !== undefined && conflictKindSet.has("quantitative-divergence")) {
          const metricCitation =
            proposal !== undefined && proposalNumericMetric !== undefined
              ? await resolveProposalMetricCitation(proposal, proposalNumericMetric.groundedValue)
              : undefined;
          if (proposal === undefined || metricCitation !== undefined) {
            const metricEvidenceId = metricCitation?.evidenceId ?? sourceId;
            const metricContentHash = metricCitation?.contentHash ?? contentHash;
            const metricExtractionId = metricCitation?.extractionId ?? verifiedExtractionId;
            const metricLocator = metricCitation?.locator ?? verifiedLocator;
            const metricQuote = metricCitation?.quote ?? verifiedQuote;
            const metricProducer = metricCitation !== undefined ? metricCitation.producer : producer;
            const metricEventIds = metricCitation?.sourceEventIds ?? sortedEventIds;
            const fieldGroup =
              proposalNumericMetric !== undefined
                ? quantitativeFieldGroupForLabel(proposalNumericMetric.predicate, numericUnit)
                : (stringProp(edge.properties.numericFieldGroup) ??
                    quantitativeFieldGroupForLabel(predicate, numericUnit));
            recordObservation({
              hub,
              conflictKind: "quantitative-divergence",
              fieldGroup,
              ...(numericUnit === undefined ? {} : { unit: numericUnit }),
              value: numericAmount,
              evidenceRef: {
                evidenceId: metricEvidenceId,
                documentId: `doc:${metricEvidenceId}`,
                contentHash: metricContentHash,
                ...(metricExtractionId === undefined ? {} : { extractionId: metricExtractionId }),
                sourceKind,
                nodeStableKey: endpoint.stableKey,
                ...(assertionId === undefined ? {} : { assertionId }),
                ...(occurrenceId === undefined ? {} : { occurrenceId }),
                predicate,
                value: numericAmount,
                ...(numericUnit === undefined ? {} : { unit: numericUnit }),
                ...(metricLocator === undefined ? {} : { locator: metricLocator }),
                ...(metricQuote === undefined ? {} : { quote: metricQuote }),
                ...(metricProducer === undefined
                  ? {}
                  : { agencyId: metricProducer.agencyId, agency: metricProducer.agency }),
                sourceEventIds: metricEventIds
              }
            });
          }
        }

        if (isoDate !== undefined && conflictKindSet.has("date-divergence")) {
          const dateCitation =
            proposal !== undefined && proposalDateMetric !== undefined
              ? await resolveProposalMetricCitation(proposal, proposalDateMetric.groundedValue)
              : undefined;
          if (proposal === undefined || dateCitation !== undefined) {
            const dateEvidenceId = dateCitation?.evidenceId ?? sourceId;
            const dateContentHash = dateCitation?.contentHash ?? contentHash;
            const dateExtractionId = dateCitation?.extractionId ?? verifiedExtractionId;
            const dateLocator = dateCitation?.locator ?? verifiedLocator;
            const dateQuote = dateCitation?.quote ?? verifiedQuote;
            const dateProducer = dateCitation !== undefined ? dateCitation.producer : producer;
            const dateEventIds = dateCitation?.sourceEventIds ?? sortedEventIds;
            const fieldGroup =
              proposal !== undefined
                ? dateFieldGroupForLabel(proposal.predicate)
                : (stringProp(edge.properties.dateFieldGroup) ?? dateFieldGroupForLabel(predicate));
            recordObservation({
              hub,
              conflictKind: "date-divergence",
              fieldGroup,
              value: isoDate,
              evidenceRef: {
                evidenceId: dateEvidenceId,
                documentId: `doc:${dateEvidenceId}`,
                contentHash: dateContentHash,
                ...(dateExtractionId === undefined ? {} : { extractionId: dateExtractionId }),
                sourceKind,
                nodeStableKey: endpoint.stableKey,
                ...(assertionId === undefined ? {} : { assertionId }),
                ...(occurrenceId === undefined ? {} : { occurrenceId }),
                predicate,
                value: isoDate,
                ...(dateLocator === undefined ? {} : { locator: dateLocator }),
                ...(dateQuote === undefined ? {} : { quote: dateQuote }),
                ...(dateProducer === undefined
                  ? {}
                  : { agencyId: dateProducer.agencyId, agency: dateProducer.agency }),
                sourceEventIds: dateEventIds
              }
            });
          }
        }
      }
    }

    const seeds: AdvisoryConflictSeed[] = [];
    let anyRefsTruncated = false;

    for (const observations of grouped.values()) {
      if (observations.length < 2) continue;
      const first = observations[0]!;
      const valuesByHash = new Map<ContentHash, Set<number | string>>();
      const allValues = new Set<number | string>();
      const agencyIds = new Set<string>();

      for (const obs of observations) {
        allValues.add(obs.value);
        let docValues = valuesByHash.get(obs.evidenceRef.contentHash);
        if (docValues === undefined) {
          docValues = new Set();
          valuesByHash.set(obs.evidenceRef.contentHash, docValues);
        }
        docValues.add(obs.value);
        if (obs.evidenceRef.agencyId !== undefined) {
          agencyIds.add(obs.evidenceRef.agencyId);
        }
      }

      if (valuesByHash.size < minDistinctDocuments || allValues.size < 2) continue;
      const perDocSignatures = new Set(
        [...valuesByHash.values()].map((set) => JSON.stringify([...set].sort(compareConflictValues)))
      );
      if (perDocSignatures.size < 2) continue;

      const sortedValues = [...allValues].sort(compareConflictValues);
      const divergenceScore = computeDivergenceScore(first.conflictKind, sortedValues);

      const sortedRefs = observations
        .map((obs) => obs.evidenceRef)
        .sort(
          (left, right) =>
            left.contentHash.localeCompare(right.contentHash) ||
            left.evidenceId.localeCompare(right.evidenceId) ||
            left.nodeStableKey.localeCompare(right.nodeStableKey) ||
            (left.assertionId ?? "").localeCompare(right.assertionId ?? "") ||
            compareConflictValues(left.value, right.value)
        );
      const boundedRefs = boundEvidenceRefsByHash(sortedRefs, MAX_REFS_PER_SEED);
      if (boundedRefs.length < sortedRefs.length) {
        anyRefsTruncated = true;
      }

      seeds.push({
        seedId: `seed:${first.conflictKind}:${first.hub.stableKey}:${first.fieldGroup}${first.unit === undefined ? "" : `:${first.unit}`}`,
        conflictKind: first.conflictKind,
        hubKey: first.hub.stableKey,
        hubKind: first.hub.hubKind,
        hubDisplayValue: first.hub.displayValue,
        fieldGroup: first.fieldGroup,
        ...(first.unit === undefined ? {} : { unit: first.unit }),
        distinctDocumentCount: valuesByHash.size,
        distinctAgencyCount: agencyIds.size,
        divergenceScore,
        values: sortedValues,
        evidenceRefs: boundedRefs
      });
    }

    seeds.sort(
      (left, right) =>
        right.distinctDocumentCount - left.distinctDocumentCount ||
        right.distinctAgencyCount - left.distinctAgencyCount ||
        right.divergenceScore - left.divergenceScore ||
        left.hubKey.localeCompare(right.hubKey) ||
        left.conflictKind.localeCompare(right.conflictKind) ||
        left.seedId.localeCompare(right.seedId)
    );

    const end = offset + limit;
    const pageSeeds = seeds.slice(offset, end);
    const hasMore = seeds.length > end;
    return {
      seeds: pageSeeds,
      totalCount: seeds.length,
      omittedCount: Math.max(0, seeds.length - pageSeeds.length),
      truncated: hasMore || hubScanTruncated || anyRefsTruncated,
      ...(hasMore ? { nextCursor: `${cursorScope}/${end}` } : {})
    };
  }, { readsAssertionNodes: true });
}

function compareConflictValues(left: number | string, right: number | string): number {
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return String(left).localeCompare(String(right));
}

function computeDivergenceScore(
  conflictKind: AdvisoryConflictKind,
  sortedValues: readonly (number | string)[]
): number {
  if (sortedValues.length < 2) return 0;
  if (conflictKind === "quantitative-divergence") {
    const min = Number(sortedValues[0]!);
    const max = Number(sortedValues.at(-1)!);
    const spread = Math.max(0, max - min);
    const relative = spread / Math.max(Math.abs(min), 1);
    return Math.round((relative * 100 + Math.log10(1 + spread)) * 1000) / 1000;
  }
  const earliest = Date.parse(String(sortedValues[0]!));
  const latest = Date.parse(String(sortedValues.at(-1)!));
  if (!Number.isFinite(earliest) || !Number.isFinite(latest)) return 0;
  return Math.max(0, Math.round((latest - earliest) / 86_400_000));
}

function boundEvidenceRefsByHash(
  refs: readonly ConflictSeedEvidenceRef[],
  maxRefs: number
): readonly ConflictSeedEvidenceRef[] {
  if (refs.length <= maxRefs) return refs;
  const kept: ConflictSeedEvidenceRef[] = [];
  const seenHashes = new Set<ContentHash>();
  const deferred: ConflictSeedEvidenceRef[] = [];
  for (const ref of refs) {
    if (!seenHashes.has(ref.contentHash) && kept.length < maxRefs) {
      seenHashes.add(ref.contentHash);
      kept.push(ref);
    } else {
      deferred.push(ref);
    }
  }
  for (const ref of deferred) {
    if (kept.length >= maxRefs) break;
    kept.push(ref);
  }
  return kept;
}

function verifyHubNode(raw: StoredHelixNode): VerifiedHubRecord | undefined {
  if (raw.engineId === undefined || raw.label !== identifierHubLabel || raw.properties.derivedAdvisory !== true) {
    return undefined;
  }
  const hubKind = stringProp(raw.properties.hubKind);
  const normalizedValue = stringProp(raw.properties.normalizedValue);
  if (
    hubKind === undefined ||
    !identifierHubKinds.includes(hubKind as IdentifierHubKind) ||
    normalizedValue === undefined ||
    raw.stableKey !== identifierHubStableKey(hubKind as IdentifierHubKind, normalizedValue)
  ) {
    return undefined;
  }
  const displayValue =
    stringProp(raw.properties.displayValue) ??
    canonicalHubDisplayValue(hubKind as IdentifierHubKind, normalizedValue);
  if (containsCredentialShapedEvidenceText(displayValue)) return undefined;
  return {
    engineId: raw.engineId,
    stableKey: raw.stableKey,
    hubKind: hubKind as IdentifierHubKind,
    normalizedValue,
    displayValue
  };
}

function edgeMatchesConflictKinds(
  edge: StoredHelixEdge,
  conflictKindSet: ReadonlySet<AdvisoryConflictKind>
): boolean {
  const hasNumeric = edge.properties.numericAmount !== undefined;
  const hasDate = edge.properties.isoDate !== undefined;
  const hasTabularJson = typeof edge.properties.tabularMetricsJson === "string";
  if (!hasNumeric && !hasDate && !hasTabularJson) return false;
  if (conflictKindSet.has("quantitative-divergence") && hasNumeric) return true;
  if (conflictKindSet.has("date-divergence") && hasDate) return true;
  if (hasTabularJson && !hasNumeric && !hasDate) return true;
  return false;
}

async function readIndexedHubs(
  scope: InvestigativeReadScope,
  graph: InvestigativeReadSnapshot["graph"],
  hubKeys: readonly string[] | undefined,
  hubKinds: readonly IdentifierHubKind[] | undefined
): Promise<{ readonly hubs: readonly StoredHelixNode[]; readonly truncated: boolean }> {
  const byKey = new Map<string, StoredHelixNode>();
  let truncated = false;

  if (hubKeys !== undefined) {
    for (let offset = 0; offset < hubKeys.length; offset += HELIX_MAX_FILTER_POINT_READS) {
      const remaining = MAX_SCANNED_HUBS - byKey.size;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const chunk = hubKeys.slice(offset, offset + HELIX_MAX_FILTER_POINT_READS);
      const predicate =
        chunk.length === 1 ? Predicate.eq("stableKey", chunk[0]!) : Predicate.isIn("stableKey", [...chunk]);
      const batch = readBatch()
        .varAs(
          "hubs",
          graph
            .start(identifierHubLabel)
            .where(predicate)
            .dedup()
            .orderBy("stableKey", Order.Asc)
            .limit(remaining + 1)
            .valueMap()
        )
        .returning(["hubs"]);
      const result = await scope.client.executeRead<Record<string, unknown>>(batch);
      const rows = decodeHubNodes(result.hubs, scope.databaseName, remaining + 1);
      if (rows.length > remaining) truncated = true;
      for (const row of rows.slice(0, remaining)) {
        if (hubKinds !== undefined && !hubKinds.includes(row.properties.hubKind as IdentifierHubKind)) continue;
        byKey.set(row.stableKey, row);
      }
    }
    return { hubs: [...byKey.values()], truncated };
  }

  if (hubKinds === undefined) {
    const firstBatch = readBatch()
      .varAs(
        "hubs",
        graph
          .start(identifierHubLabel)
          .dedup()
          .orderBy("stableKey", Order.Asc)
          .limit(HELIX_MAX_FILTER_POINT_READS)
          .valueMap()
      )
      .returning(["hubs"]);
    const firstResult = await scope.client.executeRead<Record<string, unknown>>(firstBatch);
    const firstPage = decodeHubNodes(firstResult.hubs, scope.databaseName, HELIX_MAX_FILTER_POINT_READS);
    if (firstPage.length < HELIX_MAX_FILTER_POINT_READS) {
      return { hubs: firstPage, truncated: false };
    }
  }

  const orderedKinds =
    hubKinds === undefined
      ? CONFLICT_SEED_HUB_KIND_ORDER
      : CONFLICT_SEED_HUB_KIND_ORDER.filter((kind) => hubKinds.includes(kind));

  for (const kind of orderedKinds) {
    let afterStableKey: string | undefined;
    while (true) {
      const remaining = MAX_SCANNED_HUBS - byKey.size;
      if (remaining <= 0) {
        const probeBatch = readBatch()
          .varAs(
            "hubs",
            graph
              .start(identifierHubLabel)
              .where(Predicate.eq("hubKind", kind))
              .dedup()
              .orderBy("stableKey", Order.Asc)
              .limit(1)
              .valueMap()
          )
          .returning(["hubs"]);
        const probeResult = await scope.client.executeRead<Record<string, unknown>>(probeBatch);
        const probePage = decodeHubNodes(probeResult.hubs, scope.databaseName, 1);
        if (probePage.length > 0) truncated = true;
        break;
      }
      const fetchLimit = Math.min(HELIX_MAX_FILTER_POINT_READS, remaining + 1);
      let traversal = graph.start(identifierHubLabel).where(Predicate.eq("hubKind", kind));
      if (afterStableKey !== undefined) {
        traversal = traversal.where(Predicate.gt("stableKey", afterStableKey));
      }
      const batch = readBatch()
        .varAs("hubs", traversal.dedup().orderBy("stableKey", Order.Asc).limit(fetchLimit).valueMap())
        .returning(["hubs"]);
      const result = await scope.client.executeRead<Record<string, unknown>>(batch);
      const page = decodeHubNodes(result.hubs, scope.databaseName, fetchLimit);
      if (page.length === 0) break;
      if (byKey.size + page.length > MAX_SCANNED_HUBS) {
        for (const row of page.slice(0, MAX_SCANNED_HUBS - byKey.size)) {
          byKey.set(row.stableKey, row);
        }
        truncated = true;
        break;
      }
      for (const row of page) byKey.set(row.stableKey, row);
      if (page.length < fetchLimit) break;
      const lastKey = page.at(-1)!.stableKey;
      if (afterStableKey !== undefined && lastKey <= afterStableKey) {
        truncated = true;
        break;
      }
      afterStableKey = lastKey;
    }
    if (truncated) break;
  }

  return { hubs: [...byKey.values()], truncated };
}

function decodeHubNodes(raw: unknown, databaseName: string, max: number): readonly StoredHelixNode[] {
  if (!Array.isArray(raw) || raw.length > max) {
    throw new Error("Invalid bounded Helix result.");
  }
  const nodes = storedNodesFromReadRows(raw, databaseName, identifierHubLabel);
  for (const node of nodes) {
    if (node.properties._db !== databaseName || node.label !== identifierHubLabel || !node.stableKey) {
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
