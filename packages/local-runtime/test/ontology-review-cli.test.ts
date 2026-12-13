import { describe, expect, it } from "vitest";
import { filterReviewCandidates, groupReviewCandidates, type ReviewCandidate } from "../src/ontology-review.js";
import { parseOntologyReviewArgs, runLocalRuntimeCli } from "../src/cli.js";

const proposals: ReviewCandidate[] = [
  { assertionId: "as_model", proposalEventId: "evt_model", reviewState: "proposed", predicate: "name", kind: "entity", entityType: "agency", provenanceKind: "provider", evidenceId: "ev_moa", producer: "mistral" },
  { assertionId: "as_table", proposalEventId: "evt_table", reviewState: "accepted", predicate: "county", kind: "fact", provenanceKind: "deterministic", evidenceId: "ev_roster", producer: "unknown" }
];

describe("ontology review", () => {
  it("filters and groups by status, document, producer, predicate, entity, and source", () => {
    expect(filterReviewCandidates(proposals, { source: "model-extraction", status: "proposed" }).map(item => item.assertionId)).toEqual(["as_model"]);
    expect(filterReviewCandidates(proposals, { source: "deterministic-tabular", document: "ev_roster" }).map(item => item.assertionId)).toEqual(["as_table"]);
    expect(filterReviewCandidates(proposals, { producer: "mistral", predicate: "name", entity: "agency" })).toHaveLength(1);
    expect(Object.keys(groupReviewCandidates(proposals, "source")).sort()).toEqual(["deterministic-tabular", "model-extraction"]);
  });

  it("posts one human batch from the CLI without accepting anything by itself", async () => {
    const lines: string[] = [];
    const posted: unknown[] = [];
    const code = await runLocalRuntimeCli(["ontology-review", "--source", "model-extraction", "--reject", "--rationale", "Not supported.", "--assertion", "as_model", "--decision-id", "review_batch"], {
      stdout: line => lines.push(line),
      ontologyKnowledge: async () => ({ revision: 4, proposals: proposals.map(item => ({ ...item, provenance: { kind: item.provenanceKind, ...(item.producer === "unknown" ? {} : { provider: item.producer }) }, evidence: [{ evidenceId: item.evidenceId }] })) }),
      ontologyCommand: async body => { posted.push(body); return body; }
    });
    expect(code).toBe(0);
    expect(posted).toEqual([expect.objectContaining({ action: "review", expectedRevision: 4, reviews: [expect.objectContaining({ assertionId: "as_model", action: "reject", rationale: "Not supported." })] })]);
    expect(JSON.parse(lines.join(""))).toMatchObject({ count: 1 });
    expect(parseOntologyReviewArgs(["--accept", "--rationale", "Checked the source.", "--assertion", "as_model"])).toMatchObject({ decision: "accept" });
    expect(() => parseOntologyReviewArgs(["--accept", "--rationale", "Checked the source."])).toThrow(/assertion/);
    expect(() => parseOntologyReviewArgs(["--group", "unsupported"])).toThrow(/grouping/);
    expect(parseOntologyReviewArgs([]).decisionId).not.toBe(parseOntologyReviewArgs([]).decisionId);
    expect(() => parseOntologyReviewArgs(["--reject"])).toThrow(/rationale/);
  });
});
