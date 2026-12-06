import type { IngestionProducer, KnowledgeEvent, KnowledgeEventOf } from "./contracts.js";

export function projectIngestionProducers(events: readonly KnowledgeEvent[]) {
  const byCollection = new Map<string, IngestionProducer | undefined>();
  const agencies = new Map<string, { producer: IngestionProducer; registration: KnowledgeEventOf<"ingestion.source.registered"> }>();
  const byLink = new Map<string, IngestionProducer>();
  for (const event of events) {
    if (event.type === "ingestion.source.registered") {
      const { sourceCollectionId, producer } = event.payload;
      if (byCollection.has(sourceCollectionId)) throw new Error("Conflicting producer collection registrations.");
      byCollection.set(sourceCollectionId, producer);
      if (producer && !agencies.has(producer.agencyId)) {
        agencies.set(producer.agencyId, { producer, registration: event });
      }
    } else if (event.type === "ingestion.evidence.linked") {
      const { sourceCollectionId, producer } = event.payload;
      const registered = byCollection.get(sourceCollectionId);
      if (producer && registered?.agencyId === producer.agencyId && registered.name === producer.name) {
        byLink.set(event.id, agencies.get(producer.agencyId)!.producer);
      }
    }
  }
  return { agencies, byLink };
}
