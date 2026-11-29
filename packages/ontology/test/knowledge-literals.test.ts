import { describe, expect, it } from "vitest";
import { planDeterministicLiteralProposals } from "../src/knowledge-literals.js";
import type { KnowledgeCitation } from "../src/knowledge-contracts.js";

const citation = (quote: string): KnowledgeCitation => ({
  workspaceId: "ws_test",
  evidenceId: "ev_source",
  sourceContentHash: `sha256:${"a".repeat(64)}`,
  extractionId: "ext_one",
  extractionContentHash: `sha256:${"b".repeat(64)}`,
  locator: { kind: "text", block: 1, start: 0, end: quote.length },
  provenanceEventIds: ["evt_evidence"],
  quote,
  passageIndex: 0
});

describe("deterministic literal proposals", () => {
  it("proposes quoted numbers and dates without units, identities, or rates", () => {
    const proposals = planDeterministicLiteralProposals({
      workspaceId: "ws_test",
      schemaId: "investigation.v1",
      decisionId: "literals_one",
      citation: citation("The housing per diem is 48 dollars on March 14, 2024. Contract IGSA-14 remains open.")
    });
    expect(proposals.map((proposal) => proposal.provenance)).toEqual([{ kind: "deterministic" }, { kind: "deterministic" }]);
    expect(proposals.map((proposal) => proposal.kind)).toEqual(["fact", "fact"]);
    expect(proposals.find((proposal) => proposal.predicate === "amount")?.value).toEqual({ type: "number", value: 48 });
    expect(proposals.find((proposal) => proposal.predicate === "date")?.value).toEqual({
      type: "date",
      value: "2024-03-14",
      normalization: { method: "written-date.v1", sourceExpression: "March 14, 2024", citationIndex: 0 }
    });
    expect(proposals.every((proposal) => proposal.value.type !== "number" || proposal.value.unit === undefined)).toBe(true);
    expect(proposals.some((proposal) => proposal.entityType || proposal.mentionId || proposal.subjectMentionId)).toBe(false);
  });

  it("keeps an ISO date whole and still proposes a separate amount", () => {
    const proposals = planDeterministicLiteralProposals({
      workspaceId: "ws_test",
      schemaId: "investigation.v1",
      decisionId: "literals_iso",
      citation: citation("On 2024-03-14 Baker Agency recorded 1,200 dollars.")
    });
    expect(proposals.map((proposal) => proposal.value)).toEqual([
      { type: "date", value: "2024-03-14" },
      { type: "number", value: 1200 }
    ]);
  });
});
