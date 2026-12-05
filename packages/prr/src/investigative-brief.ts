import { evaluateLegalEscalationGate } from "./deadlines.js";
import { investigativeCorpusSchema, type FeeAudit, type InvestigativeCorpus, type PlanStep, type StructuralGap } from "./investigative-types.js";
import { trackNegotiation } from "./negotiation-posture.js";
import {
  annotateFloridaGaps, auditFloridaFee, floridaAccess, floridaEnforcement, floridaExemptions,
  floridaOversight, floridaProduction
} from "./regimes/florida.js";
import {
  annotateFoiaGaps, auditFoiaFee, foiaAccess, foiaEnforcement, foiaExemptions, foiaOversight, foiaProduction
} from "./regimes/foia.js";
import { floridaPublicRecordsRulebook, usFederalFoiaRulebook, type StatutoryRulebook } from "./statutory-rulebook.js";

export interface RegimeHandlers {
  readonly auditFee: typeof auditFoiaFee;
  readonly production: typeof foiaProduction;
  readonly access: typeof foiaAccess;
  readonly exemptions: typeof foiaExemptions;
  readonly enforcement: typeof foiaEnforcement;
  readonly oversight: typeof foiaOversight;
  readonly annotateGaps: typeof annotateFoiaGaps;
}

export interface InvestigativeRegimeRegistration {
  readonly rulebook: StatutoryRulebook;
  readonly handlers: RegimeHandlers;
  readonly agencyKinds: readonly string[];
}

const builtinRegimes: readonly InvestigativeRegimeRegistration[] = [
  {
    rulebook: usFederalFoiaRulebook,
    agencyKinds: ["federal-agency"],
    handlers: {
      auditFee: auditFoiaFee,
      production: foiaProduction,
      access: foiaAccess,
      exemptions: foiaExemptions,
      enforcement: foiaEnforcement,
      oversight: foiaOversight,
      annotateGaps: annotateFoiaGaps
    }
  },
  {
    rulebook: floridaPublicRecordsRulebook,
    agencyKinds: [
      "florida-state-agency", "florida-county-department", "florida-sheriff", "florida-clerk",
      "florida-tax-collector", "florida-property-appraiser", "florida-supervisor-of-elections",
      "florida-municipality", "florida-school-board"
    ],
    handlers: {
      auditFee: auditFloridaFee,
      production: floridaProduction,
      access: floridaAccess,
      exemptions: floridaExemptions,
      enforcement: floridaEnforcement,
      oversight: floridaOversight,
      annotateGaps: annotateFloridaGaps
    }
  }
];

export function withInvestigativeRegime(
  registration: InvestigativeRegimeRegistration,
  existing: readonly InvestigativeRegimeRegistration[] = builtinRegimes
): readonly InvestigativeRegimeRegistration[] {
  if (existing.some((regime) => regime.rulebook.id === registration.rulebook.id)) {
    throw new Error(`Regime ${registration.rulebook.id} is already registered.`);
  }
  if (registration.rulebook.provisions.length === 0) {
    throw new Error(`Regime ${registration.rulebook.id} needs cited provisions.`);
  }
  return [...existing, registration];
}

const meetingOrAgenda = new Set(["meeting", "agenda", "agenda-packet"]);

/** Reports a meeting or agenda evidence ref that has no minutes ref. The checker does not supply the statute. */
export function missingMinutesRefGaps(corpus: InvestigativeCorpus): StructuralGap[] {
  const cited = corpus.evidence.filter((item) => meetingOrAgenda.has(item.recordClass));
  if (cited.length === 0 || corpus.evidence.some((item) => item.recordClass === "minutes")) return [];
  const evidenceIds = cited.map((item) => item.evidenceId);
  const missing = evidenceIds.join(", ");
  return [{
    id: "gap_missing_minutes_ref",
    code: "missing-minutes-ref",
    hypothesis: `No minutes ref for ${missing}.`,
    confirmingChanges: `A minutes record linked to ${missing} is in the file.`,
    falsifyingChanges: `${missing} is not a meeting or agenda that requires minutes.`,
    custodianHint: corpus.agency.custodianOffice ?? corpus.agency.name,
    recordSystem: "minutes",
    evidenceIds,
    eventIds: [...new Set(cited.flatMap((item) => [...item.eventIds]))],
    contentHashes: cited.map((item) => item.contentHash),
    sourceSummaries: cited.map((item) => `${item.evidenceId} has no minutes ref`),
    sensitivity: "unknown"
  }];
}

export function prepareInvestigativeBrief(
  input: unknown,
  regimes: readonly InvestigativeRegimeRegistration[] = builtinRegimes
) {
  const corpus = investigativeCorpusSchema.parse(input);
  const regime = regimes.find((candidate) => candidate.rulebook.id === corpus.jurisdictionId);
  if (!regime) {
    throw new Error(`No statutory regime is registered for ${corpus.jurisdictionId}.`);
  }
  if (!regime.agencyKinds.includes(corpus.agency.kind)) {
    throw new Error("Agency kind does not match the selected statutory regime.");
  }
  const grounded = corpus.evidence.filter((item) => item.evidenceId && item.contentHash && item.eventIds.length > 0);
  const ungroundedOmissions = corpus.evidence.filter((item) => !grounded.includes(item)).map((item) => item.evidenceId);
  const usableCorpus = { ...corpus, evidence: grounded };
  const gaps = missingMinutesRefGaps(usableCorpus);
  const annotated = regime.handlers.annotateGaps(usableCorpus, gaps);
  const feeAudit = corpus.feeQuote ? regime.handlers.auditFee(corpus.feeQuote) : null;
  const posture = trackNegotiation(corpus.correspondence, corpus.asOf);
  const access = regime.handlers.access(usableCorpus, posture);
  const exemptions = regime.handlers.exemptions(usableCorpus);
  const production = regime.handlers.production(usableCorpus, gaps);
  const feeStandoff = Boolean(feeAudit?.exceedsStatutoryAuthority && !posture.produced && posture.feeUnchangedAfterChallenge);
  const impasse = access.impasse || feeStandoff || exemptions.some((finding) => finding.code !== "federal-exemption-needs-foreseeable-harm");
  const impasseReasons = [
    ...access.impasseReasons,
    ...(feeStandoff ? ["The quoted fee exceeds the statutory rules and did not move."] : [])
  ];
  const enforcement = impasse ? regime.handlers.enforcement(usableCorpus, access, posture) : null;
  const oversight = impasse ? regime.handlers.oversight(usableCorpus, posture) : null;
  const steps = planSteps({ corpus, gapCount: annotated.length, feeAudit, impasse, regimeId: regime.rulebook.id });
  const evidenceIds = grounded.slice(0, 8).map((item) => item.evidenceId);
  const gate = evaluateLegalEscalationGate({
    prrRequestId: corpus.prrRequestId ?? "prr_investigative_strategy",
    hasConfirmedDeadlineBasis: corpus.jurisdictionId === "us-federal-foia",
    hasUserConfirmedStalling: false,
    citedRules: [{
      jurisdictionPack: { name: regime.rulebook.id, version: regime.rulebook.version },
      label: regime.rulebook.provisions[0]?.title ?? regime.rulebook.statute,
      citation: regime.rulebook.provisions[0]?.citation ?? regime.rulebook.statute
    }],
    evidenceIds: evidenceIds.length > 0 ? [evidenceIds[0]!] : [],
    userConfirmedEscalation: false
  });
  return {
    schemaVersion: "investigative-intelligence.v1" as const,
    regimeId: regime.rulebook.id,
    statute: regime.rulebook.statute,
    rulebook: regime.rulebook,
    examinedEvidenceCount: grounded.length,
    examinedEvidenceSummaries: grounded.map((item) => item.summary),
    omittedBySafetyCap: 0,
    ungroundedOmissions,
    gaps: annotated,
    feeAudit,
    negotiation: posture,
    access,
    exemptions,
    production,
    impasse,
    impasseReasons,
    enforcement,
    oversight,
    plan: { steps },
    gates: {
      externalEffect: "none" as const,
      ledgerAppend: false as const,
      prrSend: { status: "blocked" as const, reason: "Sending a public-records request is an explicit human action." },
      legalNotice: { status: "blocked" as const, reason: "A legal notice is a human act. This brief only prepares the text." },
      mediationFiling: { status: "blocked" as const, reason: "Filing a mediation request is a human act." },
      officialOutreach: { status: "blocked" as const, reason: "Outreach to an official, committee, or inspector general is a human act." },
      legalEscalationReady: gate.ready as false,
      legalEscalationMissing: gate.missing
    }
  };
}

export function listInvestigativeRulebooks(regimes: readonly InvestigativeRegimeRegistration[] = builtinRegimes) {
  return regimes.map((regime) => regime.rulebook);
}

function planSteps(input: {
  corpus: InvestigativeCorpus;
  gapCount: number;
  feeAudit: FeeAudit | null;
  impasse: boolean;
  regimeId: string;
}): PlanStep[] {
  const steps: PlanStep[] = [
    {
      order: 1,
      id: "read-gaps",
      title: "Read the structural gaps against the full evidence list",
      detail: `${input.gapCount} structural gap${input.gapCount === 1 ? "" : "s"} came from ${input.corpus.evidence.length} evidence item${input.corpus.evidence.length === 1 ? "" : "s"}. Each one states the hypothesis, what would confirm or falsify it, and the record system that should hold it.`,
      externalEffect: "none"
    },
    {
      order: 2,
      id: "cost-strategy",
      title: "Choose a production shape from the regime's fee rules",
      detail: input.regimeId === "florida-public-records"
        ? "Use a native table when the series is structured. Use a header log, then a targeted follow-up, when the series is a high-exemption body of messages or video."
        : "Use the requester category, the direct-cost rules, and a native electronic format. Keep any series a narrowing would drop.",
      externalEffect: "none"
    }
  ];
  if (input.feeAudit) {
    steps.push({
      order: steps.length + 1,
      id: "fee-audit",
      title: "Audit the quote against the cited fee rules",
      detail: input.feeAudit.recommendation,
      externalEffect: "none"
    });
  }
  steps.push({
    order: steps.length + 1,
    id: "negotiation-posture",
    title: "Track every correspondence round",
    detail: input.impasse
      ? "The rounds show an impasse. The enforcement and oversight drafts are ready for a person to review."
      : "The rounds do not yet show an impasse. Keep the drafts local.",
    externalEffect: "none"
  });
  steps.push({
    order: steps.length + 1,
    id: "stop-before-send",
    title: "Stop before any send, notice, mediation, or outreach",
    detail: "A person sends the request, the notice, the mediation request, and any note to an official. This plan does not.",
    externalEffect: "none"
  });
  return steps;
}

