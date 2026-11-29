import type { KnowledgeValue } from "../../ontology/src/knowledge-contracts.js";
import { isKnowledgeValueGrounded } from "../../ontology/src/knowledge-contracts.js";
import {
  queryHelixPassages,
  readHelixExtractionRecords,
  readHelixPassageTexts,
  type HelixExtractionRecordView,
  type HelixPassageText
} from "../../ontology/src/helix-text-query.js";
import {
  assertHelixWatermarkCurrent,
  ledgerWatermarkFromEvents,
  readHelixWatermark
} from "../../ontology/src/helix-watermark.js";
import type { HelixReadClient } from "../../helix-contrib/src/index.js";
import { sha256ContentHash } from "../../helix-contrib/src/index.js";
import { approvalClassForSideEffect } from "./permission-policy.js";
import type { RequestAgentToolInput } from "./tool-gateway.js";

export type HarnessLiteral = Exclude<KnowledgeValue, { type: "entity" }>;

export const investigationHarnessReadTool = Object.freeze({
  toolId: "investigation.harness.read",
  toolVersion: "0.1.0",
  sideEffectClass: "read-only" as const,
  requiredApprovalClass: approvalClassForSideEffect("read-only"),
  writesLedger: false as const
});

export interface InvestigationHarnessLedger {
  readAll(): Promise<readonly { readonly id: string }[]>;
}

export interface InvestigationHarnessPlanRequest {
  readonly databaseName: string;
  readonly questions: readonly string[];
}

export interface InvestigationHarnessQuery {
  readonly queryId: string;
  readonly terms: readonly string[];
  readonly minAgencies?: number;
  readonly agency?: string;
}

export interface InvestigationHarnessCitation {
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly locator: string;
  readonly quoteHash: string;
}

export interface InvestigationHarnessClaim {
  readonly claimId: string;
  readonly queryId: string;
  readonly statement: string;
  readonly literals: readonly HarnessLiteral[];
  readonly citation: InvestigationHarnessCitation | null;
}

export interface InvestigationHarnessPlan {
  readonly queries: readonly InvestigationHarnessQuery[];
  readonly claims: readonly InvestigationHarnessClaim[];
}

export interface InvestigationHarnessPlanner {
  plan(input: InvestigationHarnessPlanRequest): Promise<InvestigationHarnessPlan>;
}

export type InvestigationHarnessFlagClass = "unsupported" | "out-of-context" | "unverifiable";

export interface InvestigationHarnessStatement {
  readonly claimId: string;
  readonly queryId: string;
  readonly statement: string;
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly locator: string;
  readonly quoteHash: string;
  readonly passageId: string;
}

export interface InvestigationHarnessFlag {
  readonly claimId: string;
  readonly queryId: string;
  readonly classification: InvestigationHarnessFlagClass;
  readonly statement: string;
  readonly reason: string;
}

export interface InvestigationHarnessQueryHit {
  readonly queryId: string;
  readonly terms: readonly string[];
  readonly hitCount: number;
  readonly hitPassageIds: readonly string[];
  readonly hitEvidenceIds: readonly string[];
}

export interface InvestigationHarnessAnswer {
  readonly refused: false;
  readonly toolId: typeof investigationHarnessReadTool.toolId;
  readonly databaseName: string;
  readonly queries: readonly InvestigationHarnessQueryHit[];
  readonly statements: readonly InvestigationHarnessStatement[];
  readonly flags: readonly InvestigationHarnessFlag[];
  readonly counts: {
    readonly verified: number;
    readonly unsupported: number;
    readonly outOfContext: number;
    readonly unverifiable: number;
  };
}

export interface ExecuteInvestigationHarnessInput {
  readonly databaseName: string;
  readonly questions: readonly string[];
  readonly client: HelixReadClient;
  readonly ledger: InvestigationHarnessLedger;
  readonly planner: InvestigationHarnessPlanner;
  readonly sideEffectClass?: string;
}

export function investigationHarnessReadRequest(input: {
  readonly toolRequestId: string;
  readonly residentAgentId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly databaseName: string;
}): RequestAgentToolInput {
  return {
    toolRequestId: input.toolRequestId,
    residentAgentId: input.residentAgentId,
    taskId: input.taskId,
    runId: input.runId,
    toolId: investigationHarnessReadTool.toolId,
    toolVersion: investigationHarnessReadTool.toolVersion,
    sideEffectClass: investigationHarnessReadTool.sideEffectClass,
    requiredApprovalClass: investigationHarnessReadTool.requiredApprovalClass,
    preview: {
      summary: `Read Helix passages in ${input.databaseName} and state only verified claims.`,
      scope: input.databaseName,
      estimatedEffect: "No ledger writes. No report publication."
    }
  };
}

/**
 * Read-only gateway tool `investigation.harness.read`.
 * Plans queries, runs them through `queryHelixPassages`, and states a claim
 * only when its sentence is an exact normalized span of the cited passage,
 * the stored span hash matches that text, and every literal is grounded there.
 * It does not append ledger events.
 */
export async function executeInvestigationHarness(
  input: ExecuteInvestigationHarnessInput
): Promise<InvestigationHarnessAnswer> {
  if (input.sideEffectClass !== undefined && input.sideEffectClass !== investigationHarnessReadTool.sideEffectClass) {
    throw new Error("investigation.harness.read refuses a side effect other than read-only.");
  }
  if (input.databaseName.trim().length === 0) {
    throw new Error("databaseName must be a non-empty string.");
  }
  if (input.questions.length === 0 || input.questions.some((question) => question.trim().length === 0)) {
    throw new Error("At least one non-empty question is required.");
  }

  const ledgerEvents = await input.ledger.readAll();
  const helixWatermark = await readHelixWatermark(input.client, input.databaseName);
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermarkFromEvents(ledgerEvents), helixWatermark);

  const plan = await input.planner.plan({
    databaseName: input.databaseName,
    questions: input.questions
  });
  validatePlan(plan);

  const queries: InvestigationHarnessQueryHit[] = [];
  for (const query of plan.queries) {
    const result = await queryHelixPassages(input.client, {
      databaseName: input.databaseName,
      terms: query.terms,
      ...(query.agency === undefined ? {} : { agency: query.agency }),
      ...(query.minAgencies === undefined ? {} : { minAgencies: query.minAgencies })
    });
    const hitPassageIds: string[] = [];
    const hitEvidenceIds: string[] = [];
    for (const hit of result.hits) {
      hitPassageIds.push(hit.passageId);
      if (hit.evidenceId !== null && !hitEvidenceIds.includes(hit.evidenceId)) {
        hitEvidenceIds.push(hit.evidenceId);
      }
    }
    queries.push({
      queryId: query.queryId,
      terms: result.terms,
      hitCount: result.summary.hitCount,
      hitPassageIds,
      hitEvidenceIds
    });
  }

  const [passages, extractions] = await Promise.all([
    readHelixPassageTexts(input.client, input.databaseName),
    readHelixExtractionRecords(input.client, input.databaseName)
  ]);

  const statements: InvestigationHarnessStatement[] = [];
  const flags: InvestigationHarnessFlag[] = [];
  for (const claim of plan.claims) {
    const judged = judgeClaim(claim, passages, extractions);
    if (judged.classification === "verified") {
      statements.push(judged.statement);
    } else {
      flags.push(judged.flag);
    }
  }

  return Object.freeze({
    refused: false,
    toolId: investigationHarnessReadTool.toolId,
    databaseName: input.databaseName,
    queries: Object.freeze(queries),
    statements: Object.freeze(statements),
    flags: Object.freeze(flags),
    counts: Object.freeze({
      verified: statements.length,
      unsupported: flags.filter((flag) => flag.classification === "unsupported").length,
      outOfContext: flags.filter((flag) => flag.classification === "out-of-context").length,
      unverifiable: flags.filter((flag) => flag.classification === "unverifiable").length
    })
  });
}

function validatePlan(plan: InvestigationHarnessPlan): void {
  if (plan.queries.length === 0) {
    throw new Error("The harness planner returned no queries.");
  }
  const queryIds = new Set<string>();
  for (const query of plan.queries) {
    if (query.queryId.trim().length === 0) {
      throw new Error("A planned query is missing a query id.");
    }
    if (queryIds.has(query.queryId)) {
      throw new Error(`Duplicate planned query id ${query.queryId}.`);
    }
    queryIds.add(query.queryId);
    if (query.terms.length === 0 || query.terms.some((term) => term.length === 0)) {
      throw new Error(`Query ${query.queryId} needs at least one non-empty contains term.`);
    }
  }
  const claimIds = new Set<string>();
  for (const claim of plan.claims) {
    if (claim.claimId.trim().length === 0) {
      throw new Error("A planned claim is missing a claim id.");
    }
    if (claimIds.has(claim.claimId)) {
      throw new Error(`Duplicate planned claim id ${claim.claimId}.`);
    }
    claimIds.add(claim.claimId);
    if (claim.statement.trim().length === 0) {
      throw new Error(`Claim ${claim.claimId} is missing a statement.`);
    }
    if (!queryIds.has(claim.queryId)) {
      throw new Error(`Claim ${claim.claimId} cites unknown query ${claim.queryId}.`);
    }
  }
}

type JudgedClaim =
  | { readonly classification: "verified"; readonly statement: InvestigationHarnessStatement }
  | { readonly classification: InvestigationHarnessFlagClass; readonly flag: InvestigationHarnessFlag };

function judgeClaim(
  claim: InvestigationHarnessClaim,
  passages: readonly HelixPassageText[],
  extractions: readonly HelixExtractionRecordView[]
): JudgedClaim {
  if (claim.citation === null) {
    return flag(claim, "unverifiable", "The claim has no citation.");
  }
  const citation = claim.citation;
  const passage = passages.find(
    (candidate) =>
      candidate.evidenceId === citation.evidenceId &&
      candidate.extractionId === citation.extractionId &&
      candidate.locator === citation.locator
  );
  if (passage === undefined) {
    return flag(claim, "unverifiable", "The cited passage is missing.");
  }
  const extraction = extractions.find(
    (record) => record.evidenceId === citation.evidenceId && record.extractionId === citation.extractionId
  );
  if (extraction === undefined) {
    return flag(claim, "unverifiable", "The cited extraction record is missing.");
  }
  if (extraction.extractionStatus === "parse-failed") {
    return flag(claim, "unverifiable", "The cited document is parse-failed.");
  }
  if (
    extraction.unextracted ||
    extraction.extractionStatus === "unextracted" ||
    (extraction.extractionStatus !== "extracted" && extraction.extractionStatus !== "partial")
  ) {
    return flag(claim, "unverifiable", "The cited document is unextracted.");
  }
  const textHash = sha256ContentHash(passage.text);
  if (passage.spanHash === null || passage.spanHash.length === 0) {
    return flag(claim, "unverifiable", "The stored span hash is missing.");
  }
  if (passage.spanHash !== textHash) {
    return flag(claim, "unverifiable", "The stored span hash does not match the passage text.");
  }
  if (citation.quoteHash !== passage.spanHash) {
    return flag(claim, "unverifiable", "The citation quote hash does not match the stored span hash.");
  }
  if (claim.literals.length === 0) {
    return flag(claim, "unverifiable", "The claim has no literals to ground.");
  }

  const statementGrounded = isExactNormalizedSpan(claim.statement, passage.text);
  const grounded = claim.literals.map((literal) => isKnowledgeValueGrounded(literal, passage.text));
  const groundedCount = grounded.filter(Boolean).length;
  if (statementGrounded && groundedCount === claim.literals.length) {
    return {
      classification: "verified",
      statement: {
        claimId: claim.claimId,
        queryId: claim.queryId,
        statement: claim.statement,
        evidenceId: citation.evidenceId,
        extractionId: citation.extractionId,
        locator: citation.locator,
        quoteHash: passage.spanHash,
        passageId: passage.passageId
      }
    };
  }
  if (groundedCount > 0 && groundedCount < claim.literals.length) {
    const missing = claim.literals.filter((_, index) => grounded[index] !== true).map(literalLabel);
    return flag(
      claim,
      "out-of-context",
      `An isolated literal is in the cited passage. Missing from that passage: ${missing.join("; ")}.`
    );
  }
  if (!statementGrounded) {
    return flag(claim, "unsupported", "The stated sentence is not an exact span of the cited passage.");
  }
  return flag(claim, "unsupported", "The cited passage does not contain a required literal.");
}

/** Whitespace-normalized containment. The sentence must be its own span, not a token inside a longer word. */
export function isExactNormalizedSpan(statement: string, passageText: string): boolean {
  const needle = normalizeSpan(statement);
  const haystack = normalizeSpan(passageText);
  if (needle.length === 0 || haystack.length === 0) {
    return false;
  }
  let from = 0;
  while (from < haystack.length) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) {
      return false;
    }
    const before = index === 0 ? "" : haystack.charAt(index - 1);
    const after = index + needle.length >= haystack.length ? "" : haystack.charAt(index + needle.length);
    if (!continuesSpanToken(before) && !continuesSpanToken(after)) {
      return true;
    }
    from = index + 1;
  }
  return false;
}

function normalizeSpan(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function continuesSpanToken(character: string): boolean {
  return character.length > 0 && /[\p{L}\p{N}]/u.test(character);
}

function flag(
  claim: InvestigationHarnessClaim,
  classification: InvestigationHarnessFlagClass,
  reason: string
): JudgedClaim {
  return {
    classification,
    flag: {
      claimId: claim.claimId,
      queryId: claim.queryId,
      classification,
      statement: claim.statement,
      reason
    }
  };
}

function literalLabel(literal: HarnessLiteral): string {
  if (literal.type === "string") {
    return literal.value;
  }
  if (literal.type === "number") {
    return literal.unit === undefined ? String(literal.value) : `${literal.value} ${literal.unit}`;
  }
  if (literal.type === "boolean") {
    return String(literal.value);
  }
  return literal.normalization === undefined ? literal.value : literal.normalization.sourceExpression;
}
