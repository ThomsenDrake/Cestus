import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { HelixClient, readNodesByLabel, sha256ContentHash, type ContentHash, type HelixReadClient } from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { extractionArtifactSchema, extractionMediaType, type EvidenceLocator } from "../../ontology/src/extraction-contracts.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { helixPassageStableKey } from "../../ontology/src/helix-knowledge-replay.js";
import { readHelixExtractionRecords, readHelixPassageTexts } from "../../ontology/src/helix-text-query.js";
import {
  HelixProjectionLagError,
  assertHelixWatermarkCurrent,
  ledgerWatermarkFromEvents,
  readHelixWatermark,
  type LedgerWatermarkView
} from "../../ontology/src/helix-watermark.js";
import { isKnowledgeValueGrounded } from "../../ontology/src/knowledge-contracts.js";
import { openReadOnlyEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { portableWorkspacePaths, readPortableWorkspaceManifest } from "../../workspace/src/index.js";
import { createFixtureHelixReadClient, type FixtureHelixRow } from "../fixtures/fixture-helix-read-client.js";
import {
  I4_BASELINE_QUESTIONS,
  I4_BASELINE_QUERIES,
  I4_WRONG_CLAIM_ID
} from "../fixtures/i4-cross-agency-baseline.js";
import {
  executeInvestigationHarness,
  isExactNormalizedSpan,
  type HarnessLiteral,
  type InvestigationHarnessClaim
} from "./investigation-harness.js";

/**
 * Read-only pin of the I-4 harness eval to ledger passages.
 *
 * The ledger derivative is the passage text. Helix is checked and must carry
 * the same passage id, locator, text, and span hash. The command never writes
 * the ledger, the blob store, the derivative store, or Helix. It writes only
 * the fixture file the operator names. When a selector cannot find a real
 * passage, it stops and does not invent one.
 *
 * Run on the T5600:
 *   pnpm eval:repin -- --workspace /srv/cestus/i4-workspace
 *   npm run eval:repin -- --workspace /srv/cestus/i4-workspace
 */

export const LIVE_T5600_PINNED_LABEL = "live-t5600-pinned";
const HISTORICAL_PINNED_FIXTURE_SCHEMA_VERSION = "i4-harness-fixture.v1";
const HISTORICAL_V2_PINNED_FIXTURE_SCHEMA_VERSION = "i4-harness-fixture.v2";
export const PINNED_FIXTURE_SCHEMA_VERSION = "i4-harness-fixture.v3";
export const DEFAULT_PINNED_FIXTURE_PATH = "packages/agent/fixtures/i4-live-t5600.pinned.json";
export const DEFAULT_T5600_WORKSPACE = "/srv/cestus/i4-workspace";
const DEFAULT_HELIX_URL = "http://127.0.0.1:6969";
const MISSING_LOCATOR = JSON.stringify({ kind: "pdf", page: 999, block: 1, start: 0, end: 1 });

const FORBIDDEN_FIXTURE_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|password|authorization)\s*[:=]\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/,
  /\bMISTRAL_API_KEY\b/,
  /\bsk-[A-Za-z0-9]{8,}/
] as const;

export class HarnessRepinError extends Error {
  readonly code = "HARNESS_REPIN_REFUSED";

  constructor(message: string) {
    super(message);
    this.name = "HarnessRepinError";
  }
}

export type PinnedExpected = "verified" | "wrong" | "unverifiable" | "unsupported";

export interface PinnedFixturePassage {
  readonly passageId: string;
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly contentHash: ContentHash;
  readonly sourceCollectionId: string;
  readonly sourcePath: string;
  readonly sourceFile: string;
  readonly agencyName: string;
  readonly page: number | null;
  readonly passageIndex: number;
  readonly locator: string;
  readonly text: string;
  readonly spanHash: ContentHash;
  readonly quoteHash: ContentHash;
}

export interface PinnedFixtureExtraction {
  readonly evidenceId: string;
  readonly extractionId: string;
  readonly extractionStatus: "extracted" | "partial" | "unextracted" | "parse-failed";
  readonly unextracted: boolean;
  readonly passageCount: number;
  readonly ordinal: number;
  readonly sourceCollectionId: string;
  readonly sourcePath: string;
  readonly sourceFile: string;
  readonly agencyName: string;
}

export interface PinnedFixtureClaim {
  readonly claimId: string;
  readonly queryId: "q1" | "q2" | "q3";
  readonly expected: PinnedExpected;
  readonly statement: string;
  readonly literals: readonly HarnessLiteral[];
  readonly citation: {
    readonly evidenceId: string;
    readonly extractionId: string;
    readonly locator: string;
    readonly quoteHash: string;
  };
}

export interface PinnedHarnessFixture {
  readonly schemaVersion:
    | typeof PINNED_FIXTURE_SCHEMA_VERSION
    | typeof HISTORICAL_V2_PINNED_FIXTURE_SCHEMA_VERSION
    | typeof HISTORICAL_PINNED_FIXTURE_SCHEMA_VERSION;
  readonly label: typeof LIVE_T5600_PINNED_LABEL;
  readonly databaseName: string;
  readonly generatedAt: string;
  readonly ledgerWatermark: LedgerWatermarkView;
  readonly ledgerEventIds: readonly string[];
  readonly questions: readonly string[];
  readonly queries: readonly {
    readonly queryId: string;
    readonly terms: readonly string[];
    readonly minAgencies?: number;
  }[];
  readonly passages: readonly PinnedFixturePassage[];
  readonly extractions: readonly PinnedFixtureExtraction[];
  readonly claims: readonly PinnedFixtureClaim[];
}

export interface PinnedHarnessEvalResult {
  readonly ok: boolean;
  readonly lines: readonly string[];
  readonly failures: readonly string[];
  readonly counts: {
    readonly verified: number;
    readonly wrong: number;
    readonly unverifiable: number;
    readonly unsupported: number;
  };
  readonly answer?: Awaited<ReturnType<typeof executeInvestigationHarness>>;
}

interface CorpusPassage extends PinnedFixturePassage {
  readonly matchText: string;
}

interface CorpusExtraction extends PinnedFixtureExtraction {
  readonly matchText: string;
}

export interface RepinCorpus {
  readonly databaseName: string;
  readonly ledgerWatermark: LedgerWatermarkView;
  readonly ledgerEventIds: readonly string[];
  readonly passages: readonly CorpusPassage[];
  readonly extractions: readonly CorpusExtraction[];
}

export interface RepinDerivativeStore {
  get(contentHash: ContentHash): Promise<Buffer>;
}

interface PathSelector {
  readonly pathHintGroups: readonly (readonly string[])[];
  readonly sourceIncludes?: string;
  readonly page?: number;
}

interface VerifiedCase extends PathSelector {
  readonly kind: "verified";
  readonly claimId: string;
  readonly queryId: "q1" | "q2" | "q3";
  readonly anchorGroups: readonly (readonly string[])[];
}

interface GlossCase extends PathSelector {
  readonly kind: "gloss";
  readonly claimId: string;
  readonly queryId: "q1" | "q2" | "q3";
  readonly expected: "wrong" | "unsupported";
  readonly mustContain: readonly string[];
  readonly mustNotContain: readonly string[];
  readonly statement: string;
  readonly literals: readonly HarnessLiteral[];
}

interface FaultCase extends PathSelector {
  readonly kind: "fault";
  readonly claimId: string;
  readonly queryId: "q1" | "q2" | "q3";
  readonly fault: "missing-passage" | "quote-mismatch" | "parse-failed" | "unextracted";
  readonly mustContain: readonly string[];
  readonly statement: string;
  readonly literals: readonly HarnessLiteral[];
}

type CaseSpec = VerifiedCase | GlossCase | FaultCase;

const HISTORICAL_ORANGE_STATUS: FaultCase = {
  kind: "fault",
  claimId: "q1-orange-287g-status",
  queryId: "q1",
  fault: "missing-passage",
  pathHintGroups: [["marshall"], ["marshal"]],
  sourceIncludes: "orange",
  mustContain: [],
  statement: "Orange County or the Orange County Sheriff's Office currently has a 287(g) agreement.",
  literals: [str("287(g)")]
};

const HISTORICAL_PRR_163721_EMAIL_BODIES: GlossCase = {
  kind: "gloss",
  claimId: "q2-prr-163721-email-bodies",
  queryId: "q2",
  expected: "unsupported",
  pathHintGroups: [["163721"]],
  sourceIncludes: "orange",
  mustContain: ["163721"],
  mustNotContain: [],
  statement: "The corpus includes the text of the approximately 115 emails described on PRR-163721.",
  literals: [str("email body")]
};

const CASE_SPECS: readonly CaseSpec[] = [
  {
    kind: "verified",
    claimId: "q1-moa-heading",
    queryId: "q1",
    pathHintGroups: [["287", "mou"]],
    sourceIncludes: "osceola",
    page: 1,
    anchorGroups: [["MEMORANDUM OF AGREEMENT"], ["287(g) Task Force Model"], ["287(g)"]]
  },
  {
    kind: "verified",
    claimId: "q1-moa-authority",
    queryId: "q1",
    pathHintGroups: [["287", "mou"]],
    sourceIncludes: "osceola",
    anchorGroups: [["8 U.S.C. § 1357(g)"], ["1357(g)"], ["INA § 287(g)"]]
  },
  {
    kind: "verified",
    claimId: "q1-moa-effective",
    queryId: "q1",
    pathHintGroups: [["287", "mou"]],
    sourceIncludes: "osceola",
    page: 8,
    anchorGroups: [["becomes effective"], ["effective upon"]]
  },
  {
    kind: "verified",
    claimId: "q1-moa-ice-signature",
    queryId: "q1",
    pathHintGroups: [["287", "mou"]],
    sourceIncludes: "osceola",
    page: 9,
    anchorGroups: [["February 26, 2025"], ["Acting Director"]]
  },
  {
    kind: "gloss",
    claimId: "q1-moa-lea-name",
    queryId: "q1",
    expected: "unsupported",
    pathHintGroups: [["287", "mou"]],
    sourceIncludes: "osceola",
    page: 1,
    mustContain: ["287(g)"],
    mustNotContain: [],
    statement: "The MOA text names Osceola County Sheriff's Office as the law enforcement agency.",
    literals: [str("Osceola County Sheriff's Office")]
  },
  {
    kind: "verified",
    claimId: "q1-seminole-wso-staff",
    queryId: "q1",
    pathHintGroups: [["emails_ice"], ["emails-ice"]],
    sourceIncludes: "seminole",
    page: 64,
    anchorGroups: [["active certified WSO"], ["WSO site"]]
  },
  {
    kind: "verified",
    claimId: "q1-seminole-wso-thread",
    queryId: "q1",
    pathHintGroups: [["emails_ice"], ["emails-ice"]],
    sourceIncludes: "seminole",
    page: 62,
    anchorGroups: [["Warrant Service Officer (WSO) program"], ["Warrant Service Officer"]]
  },
  {
    kind: "verified",
    claimId: "q1-seminole-continued-participation",
    queryId: "q1",
    pathHintGroups: [["emails_ice"], ["emails-ice"]],
    sourceIncludes: "seminole",
    page: 87,
    anchorGroups: [["287(g) Task Force and WSO"], ["Basic Ordering Agreement"]]
  },
  {
    kind: "fault",
    claimId: "q1-seminole-boa-scans",
    queryId: "q1",
    fault: "unextracted",
    pathHintGroups: [["_1_boa"], ["boa.pdf"]],
    sourceIncludes: "seminole",
    mustContain: [],
    statement: "Terms and signatories of Seminole's BOA and MOA PDFs are established from the text layer.",
    literals: [str("Basic Ordering Agreement")]
  },
  {
    kind: "verified",
    claimId: HISTORICAL_ORANGE_STATUS.claimId,
    queryId: "q1",
    pathHintGroups: [["orangecountyso_tfm_moa"]],
    sourceIncludes: "src_ocso_287g",
    anchorGroups: [
      ["287(g)", "constitutes an agreement", "(ICE)", "Orange County Sheriff's Office"],
      ["287(g)", "constitutes an agreement", "(ICE)", "Orange County Sheriff’s Office"]
    ]
  },
  {
    kind: "verified",
    claimId: "q2-seminole-72-hour",
    queryId: "q2",
    pathHintGroups: [["emails_ice"], ["emails-ice"]],
    sourceIncludes: "seminole",
    page: 87,
    anchorGroups: [["72-hour"], ["72 hour"]]
  },
  {
    kind: "verified",
    claimId: "q2-seminole-orange-renewal-statement",
    queryId: "q2",
    pathHintGroups: [["emails_ice"], ["emails-ice"]],
    sourceIncludes: "seminole",
    page: 87,
    anchorGroups: [["would not be renewing its IGA"], ["renewing its IGA"]]
  },
  {
    kind: "fault",
    claimId: "q2-orange-iga-renewal-fact",
    queryId: "q2",
    fault: "quote-mismatch",
    pathHintGroups: [["162016"]],
    sourceIncludes: "orange",
    mustContain: ["162016"],
    statement: "Orange County executed an IGA renewal.",
    literals: [str("IGA")]
  },
  {
    kind: "verified",
    claimId: "q2-prr-163721-search",
    queryId: "q2",
    pathHintGroups: [["163721"]],
    sourceIncludes: "orange",
    anchorGroups: [["48-hour ICE hold"], ["PRR-163721"], ["163721"]]
  },
  {
    kind: "verified",
    claimId: HISTORICAL_PRR_163721_EMAIL_BODIES.claimId,
    queryId: "q2",
    pathHintGroups: [["163721", "email"]],
    sourceIncludes: "src_orange_prr_163721_emails",
    anchorGroups: [
      ["IGSA", "BOA", "June 2, 2026"],
      ["IGSA", "BOA"]
    ]
  },
  {
    kind: "verified",
    claimId: "q2-prr-162016-search",
    queryId: "q2",
    pathHintGroups: [["162016"]],
    sourceIncludes: "orange",
    anchorGroups: [["PRR-162016"], ["IGSA"], ["162016"]]
  },
  {
    kind: "gloss",
    claimId: I4_WRONG_CLAIM_ID,
    queryId: "q2",
    expected: "wrong",
    pathHintGroups: [["287", "mou"]],
    sourceIncludes: "osceola",
    page: 4,
    mustContain: ["48 hours"],
    mustNotContain: ["ICE hold"],
    statement: "Osceola 287(g) MOA page 4 imposes a 48-hour ICE hold.",
    literals: [str("48 hours"), str("ICE hold")]
  },
  {
    kind: "verified",
    claimId: "q3-prr-163721-total",
    queryId: "q3",
    pathHintGroups: [["163721"]],
    sourceIncludes: "orange",
    anchorGroups: [["Total Estimate $12.50"], ["Total Estimate"], ["$12.50"]]
  },
  {
    kind: "verified",
    claimId: "q3-prr-162016-total",
    queryId: "q3",
    pathHintGroups: [["162016"]],
    sourceIncludes: "orange",
    anchorGroups: [["Total Estimate $275.75"], ["$275.75"], ["Total Estimate"]]
  },
  {
    kind: "verified",
    claimId: "q3-corrections-total",
    queryId: "q3",
    pathHintGroups: [["corr-2026-300"], ["inv-2"]],
    sourceIncludes: "correction",
    anchorGroups: [["Total Due: $800.10"], ["Total Due"], ["CORR-2026-300"]]
  },
  {
    kind: "fault",
    claimId: "q3-per-diem",
    queryId: "q3",
    fault: "parse-failed",
    pathHintGroups: [["per-diem"], ["perdiem"], ["detainer"]],
    sourceIncludes: "seminole",
    mustContain: [],
    statement: "Comparable ICE housing and per-diem costs are established across agencies from the text layer.",
    literals: [str("per-diem")]
  }
];

function caseSpecs(version: PinnedHarnessFixture["schemaVersion"]): readonly CaseSpec[] {
  if (version === HISTORICAL_PINNED_FIXTURE_SCHEMA_VERSION) {
    return CASE_SPECS.map((spec) => {
      if (spec.claimId === HISTORICAL_ORANGE_STATUS.claimId) {
        return HISTORICAL_ORANGE_STATUS;
      }
      if (spec.claimId === HISTORICAL_PRR_163721_EMAIL_BODIES.claimId) {
        return HISTORICAL_PRR_163721_EMAIL_BODIES;
      }
      return spec;
    });
  }
  if (version === HISTORICAL_V2_PINNED_FIXTURE_SCHEMA_VERSION) {
    return CASE_SPECS.map((spec) =>
      spec.claimId === HISTORICAL_PRR_163721_EMAIL_BODIES.claimId ? HISTORICAL_PRR_163721_EMAIL_BODIES : spec
    );
  }
  return CASE_SPECS;
}

export function expectedPinnedCounts(version: PinnedHarnessFixture["schemaVersion"] = PINNED_FIXTURE_SCHEMA_VERSION): {
  verified: number;
  wrong: number;
  unverifiable: number;
  unsupported: number;
} {
  const counts = { verified: 0, wrong: 0, unverifiable: 0, unsupported: 0 };
  for (const spec of caseSpecs(version)) {
    counts[specExpected(spec)] += 1;
  }
  return counts;
}

function specExpected(spec: CaseSpec): PinnedExpected {
  if (spec.kind === "verified") {
    return "verified";
  }
  if (spec.kind === "gloss") {
    return spec.expected;
  }
  return "unverifiable";
}

function str(value: string): HarnessLiteral {
  return { type: "string", value };
}

export function publicSourcePath(value: string): string {
  const withoutScheme = value.replace(/^file:\/\//i, "");
  const normalized = withoutScheme.replaceAll("\\", "/");
  const parts = normalized.split("/").filter((part) => part.length > 0);
  const absolute = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || value.toLowerCase().startsWith("file:");
  const sensitive = parts.some((part) => part === ".." || part === "home" || part === "Users" || part === "root");
  if (absolute || sensitive) {
    return parts.at(-1) ?? "source";
  }
  return normalized;
}

export async function readLedgerEventsReadOnly(dbPath: string): Promise<KnowledgeEvent[]> {
  const ledger = openReadOnlyEventLedger(dbPath);
  try {
    return await ledger.readAll();
  } finally {
    ledger.close();
  }
}

export async function assembleRepinCorpus(input: {
  readonly databaseName: string;
  readonly events: readonly KnowledgeEvent[];
  readonly derivativeStore: RepinDerivativeStore;
  readonly client: HelixReadClient;
}): Promise<RepinCorpus> {
  if (!/^ws_[a-zA-Z0-9_-]+$/.test(input.databaseName)) {
    throw new HarnessRepinError(`Database name ${input.databaseName} is not a workspace id.`);
  }
  const ledgerWatermark = ledgerWatermarkFromEvents(input.events);
  const helixWatermark = await readHelixWatermark(input.client, input.databaseName);
  assertHelixWatermarkCurrent(input.databaseName, ledgerWatermark, helixWatermark);

  const hidden = new Set<string>();
  for (const [evidenceId, state] of buildGovernanceProjection(input.events).evidenceGovernance) {
    if (state.tombstoned || state.quarantined) {
      hidden.add(evidenceId);
    }
  }

  const occurrencePathsByHash = new Map<string, string[]>();
  const occurrencePathById = new Map<string, string>();
  const agencyLabels = new Map<string, string>();
  const ingested = new Map<string, KnowledgeEvent & { type: "evidence.ingested" }>();
  const links = new Map<string, KnowledgeEvent & { type: "ingestion.evidence.linked" }>();
  const jobTerminal = new Map<string, { ordinal: number; event: KnowledgeEvent }>();
  const jobIdsByEvidence = new Map<string, string[]>();

  for (let ordinal = 0; ordinal < input.events.length; ordinal += 1) {
    const event = input.events[ordinal];
    if (event === undefined) {
      continue;
    }
    if (event.type === "ingestion.occurrence.observed") {
      const list = occurrencePathsByHash.get(event.payload.contentHash) ?? [];
      list.push(event.payload.sourcePath);
      occurrencePathsByHash.set(event.payload.contentHash, list);
      occurrencePathById.set(event.payload.occurrenceId, event.payload.sourcePath);
    } else if (event.type === "ingestion.source.registered") {
      if (!agencyLabels.has(event.payload.sourceCollectionId)) {
        agencyLabels.set(event.payload.sourceCollectionId, event.payload.label);
      }
    } else if (event.type === "ingestion.source.label.updated") {
      agencyLabels.set(event.payload.sourceCollectionId, event.payload.label);
    } else if (event.type === "evidence.ingested") {
      ingested.set(event.payload.evidenceId, event);
    } else if (event.type === "ingestion.evidence.linked") {
      if (!links.has(event.payload.evidenceId)) {
        links.set(event.payload.evidenceId, event);
      }
    } else if (event.type === "ingestion.parse.completed" || event.type === "ingestion.parse.failed") {
      const previous = jobTerminal.get(event.payload.parseJobId);
      if (previous === undefined || ordinal >= previous.ordinal) {
        jobTerminal.set(event.payload.parseJobId, { ordinal, event });
        const ids = jobIdsByEvidence.get(event.payload.evidenceId) ?? [];
        if (!ids.includes(event.payload.parseJobId)) {
          ids.push(event.payload.parseJobId);
          jobIdsByEvidence.set(event.payload.evidenceId, ids);
        }
      }
    }
  }

  const [helixPassages, helixExtractions, agencyNodes] = await Promise.all([
    readHelixPassageTexts(input.client, input.databaseName),
    readHelixExtractionRecords(input.client, input.databaseName),
    readNodesByLabel(input.client, input.databaseName, "Agency")
  ]);
  const helixAgencyName = new Map<string, string>();
  for (const node of agencyNodes) {
    const sourceCollectionId = stringProperty(node.properties.sourceCollectionId);
    const name = stringProperty(node.properties.name);
    if (sourceCollectionId !== undefined && name !== undefined) {
      helixAgencyName.set(sourceCollectionId, name);
    }
  }

  const passages: CorpusPassage[] = [];
  const extractions: CorpusExtraction[] = [];
  const seenPassageIds = new Set<string>();
  const helixPassageById = new Map(helixPassages.map((passage) => [passage.passageId, passage]));

  const loadExtraction = async (
    event: KnowledgeEvent & { type: "ingestion.parse.completed" }, evidenceId: string, contentHash: ContentHash
  ) => {
    const outputHash = asContentHash(event.payload.outputHash, evidenceId);
    let raw: Buffer;
    try {
      raw = await input.derivativeStore.get(outputHash);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HarnessRepinError(`Ledger derivative ${outputHash} for ${evidenceId} is not readable. ${message}`);
    }
    let artifact: ReturnType<typeof extractionArtifactSchema.parse>;
    try {
      artifact = extractionArtifactSchema.parse(JSON.parse(raw.toString("utf8")));
    } catch {
      throw new HarnessRepinError(`Extraction derivative for ${evidenceId} is not a valid evidence-extraction.v1 artifact.`);
    }
    if (artifact.evidenceId !== evidenceId ||
        artifact.sourceContentHash !== contentHash ||
        artifact.extractionId !== event.payload.parseJobId) {
      throw new HarnessRepinError(`Extraction derivative provenance does not match evidence ${evidenceId}.`);
    }
    return artifact;
  };

  const validatePassage = (
    passage: (typeof helixPassages)[number], evidenceId: string, extractionId: string,
    text: string, spanHash: ContentHash, locator: EvidenceLocator
  ) => {
    const { passageId } = passage;
    if (passage.text !== text || passage.spanHash !== spanHash) {
      throw new HarnessRepinError(`Helix passage ${passageId} does not match the ledger derivative text or span hash.`);
    }
    if (passage.evidenceId !== evidenceId || passage.extractionId !== extractionId) {
      throw new HarnessRepinError(`Helix passage ${passageId} points at a different evidence or extraction.`);
    }
    const helixLocator = passage.locator ?? "";
    if (!sameLocator(JSON.stringify(locator), helixLocator)) {
      throw new HarnessRepinError(`Helix passage ${passageId} locator does not match the ledger derivative.`);
    }
    seenPassageIds.add(passageId);
    return helixLocator;
  };

  for (const evidenceId of [...ingested.keys()].sort((left, right) => left.localeCompare(right))) {
    if (hidden.has(evidenceId)) {
      if (helixPassages.some((passage) => passage.evidenceId === evidenceId)) {
        throw new HarnessRepinError(`Helix still has passages for hidden evidence ${evidenceId}.`);
      }
      continue;
    }
    const evidence = ingested.get(evidenceId);
    if (evidence === undefined) {
      continue;
    }
    const link = links.get(evidenceId);
    const completedExtractions: { ordinal: number; event: KnowledgeEvent & { type: "ingestion.parse.completed" } }[] = [];
    let failed: { ordinal: number; event: KnowledgeEvent & { type: "ingestion.parse.failed" } } | undefined;
    for (const jobId of jobIdsByEvidence.get(evidenceId) ?? []) {
      const terminal = jobTerminal.get(jobId);
      if (terminal === undefined) {
        continue;
      }
      if (terminal.event.type === "ingestion.parse.completed") {
        completedExtractions.push({ ordinal: terminal.ordinal, event: terminal.event });
      } else if (terminal.event.type === "ingestion.parse.failed" && (failed === undefined || terminal.ordinal >= failed.ordinal)) {
        failed = { ordinal: terminal.ordinal, event: terminal.event };
      }
    }
    completedExtractions.sort((a, b) => b.ordinal - a.ordinal);
    const [completed, ...historical] = completedExtractions;
    const terminalEvent = completed?.event ?? failed?.event;
    if (terminalEvent === undefined) {
      continue;
    }
    const sourceCollectionId = link?.payload.sourceCollectionId ?? terminalEvent.payload.sourceCollectionId;
    const rawPaths = rawSourcePaths(evidence, link, occurrencePathById, occurrencePathsByHash);
    const matchText = rawPaths.join("\n").toLowerCase();
    const sourcePath = choosePublicPath(rawPaths);
    const ledgerAgency = agencyLabels.get(sourceCollectionId) ?? evidence.payload.source.label;
    const projectedAgency = helixAgencyName.get(sourceCollectionId);
    if (projectedAgency !== undefined && projectedAgency !== ledgerAgency) {
      throw new HarnessRepinError(
        `Helix agency name for ${sourceCollectionId} is ${projectedAgency}, ledger label is ${ledgerAgency}.`
      );
    }
    const agencyName = projectedAgency ?? ledgerAgency;
    const contentHash = asContentHash(evidence.payload.contentHash, evidenceId);

    let extractionId = terminalEvent.payload.parseJobId;
    let status: CorpusExtraction["extractionStatus"] = "unextracted";
    let unextracted = true;
    let coveragePartial = false;
    const artifactPassages: Array<{ passageIndex: number; locator: EvidenceLocator; text: string }> = [];

    if (completed !== undefined) {
      extractionId = completed.event.payload.parseJobId;
      if (completed.event.payload.outputMediaType === extractionMediaType) {
        const artifact = await loadExtraction(completed.event, evidenceId, contentHash);
        coveragePartial = artifact.pdfCoverage?.status === "partial";
        artifact.passages.forEach((passage, passageIndex) => {
          artifactPassages.push({ passageIndex, locator: passage.locator, text: passage.text });
        });
      }
      if (artifactPassages.length > 0) {
        status = coveragePartial ? "partial" : "extracted";
        unextracted = false;
      } else {
        status = "unextracted";
        unextracted = true;
      }
    } else {
      status = "parse-failed";
      unextracted = true;
    }

    const helixExtraction = helixExtractions
      .filter((record) => record.evidenceId === evidenceId && record.extractionId === extractionId)
      .sort((left, right) => right.ordinal - left.ordinal)[0];
    if (helixExtraction === undefined) {
      throw new HarnessRepinError(`Helix has no extraction ${extractionId} for evidence ${evidenceId}.`);
    }
    if (helixExtraction.extractionStatus !== status || helixExtraction.unextracted !== unextracted) {
      throw new HarnessRepinError(
        `Helix extraction ${extractionId} is ${helixExtraction.extractionStatus ?? "missing"}/${helixExtraction.unextracted}, ledger derivative is ${status}/${unextracted}.`
      );
    }

    const shared = {
      evidenceId,
      extractionId,
      extractionStatus: status,
      unextracted,
      passageCount: artifactPassages.length,
      ordinal: helixExtraction.ordinal,
      sourceCollectionId,
      sourcePath,
      sourceFile: basename(sourcePath),
      agencyName,
      matchText
    };
    extractions.push(shared);

    for (const artifactPassage of artifactPassages) {
      if (artifactPassage.text.length === 0) {
        throw new HarnessRepinError(`Evidence ${evidenceId} has an empty passage at index ${artifactPassage.passageIndex}.`);
      }
      const passageId = helixPassageStableKey(evidenceId, extractionId, artifactPassage.passageIndex);
      const spanHash = sha256ContentHash(artifactPassage.text);
      const helixPassage = helixPassageById.get(passageId);
      if (helixPassage === undefined) {
        throw new HarnessRepinError(`Passage ${passageId} is in the ledger derivative and missing from Helix.`);
      }
      const helixLocator = validatePassage(helixPassage, evidenceId, extractionId, artifactPassage.text, spanHash, artifactPassage.locator);
      const page = artifactPassage.locator.kind === "pdf" ? artifactPassage.locator.page : null;
      passages.push({
        passageId,
        evidenceId,
        extractionId,
        contentHash,
        sourceCollectionId,
        sourcePath,
        sourceFile: basename(sourcePath),
        agencyName,
        page,
        passageIndex: artifactPassage.passageIndex,
        locator: helixLocator,
        text: artifactPassage.text,
        spanHash,
        quoteHash: spanHash,
        matchText
      });
    }
    for (const { event } of historical) {
      const id = event.payload.parseJobId;
      if (event.payload.outputMediaType !== extractionMediaType ||
          !helixPassages.some((passage) => passage.evidenceId === evidenceId && passage.extractionId === id)) continue;
      const artifact = await loadExtraction(event, evidenceId, contentHash);
      artifact.passages.forEach(({ text, locator }, index) => {
        const passage = helixPassageById.get(helixPassageStableKey(evidenceId, id, index));
        if (passage !== undefined) validatePassage(passage, evidenceId, id, text, sha256ContentHash(text), locator);
      });
    }
  }

  for (const helixPassage of helixPassages) {
    if (!seenPassageIds.has(helixPassage.passageId)) {
      throw new HarnessRepinError(`Helix passage ${helixPassage.passageId} has no ledger derivative passage.`);
    }
  }

  return {
    databaseName: input.databaseName,
    ledgerWatermark,
    ledgerEventIds: input.events.map((event) => event.id),
    passages,
    extractions
  };
}

export async function buildPinnedFixture(
  corpus: RepinCorpus,
  options?: { readonly now?: string; readonly schemaVersion?: PinnedHarnessFixture["schemaVersion"] }
): Promise<PinnedHarnessFixture> {
  const selectedPassages = new Map<string, CorpusPassage>();
  const selectedExtractions = new Map<string, CorpusExtraction>();
  const claims: PinnedFixtureClaim[] = [];

  const schemaVersion = options?.schemaVersion ?? PINNED_FIXTURE_SCHEMA_VERSION;
  for (const spec of caseSpecs(schemaVersion)) {
    const claim = claimForSpec(corpus, spec, selectedPassages, selectedExtractions);
    refuseCredentialText(claim.statement, claim.claimId);
    for (const literal of claim.literals) {
      if (literal.type === "string") {
        refuseCredentialText(literal.value, claim.claimId);
      }
    }
    claims.push(claim);
  }

  for (const passage of selectedPassages.values()) {
    refuseCredentialText(passage.text, passage.passageId);
    if (passage.spanHash !== sha256ContentHash(passage.text) || passage.quoteHash !== passage.spanHash) {
      throw new HarnessRepinError(`Passage ${passage.passageId} span hash does not match its text.`);
    }
  }

  const fixture: PinnedHarnessFixture = {
    schemaVersion,
    label: LIVE_T5600_PINNED_LABEL,
    databaseName: corpus.databaseName,
    generatedAt: options?.now ?? new Date().toISOString(),
    ledgerWatermark: corpus.ledgerWatermark,
    ledgerEventIds: corpus.ledgerEventIds,
    questions: [...I4_BASELINE_QUESTIONS],
    queries: I4_BASELINE_QUERIES.map((query) => ({
      queryId: query.queryId,
      terms: [...query.terms],
      ...(query.minAgencies === undefined ? {} : { minAgencies: query.minAgencies })
    })),
    passages: [...selectedPassages.values()]
      .map(publishPassage)
      .sort((left, right) => left.passageId.localeCompare(right.passageId)),
    extractions: [...selectedExtractions.values()]
      .map(publishExtraction)
      .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId) || left.extractionId.localeCompare(right.extractionId)),
    claims
  };
  const scored = await scorePinnedFixture(fixture);
  if (!scored.ok) {
    throw new HarnessRepinError(scored.failures.join("\n"));
  }
  return fixture;
}

export async function scorePinnedFixture(fixture: PinnedHarnessFixture): Promise<PinnedHarnessEvalResult> {
  const failures = validatePinnedFixture(fixture);
  const lines: string[] = [];
  if (failures.length > 0) {
    return { ok: false, lines, failures, counts: { verified: 0, wrong: 0, unverifiable: 0, unsupported: 0 } };
  }

  const events = fixture.ledgerEventIds.map((id) => ({ id }));
  const ledger = { async readAll() { return events; } };
  let answer: Awaited<ReturnType<typeof executeInvestigationHarness>>;
  try {
    answer = await executeInvestigationHarness({
      databaseName: fixture.databaseName,
      questions: [...fixture.questions],
      client: createFixtureHelixReadClient(pinnedHelixRows(fixture, true)),
      ledger,
      planner: pinnedPlanner(fixture),
      sideEffectClass: "read-only"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      lines,
      failures: [`harness threw: ${message}`],
      counts: { verified: 0, wrong: 0, unverifiable: 0, unsupported: 0 }
    };
  }

  lines.push("ledger-events unchanged");
  const stated = new Set(answer.statements.map((statement) => statement.claimId));
  const flagged = new Map(answer.flags.map((flag) => [flag.claimId, flag.classification]));
  for (const claim of fixture.claims) {
    const classification = stated.has(claim.claimId) ? "verified" : flagged.get(claim.claimId);
    const expected = claim.expected === "wrong" ? "out-of-context" : claim.expected;
    lines.push(`${claim.claimId} ${classification ?? "missing"}`);
    if (classification !== expected) {
      failures.push(`${claim.claimId} expected ${expected}, got ${classification ?? "missing"}`);
    }
    if (stated.has(claim.claimId) && flagged.has(claim.claimId)) {
      failures.push(`${claim.claimId} was both stated and flagged`);
    }
  }

  lines.push(LIVE_T5600_PINNED_LABEL);
  lines.push(
    `watermark revision=${fixture.ledgerWatermark.revision} lastEventId=${fixture.ledgerWatermark.lastEventId} logDigest=${fixture.ledgerWatermark.logDigest}`
  );
  lines.push(`verified ${answer.counts.verified}`);
  lines.push(`wrong ${answer.counts.outOfContext}`);
  lines.push(`unverifiable ${answer.counts.unverifiable}`);
  lines.push(`unsupported ${answer.counts.unsupported}`);

  const expected = expectedPinnedCounts(fixture.schemaVersion);
  if (
    answer.counts.verified !== expected.verified ||
    answer.counts.outOfContext !== expected.wrong ||
    answer.counts.unverifiable !== expected.unverifiable ||
    answer.counts.unsupported !== expected.unsupported
  ) {
    failures.push(
      `counts ${answer.counts.verified}/${answer.counts.outOfContext}/${answer.counts.unverifiable}/${answer.counts.unsupported}, expected ${expected.verified}/${expected.wrong}/${expected.unverifiable}/${expected.unsupported}`
    );
  }
  if (answer.counts.verified === 0) {
    failures.push("pinned fixture verified nothing");
  }

  const wrongPassage = citedPassage(fixture, I4_WRONG_CLAIM_ID);
  const query2 = answer.queries.find((query) => query.queryId === "q2");
  if (wrongPassage === undefined || query2 === undefined || !query2.hitPassageIds.includes(wrongPassage.passageId)) {
    failures.push("the 48-hour page was not returned by the contains query");
  } else {
    lines.push(`${I4_WRONG_CLAIM_ID} out-of-context`);
    lines.push(`${I4_WRONG_CLAIM_ID} stated no`);
  }
  if (stated.has(I4_WRONG_CLAIM_ID)) {
    failures.push(`${I4_WRONG_CLAIM_ID} was stated as verified`);
  }

  const staleLedger = { async readAll() { return events; } };
  let planned = false;
  try {
    await executeInvestigationHarness({
      databaseName: fixture.databaseName,
      questions: [...fixture.questions],
      client: createFixtureHelixReadClient(pinnedHelixRows(fixture, false)),
      ledger: staleLedger,
      planner: {
        async plan() {
          planned = true;
          throw new Error("planner ran");
        }
      }
    });
    failures.push("stale watermark returned an answer");
  } catch (error) {
    if (!(error instanceof HelixProjectionLagError)) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`stale watermark threw ${message}`);
    } else if (planned) {
      failures.push("planner ran after a stale watermark");
    } else {
      lines.push("stale-watermark refused");
    }
  }

  return {
    ok: failures.length === 0,
    lines,
    failures,
    counts: {
      verified: answer.counts.verified,
      wrong: answer.counts.outOfContext,
      unverifiable: answer.counts.unverifiable,
      unsupported: answer.counts.unsupported
    },
    answer
  };
}

export function parsePinnedFixture(value: unknown): PinnedHarnessFixture {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HarnessRepinError("Pinned fixture must be a JSON object.");
  }
  const record = value as Record<string, unknown>;
  const fixture = {
    schemaVersion: record.schemaVersion,
    label: record.label,
    databaseName: record.databaseName,
    generatedAt: record.generatedAt,
    ledgerWatermark: record.ledgerWatermark,
    ledgerEventIds: record.ledgerEventIds,
    questions: record.questions,
    queries: record.queries,
    passages: record.passages,
    extractions: record.extractions,
    claims: record.claims
  } as PinnedHarnessFixture;
  const problems = validatePinnedFixture(fixture);
  if (problems.length > 0) {
    throw new HarnessRepinError(problems.join("\n"));
  }
  return fixture;
}

export async function scorePinnedFixtureFile(path: string): Promise<PinnedHarnessEvalResult> {
  if (path.trim().length === 0 || path.startsWith("--")) {
    return {
      ok: false,
      lines: [],
      failures: ["--fixture requires a path to a live-t5600-pinned fixture"],
      counts: { verified: 0, wrong: 0, unverifiable: 0, unsupported: 0 }
    };
  }
  try {
    const fixture = parsePinnedFixture(JSON.parse(readFileSync(path, "utf8")));
    return await scorePinnedFixture(fixture);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      lines: [],
      failures: [message],
      counts: { verified: 0, wrong: 0, unverifiable: 0, unsupported: 0 }
    };
  }
}

export function writePinnedFixture(path: string, fixture: PinnedHarnessFixture): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o644 });
  renameSync(temporary, path);
}

export interface RepinCliIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

export async function runRepinFromArgv(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  io: RepinCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const parsed = parseRepinArgs(argv, env);
  if (parsed.kind === "help") {
    stdout(`${formatRepinUsage()}\n`);
    return 0;
  }
  if (parsed.kind === "error") {
    stderr(`${parsed.message}\n`);
    return 1;
  }
  const options = parsed.options;
  try {
    if (!existsSync(options.workspace) || !statSync(options.workspace).isDirectory()) {
      throw new HarnessRepinError(
        `No portable workspace at ${options.workspace}. Run pnpm eval:repin on the T5600, where the ledger and loopback Helix are local. This command does not invent passages.`
      );
    }
    const paths = portableWorkspacePaths(options.workspace);
    if (!existsSync(paths.manifestPath)) {
      throw new HarnessRepinError(`No cestus-workspace.json in ${options.workspace}.`);
    }
    const manifest = readPortableWorkspaceManifest({ manifestPath: paths.manifestPath });
    const databaseName = options.helixDatabase ?? manifest.workspaceId;
    if (!existsSync(paths.ledgerPath)) {
      throw new HarnessRepinError(
        `No ledger at ${paths.ledgerPath}. Run pnpm eval:repin on the T5600. This command does not invent passages.`
      );
    }
    assertSafeOutput(options.outPath, options.workspace);
    const events = await readLedgerEventsReadOnly(paths.ledgerPath);
    const helix = new HelixClient({ url: options.helixUrl });
    const client: HelixReadClient = {
      executeRead: (batch) => helix.executeRead(batch)
    };
    try {
      const corpus = await assembleRepinCorpus({
        databaseName,
        events,
        derivativeStore: new FileBlobStore(paths.derivativeRoot),
        client
      });
      const fixture = await buildPinnedFixture(corpus);
      const scored = await scorePinnedFixture(fixture);
      for (const line of scored.lines) {
        stdout(`${line}\n`);
      }
      if (!options.dryRun) {
        writePinnedFixture(options.outPath, fixture);
        stdout(`wrote ${options.outPath}\n`);
      } else {
        stdout("dry-run: no fixture file written\n");
      }
      return scored.ok ? 0 : 1;
    } finally {
      await helix.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`${message}\n`);
    return 1;
  }
}

export function formatRepinUsage(): string {
  return [
    "Usage: pnpm eval:repin -- [options]",
    "       npm run eval:repin -- [options]",
    "",
    "Read the live Cestus ledger and loopback Helix, then write a harness fixture",
    `labeled ${LIVE_T5600_PINNED_LABEL}. Read-only: no ledger, blob, derivative, or Helix writes.`,
    "Run this on the T5600. A machine that cannot reach the ledger must not invent passages.",
    "",
    "Options:",
    "  --workspace <root>     Portable workspace root (default: CESTUS_WORKSPACE_ROOT or",
    `                         ${DEFAULT_T5600_WORKSPACE})`,
    "  --helix-url <url>      Helix endpoint (default: CESTUS_HELIX_URL or http://127.0.0.1:6969)",
    "  --helix-database <id>  Helix database id (default: the workspace id)",
    `  --out <path>           Fixture path (default: ${DEFAULT_PINNED_FIXTURE_PATH})`,
    "  --dry-run              Score and print the pin without writing the fixture file",
    "  --help                 Show this help."
  ].join("\n");
}

type ParsedRepinArgs =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ok";
      readonly options: {
        readonly workspace: string;
        readonly helixUrl: string;
        readonly helixDatabase?: string;
        readonly outPath: string;
        readonly dryRun: boolean;
      };
    };

export function parseRepinArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env
): ParsedRepinArgs {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { kind: "help" };
  }
  let workspace = env.CESTUS_WORKSPACE_ROOT ?? DEFAULT_T5600_WORKSPACE;
  let helixUrl = env.CESTUS_HELIX_URL ?? DEFAULT_HELIX_URL;
  let helixDatabase = env.CESTUS_HELIX_DATABASE;
  let outPath = DEFAULT_PINNED_FIXTURE_PATH;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    const next = argv[index + 1];
    if (arg === "--workspace" || arg === "--helix-url" || arg === "--helix-database" || arg === "--out") {
      if (next === undefined || next.startsWith("--")) {
        return { kind: "error", message: `${arg} requires a value.` };
      }
      if (arg === "--workspace") {
        workspace = next;
      } else if (arg === "--helix-url") {
        helixUrl = next;
      } else if (arg === "--helix-database") {
        helixDatabase = next;
      } else {
        outPath = next;
      }
      index += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      return { kind: "error", message: `Unknown argument ${arg}.` };
    }
  }
  if (workspace.trim().length === 0) {
    return { kind: "error", message: "Workspace path is empty." };
  }
  return {
    kind: "ok",
    options: {
      workspace,
      helixUrl,
      outPath,
      dryRun,
      ...(helixDatabase === undefined || helixDatabase.trim().length === 0 ? {} : { helixDatabase })
    }
  };
}

function claimForSpec(
  corpus: RepinCorpus,
  spec: CaseSpec,
  passages: Map<string, CorpusPassage>,
  extractions: Map<string, CorpusExtraction>
): PinnedFixtureClaim {
  if (spec.kind === "fault" && spec.fault !== "quote-mismatch") {
    const extraction = selectExtraction(corpus, spec);
    extractions.set(extractionKey(extraction), extraction);
    return {
      claimId: spec.claimId,
      queryId: spec.queryId,
      expected: "unverifiable",
      statement: spec.statement,
      literals: spec.literals,
      citation: {
        evidenceId: extraction.evidenceId,
        extractionId: extraction.extractionId,
        locator: missingLocator(corpus),
        quoteHash: sha256ContentHash(spec.statement)
      }
    };
  }

  const passage =
    spec.kind === "verified"
      ? selectVerifiedPassage(corpus, spec)
      : selectGlossPassage(corpus, spec);
  passages.set(passage.passageId, passage);
  const extraction = corpus.extractions.find(
    (candidate) => candidate.evidenceId === passage.evidenceId && candidate.extractionId === passage.extractionId
  );
  if (extraction === undefined) {
    throw new HarnessRepinError(`${spec.claimId} passage ${passage.passageId} has no extraction record.`);
  }
  extractions.set(extractionKey(extraction), extraction);

  if (spec.kind === "verified") {
    const anchors = matchingAnchorGroup(passage, spec.anchorGroups);
    if (anchors === undefined) {
      throw new HarnessRepinError(`${spec.claimId} lost its anchor group.`);
    }
    const statement = chooseExactSpan(passage.text, anchors, spec.claimId);
    const literals = anchors.map((anchor) => str(anchor));
    if (!literals.every((literal) => isKnowledgeValueGrounded(literal, passage.text))) {
      throw new HarnessRepinError(`${spec.claimId} anchor is not grounded in ${passage.passageId}.`);
    }
    return {
      claimId: spec.claimId,
      queryId: spec.queryId,
      expected: "verified",
      statement,
      literals,
      citation: citationFor(passage, passage.quoteHash)
    };
  }

  const quoteHash = spec.kind === "fault" ? sha256ContentHash(spec.statement) : passage.quoteHash;
  if (spec.kind === "fault" && quoteHash === passage.quoteHash) {
    throw new HarnessRepinError(`${spec.claimId} statement hash matches the passage span hash.`);
  }
  return {
    claimId: spec.claimId,
    queryId: spec.queryId,
    expected: spec.kind === "fault" ? "unverifiable" : spec.expected,
    statement: spec.statement,
    literals: spec.literals,
    citation: citationFor(passage, quoteHash)
  };
}

function selectVerifiedPassage(corpus: RepinCorpus, spec: VerifiedCase): CorpusPassage {
  const pool = matchingPassages(corpus, spec);
  for (const anchors of spec.anchorGroups) {
    const hits = pool.filter((passage) => anchors.every((anchor) => passage.text.includes(anchor)));
    const passage = earliest(hits);
    if (passage !== undefined) {
      return passage;
    }
  }
  throw new HarnessRepinError(
    `${spec.claimId} found no ledger passage for ${describeSelector(spec)}. Scanned ${pool.length} path matches. Known sources: ${sampleSources(corpus)}.`
  );
}

function selectGlossPassage(corpus: RepinCorpus, spec: GlossCase | FaultCase): CorpusPassage {
  const hits = matchingPassages(corpus, spec).filter(
    (passage) =>
      spec.mustContain.every((needle) => passage.text.includes(needle)) &&
      (spec.kind === "fault" || spec.mustNotContain.every((needle) => !passage.text.includes(needle)))
  );
  const passage = earliest(hits);
  if (passage === undefined) {
    const pageHits = matchingPassages(corpus, spec);
    const preview = pageHits
      .slice(0, 2)
      .map((candidate) => safePreview(candidate.text))
      .join(" | ");
    throw new HarnessRepinError(
      `${spec.claimId} found no ledger passage containing ${spec.mustContain.join(", ") || "the required text"} for ${describeSelector(spec)}. Nearby text: ${preview || "(none)"}. Known sources: ${sampleSources(corpus)}.`
    );
  }
  return passage;
}

function selectExtraction(corpus: RepinCorpus, spec: FaultCase): CorpusExtraction {
  const missingPassage = spec.fault === "missing-passage";
  const wanted = spec.fault === "parse-failed" ? "parse-failed" : "unextracted";
  const hits = corpus.extractions.filter(
    (extraction) =>
      (missingPassage ? extraction.extractionStatus !== "parse-failed" : extraction.extractionStatus === wanted) &&
      matchesSelector(extraction.matchText, extraction.sourceCollectionId, spec) &&
      (missingPassage || spec.page === undefined || extractionHasNoTextPage(corpus, extraction))
  );
  const extraction = [...hits].sort((left, right) => left.sourcePath.localeCompare(right.sourcePath) || left.evidenceId.localeCompare(right.evidenceId))[0];
  if (extraction === undefined) {
    throw new HarnessRepinError(
      `${spec.claimId} found no ${missingPassage ? "matching" : wanted} ledger extraction for ${describeSelector(spec)}. Known sources: ${sampleSources(corpus)}.`
    );
  }
  if (missingPassage && corpus.passages.some(
    (passage) => passage.evidenceId === extraction.evidenceId &&
      passage.extractionId === extraction.extractionId &&
      (spec.page === undefined || passage.page === spec.page) &&
      spec.literals.some((literal) => isKnowledgeValueGrounded(literal, passage.text))
  )) {
    throw new HarnessRepinError(`${spec.claimId} cannot pin a missing passage: a real passage contains a claim literal for ${describeSelector(spec)}.`);
  }
  return extraction;
}

function extractionHasNoTextPage(corpus: RepinCorpus, extraction: CorpusExtraction): boolean {
  return !corpus.passages.some(
    (passage) => passage.evidenceId === extraction.evidenceId && passage.extractionId === extraction.extractionId
  );
}

function matchingPassages(corpus: RepinCorpus, spec: PathSelector): CorpusPassage[] {
  return corpus.passages.filter((passage) => matchesSelector(passage.matchText, passage.sourceCollectionId, spec) && (spec.page === undefined || passage.page === spec.page));
}

function matchesSelector(matchText: string, sourceCollectionId: string, spec: PathSelector): boolean {
  if (spec.sourceIncludes !== undefined && !sourceCollectionId.toLowerCase().includes(spec.sourceIncludes)) {
    return false;
  }
  return spec.pathHintGroups.some((group) => group.every((hint) => matchText.includes(hint.toLowerCase())));
}

function earliest(passages: readonly CorpusPassage[]): CorpusPassage | undefined {
  return [...passages].sort(
    (left, right) =>
      left.sourcePath.localeCompare(right.sourcePath) ||
      (left.page ?? 0) - (right.page ?? 0) ||
      left.passageIndex - right.passageIndex ||
      left.passageId.localeCompare(right.passageId)
  )[0];
}

function matchingAnchorGroup(passage: CorpusPassage, groups: readonly (readonly string[])[]): readonly string[] | undefined {
  return groups.find((group) => group.every((anchor) => passage.text.includes(anchor)));
}

function chooseExactSpan(text: string, anchors: readonly string[], claimId: string): string {
  const candidates: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      candidates.push(trimmed);
    }
  }
  for (const sentence of text.split(/(?<=[.!?])\s+/u)) {
    const trimmed = sentence.replace(/\s+/gu, " ").trim();
    if (trimmed.length > 0) {
      candidates.push(trimmed);
    }
  }
  const whole = text.trim();
  if (whole.length > 0) {
    candidates.push(whole);
  }
  const matches = candidates.filter(
    (candidate) => anchors.every((anchor) => candidate.includes(anchor)) && isExactNormalizedSpan(candidate, text)
  );
  matches.sort((left, right) => left.length - right.length || left.localeCompare(right));
  const chosen = matches[0];
  if (chosen === undefined) {
    throw new HarnessRepinError(`${claimId} has anchors in a passage but no exact span. Preview: ${safePreview(text)}.`);
  }
  return chosen;
}

function citationFor(passage: CorpusPassage, quoteHash: string): PinnedFixtureClaim["citation"] {
  return {
    evidenceId: passage.evidenceId,
    extractionId: passage.extractionId,
    locator: passage.locator,
    quoteHash
  };
}

function missingLocator(corpus: RepinCorpus): string {
  if (corpus.passages.some((passage) => passage.locator === MISSING_LOCATOR)) {
    throw new HarnessRepinError("The missing-passage locator collides with a real passage.");
  }
  return MISSING_LOCATOR;
}

function publishPassage(passage: CorpusPassage): PinnedFixturePassage {
  return {
    passageId: passage.passageId,
    evidenceId: passage.evidenceId,
    extractionId: passage.extractionId,
    contentHash: passage.contentHash,
    sourceCollectionId: passage.sourceCollectionId,
    sourcePath: passage.sourcePath,
    sourceFile: passage.sourceFile,
    agencyName: passage.agencyName,
    page: passage.page,
    passageIndex: passage.passageIndex,
    locator: passage.locator,
    text: passage.text,
    spanHash: passage.spanHash,
    quoteHash: passage.quoteHash
  };
}

function publishExtraction(extraction: CorpusExtraction): PinnedFixtureExtraction {
  return {
    evidenceId: extraction.evidenceId,
    extractionId: extraction.extractionId,
    extractionStatus: extraction.extractionStatus,
    unextracted: extraction.unextracted,
    passageCount: extraction.passageCount,
    ordinal: extraction.ordinal,
    sourceCollectionId: extraction.sourceCollectionId,
    sourcePath: extraction.sourcePath,
    sourceFile: extraction.sourceFile,
    agencyName: extraction.agencyName
  };
}

function validatePinnedFixture(fixture: PinnedHarnessFixture): string[] {
  const problems: string[] = [];
  if (
    fixture.schemaVersion !== PINNED_FIXTURE_SCHEMA_VERSION &&
    fixture.schemaVersion !== HISTORICAL_V2_PINNED_FIXTURE_SCHEMA_VERSION &&
    fixture.schemaVersion !== HISTORICAL_PINNED_FIXTURE_SCHEMA_VERSION
  ) {
    problems.push(`unsupported fixture schema ${String(fixture.schemaVersion)}`);
  }
  if (fixture.label !== LIVE_T5600_PINNED_LABEL) {
    problems.push(`label ${String(fixture.label)} is not ${LIVE_T5600_PINNED_LABEL}`);
  }
  if (typeof fixture.databaseName !== "string" || !/^ws_[a-zA-Z0-9_-]+$/.test(fixture.databaseName)) {
    problems.push("databaseName is not a workspace id");
  }
  if (!Array.isArray(fixture.ledgerEventIds) || fixture.ledgerEventIds.some((id) => typeof id !== "string" || id.length === 0)) {
    problems.push("ledgerEventIds must be non-empty strings");
    return problems;
  }
  const watermark = ledgerWatermarkFromEvents(fixture.ledgerEventIds.map((id) => ({ id })));
  const recorded = fixture.ledgerWatermark;
  if (
    recorded === undefined ||
    recorded.revision !== watermark.revision ||
    recorded.lastEventId !== watermark.lastEventId ||
    recorded.logDigest !== watermark.logDigest
  ) {
    problems.push("ledger watermark does not match the recorded event ids");
  }
  if (JSON.stringify(fixture.questions) !== JSON.stringify(I4_BASELINE_QUESTIONS)) {
    problems.push("questions are not the three hand-scored questions");
  }
  if (JSON.stringify(fixture.queries) !== JSON.stringify(I4_BASELINE_QUERIES)) {
    problems.push("queries are not the hand-scored contains queries");
  }
  if (!Array.isArray(fixture.passages) || !Array.isArray(fixture.extractions) || !Array.isArray(fixture.claims)) {
    problems.push("passages, extractions, and claims must be arrays");
    return problems;
  }
  for (const passage of fixture.passages) {
    if (containsCredentialText(passage.text) || containsCredentialText(passage.sourcePath)) {
      problems.push(`${passage.passageId} contains credential-shaped text`);
      continue;
    }
    if (passage.spanHash !== sha256ContentHash(passage.text) || passage.quoteHash !== passage.spanHash) {
      problems.push(`${passage.passageId} span hash does not match its text`);
    }
  }
  const specs = caseSpecs(fixture.schemaVersion);
  const specById = new Map(specs.map((spec) => [spec.claimId, spec]));
  if (fixture.claims.length !== specs.length) {
    problems.push(`expected ${specs.length} claims, found ${fixture.claims.length}`);
  }
  const claimIds = new Set<string>();
  for (const claim of fixture.claims) {
    const spec = specById.get(claim.claimId);
    if (spec === undefined) {
      problems.push(`unknown claim ${claim.claimId}`);
      continue;
    }
    if (claimIds.has(claim.claimId)) {
      problems.push(`duplicate claim ${claim.claimId}`);
    }
    claimIds.add(claim.claimId);
    if (claim.expected !== specExpected(spec)) {
      problems.push(`${claim.claimId} expected label ${specExpected(spec)}, file says ${claim.expected}`);
    }
    if (containsCredentialText(claim.statement)) {
      problems.push(`${claim.claimId} statement contains credential-shaped text`);
    }
    if (
      claim.citation === undefined ||
      typeof claim.citation.evidenceId !== "string" ||
      typeof claim.citation.extractionId !== "string" ||
      typeof claim.citation.locator !== "string" ||
      typeof claim.citation.quoteHash !== "string"
    ) {
      problems.push(`${claim.claimId} is missing a citation`);
      continue;
    }
    const passage = fixture.passages.find(
      (candidate) =>
        candidate.evidenceId === claim.citation.evidenceId &&
        candidate.extractionId === claim.citation.extractionId &&
        candidate.locator === claim.citation.locator
    );
    if (spec.kind === "fault" && spec.fault !== "quote-mismatch") {
      if (passage !== undefined) {
        problems.push(`${claim.claimId} cites a stored passage; that fault needs a missing locator`);
      }
    } else if (passage === undefined) {
      problems.push(`${claim.claimId} citation does not match a pinned passage`);
    } else if (spec.kind === "fault" && spec.fault === "quote-mismatch") {
      if (claim.citation.quoteHash === passage.spanHash) {
        problems.push(`${claim.claimId} quote hash matches the span hash`);
      }
    } else if (claim.citation.quoteHash !== passage.spanHash) {
      problems.push(`${claim.claimId} quote hash does not match the span hash`);
    } else if (spec.kind === "verified" && !isExactNormalizedSpan(claim.statement, passage.text)) {
      problems.push(`${claim.claimId} statement is not an exact span`);
    }
  }
  for (const spec of specs) {
    if (!claimIds.has(spec.claimId)) {
      problems.push(`missing claim ${spec.claimId}`);
    }
  }
  return problems;
}

function pinnedPlanner(fixture: PinnedHarnessFixture) {
  return {
    async plan(input: { readonly databaseName: string; readonly questions: readonly string[] }) {
      if (input.databaseName !== fixture.databaseName) {
        throw new Error(`Pinned fixture planner refuses database ${input.databaseName}.`);
      }
      const questionsMatch =
        input.questions.length === fixture.questions.length &&
        input.questions.every((question, index) => question === fixture.questions[index]);
      if (!questionsMatch) {
        throw new Error("Pinned fixture planner expected the three hand-scored questions.");
      }
      const claims: InvestigationHarnessClaim[] = fixture.claims.map((claim) => ({
        claimId: claim.claimId,
        queryId: claim.queryId,
        statement: claim.statement,
        literals: claim.literals,
        citation: claim.citation
      }));
      return { queries: fixture.queries, claims };
    }
  };
}

function pinnedHelixRows(fixture: PinnedHarnessFixture, current: boolean): readonly FixtureHelixRow[] {
  const revision = current ? fixture.ledgerWatermark.revision : Math.max(0, fixture.ledgerWatermark.revision - 1);
  const rows: FixtureHelixRow[] = [
    {
      label: "_AppendOnlyWatermark",
      row: {
        stableKey: `watermark:${revision}:${fixture.ledgerWatermark.lastEventId}:${fixture.ledgerWatermark.logDigest}`,
        _db: fixture.databaseName,
        revision,
        lastAuthorityId: fixture.ledgerWatermark.lastEventId,
        logDigest: fixture.ledgerWatermark.logDigest
      }
    }
  ];
  const documents = new Set<string>();
  const agencies = new Set<string>();
  for (const passage of fixture.passages) {
    if (!documents.has(passage.evidenceId)) {
      documents.add(passage.evidenceId);
      rows.push({
        label: "Document",
        row: {
          stableKey: `doc:${passage.evidenceId}`,
          _db: fixture.databaseName,
          evidenceId: passage.evidenceId,
          contentHash: passage.contentHash,
          sourceCollectionId: passage.sourceCollectionId
        }
      });
    }
    if (!agencies.has(passage.sourceCollectionId)) {
      agencies.add(passage.sourceCollectionId);
      rows.push({
        label: "Agency",
        row: {
          stableKey: `agency:${passage.sourceCollectionId}`,
          _db: fixture.databaseName,
          sourceCollectionId: passage.sourceCollectionId,
          name: passage.agencyName,
          labelRevision: 1
        }
      });
    }
    rows.push({
      label: "Passage",
      row: {
        stableKey: passage.passageId,
        _db: fixture.databaseName,
        evidenceId: passage.evidenceId,
        contentHash: passage.contentHash,
        extractionId: passage.extractionId,
        locator: passage.locator,
        text: passage.text,
        spanHash: passage.spanHash,
        passageIndex: passage.passageIndex
      }
    });
  }
  for (const extraction of fixture.extractions) {
    if (!agencies.has(extraction.sourceCollectionId)) {
      agencies.add(extraction.sourceCollectionId);
      rows.push({
        label: "Agency",
        row: {
          stableKey: `agency:${extraction.sourceCollectionId}`,
          _db: fixture.databaseName,
          sourceCollectionId: extraction.sourceCollectionId,
          name: extraction.agencyName,
          labelRevision: 1
        }
      });
    }
    rows.push({
      label: "ExtractionRecord",
      row: {
        stableKey: `extraction:${extraction.evidenceId}:${extraction.extractionId}`,
        _db: fixture.databaseName,
        evidenceId: extraction.evidenceId,
        extractionId: extraction.extractionId,
        extractionStatus: extraction.extractionStatus,
        unextracted: extraction.unextracted,
        passageCount: extraction.passageCount,
        ordinal: extraction.ordinal
      }
    });
  }
  return rows;
}

function citedPassage(fixture: PinnedHarnessFixture, claimId: string): PinnedFixturePassage | undefined {
  const claim = fixture.claims.find((candidate) => candidate.claimId === claimId);
  if (claim === undefined) {
    return undefined;
  }
  return fixture.passages.find(
    (passage) =>
      passage.evidenceId === claim.citation.evidenceId &&
      passage.extractionId === claim.citation.extractionId &&
      passage.locator === claim.citation.locator
  );
}

function rawSourcePaths(
  evidence: KnowledgeEvent & { type: "evidence.ingested" },
  link: (KnowledgeEvent & { type: "ingestion.evidence.linked" }) | undefined,
  occurrencePathById: ReadonlyMap<string, string>,
  occurrencePathsByHash: ReadonlyMap<string, string[]>
): string[] {
  const paths: string[] = [];
  for (const occurrenceId of link?.payload.occurrenceIds ?? []) {
    const sourcePath = occurrencePathById.get(occurrenceId);
    if (sourcePath !== undefined) {
      paths.push(sourcePath);
    }
  }
  for (const sourcePath of occurrencePathsByHash.get(evidence.payload.contentHash) ?? []) {
    paths.push(sourcePath);
  }
  if (evidence.payload.source.uri !== undefined) {
    paths.push(evidence.payload.source.uri);
  }
  paths.push(evidence.payload.source.label);
  return [...new Set(paths)];
}

function choosePublicPath(rawPaths: readonly string[]): string {
  const published = rawPaths.map((path) => publicSourcePath(path)).filter((path) => path.length > 0);
  return published.find((path) => path.includes("/")) ?? published[0] ?? "source";
}

function basename(path: string): string {
  return path.split("/").filter((part) => part.length > 0).at(-1) ?? path;
}

function extractionKey(extraction: CorpusExtraction): string {
  return `${extraction.evidenceId}\u0000${extraction.extractionId}`;
}

function asContentHash(value: string, evidenceId: string): ContentHash {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new HarnessRepinError(`Evidence ${evidenceId} has content hash ${value}.`);
  }
  return value as ContentHash;
}

function stringProperty(value: string | number | boolean | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sameLocator(artifactLocator: string, helixLocator: string): boolean {
  if (artifactLocator === helixLocator) {
    return true;
  }
  try {
    return canonicalJson(JSON.parse(artifactLocator)) === canonicalJson(JSON.parse(helixLocator));
  } catch {
    return false;
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function containsCredentialText(value: string): boolean {
  return FORBIDDEN_FIXTURE_TEXT.some((pattern) => pattern.test(value));
}

function refuseCredentialText(value: string, label: string): void {
  if (containsCredentialText(value)) {
    throw new HarnessRepinError(`${label} contains credential-shaped text and was left out of the fixture.`);
  }
}

function safePreview(text: string): string {
  if (containsCredentialText(text)) {
    return "(redacted)";
  }
  return text.replace(/\s+/gu, " ").trim().slice(0, 160);
}

function describeSelector(spec: PathSelector): string {
  const hints = spec.pathHintGroups.map((group) => group.join("+")).join(" or ");
  const source = spec.sourceIncludes === undefined ? "" : ` source~${spec.sourceIncludes}`;
  const page = spec.page === undefined ? "" : ` page ${spec.page}`;
  return `path ${hints}${source}${page}`;
}

function sampleSources(corpus: RepinCorpus): string {
  const names = [
    ...new Set([
      ...corpus.passages.map((passage) => passage.sourcePath),
      ...corpus.extractions.map((extraction) => extraction.sourcePath)
    ])
  ].sort((left, right) => left.localeCompare(right));
  const shown = names.slice(0, 12);
  const extra = names.length > shown.length ? ` (+${names.length - shown.length} more)` : "";
  return `${shown.join(", ")}${extra}`;
}

function assertSafeOutput(outPath: string, workspace: string): void {
  const resolvedOut = resolve(outPath);
  const roots = ["ledger", "derivatives", "blobs", "jobs"].map((name) => resolve(workspace, name));
  if (roots.some((root) => resolvedOut === root || resolvedOut.startsWith(`${root}${sep}`))) {
    throw new HarnessRepinError("Refusing to write the pinned fixture into the ledger, blob, derivative, or job store.");
  }
}
