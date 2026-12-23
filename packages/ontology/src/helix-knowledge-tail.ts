import type { KnowledgeEvent, KnowledgeEventType } from "./contracts.js";
import type { EventLedger, IndexedKnowledgeEvent } from "./event-ledger.js";
import { ontologySourceEventTypes } from "./ontology-workspace-read.js";

const connectedTypes = [
  "knowledge.proposed", "knowledge.reviewed", "knowledge.mention.bound",
  "investigation.created", "investigation.membership.changed", "investigation.hypothesis.recorded",
  "assertion.proposed", "assertion.accepted", "entity.resolved", "relationship.accepted"
] as const satisfies readonly KnowledgeEventType[];
const contextTypes = ["knowledge.schema.recorded", "knowledge.numeric_date_order.set"] as const;
const evidenceTypes = ["evidence.ingested", "evidence.quarantined", "evidence.tombstoned",
  "evidence.governance.classified", "evidence.governance.reviewed", "evidence.redaction.applied",
  "ingestion.parse.completed", "ingestion.parse.failed", "ingestion.evidence.linked"] as const;
const producerTypes = ["ingestion.source.registered", "ingestion.source.producer.attributed"] as const;
const importTypes = ["ingestion.import.approved", "ingestion.import.completed"] as const;
const lineageTypes = ["ingestion.occurrence.observed", ...importTypes] as const;

function addReferences(event: KnowledgeEvent, graph: Set<string>, evidence: Set<string>): void {
  switch (event.type) {
    case "knowledge.proposed": {
      const proposal = event.payload;
      graph.add(proposal.assertionId);
      if (proposal.kind === "relationship") graph.add(`rel_${proposal.assertionId.slice(3)}`);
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
    case "assertion.proposed":
      graph.add(event.payload.assertionId);
      if (event.payload.subjectRef) graph.add(event.payload.subjectRef);
      evidence.add(event.payload.evidenceId);
      break;
    case "assertion.accepted":
      graph.add(event.payload.assertionId);
      break;
    case "entity.resolved":
      graph.add(event.payload.entityId);
      for (const id of event.payload.assertionIds) graph.add(id);
      break;
    case "relationship.accepted":
      for (const id of [event.payload.relationshipId, event.payload.fromEntityId, event.payload.toEntityId,
        ...event.payload.assertionIds]) graph.add(id);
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
  ledger: EventLedger,
  throughEventId: string,
  tail: readonly KnowledgeEvent[],
  revision: number,
  options?: { readonly includeAllRestrictedEvidence?: boolean }
): Promise<{
  records: IndexedKnowledgeEvent[];
  restrictionEvents?: readonly KnowledgeEvent[];
  previousLag: boolean;
  nextLag: boolean;
} | undefined> {
  const dependencies = ledger.readProjectionDependencies?.bind(ledger, throughEventId);
  if (!dependencies) return undefined;
  const read: typeof dependencies = (types, refs, options) =>
    ((!types.length || refs?.length === 0) && !options?.eventIds?.length) ? Promise.resolve([]) : dependencies(types, refs, options);
  const [pastCheckpoint] = await read(["projection.checkpointed"], ["ontology-graph"], { latestOnly: true });
  const tailCheckpoint = tail.findLast(event => event.type === "projection.checkpointed" && event.payload.projectionName === "ontology-graph");
  let previousLag = false;
  let nextLag = false;
  if (pastCheckpoint || tailCheckpoint) {
    const [source] = await read([...ontologySourceEventTypes], undefined, { latestOnly: true });
    const pastOrdinal = source ? source.ordinal + 1 : 0;
    const tailOrdinal = tail.findLastIndex(event => ontologySourceEventTypes.has(event.type));
    const lag = (event: KnowledgeEvent | undefined, ordinal: number) =>
      event?.type === "projection.checkpointed" &&
      (event.payload.status !== "ready" || event.payload.highWaterMark < ordinal);
    previousLag = lag(pastCheckpoint?.event, pastOrdinal);
    nextLag = lag(tailCheckpoint ?? pastCheckpoint?.event, tailOrdinal < 0 ? pastOrdinal : revision + tailOrdinal + 1);
  }
  const prefix = new Map<string, IndexedKnowledgeEvent>();
  const keep = (records: IndexedKnowledgeEvent[]) => {
    for (const record of records) prefix.set(record.event.id, record);
    return records.map(record => record.event);
  };
  const graph = new Set<string>();
  const evidence = new Set<string>();
  const affected = new Set<string>();
  const batches = new Set<string>();
  const collections = new Set<string>();
  const changedCollections = new Set<string>();
  const jobs = new Set<string>();
  const citations = new Set<string>();
  for (const event of tail) {
    addReferences(event, graph, evidence);
    if (evidenceTypes.some(type => type === event.type) && "evidenceId" in event.payload)
      affected.add(event.payload.evidenceId);
    if (lineageTypes.some(type => type === event.type) && "importBatchId" in event.payload)
      batches.add(event.payload.importBatchId);
    if (producerTypes.some(type => type === event.type) && "sourceCollectionId" in event.payload)
      changedCollections.add(event.payload.sourceCollectionId);
    if (event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") jobs.add(event.payload.parseJobId);
    if (event.type === "ingestion.evidence.linked") batches.add(event.payload.importBatchId);
  }
  const changedImports = new Set(batches);
  for (const event of keep(await read(importTypes, tail.flatMap(event =>
    event.type === "ingestion.occurrence.observed" ? [event.payload.scanBatchId] : [])))) {
    if ("importBatchId" in event.payload) changedImports.add(event.payload.importBatchId);
  }
  const linked = keep(await read(["ingestion.evidence.linked"], [...changedImports, ...changedCollections]));
  for (const event of linked) {
    if (event.type === "ingestion.evidence.linked") affected.add(event.payload.evidenceId);
  }
  for (const event of keep(await read(["ingestion.parse.completed", "ingestion.parse.failed"], [...jobs]))) {
    if ("evidenceId" in event.payload) affected.add(event.payload.evidenceId);
  }

  const searchedGraph = new Set<string>();
  const searchedEvidence = new Set<string>();
  const searchedAffected = new Set<string>();
  const parseJobs = new Set(jobs);
  const searchedJobs = new Set<string>();
  function pending(values: Set<string>, searched: Set<string>) {
    const next = [...values].filter(value => !searched.has(value));
    for (const value of next) searched.add(value);
    return next;
  }
  function inspect(event: KnowledgeEvent) {
    addReferences(event, graph, evidence);
    if (event.type === "knowledge.proposed")
      for (const citation of event.payload.evidence)
        for (const id of citation.provenanceEventIds) citations.add(id);
    if (event.type === "evidence.ingested" && event.payload.derivation)
      evidence.add(event.payload.derivation.evidenceId);
    if (event.type === "ingestion.evidence.linked") {
      batches.add(event.payload.importBatchId);
      collections.add(event.payload.sourceCollectionId);
    }
    if (event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed")
      parseJobs.add(event.payload.parseJobId);
  }
  for (const event of tail) inspect(event);
  while (true) {
    const changed = pending(affected, searchedAffected);
    for (const id of changed) evidence.add(id);
    for (const event of keep(await read(["evidence.ingested"], changed))) {
      if (event.type === "evidence.ingested" && event.payload.derivation &&
          searchedAffected.has(event.payload.derivation.evidenceId)) affected.add(event.payload.evidenceId);
    }
    const refs = pending(graph, searchedGraph);
    const graphReferences = refs.flatMap(id => id.startsWith("rel_") ? [id, `as_${id.slice(4)}`] : [id]);
    const sources = pending(evidence, searchedEvidence);
    const terminals = pending(parseJobs, searchedJobs);
    if (changed.length + refs.length + sources.length + terminals.length === 0) break;
    for (const event of keep(await read(connectedTypes, [...graphReferences, ...changed]))) inspect(event);
    for (const event of keep((await read(evidenceTypes, sources)).filter(({ event }) =>
      "evidenceId" in event.payload && searchedEvidence.has(event.payload.evidenceId)))) inspect(event);
    for (const event of keep(await read(["ingestion.parse.completed", "ingestion.parse.failed"], terminals))) {
      if ("evidenceId" in event.payload) evidence.add(event.payload.evidenceId);
    }
  }

  const batchLinks = keep(await read(["ingestion.evidence.linked"], [...batches]));
  const occurrences = new Set<string>();
  for (const event of [...batchLinks, ...tail]) {
    if (event.type !== "ingestion.evidence.linked") continue;
    collections.add(event.payload.sourceCollectionId);
    for (const id of event.payload.occurrenceIds) occurrences.add(id);
  }
  const imports = keep(await read(importTypes, [...batches]));
  for (const event of [...imports, ...tail])
    if (event.type === "ingestion.import.completed") occurrences.add(event.payload.scanBatchId);
  const producers = keep(await read(producerTypes, [...collections, ...changedCollections]));
  const agencies = [...producers, ...tail].flatMap(event =>
    "producer" in event.payload && event.payload.producer ? [event.payload.producer.agencyId] : []);
  const otherProducers = keep(await read(producerTypes, agencies));
  keep(await read(producerTypes, otherProducers.flatMap(event =>
    "sourceCollectionId" in event.payload ? [event.payload.sourceCollectionId] : [])));
  keep(await read(["ingestion.occurrence.observed"], [...occurrences]));
  keep(await read([...contextTypes, "governance.policy.installed"]));
  keep(await read([], undefined, { eventIds: [...citations] }));
  let restrictionEvents: readonly KnowledgeEvent[] | undefined;
  if (options?.includeAllRestrictedEvidence === true) {
    const restrictionSignals = await read([
      "evidence.quarantined",
      "evidence.tombstoned",
      "evidence.governance.classified",
      "evidence.governance.reviewed"
    ]);
    const restrictedIds = new Set<string>();
    for (const { event } of restrictionSignals) {
      if (event.type === "evidence.quarantined" || event.type === "evidence.tombstoned") {
        restrictedIds.add(event.payload.evidenceId);
      } else if (
        event.type === "evidence.governance.classified" &&
        event.payload.tags.some((tag) => tag.tag === "credential_risk")
      ) {
        restrictedIds.add(event.payload.evidenceId);
      } else if (
        event.type === "evidence.governance.reviewed" &&
        event.payload.decisions.some((decision) => decision.tag === "credential_risk")
      ) {
        restrictedIds.add(event.payload.evidenceId);
      }
    }
    const restrictedMap = new Map<string, IndexedKnowledgeEvent>();
    for (const record of restrictionSignals) {
      if ("evidenceId" in record.event.payload && restrictedIds.has(record.event.payload.evidenceId)) {
        restrictedMap.set(record.event.id, record);
      }
    }
    if (restrictedIds.size > 0) {
      const restrictedEvidenceRecords = await read(
        ["evidence.ingested", "ingestion.parse.completed", "evidence.quarantined", "evidence.tombstoned",
          "evidence.governance.classified", "evidence.governance.reviewed"],
        [...restrictedIds]
      );
      for (const record of restrictedEvidenceRecords) {
        if ("evidenceId" in record.event.payload && restrictedIds.has(record.event.payload.evidenceId)) {
          restrictedMap.set(record.event.id, record);
        }
      }
    }
    restrictionEvents = [...restrictedMap.values()]
      .sort((left, right) => left.ordinal - right.ordinal)
      .map((record) => record.event);
  }
  return {
    records: [...prefix.values()].sort((left, right) => left.ordinal - right.ordinal),
    ...(restrictionEvents === undefined ? {} : { restrictionEvents }),
    previousLag,
    nextLag
  };
}
