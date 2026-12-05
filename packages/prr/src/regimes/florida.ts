import type {
  AccessAudit, AnnotatedGap, EnforcementPackage, ExemptionClaim, ExemptionFinding, FeeAudit, FeeFinding,
  FeeQuote, InvestigativeCorpus, OversightMemo, ProductionStrategy, ReviewDraft, StructuralGap
} from "../investigative-types.js";
import type { NegotiationPosture } from "../investigative-types.js";

const url = (section: string) => `https://www.flsenate.gov/Laws/Statutes/2025/${section}`;
const constitution = "https://www.flsenate.gov/Laws/Constitution#A1S24";
const oboyle = "https://flcourts-media.flcourts.gov/content/download/590659/opinion/Opinion_17-2725.pdf";
const gatto = "https://flcourts-media.flcourts.gov/content/download/833755/opinion/Opinion_21-1003.pdf";
const marsy = "https://law.justia.com/cases/florida/supreme-court/2023/sc2021-0651.html";
const schedule = "https://dos.fl.gov/library-archives/records-management/general-records-schedules/";

const cite = (citation: string, label: string, link: string) => ({ citation, label, url: link });

function draft(input: Omit<ReviewDraft, "status" | "externalEffect">): ReviewDraft {
  return { ...input, status: "draft-for-human-review", externalEffect: "none" };
}

export function auditFloridaFee(quote: FeeQuote): FeeAudit {
  const findings: FeeFinding[] = [];
  const pages = quote.claimedDuplicationPages;
  const paperRate = quote.twoSided ? 20 : 15;
  const paperCeiling = pages === undefined ? null : pages * paperRate + (quote.certifiedCopies ?? 0) * 100;
  if (!quote.itemized) {
    findings.push({
      code: "unitemized-lump-sum",
      citation: "Fla. Stat. § 119.07(4)(d)",
      url: url("119.07"),
      explanation: "A lump-sum deposit or estimate cannot be checked against the 15-cent, 20-cent, and actual-cost schedule or against the labor of the employee who would actually do extensive work."
    });
  }
  if (quote.depositDemandedBeforeWork) {
    findings.push({
      code: "deposit-percentage-not-statutory",
      citation: "Fla. Stat. § 119.07(4)(d); § 119.01(2)(f)",
      url: url("119.07"),
      explanation: "Agencies often ask for a deposit of about half to all of an estimated special service charge before they start. Sections 119.07(4)(d) and 119.01(2)(f) do not enact a 50 percent or 100 percent figure. Any deposit has to be an itemized estimate of actual extensive-use cost."
    });
  }
  if (quote.depositDemandedBeforeWork && !quote.itemized) {
    findings.push({
      code: "unitemized-deposit",
      citation: "Fla. Stat. § 119.07(4)(d)",
      url: url("119.07"),
      explanation: "An unitemized deposit is not a statutory charge. Ask for the hours, the job title, and the actual wage before any deposit is considered."
    });
  }
  if ((quote.rateRole === "general-counsel" || quote.rateRole === "attorney") && (quote.claimedReviewHours ?? 0) > 0) {
    findings.push({
      code: "counsel-rate-for-clerical-screening",
      citation: "Fla. Stat. § 119.07(4)(d)",
      url: url("119.07"),
      explanation: "The special service charge is the labor cost actually incurred by the personnel who provide the extensive service. Screening a header log or a routine export is clerical work priced at the lowest-paid employee who can do it, not at general-counsel or outside-attorney rates."
    });
  }
  if (
    quote.emailsReviewed !== undefined &&
    (quote.claimedReviewHours ?? 0) > 0 &&
    quote.emailsReviewed / (quote.claimedReviewHours ?? 1) <= 60
  ) {
    const throughput = Math.round(quote.emailsReviewed / (quote.claimedReviewHours ?? 1));
    findings.push({
      code: "slow-review-throughput",
      citation: "Fla. Stat. § 119.07(4)(d)",
      url: url("119.07"),
      explanation: `The quote works out to about ${throughput} messages an hour. That pace prices redaction review of bodies. A header and metadata log is a structured export the requester can filter locally, so the agency does not need to bill a body-by-body pass up front. Chapter 119 does not enact a messages-per-hour cap; the defect is that this pace is not a reasonable cost for work a metadata export avoids.`
    });
  }
  if (quote.format === "paper-print" && (quote.recordSensitivity === "unstructured-high-exemption" || quote.recordSensitivity === "structured-low-exemption" || quote.format === "paper-print")) {
    if (quote.recordSensitivity !== undefined && quote.recordSensitivity !== "unknown") {
      findings.push({
        code: "print-digital-records",
        citation: "Fla. Stat. § 119.01(2)(f)",
        url: url("119.01"),
        explanation: "If the agency maintains the record electronically, it provides a copy in the medium requested. Printing a digital record in order to charge 15 or 20 cents a page is not that medium."
      });
    }
  }
  if (paperCeiling !== null && quote.format === "paper-print" && quote.amountCents > paperCeiling && !quote.extensiveUseAsserted) {
    findings.push({
      code: "above-duplication-schedule",
      citation: "Fla. Stat. § 119.07(4)(a); § 119.011(1)",
      url: url("119.07"),
      explanation: `The duplication schedule for this copy count is ${paperCeiling} cents. Actual cost of duplication excludes labor and overhead. The quote is above that schedule without an extensive-use showing.`
    });
  }
  if (quote.routineIdentifiableRetrieval && quote.extensiveUseAsserted) {
    findings.push({
      code: "non-extensive-routine-work",
      citation: "Fla. Stat. § 119.07(4)(d)",
      url: url("119.07"),
      explanation: "A special service charge requires extensive information-technology use or extensive clerical or supervisory assistance. Retrieving an identified voucher, contract, or header log is routine. Agency policies sometimes use 15 to 30 minutes as a rule of thumb; that range is not in the statute, and it cannot turn an identified record into extensive programming."
    });
  }
  const informational = new Set(["deposit-percentage-not-statutory"]);
  const exceeds = findings.some((finding) => !informational.has(finding.code) && finding.code !== "unitemized-lump-sum");
  const status = exceeds ? "violation" : findings.some((finding) => finding.code === "unitemized-lump-sum") ? "unresolved" : "within-authority";
  const laborRejected = findings.some((finding) =>
    finding.code === "counsel-rate-for-clerical-screening" || finding.code === "slow-review-throughput" || finding.code === "non-extensive-routine-work"
  );
  return {
    regimeId: "florida-public-records",
    status,
    exceedsStatutoryAuthority: exceeds,
    justifiedCeilingCents: laborRejected ? 0 : paperCeiling,
    overchargeCents: laborRejected ? quote.amountCents : paperCeiling !== null && quote.amountCents > paperCeiling ? quote.amountCents - paperCeiling : null,
    findings,
    recommendation: quote.format === "email-body-review" || quote.recordSensitivity === "unstructured-high-exemption"
      ? "Do not answer this quote by asking for a larger dump of message bodies. Ask first for the header and metadata log, the retention schedule, and the mailbox schema, then target specific messages or inspect before copying."
      : "Ask for the native structured export with exempt fields removed, and confine any charge to the duplication schedule unless the agency itemizes extensive use at the wage of the employee who does the work.",
    dollarThresholdUsed: false
  };
}

export function floridaProduction(corpus: InvestigativeCorpus, gaps: readonly StructuralGap[]): ProductionStrategy {
  const unstructured = corpus.feeQuote?.format === "email-body-review"
    || corpus.feeQuote?.recordSensitivity === "unstructured-high-exemption"
    || corpus.evidence.some((item) => ["email", "personnel-file", "body-camera", "emergency-call"].includes(item.recordClass));
  const structuredGap = gaps.some((gap) => gap.sensitivity === "structured-low-exemption");
  const recommendation = unstructured ? "two-stage-header-log" : structuredGap ? "native-trough" : "inspect-before-copying";
  return {
    recommendation,
    rejected: unstructured ? ["bulk-email-body-dump", "print-electronic-records"] : ["page-by-page-review"],
    rationale: unstructured
      ? "Email bodies, personnel files, 911 or EMS records, and body-camera video are high-exemption corpora. A naive bulk copy bills redaction hours. A header log, index, schema, or retention schedule is the cheap first stage."
      : "Ledgers, vendor tables, calendars, audit logs, and header logs are structured and low-exemption once exempt columns are removed. A native export lets the requester filter locally and avoids search labor.",
    tradeoffs: unstructured
      ? "The second stage, after local review of the log, is a short list of messages or an in-person inspection under § 119.07(1)(a) so the agency redacts only what will actually be copied."
      : "The custodian still removes exempt fields, such as a covered employee's home address or a bank account number, before the export. That is a column exclusion, not a page-by-page reading of the whole table.",
    drafts: [floridaRequestDraft(corpus, recommendation)]
  };
}

function floridaRequestDraft(corpus: InvestigativeCorpus, recommendation: ProductionStrategy["recommendation"]): ReviewDraft {
  const stage = recommendation === "two-stage-header-log"
    ? "Stage one is the mailbox header and metadata log (date, from, to, subject), the mailbox schema, and the retention schedule entry that applies. Please exclude exempt subject lines rather than reading every body. After that log is reviewed locally, a follow-up will identify particular messages or ask to inspect before copying. Please do not quote a body-by-body review of the entire mailbox."
    : "Please produce the identified series as a native electronic table or export in the medium in which it is maintained, under § 119.01(2)(f), with exempt columns removed. A printed page stack is not requested.";
  const body = [
    "Draft public-records request for human review. It has not been sent.",
    `Custodian of public records, ${corpus.agency.name}:`,
    "This is a request to inspect and copy public records under Chapter 119 and article I, section 24 of the Florida Constitution. No statement of purpose, photo identification, proprietary form, or portal account is required by § 119.07(1). A copy of this writing is kept so the file has the paper trail § 119.12 describes if enforcement is later considered.",
    stage,
    "Duplication charges are the statutory schedule: 15 cents for a one-sided page, 20 cents for a two-sided page, $1 for a certified copy, and otherwise the actual cost of duplication, which excludes labor and overhead under § 119.011(1). A special service charge under § 119.07(4)(d) is available only for extensive information-technology use or extensive clerical or supervisory assistance, at the actual cost of the personnel who do that work.",
    "Chapter 119 does not provide a public-interest, news-media, or indigent fee waiver, and it does not set a universal number of days to respond. Please acknowledge this request promptly and respond in good faith under § 119.07(1)(c), including known name variants and the systems where the records are kept.",
    "If any portion is withheld, redact only that portion, cite the statute, and on request explain the exemption with particularity under § 119.07(1)(d) through (f).",
    "Cestus will not send this draft."
  ].join("\n\n");
  return draft({
    draftId: "draft_florida_request",
    title: "Chapter 119 request and cost strategy",
    addressee: corpus.agency.custodianOffice ?? `Custodian of public records, ${corpus.agency.name}`,
    body,
    citations: [
      cite("Fla. Stat. § 119.07(1), (4)", "Inspection, particularity, and fees", url("119.07")),
      cite("Fla. Stat. § 119.01(2)(f)", "Electronic medium", url("119.01")),
      cite("Fla. Stat. § 119.011(1)", "Actual cost excludes labor", url("119.011"))
    ],
    evidenceIds: corpus.evidence.slice(0, 8).map((item) => item.evidenceId),
    contentHashes: corpus.evidence.slice(0, 8).map((item) => item.contentHash),
    eventIds: [...new Set(corpus.evidence.slice(0, 8).flatMap((item) => item.eventIds))]
  });
}

export function floridaAccess(corpus: InvestigativeCorpus, posture: NegotiationPosture): AccessAudit {
  const demands = [...new Set(posture.rounds.flatMap((round) => round.demands ?? []))];
  const ghosting = posture.daysSinceRequest !== null && posture.daysSinceRequest >= 45 && !posture.produced && !posture.acknowledged;
  const flags = [
    ...(ghosting ? ["extended-silence"] : []),
    ...(posture.vagueDelayCount >= 2 ? ["vague-rolling-delays"] : []),
    ...(!posture.acknowledged && posture.requestDate ? ["no-acknowledgment"] : []),
    ...posture.patterns
  ];
  const complexity = corpus.evidence.some((item) => item.identifier) ? "an identified record" : "a search of unstructured records";
  const impasseReasons = [
    ...(ghosting ? [`${posture.daysSinceRequest} days have passed without an acknowledgment or a production. That elapsed time is a fact about this file. It is not a statutory response deadline.`] : []),
    ...(posture.vagueDelayCount >= 2 ? ["Vague rolling delays repeat without a production or a concrete reason tied to the volume of this request."] : []),
    ...(demands.length > 0 ? ["The agency imposed a precondition Chapter 119 does not allow."] : []),
    ...(posture.patterns.includes("refusal") || posture.patterns.includes("refusal-to-move") ? ["The agency has refused to move."] : []),
    ...(posture.patterns.includes("bad-faith-narrowing") ? ["The offered narrowing drops a series the existing records show is missing."] : []),
    ...(posture.patterns.includes("contractor-deflection") ? ["The agency told the requester to go to the contractor instead of notifying the contractor itself."] : []),
    ...(posture.patterns.includes("device-denial") ? ["The agency denied official-business messages because the device is personal."] : [])
  ];
  const keywordRound = posture.rounds.find((round) => round.keyword);
  const terms = keywordTerms(corpus, keywordRound?.keyword);
  return {
    statutoryDeadline: {
      kind: "none",
      reason: "Chapter 119 requires prompt acknowledgment and a response in a reasonable time under § 119.07(1)(a) and (c). It does not enact a universal response-day deadline. Workflow estimates in the jurisdiction pack are operational review dates only."
    },
    flags,
    impasse: impasseReasons.length > 0,
    impasseReasons,
    preconditionFindings: demands.map((demand) => ({
      demand,
      citation: "Fla. Stat. § 119.07(1)(a), (c)",
      explanation: preconditionText(demand)
    })),
    keywordCounter: keywordRound && terms.length > 0 ? {
      terms,
      citation: "Fla. Stat. § 119.07(1)(c)",
      explanation: `A single literal keyword ("${keywordRound.keyword}") does not discharge the custodian's good-faith duty to determine whether the record exists and where it is. Variants already present in the agency's own produced or cited records include: ${terms.join(", ")}.`
    } : null,
    narrative: `Judge delay against the complexity of ${complexity}, the absence of an acknowledgment, and the content of the delay letters. Do not convert this file into a fixed statutory due date.`
  };
}

function preconditionText(demand: string): string {
  const banned = demand === "identification"
    ? "Requiring photo identification or a legal name before the custodian will acknowledge or fulfill a request"
    : demand === "purpose"
      ? "Requiring a statement of purpose"
      : demand === "portal-account"
        ? "Requiring a GovQA or other portal account"
        : "Requiring a proprietary form";
  return `${banned} is not a condition in § 119.07(1). Any person may inspect at a reasonable time. Keep the request in writing anyway, because a later fee-shifting notice under § 119.12 needs a paper trail. The writing is not a legal precondition to access.`;
}

function keywordTerms(corpus: InvestigativeCorpus, keyword: string | undefined): string[] {
  if (!keyword) return [];
  const skip = keyword.toLocaleLowerCase();
  const terms = new Set<string>();
  for (const item of corpus.evidence) {
    for (const entity of item.entities) {
      if (entity.toLocaleLowerCase() !== skip && entity.length > 2) terms.add(entity);
    }
  }
  return [...terms];
}

export function floridaExemptions(corpus: InvestigativeCorpus): ExemptionFinding[] {
  return (corpus.exemptionClaims ?? []).map((claim) => floridaExemption(corpus, claim));
}

function floridaExemption(corpus: InvestigativeCorpus, claim: ExemptionClaim): ExemptionFinding {
  const mapped = floridaExemptionCode(claim);
  const particularity = draft({
    draftId: `draft_${claim.claimId}`,
    title: "Demand for a particular statutory basis",
    addressee: corpus.agency.custodianOffice ?? `Custodian of public records, ${corpus.agency.name}`,
    body: [
      "Draft for human review. Not sent.",
      mapped.explanation,
      "Under § 119.07(1)(e), please state the statutory citation for each withheld portion. Under § 119.07(1)(d), redact only that portion and produce the rest. Under § 119.07(1)(f), please state in writing and with particularity the reasons for the conclusion that the withheld portion is exempt or confidential.",
      "Article I, section 24 allows exemptions only by law. A label without a citation is not a basis.",
      "Cestus will not send this demand."
    ].join("\n\n"),
    citations: mapped.citations,
    evidenceIds: claim.evidenceIds,
    contentHashes: hashesFor(corpus, claim.evidenceIds),
    eventIds: eventsFor(corpus, claim.evidenceIds)
  });
  return { claimId: claim.claimId, code: mapped.code, explanation: mapped.explanation, citations: mapped.citations, evidenceIds: claim.evidenceIds, particularityDemand: particularity };
}

function floridaExemptionCode(claim: ExemptionClaim): { code: string; explanation: string; citations: ExemptionFinding["citations"] } {
  const particularity = cite("Fla. Stat. § 119.07(1)(d)-(f)", "Redact, cite, and explain", url("119.07"));
  const art = cite("Art. I, § 24, Fla. Const.", "Exemptions only by law", constitution);
  if (claim.basis === "executive-privilege" || (claim.citation ?? "").toLocaleLowerCase().includes("executive privilege")) {
    return {
      code: "executive-privilege-not-a-florida-exemption",
      explanation: "Executive privilege is not an exemption from article I, section 24 or Chapter 119. An exemption must be created by law and applied only to the portion the statute covers.",
      citations: [art, particularity]
    };
  }
  if (claim.basis === "marsy-law-names") {
    return {
      code: "marsy-law-name-not-categorical",
      explanation: "City of Tallahassee v. Florida Police Benevolent Ass'n, No. SC2021-0651 (Fla. Nov. 30, 2023), holds that Marsy's Law does not give any victim a categorical right to withhold a name. A name redaction still needs a specific statutory citation and a particular explanation. The constitutional text is not a blanket public-records exemption.",
      citations: [cite("City of Tallahassee v. Florida Police Benevolent Ass'n, No. SC2021-0651 (Fla. Nov. 30, 2023)", "Marsy's Law does not categorically withhold names", marsy), particularity]
    };
  }
  if (claim.basis === "litigation-work-product") {
    const missingParties = claim.partiesIdentified === false;
    const over = claim.litigationConcluded === true;
    return {
      code: over ? "work-product-outlasted-litigation" : missingParties ? "work-product-parties-not-identified" : "work-product-needs-elements",
      explanation: "Section 119.071(1)(d) covers a record prepared by or at the direction of an agency attorney that reflects a mental impression, conclusion, strategy, or legal theory and was prepared exclusively for litigation or in anticipation of imminent litigation, and only until that litigation ends. When asserting it, the agency shall identify the potential parties. A claim that names no parties, or that continues after the case has ended, does not meet the statute.",
      citations: [cite("Fla. Stat. § 119.071(1)(d)", "Litigation work product", url("119.071")), particularity]
    };
  }
  if (claim.basis === "criminal-investigative") {
    return {
      code: "criminal-investigative-overbroad",
      explanation: "Section 119.071(2)(c) exempts active criminal intelligence and active criminal investigative information. Section 119.011(3) excludes the time, date, location, and nature of a reported crime, the name of a person arrested, and the crime charged. A blanket closure, or a claim that never says the investigation is still active, is broader than the exemption.",
      citations: [cite("Fla. Stat. § 119.071(2)(c)", "Active criminal investigative information", url("119.071")), cite("Fla. Stat. § 119.011(3)", "What investigative information does not include", url("119.011"))]
    };
  }
  if (claim.basis === "personnel-address") {
    return {
      code: claim.blanketRecord ? "address-exemption-blanket" : "address-exemption-needs-covered-person",
      explanation: "Section 119.071(4)(d) exempts home addresses and specified family data of listed personnel. It does not withhold an entire record, an office address, or the address of a person the statute does not list.",
      citations: [cite("Fla. Stat. § 119.071(4)(d)", "Home-address exemptions", url("119.071")), particularity]
    };
  }
  if (claim.basis === "trade-secret") {
    return {
      code: claim.tradeSecretDescribed ? "trade-secret-needs-statutory-fit" : "trade-secret-unsubstantiated",
      explanation: "A trade-secret claim has to identify information that meets the statutory definition the agency relies on. A stamp on the price or scope of a public contract, with no description of a trade secret, is not a basis under § 119.07(1)(e).",
      citations: [particularity]
    };
  }
  if (claim.basis === "body-camera") {
    const outside = claim.bodyCameraSetting === "public-street" || claim.blanketRecord || claim.bodyCameraSetting === "unspecified";
    return {
      code: outside ? "body-camera-exemption-misapplied" : "body-camera-portion-only",
      explanation: "Section 119.071(2)(l) makes a body-camera recording confidential only for the portion taken inside a private residence, inside a facility that offers health care, mental health care, or social services, or in a place a reasonable person would expect to be private. A street encounter, or a refusal of the entire recording without that setting, is not the exemption.",
      citations: [cite("Fla. Stat. § 119.071(2)(l)", "Body-camera recordings", url("119.071")), particularity]
    };
  }
  return {
    code: claim.citation ? "exemption-needs-particularity" : "exemption-missing-citation",
    explanation: claim.citation
      ? "The citation has to be tied to the withheld words, with the rest of the record produced."
      : "Section 119.07(1)(e) requires the statutory citation. None is stated.",
    citations: [particularity, art]
  };
}

export function floridaEnforcement(corpus: InvestigativeCorpus, access: AccessAudit, posture: NegotiationPosture): EnforcementPackage {
  const posting = corpus.agency.custodianPosting ?? "unknown";
  const notice = draft({
    draftId: "draft_florida_notice",
    title: "Five-business-day custodian notice",
    addressee: corpus.agency.custodianOffice ?? `Custodian of public records, ${corpus.agency.name}`,
    body: [
      "Draft notice for human review. Not sent. Not filed.",
      `This writing would identify the public-records request to the custodian at least five business days before any civil action, as § 119.12(1)(b) requires when the custodian's contact information is posted.`,
      posting === "not-posted"
        ? "The file is marked that the contact information is not posted in the primary administrative building and on the website. Section 119.12(2) can excuse the notice in that case. Confirm the posting in person before relying on that excuse."
        : "The posting status is not a reason to skip the notice. If it is unknown, give the five-business-day notice anyway.",
      "Section 119.12(3) lets the court refuse fees and award the agency its fees if the request or the suit was for an improper purpose, meaning primarily to cause a violation or for a frivolous purpose. That question is unanswered here. Do not file while it is unanswered.",
      "Chapter 119 has no administrative appeal to the head of the agency. This notice is not an appeal.",
      "Cestus will not send this notice or file a case."
    ].join("\n\n"),
    citations: [cite("Fla. Stat. § 119.12", "Notice, posting, and improper purpose", url("119.12")), cite("Fla. Stat. § 119.11", "Accelerated hearing", url("119.11"))],
    evidenceIds: corpus.evidence.slice(0, 4).map((item) => item.evidenceId),
    contentHashes: corpus.evidence.slice(0, 4).map((item) => item.contentHash),
    eventIds: [...new Set(corpus.evidence.slice(0, 4).flatMap((item) => item.eventIds))]
  });
  const options: EnforcementPackage["options"][number][] = [
    {
      kind: "fee-and-particularity-challenge",
      title: "Itemized fee challenge, format pivot, and particularity demand",
      explanation: "The first response is a human-sent writing: itemize the quote, pivot to a header log or a native table, and demand a particular statutory basis for any withholding.",
      citations: [cite("Fla. Stat. § 119.07(4) and (1)(f)", "Fees and particularity", url("119.07"))],
      draft: floridaRequestDraft(corpus, corpus.feeQuote?.format === "email-body-review" ? "two-stage-header-log" : "native-trough"),
      status: "draft-for-human-review",
      externalEffect: "none"
    },
    {
      kind: "attorney-general-mediation",
      title: "Attorney General public-records mediation",
      explanation: "Section 16.60 creates a voluntary mediation program in the Attorney General's office. It is not an administrative appeal, and submitting a dispute is a human decision. Decisionmaking authority stays with the parties.",
      citations: [cite("Fla. Stat. § 16.60", "Public records mediation", url("16.60"))],
      draft: null,
      status: "draft-for-human-review",
      externalEffect: "none"
    },
    {
      kind: "presuit-notice",
      title: "Pre-suit dossier and five-business-day notice",
      explanation: access.impasse
        ? "The file is far enough along to prepare a notice. The notice is not sent from this brief."
        : "Prepare the notice so it can be sent by a person if the dispute does not move. It is not sent from this brief.",
      citations: notice.citations,
      draft: notice,
      status: "draft-for-human-review",
      externalEffect: "none"
    }
  ];
  if (posture.patterns.includes("contractor-deflection") || corpus.evidence.some((item) => item.heldBy === "private-contractor")) {
    options.push({
      kind: "contractor-notice",
      title: "Eight-business-day notice before an action against the contractor",
      explanation: "The request itself still goes to the public custodian, who must immediately notify the contractor under § 119.0701(3). The eight-business-day period is the written notice to the agency and the contractor before a civil action against the contractor under § 119.0701(4). It is not the deadline for the first response. This notice is not sent from this brief.",
      citations: [cite("Fla. Stat. § 119.0701(3), (4)", "Contractor production and pre-suit notice", url("119.0701"))],
      draft: null,
      status: "draft-for-human-review",
      externalEffect: "none"
    });
  }
  return {
    regimeId: "florida-public-records",
    options,
    improperPurposeCheck: "unanswered",
    filingBlocked: true,
    goodFaith: assessFloridaGoodFaith(corpus, posture)
  };
}

const gotchaLanguage = /\b(?:gotcha|we will sue|immediately sue|refuse to narrow|trap the agency)\b/i;

export function assessFloridaGoodFaith(
  corpus: InvestigativeCorpus,
  posture: NegotiationPosture
): { reasonableOfferRecorded: boolean; gotchaLanguage: boolean } {
  const reasonableOfferRecorded = posture.rounds.some((round) =>
    round.posture === "format-pivot" || (round.posture === "narrowing-offer" && (round.dropsRecordCodes?.length ?? 0) === 0)
  );
  const drafts = [
    ...corpus.evidence.map((item) => item.summary),
    ...posture.rounds.map((round) => round.summary)
  ];
  return { reasonableOfferRecorded, gotchaLanguage: drafts.some((text) => gotchaLanguage.test(text)) };
}

export function floridaOversight(corpus: InvestigativeCorpus, posture: NegotiationPosture): OversightMemo {
  const offices = floridaOffices(corpus);
  return {
    regimeId: "florida-public-records",
    narrative: offices.map((item) => `${item.office}: ${item.limit}`).join(" "),
    obstructionTimeline: posture.rounds.map((round) => ({ occurredOn: round.occurredOn, summary: round.summary, evidenceIds: round.evidenceIds })),
    offices,
    referrals: [
      { name: "First Amendment Foundation", role: "Nongovernmental open-government resource. A person may consult it. The agent does not.", authority: "none", contactByAgent: false, url: "https://www.floridafaf.org/" },
      { name: "Florida Center for Government Accountability (FLCGA)", role: "Nongovernmental public-access resource. A person may consult it. The agent does not file a tip or a request through it.", authority: "none", contactByAgent: false, url: "https://flcga.org/" }
    ]
  };
}

function floridaOffices(corpus: InvestigativeCorpus) {
  const name = corpus.agency.name;
  const custodian = corpus.agency.custodianOffice ?? `Custodian of public records for ${name}`;
  const shared = [
    office(custodian, "The officer charged with the records office under § 119.011(5).", "The custodian produces or withholds records. Oversight offices do not replace that duty.", `Draft note for human review to the custodian of ${name}. Not sent.`),
    office("State Attorney for the judicial circuit", "A knowing violation of Chapter 119 can be a criminal matter under § 119.10.", "A State Attorney does not issue a public-records production order. A criminal referral is a separate human decision.", "Draft referral context only. Not sent.")
  ];
  if (corpus.agency.kind === "florida-sheriff") {
    return [
      office("Sheriff, as an independently elected constitutional officer", "The sheriff is the records custodian for the sheriff's office.", "The sheriff remains the custodian. Removal of the sheriff is outside the board of county commissioners' authority.", "Draft note for human review to the sheriff's public-records custodian. Not sent."),
      office("Board of county commissioners", "The board appropriates the sheriff's budget.", "Budget hearings are a funding forum. The board does not supervise the sheriff's records responses and it does not remove the sheriff.", "Draft note for human review, limited to the budget hearing and the cost of the quote. It does not ask the board to direct or replace the sheriff. Not sent."),
      ...shared.slice(1)
    ];
  }
  if (corpus.agency.kind === "florida-county-department") {
    return [
      office("Board of county commissioners", "The board funds and supervises county departments it controls.", "That supervision does not extend to the sheriff, clerk, tax collector, property appraiser, or supervisor of elections.", `Draft note for human review to the board that controls ${name}. Not sent.`),
      ...shared
    ];
  }
  if (corpus.agency.kind === "florida-municipality") {
    return [
      office("City commission or council", "The governing body of the city.", "Charter officers and the manager follow the city charter. The city commission does not supervise a county constitutional officer.", "Draft note for human review to the city commission. Not sent."),
      office("City manager", "The manager supervises city departments where the charter so provides.", "The manager is not a substitute custodian unless designated.", "Draft note for human review to the city manager. Not sent."),
      ...shared
    ];
  }
  if (corpus.agency.kind === "florida-school-board") {
    return [office("School board", "The board governs the school district.", "The board's authority is the district, not a county constitutional officer.", "Draft note for human review to the school board. Not sent."), ...shared];
  }
  if (corpus.agency.kind === "florida-state-agency") {
    return [
      office("Agency inspector general", "Section 20.055 inspectors general audit and investigate the state agency.", "An inspector general does not replace a Chapter 119 lawsuit.", "Draft note for human review to the agency inspector general. Not sent."),
      office("Chief Inspector General", "The Chief Inspector General oversees executive-branch inspectors general.", "The office does not supervise sheriffs or cities.", "Draft note for human review. Not sent."),
      office("House and Senate committees of jurisdiction", "Legislative oversight of the state agency.", "Name the committee from the agency's statute. Do not invent a legislator's name.", "Draft chronology for human review. Not sent."),
      ...shared
    ];
  }
  const title = corpus.agency.kind.replace("florida-", "").replaceAll("-", " ");
  return [
    office(`${title} , independently elected constitutional officer`, "This officer is the records custodian for that office.", "The board of county commissioners appropriates a budget and does not direct this office or remove this officer.", "Draft note for human review to the officer's custodian. Not sent."),
    office("Board of county commissioners", "Budget appropriation only.", "Budget hearings are a funding forum. They are not operational control.", "Draft budget note for human review. Not sent."),
    ...shared.slice(1)
  ];
}

function office(name: string, authority: string, limit: string, outreach: string) {
  return { office: name, authority, limit, draftOutreach: outreach, status: "draft-for-human-review" as const, externalEffect: "none" as const };
}

export function annotateFloridaGaps(corpus: InvestigativeCorpus, gaps: readonly StructuralGap[]): AnnotatedGap[] {
  const annotated = gaps.map((gap) => annotateOne(corpus, gap));
  const device = corpus.evidence.find((item) => item.recordClass === "text-message" && item.device === "personal-phone" && item.agencyClaimedNotPublic);
  if (device || corpus.correspondence.some((round) => round.posture === "device-denial")) {
    const items = corpus.evidence.filter((item) => item.recordClass === "text-message" || item.officialBusiness);
    const evidence = items.length > 0 ? items : corpus.evidence.slice(0, 1);
    annotated.push(annotateOne(corpus, {
      id: "gap_private_device",
      code: "private-device-official-business",
      hypothesis: "Messages made or received in connection with official business can be public records even when they are on a personal phone, personal email, SMS, WhatsApp, or Signal. O'Boyle v. Town of Gulf Stream, 257 So. 3d 1036 (Fla. 4th DCA 2018), holds that an elected official's use of a private phone to conduct public business can create a public record. City of Sunny Isles Beach v. Gatto, 3D21-1003 (Fla. 3d DCA Mar. 30, 2022), holds the other half of the line: messages that do not transact official business, such as personal texts with a spouse, are not public records.",
      confirmingChanges: "Official-business messages identify the instruction, the vendor, or the vote that the agency system does not contain.",
      falsifyingChanges: "An in-camera review shows the messages do not transact official business.",
      custodianHint: corpus.agency.custodianOffice ?? "The public records custodian, who must ask the official for official-business messages",
      recordSystem: "official-business messages on the named device, retained under General Records Schedule GS1-SL according to the record series they document",
      sensitivity: "unstructured-high-exemption",
      evidenceIds: evidence.map((item) => item.evidenceId),
      eventIds: [...new Set(evidence.flatMap((item) => item.eventIds))],
      contentHashes: evidence.map((item) => item.contentHash),
      sourceSummaries: evidence.map((item) => item.summary)
    }));
  }
  if (corpus.correspondence.some((round) => round.posture === "contractor-deflection") || corpus.evidence.some((item) => item.heldBy === "private-contractor")) {
    const evidence = corpus.evidence.filter((item) => item.heldBy === "private-contractor" || item.recordClass === "contractor-record");
    const items = evidence.length > 0 ? evidence : corpus.evidence.slice(0, 1);
    const contractor = items.find((item) => item.contractorName)?.contractorName ?? "the service contractor";
    annotated.push(annotateOne(corpus, {
      id: "gap_contractor",
      code: "contractor-shell",
      hypothesis: `${contractor} is performing a service for the agency. Records made in connection with that service are requested from the public custodian. If the agency does not have them, § 119.0701(3) requires the agency to notify the contractor immediately. The requester does not start with a private company and does not lose the request because a detention or IT vendor holds the server.`,
      confirmingChanges: "The contractor's copy of the record shows the same official act the agency could not find in its own files.",
      falsifyingChanges: "The custodian produces the record from the agency's own files, or certifies that the vendor is not acting on the agency's behalf.",
      custodianHint: corpus.agency.custodianOffice ?? "Public custodian",
      recordSystem: "contract file and the vendor records the custodian must request",
      sensitivity: "unknown",
      evidenceIds: items.map((item) => item.evidenceId),
      eventIds: [...new Set(items.flatMap((item) => item.eventIds))],
      contentHashes: items.map((item) => item.contentHash),
      sourceSummaries: items.map((item) => item.summary)
    }));
  }
  return annotated;
}

function annotateOne(corpus: InvestigativeCorpus, gap: StructuralGap): AnnotatedGap {
  const sunshine = gap.code === "meeting-without-minutes" || gap.code === "agenda-without-packet";
  const citations = sunshine
    ? [cite("Fla. Stat. § 286.011(1), (2)", "Notice, open meeting, and minutes", url("286.011")), cite("Art. I, § 24(b), Fla. Const.", "Open meetings", constitution)]
    : [cite("Fla. Stat. § 119.011(12)", "Public record definition", url("119.011"))];
  if (gap.code === "private-device-official-business") {
    citations.push(
      cite("O'Boyle v. Town of Gulf Stream, 257 So. 3d 1036 (Fla. 4th DCA 2018)", "Private phone, official business", oboyle),
      cite("City of Sunny Isles Beach v. Gatto, 3D21-1003 (Fla. 3d DCA Mar. 30, 2022)", "Personal messages are not public records", gatto),
      cite("General Records Schedule GS1-SL", "Retention follows the record series", schedule)
    );
  }
  if (gap.code === "contractor-shell") {
    citations.push(cite("Fla. Stat. § 119.0701(3)", "Request the public agency", url("119.0701")));
  }
  const body = [
    "Draft for human review. Not sent.",
    `Custodian of public records, ${corpus.agency.name}:`,
    gap.hypothesis,
    `Please produce the ${gap.recordSystem}. Custodian: ${gap.custodianHint}.`,
    `If the record exists, ${gap.confirmingChanges} If it does not, ${gap.falsifyingChanges}`,
    gap.code === "email-without-header-log"
      ? "Please start with the header and metadata log, not a bulk export of message bodies. Bodies can be requested or inspected after the log is reviewed locally."
      : "A native electronic copy of this identified series, with exempt fields removed, is requested.",
    "Cestus will not send this request."
  ].join("\n\n");
  return {
    ...gap,
    citations,
    researchActions: [
      `Ask ${gap.custodianHint} for the ${gap.recordSystem}.`,
      "Bind the draft to the evidence already in the file and do not send it from this screen.",
      "Use the production to confirm or falsify the hypothesis before widening the request."
    ],
    drafts: [draft({
      draftId: `draft_${gap.id}`,
      title: `Chapter 119 draft: ${gap.code}`,
      addressee: corpus.agency.custodianOffice ?? `Custodian of public records, ${corpus.agency.name}`,
      body,
      citations,
      evidenceIds: gap.evidenceIds,
      contentHashes: gap.contentHashes,
      eventIds: gap.eventIds
    })]
  };
}

function hashesFor(corpus: InvestigativeCorpus, ids: readonly string[]): string[] {
  return ids.flatMap((id) => corpus.evidence.filter((item) => item.evidenceId === id).map((item) => item.contentHash));
}

function eventsFor(corpus: InvestigativeCorpus, ids: readonly string[]): string[] {
  return [...new Set(ids.flatMap((id) => corpus.evidence.filter((item) => item.evidenceId === id).flatMap((item) => item.eventIds)))];
}
