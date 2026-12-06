import { sha256ContentHash, type HelixGraphTransport } from "../../helix-contrib/src/index.js";
import type { MountedWorkspace } from "../../ingestion/src/mount-contract.js";
import type { ActorRef } from "../../ontology/src/contracts.js";
import { createCestusHelixWriter } from "../../ontology/src/helix-adapter.js";
import { helixPassageStableKey } from "../../ontology/src/helix-knowledge-replay.js";
import { helixEntityLabels } from "../../ontology/src/helix-schema.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import type { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import type { KnowledgeWorkspaceDto } from "../../ontology/src/knowledge-projection.js";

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
      const [assertions, citations, entities, relationships, matters, memberships, mentions, occurrences, supports, hypotheses] =
        await Promise.all([
          writer.findNodesByLabel("Assertion"), writer.findEdgesByLabel("CITES"),
          Promise.all(helixEntityLabels.map(label => writer.findNodesByLabel(label))).then(rows => rows.flat()),
          writer.findEdgesByLabel("RELATES_TO"), writer.findNodesByLabel("Matter"),
          writer.findEdgesByLabel("MATTER_INCLUDES"), writer.findEdgesByLabel("BOUND_TO"),
          writer.findNodesByLabel("Occurrence"), writer.findEdgesByLabel("SUPPORTS_OCCURRENCE"),
          writer.findNodesByLabel("Hypothesis")
        ]);
      const authorized = await authority.read(actor);
      assertHelixWatermarkCurrent(databaseName, head, await writer.readLatestWatermark());
      assertHelixWatermarkCurrent(databaseName, ledgerWatermarkFromEvents(await workspace.ledger.readAll()), initial);
      if (authorized.revision !== head.revision || authorized.workspaceId !== workspace.workspaceId)
        throw new KnowledgeGraphUnavailable();

      const assertById = new Map(assertions.filter(row => row.properties.reviewState === "accepted")
        .map(row => [row.properties.assertionId, row]));
      const citationKeys = new Set(citations.map(row => JSON.stringify([
        row.properties.assertionId, row.toStableKey, row.properties.evidenceId, row.properties.contentHash, row.properties.quoteHash
      ])));
      const proposals = authorized.proposals.filter(proposal => {
        if (proposal.workspaceId !== workspace.workspaceId) return false;
        if (proposal.reviewState !== "accepted") return true;
        const row = assertById.get(proposal.assertionId);
        const accept = proposal.history.findLast(review => review.action === "accept");
        if (!row || row.properties.predicate !== proposal.predicate ||
            !accept || typeof row.properties.eventIdsJson !== "string") return false;
        const provenance: unknown = JSON.parse(row.properties.eventIdsJson);
        if (!Array.isArray(provenance) || !provenance.includes(accept.eventId) ||
            !provenance.includes(proposal.proposalEventId)) return false;
        return proposal.evidence.every(citation => citationKeys.has(JSON.stringify([
          proposal.assertionId, helixPassageStableKey(citation.evidenceId, citation.extractionId, citation.passageIndex),
          citation.evidenceId, citation.sourceContentHash, sha256ContentHash(citation.quote)
        ])));
      });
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
