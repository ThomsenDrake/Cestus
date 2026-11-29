import { describe, expect, it } from "vitest";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { i4EntityTypeAdditions } from "../src/knowledge-contracts.js";
import { KnowledgeService } from "../src/knowledge-service.js";
import type { KnowledgeProposal } from "../src/knowledge-contracts.js";

const actor = { id: "human_local", kind: "human" as const, label: "Local reviewer" };
const quote = "On 2024-03-14 Baker Agency awarded contract IGSA-14 to Ada Morales for 48 dollars per diem.";
const citation = {
  workspaceId: "ws_test",
  evidenceId: "ev_source",
  sourceContentHash: `sha256:${"a".repeat(64)}`,
  extractionId: "ext_one",
  extractionContentHash: `sha256:${"b".repeat(64)}`,
  locator: { kind: "text" as const, block: 1, start: 0, end: quote.length },
  provenanceEventIds: ["evt_evidence"],
  quote,
  passageIndex: 0
};

function setup() {
  const ledger = new InMemoryEventLedger();
  const service = new KnowledgeService({
    ledger,
    workspaceId: "ws_test",
    resolveCitation: async (ref) => {
      const passages = [quote, "Baker Facility held 12 people."];
      if (ref.workspaceId !== "ws_test" || !passages.some((passage) => passage.includes(ref.quote))) {
        throw new Error("Citation is not in the stored passage.");
      }
    }
  });
  return { ledger, service };
}

async function command(service: KnowledgeService, input: Record<string, unknown>) {
  return service.execute(
    { decisionId: `d_${Math.random().toString(36).slice(2)}`, expectedRevision: (await service.read()).revision, ...input },
    actor
  );
}

describe("local-only extraction policy", () => {
  it("refuses deterministic extraction until a human authorizes local-only, and never accepts those proposals", async () => {
    const { service, ledger } = setup();
    await expect(command(service, { action: "extractLocalLiterals", citation })).rejects.toThrow(/local-only/);
    expect(await ledger.readAll()).toHaveLength(0);
    await expect(service.execute({ action: "authorizeLocalExtraction", posture: "local-only", rationale: "Read detention records on this machine.", decisionId: "agent_auth", expectedRevision: 0 }, { ...actor, kind: "agent" })).rejects.toThrow(/human/);
    const authorized = await service.execute({
      action: "authorizeLocalExtraction",
      posture: "local-only",
      rationale: "Read detention records on this machine.",
      decisionId: "local_only_auth",
      expectedRevision: 0
    }, actor);
    expect(authorized.map((event) => event.type)).toEqual(["knowledge.local_extraction.authorized"]);
    expect(authorized[0]?.payload).toMatchObject({ posture: "local-only", externalProviders: "separately-approved", workspaceId: "ws_test" });
    const extracted = await command(service, { action: "extractLocalLiterals", citation, decisionId: "extract_literals" });
    expect(extracted.every((event) => event.type === "knowledge.schema.recorded" || event.type === "knowledge.proposed")).toBe(true);
    expect(extracted.some((event) => event.type === "knowledge.reviewed")).toBe(false);
    const read = await service.read();
    const literals = read.proposals.filter((proposal) => proposal.provenance.kind === "deterministic");
    expect(literals.map((proposal) => proposal.reviewState)).toEqual(["proposed", "proposed"]);
    expect(literals.find((proposal) => proposal.predicate === "amount")?.value).toEqual({ type: "number", value: 48 });
    expect(read.localExtraction).toMatchObject({ posture: "local-only", externalProviders: "separately-approved", decisionId: "local_only_auth" });
    expect(read.entities).toEqual([]);
    await command(service, { action: "authorizeLocalExtraction", posture: "revoked", rationale: "Stop local extraction." });
    await expect(command(service, { action: "extractLocalLiterals", citation })).rejects.toThrow(/local-only/);
  });

  it("rejects identity and per-diem classification from the deterministic lane, and leaves a provider judgment unaccepted", async () => {
    const { service } = setup();
    await service.execute({
      action: "authorizeLocalExtraction",
      posture: "local-only",
      rationale: "Local literals only.",
      decisionId: "auth_shape",
      expectedRevision: 0
    }, actor);
    const entity: KnowledgeProposal = {
      assertionId: "as_ada",
      workspaceId: "ws_test",
      kind: "entity",
      predicate: "name",
      value: { type: "string", value: "Ada Morales" },
      mentionId: "m_ada",
      entityType: "person",
      evidence: [citation],
      schemaId: "investigation.v1",
      provenance: { kind: "deterministic" }
    };
    await expect(command(service, { action: "propose", proposals: [entity] })).rejects.toThrow(/quoted numbers and dates/);
    const classified: KnowledgeProposal = {
      ...entity,
      provenance: {
        kind: "provider",
        invocationId: "inv_fixture",
        outputHash: `sha256:${"c".repeat(64)}`,
        provider: "fixture-provider",
        model: "fixture-model",
        promptVersion: "knowledge-extraction-prompt.v2"
      }
    };
    await command(service, { action: "propose", proposals: [classified] });
    const perDiem: KnowledgeProposal = {
      assertionId: "as_rate",
      workspaceId: "ws_test",
      kind: "fact",
      predicate: "amount",
      value: { type: "number", value: 48, unit: "per diem" },
      subjectMentionId: "m_ada",
      evidence: [citation],
      schemaId: "investigation.v1",
      provenance: classified.provenance
    };
    await command(service, { action: "propose", proposals: [perDiem] });
    const read = await service.read();
    expect(read.proposals.map((proposal) => proposal.reviewState)).toEqual(["proposed", "proposed"]);
    expect(read.entities).toEqual([]);
    await expect(command(service, { action: "propose", proposals: [{ ...perDiem, assertionId: "as_partial", provenance: { kind: "provider", invocationId: "inv_only" } }] })).rejects.toThrow(/output hash/);
    const stored = read.proposals.find((proposal) => proposal.assertionId === "as_ada")!;
    await command(service, {
      action: "review",
      reviews: [{ assertionId: stored.assertionId, proposalEventId: stored.proposalEventId, action: "reject", rationale: "Name is grounded, but this mention is the wrong person." }]
    });
    expect((await service.read()).proposals.find((proposal) => proposal.assertionId === "as_ada")?.reviewState).toBe("rejected");
    expect((await service.read()).entities).toEqual([]);
  });

  it("rejects acceptance of a bare deterministic 48 and leaves that proposal unaccepted", async () => {
    const { service, ledger } = setup();
    await service.execute({
      action: "authorizeLocalExtraction",
      posture: "local-only",
      rationale: "Local literals only.",
      decisionId: "auth_bare",
      expectedRevision: 0
    }, actor);
    await command(service, { action: "extractLocalLiterals", citation, decisionId: "extract_bare" });
    const bare = (await service.read()).proposals.find((proposal) => proposal.predicate === "amount" && proposal.provenance.kind === "deterministic")!;
    expect(bare.value).toEqual({ type: "number", value: 48 });
    expect(bare.subjectMentionId).toBeUndefined();
    expect(bare.reviewState).toBe("proposed");
    const before = (await ledger.readAll()).length;
    await expect(command(service, {
      action: "review",
      reviews: [{ assertionId: bare.assertionId, proposalEventId: bare.proposalEventId, action: "accept", rationale: "The number is in the quote." }]
    })).rejects.toThrow(/cannot be accepted without a subject/);
    expect(await ledger.readAll()).toHaveLength(before);
    expect((await service.read()).proposals.find((proposal) => proposal.assertionId === bare.assertionId)?.reviewState).toBe("proposed");
  });

  it("records facility and agreement only through reviewed schema additions", async () => {
    const { service } = setup();
    await command(service, { action: "extendSchema", baseSchemaId: "investigation.v1", addition: i4EntityTypeAdditions[0], rationale: "A detention site is not the organization that operates it." });
    await command(service, { action: "extendSchema", baseSchemaId: (await service.read()).schema!.schemaId, addition: i4EntityTypeAdditions[1], rationale: "An intergovernmental instrument is not the procurement contract type." });
    const schema = (await service.read()).schema!;
    expect(schema.entityTypes).toEqual(expect.arrayContaining(["facility", "agreement", "contract", "organization"]));
    expect(schema.schemaId).not.toBe("investigation.v1");
    const proposal: KnowledgeProposal = {
      assertionId: "as_site",
      workspaceId: "ws_test",
      kind: "entity",
      predicate: "name",
      value: { type: "string", value: "Baker Facility" },
      mentionId: "m_site",
      entityType: "facility",
      evidence: [{ ...citation, quote: "Baker Facility held 12 people." }],
      schemaId: schema.schemaId,
      provenance: { kind: "manual" }
    };
    await expect(command(service, { action: "propose", proposals: [{ ...proposal, evidence: [citation] }] })).rejects.toThrow(/ground/);
    await command(service, { action: "propose", proposals: [proposal] });
    const stored = (await service.read()).proposals.find((item) => item.assertionId === "as_site")!;
    await command(service, { action: "review", reviews: [{ assertionId: stored.assertionId, proposalEventId: stored.proposalEventId, action: "accept", rationale: "The quote names the site." }] });
    expect((await service.read()).entities.map((entity) => entity.entityType)).toEqual(["facility"]);
  });
});
