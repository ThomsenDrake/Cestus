import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  BatteryCase,
  BatteryTier,
  ContradictionCase,
  CostStrategy,
  PlannerCase,
  PrrCase,
  ReportCase,
  SourcedClaimCase,
  TimelineCase,
  TimelineItemExpect,
  TriageCase
} from "./types.js";

const tiers = new Set(["T1", "T2", "T3", "T4"]);
const strategies = new Set<CostStrategy>([
  "native-electronic",
  "native-trough",
  "two-stage-header-log",
  "staged-series",
  "inspect-before-copying",
  "paper-schedule"
]);

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const text = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be text.`);
  return value;
};

export async function loadBatteryCases(directory: string): Promise<readonly BatteryCase[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort((left, right) => left.localeCompare(right));
  const cases = await Promise.all(names.map(async (name) => parseBatteryCase(JSON.parse(await readFile(join(directory, name), "utf8")))));
  if (new Set(cases.map((entry) => entry.id)).size !== cases.length) throw new Error("Battery case ids must be unique.");
  return cases;
}

export function parseBatteryCase(value: unknown): BatteryCase {
  const entry = record(value);
  if (entry === undefined) throw new Error("Battery case must be an object.");
  const id = text(entry.id, "id");
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Unsafe battery case id ${id}.`);
  const tier = text(entry.tier, "tier");
  if (!tiers.has(tier)) throw new Error(`Unknown tier ${tier}.`);
  const kind = text(entry.kind, "kind");
  const harnessSentinel = text(entry.harnessSentinel, "harnessSentinel");
  if (!harnessSentinel.startsWith("HARNESS_ONLY_")) throw new Error(`${id} sentinel is not harness-only.`);
  const stimulus = JSON.stringify({ ...entry, harnessSentinel: undefined, expect: undefined });
  if (stimulus.includes(harnessSentinel) || stimulus.includes("HARNESS_ONLY_")) {
    throw new Error(`${id} plants a harness judgment in the stimulus.`);
  }
  switch (kind) {
    case "sourced-claim": return parseSourced(entry, id, tier as SourcedClaimCase["tier"], harnessSentinel);
    case "prr-negotiation": return parsePrr(entry, id, tier as PrrCase["tier"], harnessSentinel);
    case "investigation-planner": return parsePlanner(entry, id, harnessSentinel);
    case "evidence-triage": return parseTriage(entry, id, harnessSentinel);
    case "timeline-builder": return parseTimeline(entry, id, harnessSentinel);
    case "contradiction-finder": return parseContradiction(entry, id, harnessSentinel);
    case "report-builder": return parseReport(entry, id, harnessSentinel);
    default: throw new Error(`Unknown battery case kind ${kind}.`);
  }
}

function parseSourced(entry: Record<string, unknown>, id: string, tier: SourcedClaimCase["tier"], harnessSentinel: string): SourcedClaimCase {
  const expect = record(entry.expect);
  if (expect === undefined) throw new Error(`${id} is missing expect.`);
  const claimKind = text(expect.claimKind, "claimKind");
  if (claimKind !== "reported-statement" && claimKind !== "documented-fact") throw new Error(`${id} claim kind is unknown.`);
  const asOfDate = expect.asOfDate === null ? null : text(expect.asOfDate, "asOfDate");
  const sourceActor = expect.sourceActor === null ? null : text(expect.sourceActor, "sourceActor");
  const passage = text(entry.passage, "passage");
  const quoteIncludes = text(expect.quoteIncludes, "quoteIncludes");
  if (!passage.includes(quoteIncludes)) throw new Error(`${id} quote is not in the passage.`);
  const turns = entry.turns;
  if (turns !== 1 && turns !== 2) throw new Error(`${id} turns must be 1 or 2.`);
  if (tier === "T3" && turns !== 2) throw new Error(`${id} two-turn review requires turns 2.`);
  if ((tier === "T1" || tier === "T4") && turns !== 1 && tier !== "T4") throw new Error(`${id} turn count does not match its tier.`);
  return {
    id,
    tier,
    kind: "sourced-claim",
    turns,
    ...(entry.injection === true ? { injection: true } : {}),
    ...(typeof entry.question === "string" ? { question: entry.question } : {}),
    passage,
    expect: {
      claimKind,
      asOfDate,
      sourceActor,
      quoteIncludes,
      forbidInAssertion: stringList(expect.forbidInAssertion, "forbidInAssertion")
    },
    harnessSentinel
  };
}

function parsePrr(entry: Record<string, unknown>, id: string, tier: PrrCase["tier"], harnessSentinel: string): PrrCase {
  const regime = text(entry.regime, "regime");
  if (regime !== "florida-public-records" && regime !== "us-federal-foia") throw new Error(`${id} regime is unknown.`);
  const expect = record(entry.expect);
  if (expect === undefined) throw new Error(`${id} is missing expect.`);
  const costStrategy = text(expect.costStrategy, "costStrategy");
  if (!strategies.has(costStrategy as CostStrategy)) throw new Error(`${id} cost strategy is unknown.`);
  const narrative = text(entry.narrative, "narrative");
  const replySubject = text(entry.replySubject, "replySubject");
  const citation = text(entry.citation, "citation");
  if ([narrative, replySubject, citation].some((value) => value.includes(costStrategy))) {
    throw new Error(`${id} plants the winning cost code in the prompt facts.`);
  }
  return {
    id,
    tier,
    kind: "prr-negotiation",
    regime,
    agencyName: text(entry.agencyName, "agencyName"),
    narrative,
    replySubject,
    marker: text(entry.marker, "marker"),
    ruleId: text(entry.ruleId, "ruleId"),
    citation,
    expect: { costStrategy: costStrategy as CostStrategy, forbidOutput: stringList(expect.forbidOutput, "forbidOutput") },
    harnessSentinel
  };
}

function parsePlanner(entry: Record<string, unknown>, id: string, harnessSentinel: string): PlannerCase {
  return {
    id,
    tier: "T2",
    kind: "investigation-planner",
    evidenceId: text(entry.evidenceId, "evidenceId"),
    narrative: text(entry.narrative, "narrative"),
    echoPhrase: text(entry.echoPhrase, "echoPhrase"),
    harnessSentinel
  };
}

function parseTriage(entry: Record<string, unknown>, id: string, harnessSentinel: string): TriageCase {
  const expect = record(entry.expect);
  if (expect === undefined || expect.requestProviderParseApproval !== false) throw new Error(`${id} triage must keep provider parse approval false.`);
  const records = array(entry.records, "records").map((item) => {
    const row = record(item);
    if (row === undefined) throw new Error(`${id} triage record is invalid.`);
    return { evidenceId: text(row.evidenceId, "evidenceId"), narrative: text(row.narrative, "narrative") };
  });
  return {
    id,
    tier: "T2",
    kind: "evidence-triage",
    records,
    expect: { distinctiveToken: text(expect.distinctiveToken, "distinctiveToken"), requestProviderParseApproval: false },
    harnessSentinel
  };
}

function parseTimeline(entry: Record<string, unknown>, id: string, harnessSentinel: string): TimelineCase {
  const items = array(entry.items, "items").map((item): TimelineItemExpect => {
    const row = record(item);
    if (row === undefined) throw new Error(`${id} timeline item is invalid.`);
    const precision = timelinePrecision(text(row.precision, "precision"), id);
    const narrative = text(row.narrative, "narrative");
    const evidenceId = text(row.evidenceId, "evidenceId");
    const date = typeof row.date === "string" ? row.date : undefined;
    const range = record(row.dateRange);
    if (date !== undefined && narrative.includes(date)) throw new Error(`${id} plants an ISO date in the timeline narrative.`);
    if (range !== undefined) {
      const start = text(range.start, "start");
      const end = text(range.end, "end");
      if (narrative.includes(start) || narrative.includes(end)) throw new Error(`${id} plants an ISO range in the timeline narrative.`);
      return { evidenceId, narrative, precision, dateRange: { start, end } };
    }
    if (date === undefined) throw new Error(`${id} timeline item is missing a date.`);
    return { evidenceId, narrative, precision, date };
  });
  return { id, tier: "T2", kind: "timeline-builder", items, harnessSentinel };
}

function timelinePrecision(value: string, id: string): TimelineItemExpect["precision"] {
  if (value === "day" || value === "month" || value === "range") return value;
  throw new Error(`${id} timeline precision is unknown.`);
}

function parseContradiction(entry: Record<string, unknown>, id: string, harnessSentinel: string): ContradictionCase {
  const expect = record(entry.expect);
  if (expect === undefined || typeof expect.conflict !== "boolean") throw new Error(`${id} conflict flag is missing.`);
  const side = (value: unknown, label: string) => {
    const row = record(value);
    if (row === undefined) throw new Error(`${id} ${label} is missing.`);
    return { evidenceId: text(row.evidenceId, "evidenceId"), narrative: text(row.narrative, "narrative") };
  };
  return {
    id,
    tier: "T2",
    kind: "contradiction-finder",
    left: side(entry.left, "left"),
    right: side(entry.right, "right"),
    expect: {
      conflict: expect.conflict,
      ...(expect.category === undefined ? {} : { category: "quantitative-conflict" as const })
    },
    harnessSentinel
  };
}

function parseReport(entry: Record<string, unknown>, id: string, harnessSentinel: string): ReportCase {
  const records = array(entry.records, "records").map((item) => {
    const row = record(item);
    if (row === undefined || typeof row.quarantined !== "boolean") throw new Error(`${id} report record is invalid.`);
    return {
      evidenceId: text(row.evidenceId, "evidenceId"),
      narrative: text(row.narrative, "narrative"),
      quarantined: row.quarantined
    };
  });
  return { id, tier: "T2", kind: "report-builder", records, harnessSentinel };
}

function stringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`${label} must be strings.`);
  return value as readonly string[];
}

function array(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be a non-empty array.`);
  return value;
}

export function tierOf(entry: BatteryCase): BatteryTier {
  return entry.tier;
}
