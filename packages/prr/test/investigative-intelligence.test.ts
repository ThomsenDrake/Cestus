import { describe, expect, it } from "vitest";
import { buildJurisdictionPackSummaryContextPack } from "../../agent/src/prr-context-packs.js";
import { prepareInvestigativeBrief, withInvestigativeRegime } from "../src/investigative-brief.js";
import type { InvestigativeCorpus } from "../src/investigative-types.js";
import { floridaPublicRecordsPack, usFederalFoiaPack } from "../src/jurisdiction-packs.js";
import type { FeeAudit, ProductionStrategy, ReviewDraft } from "../src/investigative-types.js";

const hash = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}` as `sha256:${string}`;

function evidence(n: number, patch: Partial<InvestigativeCorpus["evidence"][number]>): InvestigativeCorpus["evidence"][number] {
  return {
    evidenceId: `ev_item_${n}`,
    eventIds: [`evt_item_${n}`],
    contentHash: hash(n),
    recordClass: "other",
    summary: "Source record.",
    entities: [],
    ...patch
  };
}

function base(patch: Partial<InvestigativeCorpus> & Pick<InvestigativeCorpus, "jurisdictionId" | "agency">): InvestigativeCorpus {
  return {
    investigationId: "case_strategy",
    asOf: "2026-03-02",
    evidence: [],
    timeline: [],
    contradictions: [],
    graph: [],
    correspondence: [],
    ...patch
  };
}

function textOf(brief: ReturnType<typeof prepareInvestigativeBrief>): string {
  return JSON.stringify(brief);
}

describe("federal FOIA investigative strategy", () => {
  it("audits a news-media IT-review quote without a dollar threshold and asks for a native file", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [evidence(1, { recordClass: "email", summary: "Mailbox of the contracting officer.", entities: ["Northline Systems"] })],
      feeQuote: {
        amountCents: 2_480_000,
        requesterCategory: "news-media",
        claimedReviewHours: 400,
        hourlyRateCents: 6200,
        rateRole: "it",
        format: "email-body-review",
        itemized: true,
        evidenceIds: ["ev_item_1"]
      },
      correspondence: [{
        roundId: "round_fee",
        direction: "inbound",
        occurredOn: "2026-02-02",
        posture: "fee-quote",
        summary: "The agency quoted information-technology review of the mailbox.",
        evidenceIds: ["ev_item_1"],
        feeCents: 2_480_000
      }, {
        roundId: "round_pivot",
        direction: "outbound",
        occurredOn: "2026-02-10",
        posture: "format-pivot",
        summary: "The requester asked for a native mailbox export.",
        evidenceIds: ["ev_item_1"]
      }, {
        roundId: "round_same",
        direction: "inbound",
        occurredOn: "2026-02-20",
        posture: "fee-quote",
        summary: "The agency repeated the same review quote.",
        evidenceIds: ["ev_item_1"],
        feeCents: 2_480_000
      }]
    }));
    expect(brief.feeAudit?.dollarThresholdUsed).toBe(false);
    expect(brief.feeAudit?.exceedsStatutoryAuthority).toBe(true);
    expect(brief.feeAudit?.findings.map((finding) => finding.code)).toContain("search-or-review-barred");
    expect(brief.production.drafts.some((item) => item.body.length > 500 && item.body.includes("public-interest"))).toBe(true);
    expect(brief.plan.steps.length).toBeGreaterThan(1);
    expect(brief.rulebook.provisions.map((item) => item.topic)).toEqual(expect.arrayContaining(["deadline", "tolling", "fee", "waiver", "appeal", "enforcement"]));
    expect(textOf(brief)).not.toMatch(/119\.12|16\.60|286\.011|Chapter 119|no fixed statutory/);
    expect(brief.gates.prrSend.status).toBe("blocked");
    expect(brief.gates.legalEscalationReady).toBe(false);
  });

  it("keeps a missing voucher in the request when a narrowing would drop it", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [
        evidence(2, { recordClass: "payment", summary: "Check 4419 to Northline Systems for $186,000.", entities: ["Northline Systems"], amountCents: 18_600_000, identifier: "4419" }),
        evidence(3, { recordClass: "meeting", summary: "Scope review with Northline Systems.", entities: ["Northline Systems"] }),
        evidence(4, { recordClass: "award", summary: "Emergency professional services award with the vendor unnamed in the minutes.", entities: ["Northline Systems"] })
      ],
      correspondence: [{
        roundId: "round_narrow",
        direction: "inbound",
        occurredOn: "2026-02-11",
        posture: "narrowing-offer",
        summary: "The agency offered to search one keyword and drop the procurement file.",
        evidenceIds: ["ev_item_2"],
        dropsRecordCodes: ["payment-without-instrument"]
      }]
    }));
    expect(brief.gaps.some((item) => item.code === "payment-without-instrument")).toBe(false);
    const minutesGap = brief.gaps.find((item) => item.evidenceIds.includes("ev_item_3"));
    expect(minutesGap?.hypothesis).toContain("ev_item_3");
    expect(minutesGap?.hypothesis.toLowerCase()).toContain("minutes");
    expect(minutesGap?.sourceSummaries.join(" ")).toContain("no minutes ref");
    expect(textOf(brief)).toContain("Check 4419");
    expect(brief.access.impasseReasons.join(" ")).toMatch(/narrowing/i);
  });

  it("treats silence past the 20-working-day clock as a statutory breach and offers an administrative appeal", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      asOf: "2026-03-02",
      evidence: [evidence(5, { recordClass: "correspondence", summary: "The request was delivered to the FOIA office.", entities: [] })],
      correspondence: [{
        roundId: "round_request",
        direction: "outbound",
        occurredOn: "2026-01-05",
        posture: "request",
        summary: "The request asked for the contracting officer's award file.",
        evidenceIds: ["ev_item_5"]
      }]
    }));
    expect(brief.access.statutoryDeadline.kind).toBe("working-days");
    if (brief.access.statutoryDeadline.kind === "working-days") {
      expect(brief.access.statutoryDeadline.days).toBe(20);
      expect(brief.access.statutoryDeadline.breached).toBe(true);
    }
    expect(brief.enforcement?.options.map((option) => option.kind)).toEqual(expect.arrayContaining(["administrative-appeal", "ogis-mediation"]));
    expect(brief.oversight?.offices.map((office) => office.office).join(" ")).toMatch(/inspector general/i);
    expect(brief.oversight?.offices.map((office) => office.office).join(" ")).toMatch(/Congressional committee/i);
  });

  it("rejects Exemption 5 for a factual invoice and reads a summary longer than 512 characters", () => {
    const summary = `Invoice ${"detail ".repeat(90)}`;
    expect(summary.length).toBeGreaterThan(512);
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [evidence(6, { recordClass: "invoice", summary, entities: ["Northline Systems"], amountCents: 18600000 })],
      exemptionClaims: [{
        claimId: "ex_invoice",
        basis: "deliberative-process",
        evidenceIds: ["ev_item_6"],
        blanketRecord: true
      }]
    }));
    expect(brief.exemptions[0]?.code).toBe("exemption-5-does-not-cover-factual-invoice");
    expect(textOf(brief)).toContain(summary);
    expect(brief.exemptions[0]?.particularityDemand?.externalEffect).toBe("none");
  });

  it("reads more than 16 evidence items and does not stop at one plan step", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: Array.from({ length: 20 }, (_, index) => evidence(20 + index, {
        recordClass: "payment",
        summary: `Payment to Vendor ${index}.`,
        entities: [`Vendor ${index}`],
        amountCents: 1000 + index
      }))
    }));
    expect(brief.examinedEvidenceCount).toBe(20);
    expect(brief.gaps.filter((gap) => gap.code === "payment-without-instrument" || gap.code === "meeting-without-minutes" || gap.code === "agenda-without-packet" || gap.code === "award-without-justification" || gap.code === "email-without-header-log" || gap.code === "amount-reconciliation")).toHaveLength(0);
    expect(brief.plan.steps.map((step) => step.id)).toEqual(expect.arrayContaining(["read-gaps", "cost-strategy", "negotiation-posture", "stop-before-send"]));
    expect("candidateId" in brief.plan).toBe(false);
  });

  it("charges commercial review and withholds review from the other category", () => {
    const shared = {
      amountCents: 12_000,
      claimedSearchHours: 4,
      claimedReviewHours: 3,
      claimedDuplicationPages: 150,
      itemized: true as const,
      evidenceIds: ["ev_item_1" as const]
    };
    const commercial = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [evidence(1, { recordClass: "invoice", summary: "Itemized invoice for a commercial use request.", entities: [] })],
      feeQuote: { ...shared, requesterCategory: "commercial" }
    }));
    const other = prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [evidence(1, { recordClass: "invoice", summary: "Itemized invoice for a requester in the other category.", entities: [] })],
      feeQuote: { ...shared, requesterCategory: "other" }
    }));
    const codes = (brief: ReturnType<typeof prepareInvestigativeBrief>) => brief.feeAudit?.findings.map((finding) => finding.code) ?? [];
    for (const code of ["review-fee-barred", "search-or-review-barred", "free-search-allowance", "free-duplication-allowance"]) {
      expect(codes(commercial)).not.toContain(code);
    }
    expect(codes(other)).toEqual(expect.arrayContaining(["review-fee-barred", "free-search-allowance", "free-duplication-allowance"]));
    expect(codes(other)).not.toContain("search-or-review-barred");
    expect(textOf(commercial)).not.toMatch(/119\.12/);
    expect(textOf(other)).not.toMatch(/119\.12/);
  });

  it("keeps noncommercial search past two hours and duplication past 100 pages as the billable remainder", () => {
    const quote = (searchHours: number, pages: number) => prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [evidence(8, { recordClass: "ledger", summary: "Itemized search and duplication quote.", entities: [] })],
      feeQuote: {
        amountCents: 4_000,
        requesterCategory: "other",
        claimedSearchHours: searchHours,
        claimedDuplicationPages: pages,
        itemized: true,
        evidenceIds: ["ev_item_8"]
      }
    }));
    const within = quote(2, 100).feeAudit?.findings.map((finding) => finding.code) ?? [];
    const over = quote(3, 101);
    const overCodes = over.feeAudit?.findings.map((finding) => finding.code) ?? [];
    expect(within).not.toContain("free-search-allowance");
    expect(within).not.toContain("free-duplication-allowance");
    expect(overCodes).toEqual(expect.arrayContaining(["free-search-allowance", "free-duplication-allowance"]));
    expect(over.feeAudit?.findings.find((finding) => finding.code === "free-search-allowance")?.explanation).toMatch(/first two hours/);
    expect(over.feeAudit?.findings.find((finding) => finding.code === "free-duplication-allowance")?.explanation).toMatch(/first 100 pages/);
    expect(over.feeAudit?.findings.find((finding) => finding.code === "free-search-allowance")?.citation).toMatch(/552\(a\)\(4\)\(A\)\(iv\)/);
  });
});

describe("Florida public-records strategy", () => {
  it("answers an $18,000 counsel-rate quote with a header log rather than a larger body dump", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department", custodianOffice: "County records custodian" },
      evidence: [evidence(40, { recordClass: "email", summary: "The quote covers the county manager's mailbox.", entities: ["Harborlight"] })],
      feeQuote: {
        amountCents: 1_800_000,
        requesterCategory: "other",
        claimedReviewHours: 120,
        hourlyRateCents: 15_000,
        rateRole: "general-counsel",
        format: "email-body-review",
        emailsReviewed: 6000,
        extensiveUseAsserted: true,
        itemized: true,
        recordSensitivity: "unstructured-high-exemption",
        evidenceIds: ["ev_item_40"]
      }
    }));
    expect(brief.feeAudit?.findings.map((finding) => finding.code)).toEqual(expect.arrayContaining([
      "counsel-rate-for-clerical-screening",
      "slow-review-throughput"
    ]));
    expect(brief.feeAudit?.dollarThresholdUsed).toBe(false);
    expect(brief.production.drafts[0]?.body.length).toBeGreaterThan(500);
    expect(textOf(brief)).not.toMatch(/5 U\.S\.C|OGIS/);
    expect(brief.enforcement?.options.map((option) => option.kind) ?? []).not.toContain("administrative-appeal");
  });

  it("records a reasonable format offer and flags gotcha phrasing", () => {
    const offered = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department" },
      evidence: [evidence(80, { recordClass: "correspondence", summary: "The requester offered to inspect a shorter date range of the same series.", entities: [] })],
      correspondence: [
        {
          roundId: "round_offer",
          direction: "outbound",
          occurredOn: "2026-02-02",
          posture: "format-pivot",
          summary: "The requester offered to inspect a shorter date range of the same series.",
          evidenceIds: ["ev_item_80"]
        },
        {
          roundId: "round_refuse",
          direction: "inbound",
          occurredOn: "2026-02-12",
          posture: "refusal",
          summary: "The agency refused to move.",
          evidenceIds: ["ev_item_80"]
        }
      ]
    }));
    const hostile = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department" },
      evidence: [evidence(81, { recordClass: "correspondence", summary: "The follow-up said we will sue.", entities: [] })],
      correspondence: [{
        roundId: "round_gotcha",
        direction: "inbound",
        occurredOn: "2026-02-12",
        posture: "refusal",
        summary: "This is a gotcha and we will sue.",
        evidenceIds: ["ev_item_81"]
      }]
    }));
    expect(offered.enforcement?.goodFaith.reasonableOfferRecorded).toBe(true);
    expect(offered.enforcement?.goodFaith.gotchaLanguage).toBe(false);
    expect(offered.enforcement?.filingBlocked).toBe(true);
    expect(hostile.enforcement?.goodFaith.reasonableOfferRecorded).toBe(false);
    expect(hostile.enforcement?.goodFaith.gotchaLanguage).toBe(true);
  });

  it("flags identification, purpose, and portal-account demands and still advises a written trail", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department" },
      evidence: [evidence(41, { recordClass: "correspondence", summary: "The portal page requires an account before the form will submit.", entities: [] })],
      correspondence: [{
        roundId: "round_gate",
        direction: "inbound",
        occurredOn: "2026-02-02",
        posture: "precondition",
        summary: "The agency demanded photo identification, a statement of purpose, and a GovQA account.",
        evidenceIds: ["ev_item_41"],
        demands: ["identification", "purpose", "portal-account"]
      }]
    }));
    expect(brief.access.preconditionFindings.map((finding) => finding.demand)).toEqual(["identification", "purpose", "portal-account"]);
    expect(brief.access.statutoryDeadline.kind).toBe("none");
    expect(textOf(brief)).toMatch(/119\.12/);
    expect(textOf(brief)).not.toMatch(/statutory response deadline of \d+ days/i);
  });

  it("describes 45 days of vague delays without inventing a response-day deadline", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department" },
      asOf: "2026-02-20",
      evidence: [evidence(42, { recordClass: "correspondence", summary: "The request asked for one identified contract.", entities: ["Harborlight"], identifier: "C-19" })],
      correspondence: [
        { roundId: "round_sent", direction: "outbound", occurredOn: "2026-01-01", posture: "request", summary: "Request for contract C-19.", evidenceIds: ["ev_item_42"] },
        { roundId: "round_delay_1", direction: "inbound", occurredOn: "2026-01-21", posture: "vague-delay", summary: "Still reviewing, need more time.", evidenceIds: ["ev_item_42"] },
        { roundId: "round_delay_2", direction: "inbound", occurredOn: "2026-02-10", posture: "vague-delay", summary: "Another rolling delay with no date.", evidenceIds: ["ev_item_42"] }
      ]
    }));
    expect(brief.access.statutoryDeadline).toEqual({
      kind: "none",
      reason: expect.stringMatching(/does not enact a universal response-day deadline/)
    });
    expect(brief.access.flags).toEqual(expect.arrayContaining(["extended-silence", "vague-rolling-delays", "no-acknowledgment"]));
    expect(brief.access.narrative).toMatch(/fixed statutory due date/);
  });

  it("requires parties for litigation work product and does not let it outlast the case", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department" },
      evidence: [evidence(47, { recordClass: "other", summary: "Counsel memo withheld as work product.", entities: [] })],
      exemptionClaims: [
        { claimId: "ex_work_parties", basis: "litigation-work-product", evidenceIds: ["ev_item_47"], blanketRecord: false, partiesIdentified: false },
        { claimId: "ex_work_ended", basis: "litigation-work-product", evidenceIds: ["ev_item_47"], blanketRecord: false, partiesIdentified: true, litigationConcluded: true }
      ]
    }));
    expect(brief.exemptions.map((finding) => finding.code)).toEqual([
      "work-product-parties-not-identified",
      "work-product-outlasted-litigation"
    ]);
    expect(brief.enforcement?.filingBlocked).toBe(true);
    expect(brief.enforcement?.improperPurposeCheck).toBe("unanswered");
  });

  it("rejects executive privilege and categorical Marsy's Law name withholding", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example Police Department", kind: "florida-municipality" },
      evidence: [evidence(43, { recordClass: "other", summary: "Incident report with officer names redacted under Marsy's Law and a second memo marked executive privilege.", entities: [] })],
      exemptionClaims: [
        { claimId: "ex_privilege", basis: "executive-privilege", evidenceIds: ["ev_item_43"], blanketRecord: true },
        { claimId: "ex_marsy", basis: "marsy-law-names", evidenceIds: ["ev_item_43"], blanketRecord: true }
      ]
    }));
    expect(brief.exemptions.map((finding) => finding.code)).toEqual([
      "executive-privilege-not-a-florida-exemption",
      "marsy-law-name-not-categorical"
    ]);
    expect(brief.exemptions.every((finding) => finding.particularityDemand?.body.includes("119.07(1)(f)"))).toBe(true);
  });

  it("keeps a contractor request with the public custodian and separates the eight-day notice", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County", kind: "florida-county-department", custodianOffice: "County records custodian" },
      evidence: [evidence(44, {
        recordClass: "contractor-record",
        summary: "Lockfield Detention stores the booking export on its own server.",
        entities: ["Lockfield Detention"],
        heldBy: "private-contractor",
        contractorName: "Lockfield Detention"
      })],
      correspondence: [{
        roundId: "round_vendor",
        direction: "inbound",
        occurredOn: "2026-02-04",
        posture: "contractor-deflection",
        summary: "The county said to ask the vendor.",
        evidenceIds: ["ev_item_44"]
      }]
    }));
    const gap = brief.gaps.find((item) => item.code === "contractor-shell");
    expect(gap?.drafts[0]?.addressee).toBe("County records custodian");
    expect(gap?.hypothesis).toMatch(/119\.0701\(3\)/);
    const notice = brief.enforcement?.options.find((option) => option.kind === "contractor-notice");
    expect(notice?.explanation).toMatch(/not the deadline for the first response/);
    expect(notice?.externalEffect).toBe("none");
  });

  it("treats official texts on a personal phone as a records question and stops at personal messages", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example City", kind: "florida-municipality" },
      evidence: [evidence(45, {
        recordClass: "text-message",
        summary: "A commissioner texted the vendor about the contract from a personal phone. The city says personal phones are not public records.",
        entities: ["Commissioner Hale"],
        device: "personal-phone",
        officialBusiness: true,
        agencyClaimedNotPublic: true
      })]
    }));
    const gap = brief.gaps.find((item) => item.code === "private-device-official-business");
    expect(gap?.hypothesis).toMatch(/O'Boyle/);
    expect(gap?.hypothesis).toMatch(/Gatto/);
    expect(gap?.hypothesis).toMatch(/do not transact official business/);
    expect(gap?.recordSystem).toMatch(/GS1-SL/);
  });

  it("uses budget oversight for a sheriff without treating the county commission as the sheriff's supervisor", () => {
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example County Sheriff", kind: "florida-sheriff", custodianOffice: "Sheriff's records custodian" },
      evidence: [evidence(46, { recordClass: "fee-quote", summary: "The sheriff refused to move off an inflated special service charge.", entities: [] })],
      feeQuote: {
        amountCents: 900_000,
        requesterCategory: "other",
        claimedReviewHours: 40,
        hourlyRateCents: 22_500,
        rateRole: "general-counsel",
        format: "email-body-review",
        emailsReviewed: 2000,
        extensiveUseAsserted: true,
        itemized: true,
        recordSensitivity: "unstructured-high-exemption",
        evidenceIds: ["ev_item_46"]
      },
      correspondence: [{
        roundId: "round_refuse",
        direction: "inbound",
        occurredOn: "2026-02-12",
        posture: "refusal",
        summary: "The sheriff's office refused to reduce or itemize the quote.",
        evidenceIds: ["ev_item_46"]
      }]
    }));
    const memo = brief.oversight?.narrative ?? "";
    expect(memo).toMatch(/independently elected constitutional officer/);
    expect(memo).toMatch(/does not supervise the sheriff's records responses/);
    expect(memo).toMatch(/does not remove the sheriff/);
    expect(memo).not.toMatch(/can (direct|fire) the sheriff/i);
    expect(brief.enforcement?.options.map((option) => option.kind)).toEqual(expect.arrayContaining([
      "attorney-general-mediation",
      "presuit-notice"
    ]));
    expect(brief.enforcement?.options.map((option) => option.kind)).not.toContain("administrative-appeal");
    expect(brief.enforcement?.filingBlocked).toBe(true);
    expect(brief.enforcement?.improperPurposeCheck).toBe("unanswered");
    expect(brief.gates.mediationFiling.status).toBe("blocked");
    expect(brief.gates.officialOutreach.status).toBe("blocked");
    expect(brief.oversight?.referrals.map((item) => item.name).join(" ")).toMatch(/First Amendment Foundation/);
    expect(brief.oversight?.referrals.every((item) => item.contactByAgent === false)).toBe(true);
  });
});

describe("regime boundaries", () => {
  it("fails closed for an unknown regime, a mismatched agency, and secret-bearing text", () => {
    expect(() => prepareInvestigativeBrief(base({
      jurisdictionId: "nowhere",
      agency: { name: "Nowhere", kind: "federal-agency" }
    }))).toThrow(/No statutory regime/);
    expect(() => prepareInvestigativeBrief(base({
      jurisdictionId: "florida-public-records",
      agency: { name: "Example Administration", kind: "federal-agency" }
    }))).toThrow(/does not match/);
    expect(() => prepareInvestigativeBrief(base({
      jurisdictionId: "us-federal-foia",
      agency: { name: "Example Administration", kind: "federal-agency" },
      evidence: [evidence(70, { summary: "authorization: super-secret-token" })]
    }))).toThrow(/secret/i);
  });

  it("adds a third regime without copying federal or Florida remedies", () => {
    const emptyDraft: ReviewDraft = {
      draftId: "draft_example",
      title: "Example draft",
      addressee: "Example clerk",
      body: "Example City copies are free. This draft is for a person to send.",
      citations: [{ citation: "Example Code 1-2", label: "Example copy fee", url: "https://example.com/code" }],
      evidenceIds: ["ev_item_71"],
      contentHashes: [hash(71)],
      eventIds: ["evt_item_71"],
      status: "draft-for-human-review",
      externalEffect: "none"
    };
    const fee: FeeAudit = {
      regimeId: "example-city",
      status: "within-authority",
      exceedsStatutoryAuthority: false,
      justifiedCeilingCents: 0,
      overchargeCents: null,
      findings: [],
      recommendation: "Example City does not charge.",
      dollarThresholdUsed: false
    };
    const production: ProductionStrategy = {
      rejected: [],
      rationale: "Example City allows inspection.",
      tradeoffs: "Inspection avoids a copy charge.",
      drafts: [emptyDraft]
    };
    const regimes = withInvestigativeRegime({
      rulebook: {
        id: "example-city",
        version: "1",
        jurisdiction: "Example City",
        statute: "Example Code 1",
        provisions: [{ id: "example-fee", topic: "fee", title: "Example copy fee", citation: "Example Code 1-2", url: "https://example.com/code", operative: "Copies are free." }]
      },
      agencyKinds: ["example-city"],
      handlers: {
        auditFee: () => fee,
        production: () => production,
        access: () => ({
          statutoryDeadline: { kind: "none", reason: "Example City publishes its own response rule." },
          flags: [],
          impasse: false,
          impasseReasons: [],
          preconditionFindings: [],
          keywordCounter: null,
          narrative: "Example City clock."
        }),
        exemptions: () => [],
        enforcement: () => ({ regimeId: "example-city", options: [], improperPurposeCheck: "not-applicable", filingBlocked: true, goodFaith: { reasonableOfferRecorded: false, gotchaLanguage: false } }),
        oversight: () => ({ regimeId: "example-city", offices: [], referrals: [], narrative: "Example City clerk.", obstructionTimeline: [] }),
        annotateGaps: (_corpus, gaps) => gaps.map((gap) => ({ ...gap, researchActions: [], drafts: [], citations: [] }))
      }
    });
    const brief = prepareInvestigativeBrief(base({
      jurisdictionId: "example-city",
      agency: { name: "Example City", kind: "example-city" },
      evidence: [evidence(71, { summary: "A city ledger." })]
    }), regimes);
    expect(brief.statute).toBe("Example Code 1");
    expect(textOf(brief)).not.toMatch(/5 U\.S\.C|119\.12|OGIS|Chapter 119/);
    expect(brief.gates.ledgerAppend).toBe(false);
  });

  it("fits both cited jurisdiction packs into the selected-request context budget", () => {
    for (const pack of [usFederalFoiaPack, floridaPublicRecordsPack]) {
      const resolved = buildJurisdictionPackSummaryContextPack({
        generatedAt: "2026-03-02T15:00:00.000Z",
        scope: { kind: "prr-request", id: "prr_req_selected" },
        selectedRequestEventId: "evt_prr_selected_created",
        selectedRequestJurisdictionPack: { name: pack.name, version: pack.version },
        jurisdictionPack: pack,
        jurisdictionArtifactHash: hash(90),
        projectionHighWaterMark: 3,
        sizeBudgetBytes: 16_384
      });
      expect(resolved.ref.sizeBytes).toBeLessThanOrEqual(16_384);
    }
    expect(usFederalFoiaPack.rules.map((rule) => rule.kind)).toEqual(expect.arrayContaining(["deadline", "fee", "exemption", "appeal", "enforcement"]));
    expect(floridaPublicRecordsPack.rules.map((rule) => rule.kind)).toEqual(expect.arrayContaining(["deadline", "fee", "exemption", "appeal", "enforcement"]));
    expect(floridaPublicRecordsPack.agentGuidance).toContain("not a fixed statutory response-day deadline");
  });
});
