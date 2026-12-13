import type { KnowledgeEvent, KnowledgeEventType } from "./contracts.js";
import type { EventLedger, IndexedKnowledgeEvent } from "./event-ledger.js";

const connectedTypes = [
  "knowledge.proposed", "knowledge.reviewed", "knowledge.mention.bound",
  "investigation.created", "investigation.membership.changed", "investigation.hypothesis.recorded"
] as const satisfies readonly KnowledgeEventType[];
const contextTypes = ["knowledge.schema.recorded", "knowledge.numeric_date_order.set"] as const;
const evidenceTypes = ["evidence.ingested", "evidence.quarantined", "evidence.tombstoned",
  "ingestion.parse.completed", "ingestion.parse.failed"] as const;
const needsFullProjection = ["assertion.proposed", "assertion.accepted", "entity.resolved",
  "relationship.accepted", "projection.checkpointed"] as const;

function isConnected(type: KnowledgeEventType): boolean {
  return connectedTypes.some(candidate => candidate === type);
}

function addReferences(event: KnowledgeEvent, graph: Set<string>, evidence: Set<string>): void {
  switch (event.type) {
    case "knowledge.proposed": {
      const proposal = event.payload;
      graph.add(proposal.assertionId);
      if (proposal.mentionId) graph.add(proposal.mentionId);
      if (proposal.subjectMentionId) graph.add(proposal.subjectMentionId);
      if (proposal.value.type === "entity") graph.add(proposal.value.mentionId);
      if (proposal.occurrenceId) graph.add(proposal.occurrenceId);
      for (const participant of proposal.participants ?? []) graph.add(participant.mentionId);
      for (const attribute of proposal.attributes ?? []) {
        if (attribute.value.type === "entity") graph.add(attribute.value.mentionId);
      }
      for (const citation of proposal.evidence) evidence.add(citation.evidenceId);
      break;
    }
    case "knowledge.reviewed":
      graph.add(event.payload.assertionId);
      break;
    case "knowledge.mention.bound":
      graph.add(event.payload.assertionId);
      graph.add(event.payload.mentionId);
      graph.add(event.payload.entityId);
      if (event.payload.previousEntityId) graph.add(event.payload.previousEntityId);
      break;
    case "investigation.created":
      graph.add(event.payload.caseId);
      break;
    case "investigation.membership.changed":
      graph.add(event.payload.caseId);
      (event.payload.targetKind === "evidence" ? evidence : graph).add(event.payload.targetId);
      break;
    case "investigation.hypothesis.recorded":
      graph.add(event.payload.caseId);
      graph.add(event.payload.hypothesisId);
      for (const assertion of [...event.payload.supporting, ...event.payload.contradicting]) graph.add(assertion);
      break;
  }
}

export async function readHelixKnowledgePrefix(
  ledger: EventLedger, throughEventId: string, tail: readonly KnowledgeEvent[]
): Promise<KnowledgeEvent[] | undefined> {
  if (!ledger.readProjectionDependencies || !tail.some(event => isConnected(event.type)) ||
      tail.some(event => !isConnected(event.type) && !contextTypes.some(type => type === event.type))) return undefined;
  const legacy = await ledger.readProjectionDependencies(throughEventId, needsFullProjection);
  if (legacy.length > 0) return undefined;

  const graph = new Set<string>();
  const evidence = new Set<string>();
  for (const event of tail) addReferences(event, graph, evidence);
  const searched = new Set<string>();
  const prefix = new Map<string, IndexedKnowledgeEvent>();
  while (searched.size < graph.size) {
    const references = [...graph].filter(reference => !searched.has(reference));
    for (const reference of references) searched.add(reference);
    for (const record of await ledger.readProjectionDependencies(throughEventId, connectedTypes, references)) {
      if (prefix.has(record.event.id)) continue;
      prefix.set(record.event.id, record);
      addReferences(record.event, graph, evidence);
    }
  }
  const [sources, context] = await Promise.all([
    ledger.readProjectionDependencies(throughEventId, evidenceTypes, [...evidence]),
    ledger.readProjectionDependencies(throughEventId, contextTypes)
  ]);
  if (sources.some(({ event }) => event.type === "evidence.ingested" && event.payload.derivation)) return undefined;
  return [...prefix.values(), ...sources, ...context].sort((left, right) => left.ordinal - right.ordinal).map(record => record.event);
}
