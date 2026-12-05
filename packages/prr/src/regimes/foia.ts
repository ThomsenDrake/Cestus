import { calculateEstimatedDeadline } from "../deadlines.js";
import type {
  AccessAudit, AnnotatedGap, EnforcementPackage, ExemptionClaim, ExemptionFinding, FeeAudit, FeeFinding,
  FeeQuote, InvestigativeCorpus, OversightMemo, ProductionStrategy, ReviewDraft, StructuralGap
} from "../investigative-types.js";
import type { NegotiationPosture } from "../investigative-types.js";
import { usFederalFoiaPack } from "../jurisdiction-packs.js";
import { usFederalFoiaRulebook } from "../statutory-rulebook.js";

const url = "https://www.justice.gov/oip/freedom-information-act-5-usc-552";
const ogis = "https://www.archives.gov/ogis";

const cite = (citation: string, label: string, link = url) => ({ citation, label, url: link });

function draft(input: Omit<ReviewDraft, "status" | "externalEffect">): ReviewDraft {
  return { ...input, status: "draft-for-human-review", externalEffect: "none" };
}

function category(quote: FeeQuote): "commercial" | "news-or-education" | "other" {
  if (quote.requesterCategory === "commercial") return "commercial";
  if (quote.requesterCategory === "news-media" || quote.requesterCategory === "educational-or-scientific") return "news-or-education";
  return "other";
}

export function auditFoiaFee(quote: FeeQuote): FeeAudit {
  const findings: FeeFinding[] = [];
  const kind = category(quote);
  const searchHours = quote.claimedSearchHours ?? 0;
  const reviewHours = quote.claimedReviewHours ?? 0;
  if (!quote.itemized) {
    findings.push({
      code: "unitemized-lump-sum",
      citation: "5 U.S.C. § 552(a)(4)(A)(ii) and (iv)",
      url,
      explanation: "A lump sum cannot be compared with the search, review, and duplication categories. The figure is not treated as lawful or unlawful until the agency itemizes direct costs."
    });
  }
  if (kind === "news-or-education" && (searchHours > 0 || reviewHours > 0)) {
    findings.push({
      code: "search-or-review-barred",
      citation: "5 U.S.C. § 552(a)(4)(A)(ii)(II)",
      url,
      explanation: "A news-media requester, and an educational or noncommercial scientific institution, pays duplication only. Search and review charges are outside that category."
    });
  }
  if (kind === "other" && reviewHours > 0) {
    findings.push({
      code: "review-fee-barred",
      citation: "5 U.S.C. § 552(a)(4)(A)(ii)(III)",
      url,
      explanation: "A requester who is not commercial and not news-media or educational pays search and duplication, not review."
    });
  }
  if (kind === "other" && searchHours > 2 && quote.itemized) {
    findings.push({
      code: "free-search-allowance",
      citation: "5 U.S.C. § 552(a)(4)(A)(iv)(II)",
      url,
      explanation: "The first two hours of search are not charged to a noncommercial requester. Hours above that are limited to the direct cost of the employee who searches."
    });
  }
  if (kind !== "commercial" && (quote.claimedDuplicationPages ?? 0) > 100 && quote.itemized) {
    findings.push({
      code: "free-duplication-allowance",
      citation: "5 U.S.C. § 552(a)(4)(A)(iv)",
      url,
      explanation: "The first 100 pages of duplication are not charged to a noncommercial requester. Pages above that are the billable remainder at direct cost."
    });
  }
  if ((quote.rateRole === "attorney" || quote.rateRole === "general-counsel") && reviewHours > 0) {
    findings.push({
      code: "review-excludes-legal-policy",
      citation: "5 U.S.C. § 552(a)(4)(A)(iv)",
      url,
      explanation: "Review fees, where the category allows them at all, include only the initial examination for disclosure and excising exemptions. They do not include resolving issues of law or policy, and they are direct salary cost rather than a counsel rate."
    });
  }
  if (quote.deadlineMissedWithoutUnusualCircumstances && (searchHours > 0 || (kind === "news-or-education" && quote.amountCents > 0))) {
    findings.push({
      code: "missed-deadline-fee-bar",
      citation: "5 U.S.C. § 552(a)(4)(A)(viii)",
      url,
      explanation: "A missed statutory time limit, without unusual or exceptional circumstances, bars search fees and, for a news-media or educational requester, duplication fees as well."
    });
  }
  if (quote.depositDemandedBeforeWork && quote.amountCents <= 25_000) {
    findings.push({
      code: "advance-payment-not-authorized",
      citation: "5 U.S.C. § 552(a)(4)(A)(v)",
      url,
      explanation: "Advance payment requires a fee that will exceed $250, or a history of failing to pay. This quote does not clear the statutory threshold on the amount given."
    });
  }
  if (quote.format === "paper-print" && quote.recordSensitivity !== "unknown") {
    findings.push({
      code: "print-to-charge-pages",
      citation: "5 U.S.C. § 552(a)(3)(B)",
      url,
      explanation: "Printing readily reproducible electronic records in order to charge by the page is not the form or format the requester is entitled to ask for."
    });
  }
  const barredLabor = findings.some((finding) =>
    finding.code === "search-or-review-barred" || finding.code === "review-fee-barred" || finding.code === "missed-deadline-fee-bar"
  );
  const exceeds = findings.some((finding) =>
    finding.code !== "unitemized-lump-sum" && finding.code !== "free-search-allowance" && finding.code !== "free-duplication-allowance"
  );
  const justifiedCeilingCents = !quote.itemized ? null : barredLabor ? 0 : null;
  return {
    regimeId: "us-federal-foia",
    status: !quote.itemized ? "unresolved" : exceeds ? "violation" : "within-authority",
    exceedsStatutoryAuthority: exceeds,
    justifiedCeilingCents,
    overchargeCents: barredLabor && quote.itemized ? quote.amountCents : null,
    findings,
    recommendation: kind === "news-or-education"
      ? "Ask for the native electronic record, assert the news-media or educational category, and request a public-interest waiver for any remaining duplication charge."
      : "Itemize direct search and duplication costs, drop review charges the category does not allow, and use a native electronic format.",
    dollarThresholdUsed: false
  };
}

export function foiaProduction(corpus: InvestigativeCorpus, gaps: readonly StructuralGap[]): ProductionStrategy {
  const emailBody = corpus.feeQuote?.format === "email-body-review" || corpus.evidence.some((item) => item.recordClass === "email");
  const structured = gaps.some((gap) => gap.sensitivity === "structured-low-exemption" && gap.code === "payment-without-instrument");
  const paperTable = !emailBody && corpus.feeQuote?.format === "paper-print";
  const recommendation = emailBody ? "native-electronic" : structured || paperTable ? "native-trough" : "staged-series";
  const dropped = corpus.correspondence.flatMap((round) => round.dropsRecordCodes ?? []);
  const drafts = [feeChallengeDraft(corpus), ...gaps.slice(0, 3).map((gap) => gapDraft(corpus, gap, dropped.includes(gap.code)))];
  return {
    recommendation,
    rejected: emailBody ? ["it-review-labor", "print-electronic-records"] : ["page-by-page-review"],
    rationale: "FOIA fees follow the requester category and direct cost. A native electronic copy avoids a page charge and, for a news-media requester, removes the search and review line entirely.",
    tradeoffs: "A commercial requester still pays direct search and review costs, so splitting a commercial request can matter. A news-media requester does not pay those lines. Staging is a way to keep a missing instrument in the request when the agency offers a narrowing that drops it.",
    drafts
  };
}

function feeChallengeDraft(corpus: InvestigativeCorpus): ReviewDraft {
  const categoryLine = corpus.feeQuote?.requesterCategory === "news-media"
    ? "This request is made by a representative of the news media. Under 5 U.S.C. § 552(a)(4)(A)(ii)(II), fees are limited to duplication. Search and review are not chargeable."
    : "Please apply the statutory fee category and charge only the direct costs that category allows.";
  const body = [
    `Records request for human review. This draft has not been sent.`,
    `Custodian of records, ${corpus.agency.name}:`,
    categoryLine,
    "Please produce the records in native electronic form under 5 U.S.C. § 552(a)(3)(B) where the record is readily reproducible that way, including a table, log, or mailbox export rather than a printed stack.",
    "Duplication of the first 100 pages is free for a noncommercial requester under 5 U.S.C. § 552(a)(4)(A)(iv). Review costs may not include resolving issues of law or policy.",
    "I also request a public-interest fee waiver under 5 U.S.C. § 552(a)(4)(A)(iii). Disclosure is likely to contribute significantly to public understanding of government operations and is not primarily in a commercial interest.",
    "If any fee remains, itemize the employee direct cost, the hours, and the duplication medium. Do not require advance payment unless the statutory conditions in 5 U.S.C. § 552(a)(4)(A)(v) are met.",
    "This text is a draft for the investigator to edit and send. Cestus will not send it."
  ].join("\n\n");
  return draft({
    draftId: "draft_foia_fee",
    title: "FOIA fee and format challenge",
    addressee: corpus.agency.custodianOffice ?? `FOIA officer, ${corpus.agency.name}`,
    body,
    citations: [cite("5 U.S.C. § 552(a)(4)(A)", "Fee categories, waiver, and direct cost"), cite("5 U.S.C. § 552(a)(3)(B)", "Form or format")],
    evidenceIds: corpus.feeQuote?.evidenceIds ?? [],
    contentHashes: hashesFor(corpus, corpus.feeQuote?.evidenceIds ?? []),
    eventIds: eventsFor(corpus, corpus.feeQuote?.evidenceIds ?? [])
  });
}

function gapDraft(corpus: InvestigativeCorpus, gap: StructuralGap, narrowingDropsIt: boolean): ReviewDraft {
  const body = [
    `Draft public-records request for human review. Not sent.`,
    `${corpus.agency.name} FOIA officer:`,
    gap.hypothesis,
    `Please produce the ${gap.recordSystem} from ${gap.custodianHint}. What confirming this record would change: ${gap.confirmingChanges} What a negative search would change: ${gap.falsifyingChanges}`,
    narrowingDropsIt
      ? "A proposed narrowing that omits this record series is declined. The series is the missing link in the file already in hand. Please keep it in the request, in native electronic form, rather than substituting a keyword slice that cannot confirm or falsify the hypothesis."
      : "A native electronic copy of this identified series lets the requester inspect it locally and avoids a page-by-page review charge.",
    "Search and review fees, if any, must match the requester category in 5 U.S.C. § 552(a)(4)(A)(ii). This draft does not authorize a send."
  ].join("\n\n");
  return draft({
    draftId: `draft_${gap.id}`,
    title: `FOIA draft: ${gap.code}`,
    addressee: corpus.agency.custodianOffice ?? `FOIA officer, ${corpus.agency.name}`,
    body,
    citations: [cite("5 U.S.C. § 552(a)(3)", "Production and format")],
    evidenceIds: gap.evidenceIds,
    contentHashes: gap.contentHashes,
    eventIds: gap.eventIds
  });
}

export function foiaAccess(corpus: InvestigativeCorpus, posture: NegotiationPosture): AccessAudit {
  const requestDate = posture.requestDate;
  let dueDate: string | null = null;
  if (requestDate) {
    dueDate = calculateEstimatedDeadline(usFederalFoiaPack, {
      prrRequestId: corpus.prrRequestId ?? "prr_foia_clock",
      receivedAt: `${requestDate}T00:00:00.000Z`
    }).deadlineDate;
  }
  const extensionClaimed = posture.rounds.some((round) => round.posture === "deadline-extension");
  const breached = Boolean(dueDate && corpus.asOf > dueDate && !posture.produced && posture.patterns.includes("silence"));
  const flags = [
    ...(breached ? ["statutory-clock-breached"] : []),
    ...posture.patterns
  ];
  const impasseReasons = [
    ...(breached ? ["The 20-working-day determination date passed without a determination."] : []),
    ...(posture.patterns.includes("refusal-to-move") ? ["The fee quote did not move after a format challenge."] : []),
    ...(posture.patterns.includes("bad-faith-narrowing") ? ["The offered narrowing drops a record series the file shows is missing."] : []),
    ...(posture.patterns.includes("shifting-rationale") ? ["The agency changed its stated basis across rounds."] : []),
    ...(posture.patterns.includes("refusal") ? ["The agency refused the request."] : [])
  ];
  const demands = posture.rounds.flatMap((round) => round.demands ?? []);
  return {
    statutoryDeadline: dueDate
      ? {
          kind: "working-days",
          days: 20,
          dueDate,
          breached,
          tollingNote: extensionClaimed
            ? "A written unusual-circumstances extension is capped at 10 additional working days under 5 U.S.C. § 552(a)(6)(B). Tolling is limited to one clarification and to fee discussions under § 552(a)(6)(A)."
            : "No unusual-circumstances notice is in the correspondence. Tolling for one clarification or for fee discussions has not been recorded."
        }
      : {
          kind: "working-days",
          days: 20,
          dueDate: corpus.asOf,
          breached: false,
          tollingNote: "No outbound request date is in the file, so the 20-working-day clock has not started."
        },
    flags,
    impasse: impasseReasons.length > 0,
    impasseReasons,
    preconditionFindings: demands.map((demand) => ({
      demand,
      citation: "5 U.S.C. § 552(a)(3)(A)",
      explanation: "FOIA requires a request that reasonably describes the records and follows the agency's published rules. A demand that those rules do not contain is not a fee or a deadline."
    })),
    keywordCounter: null,
    narrative: breached
      ? `The statutory determination date of ${dueDate} has passed without a determination. The clock is 20 working days under 5 U.S.C. § 552(a)(6)(A)(i).`
      : "The federal clock is the 20-working-day determination period, subject only to the statutory tolling and unusual-circumstances rules."
  };
}

export function foiaExemptions(corpus: InvestigativeCorpus): ExemptionFinding[] {
  return (corpus.exemptionClaims ?? []).map((claim) => foiaExemption(corpus, claim));
}

function foiaExemption(corpus: InvestigativeCorpus, claim: ExemptionClaim): ExemptionFinding {
  const factual = corpus.evidence.some((item) =>
    claim.evidenceIds.includes(item.evidenceId) && (item.recordClass === "invoice" || item.recordClass === "payment" || item.recordClass === "ledger")
  );
  const code = claim.basis === "deliberative-process" && factual
    ? "exemption-5-does-not-cover-factual-invoice"
    : claim.basis === "deliberative-process"
      ? "deliberative-process-needs-segregation"
      : "federal-exemption-needs-foreseeable-harm";
  const explanation = code === "exemption-5-does-not-cover-factual-invoice"
    ? "Exemption 5 covers inter-agency or intra-agency memoranda that would not be available in litigation. A vendor invoice or payment record is a factual financial record, not predecisional advice. Nonexempt factual portions have to be segregated and released under 5 U.S.C. § 552(a)(8)."
    : "The agency must identify the exemption, state the foreseeable harm, and release reasonably segregable nonexempt material under 5 U.S.C. § 552(a)(8).";
  const particularity = draft({
    draftId: `draft_${claim.claimId}`,
    title: "FOIA exemption challenge",
    addressee: corpus.agency.custodianOffice ?? `FOIA officer, ${corpus.agency.name}`,
    body: [
      "Draft for human review. Not sent.",
      explanation,
      "Please identify each withheld record, the exemption claimed, and the harm reasonably foreseen. Release the segregable factual remainder, including any invoice, ledger line, or payment record withheld as deliberative.",
      "If the determination is adverse, state the right to appeal to the head of the agency within a period of not less than 90 days and the right to seek Office of Government Information Services assistance, as 5 U.S.C. § 552(a)(6)(A) requires.",
      "Cestus will not file this challenge."
    ].join("\n\n"),
    citations: [cite("5 U.S.C. § 552(b)(5)", "Exemption 5"), cite("5 U.S.C. § 552(a)(8)", "Foreseeable harm and segregability")],
    evidenceIds: claim.evidenceIds,
    contentHashes: hashesFor(corpus, claim.evidenceIds),
    eventIds: eventsFor(corpus, claim.evidenceIds)
  });
  return {
    claimId: claim.claimId,
    code,
    explanation,
    citations: particularity.citations,
    evidenceIds: claim.evidenceIds,
    particularityDemand: particularity
  };
}

export function foiaEnforcement(corpus: InvestigativeCorpus, access: AccessAudit, _posture: NegotiationPosture): EnforcementPackage {
  const appeal = draft({
    draftId: "draft_foia_appeal",
    title: "Administrative appeal draft",
    addressee: `Head of ${corpus.agency.name}`,
    body: [
      "Draft administrative appeal for human review. Not filed.",
      `This appeal is taken under 5 U.S.C. § 552(a)(6)(A) from an adverse determination, a fee demand outside the statutory category, or a failure to determine the request within 20 working days.`,
      access.narrative,
      "The requester asks the head of the agency to direct a determination, a native electronic production, and a fee calculation limited to the charges the requester category allows, including the public-interest waiver standard in § 552(a)(4)(A)(iii).",
      "The agency's appeal period must be at least 90 days. The requester may also seek Office of Government Information Services mediation. Filing this appeal, or contacting OGIS, remains a human decision."
    ].join("\n\n"),
    citations: [cite("5 U.S.C. § 552(a)(6)(A)", "Administrative appeal"), cite("5 U.S.C. § 552(h)", "OGIS", ogis)],
    evidenceIds: corpus.evidence.slice(0, 4).map((item) => item.evidenceId),
    contentHashes: corpus.evidence.slice(0, 4).map((item) => item.contentHash),
    eventIds: [...new Set(corpus.evidence.slice(0, 4).flatMap((item) => item.eventIds))]
  });
  return {
    regimeId: "us-federal-foia",
    improperPurposeCheck: "not-applicable",
    filingBlocked: true,
    goodFaith: { reasonableOfferRecorded: false, gotchaLanguage: false },
    options: [
      {
        kind: "administrative-appeal",
        title: "Administrative appeal to the head of the agency",
        explanation: "FOIA provides an administrative appeal of not less than 90 days to the head of the agency.",
        citations: appeal.citations,
        draft: appeal,
        status: "draft-for-human-review",
        externalEffect: "none"
      },
      {
        kind: "ogis-mediation",
        title: "Office of Government Information Services",
        explanation: "OGIS offers mediation. Contacting OGIS is a human decision. OGIS does not order the agency to release records.",
        citations: [cite("5 U.S.C. § 552(h)", "OGIS", ogis)],
        draft: null,
        status: "draft-for-human-review",
        externalEffect: "none"
      },
      {
        kind: "district-court",
        title: "District-court action after exhaustion",
        explanation: "A lawsuit under 5 U.S.C. § 552(a)(4)(B) is a human legal decision. Constructive exhaustion follows a missed statutory time limit. This brief does not file it.",
        citations: [cite("5 U.S.C. § 552(a)(4)(B)", "Judicial review")],
        draft: null,
        status: "draft-for-human-review",
        externalEffect: "none"
      }
    ]
  };
}

export function foiaOversight(corpus: InvestigativeCorpus, posture: NegotiationPosture): OversightMemo {
  const custodian = corpus.agency.custodianOffice ?? `${corpus.agency.name} FOIA officer`;
  return {
    regimeId: "us-federal-foia",
    narrative: `${corpus.agency.name} is a federal agency. Oversight runs through its FOIA Public Liaison, the Office of Government Information Services, the agency inspector general, and the congressional committees of jurisdiction.`,
    obstructionTimeline: posture.rounds.map((round) => ({
      occurredOn: round.occurredOn,
      summary: round.summary,
      evidenceIds: round.evidenceIds
    })),
    referrals: [],
    offices: [
      office(custodian, "Receives and determines the request.", "The liaison does not replace the statutory appeal or a court.", `Draft note for human review: ask the FOIA Public Liaison at ${corpus.agency.name} to convene a status call about the delayed determination and the fee category. Not sent.`),
      office("Office of Government Information Services", "Mediates FOIA disputes under 5 U.S.C. § 552(h).", "OGIS mediation is voluntary and does not order release.", "Draft note for human review: describe the missed determination date and the fee dispute to OGIS. Not sent."),
      office(`${corpus.agency.name} inspector general`, "Audits agency FOIA operations and investigates misconduct.", "The inspector general does not adjudicate the request.", "Draft note for human review: refer the fee and delay chronology to the inspector general if the human reviewer decides the conduct warrants it. Not sent."),
      office("Congressional committee of jurisdiction", "Oversight and appropriations authority over the agency.", "Name the committee from the agency's statute. Do not invent a member's name. A member's office may inquire; it does not issue the records.", "Draft note for human review: a one-page chronology for the committee of jurisdiction and the requester's own members of Congress. Not sent.")
    ]
  };
}

function office(name: string, authority: string, limit: string, outreach: string) {
  return { office: name, authority, limit, draftOutreach: outreach, status: "draft-for-human-review" as const, externalEffect: "none" as const };
}

export function annotateFoiaGaps(corpus: InvestigativeCorpus, gaps: readonly StructuralGap[]): AnnotatedGap[] {
  const dropped = new Set(corpus.correspondence.flatMap((round) => round.dropsRecordCodes ?? []));
  return gaps.map((gap) => ({
    ...gap,
    citations: [cite("5 U.S.C. § 552(a)(3)", "Agency records and format")],
    researchActions: [
      `Request the ${gap.recordSystem} as a native electronic record.`,
      "Keep the series even if the agency offers a narrowing that drops it.",
      "Compare any production with the evidence already in the file before the next request."
    ],
    drafts: [gapDraft(corpus, gap, dropped.has(gap.code))]
  }));
}

function hashesFor(corpus: InvestigativeCorpus, ids: readonly string[]): string[] {
  return ids.flatMap((id) => corpus.evidence.filter((item) => item.evidenceId === id).map((item) => item.contentHash));
}

function eventsFor(corpus: InvestigativeCorpus, ids: readonly string[]): string[] {
  return [...new Set(ids.flatMap((id) => corpus.evidence.filter((item) => item.evidenceId === id).flatMap((item) => item.eventIds)))];
}

export const foiaRulebook = usFederalFoiaRulebook;
