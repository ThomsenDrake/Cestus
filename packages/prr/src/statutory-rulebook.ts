export interface StatutoryProvision {
  readonly id: string;
  readonly topic: "deadline" | "tolling" | "fee" | "waiver" | "electronic-production" | "exemption" | "appeal" | "enforcement" | "oversight" | "sunshine" | "contractor" | "private-device";
  readonly title: string;
  readonly citation: string;
  readonly url: string;
  readonly operative: string;
}

export interface StatutoryRulebook {
  readonly id: string;
  readonly version: string;
  readonly jurisdiction: string;
  readonly statute: string;
  readonly provisions: readonly StatutoryProvision[];
}

const foiaUrl = "https://www.justice.gov/oip/freedom-information-act-5-usc-552";
const ogisUrl = "https://www.archives.gov/ogis";

export const usFederalFoiaRulebook: StatutoryRulebook = {
  id: "us-federal-foia",
  version: "1",
  jurisdiction: "US Federal",
  statute: "5 U.S.C. § 552",
  provisions: [
    {
      id: "foia-determination-20-working-days",
      topic: "deadline",
      title: "20 working days to determine",
      citation: "5 U.S.C. § 552(a)(6)(A)(i)",
      url: foiaUrl,
      operative: "The agency determines whether to comply within 20 working days after receipt, excluding Saturdays, Sundays, and legal public holidays, and notifies the requester of the right to appeal an adverse determination."
    },
    {
      id: "foia-tolling",
      topic: "tolling",
      title: "Limited tolling and unusual circumstances",
      citation: "5 U.S.C. § 552(a)(6)(A) and § 552(a)(6)(B)",
      url: foiaUrl,
      operative: "The 20-day clock is tolled only while the agency awaits one reasonable clarification, or while fee issues are clarified. Unusual circumstances allow one written extension of no more than 10 working days, with a chance to narrow the request or agree to an alternative timetable, and notice of OGIS."
    },
    {
      id: "foia-fee-categories",
      topic: "fee",
      title: "Search, review, and duplication by requester category",
      citation: "5 U.S.C. § 552(a)(4)(A)(ii)",
      url: foiaUrl,
      operative: "Commercial use pays reasonable standard charges for search, duplication, and review. A news-media requester, or an educational or noncommercial scientific institution, pays duplication only. Every other requester pays search and duplication, not review."
    },
    {
      id: "foia-direct-costs-and-free-allowance",
      topic: "fee",
      title: "Direct costs, free allowance, and advance payment",
      citation: "5 U.S.C. § 552(a)(4)(A)(iv) and (v)",
      url: foiaUrl,
      operative: "Fees recover only direct costs. Review excludes resolving issues of law or policy. Except for commercial use, the first two hours of search and the first 100 pages of duplication are free. Advance payment is unavailable unless the requester has failed to pay before or the fee will exceed $250."
    },
    {
      id: "foia-public-interest-waiver",
      topic: "waiver",
      title: "Public-interest fee waiver",
      citation: "5 U.S.C. § 552(a)(4)(A)(iii)",
      url: foiaUrl,
      operative: "Fees are waived or reduced when disclosure is in the public interest because it is likely to contribute significantly to public understanding of government operations or activities and is not primarily in the requester's commercial interest."
    },
    {
      id: "foia-missed-deadline-fee-bar",
      topic: "fee",
      title: "Missed deadline bars search fees",
      citation: "5 U.S.C. § 552(a)(4)(A)(viii)",
      url: foiaUrl,
      operative: "If the agency misses a paragraph (6) time limit and unusual or exceptional circumstances do not apply, it assesses no search fees, and no duplication fees for a news-media, educational, or noncommercial scientific requester."
    },
    {
      id: "foia-native-format",
      topic: "electronic-production",
      title: "Requested form or format",
      citation: "5 U.S.C. § 552(a)(3)(B) and (C)",
      url: foiaUrl,
      operative: "The agency provides the record in any requested form or format that is readily reproducible and makes reasonable efforts to search electronic records."
    },
    {
      id: "foia-foreseeable-harm",
      topic: "exemption",
      title: "Foreseeable harm and segregability",
      citation: "5 U.S.C. § 552(a)(8) and § 552(b)(5)",
      url: foiaUrl,
      operative: "The agency withholds only when it reasonably foresees harm to an exemption interest or disclosure is prohibited by law, and it segregates nonexempt material. Exemption 5 does not cover purely factual records such as an invoice, and the deliberative-process privilege does not apply to records created 25 years or more before the request."
    },
    {
      id: "foia-administrative-appeal",
      topic: "appeal",
      title: "Administrative appeal and OGIS",
      citation: "5 U.S.C. § 552(a)(6)(A)(i)(III)",
      url: foiaUrl,
      operative: "The requester may appeal an adverse determination to the head of the agency within a period of not less than 90 days, and may seek dispute resolution from the FOIA Public Liaison or the Office of Government Information Services."
    },
    {
      id: "foia-judicial-review",
      topic: "enforcement",
      title: "District-court review",
      citation: "5 U.S.C. § 552(a)(4)(B) and (E)",
      url: foiaUrl,
      operative: "After the agency fails to comply with the time limits, the requester may sue in district court. Review is de novo and the agency bears the burden. The court may assess attorney fees when the complainant has substantially prevailed."
    },
    {
      id: "foia-ogis",
      topic: "oversight",
      title: "OGIS and Congressional oversight",
      citation: "5 U.S.C. § 552(h)",
      url: ogisUrl,
      operative: "OGIS mediates FOIA disputes. The agency inspector general and the congressional committees of jurisdiction oversee the agency. Those offices do not themselves release the records."
    }
  ]
};

const fl = (section: string) => `https://www.flsenate.gov/Laws/Statutes/2025/${section}`;

export const floridaPublicRecordsRulebook: StatutoryRulebook = {
  id: "florida-public-records",
  version: "1",
  jurisdiction: "Florida",
  statute: "Art. I, § 24, Fla. Const.; Fla. Stat. chs. 119 and 286",
  provisions: [
    {
      id: "fl-no-fixed-response-day",
      topic: "deadline",
      title: "Prompt acknowledgment and reasonable time",
      citation: "Fla. Stat. § 119.07(1)(a), (c)",
      url: fl("119.07"),
      operative: "The custodian permits inspection and copying at any reasonable time, under reasonable conditions, and under supervision. The custodian acknowledges requests promptly and responds in good faith, including a reasonable effort to learn whether the record exists and where it is. Chapter 119 does not enact one universal response-day deadline. A Cestus workflow date is an operational review marker, not that deadline."
    },
    {
      id: "fl-duplication-fees",
      topic: "fee",
      title: "Duplication fees without labor",
      citation: "Fla. Stat. § 119.07(4)(a), (c); § 119.011(1)",
      url: fl("119.07"),
      operative: "If no other fee is prescribed: up to 15 cents for a one-sided copy not larger than 14 by 8.5 inches, no more than an additional 5 cents for a two-sided copy, actual cost of duplication for other copies, and up to $1 for a certified copy. Actual cost of duplication is materials and supplies only. It does not include labor or overhead. Chapter 119 has no public-interest, news-media, or indigent fee waiver."
    },
    {
      id: "fl-special-service-charge",
      topic: "fee",
      title: "Extensive-use special service charge",
      citation: "Fla. Stat. § 119.07(4)(d); § 119.01(2)(f)",
      url: fl("119.07"),
      operative: "A special service charge is allowed only when the nature or volume requires extensive information-technology use or extensive clerical or supervisory assistance, or both. It must be reasonable and based on the cost actually incurred. Agency policies often treat roughly 15 to 30 minutes as extensive; that minute range is not enacted in the statute. The statute does not set a 50 percent or 100 percent deposit. A deposit has to rest on an itemized estimate of actual extensive-use cost."
    },
    {
      id: "fl-native-medium",
      topic: "electronic-production",
      title: "Medium requested and exempt-field exports",
      citation: "Fla. Stat. § 119.01(2)(a), (f)",
      url: fl("119.01"),
      operative: "Automation must not erode access. If the agency maintains the record in the medium requested, it provides a copy in that medium and charges a Chapter 119 fee. A structured export with exempt fields removed is different from a bulk dump of email bodies, personnel files, 911 audio, or body-camera video, which can create redaction labor."
    },
    {
      id: "fl-exemption-particularity",
      topic: "exemption",
      title: "Cite, redact, and explain",
      citation: "Fla. Stat. § 119.07(1)(d), (e), (f); Art. I, § 24, Fla. Const.",
      url: fl("119.07"),
      operative: "The custodian redacts only the exempt portion and produces the rest, states the statutory basis including the citation, and on request states in writing and with particularity why the record is exempt or confidential. Exemptions exist only by law under Art. I, § 24. Executive privilege is not such an exemption."
    },
    {
      id: "fl-no-administrative-appeal",
      topic: "appeal",
      title: "No administrative appeal; Attorney General mediation",
      citation: "Fla. Stat. § 16.60",
      url: fl("16.60"),
      operative: "Florida does not provide a FOIA-style administrative appeal to the head of the agency. The Attorney General's public-records mediation program is a voluntary, nonadversarial supplement. Filing a mediation request is a human act."
    },
    {
      id: "fl-suit",
      topic: "enforcement",
      title: "Accelerated hearing and fee-shifting notice",
      citation: "Fla. Stat. §§ 119.11 and 119.12",
      url: fl("119.11"),
      operative: "A civil action receives an immediate hearing. A production order is complied with within 48 hours unless the court or a stay says otherwise. Attorney fees require an unlawful refusal and, unless the custodian's contact information is not posted, written notice to the custodian at least 5 business days before filing. The court can deny fees and shift the agency's fees if the request or the suit was for an improper purpose."
    },
    {
      id: "fl-contractor",
      topic: "contractor",
      title: "Contractor records through the public custodian",
      citation: "Fla. Stat. § 119.0701(3), (4); § 119.011(2)",
      url: fl("119.0701"),
      operative: "A request for records of a service contract is made to the public agency. If the agency does not have them, it immediately notifies the contractor, which must produce or allow inspection within a reasonable time. An action against the contractor, not the first request, requires written notice to the agency and the contractor at least 8 business days before filing."
    },
    {
      id: "fl-sunshine",
      topic: "sunshine",
      title: "Open meetings, notice, and minutes",
      citation: "Fla. Stat. § 286.011(1), (2); Art. I, § 24(b), Fla. Const.",
      url: fl("286.011"),
      operative: "Meetings of a public board or commission are open, with reasonable notice, and minutes are recorded promptly and open to inspection. Agenda packets and recordings made in connection with official business are public records under Chapter 119."
    },
    {
      id: "fl-oversight",
      topic: "oversight",
      title: "Institutional oversight without confusing independent officers",
      citation: "Fla. Const. art. VIII; Fla. Stat. §§ 20.055 and 119.10",
      url: fl("119.10"),
      operative: "A board of county commissioners appropriates county budgets, including a sheriff's budget, and supervises county departments it controls. The sheriff, clerk, tax collector, property appraiser, and supervisor of elections are independently elected constitutional officers. The board does not direct their records responses and does not remove them. State-agency inspectors general and the Chief Inspector General oversee executive agencies. A knowing violation can be referred to the State Attorney. That referral does not itself produce the records."
    }
  ]
};

const builtinRulebooks = [usFederalFoiaRulebook, floridaPublicRecordsRulebook];

export function listStatutoryRulebooks(
  extra: readonly StatutoryRulebook[] = []
): readonly StatutoryRulebook[] {
  const seen = new Set<string>();
  const books: StatutoryRulebook[] = [];
  for (const book of [...builtinRulebooks, ...extra]) {
    if (seen.has(book.id)) throw new Error(`Statutory rulebook ${book.id} is already registered.`);
    if (book.provisions.length === 0) throw new Error(`Statutory rulebook ${book.id} has no provisions.`);
    seen.add(book.id);
    books.push(book);
  }
  return books;
}

export function statutoryRulebook(id: string, extra: readonly StatutoryRulebook[] = []): StatutoryRulebook | undefined {
  return listStatutoryRulebooks(extra).find((book) => book.id === id);
}
