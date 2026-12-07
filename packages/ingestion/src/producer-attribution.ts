import { createHash } from "node:crypto";
import { z } from "zod";
import {
  actorRefSchema,
  producerAttributionAssignmentSchema,
  producerAttributionDecisionIdSchema,
  producerAttributionRationaleSchema,
  type AppendableKnowledgeEvent,
  type KnowledgeEventOf
} from "../../ontology/src/contracts.js";
import { hasAtomicAppendBatch, type EventLedger } from "../../ontology/src/event-ledger.js";
import { projectIngestionProducers } from "../../ontology/src/ingestion-producer.js";

const requestSchema = z.object({
  decisionId: producerAttributionDecisionIdSchema,
  rationale: producerAttributionRationaleSchema,
  assignments: z.array(producerAttributionAssignmentSchema).min(1).max(100)
}).strict();

export type ProducerAttributionRequest = z.input<typeof requestSchema>;

export class ProducerAttributionError extends Error {}

export async function attributeSourceProducers(
  ledger: EventLedger,
  actorInput: unknown,
  input: ProducerAttributionRequest,
  options: { dryRun?: boolean; expectedRevision?: number } = {}
) {
  const actor = actorRefSchema.safeParse(actorInput);
  if (!actor.success || actor.data.kind !== "human" || !actor.data.label.trim()) {
    throw new ProducerAttributionError("Producer attribution requires a human actor.");
  }
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new ProducerAttributionError("Invalid producer attribution request.");
  const { decisionId, rationale } = parsed.data;
  const assignments = parsed.data.assignments.sort((a, b) =>
    a.sourceCollectionId < b.sourceCollectionId ? -1 : a.sourceCollectionId > b.sourceCollectionId ? 1 : 0);
  if (new Set(assignments.map(a => a.sourceCollectionId)).size !== assignments.length) {
    throw new ProducerAttributionError("A collection can occur only once per decision.");
  }
  const decisionDigest = `sha256:${createHash("sha256").update(JSON.stringify({
    actor: actor.data, rationale, assignments
  })).digest("hex")}`;
  const events = await ledger.readAll();
  const revision = events.length;
  const receipt = events.filter((event): event is KnowledgeEventOf<"ingestion.source.producer.attributed"> =>
    event.type === "ingestion.source.producer.attributed" && event.payload.decisionId === decisionId);
  if (receipt.some(event => event.payload.decisionDigest !== decisionDigest)) {
    throw new ProducerAttributionError("Producer attribution decision was already recorded with different content.");
  }
  const { agencies, attributions, byCollection, registrations } = projectIngestionProducers(events);
  const names = new Map([...agencies].map(([id, agency]) => [id, agency.producer.name]));
  const linkCounts = new Map<string, number>();
  const sequences = new Map<string, number>();
  for (const event of events) {
    sequences.set(event.streamId, event.sequence);
    if (event.type === "ingestion.evidence.linked") {
      const id = event.payload.sourceCollectionId;
      linkCounts.set(id, (linkCounts.get(id) ?? 0) + 1);
    }
  }
  const pending: AppendableKnowledgeEvent<"ingestion.source.producer.attributed">[] = [];
  const occurredAt = new Date().toISOString();
  const summary = assignments.map(({ sourceCollectionId, producer }) => {
    const registration = registrations.get(sourceCollectionId);
    if (!registration) throw new ProducerAttributionError(`Source collection ${sourceCollectionId} is not registered.`);
    const existing = byCollection.get(sourceCollectionId);
    if (existing && (existing.agencyId !== producer.agencyId || existing.name !== producer.name)) {
      throw new ProducerAttributionError(`Source collection ${sourceCollectionId} already has a different producer.`);
    }
    const name = names.get(producer.agencyId);
    if (!existing && name !== undefined && name !== producer.name) {
      throw new ProducerAttributionError("Decision conflicts with the canonical agency name.");
    }
    if (!existing) {
      names.set(producer.agencyId, producer.name);
      pending.push({
        type: "ingestion.source.producer.attributed",
        version: 1,
        streamId: registration.streamId,
        context: { actor: actor.data, occurredAt, causationId: registration.id, correlationId: `corr_${decisionId}`,
          coreVersion: "0.1.0", packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
        payload: { sourceCollectionId, producer, decisionId, decisionDigest, rationale }
      });
    }
    return { sourceCollectionId, producer, historicalLinks: linkCounts.get(sourceCollectionId) ?? 0,
      status: existing ? "already-attributed" : "pending" };
  });
  const result = { decisionId, revision, revisionAfter: revision, assignments: summary,
    eventIds: receipt.map(event => event.id),
    helixRebuildRequired: assignments.some(({ sourceCollectionId }) => attributions.has(sourceCollectionId)) };
  if (receipt.length && pending.length) throw new ProducerAttributionError("Producer attribution receipt is incomplete.");
  if (options.dryRun || receipt.length) return result;
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
    throw new ProducerAttributionError("Ledger revision changed; review a new dry run before applying.");
  }
  if (pending.length === 0) return result;
  if (!hasAtomicAppendBatch(ledger)) throw new ProducerAttributionError("Producer attribution requires atomic ledger writes.");
  const committed = await ledger.appendBatch(pending, {
    decisionId,
    decisionScope: "ingestion.producer-attribution",
    expectedGlobalEventCount: revision,
    expectedNextSequences: Object.fromEntries(pending.map(event => [event.streamId, sequences.get(event.streamId)! + 1]))
  });
  return { ...result, revisionAfter: revision + committed.length,
    assignments: summary.map(row => row.status === "pending" ? { ...row, status: "attributed" } : row),
    eventIds: committed.map(event => event.id), helixRebuildRequired: true };
}
