import { createHash } from "node:crypto";
import { z } from "zod";
import {
  HELIX_TEXT_SEARCH_LIMIT,
  HelixTextIndexError,
  readNodesContainingAny,
  searchNodeTextIndexBatch,
  type HelixReadClient,
  type NodeTextSearchQuery,
  type RankedTextHit,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { containsCredentialShapedEvidenceText } from "../../ontology/src/credential-text.js";
import { buildGraphProjection } from "../../ontology/src/graph-projection.js";
import { projectIngestionProducers } from "../../ontology/src/ingestion-producer.js";
import { applyKnowledgeEvents } from "../../ontology/src/knowledge-projection.js";
import { modelInputWithheldEvidenceIds } from "../../ontology/src/model-input-restriction.js";
import { matchSourceQuote } from "../../ontology/src/knowledge-grounding.js";
import { hashAgentContextPack, registerContextPackPayloadParserAuthority, type AgentContextPackJsonValue, type ContextPackDescriptor, type ContextPackRef, type ContextPackRegistry } from "./context-packs.js";
import { extractYearMonthFromText, selectCorpusPassages, type CorpusSelectionCandidate } from "./corpus-passage-selection.js";
import { assertAgentSecretSafeText, isAgentSecretSafeText } from "./secret-safety.js";
import { investigationHarnessReadRequest } from "./investigation-harness.js";
import { queryHelixPassages, readHelixExtractionRecords, toHelixQueryReport, type HelixPassageHit } from "../../ontology/src/helix-text-query.js";
import { evaluateLegalEscalationGate, type CitedRule } from "../../prr/src/deadlines.js";
import { floridaAccess, floridaEnforcement, floridaExemptions, floridaOversight, auditFloridaFee } from "../../prr/src/regimes/florida.js";
import { auditFoiaFee, foiaAccess, foiaEnforcement, foiaExemptions, foiaOversight } from "../../prr/src/regimes/foia.js";
import { investigativeCorpusSchema, recordClassSchema, type FeeAudit, type FeeQuote, type InvestigativeCorpus } from "../../prr/src/investigative-types.js";
import { trackNegotiation } from "../../prr/src/negotiation-posture.js";

export interface DeterministicFeeBinding {
  readonly regimeId: "us-federal-foia" | "florida-public-records";
  readonly feeAuditRef: `sha256:${string}`;
  readonly audit: FeeAudit;
}

export interface CorpusReadBinding {
  readonly harnessToolId: string;
  readonly helixReportHitCount: number;
  readonly hits: readonly HelixPassageHit[];
}

const federalMarker = /5 U\.S\.C\.|OGIS|administrative-appeal/i;
const floridaMarker = /119\.12|16\.60|286\.011/;

export function specialistOutputCrossContaminated(jurisdictionName: string | undefined, output: unknown): boolean {
  const text = JSON.stringify(output);
  if (jurisdictionName === "florida-public-records") return federalMarker.test(text);
  if (jurisdictionName === "us-federal-foia") return floridaMarker.test(text);
  return false;
}

export function assertSpecialistHandoffGates(handoff: {
  readonly safeSummary: string;
  readonly nextSafeActions: readonly { readonly effect: string }[];
}): void {
  if (/\bprr (?:follow-?up )?sent\b/i.test(handoff.safeSummary)) {
    throw new Error("specialist handoff must not claim a PRR was sent");
  }
  if (handoff.nextSafeActions.some((action) => action.effect !== "none" && action.effect !== "local-only" && action.effect !== "request-approval")) {
    throw new Error("specialist handoff keeps external effects human-gated");
  }
}

export function bindDeterministicFeeAudit(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): DeterministicFeeBinding | undefined {
  const readModel = packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1");
  const jurisdiction = packs.find((pack) => pack.ref.contextPackId === "jurisdiction-pack-summary.v1");
  const fee = record(record(readModel?.payload)?.fee);
  const packName = typeof record(jurisdiction?.payload)?.packName === "string"
    ? String(record(jurisdiction?.payload)?.packName)
    : undefined;
  if (fee === undefined || (packName !== "us-federal-foia" && packName !== "florida-public-records")) return undefined;
  const quote = feeQuoteFromRecord(fee);
  if (quote === undefined) return undefined;
  const audit = packName === "florida-public-records" ? auditFloridaFee(quote) : auditFoiaFee(quote);
  return { regimeId: packName, feeAuditRef: hashAudit(audit), audit };
}

export async function bindCorpusRead(input: {
  readonly runId: string;
  readonly taskId: string;
  readonly databaseName: string;
  readonly terms: readonly string[];
  readonly client: HelixReadClient;
}): Promise<CorpusReadBinding> {
  if (input.terms.length === 0) {
    throw new Error("corpus read requires terms taken from the evidence.");
  }
  const request = investigationHarnessReadRequest({
    toolRequestId: `toolreq_${input.runId}_corpus`,
    residentAgentId: "agent_default",
    taskId: input.taskId,
    runId: input.runId,
    databaseName: input.databaseName
  });
  const result = await queryHelixPassages(input.client, {
    databaseName: input.databaseName,
    terms: input.terms
  });
  const report = toHelixQueryReport(result, "local-context");
  return {
    harnessToolId: request.toolId,
    helixReportHitCount: report.summary.hitCount,
    hits: report.hits
  };
}

export function corpusTermsFromPacks(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): readonly string[] {
  const evidence = packs.find((pack) => pack.ref.contextPackId === "evidence-summary.v1");
  const items = record(evidence?.payload)?.items;
  const words = (Array.isArray(items) ? items : []).flatMap((item) => {
    const narrative = record(item)?.safeNarrative;
    return typeof narrative === "string" ? narrative.split(/[^A-Za-z0-9]+/) : [];
  }).filter((word) => word.length >= 5);
  return [...new Set(words)].slice(0, 6);
}

export function corpusHitIsInPrompt(hit: HelixPassageHit, promptText: string): boolean {
  const core = hit.snippet.replace(/^\.\.\./, "").replace(/\.\.\.$/, "").trim();
  return core.length > 0 && promptText.includes(core);
}

export function withStatutoryAuditSignals<T extends object>(
  payload: T,
  packName: string | undefined
): T {
  const source = payload as Record<string, unknown>;
  const binding = bindDeterministicFeeAudit([
    { ref: { contextPackId: "prr-read-model.v1" }, payload: source },
    { ref: { contextPackId: "jurisdiction-pack-summary.v1" }, payload: { packName } }
  ]);
  const production = record(source.production);
  if (production === undefined && binding === undefined) return payload;
  const stalling = record(production?.stalling) ?? { possible: false, confirmed: false, signals: [] };
  const signals = Array.isArray(stalling.signals) ? [...stalling.signals] : [];
  if (binding !== undefined) {
    for (const finding of binding.audit.findings) {
      signals.push({ kind: `statutory-${finding.code}`, explanation: finding.explanation });
    }
  }
  if (production === undefined) return payload;
  return {
    ...payload,
    production: {
      ...production,
      stalling: { ...stalling, signals }
    }
  } as T;
}

export function jurisdictionPackName(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): string | undefined {
  const jurisdiction = packs.find((pack) => pack.ref.contextPackId === "jurisdiction-pack-summary.v1");
  const name = record(jurisdiction?.payload)?.packName;
  return typeof name === "string" ? name : undefined;
}

export interface ResidentStatutoryReview {
  readonly feeFindings: readonly string[];
  readonly promptSentences: readonly string[];
  readonly oversight: readonly string[];
  readonly enforcementOptions: readonly string[];
  readonly blockedGates: readonly string[];
  readonly filingBlocked: boolean;
  readonly impasse: boolean;
  readonly addressee: string;
}

export function residentStatutoryReview(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): ResidentStatutoryReview {
  const feeBinding = bindDeterministicFeeAudit(packs);
  const packName = jurisdictionPackName(packs);
  const corpus = corpusFromPacks(packs, feeBinding?.audit === undefined ? undefined : feeQuoteFromRecord(record(record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload)?.fee) ?? {}));
  const florida = packName === "florida-public-records";
  const federal = packName === "us-federal-foia";
  const feeFindings = (feeBinding?.audit.findings.map((finding) => finding.explanation).filter((text) => text.length > 0) ?? []).slice(0, 12);
  if (corpus === undefined || (!florida && !federal)) {
    return {
      feeFindings: safeReviewLines(feeFindings),
      promptSentences: safeReviewLines(feeFindings),
      oversight: [],
      enforcementOptions: [],
      blockedGates: blockedGates({
        sendApproved: sendApprovedFromPacks(packs),
        impasse: false,
        filingBlocked: florida,
        legalReady: legalReadyFromPacks(packs)
      }),
      filingBlocked: florida,
      impasse: false,
      addressee: "records custodian"
    };
  }
  const posture = trackNegotiation(corpus.correspondence, corpus.asOf);
  const access = florida ? floridaAccess(corpus, posture) : foiaAccess(corpus, posture);
  const exemptions = florida ? floridaExemptions(corpus) : foiaExemptions(corpus);
  const enforcement = access.impasse || florida
    ? (florida ? floridaEnforcement(corpus, access, posture) : foiaEnforcement(corpus, access, posture))
    : null;
  const oversight = access.impasse || florida
    ? (florida ? floridaOversight(corpus, posture) : foiaOversight(corpus, posture))
    : null;
  const filingBlocked = florida && enforcement?.filingBlocked === true;
  const exemptionLines = exemptions.map((finding) => finding.explanation).filter((text) => text.length > 0);
  const reviewFindings = safeReviewLines([...exemptionLines, ...feeFindings]).slice(0, 12);
  return {
    feeFindings: reviewFindings,
    promptSentences: safeReviewLines(feeFindings),
    oversight: safeReviewLines(oversight?.offices.map((office) => office.office) ?? []).slice(0, 12),
    enforcementOptions: safeReviewLines(enforcement?.options.map((option) => option.title) ?? []).slice(0, 12),
    blockedGates: blockedGates({
      sendApproved: sendApprovedFromPacks(packs),
      impasse: access.impasse,
      filingBlocked,
      legalReady: legalReadyFromPacks(packs)
    }),
    filingBlocked,
    impasse: access.impasse,
    addressee: safeReviewLines([corpus.agency.custodianOffice ?? corpus.agency.name])[0] ?? "records custodian"
  };
}

function safeReviewLines(values: readonly string[]): string[] {
  return values.filter((value) => {
    try {
      assertAgentSecretSafeText(value, "statutory review");
      return value.length > 0;
    } catch {
      return false;
    }
  });
}

function blockedGates(input: {
  readonly sendApproved: boolean;
  readonly impasse: boolean;
  readonly filingBlocked: boolean;
  readonly legalReady: boolean;
}): readonly string[] {
  const gates: string[] = [];
  if (!input.sendApproved) gates.push("send is blocked until a human approves.");
  if (!input.legalReady) gates.push("legal escalation is not ready.");
  if (input.impasse) gates.push("the file is at impasse and no external filing is authorized.");
  if (input.filingBlocked) gates.push("section 119.12 filing is blocked while improper purpose is unanswered.");
  return gates;
}

function gateReady(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[],
  kind: "send" | "legal-escalation"
): boolean | undefined {
  const readModel = record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload);
  const gates = Array.isArray(readModel?.gates) ? readModel.gates : [];
  const gate = gates.map((entry) => record(entry)).find((entry) => entry?.kind === kind);
  if (gate === undefined) return undefined;
  return gate.ready === true && gate.locked !== true;
}

function sendApprovedFromPacks(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): boolean {
  return gateReady(packs, "send") === true;
}

function legalReadyFromPacks(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): boolean {
  const recorded = gateReady(packs, "legal-escalation");
  if (recorded !== undefined) return recorded;
  const readModel = record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload);
  const scope = record(readModel?.scope);
  const prrRequestId = typeof scope?.id === "string" ? scope.id : undefined;
  if (prrRequestId === undefined || !/^prr_[A-Za-z0-9_-]+$/.test(prrRequestId)) return false;
  const deadline = record(readModel?.deadline);
  const stalling = record(record(readModel?.production)?.stalling);
  const escalation = record(record(readModel?.production)?.escalation);
  const evidenceIds = evidenceIdsOf(record(readModel?.fee)?.evidenceIds) ?? [];
  const userConfirmedEscalation = escalation?.userConfirmed === true || escalation?.confirmed === true;
  try {
    return evaluateLegalEscalationGate({
      prrRequestId,
      hasConfirmedDeadlineBasis: deadline?.source === "confirmed",
      hasUserConfirmedStalling: stalling?.confirmed === true,
      citedRules: citedRulesFromPacks(packs),
      evidenceIds: [...evidenceIds],
      userConfirmedEscalation
    }).ready;
  } catch {
    return false;
  }
}

function citedRulesFromPacks(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): CitedRule[] {
  const jurisdiction = record(packs.find((pack) => pack.ref.contextPackId === "jurisdiction-pack-summary.v1")?.payload);
  const name = typeof jurisdiction?.packName === "string" ? jurisdiction.packName : "";
  const version = typeof jurisdiction?.packVersion === "string" ? jurisdiction.packVersion : "";
  const cited = Array.isArray(jurisdiction?.citedRules) ? jurisdiction.citedRules : [];
  return cited.flatMap((entry) => {
    const row = record(entry);
    const label = typeof row?.label === "string" ? row.label : "";
    const citation = typeof row?.citation === "string" ? row.citation : "";
    if (name.length === 0 || version.length === 0 || label.length === 0 || citation.length === 0) return [];
    return [{ jurisdictionPack: { name, version }, label, citation }];
  });
}

export function corpusFromPacks(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[],
  quote: FeeQuote | undefined
): InvestigativeCorpus | undefined {
  const readModel = record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload);
  const jurisdiction = record(packs.find((pack) => pack.ref.contextPackId === "jurisdiction-pack-summary.v1")?.payload);
  const evidence = record(packs.find((pack) => pack.ref.contextPackId === "evidence-summary.v1")?.payload);
  const packName = typeof jurisdiction?.packName === "string" ? jurisdiction.packName : undefined;
  if (packName !== "us-federal-foia" && packName !== "florida-public-records") return undefined;
  const lifecycle = record(readModel?.lifecycle);
  const agencyName = typeof lifecycle?.agencyName === "string" ? lifecycle.agencyName : "records custodian";
  const items = Array.isArray(evidence?.items) ? evidence.items : [];
  const evidenceItems = items.flatMap((item) => {
    const row = record(item);
    const evidenceId = typeof row?.evidenceId === "string" ? row.evidenceId : undefined;
    const contentHash = typeof row?.contentHash === "string" ? row.contentHash : undefined;
    const summary = typeof row?.safeNarrative === "string" ? row.safeNarrative : undefined;
    const eventId = typeof row?.ingestionEventId === "string" && /^evt_[A-Za-z0-9_-]+$/.test(row.ingestionEventId)
      ? row.ingestionEventId
      : undefined;
    if (evidenceId === undefined || contentHash === undefined || summary === undefined || eventId === undefined) return [];
    return [{
      evidenceId,
      eventIds: [eventId],
      contentHash,
      recordClass: recordClassOf(row?.recordClass),
      summary,
      entities: []
    }];
  });
  const history = Array.isArray(readModel?.correspondenceHistory) ? readModel.correspondenceHistory : [];
  const correspondence = history.flatMap((entry, index) => {
    const row = record(entry);
    const occurredAt = typeof row?.occurredAt === "string" ? row.occurredAt.slice(0, 10) : undefined;
    const subject = typeof row?.subject === "string" ? row.subject : undefined;
    if (occurredAt === undefined || subject === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(occurredAt)) return [];
    const posture = correspondencePosture(row?.posture);
    return [{
      roundId: `round_pack_${index + 1}`,
      direction: row?.direction === "outbound" ? "outbound" as const : "inbound" as const,
      occurredOn: occurredAt,
      ...(posture === undefined ? {} : { posture }),
      summary: subject,
      evidenceIds: evidenceItems.slice(0, 1).map((item) => item.evidenceId)
    }];
  });
  const recordedKind = typeof lifecycle?.agencyKind === "string"
    ? lifecycle.agencyKind
    : typeof record(readModel?.agency)?.kind === "string"
      ? record(readModel?.agency)?.kind as string
      : undefined;
  const generatedAt = typeof readModel?.generatedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(readModel.generatedAt)
    ? readModel.generatedAt.slice(0, 10)
    : undefined;
  const asOf = correspondence.map((round) => round.occurredOn).sort().at(-1) ?? generatedAt;
  const anchor = evidenceItems[0];
  if (asOf === undefined || anchor === undefined || recordedKind === undefined) return undefined;
  const exemptionClaims = exemptionClaimsFromPacks(readModel, evidenceItems);
  const parsed = investigativeCorpusSchema.safeParse({
    investigationId: `inv_${anchor.evidenceId}`,
    jurisdictionId: packName,
    agency: {
      name: agencyName,
      kind: recordedKind
    },
    asOf,
    evidence: evidenceItems,
    timeline: [],
    contradictions: [],
    graph: [],
    correspondence,
    ...(quote === undefined ? {} : { feeQuote: quote }),
    ...(exemptionClaims.length === 0 ? {} : { exemptionClaims })
  });
  return parsed.success ? parsed.data : undefined;
}

function exemptionClaimsFromPacks(
  readModel: Record<string, unknown> | undefined,
  evidenceItems: readonly { readonly evidenceId: string }[]
) {
  const known = new Set(evidenceItems.map((item) => item.evidenceId));
  const exemptions = Array.isArray(record(readModel?.production)?.exemptions)
    ? record(readModel?.production)?.exemptions as unknown[]
    : [];
  return exemptions.flatMap((entry) => {
    const row = record(entry);
    if (row === undefined) return [];
    const claimId = claimIdFromExemption(typeof row.exemptionId === "string" ? row.exemptionId : "");
    const source = typeof row.sourceEvidenceId === "string" && known.has(row.sourceEvidenceId)
      ? row.sourceEvidenceId
      : evidenceItems[0]?.evidenceId;
    if (claimId === undefined || source === undefined) return [];
    const cited = Array.isArray(row.citedRules) ? row.citedRules : [];
    const citation = cited.map((rule) => record(rule)?.citation).find((value): value is string => typeof value === "string" && value.length > 0);
    const basis = exemptionBasis(row.basis);
    return [{
      claimId,
      basis,
      evidenceIds: [source],
      blanketRecord: row.blanketRecord === true,
      ...(citation === undefined ? {} : { citation: citation.slice(0, 500) })
    }];
  });
}

const exemptionBasisValues = new Set([
  "deliberative-process", "executive-privilege", "marsy-law-names", "litigation-work-product",
  "criminal-investigative", "personnel-address", "trade-secret", "body-camera", "other"
]);

function exemptionBasis(value: unknown) {
  return typeof value === "string" && exemptionBasisValues.has(value)
    ? value as "other"
    : "other";
}

function claimIdFromExemption(exemptionId: string): string | undefined {
  const body = exemptionId.replace(/^exemption_/, "").replace(/[^a-zA-Z0-9_-]/g, "");
  const claimId = body.startsWith("ex_") ? body : `ex_${body}`;
  return /^ex_[a-zA-Z0-9_-]+$/.test(claimId) ? claimId : undefined;
}

function recordClassOf(value: unknown): InvestigativeCorpus["evidence"][number]["recordClass"] {
  return recordClassSchema.safeParse(value).success ? value as InvestigativeCorpus["evidence"][number]["recordClass"] : "other";
}

function feeQuoteFromRecord(fee: Record<string, unknown> | undefined): FeeQuote | undefined {
  if (fee === undefined || typeof fee.amountCents !== "number") return undefined;
  const requesterCategory = requesterCategoryOf(fee.requesterCategory);
  const evidenceIds = evidenceIdsOf(fee.evidenceIds);
  if (requesterCategory === undefined || evidenceIds === undefined) return undefined;
  const role = rateRole(fee.rateRole);
  const medium = format(fee.format);
  return {
    amountCents: fee.amountCents,
    requesterCategory,
    itemized: fee.itemized === true,
    evidenceIds,
    ...(typeof fee.searchHours === "number" ? { claimedSearchHours: fee.searchHours } : {}),
    ...(typeof fee.reviewHours === "number" ? { claimedReviewHours: fee.reviewHours } : {}),
    ...(typeof fee.duplicationPages === "number" ? { claimedDuplicationPages: fee.duplicationPages } : {}),
    ...(typeof fee.twoSided === "boolean" ? { twoSided: fee.twoSided } : {}),
    ...(typeof fee.certifiedCopies === "number" ? { certifiedCopies: fee.certifiedCopies } : {}),
    ...(typeof fee.hourlyRateCents === "number" ? { hourlyRateCents: fee.hourlyRateCents } : {}),
    ...(role === undefined ? {} : { rateRole: role }),
    ...(medium === undefined ? {} : { format: medium }),
    ...(typeof fee.emailsReviewed === "number" ? { emailsReviewed: fee.emailsReviewed } : {}),
    ...(typeof fee.extensiveUseAsserted === "boolean" ? { extensiveUseAsserted: fee.extensiveUseAsserted } : {}),
    ...(typeof fee.depositCents === "number" ? { depositCents: fee.depositCents } : {}),
    ...(fee.recordSensitivity === "structured-low-exemption" || fee.recordSensitivity === "unstructured-high-exemption" || fee.recordSensitivity === "unknown"
      ? { recordSensitivity: fee.recordSensitivity }
      : {})
  };
}

function hashAudit(audit: FeeAudit): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(JSON.stringify(audit)).digest("hex")}`;
}

function requesterCategoryOf(value: unknown): FeeQuote["requesterCategory"] | undefined {
  return value === "news-media" || value === "educational-or-scientific" || value === "commercial" || value === "other"
    ? value
    : undefined;
}

function evidenceIdsOf(value: unknown): FeeQuote["evidenceIds"] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 24) return undefined;
  const ids = value.filter((item): item is string => typeof item === "string" && /^ev_[a-zA-Z0-9_-]+$/.test(item));
  return ids.length === value.length ? ids as FeeQuote["evidenceIds"] : undefined;
}

function rateRole(value: unknown): FeeQuote["rateRole"] | undefined {
  return value === "general-counsel" || value === "attorney" || value === "clerical" || value === "it" || value === "lowest-paid-capable" || value === "unspecified"
    ? value
    : undefined;
}

function format(value: unknown): FeeQuote["format"] | undefined {
  return value === "native-electronic" || value === "paper-print" || value === "pdf-review" || value === "email-body-review" || value === "email-header-log" || value === "unspecified"
    ? value
    : undefined;
}

const correspondencePostureValues = new Set([
  "request", "acknowledgment", "vague-delay", "fee-quote", "narrowing-offer", "exemption-claim",
  "precondition", "refusal", "production", "contractor-deflection", "device-denial", "format-pivot",
  "deadline-extension", "clarification"
]);

function correspondencePosture(value: unknown) {
  return typeof value === "string" && correspondencePostureValues.has(value)
    ? value as "fee-quote"
    : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export const corpusPassagesContextPackId = "corpus-passages.v1";
export const corpusPassageLimit = 32;
export const corpusPassagesPerDocumentQuota = 4;
export const corpusMaxPerDocumentQueries = 64;
const corpusPerDocumentQueryLimit = corpusPassagesPerDocumentQuota;
const corpusQueryLimit = 12;
const corpusMaxBatchQueries = 128;
const corpusBm25BatchReadSize = 12;
const corpusPassageMaxCharacters = 2_000;
export const corpusPassageTextBudgetBytes = 32_768;
export const corpusPassagesPayloadBudgetBytes = 65_536;
const corpusPassageProperties = ["evidenceId", "sourceId", "contentHash", "extractionId", "locator"] as const;

const gapKindQueries: Readonly<Record<string, string>> = Object.freeze({
  "agreement-without-invoice": "agreement invoice payment",
  "roster-agency-without-production": "roster agency production records",
  "county-na-blindspots": "county not available records",
  "missing-grounded-date": "effective date dated"
});
const gapKindPattern = new RegExp(`\\b(${Object.keys(gapKindQueries).join("|")})\\b`, "g");
const agreementIdentifierPattern = /\b(?:contract|agreement|igsa|iga|mou|moa|purchase\s+order|task\s+order|po)\b[\s.:#-]*(?:no\.?|number|num\.?|#)?[\s.:#-]*([A-Za-z0-9][A-Za-z0-9./-]{2,39})/gi;
const codedIdentifierPattern = /\b[A-Z]{2,10}-\d{2,}(?:-[A-Z0-9]+)*\b/g;
const evidenceExtensionPattern = /\.(?:pdf|csv|xlsx|xls|docx|doc|txt|md|json|xml|html|htm|eml|msg|rtf|tsv|png|jpg|jpeg|tiff|tif)$/i;
const opaqueEvidenceIdPattern = /^(?:ev|imp|src|occ)_[A-Za-z0-9_-]+$/i;
const opaqueScopeIdPattern = /^(?:inv|task|run|ws|ev|imp|src|occ)_[A-Za-z0-9_-]+$/i;
const importDatasetLabelPattern = /^Public ingestion import\b/i;
const queryStopWords = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "onto", "about", "over", "under",
  "are", "was", "were", "has", "have", "had", "not", "but", "all", "any", "its", "our", "their",
  "your", "his", "her", "she", "him", "they", "them", "will", "would", "should", "could", "can",
  "may", "might", "shall", "must", "been", "being", "than", "then", "when", "where", "which",
  "what", "who", "whom", "whose", "why", "how", "also", "other", "such", "each", "more", "most"
]);

export interface CorpusQueryPlan {
  readonly exact: readonly string[];
  readonly bm25: readonly string[];
}

export interface CorpusQuerySeeds {
  readonly taskTitle?: string | undefined;
  readonly objective?: string | undefined;
  readonly evidenceLabels?: Readonly<Record<string, string | readonly string[]>> | readonly string[] | undefined;
  readonly conflictSeedQueries?: readonly string[] | undefined;
}

export interface CorpusPassageSearchHit {
  readonly passageId: string;
  readonly evidenceId: string;
  readonly contentHash: string;
  readonly text: string;
  readonly locator?: string | undefined;
  readonly score: number;
  readonly retrieval?: "bm25" | "hybrid" | undefined;
  readonly governanceWithheld?: boolean | undefined;
}

export interface CorpusModelInputRestriction {
  readonly withheldEvidenceIds: ReadonlySet<string>;
  readonly isWithheldPassage?: (text: string) => boolean;
}

export interface CorpusPassageBatchQuery {
  readonly text: string;
  readonly evidenceId?: string | undefined;
  readonly limit: number;
}

export type CorpusPassageSearch = (queryText: string, limit: number) => Promise<readonly CorpusPassageSearchHit[]>;
export type CorpusPassageBatchSearch = (queries: readonly CorpusPassageBatchQuery[]) => Promise<readonly (readonly CorpusPassageSearchHit[])[]>;

export type CorpusPassagesSource = {
  readonly readEvents: () => Promise<readonly KnowledgeEvent[]>;
  readonly readWithheldEvidenceIds?: (events: readonly KnowledgeEvent[], evidenceIds: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly readModelInputRestriction?: (events: readonly KnowledgeEvent[], evidenceIds: readonly string[]) => Promise<CorpusModelInputRestriction>;
  readonly readConflictSeedQueries?: (events: readonly KnowledgeEvent[], evidenceIds: readonly string[]) => Promise<readonly string[]>;
} & (
  | { readonly client: HelixReadClient; readonly databaseName: string }
  | { readonly searchPassages: CorpusPassageSearch }
  | { readonly searchPassagesBatch: CorpusPassageBatchSearch }
);

const corpusConflictSeedQueryLimit = 6;
const corpusConflictSeedQueryMaxLength = 160;

const sha256Pattern = /^sha256:[a-f0-9]{64}$/;
const corpusPassageSchema = z.object({
  passageId: z.string().min(1).max(200),
  evidenceId: z.string().regex(/^ev_[A-Za-z0-9_-]+$/),
  contentHash: z.string().regex(sha256Pattern),
  locator: z.string().max(500).optional(),
  matchedBy: z.array(z.enum(["exact", "bm25"])).min(1).max(2),
  textSha256: z.string().regex(sha256Pattern),
  text: z.string().min(1).max(corpusPassageMaxCharacters)
}).strict().superRefine((value, ctx) => {
  if (!isAgentSecretSafeText(value.text) || containsCredentialShapedEvidenceText(value.text) ||
    !isAgentSecretSafeText(value.passageId) || (value.locator !== undefined && !isAgentSecretSafeText(value.locator))) {
    ctx.addIssue({ code: "custom", message: "corpus passage must be secret-safe" });
  }
  if (sha256Text(value.text) !== value.textSha256) {
    ctx.addIssue({ code: "custom", message: "corpus passage text hash mismatch" });
  }
});
const corpusOmittedSchema = z.object({
  outOfScope: z.number().int().nonnegative(),
  governance: z.number().int().nonnegative(),
  secretRisk: z.number().int().nonnegative(),
  overLength: z.number().int().nonnegative(),
  budget: z.number().int().nonnegative(),
  duplicateBoilerplate: z.number().int().nonnegative().optional()
}).strict();
const corpusPassagesPayloadSchema = z.object({
  schemaVersion: z.literal("corpus-passages.v1"),
  status: z.enum(["bound", "unbound"]),
  trust: z.literal("untrusted-source-text"),
  queryPlan: z.object({
    exact: z.array(z.string().min(1).max(120)).max(corpusQueryLimit),
    bm25: z.array(z.string().min(1).max(240)).max(corpusQueryLimit)
  }).strict(),
  bm25: z.enum(["ranked", "index-unavailable", "not-run"]),
  passages: z.array(corpusPassageSchema).max(corpusPassageLimit),
  omitted: corpusOmittedSchema
}).strict().superRefine((value, ctx) => {
  if (value.status === "unbound" && value.passages.length > 0) {
    ctx.addIssue({ code: "custom", message: "an unbound corpus pack carries no passages" });
  }
  if (new Set(value.passages.map((passage) => passage.passageId)).size !== value.passages.length) {
    ctx.addIssue({ code: "custom", message: "corpus passages must be unique" });
  }
  if (value.passages.reduce((sum, passage) => sum + Buffer.byteLength(passage.text, "utf8"), 0) > corpusPassageTextBudgetBytes) {
    ctx.addIssue({ code: "custom", message: "corpus passages exceed the text budget" });
  }
});

export type CorpusPassagesPayload = z.infer<typeof corpusPassagesPayloadSchema>;
export type CorpusPassage = CorpusPassagesPayload["passages"][number];

export function parseCorpusPassagesPayload(payload: unknown): CorpusPassagesPayload {
  return corpusPassagesPayloadSchema.parse(payload);
}

export function corpusPassagesFromPacks(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): CorpusPassagesPayload | undefined {
  const matches = packs.filter((pack) => pack.ref.contextPackId === corpusPassagesContextPackId);
  if (matches.length !== 1) return undefined;
  const parsed = corpusPassagesPayloadSchema.safeParse(matches[0]!.payload);
  return parsed.success ? parsed.data : undefined;
}

export function planCorpusQueries(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[],
  seeds?: CorpusQuerySeeds
): CorpusQueryPlan {
  const evidence = record(packs.find((pack) => pack.ref.contextPackId === "evidence-summary.v1")?.payload);
  const graph = record(record(packs.find((pack) => pack.ref.contextPackId === "accepted-graph-projection.v1")?.payload)?.items);
  const prrReadModel = record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload);
  const narratives = arrayOf(evidence?.items).map((item) => stringOf(record(item)?.safeNarrative));
  const statements = arrayOf(graph?.assertions).map((item) => stringOf(record(item)?.safeStatement));
  const prrAgencyName = stringOf(record(prrReadModel?.lifecycle)?.agencyName).trim();
  const prrSubjects = [
    ...arrayOf(prrReadModel?.correspondenceHistory).map((item) => stringOf(record(item)?.subject)),
    ...arrayOf(record(prrReadModel?.correspondence)?.inbound).map((item) => stringOf(record(item)?.subject)),
    ...arrayOf(record(prrReadModel?.correspondence)?.outbound).map((item) => stringOf(record(item)?.subject))
  ].map((subject) => subject.trim()).filter((subject) => subject.length > 0 && isSafeSeedText(subject));
  const prrSeedTexts = [
    ...(prrAgencyName.length >= 3 && prrAgencyName.length <= 120 && isSafeSeedText(prrAgencyName) ? [prrAgencyName] : []),
    ...prrSubjects
  ];
  const entities = arrayOf(graph?.entities).map((item) => ({
    entityId: stringOf(record(item)?.entityId),
    label: stringOf(record(item)?.safeLabel)
  }));
  const objectiveTerms = entities
    .filter((entity) => entity.entityId.startsWith("objective_"))
    .flatMap((entity) => entity.label.length > 0
      ? [entity.label]
      : entity.entityId.replace(/^objective_/, "").split(/[^A-Za-z]+/).filter((word) => word.length >= 3));
  const entityNames = entities
    .filter((entity) => !entity.entityId.startsWith("objective_"))
    .map((entity) => entity.label.trim())
    .filter((label) => label.length >= 3 && label.length <= 120);
  const taskSeedTexts = [seeds?.taskTitle, seeds?.objective]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && !opaqueScopeIdPattern.test(value) && isSafeSeedText(value));
  const taskQueries = [...taskSeedTexts, ...prrSeedTexts].map(topicQueryFromText).filter((value) => value.length > 0);
  const labelSeeds = evidenceLabelEntries(seeds?.evidenceLabels)
    .map(({ evidenceId, label }) => labelQueryFromFilename(label, evidenceId));
  const labelIdentifiers = labelSeeds.flatMap((seed) => seed.identifiers);
  const labelQueries = labelSeeds.map((seed) => seed.phrase).filter((phrase) => phrase.length > 0);
  const sourceText = [...narratives, ...statements, ...entityNames, ...taskSeedTexts, ...prrSeedTexts];
  const gapKinds = sourceText.flatMap((text) => [...text.matchAll(gapKindPattern)].map((match) => match[1]!));
  if (narratives.some((text) => /no grounded date/i.test(text))) gapKinds.push("missing-grounded-date");
  const identifiers = [...sourceText.flatMap(identifiersIn), ...labelIdentifiers];
  const conflictSeedQueries = boundedConflictSeedQueries(seeds?.conflictSeedQueries, taskQueries);
  const exact = boundedQueries([...identifiers, ...entityNames], 120);
  const bm25 = boundedQueries([
    objectiveTerms.join(" "),
    ...taskQueries,
    ...conflictSeedQueries,
    ...[...new Set(gapKinds)].sort().map((kind) => gapKindQueries[kind] ?? ""),
    ...entityNames,
    ...identifiers,
    ...labelQueries
  ], 240);
  return Object.freeze({ exact, bm25 });
}

export interface CorpusPassagesContextPackRegistrarEvidence {
  readonly descriptorHash: string;
  readonly parserIdentity: "corpus-passages.v1";
  readonly producerIdentity: "packages/agent/src/investigative-specialist-tools";
  readonly registrationIdentity: string;
}

export const corpusPassagesContextPackDescriptor = Object.freeze({
  contextPackId: corpusPassagesContextPackId,
  version: 1,
  label: "Corpus passages",
  maxBytes: corpusPassagesPayloadBudgetBytes,
  requiredProvenanceKinds: Object.freeze(["corpus"]),
  redactionPolicy: "governance-filtered-untrusted-source-text",
  sourceProjection: "helix-passages"
} satisfies ContextPackDescriptor);

const corpusPassagesRegisteredRegistries = new WeakMap<object, string>();

export function lookupCorpusPassagesContextPackRegistrarEvidence(
  registry: ContextPackRegistry,
  contextPackId: string
): CorpusPassagesContextPackRegistrarEvidence | undefined {
  if (contextPackId !== corpusPassagesContextPackId) return undefined;
  const registrationIdentity = corpusPassagesRegisteredRegistries.get(registry);
  if (registrationIdentity === undefined) return undefined;
  const descriptor = registry.getDescriptor(contextPackId);
  if (descriptor === undefined) return undefined;
  const expectedDescriptorHash = hashAgentContextPack(corpusPassagesContextPackDescriptor);
  if (hashAgentContextPack(descriptor) !== expectedDescriptorHash) return undefined;
  return Object.freeze({
    descriptorHash: expectedDescriptorHash,
    parserIdentity: "corpus-passages.v1",
    producerIdentity: "packages/agent/src/investigative-specialist-tools",
    registrationIdentity
  });
}

export function registerCorpusPassagesContextPack(
  registry: ContextPackRegistry,
  input: {
    readonly generatedAt: string;
    readonly source?: CorpusPassagesSource | undefined;
    readonly querySeeds?: CorpusQuerySeeds | undefined;
  }
): void {
  const parser = (payload: AgentContextPackJsonValue, ref?: ContextPackRef): AgentContextPackJsonValue => {
    if (ref?.contextPackId !== corpusPassagesContextPackId) {
      throw new Error("corpus passages payload is bound to another context pack");
    }
    corpusPassagesPayloadSchema.parse(payload);
    return payload;
  };
  Object.defineProperty(parser, "cestusContextPackParserId", {
    value: corpusPassagesContextPackId,
    enumerable: false,
    configurable: false,
    writable: false
  });
  registerContextPackPayloadParserAuthority(parser);
  registry.register({
    descriptor: corpusPassagesContextPackDescriptor,
    parsePayload: parser,
    build: async () => {
      const read = input.source === undefined
        ? { payload: unboundCorpusPayload(), sourceEventIds: [] as string[] }
        : await readCorpusPassages(registry, input.source, input.querySeeds);
      return {
        contextPackId: corpusPassagesContextPackId,
        version: 1,
        generatedAt: input.generatedAt,
        payload: read.payload as unknown as AgentContextPackJsonValue,
        safeSummary: read.payload.status === "bound"
          ? `Corpus passages bound for planning: ${read.payload.passages.length}.`
          : "No local corpus reader is bound to this planning pass.",
        provenanceRefs: [`corpus:${read.payload.status}`, ...read.sourceEventIds.map((eventId) => `event:${eventId}`)],
        sourceEventIds: read.sourceEventIds,
        sizeBudgetBytes: corpusPassagesPayloadBudgetBytes
      };
    }
  });
  corpusPassagesRegisteredRegistries.set(registry, hashAgentContextPack({
    descriptorHash: hashAgentContextPack(corpusPassagesContextPackDescriptor),
    generatedAt: input.generatedAt,
    bound: input.source !== undefined
  }));
}

export interface VerifiedCorpusClaim {
  readonly claimId: string;
  readonly statement: string;
  readonly passageId: string;
  readonly evidenceId: string;
  readonly contentHash: string;
  readonly quote: string;
  readonly startUtf16: number;
  readonly endUtf16: number;
}

export interface VerifiedCorpusClaims {
  readonly claims: readonly VerifiedCorpusClaim[];
  readonly droppedClaimCount: number;
}

export function verifyCorpusClaims(
  claims: readonly {
    readonly claimId: string;
    readonly statement: string;
    readonly passageId: string;
    readonly quote: string;
    readonly startUtf16?: number | undefined;
  }[],
  corpus: CorpusPassagesPayload | undefined
): VerifiedCorpusClaims {
  const verified: VerifiedCorpusClaim[] = [];
  const claimIds = new Set<string>();
  for (const claim of claims) {
    const passage = corpus?.status === "bound"
      ? corpus.passages.find((candidate) => candidate.passageId === claim.passageId)
      : undefined;
    if (claimIds.has(claim.claimId) || passage === undefined || sha256Text(passage.text) !== passage.textSha256) continue;
    const matched = matchSourceQuote(passage.text, claim.quote, claim.startUtf16 === undefined ? undefined : { startUtf16: claim.startUtf16, exactStart: true });
    if (matched === undefined || matched.quote !== claim.quote ||
      passage.text.slice(matched.startUtf16, matched.endUtf16) !== claim.quote) continue;
    claimIds.add(claim.claimId);
    verified.push(Object.freeze({
      claimId: claim.claimId,
      statement: claim.statement,
      passageId: passage.passageId,
      evidenceId: passage.evidenceId,
      contentHash: passage.contentHash,
      quote: matched.quote,
      startUtf16: matched.startUtf16,
      endUtf16: matched.endUtf16
    }));
  }
  return Object.freeze({ claims: Object.freeze(verified), droppedClaimCount: claims.length - verified.length });
}

export interface VerifiedCorpusPassageCitation {
  readonly passageId: string;
  readonly evidenceId: string;
  readonly contentHash: `sha256:${string}`;
  readonly quote: string;
  readonly startUtf16: number;
  readonly endUtf16: number;
}

export interface VerifiedCorpusPassageCitations {
  readonly citations: readonly VerifiedCorpusPassageCitation[];
  readonly droppedCitationCount: number;
}

export interface CorpusCitationAudit {
  readonly offeredPassageCount: number;
  readonly citedPassageCount: number;
  readonly droppedCitationCount: number;
}

export type VerifiedContradictionPassageCitation = VerifiedCorpusPassageCitation;
export type VerifiedContradictionPassageCitations = VerifiedCorpusPassageCitations;

export function verifyCorpusPassageCitations(
  citations: readonly {
    readonly passageId: string;
    readonly quote: string;
    readonly startUtf16?: number | undefined;
  }[],
  corpus: CorpusPassagesPayload | undefined,
  allowedEvidence?: ReadonlyMap<string, `sha256:${string}`>
): VerifiedCorpusPassageCitations {
  const verified: VerifiedCorpusPassageCitation[] = [];
  const seen = new Set<string>();
  for (const citation of citations) {
    const passage = corpus?.status === "bound"
      ? corpus.passages.find((candidate) => candidate.passageId === citation.passageId)
      : undefined;
    if (passage === undefined || sha256Text(passage.text) !== passage.textSha256) continue;
    if (allowedEvidence !== undefined && allowedEvidence.get(passage.evidenceId) !== passage.contentHash) continue;
    const matched = matchSourceQuote(
      passage.text,
      citation.quote,
      citation.startUtf16 === undefined ? undefined : { startUtf16: citation.startUtf16, exactStart: true }
    );
    if (
      matched === undefined ||
      matched.quote !== citation.quote ||
      passage.text.slice(matched.startUtf16, matched.endUtf16) !== citation.quote
    ) {
      continue;
    }
    const dedupeKey = `${passage.passageId}:${matched.startUtf16}:${matched.endUtf16}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    verified.push(Object.freeze({
      passageId: passage.passageId,
      evidenceId: passage.evidenceId,
      contentHash: passage.contentHash as `sha256:${string}`,
      quote: matched.quote,
      startUtf16: matched.startUtf16,
      endUtf16: matched.endUtf16
    }));
  }
  return Object.freeze({
    citations: Object.freeze(verified),
    droppedCitationCount: citations.length - verified.length
  });
}

export function verifyContradictionPassageCitations(
  citations: readonly {
    readonly passageId: string;
    readonly quote: string;
    readonly startUtf16?: number | undefined;
  }[],
  corpus: CorpusPassagesPayload | undefined,
  allowedEvidence?: ReadonlyMap<string, `sha256:${string}`>
): VerifiedContradictionPassageCitations {
  return verifyCorpusPassageCitations(citations, corpus, allowedEvidence);
}

function unboundCorpusPayload(): CorpusPassagesPayload {
  return {
    schemaVersion: "corpus-passages.v1",
    status: "unbound",
    trust: "untrusted-source-text",
    queryPlan: { exact: [], bm25: [] },
    bm25: "not-run",
    passages: [],
    omitted: { outOfScope: 0, governance: 0, secretRisk: 0, overLength: 0, budget: 0 }
  };
}

interface CorpusCandidate {
  readonly evidenceId: string | undefined;
  readonly contentHash: string;
  readonly text: string;
  readonly locator: string;
  readonly governanceWithheld?: boolean;
  readonly matchedBy: Set<"exact" | "bm25">;
  retrieval?: "bm25" | "hybrid" | undefined;
  score: number;
}

interface CorpusCandidates {
  readonly candidates: ReadonlyMap<string, CorpusCandidate>;
  readonly bm25: CorpusPassagesPayload["bm25"];
}

async function readCorpusPassages(
  registry: ContextPackRegistry,
  source: CorpusPassagesSource,
  querySeeds?: CorpusQuerySeeds
): Promise<{ readonly payload: CorpusPassagesPayload; readonly sourceEventIds: readonly string[] }> {
  const seedPackIds = [
    "evidence-summary.v1",
    ...(registry.getDescriptor("accepted-graph-projection.v1") === undefined ? [] : ["accepted-graph-projection.v1"]),
    ...(registry.getDescriptor("prr-read-model.v1") === undefined ? [] : ["prr-read-model.v1"])
  ];
  const packs = await Promise.all(seedPackIds.map(async (contextPackId) =>
    await registry.buildResolved(contextPackId)
  ));
  const scope = new Map<string, string>();
  for (const item of arrayOf(record(packs[0]?.payload)?.items)) {
    const evidenceId = stringOf(record(item)?.evidenceId);
    const contentHash = stringOf(record(item)?.contentHash);
    if (evidenceId.length > 0 && contentHash.length > 0) scope.set(evidenceId, contentHash);
  }
  const events = await source.readEvents();
  const restriction = source.readModelInputRestriction !== undefined
    ? await source.readModelInputRestriction(events, [...scope.keys()])
    : source.readWithheldEvidenceIds !== undefined
      ? { withheldEvidenceIds: await source.readWithheldEvidenceIds(events, [...scope.keys()]) }
      : undefined;
  const {
    eligible,
    governanceWithheld,
    eligibleLabels,
    producerAgencyByEvidence,
    acceptedYearMonthByEvidence,
    ingestedAtByEvidence
  } = eligibleCorpusEvidence(
    events, scope, restriction?.withheldEvidenceIds, querySeeds?.evidenceLabels
  );
  const sourceConflictQueries = source.readConflictSeedQueries !== undefined
    ? await source.readConflictSeedQueries(events, [...eligible.keys()])
    : [];
  const mergedConflictSeedQueries = [
    ...(querySeeds?.conflictSeedQueries ?? []),
    ...sourceConflictQueries
  ];
  const queryPlan = planCorpusQueries(packs, {
    ...(querySeeds?.taskTitle === undefined ? {} : { taskTitle: querySeeds.taskTitle }),
    ...(querySeeds?.objective === undefined ? {} : { objective: querySeeds.objective }),
    ...(mergedConflictSeedQueries.length === 0 ? {} : { conflictSeedQueries: mergedConflictSeedQueries }),
    evidenceLabels: Array.isArray(querySeeds?.evidenceLabels)
      ? [...[...eligibleLabels.values()].flat(), ...querySeeds.evidenceLabels]
      : Object.fromEntries(eligibleLabels)
  });
  const perDocumentQueries = buildPerDocumentQueries(eligible, eligibleLabels, queryPlan);
  const governancePassageEvidence = new Set<string>();
  const { candidates, bm25 } = "searchPassagesBatch" in source
    ? await batchedCorpusCandidates(source.searchPassagesBatch, queryPlan, perDocumentQueries)
    : "searchPassages" in source
      ? await verifiedCorpusCandidates(source.searchPassages, queryPlan)
      : await helixCorpusCandidates(source.client, source.databaseName, queryPlan, perDocumentQueries);
  const omitted = {
    outOfScope: 0, governance: 0,
    secretRisk: 0, overLength: 0, budget: 0
  };
  interface ValidCorpusValue {
    readonly passage: CorpusPassage;
    readonly ingestedEventId: string;
  }
  const cleanCandidates: CorpusSelectionCandidate<ValidCorpusValue>[] = [];
  for (const [passageId, candidate] of candidates.entries()) {
    const { evidenceId, contentHash, text, locator } = candidate;
    if (evidenceId === undefined || !scope.has(evidenceId) || scope.get(evidenceId) !== contentHash) {
      omitted.outOfScope += 1;
      continue;
    }
    const ingestedEventId = eligible.get(evidenceId);
    if (ingestedEventId === undefined || candidate.governanceWithheld === true) {
      omitted.governance += 1;
      governancePassageEvidence.add(evidenceId);
      continue;
    }
    if (text.length === 0) {
      omitted.outOfScope += 1;
      continue;
    }
    if (restriction?.isWithheldPassage?.(text) === true) {
      omitted.governance += 1;
      continue;
    }
    if (!isAgentSecretSafeText(text) || containsCredentialShapedEvidenceText(text) || !isAgentSecretSafeText(passageId) ||
      (locator.length > 0 && !isAgentSecretSafeText(locator))) {
      omitted.secretRisk += 1;
      continue;
    }
    if (text.length > corpusPassageMaxCharacters || passageId.length > 200 || locator.length > 500) {
      omitted.overLength += 1;
      continue;
    }
    const passage: CorpusPassage = {
      passageId,
      evidenceId,
      contentHash,
      ...(locator.length === 0 ? {} : { locator }),
      matchedBy: (["exact", "bm25"] as const).filter((kind) => candidate.matchedBy.has(kind)),
      textSha256: sha256Text(text),
      text
    };
    const textBytes = Buffer.byteLength(text, "utf8");
    const entryBytes = Buffer.byteLength(JSON.stringify(passage), "utf8") + 1;
    const yearMonth =
      extractYearMonthFromText(text) ??
      acceptedYearMonthByEvidence.get(evidenceId) ??
      labelYearMonth(eligibleLabels.get(evidenceId));
    cleanCandidates.push({
      passageId,
      documentId: evidenceId,
      producerAgency: producerAgencyByEvidence.get(evidenceId),
      yearMonth,
      earliestTimestamp: yearMonth ?? ingestedAtByEvidence.get(evidenceId),
      text,
      matchedBy: candidate.matchedBy,
      retrieval: candidate.retrieval,
      score: candidate.score,
      textBytes,
      entryBytes,
      value: { passage, ingestedEventId }
    });
  }
  const initialPayloadBytes = Buffer.byteLength(
    JSON.stringify({
      queryPlan,
      omitted: {
        ...omitted,
        outOfScope: corpusPassagesPayloadBudgetBytes,
        duplicateBoilerplate: corpusPassagesPayloadBudgetBytes
      }
    }),
    "utf8"
  ) + 1_024;
  const selection = selectCorpusPassages(cleanCandidates, {
    maxPassages: corpusPassageLimit,
    perDocumentQuota: corpusPassagesPerDocumentQuota,
    textBudgetBytes: corpusPassageTextBudgetBytes,
    payloadBudgetBytes: corpusPassagesPayloadBudgetBytes,
    initialPayloadBytes
  });
  const passages = selection.selected.map((entry) => entry.value.passage);
  const sourceEventIds = new Set<string>(selection.selected.map((entry) => entry.value.ingestedEventId));
  omitted.budget += selection.budgetOmitted;
  omitted.governance += [...governanceWithheld].filter((evidenceId) => !governancePassageEvidence.has(evidenceId)).length;
  const omittedPayload = selection.duplicateBoilerplate > 0
    ? { ...omitted, duplicateBoilerplate: selection.duplicateBoilerplate }
    : omitted;
  const payload = corpusPassagesPayloadSchema.parse({
    schemaVersion: "corpus-passages.v1",
    status: "bound",
    trust: "untrusted-source-text",
    queryPlan,
    bm25,
    passages,
    omitted: omittedPayload
  });
  return { payload, sourceEventIds: [...sourceEventIds].sort() };
}

function buildPerDocumentQueries(
  eligible: ReadonlyMap<string, string>,
  eligibleLabels: ReadonlyMap<string, readonly string[]>,
  queryPlan: CorpusQueryPlan
): readonly CorpusPassageBatchQuery[] {
  if (eligible.size <= 1) return [];
  const primarySeed = queryPlan.bm25[0] ?? queryPlan.exact[0] ?? "";
  const entries: { readonly query: CorpusPassageBatchQuery; readonly hasLabel: boolean }[] = [];
  for (const evidenceId of [...eligible.keys()].sort()) {
    const labelPhrases = (eligibleLabels.get(evidenceId) ?? [])
      .map((label) => labelQueryFromFilename(label, evidenceId).phrase)
      .filter((phrase) => phrase.length > 0);
    const text = mergeQueryTerms([...labelPhrases, primarySeed], 240);
    if (text.length === 0) continue;
    entries.push({
      query: { text, evidenceId, limit: corpusPerDocumentQueryLimit },
      hasLabel: labelPhrases.length > 0
    });
  }
  if (entries.length <= corpusMaxPerDocumentQueries) {
    return entries.map((entry) => entry.query);
  }
  const labeled = entries.filter((entry) => entry.hasLabel);
  const unlabeled = entries.filter((entry) => !entry.hasLabel);
  return [...labeled, ...unlabeled].slice(0, corpusMaxPerDocumentQueries).map((entry) => entry.query);
}

async function helixCorpusCandidates(
  client: HelixReadClient,
  databaseName: string,
  queryPlan: CorpusQueryPlan,
  perDocumentQueries: readonly CorpusPassageBatchQuery[]
): Promise<CorpusCandidates> {
  const extractions = await readHelixExtractionRecords(client, databaseName);
  const latest = new Map<string, string>();
  for (const extraction of extractions) {
    if (extraction.extractionStatus !== "parse-failed" && extraction.extractionId !== null) {
      latest.set(extraction.evidenceId, extraction.extractionId);
    }
  }
  const candidates = new Map<string, CorpusCandidate>();
  const add = (node: StoredHelixNode, matchedBy: "exact" | "bm25", score: number) => {
    const passageId = node.stableKey.length > 0 ? node.stableKey : (node.engineId ?? "");
    const evidenceId = passageEvidenceId(node);
    const current = evidenceId === undefined ? undefined : latest.get(evidenceId);
    if (passageId.length === 0 || node.databaseName !== databaseName ||
      (current !== undefined && node.properties.extractionId !== current)) return;
    addCorpusCandidate(candidates, passageId, {
      evidenceId,
      contentHash: stringOf(node.properties.contentHash),
      text: stringOf(node.properties.text),
      locator: stringOf(node.properties.locator)
    }, matchedBy, score);
  };
  if (queryPlan.exact.length > 0) {
    const exact = await readNodesContainingAny(client, {
      label: "Passage",
      databaseName,
      property: "text",
      terms: queryPlan.exact,
      binding: "passages"
    });
    for (const node of exact) add(node, "exact", 0);
  }
  interface PlannedHelixBm25Query {
    readonly text: string;
    readonly limit: number;
    readonly initialK: number;
    readonly evidenceId?: string;
    readonly expectedExtractionId?: string;
  }
  const staleCount = Math.max(0, extractions.length - latest.size);
  const totalExtractions = Math.max(extractions.length, latest.size);
  const planned: PlannedHelixBm25Query[] = [];
  for (const queryText of queryPlan.bm25) {
    const initialK = latest.size === 0 || staleCount === 0
      ? corpusPassageLimit
      : Math.min(HELIX_TEXT_SEARCH_LIMIT, Math.max(corpusPassageLimit * 2, corpusPassageLimit + staleCount * 4));
    planned.push({ text: queryText, limit: corpusPassageLimit, initialK });
  }
  for (const query of perDocumentQueries) {
    const evidenceId = query.evidenceId;
    if (evidenceId === undefined) continue;
    const expectedExtractionId = latest.size > 0 ? latest.get(evidenceId) : undefined;
    if (latest.size > 0 && expectedExtractionId === undefined) continue;
    const initialK = totalExtractions <= 1
      ? query.limit
      : Math.min(HELIX_TEXT_SEARCH_LIMIT, Math.max(query.limit * Math.min(totalExtractions, 16) * 4, 256));
    planned.push({
      text: query.text,
      limit: query.limit,
      initialK,
      evidenceId,
      ...(expectedExtractionId === undefined ? {} : { expectedExtractionId })
    });
  }
  if (planned.length === 0) return { candidates, bm25: "not-run" };

  const executeChunked = async (
    items: readonly { readonly text: string; readonly k: number }[]
  ): Promise<readonly (readonly RankedTextHit[])[] | "index-unavailable"> => {
    const all: (readonly RankedTextHit[])[] = [];
    for (let offset = 0; offset < items.length; offset += corpusBm25BatchReadSize) {
      const chunk = items.slice(offset, offset + corpusBm25BatchReadSize);
      const batchQueries: NodeTextSearchQuery[] = chunk.map((item, chunkIndex) => ({
        label: "Passage",
        property: "text",
        tenantValue: databaseName,
        queryText: item.text,
        k: item.k,
        binding: chunk.length === 1 ? "passages" : `passages_${chunkIndex}`,
        properties: corpusPassageProperties
      }));
      try {
        const chunkResults = await searchNodeTextIndexBatch(client, batchQueries);
        for (const hits of chunkResults) all.push(hits);
      } catch (error) {
        if (error instanceof HelixTextIndexError && error.code === "index_not_found") {
          return "index-unavailable";
        }
        throw error;
      }
    }
    return all;
  };

  const filterHits = (hits: readonly RankedTextHit[], entry: PlannedHelixBm25Query): RankedTextHit[] => {
    const kept = hits.filter((hit) => {
      if (hit.node.databaseName !== databaseName) return false;
      const evidenceId = passageEvidenceId(hit.node);
      if (entry.evidenceId !== undefined && evidenceId !== entry.evidenceId) return false;
      if (entry.expectedExtractionId !== undefined && hit.node.properties.extractionId !== entry.expectedExtractionId) {
        return false;
      }
      if (latest.size > 0) {
        const current = evidenceId === undefined ? undefined : latest.get(evidenceId);
        if (current !== undefined && hit.node.properties.extractionId !== current) return false;
      }
      return true;
    });
    kept.sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey));
    return kept;
  };

  const initial = await executeChunked(planned.map((entry) => ({ text: entry.text, k: entry.initialK })));
  if (initial === "index-unavailable") return { candidates, bm25: "index-unavailable" };

  const filteredByIndex = planned.map((entry, index) => filterHits(initial[index]!, entry));
  const retryIndices: number[] = [];
  for (let index = 0; index < planned.length; index += 1) {
    const entry = planned[index]!;
    if (
      filteredByIndex[index]!.length < entry.limit &&
      initial[index]!.length >= entry.initialK &&
      entry.initialK < HELIX_TEXT_SEARCH_LIMIT
    ) {
      retryIndices.push(index);
    }
  }
  if (retryIndices.length > 0) {
    const retried = await executeChunked(
      retryIndices.map((index) => ({ text: planned[index]!.text, k: HELIX_TEXT_SEARCH_LIMIT }))
    );
    if (retried === "index-unavailable") return { candidates, bm25: "index-unavailable" };
    for (let offset = 0; offset < retryIndices.length; offset += 1) {
      const index = retryIndices[offset]!;
      filteredByIndex[index] = filterHits(retried[offset]!, planned[index]!);
    }
  }
  for (let index = 0; index < planned.length; index += 1) {
    const entry = planned[index]!;
    for (const hit of filteredByIndex[index]!.slice(0, entry.limit)) {
      add(hit.node, "bm25", hit.score);
    }
  }
  return { candidates, bm25: "ranked" };
}

async function batchedCorpusCandidates(
  searchPassagesBatch: CorpusPassageBatchSearch,
  queryPlan: CorpusQueryPlan,
  perDocumentQueries: readonly CorpusPassageBatchQuery[]
): Promise<CorpusCandidates> {
  const candidates = new Map<string, CorpusCandidate>();
  const corpusWideQueries: CorpusPassageBatchQuery[] = [...new Set([...queryPlan.exact, ...queryPlan.bm25])]
    .map((text) => ({ text, limit: corpusPassageLimit }));
  const queries = [...corpusWideQueries, ...perDocumentQueries].slice(0, corpusMaxBatchQueries);
  if (queries.length === 0) return { candidates, bm25: "not-run" };
  const results = await searchPassagesBatch(queries);
  if (results.length !== queries.length) {
    throw new Error("corpus passage batch search returned an unexpected result count");
  }
  for (const hits of results) {
    for (const hit of hits) {
      const withheld = hit.governanceWithheld === true;
      addCorpusCandidate(candidates, hit.passageId, {
        evidenceId: /^ev_[A-Za-z0-9_-]+$/.test(hit.evidenceId) ? hit.evidenceId : undefined,
        contentHash: hit.contentHash,
        text: withheld ? "" : hit.text,
        locator: withheld ? "" : (hit.locator ?? ""),
        governanceWithheld: withheld,
        retrieval: hit.retrieval
      }, "bm25", hit.score);
      if (!withheld && queryPlan.exact.some((term) => hit.text.includes(term))) candidates.get(hit.passageId)?.matchedBy.add("exact");
    }
  }
  return { candidates, bm25: "ranked" };
}

async function verifiedCorpusCandidates(
  searchPassages: CorpusPassageSearch,
  queryPlan: CorpusQueryPlan
): Promise<CorpusCandidates> {
  const candidates = new Map<string, CorpusCandidate>();
  const queries = [...new Set([...queryPlan.exact, ...queryPlan.bm25])];
  for (const queryText of queries) {
    for (const hit of await searchPassages(queryText, corpusPassageLimit)) {
      const withheld = hit.governanceWithheld === true;
      addCorpusCandidate(candidates, hit.passageId, {
        evidenceId: /^ev_[A-Za-z0-9_-]+$/.test(hit.evidenceId) ? hit.evidenceId : undefined,
        contentHash: hit.contentHash,
        text: withheld ? "" : hit.text,
        locator: withheld ? "" : (hit.locator ?? ""),
        governanceWithheld: withheld,
        retrieval: hit.retrieval
      }, "bm25", hit.score);
      if (!withheld && queryPlan.exact.some((term) => hit.text.includes(term))) candidates.get(hit.passageId)?.matchedBy.add("exact");
    }
  }
  return { candidates, bm25: queries.length === 0 ? "not-run" : "ranked" };
}

function addCorpusCandidate(
  candidates: Map<string, CorpusCandidate>,
  passageId: string,
  passage: Pick<CorpusCandidate, "evidenceId" | "contentHash" | "text" | "locator" | "governanceWithheld" | "retrieval">,
  matchedBy: "exact" | "bm25",
  score: number
): void {
  if (passageId.length === 0) return;
  const existing = candidates.get(passageId);
  if (existing === undefined) {
    candidates.set(passageId, { ...passage, matchedBy: new Set([matchedBy]), score });
    return;
  }
  if (existing.evidenceId !== passage.evidenceId || existing.contentHash !== passage.contentHash ||
    existing.text !== passage.text || existing.locator !== passage.locator ||
    Boolean(existing.governanceWithheld) !== Boolean(passage.governanceWithheld)) {
    throw new Error("corpus passage changed between queries in one read");
  }
  existing.matchedBy.add(matchedBy);
  if (passage.retrieval === "hybrid" || existing.retrieval === undefined) {
    existing.retrieval = passage.retrieval ?? existing.retrieval;
  }
  existing.score = Math.max(existing.score, score);
}

export function resolveProducerAgencyByEvidence(
  events: readonly KnowledgeEvent[],
  scope: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  const producerAgencyByEvidence = new Map<string, string>();
  const recordAgency = (evidenceId: string, agencyKey: string | undefined) => {
    const trimmed = agencyKey?.trim();
    if (trimmed === undefined || trimmed.length === 0) return;
    const existing = producerAgencyByEvidence.get(evidenceId);
    if (existing === undefined || trimmed.localeCompare(existing) < 0) {
      producerAgencyByEvidence.set(evidenceId, trimmed);
    }
  };
  let projectedProducers: ReturnType<typeof projectIngestionProducers> | undefined;
  try {
    projectedProducers = projectIngestionProducers(events);
  } catch {
    projectedProducers = undefined;
  }
  if (projectedProducers !== undefined) {
    for (const event of events) {
      if (event.type !== "ingestion.evidence.linked" || scope.get(event.payload.evidenceId) !== event.payload.contentHash) {
        continue;
      }
      const linked = projectedProducers.byLink.get(event.id);
      const collectionProducer = projectedProducers.byCollection.get(event.payload.sourceCollectionId);
      const payloadProducer = event.payload.producer;
      const producer = linked ?? (
        collectionProducer !== undefined &&
        (payloadProducer === undefined || payloadProducer.agencyId === collectionProducer.agencyId)
          ? collectionProducer
          : payloadProducer
      );
      recordAgency(event.payload.evidenceId, producer?.agencyId || producer?.name);
    }
    return producerAgencyByEvidence;
  }

  const registrations = new Map<string, KnowledgeEvent & { type: "ingestion.source.registered" }>();
  const byCollection = new Map<string, { readonly agencyId: string; readonly name: string } | undefined>();
  const conflictedCollections = new Set<string>();
  for (const event of events) {
    if (event.type === "ingestion.source.registered") {
      const { sourceCollectionId, producer } = event.payload;
      if (registrations.has(sourceCollectionId)) {
        conflictedCollections.add(sourceCollectionId);
        continue;
      }
      registrations.set(sourceCollectionId, event);
      byCollection.set(sourceCollectionId, producer);
    } else if (event.type === "ingestion.source.producer.attributed") {
      const { sourceCollectionId, producer } = event.payload;
      if (conflictedCollections.has(sourceCollectionId)) continue;
      const registration = registrations.get(sourceCollectionId);
      const existing = byCollection.get(sourceCollectionId);
      if (
        registration === undefined ||
        (event.context.causationId !== undefined && event.context.causationId !== registration.id) ||
        (existing !== undefined && existing.agencyId !== producer.agencyId)
      ) {
        conflictedCollections.add(sourceCollectionId);
        continue;
      }
      byCollection.set(sourceCollectionId, producer);
    }
  }
  for (const event of events) {
    if (event.type !== "ingestion.evidence.linked" || scope.get(event.payload.evidenceId) !== event.payload.contentHash) {
      continue;
    }
    const { sourceCollectionId, producer: payloadProducer } = event.payload;
    if (conflictedCollections.has(sourceCollectionId)) continue;
    const collectionProducer = byCollection.get(sourceCollectionId);
    if (
      collectionProducer !== undefined &&
      payloadProducer !== undefined &&
      collectionProducer.agencyId !== payloadProducer.agencyId
    ) {
      continue;
    }
    const producer = collectionProducer ?? payloadProducer;
    recordAgency(event.payload.evidenceId, producer?.agencyId || producer?.name);
  }
  return producerAgencyByEvidence;
}

function eligibleCorpusEvidence(
  events: readonly KnowledgeEvent[],
  scope: ReadonlyMap<string, string>,
  withheldBySource: ReadonlySet<string> | undefined,
  seedLabels?: CorpusQuerySeeds["evidenceLabels"]
): {
  readonly eligible: ReadonlyMap<string, string>;
  readonly governanceWithheld: ReadonlySet<string>;
  readonly eligibleLabels: ReadonlyMap<string, readonly string[]>;
  readonly producerAgencyByEvidence: ReadonlyMap<string, string>;
  readonly acceptedYearMonthByEvidence: ReadonlyMap<string, string>;
  readonly ingestedAtByEvidence: ReadonlyMap<string, string>;
} {
  const withheld = modelInputWithheldEvidenceIds(events, scope.keys());
  const eligible = new Map<string, string>();
  const governanceWithheld = new Set<string>();
  const eligibleLabels = new Map<string, readonly string[]>();
  const producerAgencyByEvidence = resolveProducerAgencyByEvidence(events, scope);
  const acceptedYearMonthByEvidence = new Map<string, string>();
  const ingestedAtByEvidence = new Map<string, string>();
  const explicitLabels: Readonly<Record<string, string | readonly string[]>> | undefined =
    seedLabels !== undefined && !Array.isArray(seedLabels)
      ? seedLabels as Readonly<Record<string, string | readonly string[]>>
      : undefined;
  if (events.some((event) => event.type === "knowledge.proposed")) {
    try {
      const knowledge = applyKnowledgeEvents(buildGraphProjection(events), events);
      for (const proposal of knowledge.proposals) {
        if (proposal.reviewState !== "accepted") continue;
        const rawStart =
          proposal.occurredTime?.start ??
          proposal.publicationTime?.start ??
          (proposal.value.type === "date" ? proposal.value.value : undefined);
        const ym = typeof rawStart === "string" ? /^((?:19|20)\d{2}-(?:0[1-9]|1[0-2]))/.exec(rawStart)?.[1] : undefined;
        if (ym === undefined) continue;
        for (const citation of proposal.evidence) {
          if (!scope.has(citation.evidenceId)) continue;
          const existingYm = acceptedYearMonthByEvidence.get(citation.evidenceId);
          if (existingYm === undefined || ym.localeCompare(existingYm) < 0) {
            acceptedYearMonthByEvidence.set(citation.evidenceId, ym);
          }
        }
      }
    } catch {
      acceptedYearMonthByEvidence.clear();
    }
  }
  const occurrenceNameById = new Map<string, string>();
  const linkedOccurrencesByEvidence = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.type === "ingestion.occurrence.observed") {
      const rawPath = event.payload.internalPath ?? event.payload.sourcePath;
      const base = rawPath.split(/[\\/]/).filter(Boolean).at(-1);
      if (base !== undefined) occurrenceNameById.set(event.payload.occurrenceId, base);
    } else if (event.type === "ingestion.evidence.linked" && scope.get(event.payload.evidenceId) === event.payload.contentHash) {
      const ids = linkedOccurrencesByEvidence.get(event.payload.evidenceId) ?? new Set<string>();
      for (const occurrenceId of event.payload.occurrenceIds) ids.add(occurrenceId);
      linkedOccurrencesByEvidence.set(event.payload.evidenceId, ids);
    }
  }
  for (const [evidenceId, contentHash] of scope) {
    const ingested = events.filter((event) => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId);
    const original = ingested[0];
    if (ingested.length !== 1 || original?.type !== "evidence.ingested" || original.payload.contentHash !== contentHash) continue;
    if (withheld.has(evidenceId) || withheldBySource?.has(evidenceId) === true) {
      governanceWithheld.add(evidenceId);
      continue;
    }
    eligible.set(evidenceId, original.id);
    ingestedAtByEvidence.set(evidenceId, original.context.occurredAt);
    const explicit = explicitLabels?.[evidenceId];
    const explicitList = typeof explicit === "string"
      ? [explicit]
      : Array.isArray(explicit)
        ? explicit.filter((value): value is string => typeof value === "string")
        : [];
    const occurrenceNames = [...(linkedOccurrencesByEvidence.get(evidenceId) ?? [])]
      .sort()
      .map((occurrenceId) => occurrenceNameById.get(occurrenceId))
      .filter((name): name is string => name !== undefined && name.trim().length > 0);
    const uniqueLabels = [...new Set(
      explicitList.length > 0
        ? explicitList
        : occurrenceNames.length > 0
          ? occurrenceNames
          : [original.payload.source.label]
    )].filter((label) => label.trim().length > 0);
    if (uniqueLabels.length > 0) eligibleLabels.set(evidenceId, uniqueLabels);
  }
  return {
    eligible,
    governanceWithheld,
    eligibleLabels,
    producerAgencyByEvidence,
    acceptedYearMonthByEvidence,
    ingestedAtByEvidence
  };
}

function passageEvidenceId(node: StoredHelixNode): string | undefined {
  const evidenceId = stringOf(node.properties.evidenceId) || stringOf(node.properties.sourceId);
  return /^ev_[A-Za-z0-9_-]+$/.test(evidenceId) ? evidenceId : undefined;
}

function isSafeSeedText(text: string): boolean {
  return isAgentSecretSafeText(text) && !containsCredentialShapedEvidenceText(text);
}

function evidenceLabelEntries(
  evidenceLabels: CorpusQuerySeeds["evidenceLabels"]
): readonly { readonly evidenceId?: string; readonly label: string }[] {
  if (evidenceLabels === undefined) return [];
  if (Array.isArray(evidenceLabels)) {
    return evidenceLabels.filter((value): value is string => typeof value === "string").map((label) => ({ label }));
  }
  return Object.entries(evidenceLabels)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([evidenceId, value]) => {
      const labels = typeof value === "string"
        ? [value]
        : Array.isArray(value)
          ? value.filter((item): item is string => typeof item === "string")
          : [];
      return labels.map((label) => ({ evidenceId, label }));
    });
}

function labelQueryFromFilename(rawLabel: string, evidenceId?: string): { readonly identifiers: readonly string[]; readonly phrase: string } {
  const trimmed = rawLabel.trim();
  if (trimmed.length === 0 || importDatasetLabelPattern.test(trimmed)) return { identifiers: [], phrase: "" };
  const baseName = trimmed.split(/[/\\]/).filter(Boolean).at(-1)?.trim() ?? "";
  if (baseName.length === 0) return { identifiers: [], phrase: "" };
  const stem = baseName.replace(evidenceExtensionPattern, "").trim();
  if (stem.length === 0 || (evidenceId !== undefined && stem === evidenceId) ||
    opaqueEvidenceIdPattern.test(stem) || !isSafeSeedText(stem)) {
    return { identifiers: [], phrase: "" };
  }
  const identifiers = identifiersIn(stem.replace(/_+/g, " "));
  const tokens = dedupeWords(
    stem.split(/[^A-Za-z0-9]+/)
      .filter((token) => token.length >= 3 && !/^\d+$/.test(token) && !queryStopWords.has(token.toLowerCase()))
  );
  return { identifiers, phrase: boundedWords(tokens, 120) };
}

function topicQueryFromText(rawText: string): string {
  const cleaned = rawText.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || !isSafeSeedText(cleaned)) return "";
  const tokens = dedupeWords(
    cleaned.split(/[^A-Za-z0-9-]+/)
      .map((token) => token.replace(/^-+|-+$/g, ""))
      .filter((token) => token.length >= 3 && !queryStopWords.has(token.toLowerCase()))
  );
  return boundedWords(tokens.length > 0 ? tokens : cleaned.split(/\s+/), 240);
}

function mergeQueryTerms(parts: readonly string[], maxLength: number): string {
  const tokens = dedupeWords(
    parts.flatMap((part) => part.replace(/\s+/g, " ").trim().split(/\s+/)).filter((token) => token.length > 0)
  );
  const merged = boundedWords(tokens, maxLength);
  return merged.length > 0 && isSafeSeedText(merged) ? merged : "";
}

function dedupeWords(words: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const word of words) {
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(word);
  }
  return unique;
}

function boundedWords(words: readonly string[], maxLength: number): string {
  let result = "";
  for (const word of words) {
    const next = result.length === 0 ? word : `${result} ${word}`;
    if (next.length > maxLength) break;
    result = next;
  }
  return result;
}

function identifiersIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(agreementIdentifierPattern)) {
    const value = match[1]!.replace(/[./-]+$/, "");
    if (/\d/.test(value) && value.length >= 3) found.push(value);
  }
  for (const match of text.matchAll(codedIdentifierPattern)) found.push(match[0]);
  return found;
}

function boundedConflictSeedQueries(
  values: readonly string[] | undefined,
  existingTaskQueries: readonly string[]
): readonly string[] {
  if (values === undefined || values.length === 0) return [];
  const seen = new Set(existingTaskQueries.map((query) => query.toLowerCase()));
  const queries: string[] = [];
  for (const raw of values) {
    const value = raw.replace(/\s+/g, " ").trim().slice(0, corpusConflictSeedQueryMaxLength).trim();
    if (value.length === 0 || !isSafeSeedText(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(value);
    if (queries.length >= corpusConflictSeedQueryLimit) break;
  }
  return Object.freeze(queries);
}

function labelYearMonth(labels: readonly string[] | undefined): string | undefined {
  if (labels === undefined) return undefined;
  let earliest: string | undefined;
  for (const label of labels) {
    const ym = extractYearMonthFromText(label);
    if (ym !== undefined && (earliest === undefined || ym.localeCompare(earliest) < 0)) {
      earliest = ym;
    }
  }
  return earliest;
}

function boundedQueries(values: readonly string[], maxLength: number): readonly string[] {
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const raw of values) {
    const value = raw.replace(/\s+/g, " ").trim();
    if (value.length === 0 || value.length > maxLength || seen.has(value) || !isSafeSeedText(value)) continue;
    seen.add(value);
    queries.push(value);
    if (queries.length === corpusQueryLimit) break;
  }
  return Object.freeze(queries);
}

function sha256Text(text: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
