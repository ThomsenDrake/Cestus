import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { KnowledgeService } from "../src/knowledge-service.js";

const actor = { id: "human_local", kind: "human" as const, label: "Reviewer" };
const hash = `sha256:${createHash("sha256").update("review").digest("hex")}` as const;

function citation(quote: string) {
  return {
    workspaceId: "ws_test", evidenceId: "ev_review", sourceContentHash: hash, extractionId: "parse_review",
    extractionContentHash: hash, locator: { kind: "text" as const, block: 1, start: 0, end: quote.length },
    provenanceEventIds: ["evt_ingested", "evt_parsed"], quote, passageIndex: 0
  };
}

function person(index: number) {
  const name = `Person ${index}`;
  return {
    assertionId: `as_person_${index}`, workspaceId: "ws_test", kind: "entity" as const, predicate: "name",
    value: { type: "string" as const, value: name }, mentionId: `mention_person_${index}`, entityType: "person",
    evidence: [citation(name)], schemaId: "investigation.v1", provenance: { kind: "manual" as const }
  };
}

describe("review above forty items", () => {
  it("rejects 41 proposals in one command and can link an accept to an existing entity", async () => {
    const ledger = new InMemoryEventLedger();
    const service = new KnowledgeService({ ledger, workspaceId: "ws_test", resolveCitation: async (ref) => ref.quote });
    const proposals = Array.from({ length: 41 }, (_, index) => person(index));
    await service.execute({ action: "propose", decisionId: "propose_a", expectedRevision: 0, proposals: proposals.slice(0, 40) }, actor);
    await service.execute({ action: "propose", decisionId: "propose_b", expectedRevision: (await ledger.readAll()).length, proposals: proposals.slice(40) }, actor);
    const before = await service.read(actor);
    const reviews = before.proposals.map(proposal => ({ assertionId: proposal.assertionId, proposalEventId: proposal.proposalEventId, action: "reject" as const, rationale: "Not adopted." }));
    expect(reviews.length).toBeGreaterThan(40);
    await service.execute({ action: "review", decisionId: "reject_batch", expectedRevision: (await ledger.readAll()).length, reviews }, actor);
    expect((await service.read(actor)).proposals.every(proposal => proposal.reviewState === "rejected")).toBe(true);

    await service.execute({ action: "propose", decisionId: "propose_link", expectedRevision: (await ledger.readAll()).length, proposals: [person(100), person(101)] }, actor);
    const linked = await service.read(actor);
    const first = linked.proposals.find(proposal => proposal.assertionId === "as_person_100")!;
    const second = linked.proposals.find(proposal => proposal.assertionId === "as_person_101")!;
    const accepted = await service.execute({ action: "review", decisionId: "accept_first", expectedRevision: (await ledger.readAll()).length, reviews: [{ assertionId: first.assertionId, proposalEventId: first.proposalEventId, action: "accept", rationale: "Create the person." }] }, actor);
    const entityId = accepted.find(event => event.type === "knowledge.mention.bound")?.payload.entityId;
    await service.execute({ action: "review", decisionId: "accept_link", expectedRevision: (await ledger.readAll()).length, reviews: [{ assertionId: second.assertionId, proposalEventId: second.proposalEventId, action: "accept", rationale: "Same person.", entityId }] }, actor);
    const bound = (await service.read(actor)).bindings.filter(binding => binding.entityId === entityId);
    expect(bound.map(binding => binding.mentionId).sort()).toEqual(["mention_person_100", "mention_person_101"]);
  });

  it("accepts an existing proposal after a vocabulary extension without a replacement proposal", async () => {
    const ledger = new InMemoryEventLedger();
    const service = new KnowledgeService({ ledger, workspaceId: "ws_test", resolveCitation: async (ref) => ref.quote });
    await service.execute({ action: "propose", decisionId: "propose_name", expectedRevision: 0, proposals: [person(1)] }, actor);
    await service.execute({ action: "extendSchema", decisionId: "extend_facility", expectedRevision: (await ledger.readAll()).length, baseSchemaId: "investigation.v1", rationale: "A site is not the agency.", addition: { kind: "entityType", name: "facility" } }, actor);
    const proposal = (await service.read(actor)).proposals[0]!;
    expect(proposal.schemaId).toBe("investigation.v1");
    await service.execute({ action: "review", decisionId: "accept_after_extension", expectedRevision: (await ledger.readAll()).length, reviews: [{ assertionId: proposal.assertionId, proposalEventId: proposal.proposalEventId, action: "accept", rationale: "The name predicate still exists." }] }, actor);
    expect((await service.read(actor)).proposals[0]?.reviewState).toBe("accepted");
    const schemaId = (await service.read(actor)).schema?.schemaId ?? "investigation.v1";
    await service.execute({ action: "propose", decisionId: "propose_unknown", expectedRevision: (await ledger.readAll()).length, proposals: [{ ...person(2), assertionId: "as_unknown", mentionId: "mention_unknown", predicate: "vessel_name", schemaId }] }, actor);
    const unknown = (await service.read(actor)).proposals.find(item => item.assertionId === "as_unknown")!;
    await expect(service.execute({ action: "review", decisionId: "accept_unknown", expectedRevision: (await ledger.readAll()).length, reviews: [{ assertionId: unknown.assertionId, proposalEventId: unknown.proposalEventId, action: "accept", rationale: "Unsupported." }] }, actor)).rejects.toThrow(/Unknown vocabulary/);
  });
});
