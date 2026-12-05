import { z } from "zod";

const citationSchema = z
  .object({
    label: z.string().min(1),
    citation: z.string().min(1),
    url: z.string().url()
  })
  .strict();

const ruleSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    kind: z.enum(["deadline", "fee", "exemption", "appeal", "enforcement"]),
    description: z.string().min(20),
    citations: z.array(citationSchema).min(1),
    agentWarning: z.string().min(20)
  })
  .strict();

export const jurisdictionPackSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    jurisdiction: z.string().min(1),
    description: z.string().min(20),
    agentGuidance: z.string().min(20),
    rules: z.array(ruleSchema).min(1)
  })
  .strict();

export type JurisdictionPack = z.infer<typeof jurisdictionPackSchema>;

export const usFederalFoiaPack: JurisdictionPack = jurisdictionPackSchema.parse({
  name: "us-federal-foia",
  version: "0.1.0",
  jurisdiction: "US Federal",
  description: "Starter pack for federal Freedom of Information Act request lifecycle guidance.",
  agentGuidance:
    "Use the 20 working days rule for determinations when receipt date is known. Do not treat this pack as legal advice.",
  rules: [
    {
      id: "federal-determination-20-working-days",
      label: "20 working days determination estimate",
      kind: "deadline",
      description:
        "Federal FOIA generally requires an agency determination within 20 working days after receipt, subject to statutory conditions.",
      citations: [
        {
          label: "5 U.S.C. 552(a)(6)(A)(i)",
          citation: "5 U.S.C. 552(a)(6)(A)(i)",
          url: "https://www.justice.gov/oip/freedom-information-act-5-usc-552"
        }
      ],
      agentWarning:
        "Confirm tolling, unusual circumstances, and receipt date before using legal escalation language."
    },
    {
      id: "federal-fee-categories-and-waiver",
      label: "Fee categories, direct cost, and public-interest waiver",
      kind: "fee",
      description: "Commercial use pays search, duplication, and review. News media and educational requesters pay duplication only. Other requesters pay search and duplication. Fees are direct costs, with a public-interest waiver when disclosure significantly informs the public and is not primarily commercial.",
      citations: [{ label: "5 U.S.C. 552(a)(4)(A)", citation: "5 U.S.C. 552(a)(4)(A)", url: "https://www.justice.gov/oip/freedom-information-act-5-usc-552" }],
      agentWarning: "Do not apply Florida duplication rules or a flat dollar cutoff to a FOIA fee."
    },
    {
      id: "federal-foreseeable-harm",
      label: "Foreseeable harm, segregability, and Exemption 5",
      kind: "exemption",
      description: "Withhold only for reasonably foreseeable harm to an exemption or when disclosure is prohibited by law, and release segregable nonexempt material. Exemption 5 does not cover a factual invoice.",
      citations: [{ label: "5 U.S.C. 552(a)(8) and 552(b)(5)", citation: "5 U.S.C. 552(a)(8), 552(b)(5)", url: "https://www.justice.gov/oip/freedom-information-act-5-usc-552" }],
      agentWarning: "Do not treat a factual payment record as deliberative without a segregability analysis."
    },
    {
      id: "federal-administrative-appeal",
      label: "Administrative appeal, FOIA Public Liaison, and OGIS",
      kind: "appeal",
      description: "An adverse determination may be appealed to the head of the agency within a period of not less than 90 days. The requester may also seek help from the FOIA Public Liaison or the Office of Government Information Services.",
      citations: [{ label: "5 U.S.C. 552(a)(6)(A)", citation: "5 U.S.C. 552(a)(6)(A)", url: "https://www.justice.gov/oip/freedom-information-act-5-usc-552" }],
      agentWarning: "An administrative appeal is a FOIA remedy. Do not offer it for a Florida agency."
    },
    {
      id: "federal-district-court",
      label: "District-court enforcement",
      kind: "enforcement",
      description: "A requester may sue in district court, with de novo review and the burden on the agency. Filing is a human legal decision.",
      citations: [{ label: "5 U.S.C. 552(a)(4)(B)", citation: "5 U.S.C. 552(a)(4)(B)", url: "https://www.justice.gov/oip/freedom-information-act-5-usc-552" }],
      agentWarning: "Do not file a complaint or tell the requester a case has been filed."
    }
  ]
});

export const floridaPublicRecordsPack: JurisdictionPack = jurisdictionPackSchema.parse({
  name: "florida-public-records",
  version: "0.1.0",
  jurisdiction: "Florida state and local",
  description: "Starter pack for Florida Chapter 119 public records request workflow guidance.",
  agentGuidance:
    "Use workflow estimate language for Florida because Chapter 119 does not provide one universal fixed response-day deadline; these dates are workflow estimates, not a fixed statutory response-day deadline. Fee rules are the Chapter 119 duplication schedule and the extensive-use special service charge. There is no public-interest or news-media waiver and no administrative appeal.",
  rules: [
    {
      id: "florida-prompt-response-workflow-estimate",
      label: "Prompt response workflow estimate",
      kind: "deadline",
      description:
        "Florida public records law requires prompt access and good-faith handling; Cestus estimates review dates for operations.",
      citations: [
        {
          label: "Florida Statutes 119.07",
          citation: "Fla. Stat. 119.07",
          url: "https://www.flsenate.gov/laws/statutes/2025/119.07"
        },
        {
          label: "Florida Attorney General public records guide",
          citation: "Florida Attorney General public records citizen guide",
          url: "https://www.myfloridalegal.com/open-government/citizens"
        }
      ],
      agentWarning:
        "Label Florida dates as workflow estimates unless a human confirms a specific legal basis."
    },
    {
      id: "florida-acknowledgement-workflow-estimate",
      label: "Acknowledgement workflow estimate",
      kind: "deadline",
      description:
        "Cestus uses this internal acknowledgement review date to prompt early request tracking without treating it as a statutory response deadline.",
      citations: [
        {
          label: "Florida Statutes 119.07",
          citation: "Fla. Stat. 119.07",
          url: "https://www.flsenate.gov/laws/statutes/2025/119.07"
        },
        {
          label: "Florida Attorney General public records guide",
          citation: "Florida Attorney General public records citizen guide",
          url: "https://www.myfloridalegal.com/open-government/citizens"
        }
      ],
      agentWarning:
        "Use acknowledgement dates only as internal workflow estimates, not fixed statutory response-day deadlines."
    },
    {
      id: "florida-duplication-and-extensive-use",
      label: "Duplication schedule and extensive-use charge",
      kind: "fee",
      description: "Copies are 15 cents one-sided, 20 cents two-sided, one dollar certified, or actual duplication cost excluding labor and overhead. A special service charge requires extensive IT or clerical use. Chapter 119 has no fee waiver.",
      citations: [{ label: "Fla. Stat. 119.07(4) and 119.011(1)", citation: "Fla. Stat. 119.07(4), 119.011(1)", url: "https://www.flsenate.gov/laws/statutes/2025/119.07" }],
      agentWarning: "Do not apply a FOIA news-media waiver or a flat dollar cutoff to a Florida fee."
    },
    {
      id: "florida-exemption-particularity",
      label: "Cite the exemption, redact only that portion, and explain",
      kind: "exemption",
      description: "The custodian redacts only the exempt portion, cites the statute, and on request explains the exemption with particularity. Article I, section 24 allows exemptions only by law.",
      citations: [{ label: "Fla. Stat. 119.07(1)(d)-(f)", citation: "Fla. Stat. 119.07(1)(d), (e), (f)", url: "https://www.flsenate.gov/laws/statutes/2025/119.07" }],
      agentWarning: "Do not accept a withholding that has no statutory citation."
    },
    {
      id: "florida-mediation-not-appeal",
      label: "No administrative appeal; Attorney General mediation",
      kind: "appeal",
      description: "Florida has no administrative appeal to the head of the agency. The Attorney General public-records mediation program under section 16.60 is voluntary. Asking for mediation is a human decision.",
      citations: [{ label: "Fla. Stat. 16.60", citation: "Fla. Stat. 16.60", url: "https://www.flsenate.gov/laws/statutes/2025/16.60" }],
      agentWarning: "Do not draft a FOIA administrative appeal for a Florida custodian."
    },
    {
      id: "florida-accelerated-civil-action",
      label: "Accelerated hearing and pre-suit notice",
      kind: "enforcement",
      description: "A civil action gets an immediate hearing. Attorney fees generally require an unlawful refusal and five business days' written notice to the custodian. Filing is a human decision.",
      citations: [{ label: "Fla. Stat. 119.11 and 119.12", citation: "Fla. Stat. 119.11, 119.12", url: "https://www.flsenate.gov/laws/statutes/2025/119.12" }],
      agentWarning: "Do not send a pre-suit notice or file a complaint from an agent draft."
    }
  ]
});
