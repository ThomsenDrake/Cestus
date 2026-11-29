import { describe, expect, it } from "vitest";
import { planDeterministicLiteralProposals } from "../src/knowledge-literals.js";
import { isKnowledgeValueGrounded, type KnowledgeCitation } from "../src/knowledge-contracts.js";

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

  it("keeps a bare 4-digit amount and does not split hyphenated tokens", () => {
    const values = (quote: string) => planDeterministicLiteralProposals({
      workspaceId: "ws_test",
      schemaId: "investigation.v1",
      decisionId: "literals_tokens",
      citation: citation(quote)
    }).map((proposal) => proposal.value);

    expect(values("paid 2500 dollars")).toEqual([{ type: "number", value: 2500 }]);
    expect(values("paid 48.5 dollars")).toEqual([{ type: "number", value: 48.5 }]);
    expect(values("paid 48.50 dollars")).toEqual([{ type: "number", value: 48.5 }]);
    expect(values("room 1014")).toEqual([{ type: "number", value: 1014 }]);
    expect(values("code 0148")).toEqual([]);
    expect(values("call 555-1212")).toEqual([]);
    expect(values("14-IGSA and IGSA-14")).toEqual([]);
    expect(values("invalid 2024-02-31")).toEqual([]);
    expect(values("unsafe 9007199254740993")).toEqual([]);
    const rounded = Number("9007199254740993");
    expect(rounded).toBe(9007199254740992);
    expect(isKnowledgeValueGrounded({ type: "number", value: rounded }, "unsafe 9007199254740993")).toBe(false);
    expect(isKnowledgeValueGrounded({ type: "number", value: 2500 }, "paid 2500 dollars")).toBe(true);
    expect(isKnowledgeValueGrounded({ type: "number", value: 48.5 }, "paid 48.5 dollars")).toBe(true);
    expect(isKnowledgeValueGrounded({ type: "number", value: 48.5 }, "paid 48.50 dollars")).toBe(true);
    expect(isKnowledgeValueGrounded({ type: "number", value: 48 }, "paid 48.50 dollars")).toBe(false);
    expect(isKnowledgeValueGrounded({ type: "number", value: 485 }, "paid 48.50 dollars")).toBe(false);
  });

  it("treats currency and trailing-zero decimals as the same value", () => {
    const values = (quote: string) => planDeterministicLiteralProposals({
      workspaceId: "ws_test",
      schemaId: "investigation.v1",
      decisionId: "literals_currency",
      citation: citation(quote)
    }).map((proposal) => proposal.value);

    expect(values("rate $12.50")).toEqual([{ type: "number", value: 12.5 }]);
    expect(values("rate 12.50")).toEqual([{ type: "number", value: 12.5 }]);
    expect(values("rate 12.5")).toEqual([{ type: "number", value: 12.5 }]);
    expect(values("total $1,234.00")).toEqual([{ type: "number", value: 1234 }]);
    for (const quote of ["rate $12.50", "rate 12.50", "rate 12.5"]) {
      expect(isKnowledgeValueGrounded({ type: "number", value: 12.5 }, quote)).toBe(true);
    }
    expect(isKnowledgeValueGrounded({ type: "number", value: 1234 }, "total $1,234.00")).toBe(true);
    expect(isKnowledgeValueGrounded({ type: "number", value: 12.5 }, "total $1,234.00")).toBe(false);
    expect(isKnowledgeValueGrounded({ type: "number", value: 555 }, "call 555-1212")).toBe(false);
    expect(isKnowledgeValueGrounded({ type: "number", value: -1212 }, "call 555-1212")).toBe(false);
  });
});
