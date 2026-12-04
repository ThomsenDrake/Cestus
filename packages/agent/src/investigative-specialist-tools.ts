import { createHash } from "node:crypto";
import { investigationHarnessReadRequest } from "./investigation-harness.js";
import { toHelixQueryReport, type HelixPassageQueryResult } from "../../ontology/src/helix-text-query.js";
import { auditFloridaFee } from "../../prr/src/regimes/florida.js";
import { auditFoiaFee } from "../../prr/src/regimes/foia.js";
import type { FeeAudit, FeeQuote } from "../../prr/src/investigative-types.js";

export interface DeterministicFeeBinding {
  readonly regimeId: "us-federal-foia" | "florida-public-records";
  readonly feeAuditRef: `sha256:${string}`;
  readonly audit: FeeAudit;
}

export interface CorpusReadBinding {
  readonly harnessToolId: string;
  readonly helixReportHitCount: number;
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
  const amountCents = fee.amountCents;
  if (typeof amountCents !== "number") return undefined;
  const quote: FeeQuote = {
    amountCents,
    requesterCategory: "other",
    itemized: fee.itemized === true,
    ...(typeof fee.searchHours === "number" ? { claimedSearchHours: fee.searchHours } : {}),
    ...(typeof fee.reviewHours === "number" ? { claimedReviewHours: fee.reviewHours } : {}),
    ...(typeof fee.duplicationPages === "number" ? { claimedDuplicationPages: fee.duplicationPages } : {}),
    ...(typeof fee.hourlyRateCents === "number" ? { hourlyRateCents: fee.hourlyRateCents } : {}),
    ...(rateRole(fee.rateRole) === undefined ? {} : { rateRole: rateRole(fee.rateRole) }),
    ...(format(fee.format) === undefined ? {} : { format: format(fee.format) }),
    ...(typeof fee.emailsReviewed === "number" ? { emailsReviewed: fee.emailsReviewed } : {}),
    ...(typeof fee.extensiveUseAsserted === "boolean" ? { extensiveUseAsserted: fee.extensiveUseAsserted } : {}),
    ...(typeof fee.depositCents === "number" ? { depositCents: fee.depositCents } : {}),
    evidenceIds: ["ev_fee_context_001"]
  };
  const audit = packName === "florida-public-records" ? auditFloridaFee(quote) : auditFoiaFee(quote);
  return { regimeId: packName, feeAuditRef: hashAudit(audit), audit };
}

export function bindCorpusRead(input: {
  readonly runId: string;
  readonly taskId: string;
  readonly terms: readonly string[];
}): CorpusReadBinding {
  const request = investigationHarnessReadRequest({
    toolRequestId: `toolreq_${input.runId}_corpus`,
    residentAgentId: "agent_default",
    taskId: input.taskId,
    runId: input.runId,
    databaseName: "synthetic-investigation"
  });
  const result: HelixPassageQueryResult = {
    databaseName: "synthetic-investigation",
    terms: input.terms,
    agency: null,
    minAgencies: null,
    summary: { hitCount: 0, agencyCount: 0, spansMinAgencies: null, hitsByAgency: [] },
    hits: []
  };
  const report = toHelixQueryReport(result, "local-context");
  return { harnessToolId: request.toolId, helixReportHitCount: report.summary.hitCount };
}

export function jurisdictionPackName(
  packs: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): string | undefined {
  const jurisdiction = packs.find((pack) => pack.ref.contextPackId === "jurisdiction-pack-summary.v1");
  const name = record(jurisdiction?.payload)?.packName;
  return typeof name === "string" ? name : undefined;
}

function hashAudit(audit: FeeAudit): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(JSON.stringify(audit)).digest("hex")}`;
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
