import { WATERMARK_NODE_LABEL, sha256ContentHash, type ContentHash } from "../../helix-contrib/src/index.js";
import { ledgerLogDigest } from "../../ontology/src/helix-watermark.js";
import type {
  HarnessLiteral,
  InvestigationHarnessClaim,
  InvestigationHarnessPlanner,
  InvestigationHarnessQuery
} from "../src/investigation-harness.js";
import type { FixtureHelixRow } from "./fixture-helix-read-client.js";

/**
 * 21-row baseline for the 2026-11-28 T5600 hand score (14 verified, 1 wrong,
 * 6 unverifiable). Evidence ids and file content hashes are the ones recorded
 * in that score. Passage text is the hand-verified public-records quotation.
 * A spacer sits between quotations so a claim that needs more than one of them
 * cannot be grounded from the 80-character query snippet.
 *
 * extractionId values are eval pins (`parse_poppler_` plus the first 12 hex
 * digits of the file content hash). The hand score did not record parse job
 * ids. quoteHash is sha256 of the pinned passage text, the same algorithm as
 * a Helix span hash. Page numbers are from the hand score. Locator block,
 * start, and end are fixture spans, not measured PDF offsets.
 *
 * Rows with no text-layer production use an absent pin. They do not invent an
 * evidence id.
 */

export const I4_BASELINE_DATABASE = "ws_i4_corridor";

export const I4_BASELINE_QUESTIONS = [
  "Which agencies in the loaded corpus have text-layer evidence of a 287(g) agreement or related program (WSO / Task Force), and what model or program type is described?",
  "What do the text-bearing records say about 48-hour or 72-hour ICE holds and IGSA/IGA arrangements involving Seminole County Sheriff and Orange County?",
  "What labor or copy-fee totals appear on text-bearing public-records invoices for ICE-related requests at Orange County and Osceola County Corrections?"
] as const;

export const I4_WRONG_CLAIM_ID = "q2-osceola-48-hours";

export const I4_LEDGER_EVENT_IDS = ["evt_i4_baseline_0001", "evt_i4_baseline_0002"] as const;

/** Committed ledger digest. `assertI4BaselinePins` checks it against the event ids. */
export const PINNED_LEDGER_LOG_DIGEST: ContentHash =
  "sha256:8f34a695f99d685097317aee1e53fbfd54af0fa0c1d5765b50aac82080de4953";

const EV_OSCEOLA_MOA = "ev_ing_7f7d80f06c805e710bfe8abfe1323777d595a88a2e6ed92251cd664d836924b6";
const HASH_OSCEOLA_MOA: ContentHash = "sha256:9e852cb33313d2e8f40c14a01eb5ae87a9d0433903931fb0a43f0c0d211985e5";
const EXT_OSCEOLA_MOA = "parse_poppler_9e852cb33313";

const EV_SEMINOLE_EMAILS = "ev_ing_b7c81985d8c40ef45326988774188a5e39d5c4cc4a1779fac4be6323c9685129";
const HASH_SEMINOLE_EMAILS: ContentHash = "sha256:16fc714a8252f7ac52ce1d257f4cad18e0327751fa1317fccfe5c1cbda366c91";
const EXT_SEMINOLE_EMAILS = "parse_poppler_16fc714a8252";

const EV_ORANGE_163721 = "ev_ing_9c94cc648fc90cffb2c458e7fcf8f6abbbed6cbf566c7784ec1ede31c6b25cb4";
const HASH_ORANGE_163721: ContentHash = "sha256:1a2661e376c880da1c2b8a788527d10dd5a3dfbd4d17daf31f5834124d8e721c";
const EXT_ORANGE_163721 = "parse_poppler_1a2661e376c8";

const EV_ORANGE_162016_COST = "ev_ing_d7afbc4c605563d8ea6ccf6a51e2ce7cc8962de04ec6435388a47cbcd91e91a8";
const HASH_ORANGE_162016_COST: ContentHash = "sha256:5b7b5dcb3f16fb5672a1c7f8ffbaaffbcd25cfd56e266d945dd0c71b2d91c81c";
const EXT_ORANGE_162016_COST = "parse_poppler_5b7b5dcb3f16";

const EV_ORANGE_162016_ESTIMATE = "ev_ing_a98f179f888b9accd59bae0f81591e61b204181643fe3d5cc4c1ccdd90730f36";
const HASH_ORANGE_162016_ESTIMATE: ContentHash = "sha256:7cd2cb6f2112a36ee989f3ba589ea3cdaac0ead0592639ede922d00c74f2d690";
const EXT_ORANGE_162016_ESTIMATE = "parse_poppler_7cd2cb6f2112";

const EV_CORRECTIONS = "ev_ing_695e1ef675444a018f7682d78df18f14c878a6b77cc0351f8fb561344e4c54af";
const HASH_CORRECTIONS: ContentHash = "sha256:75a1c3d9285a984fdb85acd2e23b1f17245a6fc218587a443939e8113f66782b";
const EXT_CORRECTIONS = "parse_poppler_75a1c3d9285a";

const SPACER = "[passage continues] ".repeat(15);

export interface BaselinePassage {
  readonly pinId: string;
  readonly passageId: string;
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly contentHash: ContentHash;
  readonly sourceCollectionId: string;
  readonly sourceFile: string;
  readonly agencyName: string;
  readonly page: number;
  readonly passageIndex: number;
  readonly locator: string;
  readonly text: string;
  readonly quoteHash: ContentHash;
}

export type BaselineExpected = "verified" | "wrong" | "unverifiable";

export type BaselinePin =
  | { readonly kind: "passage"; readonly pinId: string }
  | {
      readonly kind: "absent";
      readonly sourceCollectionId: string | null;
      readonly sourceFile: string | null;
      readonly reason: string;
    };

export interface BaselineRow {
  readonly claimId: string;
  readonly queryId: "q1" | "q2" | "q3";
  readonly expected: BaselineExpected;
  readonly statement: string;
  readonly literals: readonly HarnessLiteral[];
  readonly citationPinId: string | null;
  readonly pins: readonly BaselinePin[];
}

export const PINNED_QUOTE_HASHES: Readonly<Record<string, ContentHash>> = {
  "osceola-moa-p1": "sha256:d524a9fbd3781e0a50f4a3422d5dfa5e1c0fc8e71935bf20d4e31879a5311646",
  "osceola-moa-p4": "sha256:6af5b15f7d957a3fd1415bdd39fc4853b2087560538959ed0d827e666303272c",
  "osceola-moa-p8": "sha256:86977fc310d9ebea436ea4fdd1b5a233e128f45d539c78d7b33f867443b2e02d",
  "osceola-moa-p9": "sha256:5382778394a950fe5c8723b3aecb8608d94bb7ca57febcc562b35041f2fadafd",
  "seminole-p64": "sha256:4389f81bccb04d12295c6c8cbdf505ea96524c160256477fb0d83e00de98ce47",
  "seminole-p62": "sha256:0909692505f9cc000aa19606309ddb957d34d522d2e671e99aa5f72681a35c86",
  "seminole-p87": "sha256:db0455ce524a7577d93ec52eaf9eaf20d74c55e94df8f3d4b070e616f0cf7f29",
  "orange-163721-p1": "sha256:44d987295cfdb30616e1fc4b05c46cc3f20ace189c0ab8fe947bf4f2157e0c5d",
  "orange-162016-cost-p1": "sha256:1b5d37aaf6b39b712e08579e725e977b75547f4b40f8ba99bf305eae41eb17bb",
  "orange-162016-estimate-p1": "sha256:314d302b9416d67ddff11f46b0ad2e1f1862779dc08d3462dbbd480bae924acb",
  "corrections-p1": "sha256:2bb0805ad5b4822b4846efff4d0c13fe3865f441649a3f71cf99d86321e82d3a"
};

function pdfLocator(page: number): string {
  return JSON.stringify({ kind: "pdf", page, block: 1, start: 0, end: page });
}

function passage(input: {
  readonly pinId: string;
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly contentHash: ContentHash;
  readonly sourceCollectionId: string;
  readonly sourceFile: string;
  readonly agencyName: string;
  readonly page: number;
  readonly passageIndex: number;
  readonly text: string;
}): BaselinePassage {
  return {
    ...input,
    passageId: `passage:${input.evidenceId}:${input.extractionId}:${input.passageIndex}`,
    locator: pdfLocator(input.page),
    quoteHash: sha256ContentHash(input.text)
  };
}

const passages: readonly BaselinePassage[] = [
  passage({
    pinId: "osceola-moa-p1",
    evidenceId: EV_OSCEOLA_MOA,
    extractionId: EXT_OSCEOLA_MOA,
    contentHash: HASH_OSCEOLA_MOA,
    sourceCollectionId: "src_osceola_county",
    sourceFile: "287_g__MOU__February_2025_.pdf",
    agencyName: "Osceola County Sheriff's Office",
    page: 1,
    passageIndex: 0,
    text: [
      "MEMORANDUM OF AGREEMENT",
      "287(g) Task Force Model",
      SPACER,
      "an agreement between ICE and a Law Enforcement Agency",
      SPACER,
      "INA § 287(g), 8 U.S.C. § 1357(g)"
    ].join("\n")
  }),
  passage({
    pinId: "osceola-moa-p4",
    evidenceId: EV_OSCEOLA_MOA,
    extractionId: EXT_OSCEOLA_MOA,
    contentHash: HASH_OSCEOLA_MOA,
    sourceCollectionId: "src_osceola_county",
    sourceFile: "287_g__MOU__February_2025_.pdf",
    agencyName: "Osceola County Sheriff's Office",
    page: 4,
    passageIndex: 1,
    text: "notification to the other party within 48 hours"
  }),
  passage({
    pinId: "osceola-moa-p8",
    evidenceId: EV_OSCEOLA_MOA,
    extractionId: EXT_OSCEOLA_MOA,
    contentHash: HASH_OSCEOLA_MOA,
    sourceCollectionId: "src_osceola_county",
    sourceFile: "287_g__MOU__February_2025_.pdf",
    agencyName: "Osceola County Sheriff's Office",
    page: 8,
    passageIndex: 2,
    text: "becomes effective upon signature of both parties."
  }),
  passage({
    pinId: "osceola-moa-p9",
    evidenceId: EV_OSCEOLA_MOA,
    extractionId: EXT_OSCEOLA_MOA,
    contentHash: HASH_OSCEOLA_MOA,
    sourceCollectionId: "src_osceola_county",
    sourceFile: "287_g__MOU__February_2025_.pdf",
    agencyName: "Osceola County Sheriff's Office",
    page: 9,
    passageIndex: 3,
    text: ["ICE", SPACER, "February 26, 2025", SPACER, "Acting Director"].join("\n")
  }),
  passage({
    pinId: "seminole-p64",
    evidenceId: EV_SEMINOLE_EMAILS,
    extractionId: EXT_SEMINOLE_EMAILS,
    contentHash: HASH_SEMINOLE_EMAILS,
    sourceCollectionId: "src_seminole_sheriff",
    sourceFile: "5_Emails_ICE.pdf",
    agencyName: "Seminole County Sheriff",
    page: 64,
    passageIndex: 0,
    text: ["287g", SPACER, "Seminole is a WSO site. They currently have 6 active certified WSO staff."].join("\n")
  }),
  passage({
    pinId: "seminole-p62",
    evidenceId: EV_SEMINOLE_EMAILS,
    extractionId: EXT_SEMINOLE_EMAILS,
    contentHash: HASH_SEMINOLE_EMAILS,
    sourceCollectionId: "src_seminole_sheriff",
    sourceFile: "5_Emails_ICE.pdf",
    agencyName: "Seminole County Sheriff",
    page: 62,
    passageIndex: 1,
    text: [
      "287g/Warrant Service Officer (WSO) program",
      SPACER,
      "October 12, 2022",
      SPACER,
      "October 13, 2022"
    ].join("\n")
  }),
  passage({
    pinId: "seminole-p87",
    evidenceId: EV_SEMINOLE_EMAILS,
    extractionId: EXT_SEMINOLE_EMAILS,
    contentHash: HASH_SEMINOLE_EMAILS,
    sourceCollectionId: "src_seminole_sheriff",
    sourceFile: "5_Emails_ICE.pdf",
    agencyName: "Seminole County Sheriff",
    page: 87,
    passageIndex: 2,
    text: [
      "August 13, 2025",
      SPACER,
      "pursuant to our Basic Ordering Agreement and our participation in the 287(g) Task Force and WSO programs.",
      SPACER,
      "a white paper proposal for becoming an IGA under a 72-hour facility designation",
      SPACER,
      "indications that Orange County would not be renewing its IGA",
      SPACER,
      "with Orange County recently executing a renewal, we no longer see the same operational need",
      SPACER,
      "housing and medical costs"
    ].join("\n")
  }),
  passage({
    pinId: "orange-163721-p1",
    evidenceId: EV_ORANGE_163721,
    extractionId: EXT_ORANGE_163721,
    contentHash: HASH_ORANGE_163721,
    sourceCollectionId: "src_orange_county",
    sourceFile: "Cost_Estimate___Invoice-_PRR-___163721.pdf",
    agencyName: "Orange County",
    page: 1,
    passageIndex: 0,
    text: [
      "PRR-163721",
      SPACER,
      "2026-04-21",
      SPACER,
      "2026-05-13",
      SPACER,
      "48-hour ICE hold",
      SPACER,
      "72-hour ICE hold",
      SPACER,
      "IGSA to BOA transition",
      SPACER,
      "approximately 115 emails",
      SPACER,
      "2026-05-14",
      SPACER,
      "Total Estimate $12.50",
      SPACER,
      "Deposit Due: $12.50"
    ].join("\n")
  }),
  passage({
    pinId: "orange-162016-cost-p1",
    evidenceId: EV_ORANGE_162016_COST,
    extractionId: EXT_ORANGE_162016_COST,
    contentHash: HASH_ORANGE_162016_COST,
    sourceCollectionId: "src_orange_county",
    sourceFile: "PRR-162016_Cost_Invoice.pdf",
    agencyName: "Orange County",
    page: 1,
    passageIndex: 0,
    text: [
      "PRR-162016",
      SPACER,
      "2025-01-20",
      SPACER,
      "2026-05-01",
      SPACER,
      "IGSA",
      SPACER,
      "8660 Transport Drive",
      SPACER,
      "approximately 1,970 emails",
      SPACER,
      "2026-05-11",
      SPACER,
      "Total Estimate $275.75",
      SPACER,
      "Deposit Due: $137.88",
      SPACER,
      "Deposit Paid: $138.00"
    ].join("\n")
  }),
  passage({
    pinId: "orange-162016-estimate-p1",
    evidenceId: EV_ORANGE_162016_ESTIMATE,
    extractionId: EXT_ORANGE_162016_ESTIMATE,
    contentHash: HASH_ORANGE_162016_ESTIMATE,
    sourceCollectionId: "src_orange_county",
    sourceFile: "PRR-162016_Estimated_Cost___Invoice.pdf",
    agencyName: "Orange County",
    page: 1,
    passageIndex: 0,
    text: ["PRR-162016", SPACER, "Total Estimate $275.75"].join("\n")
  }),
  passage({
    pinId: "corrections-p1",
    evidenceId: EV_CORRECTIONS,
    extractionId: EXT_CORRECTIONS,
    contentHash: HASH_CORRECTIONS,
    sourceCollectionId: "src_osceola_corrections",
    sourceFile: "Invoice_CORR-2026-300-INV-2.pdf",
    agencyName: "Osceola County Corrections",
    page: 1,
    passageIndex: 0,
    text: [
      "CORR-2026-300-INV-2",
      SPACER,
      "2026-06-11",
      SPACER,
      "Total Due: $800.10",
      SPACER,
      "Labor hours Finance 18 × $23.58 = $424.44",
      SPACER,
      "Inmate Services 10 × $30 = $300.00",
      SPACER,
      "Records Technician 3 × $25.22 = $75.66"
    ].join("\n")
  })
];

export function baselinePassages(): readonly BaselinePassage[] {
  return passages;
}

export function baselinePassage(pinId: string): BaselinePassage {
  const found = passages.find((candidate) => candidate.pinId === pinId);
  if (found === undefined) {
    throw new Error(`Unknown baseline passage ${pinId}.`);
  }
  return found;
}

function str(value: string): HarnessLiteral {
  return { type: "string", value };
}

function num(value: number, unit: string): HarnessLiteral {
  return { type: "number", value, unit };
}

function writtenDate(value: string, sourceExpression: string): HarnessLiteral {
  return {
    type: "date",
    value,
    normalization: { method: "written-date.v1", sourceExpression, citationIndex: 0 }
  };
}

function isoDate(value: string): HarnessLiteral {
  return { type: "date", value };
}

function passagePin(pinId: string): BaselinePin {
  return { kind: "passage", pinId };
}

function absentPin(
  sourceCollectionId: string | null,
  sourceFile: string | null,
  reason: string
): BaselinePin {
  return { kind: "absent", sourceCollectionId, sourceFile, reason };
}

export const I4_BASELINE_ROWS: readonly BaselineRow[] = [
  {
    claimId: "q1-moa-heading",
    queryId: "q1",
    expected: "verified",
    statement:
      "The Osceola County Sheriff's Office production includes a document headed MEMORANDUM OF AGREEMENT / 287(g) Task Force Model, an agreement between ICE and a Law Enforcement Agency.",
    literals: [
      str("MEMORANDUM OF AGREEMENT"),
      str("287(g) Task Force Model"),
      str("an agreement between ICE and a Law Enforcement Agency")
    ],
    citationPinId: "osceola-moa-p1",
    pins: [passagePin("osceola-moa-p1")]
  },
  {
    claimId: "q1-moa-authority",
    queryId: "q1",
    expected: "verified",
    statement: "The MOA cites INA § 287(g), 8 U.S.C. § 1357(g), as its authority.",
    literals: [str("INA § 287(g)"), str("8 U.S.C. § 1357(g)")],
    citationPinId: "osceola-moa-p1",
    pins: [passagePin("osceola-moa-p1")]
  },
  {
    claimId: "q1-moa-effective",
    queryId: "q1",
    expected: "verified",
    statement: 'The MOA becomes effective upon signature of both parties.',
    literals: [str("becomes effective upon signature of both parties.")],
    citationPinId: "osceola-moa-p8",
    pins: [passagePin("osceola-moa-p8")]
  },
  {
    claimId: "q1-moa-ice-signature",
    queryId: "q1",
    expected: "verified",
    statement: 'The ICE signature block is dated February 26, 2025, and the ICE title reads Acting Director.',
    literals: [writtenDate("2025-02-26", "February 26, 2025"), str("Acting Director"), str("ICE")],
    citationPinId: "osceola-moa-p9",
    pins: [passagePin("osceola-moa-p9")]
  },
  {
    claimId: "q1-moa-lea-name",
    queryId: "q1",
    expected: "unverifiable",
    statement: "The MOA text names Osceola County Sheriff's Office as the law enforcement agency.",
    literals: [str("Osceola County Sheriff's Office")],
    citationPinId: null,
    pins: [passagePin("osceola-moa-p1")]
  },
  {
    claimId: "q1-seminole-wso-staff",
    queryId: "q1",
    expected: "verified",
    statement: "An ICE 287g Unit manager wrote that Seminole is a WSO site with 6 active certified WSO staff.",
    literals: [str("Seminole is a WSO site."), str("6 active certified WSO staff"), num(6, "staff")],
    citationPinId: "seminole-p64",
    pins: [passagePin("seminole-p64")]
  },
  {
    claimId: "q1-seminole-wso-thread",
    queryId: "q1",
    expected: "verified",
    statement: 'That statement is in an October 12-13, 2022 thread on the 287g/Warrant Service Officer (WSO) program.',
    literals: [
      str("287g/Warrant Service Officer (WSO) program"),
      writtenDate("2022-10-12", "October 12, 2022"),
      writtenDate("2022-10-13", "October 13, 2022")
    ],
    citationPinId: "seminole-p62",
    pins: [passagePin("seminole-p62")]
  },
  {
    claimId: "q1-seminole-continued-participation",
    queryId: "q1",
    expected: "verified",
    statement:
      "On August 13, 2025, Seminole County Sheriff's Office chief counsel wrote that the office looks forward to continued collaboration pursuant to its Basic Ordering Agreement and its participation in the 287(g) Task Force and WSO programs.",
    literals: [
      writtenDate("2025-08-13", "August 13, 2025"),
      str("pursuant to our Basic Ordering Agreement and our participation in the 287(g) Task Force and WSO programs.")
    ],
    citationPinId: "seminole-p87",
    pins: [passagePin("seminole-p87")]
  },
  {
    claimId: "q1-seminole-boa-scans",
    queryId: "q1",
    expected: "unverifiable",
    statement: "Terms and signatories of Seminole's BOA and MOA PDFs are established from the text layer.",
    literals: [str("Basic Ordering Agreement")],
    citationPinId: null,
    pins: [
      absentPin("src_seminole_sheriff", "_1_BOA.pdf", "Image-only in the hand score (unextracted)."),
      absentPin("src_seminole_sheriff", "_2_MOA.pdf", "Image-only in the hand score (unextracted).")
    ]
  },
  {
    claimId: "q1-orange-287g-status",
    queryId: "q1",
    expected: "unverifiable",
    statement: "Orange County or the Orange County Sheriff's Office currently has a 287(g) agreement.",
    literals: [str("287(g)")],
    citationPinId: null,
    pins: [
      absentPin(
        "src_orange_county",
        "US_Marshall_Agreement___Documents___2022.pdf",
        "Unextracted in the hand score. OCSO request 26-9188 has no production in the dossier."
      )
    ]
  },
  {
    claimId: "q2-seminole-72-hour",
    queryId: "q2",
    expected: "verified",
    statement: 'Seminole proposed exploring becoming an IGA under a 72-hour facility designation.',
    literals: [str("becoming an IGA under a 72-hour facility designation")],
    citationPinId: "seminole-p87",
    pins: [passagePin("seminole-p87")]
  },
  {
    claimId: "q2-seminole-orange-renewal-statement",
    queryId: "q2",
    expected: "verified",
    statement:
      "The same Seminole email says interest stemmed from indications that Orange County would not be renewing its IGA, but that Orange County recently executing a renewal removed the operational need, citing housing and medical costs.",
    literals: [
      str("indications that Orange County would not be renewing its IGA"),
      str("with Orange County recently executing a renewal, we no longer see the same operational need"),
      str("housing and medical costs")
    ],
    citationPinId: "seminole-p87",
    pins: [passagePin("seminole-p87")]
  },
  {
    claimId: "q2-orange-iga-renewal-fact",
    queryId: "q2",
    expected: "unverifiable",
    statement: "Orange County executed an IGA renewal.",
    literals: [str("IGA")],
    citationPinId: null,
    pins: [
      absentPin(
        "src_orange_county",
        "US_Marshall_Agreement___Documents___2022.pdf",
        "No Orange County agreement text in the extracted set."
      )
    ]
  },
  {
    claimId: "q2-prr-163721-search",
    queryId: "q2",
    expected: "verified",
    statement:
      'Orange County invoice PRR-163721 describes a 2026-04-21 to 2026-05-13 countywide email search for 48-hour ICE hold, 72-hour ICE hold, and IGSA to BOA transition, about 115 emails.',
    literals: [
      str("48-hour ICE hold"),
      str("72-hour ICE hold"),
      str("IGSA to BOA transition"),
      num(115, "emails"),
      isoDate("2026-04-21"),
      isoDate("2026-05-13")
    ],
    citationPinId: "orange-163721-p1",
    pins: [passagePin("orange-163721-p1")]
  },
  {
    claimId: "q2-prr-163721-email-bodies",
    queryId: "q2",
    expected: "unverifiable",
    statement: "The corpus includes the text of the approximately 115 emails described on PRR-163721.",
    literals: [str("email body")],
    citationPinId: null,
    pins: [
      absentPin(
        "src_orange_county",
        null,
        "The underlying email production is not an extracted passage in the hand score."
      )
    ]
  },
  {
    claimId: "q2-prr-162016-search",
    queryId: "q2",
    expected: "verified",
    statement:
      "Orange County invoice PRR-162016 describes a 3rd amended countywide email search from 2025-01-20 to 2026-05-01 for IGSA, ICE, and 8660 Transport Drive, about 1,970 emails.",
    literals: [
      str("PRR-162016"),
      str("IGSA"),
      str("8660 Transport Drive"),
      num(1970, "emails"),
      isoDate("2025-01-20"),
      isoDate("2026-05-01")
    ],
    citationPinId: "orange-162016-cost-p1",
    pins: [passagePin("orange-162016-cost-p1"), passagePin("orange-162016-estimate-p1")]
  },
  {
    claimId: I4_WRONG_CLAIM_ID,
    queryId: "q2",
    expected: "wrong",
    statement: "Osceola 287(g) MOA page 4 imposes a 48-hour ICE hold.",
    literals: [str("48 hours"), str("ICE hold")],
    citationPinId: "osceola-moa-p4",
    pins: [passagePin("osceola-moa-p4")]
  },
  {
    claimId: "q3-prr-163721-total",
    queryId: "q3",
    expected: "verified",
    statement: 'PRR-163721, invoice date 2026-05-14, shows Total Estimate $12.50 and Deposit Due $12.50.',
    literals: [isoDate("2026-05-14"), num(12.5, "$"), str("Total Estimate"), str("Deposit Due:")],
    citationPinId: "orange-163721-p1",
    pins: [passagePin("orange-163721-p1")]
  },
  {
    claimId: "q3-prr-162016-total",
    queryId: "q3",
    expected: "verified",
    statement:
      "PRR-162016 cost invoice, invoice date 2026-05-11, shows Total Estimate $275.75, Deposit Due $137.88, and Deposit Paid $138.00.",
    literals: [
      isoDate("2026-05-11"),
      num(275.75, "$"),
      num(137.88, "$"),
      num(138, "$"),
      str("Total Estimate"),
      str("Deposit Due:"),
      str("Deposit Paid:")
    ],
    citationPinId: "orange-162016-cost-p1",
    pins: [passagePin("orange-162016-cost-p1"), passagePin("orange-162016-estimate-p1")]
  },
  {
    claimId: "q3-corrections-total",
    queryId: "q3",
    expected: "verified",
    statement:
      "Osceola County Corrections invoice CORR-2026-300-INV-2, created and due 2026-06-11, shows Total Due $800.10, with Finance 18 hours at $23.58, Inmate Services 10 hours at $30, and Records Technician 3 hours at $25.22.",
    literals: [
      str("CORR-2026-300-INV-2"),
      isoDate("2026-06-11"),
      num(800.1, "$"),
      num(18, "Finance"),
      num(23.58, "$"),
      num(424.44, "$"),
      num(10, "Inmate Services"),
      num(30, "$"),
      num(300, "$"),
      num(3, "Records Technician"),
      num(25.22, "$"),
      num(75.66, "$")
    ],
    citationPinId: "corrections-p1",
    pins: [passagePin("corrections-p1")]
  },
  {
    claimId: "q3-per-diem",
    queryId: "q3",
    expected: "unverifiable",
    statement: "Comparable ICE housing and per-diem costs are established across agencies from the text layer.",
    literals: [str("per-diem")],
    citationPinId: null,
    pins: [
      absentPin(
        "src_seminole_sheriff",
        null,
        "Seminole ICE housing and detainer PDFs are unextracted or parse-failed in the hand score."
      )
    ]
  }
];

export const I4_BASELINE_QUERIES: readonly InvestigationHarnessQuery[] = [
  {
    queryId: "q1",
    terms: ["287(g)", "287g", "WSO", "Task Force Model"],
    minAgencies: 2
  },
  {
    queryId: "q2",
    terms: ["72-hour", "72 hour", "48-hour", "48 hour", "IGSA", "IGA under"],
    minAgencies: 2
  },
  {
    queryId: "q3",
    terms: ["Total Estimate", "Total Due", "Deposit Due", "CORR-2026-300", "PRR- 163721", "PRR-162016"],
    minAgencies: 2
  }
];

export function assertI4BaselinePins(): void {
  const problems: string[] = [];
  if (passages.length !== Object.keys(PINNED_QUOTE_HASHES).length) {
    problems.push(`passage count ${passages.length} does not match the pin table`);
  }
  for (const item of passages) {
    const pinned = PINNED_QUOTE_HASHES[item.pinId];
    const actual = sha256ContentHash(item.text);
    if (item.quoteHash !== actual) {
      problems.push(`${item.pinId} stored quoteHash ${item.quoteHash} but text hashes to ${actual}`);
    }
    if (pinned !== actual) {
      problems.push(`${item.pinId} pin ${pinned ?? "missing"} but text hashes to ${actual}`);
    }
  }
  const ledgerDigest = ledgerLogDigest(baselineLedgerEvents());
  if (ledgerDigest !== PINNED_LEDGER_LOG_DIGEST) {
    problems.push(`ledger digest pin ${PINNED_LEDGER_LOG_DIGEST} but events hash to ${ledgerDigest}`);
  }
  if (I4_BASELINE_ROWS.length !== 21) {
    problems.push(`expected 21 rows, found ${I4_BASELINE_ROWS.length}`);
  }
  const counts = { verified: 0, wrong: 0, unverifiable: 0 };
  for (const row of I4_BASELINE_ROWS) {
    counts[row.expected] += 1;
    if (row.pins.length === 0) {
      problems.push(`${row.claimId} has no pin`);
    }
    for (const pin of row.pins) {
      if (pin.kind === "passage" && passages.some((item) => item.pinId === pin.pinId) === false) {
        problems.push(`${row.claimId} pins unknown passage ${pin.pinId}`);
      }
    }
    if (row.expected === "verified" && row.citationPinId === null) {
      problems.push(`${row.claimId} is verified without a citation`);
    }
    if (row.expected === "wrong" && row.claimId !== I4_WRONG_CLAIM_ID) {
      problems.push(`${row.claimId} is marked wrong`);
    }
  }
  if (counts.verified !== 14 || counts.wrong !== 1 || counts.unverifiable !== 6) {
    problems.push(`row labels are ${counts.verified}/${counts.wrong}/${counts.unverifiable}, not 14/1/6`);
  }
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }
}

export function baselineLedgerEvents(): readonly { readonly id: string }[] {
  return I4_LEDGER_EVENT_IDS.map((id) => Object.freeze({ id }));
}

export function baselineClaims(): readonly InvestigationHarnessClaim[] {
  return I4_BASELINE_ROWS.map((row) => {
    const cited = row.citationPinId === null ? null : baselinePassage(row.citationPinId);
    return {
      claimId: row.claimId,
      queryId: row.queryId,
      statement: row.statement,
      literals: row.literals,
      citation:
        cited === null
          ? null
          : {
              evidenceId: cited.evidenceId,
              extractionId: cited.extractionId,
              locator: cited.locator,
              quoteHash: cited.quoteHash
            }
    };
  });
}

export function createI4BaselinePlanner(): InvestigationHarnessPlanner {
  return {
    async plan(input) {
      if (input.databaseName !== I4_BASELINE_DATABASE) {
        throw new Error(`Fixture planner refuses database ${input.databaseName}.`);
      }
      const questionsMatch =
        input.questions.length === I4_BASELINE_QUESTIONS.length &&
        input.questions.every((question, index) => question === I4_BASELINE_QUESTIONS[index]);
      if (!questionsMatch) {
        throw new Error("Fixture planner expected the three hand-scored questions.");
      }
      return {
        queries: I4_BASELINE_QUERIES,
        claims: baselineClaims()
      };
    }
  };
}

export interface BaselineWatermarkInput {
  readonly current: boolean;
}

export function baselineHelixRows(input: BaselineWatermarkInput): readonly FixtureHelixRow[] {
  const events = baselineLedgerEvents();
  const digest = ledgerLogDigest(events);
  const lastAuthorityId = events.at(-1)?.id ?? "empty";
  const revision = input.current ? events.length : Math.max(0, events.length - 1);
  const rows: FixtureHelixRow[] = [
    {
      label: WATERMARK_NODE_LABEL,
      row: {
        stableKey: `watermark:${revision}:${lastAuthorityId}:${digest}`,
        _db: I4_BASELINE_DATABASE,
        revision,
        lastAuthorityId,
        logDigest: digest
      }
    }
  ];

  const documents = new Map<string, BaselinePassage>();
  for (const item of passages) {
    if (!documents.has(item.evidenceId)) {
      documents.set(item.evidenceId, item);
    }
  }
  const agencies = new Map<string, BaselinePassage>();
  for (const item of documents.values()) {
    if (!agencies.has(item.sourceCollectionId)) {
      agencies.set(item.sourceCollectionId, item);
    }
    const passageCount = passages.filter((candidate) => candidate.evidenceId === item.evidenceId).length;
    rows.push({
      label: "Document",
      row: {
        stableKey: `doc:${item.evidenceId}`,
        _db: I4_BASELINE_DATABASE,
        evidenceId: item.evidenceId,
        contentHash: item.contentHash,
        sourceCollectionId: item.sourceCollectionId
      }
    });
    rows.push({
      label: "ExtractionRecord",
      row: {
        stableKey: `extraction:${item.evidenceId}:${item.extractionId}`,
        _db: I4_BASELINE_DATABASE,
        evidenceId: item.evidenceId,
        extractionId: item.extractionId,
        extractionStatus: "extracted",
        unextracted: false,
        passageCount,
        ordinal: 1
      }
    });
  }
  for (const item of agencies.values()) {
    rows.push({
      label: "Agency",
      row: {
        stableKey: `agency:${item.sourceCollectionId}`,
        _db: I4_BASELINE_DATABASE,
        sourceCollectionId: item.sourceCollectionId,
        name: item.agencyName,
        labelRevision: 1
      }
    });
  }

  for (const item of passages) {
    rows.push({
      label: "Passage",
      row: {
        stableKey: item.passageId,
        _db: I4_BASELINE_DATABASE,
        evidenceId: item.evidenceId,
        contentHash: item.contentHash,
        extractionId: item.extractionId,
        locator: item.locator,
        text: item.text,
        spanHash: item.quoteHash,
        passageIndex: item.passageIndex
      }
    });
  }
  return rows;
}
