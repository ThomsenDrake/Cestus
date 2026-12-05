import { z } from "zod";

const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const evidenceId = z.string().regex(/^ev_[a-zA-Z0-9_-]+$/);
const eventId = z.string().regex(/^evt_[a-zA-Z0-9_-]+$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const narrative = z.string().min(1).max(10_000);
const secretPattern = /bearer\s+[a-z0-9._-]{8,}|(\b(?:api[_-]?key|authorization|proxy-authorization)\b\s*[:=])/i;

function safeNarrative(label: string) {
  return narrative.superRefine((value, ctx) => {
    if (secretPattern.test(value)) {
      ctx.addIssue({ code: "custom", message: `${label} contains secret-bearing text` });
    }
  });
}

export const agencyKindSchema = z.string().regex(/^[a-z][a-z0-9-]{0,80}$/);

export const recordClassSchema = z.enum([
  "payment", "invoice", "contract", "purchase-order", "sole-source", "meeting", "agenda",
  "agenda-packet", "minutes", "recording", "award", "email", "email-header-log", "calendar",
  "budget", "ledger", "vendor-table", "audit-log", "exemption-log", "fee-quote",
  "correspondence", "system-export", "retention-schedule", "personnel-file", "body-camera",
  "emergency-call", "text-message", "contractor-record", "other"
]);

export const feeQuoteSchema = z.object({
  amountCents: z.number().int().nonnegative(),
  requesterCategory: z.enum(["news-media", "educational-or-scientific", "commercial", "other"]),
  claimedSearchHours: z.number().nonnegative().optional(),
  claimedReviewHours: z.number().nonnegative().optional(),
  claimedDuplicationPages: z.number().int().nonnegative().optional(),
  twoSided: z.boolean().optional(),
  certifiedCopies: z.number().int().nonnegative().optional(),
  hourlyRateCents: z.number().int().nonnegative().optional(),
  rateRole: z.enum(["general-counsel", "attorney", "clerical", "it", "lowest-paid-capable", "unspecified"]).optional(),
  format: z.enum(["native-electronic", "paper-print", "pdf-review", "email-body-review", "email-header-log", "unspecified"]).optional(),
  emailsReviewed: z.number().int().nonnegative().optional(),
  extensiveUseAsserted: z.boolean().optional(),
  itemized: z.boolean(),
  depositCents: z.number().int().nonnegative().optional(),
  depositDemandedBeforeWork: z.boolean().optional(),
  routineIdentifiableRetrieval: z.boolean().optional(),
  deadlineMissedWithoutUnusualCircumstances: z.boolean().optional(),
  recordSensitivity: z.enum(["structured-low-exemption", "unstructured-high-exemption", "unknown"]).optional(),
  evidenceIds: z.array(evidenceId).min(1).max(24)
}).strict();

export const exemptionClaimSchema = z.object({
  claimId: z.string().regex(/^ex_[a-zA-Z0-9_-]+$/),
  basis: z.enum([
    "deliberative-process", "executive-privilege", "marsy-law-names", "litigation-work-product",
    "criminal-investigative", "personnel-address", "trade-secret", "body-camera", "other"
  ]),
  citation: z.string().min(1).max(500).optional(),
  evidenceIds: z.array(evidenceId).min(1).max(24),
  blanketRecord: z.boolean(),
  partiesIdentified: z.boolean().optional(),
  litigationConcluded: z.boolean().optional(),
  activeStatusStated: z.boolean().optional(),
  bodyCameraSetting: z.enum(["public-street", "private-residence", "care-facility", "unspecified"]).optional(),
  tradeSecretDescribed: z.boolean().optional()
}).strict();

export const correspondenceRoundSchema = z.object({
  roundId: z.string().regex(/^round_[a-zA-Z0-9_-]+$/),
  direction: z.enum(["inbound", "outbound"]),
  occurredOn: day,
  posture: z.enum([
    "request", "acknowledgment", "vague-delay", "fee-quote", "narrowing-offer", "exemption-claim",
    "precondition", "refusal", "production", "contractor-deflection", "device-denial", "format-pivot",
    "deadline-extension", "clarification"
  ]).optional(),
  summary: safeNarrative("correspondence summary"),
  evidenceIds: z.array(evidenceId).max(24),
  feeCents: z.number().int().nonnegative().optional(),
  offeredScope: z.string().min(1).max(2_000).optional(),
  dropsRecordCodes: z.array(z.string().min(1).max(80)).max(12).optional(),
  keyword: z.string().min(1).max(200).optional(),
  demands: z.array(z.enum(["identification", "purpose", "proprietary-form", "portal-account"])).max(8).optional()
}).strict();

export const evidenceItemSchema = z.object({
  evidenceId,
  eventIds: z.array(eventId).min(1).max(32),
  contentHash: hash,
  recordClass: recordClassSchema,
  summary: safeNarrative("evidence summary"),
  occurredOn: day.optional(),
  entities: z.array(z.string().min(1).max(200)).max(24),
  amountCents: z.number().int().nonnegative().optional(),
  systemOfRecord: z.string().min(1).max(200).optional(),
  identifier: z.string().min(1).max(200).optional(),
  sensitivity: z.enum(["structured-low-exemption", "unstructured-high-exemption", "unknown"]).optional(),
  device: z.enum(["agency-system", "personal-phone", "personal-email"]).optional(),
  officialBusiness: z.boolean().optional(),
  agencyClaimedNotPublic: z.boolean().optional(),
  heldBy: z.enum(["agency", "private-contractor"]).optional(),
  contractorName: z.string().min(1).max(200).optional()
}).strict();

export const investigativeCorpusSchema = z.object({
  investigationId: z.string().regex(/^[a-zA-Z][a-zA-Z0-9._:-]{0,120}$/),
  jurisdictionId: z.string().min(1).max(80),
  prrRequestId: z.string().regex(/^prr_[a-zA-Z0-9_-]+$/).optional(),
  agency: z.object({
    name: z.string().min(1).max(200),
    kind: agencyKindSchema,
    custodianOffice: z.string().min(1).max(200).optional(),
    custodianPosting: z.enum(["posted", "not-posted", "unknown"]).optional()
  }).strict(),
  asOf: day,
  evidence: z.array(evidenceItemSchema).max(500),
  timeline: z.array(z.object({
    id: z.string().min(1).max(80),
    occurredOn: day,
    summary: safeNarrative("timeline summary"),
    evidenceIds: z.array(evidenceId).min(1).max(24)
  }).strict()).max(500),
  contradictions: z.array(z.object({
    id: z.string().min(1).max(80),
    summary: safeNarrative("contradiction summary"),
    evidenceIds: z.array(evidenceId).min(2).max(24)
  }).strict()).max(200),
  graph: z.array(z.object({
    predicate: z.string().min(1).max(80),
    subject: z.string().min(1).max(200),
    object: z.string().min(1).max(200),
    evidenceIds: z.array(evidenceId).min(1).max(24)
  }).strict()).max(500),
  correspondence: z.array(correspondenceRoundSchema).max(200),
  feeQuote: feeQuoteSchema.optional(),
  exemptionClaims: z.array(exemptionClaimSchema).max(48).optional()
}).strict();

export type InvestigativeCorpus = z.infer<typeof investigativeCorpusSchema>;
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;
export type FeeQuote = z.infer<typeof feeQuoteSchema>;
export type CorrespondenceRound = z.infer<typeof correspondenceRoundSchema>;
export type ExemptionClaim = z.infer<typeof exemptionClaimSchema>;
export type AgencyKind = z.infer<typeof agencyKindSchema>;

export interface StructuralGap {
  readonly id: string;
  readonly code: string;
  readonly hypothesis: string;
  readonly confirmingChanges: string;
  readonly falsifyingChanges: string;
  readonly custodianHint: string;
  readonly recordSystem: string;
  readonly evidenceIds: readonly string[];
  readonly eventIds: readonly string[];
  readonly contentHashes: readonly string[];
  readonly sourceSummaries: readonly string[];
  readonly sensitivity: "structured-low-exemption" | "unstructured-high-exemption" | "unknown";
}

export interface CitedProvisionRef {
  readonly citation: string;
  readonly url: string;
  readonly label: string;
}

export interface ReviewDraft {
  readonly draftId: string;
  readonly title: string;
  readonly addressee: string;
  readonly body: string;
  readonly citations: readonly CitedProvisionRef[];
  readonly evidenceIds: readonly string[];
  readonly contentHashes: readonly string[];
  readonly eventIds: readonly string[];
  readonly status: "draft-for-human-review";
  readonly externalEffect: "none";
}

export interface AnnotatedGap extends StructuralGap {
  readonly researchActions: readonly string[];
  readonly drafts: readonly ReviewDraft[];
  readonly citations: readonly CitedProvisionRef[];
}

export interface FeeFinding {
  readonly code: string;
  readonly explanation: string;
  readonly citation: string;
  readonly url: string;
}

export interface FeeAudit {
  readonly regimeId: string;
  readonly status: "violation" | "within-authority" | "unresolved";
  readonly exceedsStatutoryAuthority: boolean;
  readonly justifiedCeilingCents: number | null;
  readonly overchargeCents: number | null;
  readonly findings: readonly FeeFinding[];
  readonly recommendation: string;
  readonly dollarThresholdUsed: false;
}

export interface ProductionStrategy {
  readonly recommendation: "native-electronic" | "native-trough" | "two-stage-header-log" | "staged-series" | "inspect-before-copying" | "paper-schedule";
  readonly rejected: readonly string[];
  readonly rationale: string;
  readonly tradeoffs: string;
  readonly drafts: readonly ReviewDraft[];
}

export interface AccessAudit {
  readonly statutoryDeadline: { readonly kind: "working-days"; readonly days: 20; readonly dueDate: string; readonly breached: boolean; readonly tollingNote: string }
    | { readonly kind: "none"; readonly reason: string };
  readonly flags: readonly string[];
  readonly impasse: boolean;
  readonly impasseReasons: readonly string[];
  readonly preconditionFindings: readonly { readonly demand: string; readonly citation: string; readonly explanation: string }[];
  readonly keywordCounter: { readonly terms: readonly string[]; readonly citation: string; readonly explanation: string } | null;
  readonly narrative: string;
}

export interface ExemptionFinding {
  readonly claimId: string;
  readonly code: string;
  readonly explanation: string;
  readonly citations: readonly CitedProvisionRef[];
  readonly evidenceIds: readonly string[];
  readonly particularityDemand: ReviewDraft | null;
}

export interface EnforcementOption {
  readonly kind: string;
  readonly title: string;
  readonly explanation: string;
  readonly citations: readonly CitedProvisionRef[];
  readonly draft: ReviewDraft | null;
  readonly status: "draft-for-human-review";
  readonly externalEffect: "none";
}

export interface EnforcementPackage {
  readonly regimeId: string;
  readonly options: readonly EnforcementOption[];
  readonly improperPurposeCheck: "unanswered" | "not-applicable";
  readonly filingBlocked: true;
  readonly goodFaith: {
    readonly reasonableOfferRecorded: boolean;
    readonly gotchaLanguage: boolean;
  };
}

export interface OversightOffice {
  readonly office: string;
  readonly authority: string;
  readonly limit: string;
  readonly draftOutreach: string;
  readonly status: "draft-for-human-review";
  readonly externalEffect: "none";
}

export interface OversightMemo {
  readonly regimeId: string;
  readonly offices: readonly OversightOffice[];
  readonly referrals: readonly { readonly name: string; readonly role: string; readonly authority: "none"; readonly contactByAgent: false; readonly url: string }[];
  readonly narrative: string;
  readonly obstructionTimeline: readonly { readonly occurredOn: string; readonly summary: string; readonly evidenceIds: readonly string[] }[];
}

export interface PlanStep {
  readonly order: number;
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly externalEffect: "none";
}

export interface InvestigativeGates {
  readonly externalEffect: "none";
  readonly ledgerAppend: false;
  readonly prrSend: { readonly status: "blocked"; readonly reason: string };
  readonly legalNotice: { readonly status: "blocked"; readonly reason: string };
  readonly mediationFiling: { readonly status: "blocked"; readonly reason: string };
  readonly officialOutreach: { readonly status: "blocked"; readonly reason: string };
  readonly legalEscalationReady: false;
  readonly legalEscalationMissing: readonly string[];
}

export interface NegotiationPosture {
  readonly daysSinceRequest: number | null;
  readonly requestDate: string | null;
  readonly acknowledged: boolean;
  readonly vagueDelayCount: number;
  readonly produced: boolean;
  readonly patterns: readonly string[];
  readonly droppedGapCodes: readonly string[];
  readonly feeUnchangedAfterChallenge: boolean;
  readonly rounds: readonly CorrespondenceRound[];
}
