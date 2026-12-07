import type { IngestionProducer, KnowledgeEvent, KnowledgeEventOf } from "./contracts.js";

export function projectIngestionProducers(events: readonly KnowledgeEvent[]) {
  const byCollection = new Map<string, IngestionProducer | undefined>();
  const agencies = new Map<string, { producer: IngestionProducer; registration: KnowledgeEventOf<"ingestion.source.registered" | "ingestion.source.producer.attributed"> }>();
  const registrations = new Map<string, KnowledgeEventOf<"ingestion.source.registered">>();
  const attributions = new Map<string, KnowledgeEventOf<"ingestion.source.producer.attributed">>();
  const links: KnowledgeEventOf<"ingestion.evidence.linked">[] = [];
  const byLink = new Map<string, IngestionProducer>();
  for (const event of events) {
    if (event.type === "ingestion.source.registered") {
      const { sourceCollectionId, producer } = event.payload;
      if (byCollection.has(sourceCollectionId)) throw new Error("Conflicting producer collection registrations.");
      registrations.set(sourceCollectionId, event);
      byCollection.set(sourceCollectionId, producer);
      if (producer && !agencies.has(producer.agencyId)) {
        agencies.set(producer.agencyId, { producer, registration: event });
      }
    } else if (event.type === "ingestion.source.producer.attributed") {
      const { sourceCollectionId, producer } = event.payload;
      const registration = registrations.get(sourceCollectionId);
      if (!registration || registration.id !== event.context.causationId || byCollection.get(sourceCollectionId)) {
        throw new Error("Conflicting producer collection attribution.");
      }
      const agency = agencies.get(producer.agencyId);
      if (agency && agency.producer.name !== producer.name) throw new Error("Conflicting canonical producer name.");
      if (!agency) agencies.set(producer.agencyId, { producer, registration: event });
      byCollection.set(sourceCollectionId, producer);
      attributions.set(sourceCollectionId, event);
    } else if (event.type === "ingestion.evidence.linked" && registrations.has(event.payload.sourceCollectionId)) {
      links.push(event);
    }
  }
  for (const event of links) {
    const { sourceCollectionId, producer } = event.payload;
    const registered = byCollection.get(sourceCollectionId);
    if (registered && (producer
      ? registered.agencyId === producer.agencyId && registered.name === producer.name
      : attributions.has(sourceCollectionId))) {
      byLink.set(event.id, agencies.get(registered.agencyId)!.producer);
    }
  }
  return { agencies, byCollection, byLink, registrations, attributions };
}
