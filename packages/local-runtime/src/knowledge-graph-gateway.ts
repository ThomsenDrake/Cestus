import {
  HELIX_MAX_FILTER_POINT_READS, sha256ContentHash,
  type HelixGraphTransport, type StoredHelixEdge, type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import type { MountedWorkspace } from "../../ingestion/src/mount-contract.js";
import type { ActorRef } from "../../ontology/src/contracts.js";
import { assertHelixProjectionVersion, createCestusHelixWriter } from "../../ontology/src/helix-adapter.js";
import { helixPassageStableKey } from "../../ontology/src/helix-knowledge-replay.js";
import { helixEntityLabel } from "../../ontology/src/helix-schema.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import type { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import type { KnowledgeWorkspaceDto } from "../../ontology/src/knowledge-projection.js";

const GATEWAY_PAGE_SIZE = HELIX_MAX_FILTER_POINT_READS;
const GATEWAY_GROUP_BATCH_SIZE = 64;

async function readPaginatedNodesByLabel(
  transport: HelixGraphTransport,
  databaseName: string,
  label: string
): Promise<readonly StoredHelixNode[]> {
  if (!transport.findNodesByLabelPage) {
    return await transport.findNodesByLabel(databaseName, label);
  }
  const collected: StoredHelixNode[] = [];
  let afterStableKey: string | undefined;
  while (true) {
    const page = await transport.findNodesByLabelPage(databaseName, label, {
      limit: GATEWAY_PAGE_SIZE,
      ...(afterStableKey === undefined ? {} : { afterStableKey })
    });
    if (page.length === 0) break;
    collected.push(...page);
    if (page.length < GATEWAY_PAGE_SIZE) break;
    const nextCursor = page.at(-1)!.stableKey;
    if (afterStableKey !== undefined && nextCursor <= afterStableKey) break;
    afterStableKey = nextCursor;
  }
  return collected;
}

async function readPaginatedEdgesByLabel(
  transport: HelixGraphTransport,
  databaseName: string,
  edgeLabel: string
): Promise<readonly StoredHelixEdge[]> {
  if (!transport.findEdgesByLabelPage) {
    return await transport.findEdgesByLabel(databaseName, edgeLabel);
  }
  const collected: StoredHelixEdge[] = [];
  let afterStableKey: string | undefined;
  while (true) {
    const page = await transport.findEdgesByLabelPage(databaseName, edgeLabel, {
      limit: GATEWAY_PAGE_SIZE,
      ...(afterStableKey === undefined ? {} : { afterStableKey })
    });
    if (page.length === 0) break;
    collected.push(...page);
    if (page.length < GATEWAY_PAGE_SIZE) break;
    const nextCursor = page.at(-1)!.stableKey;
    if (afterStableKey !== undefined && nextCursor <= afterStableKey) break;
    afterStableKey = nextCursor;
  }
  return collected;
}

async function readTargetedNodes(
  transport: HelixGraphTransport,
  databaseName: string,
  selectors: readonly { readonly label: string; readonly stableKey: string }[]
): Promise<readonly StoredHelixNode[]> {
  if (selectors.length === 0) return [];
  const unique = new Map<string, { readonly label: string; readonly stableKey: string }>();
  for (const selector of selectors) {
    unique.set(`${selector.label}\0${selector.stableKey}`, selector);
  }
  const deduped = [...unique.values()];
  if (transport.findNodeGroups) {
    const collected: StoredHelixNode[] = [];
    for (let offset = 0; offset < deduped.length; offset += GATEWAY_GROUP_BATCH_SIZE) {
      const groups = await transport.findNodeGroups(databaseName, deduped.slice(offset, offset + GATEWAY_GROUP_BATCH_SIZE));
      for (const group of groups) collected.push(...group);
    }
    return collected;
  }
  const labels = [...new Set(deduped.map((selector) => selector.label))];
  const groups = await Promise.all(labels.map((label) => readPaginatedNodesByLabel(transport, databaseName, label)));
  return groups.flat();
}

export class KnowledgeGraphUnavailable extends Error {}

export type ReadWorkspaceKnowledge = (
  workspace: MountedWorkspace, actor: ActorRef, authority: KnowledgeService
) => Promise<KnowledgeWorkspaceDto>;

export function createKnowledgeGraphGateway(
  transport: HelixGraphTransport, databaseFor: (workspace: MountedWorkspace) => string
): ReadWorkspaceKnowledge {
  return async (workspace, actor, authority) => {
    if (actor.kind !== "human") throw new KnowledgeGraphUnavailable();
    try {
      const databaseName = databaseFor(workspace);
      const writer = createCestusHelixWriter(transport, databaseName);
      const events = await workspace.ledger.readAll();
      const head = ledgerWatermarkFromEvents(events);
      const health = await transport.healthCheck();
      if (!health.ok || !health.ready) throw new KnowledgeGraphUnavailable();
      const initial = await writer.readLatestWatermark();
      assertHelixWatermarkCurrent(databaseName, head, initial);
      await assertHelixProjectionVersion(writer, initial?.revision ?? 0);
      const schemas = new Map<string, Extract<typeof events[number], { type: "knowledge.schema.recorded" }>["payload"]>();
      const proposalEvents = new Map<string, Extract<typeof events[number], { type: "knowledge.proposed" }>>();
      const currentReview = new Map<string, Extract<typeof events[number], { type: "knowledge.reviewed" }>>();
      const validAcceptances = new Set<string>();
      const entitySelectors: { readonly label: string; readonly stableKey: string }[] = [];
      const matterSelectors: { readonly label: string; readonly stableKey: string }[] = [];
      const occurrenceSelectors: { readonly label: string; readonly stableKey: string }[] = [];
      const hypothesisSelectors: { readonly label: string; readonly stableKey: string }[] = [];
      let hasV1AcceptedAssertion = false;
      let hasRelationship = false;
      let hasMembership = false;
      let hasMentionBinding = false;
      let hasOccurrence = false;
      for (const event of events) {
        if (event.type === "knowledge.schema.recorded" && !schemas.has(event.payload.schemaId))
          schemas.set(event.payload.schemaId, event.payload);
        if (event.type === "knowledge.proposed") {
          proposalEvents.set(event.payload.assertionId, event);
          if (schemas.get(event.payload.schemaId)?.predicates.some(predicate => predicate.name === event.payload.predicate &&
              predicate.kind === event.payload.kind && predicate.valueType === event.payload.value.type))
            validAcceptances.add(event.id);
          if (event.payload.kind === "relationship") hasRelationship = true;
          if (event.payload.kind === "occurrence" && event.payload.occurrenceId) {
            hasOccurrence = true;
            occurrenceSelectors.push({ label: "Occurrence", stableKey: `occurrence:${event.payload.occurrenceId}` });
          }
        }
        if (event.type === "knowledge.reviewed" && event.payload.action !== "dispute" &&
            proposalEvents.get(event.payload.assertionId)?.id === event.payload.proposalEventId &&
            (event.payload.action !== "accept" || validAcceptances.has(event.payload.proposalEventId)))
          currentReview.set(event.payload.proposalEventId, event);
        if (event.type === "assertion.accepted") hasV1AcceptedAssertion = true;
        if (event.type === "entity.resolved") {
          entitySelectors.push({ label: helixEntityLabel(event.payload.entityType), stableKey: `entity:${event.payload.entityId}` });
        }
        if (event.type === "knowledge.mention.bound") {
          hasMentionBinding = true;
          entitySelectors.push({ label: helixEntityLabel(event.payload.entityType), stableKey: `entity:${event.payload.entityId}` });
        }
        if (event.type === "relationship.accepted") hasRelationship = true;
        if (event.type === "investigation.created") {
          matterSelectors.push({ label: "Matter", stableKey: `matter:${event.payload.caseId}` });
        }
        if (event.type === "investigation.membership.changed") hasMembership = true;
        if (event.type === "investigation.hypothesis.recorded") {
          hypothesisSelectors.push({ label: "Hypothesis", stableKey: `hypothesis:${event.payload.hypothesisId}` });
        }
      }
      const hasAcceptedV2 = [...currentReview.values()].some((event) => event.payload.action === "accept");
      const hasAssertions = hasAcceptedV2 || hasV1AcceptedAssertion;
      const [assertions, citations, entities, relationships, matters, memberships, mentions, occurrences, supports, hypotheses] =
        await Promise.all([
          hasAssertions ? readPaginatedNodesByLabel(transport, databaseName, "Assertion") : Promise.resolve([]),
          hasAcceptedV2 ? readPaginatedEdgesByLabel(transport, databaseName, "CITES") : Promise.resolve([]),
          readTargetedNodes(transport, databaseName, entitySelectors),
          hasRelationship ? readPaginatedEdgesByLabel(transport, databaseName, "RELATES_TO") : Promise.resolve([]),
          readTargetedNodes(transport, databaseName, matterSelectors),
          hasMembership ? readPaginatedEdgesByLabel(transport, databaseName, "MATTER_INCLUDES") : Promise.resolve([]),
          hasMentionBinding ? readPaginatedEdgesByLabel(transport, databaseName, "BOUND_TO") : Promise.resolve([]),
          readTargetedNodes(transport, databaseName, occurrenceSelectors),
          hasOccurrence ? readPaginatedEdgesByLabel(transport, databaseName, "SUPPORTS_OCCURRENCE") : Promise.resolve([]),
          readTargetedNodes(transport, databaseName, hypothesisSelectors)
        ]);
      const assertById = new Map(assertions.filter(row => row.properties.reviewState === "accepted")
        .map(row => [row.properties.assertionId, row]));
      const citationKeys = new Set(citations.map(row => JSON.stringify([
        row.properties.assertionId, row.toStableKey, row.properties.evidenceId, row.properties.contentHash, row.properties.quoteHash
      ])));
      const candidates = events.filter(event => {
        if (event.type !== "knowledge.proposed") return true;
        const proposal = event.payload;
        if (proposal.workspaceId !== workspace.workspaceId || proposalEvents.get(proposal.assertionId)?.id !== event.id) return false;
        const accept = currentReview.get(event.id);
        if (accept?.payload.action !== "accept") return true;
        const row = assertById.get(proposal.assertionId);
        if (!row || row.properties.predicate !== proposal.predicate ||
            typeof row.properties.eventIdsJson !== "string") return false;
        const provenance: unknown = JSON.parse(row.properties.eventIdsJson);
        if (!Array.isArray(provenance) || !provenance.includes(accept.id) ||
            !provenance.includes(event.id)) return false;
        return proposal.evidence.every(citation => citationKeys.has(JSON.stringify([
          proposal.assertionId, helixPassageStableKey(citation.evidenceId, citation.extractionId, citation.passageIndex),
          citation.evidenceId, citation.sourceContentHash, sha256ContentHash(citation.quote)
        ])));
      });
      const authorized = await authority.readCandidateProjection(candidates, actor, head.revision);
      assertHelixWatermarkCurrent(databaseName, head, await writer.readLatestWatermark());
      assertHelixWatermarkCurrent(databaseName, ledgerWatermarkFromEvents(await workspace.ledger.readAll()), initial);
      const proposals = authorized.proposals;
      const accepted = new Set(proposals.filter(p => p.reviewState === "accepted").map(p => p.assertionId));
      const graphBindings = authorized.bindings.filter(binding => accepted.has(binding.assertionId) &&
        mentions.some(row => row.fromStableKey === `mention:${binding.mentionId}` &&
          row.toStableKey === `entity:${binding.entityId}` && row.properties.assertionId === binding.assertionId));
      const entityById = new Map(entities.map(row => [row.properties.entityId, row]));
      const namedEntities = authorized.entities.filter(entity => {
        const node = entityById.get(entity.entityId);
        return node?.stableKey === `entity:${entity.entityId}` && node.properties.entityType === entity.entityType &&
          (graphBindings.some(binding => binding.entityId === entity.entityId && binding.label === entity.canonicalLabel) ||
            (node.properties.canonicalLabel === entity.canonicalLabel &&
              entity.assertionIds.some(id => accepted.has(id) || !authorized.proposals.some(p => p.assertionId === id))));
      });
      const entityIds = new Set(namedEntities.map(entity => entity.entityId));
      const cases = authorized.cases.filter(matter => matters.some(row =>
        row.stableKey === `matter:${matter.caseId}` && row.properties.title === matter.title &&
        events.some(event => event.id === row.properties.sourceEventId && event.type === "investigation.created" &&
          event.payload.caseId === matter.caseId)));
      const caseIds = new Set(cases.map(matter => matter.caseId));
      const currentMemberships = authorized.memberships.filter(member => {
        if (!caseIds.has(member.caseId)) return false;
        const target = member.targetKind === "knowledge" ? accepted.has(member.targetId) && assertById.get(member.targetId)?.stableKey
          : member.targetKind === "entity" ? entityIds.has(member.targetId) && `entity:${member.targetId}`
          : `doc:${member.targetId}`;
        const event = events.findLast(item => item.type === "investigation.membership.changed" &&
          item.payload.caseId === member.caseId && item.payload.targetKind === member.targetKind && item.payload.targetId === member.targetId);
        return target && event && memberships.some(row => row.stableKey === `membership:${event.id}` &&
          row.fromStableKey === `matter:${member.caseId}` && row.toStableKey === target);
      });
      const bindings = graphBindings.filter(binding => entityIds.has(binding.entityId));
      const allowedBindings = new Set(bindings.map(binding => binding.mentionId));
      return {
        ...authorized,
        proposals: proposals.map(({ subjectEntityId, objectEntityId, ...proposal }) => ({
          ...proposal,
          ...(subjectEntityId && entityIds.has(subjectEntityId) &&
            (!proposal.subjectMentionId || allowedBindings.has(proposal.subjectMentionId)) ? { subjectEntityId } : {}),
          ...(objectEntityId && entityIds.has(objectEntityId) ? { objectEntityId } : {})
        })),
        cases,
        selectedCaseId: authorized.selectedCaseId && caseIds.has(authorized.selectedCaseId) ? authorized.selectedCaseId : null,
        memberships: currentMemberships,
        bindings,
        entities: namedEntities,
        relationships: authorized.relationships.filter(edge => entityIds.has(edge.fromEntityId) && entityIds.has(edge.toEntityId) &&
          relationships.some(row => row.properties.relationshipId === edge.relationshipId &&
            row.properties.fromEntityId === edge.fromEntityId && row.properties.toEntityId === edge.toEntityId &&
            row.properties.relationshipType === edge.relationshipType)),
        occurrences: authorized.occurrences.flatMap(occurrence => {
          const key = `occurrence:${occurrence.occurrenceId}`;
          if (!occurrences.some(row => row.stableKey === key)) return [];
          const assertionIds = occurrence.assertionIds.filter(id => accepted.has(id) && supports.some(edge =>
            edge.fromStableKey === assertById.get(id)?.stableKey && edge.toStableKey === key));
          if (assertionIds.length === 0 || assertionIds.at(-1) !== occurrence.assertionIds.at(-1)) return [];
          return [{ ...occurrence, assertionIds }];
        }),
        hypotheses: authorized.hypotheses.filter(hypothesis => caseIds.has(hypothesis.caseId) &&
          hypotheses.some(row => row.stableKey === `hypothesis:${hypothesis.hypothesisId}` &&
            row.properties.statement === hypothesis.statement)).map(hypothesis => ({
              ...hypothesis,
              currentSupporting: hypothesis.currentSupporting.filter(id => accepted.has(id)),
              currentContradicting: hypothesis.currentContradicting.filter(id => accepted.has(id))
            }))
      };
    } catch {
      throw new KnowledgeGraphUnavailable("The Helix ontology is not available at the current workspace revision.");
    }
  };
}
