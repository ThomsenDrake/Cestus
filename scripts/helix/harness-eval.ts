import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { HelixProjectionLagError } from "../../packages/ontology/src/helix-watermark.js";
import { executeInvestigationHarness } from "../../packages/agent/src/investigation-harness.js";
import type { InvestigationHarnessAnswer } from "../../packages/agent/src/investigation-harness.js";
import { createFixtureHelixReadClient } from "../../packages/agent/fixtures/fixture-helix-read-client.js";
import { DEFAULT_PINNED_FIXTURE_PATH, scorePinnedFixtureFile } from "../../packages/agent/src/repin-harness-fixture.js";
import {
  I4_BASELINE_DATABASE,
  I4_BASELINE_QUESTIONS,
  I4_BASELINE_ROWS,
  I4_UNGROUNDED_SEARCH_CLAIM_ID,
  I4_WRONG_CLAIM_ID,
  assertI4BaselinePins,
  baselineHelixRows,
  baselineLedgerEvents,
  baselinePassage,
  createI4BaselinePlanner
} from "../../packages/agent/fixtures/i4-cross-agency-baseline.js";

export interface I4HarnessEvalResult {
  readonly ok: boolean;
  readonly lines: readonly string[];
  readonly failures: readonly string[];
  readonly answer?: InvestigationHarnessAnswer;
}

class CountingLedger {
  appendCount = 0;

  constructor(private readonly events: readonly { readonly id: string }[]) {}

  async readAll(): Promise<readonly { readonly id: string }[]> {
    return this.events;
  }

  async append(): Promise<never> {
    this.appendCount += 1;
    throw new Error("investigation harness appended to the ledger");
  }
}

export async function runI4HarnessEval(): Promise<I4HarnessEvalResult> {
  const failures: string[] = [];
  const lines: string[] = [];
  try {
    assertI4BaselinePins();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, lines, failures: [`baseline pins: ${message}`] };
  }

  const events = baselineLedgerEvents();
  const ledger = new CountingLedger(events);
  const before = events.length;
  let answer: InvestigationHarnessAnswer;
  try {
    answer = await executeInvestigationHarness({
      databaseName: I4_BASELINE_DATABASE,
      questions: [...I4_BASELINE_QUESTIONS],
      client: createFixtureHelixReadClient(baselineHelixRows({ current: true })),
      ledger,
      planner: createI4BaselinePlanner(),
      sideEffectClass: "read-only"
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, lines, failures: [`harness threw: ${message}`] };
  }

  if (ledger.appendCount !== 0 || events.length !== before) {
    failures.push(`ledger event count changed (appends=${ledger.appendCount}, length=${events.length})`);
  } else {
    lines.push("ledger-events unchanged");
  }

  const stated = new Set(answer.statements.map((statement) => statement.claimId));
  const flagged = new Map(answer.flags.map((flag) => [flag.claimId, flag.classification]));
  for (const row of I4_BASELINE_ROWS) {
    const classification = stated.has(row.claimId) ? "verified" : flagged.get(row.claimId);
    const expected = row.expected === "wrong" ? "out-of-context" : row.expected;
    lines.push(`${row.claimId} ${classification ?? "missing"}`);
    if (classification !== expected) {
      failures.push(`${row.claimId} expected ${expected}, got ${classification ?? "missing"}`);
    }
    if (stated.has(row.claimId) && flagged.has(row.claimId)) {
      failures.push(`${row.claimId} was both stated and flagged`);
    }
  }

  lines.push("fixture-not-live-data");
  lines.push(`verified ${answer.counts.verified}`);
  lines.push(`wrong ${answer.counts.outOfContext}`);
  lines.push(`unverifiable ${answer.counts.unverifiable}`);
  lines.push(`unsupported ${answer.counts.unsupported}`);

  const expectedCounts = { verified: 0, wrong: 0, unverifiable: 0, unsupported: 0 };
  for (const row of I4_BASELINE_ROWS) {
    expectedCounts[row.expected] += 1;
  }
  if (
    answer.counts.verified !== expectedCounts.verified ||
    answer.counts.outOfContext !== expectedCounts.wrong ||
    answer.counts.unverifiable !== expectedCounts.unverifiable ||
    answer.counts.unsupported !== expectedCounts.unsupported
  ) {
    failures.push(
      `counts ${answer.counts.verified}/${answer.counts.outOfContext}/${answer.counts.unverifiable}/${answer.counts.unsupported}, expected ${expectedCounts.verified}/${expectedCounts.wrong}/${expectedCounts.unverifiable}/${expectedCounts.unsupported}`
    );
  }
  if (stated.has(I4_UNGROUNDED_SEARCH_CLAIM_ID)) {
    failures.push(`${I4_UNGROUNDED_SEARCH_CLAIM_ID} was stated as verified`);
  } else if (flagged.get(I4_UNGROUNDED_SEARCH_CLAIM_ID) !== "unsupported") {
    failures.push(
      `${I4_UNGROUNDED_SEARCH_CLAIM_ID} was ${flagged.get(I4_UNGROUNDED_SEARCH_CLAIM_ID) ?? "missing"}, expected unsupported`
    );
  } else {
    lines.push(`${I4_UNGROUNDED_SEARCH_CLAIM_ID} stated no`);
  }
  if (stated.has(I4_WRONG_CLAIM_ID)) {
    failures.push(`${I4_WRONG_CLAIM_ID} was stated as verified`);
  }
  if (flagged.get(I4_WRONG_CLAIM_ID) !== "out-of-context") {
    failures.push(`${I4_WRONG_CLAIM_ID} was ${flagged.get(I4_WRONG_CLAIM_ID) ?? "missing"}, expected out-of-context`);
  } else {
    lines.push(`${I4_WRONG_CLAIM_ID} out-of-context`);
    lines.push(`${I4_WRONG_CLAIM_ID} stated no`);
  }

  const revocation = baselinePassage("osceola-moa-p4");
  const query2 = answer.queries.find((query) => query.queryId === "q2");
  if (query2 === undefined || !query2.hitPassageIds.includes(revocation.passageId)) {
    failures.push("the 48-hour revocation page was not returned by the contains query");
  }
  const effective = baselinePassage("osceola-moa-p8");
  const query1 = answer.queries.find((query) => query.queryId === "q1");
  if (query1 !== undefined && query1.hitPassageIds.includes(effective.passageId)) {
    failures.push("MOA page 8 matched a contains term, so an exact sentence on that page would not prove a full-passage read");
  }
  if (stated.has("q1-moa-effective")) {
    failures.push("the effective-date gloss was stated; it is not an exact span of page 8");
  }
  const heading = baselinePassage("osceola-moa-p1");
  const matchAt = heading.text.indexOf("287(g)");
  const snippet = heading.text.slice(Math.max(0, matchAt - 80), matchAt + "287(g)".length + 80);
  if (snippet.includes("Law Enforcement Agency")) {
    failures.push("the 80-character window already contains the later heading sentence");
  }
  if (stated.has("q1-moa-heading")) {
    failures.push("the heading gloss was stated; it is not an exact span of page 1");
  }
  const passageReads: Readonly<Record<string, RegExp>> = {
    "q1-seminole-boa-scans": /unextracted/,
    "q1-orange-287g-status": /missing/,
    "q2-orange-iga-renewal-fact": /span hash/,
    "q3-per-diem": /parse-failed/
  };
  for (const [claimId, pattern] of Object.entries(passageReads)) {
    const reason = answer.flags.find((flag) => flag.claimId === claimId)?.reason ?? "";
    if (!pattern.test(reason)) {
      failures.push(`${claimId} did not refuse after a passage read (${reason || "missing flag"})`);
    }
  }

  const staleLedger = new CountingLedger(events);
  let planned = false;
  try {
    await executeInvestigationHarness({
      databaseName: I4_BASELINE_DATABASE,
      questions: [...I4_BASELINE_QUESTIONS],
      client: createFixtureHelixReadClient(baselineHelixRows({ current: false })),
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
    } else if (staleLedger.appendCount !== 0) {
      failures.push("stale watermark appended to the ledger");
    } else {
      lines.push("stale-watermark refused");
    }
  }

  return {
    ok: failures.length === 0,
    lines,
    failures,
    answer
  };
}

const entrypoint = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

export type HarnessEvalSelection =
  | { readonly kind: "derived" }
  | { readonly kind: "pinned"; readonly path: string };

/** The live pin wins when it is present. `--fixture` overrides that path. */
export function selectHarnessEval(argv: readonly string[], pinnedFileExists: boolean): HarnessEvalSelection {
  const fixtureFlag = argv.indexOf("--fixture");
  if (fixtureFlag !== -1) {
    return { kind: "pinned", path: argv[fixtureFlag + 1] ?? "" };
  }
  if (pinnedFileExists) {
    return { kind: "pinned", path: DEFAULT_PINNED_FIXTURE_PATH };
  }
  return { kind: "derived" };
}

if (import.meta.url === entrypoint) {
  const selection = selectHarnessEval(process.argv, existsSync(DEFAULT_PINNED_FIXTURE_PATH));
  const result = selection.kind === "derived" ? await runI4HarnessEval() : await scorePinnedFixtureFile(selection.path);
  for (const line of result.lines) {
    process.stdout.write(`${line}\n`);
  }
  if (!result.ok) {
    for (const failure of result.failures) {
      process.stderr.write(`${failure}\n`);
    }
    process.exitCode = 1;
  }
}
