import { createHash } from "node:crypto";
import type { HelixReadClient } from "../../helix-contrib/src/index.js";
import { assertAgentSecretSafeText } from "./secret-safety.js";
import { investigationHarnessReadRequest } from "./investigation-harness.js";
import { queryHelixPassages, readHelixPassageTexts, toHelixQueryReport, type HelixPassageHit } from "../../ontology/src/helix-text-query.js";
import { evaluateLegalEscalationGate, type CitedRule } from "../../prr/src/deadlines.js";
import { floridaAccess, floridaEnforcement, floridaExemptions, floridaOversight, floridaProduction, auditFloridaFee } from "../../prr/src/regimes/florida.js";
import { auditFoiaFee, foiaAccess, foiaEnforcement, foiaExemptions, foiaOversight, foiaProduction } from "../../prr/src/regimes/foia.js";
import { missingMinutesRefGaps } from "../../prr/src/investigative-brief.js";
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

export async function corpusReadWithoutSearchTerms(input: {
  readonly runId: string;
  readonly taskId: string;
  readonly databaseName: string;
  readonly client: HelixReadClient;
}): Promise<CorpusReadBinding> {
  const request = investigationHarnessReadRequest({
    toolRequestId: `toolreq_${input.runId}_corpus`,
    residentAgentId: "agent_default",
    taskId: input.taskId,
    runId: input.runId,
    databaseName: input.databaseName
  });
  const passages = await readHelixPassageTexts(input.client, input.databaseName);
  const hits: HelixPassageHit[] = passages.map((passage) => ({
    passageId: passage.passageId,
    locator: passage.locator,
    snippet: passage.text,
    documentId: null,
    evidenceId: passage.evidenceId,
    contentHash: passage.contentHash,
    sourceCollectionId: null,
    agencyName: null
  }));
  return { harnessToolId: request.toolId, helixReportHitCount: hits.length, hits };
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
  for (const line of statutoryPromptLines([
    { ref: { contextPackId: "prr-read-model.v1" }, payload: source },
    { ref: { contextPackId: "jurisdiction-pack-summary.v1" }, payload: { packName } },
    { ref: { contextPackId: "evidence-summary.v1" }, payload: feeAnchorEvidence(source) }
  ])) {
    if (!signals.some((signal) => record(signal)?.explanation === line)) {
      signals.push({ kind: "statutory-review", explanation: line });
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
  const gaps = missingMinutesRefGaps(corpus);
  const exemptions = florida ? floridaExemptions(corpus) : foiaExemptions(corpus);
  const production = florida ? floridaProduction(corpus, gaps) : foiaProduction(corpus, gaps);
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
    promptSentences: reviewFindings,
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

function corpusFromPacks(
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
    const posture = correspondencePosture(row?.posture);
    if (occurredAt === undefined || subject === undefined || posture === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(occurredAt)) return [];
    return [{
      roundId: `round_pack_${index + 1}`,
      direction: row?.direction === "outbound" ? "outbound" as const : "inbound" as const,
      occurredOn: occurredAt,
      posture,
      summary: subject,
      evidenceIds: evidenceItems.slice(0, 1).map((item) => item.evidenceId)
    }];
  }).filter((round) => round.evidenceIds.length > 0);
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

function statutoryPromptLines(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): string[] {
  const packName = jurisdictionPackName(packs);
  const florida = packName === "florida-public-records";
  const federal = packName === "us-federal-foia";
  if (!florida && !federal) return [];
  const readModel = record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload);
  const quote = feeQuoteFromRecord(record(readModel?.fee) ?? {});
  const corpus = corpusFromPacks(packs, quote);
  if (corpus === undefined) return [];
  const exemptions = florida ? floridaExemptions(corpus) : foiaExemptions(corpus);
  return safeReviewLines(exemptions.map((finding) => finding.explanation));
}

export function residentProductionRecommendation(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): "native-electronic" | "native-trough" | "two-stage-header-log" | "staged-series" | "inspect-before-copying" | "paper-schedule" | undefined {
  const packName = jurisdictionPackName(packs);
  const florida = packName === "florida-public-records";
  const federal = packName === "us-federal-foia";
  if (!florida && !federal) return undefined;
  const readModel = record(packs.find((pack) => pack.ref.contextPackId === "prr-read-model.v1")?.payload);
  const corpus = corpusFromPacks(packs, feeQuoteFromRecord(record(readModel?.fee) ?? {}));
  if (corpus === undefined) return undefined;
  const gaps = missingMinutesRefGaps(corpus);
  return (florida ? floridaProduction(corpus, gaps) : foiaProduction(corpus, gaps)).recommendation;
}

function feeAnchorEvidence(source: Record<string, unknown>): { items: readonly Record<string, unknown>[] } {
  const evidenceId = evidenceIdsOf(record(source.fee)?.evidenceIds)?.[0] ?? "ev_statutory_line";
  return {
    items: [{
      evidenceId,
      ingestionEventId: "evt_statutory_line",
      contentHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      safeNarrative: "Fee evidence anchor.",
      recordClass: "other"
    }]
  };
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
