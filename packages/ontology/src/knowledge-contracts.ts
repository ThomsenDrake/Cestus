import { z } from "zod";
import { boundedEvidenceReferenceSchema, pdfCoverageSchema } from "./extraction-contracts.js";

const id = z.string().min(1).max(200);
const text = z.string().min(1).max(10000);
import { partialDateSchema as partialDate, dateNormalizationSchema, knowledgeTimeSchema, isGroundedDate } from "./knowledge-dates.js";
export { knowledgeTimeSchema } from "./knowledge-dates.js";
export const knowledgeValueSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("string"), value: text }).strict(),
  z.object({ type: z.literal("number"), value: z.number().finite(), unit: id.optional() }).strict(),
  z.object({ type: z.literal("boolean"), value: z.boolean() }).strict(),
  z.object({ type: z.literal("date"), value: partialDate, normalization: dateNormalizationSchema.optional() }).strict(),
  z.object({ type: z.literal("entity"), mentionId: id }).strict()
]);
export const knowledgeCitationSchema = boundedEvidenceReferenceSchema.extend({ quote: text, passageIndex: z.number().int().nonnegative(), startUtf16: z.number().int().nonnegative().optional(), pdfCoverage: z.union([pdfCoverageSchema, z.object({ status: z.literal("unknown") }).strict()]).optional() }).strict();
export const knowledgeProposalSchema = z.object({
  assertionId: z.string().regex(/^as_[a-zA-Z0-9_-]+$/), workspaceId: id,
  kind: z.enum(["entity", "fact", "relationship", "occurrence"]), predicate: id, value: knowledgeValueSchema,
  subjectMentionId: id.optional(), mentionId: id.optional(), entityType: id.optional(),
  occurrenceId: id.optional(), participants: z.array(z.object({ role: id, mentionId: id }).strict()).max(20).optional(),
  attributes: z.array(z.object({ predicate: id, value: knowledgeValueSchema }).strict()).max(20).optional(),
  occurredTime: knowledgeTimeSchema.optional(), publicationTime: knowledgeTimeSchema.optional(),
  evidence: z.array(knowledgeCitationSchema).min(1).max(24),
  schemaId: id, modelScore: z.number().min(0).max(1).optional(),
  provenance: z.object({ kind: z.enum(["manual", "provider", "deterministic"]), invocationId: id.optional(), outputHash: id.optional(), provider: id.optional(), model: id.optional(), promptVersion: id.optional() }).strict(),
  derivedFrom: id.optional()
}).strict();
export type KnowledgeProposal = z.infer<typeof knowledgeProposalSchema>;
export type KnowledgeCitation = z.infer<typeof knowledgeCitationSchema>;
const tableSnapshotRefSchema = boundedEvidenceReferenceSchema.omit({ workspaceId: true, locator: true }).extend({
  sheet: z.string().min(1).max(500), headerRow: z.number().int().positive()
}).strict();
const rowRef = tableSnapshotRefSchema.extend({ passageIndex: z.number().int().nonnegative() }).strict();
const tableSourceChangeFields = {
  decisionId: id, workspaceId: id, prior: rowRef, priorRow: z.number().int().positive(),
  keyColumns: z.array(z.number().int().positive()).min(1).max(8).optional()
};
const tableSourceChangeSchema = z.discriminatedUnion("kind", [
  z.object({ ...tableSourceChangeFields, kind: z.literal("row-removed"), current: tableSnapshotRefSchema }).strict(),
  z.object({ ...tableSourceChangeFields, kind: z.literal("cell-cleared"), current: rowRef,
    currentRow: z.number().int().positive(), column: z.number().int().positive() }).strict()
]);
export type TableSourceChange = z.infer<typeof tableSourceChangeSchema>;
export type KnowledgeValue = z.infer<typeof knowledgeValueSchema>;
export const predicateDefinitionSchema = z.object({ name: id, kind: z.enum(["entity", "fact", "relationship", "occurrence"]), valueType: z.enum(["string", "number", "boolean", "date", "entity"]), fromTypes: z.array(id), toTypes: z.array(id) }).strict();
export const vocabularySchema = z.object({
  schemaId: id, entityTypes: z.array(id).min(1).max(30),
  predicates: z.array(predicateDefinitionSchema).min(1).max(100)
}).strict();
const vocabularyTerm = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const vocabularyAdditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entityType"), name: vocabularyTerm }).strict(),
  z.object({ kind: z.literal("predicate"), definition: predicateDefinitionSchema.extend({ name: vocabularyTerm, fromTypes: z.array(vocabularyTerm).max(30), toTypes: z.array(vocabularyTerm).max(30) }) }).strict()
]);
export type VocabularyAddition = z.infer<typeof vocabularyAdditionSchema>;
export type KnowledgeVocabulary = z.infer<typeof vocabularySchema>;
const baseEntityTypes = ["person", "organization", "agency"];
/**
 * Facility and agreement are not members of `investigation.v1`.
 * A detention site is not the organization that operates it, and an
 * intergovernmental instrument is not the procurement `contract` type.
 * A human records each addition with `knowledge.schema.extended`.
 */
export const i4EntityTypeAdditions = [
  { kind: "entityType" as const, name: "facility" },
  { kind: "entityType" as const, name: "agreement" }
] as const;
export const investigationVocabulary: z.infer<typeof vocabularySchema> = {
  schemaId: "investigation.v1", entityTypes: [...baseEntityTypes, "contract", "address"],
  predicates: [
    { name: "name", kind: "entity", valueType: "string", fromTypes: [], toTypes: [] },
    ...["identifier", "address", "description"].map(name => ({ name, kind: "fact" as const, valueType: "string" as const, fromTypes: [], toTypes: [] })),
    { name: "amount", kind: "fact", valueType: "number", fromTypes: [], toTypes: [] },
    { name: "date", kind: "fact", valueType: "date", fromTypes: [], toTypes: [] },
    ...["paid", "awarded", "employed_by", "owns", "associated_with"].map(name => ({ name, kind: "relationship" as const, valueType: "entity" as const, fromTypes: baseEntityTypes, toTypes: [...baseEntityTypes, "contract", "address"] })),
    ...["payment", "award", "appointment", "meeting", "ownership_change"].map(name => ({ name, kind: "occurrence" as const, valueType: "string" as const, fromTypes: [], toTypes: [] }))
  ]
};
export const investigationRecordSchema = z.object({
  recordId: id, kind: z.enum(["note", "brief", "question", "pattern", "request", "correspondence", "response"]),
  status: z.enum(["saved", "dismissed", "open"]), title: text, body: z.string().max(10000),
  caseIds: z.array(id).min(1).max(12), supporting: z.array(id).max(100), contradicting: z.array(id).max(100),
  citations: z.array(knowledgeCitationSchema).max(256), occurredOn: partialDate.optional(),
  relatedRecordId: id.optional(), invocationId: id.optional(), scopeFingerprint: id.optional()
}).strict();
export type InvestigationRecord = z.infer<typeof investigationRecordSchema>;
export const knowledgePayloadSchemas = {
  "investigation.record.saved": investigationRecordSchema.extend({
    workspaceId: id, decisionId: id,
    dependencyCitations: z.array(knowledgeCitationSchema).max(256),
    dependencyAssertionIds: z.array(id).max(100), dependencyRecordIds: z.array(id).max(24),
    dependencyCaseIds: z.array(id).min(1).max(12),
    dependencyAssertionFingerprints: z.array(z.object({assertionId: id, fingerprint: id}).strict()).max(100).default([])
  }).strict(),
  "investigation.created": z.object({ caseId: id, title: text, question: text, scope: text, notes: z.string().max(10000) }).strict(),
  "investigation.selected": z.object({ caseId: id.nullable() }).strict(),
  "investigation.membership.changed": z.object({ caseId: id, targetKind: z.enum(["evidence", "knowledge", "entity"]), targetId: id, included: z.boolean() }).strict(),
  "investigation.hypothesis.recorded": z.object({ caseId: id, hypothesisId: id, statement: text, supporting: z.array(id).max(100), contradicting: z.array(id).max(100) }).strict(),
  "knowledge.schema.recorded": vocabularySchema,
  "knowledge.schema.extended": z.object({ baseSchemaId: id, schemaId: id, addition: vocabularyAdditionSchema, rationale: text, decisionId: id }).strict(),
  "knowledge.proposed": knowledgeProposalSchema,
  "knowledge.table.source_changed": tableSourceChangeSchema,
  "knowledge.reviewed": z.object({ assertionId: id, proposalEventId: id, action: z.enum(["accept", "reject", "withdraw", "supersede", "dispute"]), rationale: text, replacementId: id.optional(), decisionId: id }).strict(),
  "knowledge.mention.bound": z.object({ mentionId: id, entityId: z.string().regex(/^ent_[a-zA-Z0-9_-]+$/), entityType: id, label: text, assertionId: id, previousEntityId: id.nullable(), rationale: text, decisionId: id }).strict(),
  "knowledge.source.lineage": z.object({ evidenceId: id, originId: id, independence: z.enum(["independent", "derived", "unknown"]), rationale: text }).strict(),
  "knowledge.numeric_date_order.set": z.object({
    workspaceId: id, decisionId: id, order: z.enum(["unambiguous-only", "month-day"]), rationale: text
  }).strict(),
  /**
   * Workspace gate for local literal extraction. `externalProviders` is fixed:
   * this event cannot authorize a provider call. External processing stays on
   * the public_safe document-processing approval.
   */
  "knowledge.local_extraction.authorized": z.object({
    workspaceId: id,
    decisionId: id,
    posture: z.enum(["local-only", "revoked"]),
    externalProviders: z.literal("separately-approved"),
    rationale: text
  }).strict()
} as const;
export type KnowledgeV2Type = keyof typeof knowledgePayloadSchemas;

const numberBodyPattern = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/g;

export interface QuotedExactNumber {
  readonly start: number;
  readonly end: number;
  readonly value: number;
}

/**
 * A quoted number whose exact digits are one standalone token.
 * `$` is currency, not part of the value. Trailing fractional zeros are
 * insignificant, so `12.50` and `12.5` are the same value and `1,234.00`
 * is `1234`. A hyphen between tokens is a separator, not a sign. Leading
 * zeros, decimals that do not print back after stripping those zeros, and
 * integers outside `Number.MAX_SAFE_INTEGER` are not matches.
 */
export function findQuotedExactNumbers(quote: string): QuotedExactNumber[] {
  const found: QuotedExactNumber[] = [];
  for (const match of quote.matchAll(numberBodyPattern)) {
    const bodyStart = match.index ?? -1;
    if (bodyStart < 0) continue;
    const body = match[0];
    const canonical = body.replaceAll(",", "");
    const whole = canonical.split(".")[0] ?? "";
    if (whole.length > 1 && whole.startsWith("0")) continue;
    const prefix = readNumberPrefix(quote, bodyStart);
    const end = bodyStart + body.length;
    if (!isStandaloneNumberToken(quote, prefix.start, end)) continue;
    const printed = `${prefix.sign === "-" ? "-" : ""}${stripTrailingFractionalZeros(canonical)}`;
    const numeric = Number(`${prefix.sign === "-" ? "-" : ""}${canonical}`);
    if (!Number.isFinite(numeric) || String(numeric) !== printed) continue;
    if (!printed.includes(".") && !Number.isSafeInteger(numeric)) continue;
    found.push({ start: prefix.start, end, value: numeric });
  }
  return found;
}

function readNumberPrefix(quote: string, bodyStart: number): { start: number; sign: "" | "+" | "-" } {
  let marker = bodyStart - 1;
  while (/[ \t\u00a0\u202f]/u.test(quote[marker] ?? "")) marker--;
  const signedDollar = quote[marker - 1];
  const beforeSignedDollar = quote[marker - 2] ?? "";
  if (quote[marker] === "$" && (signedDollar === "+" || signedDollar === "-") &&
      !isNumberGlue(beforeSignedDollar) && beforeSignedDollar !== "$") {
    return { start: marker - 1, sign: signedDollar };
  }
  let start = bodyStart;
  let sign: "" | "+" | "-" = "";
  const takeDollar = () => {
    if (quote[start - 1] !== "$") return;
    const before = quote[start - 2] ?? "";
    if (isNumberGlue(before) || before === "$") return;
    start -= 1;
  };
  const takeSign = () => {
    const mark = quote[start - 1];
    if (mark !== "+" && mark !== "-") return;
    const before = quote[start - 2] ?? "";
    if (isNumberGlue(before)) return;
    sign = mark;
    start -= 1;
  };
  if (quote[start - 1] === "+" || quote[start - 1] === "-") {
    takeSign();
    takeDollar();
  } else if (quote[start - 1] === "$") {
    takeDollar();
    takeSign();
  }
  return { start, sign };
}

function stripTrailingFractionalZeros(digits: string): string {
  if (!digits.includes(".")) return digits;
  const [whole, fraction = ""] = digits.split(".");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed.length === 0 ? whole! : `${whole}.${trimmed}`;
}

function isNumberGlue(character: string): boolean {
  return /[\p{L}\p{N}_,\-]/u.test(character);
}

function isStandaloneNumberToken(quote: string, start: number, end: number): boolean {
  const before = quote[start - 1] ?? "";
  const after = quote[end] ?? "";
  if (/[\p{L}\p{N}_,\-]/u.test(before)) return false;
  if (before === "." && /\d/u.test(quote[start - 2] ?? "")) return false;
  if (/[\p{L}\p{N}_\-]/u.test(after)) return false;
  if (after === "," && /^\s*\d/u.test(quote.slice(end + 1))) return false;
  if (after === "." && /\d/u.test(quote[end + 1] ?? "")) return false;
  return true;
}

/** Literal grounding shared by manual commands and external proposal validation. */
export function isKnowledgeValueGrounded(value: Exclude<KnowledgeValue, { type: "entity" }>, quote: string): boolean {
  if (value.type === "date") return isGroundedDate(value.value, quote, value.normalization);
  if (value.type === "number") {
    return findQuotedExactNumbers(quote).some((token) => token.value === value.value)
      && (!value.unit || quote.includes(value.unit));
  }
  const literal = String(value.value);
  return value.type === "boolean" ? new RegExp(`\\b${literal}\\b`, "i").test(quote) : quote.includes(literal);
}
