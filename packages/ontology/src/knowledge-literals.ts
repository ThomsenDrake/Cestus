export { diffTabularSnapshots, planTableMappingProposals, type TabularSheet, type TableMapping } from "./knowledge-table.js";
import { createHash } from "node:crypto";
import { isGroundedDate, normalizeWrittenDate } from "./knowledge-dates.js";
import { findQuotedExactNumbers, type KnowledgeCitation, type KnowledgeProposal } from "./knowledge-contracts.js";

const monthName =
  "(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\\.?|Feb\\.?|Mar\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sept?\\.?|Oct\\.?|Nov\\.?|Dec\\.?)";
const writtenDatePattern = new RegExp(
  `(?:${monthName}\\s+(?:\\d{1,2}(?:,)?\\s+)?\\d{4}|\\d{1,2}\\s+${monthName}\\s+\\d{4})`,
  "gi"
);
/** A calendar date with at least a month. A bare 4-digit token is not a year. */
const isoDatePattern = /\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?/g;
const continuingToken = /[\p{L}\p{N}_/-]/u;

export interface DeterministicLiteralPlanInput {
  readonly workspaceId: string;
  readonly schemaId: string;
  readonly citation: KnowledgeCitation;
  readonly decisionId: string;
}

/**
 * Numbers and dates that already occur in the quote.
 * Identity, units, and rates are not decided here: an amount has no unit,
 * and nothing in the result says who the value belongs to.
 */
export function planDeterministicLiteralProposals(input: DeterministicLiteralPlanInput): KnowledgeProposal[] {
  const quote = input.citation.quote;
  const occupied: Array<[number, number]> = [];
  const found: Array<{ start: number; proposal: KnowledgeProposal }> = [];

  for (const match of quote.matchAll(writtenDatePattern)) {
    const expression = match[0];
    const start = match.index ?? -1;
    if (start < 0 || !hasLiteralBoundary(quote, start, start + expression.length)) continue;
    const value = normalizeWrittenDate(expression);
    if (value === undefined) continue;
    const normalization = { method: "written-date.v1" as const, sourceExpression: expression, citationIndex: 0 };
    if (!isGroundedDate(value, quote, normalization)) continue;
    occupied.push([start, start + expression.length]);
    found.push({
      start,
      proposal: factProposal(input, "date", {
        type: "date",
        value,
        normalization
      }, `date:${value}:${expression}`)
    });
  }

  for (const match of quote.matchAll(isoDatePattern)) {
    const expression = match[0];
    const start = match.index ?? -1;
    if (start < 0 || !hasLiteralBoundary(quote, start, start + expression.length)) continue;
    if (overlaps(start, start + expression.length, occupied)) continue;
    if (!isGroundedDate(expression, quote)) continue;
    occupied.push([start, start + expression.length]);
    found.push({
      start,
      proposal: factProposal(input, "date", { type: "date", value: expression }, `date:${expression}`)
    });
  }

  const seenAmounts = new Set<number>();
  for (const token of findQuotedExactNumbers(quote)) {
    if (overlaps(token.start, token.end, occupied)) continue;
    if (seenAmounts.has(token.value)) continue;
    seenAmounts.add(token.value);
    found.push({
      start: token.start,
      proposal: factProposal(input, "amount", { type: "number", value: token.value }, `amount:${token.value}`)
    });
  }

  found.sort((left, right) => left.start - right.start || left.proposal.assertionId.localeCompare(right.proposal.assertionId));
  return found.map((item) => item.proposal);
}

function factProposal(
  input: DeterministicLiteralPlanInput,
  predicate: "amount" | "date",
  value: KnowledgeProposal["value"],
  material: string
): KnowledgeProposal {
  return {
    assertionId: deterministicAssertionId(input.decisionId, material),
    workspaceId: input.workspaceId,
    kind: "fact",
    predicate,
    value,
    evidence: [input.citation],
    schemaId: input.schemaId,
    provenance: { kind: "deterministic" }
  };
}

function deterministicAssertionId(decisionId: string, material: string): string {
  const digest = createHash("sha256").update(`${decisionId}\0${material}`).digest("hex").slice(0, 24);
  return `as_${digest}`;
}

function hasLiteralBoundary(quote: string, start: number, end: number): boolean {
  const before = quote[start - 1] ?? "";
  const after = quote[end] ?? "";
  return !continuingToken.test(before) && !continuingToken.test(after);
}

function overlaps(start: number, end: number, spans: ReadonlyArray<[number, number]>): boolean {
  return spans.some(([spanStart, spanEnd]) => start < spanEnd && end > spanStart);
}
