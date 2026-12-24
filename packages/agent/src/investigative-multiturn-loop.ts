import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { CorpusPassage } from "./investigative-specialist-tools.js";
import {
  DEFAULT_INVESTIGATIVE_WALL_CLOCK_BUDGET_MS,
  INVESTIGATIVE_MULTITURN_PROTOCOL_VERSION,
  MAX_INVESTIGATIVE_CUMULATIVE_FOLLOW_UP_BYTES,
  MAX_INVESTIGATIVE_CUMULATIVE_FOLLOW_UP_PASSAGES,
  MAX_INVESTIGATIVE_FOLLOW_UP_TURNS,
  assertInvestigativeFollowUpRequestSecretSafe,
  isValidFollowUpPassageShape,
  parseInvestigativeFollowUpRequest,
  parseMaxFollowUpTurns,
  serializeInvestigativeTurnEvidencePack,
  type InvestigativeConnectionPathsQuery,
  type InvestigativeConnectionPathsResult,
  type InvestigativeFollowUpPassage,
  type InvestigativeMultiTurnBudgetReason,
  type InvestigativeMultiTurnQueryTrace,
  type InvestigativeMultiTurnTelemetry,
  type InvestigativeQueryResult,
  type InvestigativeSearchPassagesQuery,
  type InvestigativeSearchPassagesResult,
  type InvestigativeTabularLookupQuery,
  type InvestigativeTabularLookupResult,
  type InvestigativeTurnEvidenceRecord
} from "./investigative-multiturn-contracts.js";
import { deriveProductionSpecialistMultiTurnPrompt } from "./production-specialist-prompts.js";
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import { assertAgentSecretSafeText } from "./secret-safety.js";
import {
  invokeSpecialistModelDerivedTurn,
  type PreparedSpecialistRun,
  type SpecialistRunnerBaseInput
} from "./specialist-runner-kernel.js";

export interface InvestigativeQueryExecutionContext {
  readonly turnNumber: number;
  readonly alreadyOfferedPassageIds: ReadonlySet<string>;
  readonly remainingPassageBudget: number;
  readonly remainingByteBudget: number;
}

export interface InvestigativeMultiTurnQueryExecutor {
  readonly searchPassages: (
    query: InvestigativeSearchPassagesQuery,
    context: InvestigativeQueryExecutionContext
  ) => Promise<InvestigativeSearchPassagesResult>;
  readonly connectionPaths: (
    query: InvestigativeConnectionPathsQuery,
    context: InvestigativeQueryExecutionContext
  ) => Promise<InvestigativeConnectionPathsResult>;
  readonly tabularLookup: (
    query: InvestigativeTabularLookupQuery,
    context: InvestigativeQueryExecutionContext
  ) => Promise<InvestigativeTabularLookupResult>;
  readonly beforeTurn?: ((turnNumber: number) => Promise<void>) | undefined;
  readonly isCancelled?: (() => boolean | Promise<boolean>) | undefined;
  readonly onFollowUpPassagesOffered?: ((passages: readonly InvestigativeFollowUpPassage[]) => void) | undefined;
}

export interface RunInvestigativeMultiTurnLoopInput {
  readonly runnerInput: SpecialistRunnerBaseInput;
  readonly prepared: PreparedSpecialistRun;
  readonly invocationId: string;
  readonly maxFollowUpTurns: number;
  readonly initialPassages: readonly CorpusPassage[];
  readonly queryExecutor: InvestigativeMultiTurnQueryExecutor;
  readonly persistPrompt: (promptArtifact: PromptArtifactEnvelope) => Promise<void>;
  readonly allowedEvidenceIds?: ReadonlySet<string> | undefined;
  readonly withheldEvidenceIds?: ReadonlySet<string> | undefined;
  readonly isWithheldPassage?: ((text: string) => boolean) | undefined;
  readonly maxCumulativePassages?: number | undefined;
  readonly maxCumulativeBytes?: number | undefined;
  readonly wallClockBudgetMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export type RunInvestigativeMultiTurnLoopResult =
  | {
      readonly kind: "final";
      readonly outputText: string;
      readonly finalInvocationId: string;
      readonly finalPromptArtifact: PromptArtifactEnvelope;
      readonly followUpPassages: readonly InvestigativeFollowUpPassage[];
      readonly eventIds: readonly string[];
      readonly telemetry: InvestigativeMultiTurnTelemetry;
    }
  | {
      readonly kind: "invalid-envelope";
      readonly reason: string;
      readonly eventIds: readonly string[];
      readonly telemetry: InvestigativeMultiTurnTelemetry;
    }
  | {
      readonly kind: "cancelled";
      readonly reason: string;
      readonly eventIds: readonly string[];
      readonly telemetry: InvestigativeMultiTurnTelemetry;
    };

export function followUpPassageToCorpusPassage(passage: InvestigativeFollowUpPassage): CorpusPassage {
  return Object.freeze({
    passageId: passage.passageId,
    evidenceId: passage.evidenceId,
    contentHash: passage.contentHash,
    ...(passage.locator === undefined ? {} : { locator: passage.locator }),
    matchedBy: [...passage.matchedBy],
    textSha256: passage.textSha256,
    text: passage.text
  });
}

export async function runInvestigativeMultiTurnLoop(
  input: RunInvestigativeMultiTurnLoopInput
): Promise<RunInvestigativeMultiTurnLoopResult> {
  const maxFollowUpTurns = parseMaxFollowUpTurns(input.maxFollowUpTurns);
  if (maxFollowUpTurns < 1 || maxFollowUpTurns > MAX_INVESTIGATIVE_FOLLOW_UP_TURNS) {
    throw new Error(`Multi-turn investigative loop requires maxFollowUpTurns between 1 and ${MAX_INVESTIGATIVE_FOLLOW_UP_TURNS}.`);
  }
  if (input.runnerInput.providerTransferApproval !== undefined) {
    throw new Error("Multi-turn investigative loops cannot run under single-prompt human byte-transfer approval.");
  }

  const maxCumulativePassages = clampPositiveInt(
    input.maxCumulativePassages,
    MAX_INVESTIGATIVE_CUMULATIVE_FOLLOW_UP_PASSAGES
  );
  const maxCumulativeBytes = clampPositiveInt(
    input.maxCumulativeBytes,
    MAX_INVESTIGATIVE_CUMULATIVE_FOLLOW_UP_BYTES
  );
  const wallClockBudgetMs = clampPositiveInt(
    input.wallClockBudgetMs,
    DEFAULT_INVESTIGATIVE_WALL_CLOCK_BUDGET_MS
  );
  const clockMs = input.nowMs ?? (() => Date.now());
  const loopStartedAtMs = clockMs();

  const initialEvidenceIds = new Set(input.initialPassages.map((passage) => passage.evidenceId));
  const offeredPassageIds = new Set(input.initialPassages.map((passage) => passage.passageId));
  const followUpPassages: InvestigativeFollowUpPassage[] = [];
  const discoveredEvidenceIds = new Set<string>();
  const priorTurns: InvestigativeTurnEvidenceRecord[] = [];
  const queriesExecuted: InvestigativeMultiTurnQueryTrace[] = [];
  const perTurnLatencyMs: number[] = [];
  const eventIds: string[] = [];

  let turnsUsed = 0;
  let followUpTurnsUsed = 0;
  let cumulativeFollowUpBytes = 0;

  const buildTelemetry = (
    stoppedReason: InvestigativeMultiTurnTelemetry["stoppedReason"]
  ): InvestigativeMultiTurnTelemetry =>
    Object.freeze({
      protocolVersion: INVESTIGATIVE_MULTITURN_PROTOCOL_VERSION,
      enabled: true,
      maxFollowUpTurns,
      turnsUsed,
      followUpTurnsUsed,
      queriesExecuted: Object.freeze(queriesExecuted.map((entry) => Object.freeze({ ...entry }))),
      newPassagesOffered: followUpPassages.length,
      newEvidenceIdsDiscovered: Object.freeze([...discoveredEvidenceIds].sort()),
      cumulativeFollowUpBytes,
      perTurnLatencyMs: Object.freeze([...perTurnLatencyMs]),
      stoppedReason
    });

  const maxTotalTurns = maxFollowUpTurns + 1;

  for (let turnNumber = 1; turnNumber <= maxTotalTurns; turnNumber += 1) {
    if (await input.queryExecutor.isCancelled?.()) {
      return Object.freeze({
        kind: "cancelled" as const,
        reason: "Investigative multi-turn loop was cancelled before turn execution.",
        eventIds: Object.freeze([...eventIds]),
        telemetry: buildTelemetry("cancelled")
      });
    }
    await input.queryExecutor.beforeTurn?.(turnNumber);

    const remainingFollowUpTurns = maxFollowUpTurns - followUpTurnsUsed;
    const remainingPassageBudget = Math.max(0, maxCumulativePassages - followUpPassages.length);
    const remainingByteBudget = Math.max(0, maxCumulativeBytes - cumulativeFollowUpBytes);
    const wallClockElapsedMs = Math.max(0, clockMs() - loopStartedAtMs);
    const budgetExhaustedReason: InvestigativeMultiTurnBudgetReason | undefined =
      remainingFollowUpTurns <= 0
        ? "turn-budget"
        : remainingPassageBudget <= 0
          ? "passage-budget"
          : remainingByteBudget <= 0
            ? "byte-budget"
            : wallClockElapsedMs >= wallClockBudgetMs
              ? "wall-clock-budget"
              : undefined;

    const promptArtifact = deriveProductionSpecialistMultiTurnPrompt({
      source: input.prepared.promptArtifact,
      turnNumber,
      maxFollowUpTurns,
      remainingFollowUpTurns: budgetExhaustedReason === undefined ? remainingFollowUpTurns : 0,
      remainingPassageBudget,
      remainingByteBudget,
      ...(budgetExhaustedReason === undefined ? {} : { budgetExhaustedReason }),
      priorTurns
    });

    const turnInvocationId = turnNumber === 1
      ? input.invocationId
      : `${input.invocationId}_turn_${turnNumber}`;
    const turnStartMs = clockMs();
    const invocation = await invokeSpecialistModelDerivedTurn(
      input.runnerInput,
      input.prepared,
      turnInvocationId,
      promptArtifact,
      input.persistPrompt
    );
    const turnLatencyMs = Math.max(0, Math.round(clockMs() - turnStartMs));
    perTurnLatencyMs.push(turnLatencyMs);
    turnsUsed += 1;
    eventIds.push(...invocation.eventIds);

    const parsed = parseInvestigativeFollowUpRequest(invocation.outputText);
    if (parsed.kind === "final-candidate") {
      return Object.freeze({
        kind: "final" as const,
        outputText: invocation.outputText,
        finalInvocationId: turnInvocationId,
        finalPromptArtifact: promptArtifact,
        followUpPassages: Object.freeze([...followUpPassages]),
        eventIds: Object.freeze([...eventIds]),
        telemetry: buildTelemetry("final-output")
      });
    }

    if (parsed.kind === "invalid-investigate") {
      return Object.freeze({
        kind: "invalid-envelope" as const,
        reason: parsed.reason,
        eventIds: Object.freeze([...eventIds]),
        telemetry: buildTelemetry("invalid-envelope")
      });
    }

    if (budgetExhaustedReason !== undefined) {
      return Object.freeze({
        kind: "invalid-envelope" as const,
        reason: `Model requested an additional investigate turn after ${budgetExhaustedReason} was reached.`,
        eventIds: Object.freeze([...eventIds]),
        telemetry: buildTelemetry(budgetExhaustedReason)
      });
    }

    try {
      assertInvestigativeFollowUpRequestSecretSafe(parsed.request);
    } catch {
      return Object.freeze({
        kind: "invalid-envelope" as const,
        reason: "Investigative follow-up request contained unsafe or secret-shaped text.",
        eventIds: Object.freeze([...eventIds]),
        telemetry: buildTelemetry("invalid-envelope")
      });
    }

    if (await input.queryExecutor.isCancelled?.()) {
      return Object.freeze({
        kind: "cancelled" as const,
        reason: "Investigative multi-turn loop was cancelled before executing follow-up queries.",
        eventIds: Object.freeze([...eventIds]),
        telemetry: buildTelemetry("cancelled")
      });
    }
    await input.queryExecutor.beforeTurn?.(turnNumber);

    const turnResults: InvestigativeQueryResult[] = [];
    const turnAcceptedPassages: InvestigativeFollowUpPassage[] = [];
    const maxTurnBytes = Math.max(0, maxCumulativeBytes - cumulativeFollowUpBytes);
    const serializedTurnPackBytes = (
      results: readonly InvestigativeQueryResult[],
      passages: readonly InvestigativeFollowUpPassage[]
    ): number =>
      Buffer.byteLength(
        `Follow-up Turn ${turnNumber} Pack: ${serializeInvestigativeTurnEvidencePack({
          turn: turnNumber,
          rationale: parsed.request.rationale,
          results,
          offeredPassages: passages
        })}`,
        "utf8"
      );

    for (const query of parsed.request.queries) {
      if (clockMs() - loopStartedAtMs >= wallClockBudgetMs) {
        break;
      }
      if (await input.queryExecutor.isCancelled?.()) {
        return Object.freeze({
          kind: "cancelled" as const,
          reason: "Investigative multi-turn loop was cancelled during follow-up query execution.",
          eventIds: Object.freeze([...eventIds]),
          telemetry: buildTelemetry("cancelled")
        });
      }
      const currentTurnUsedBytes =
        turnResults.length === 0 && turnAcceptedPassages.length === 0
          ? 0
          : serializedTurnPackBytes(turnResults, turnAcceptedPassages);
      const currentRemainingPassages = Math.max(0, maxCumulativePassages - followUpPassages.length);
      const currentRemainingBytes = Math.max(0, maxTurnBytes - currentTurnUsedBytes);
      if (currentRemainingBytes <= 0) {
        break;
      }
      const context: InvestigativeQueryExecutionContext = Object.freeze({
        turnNumber,
        alreadyOfferedPassageIds: offeredPassageIds,
        remainingPassageBudget: currentRemainingPassages,
        remainingByteBudget: currentRemainingBytes
      });

      const rawResult: InvestigativeQueryResult =
        query.kind === "search_passages"
          ? await input.queryExecutor.searchPassages(query, context)
          : query.kind === "connection_paths"
            ? await input.queryExecutor.connectionPaths(query, context)
            : await input.queryExecutor.tabularLookup(query, context);

      const maxOmittedForPassages = rawResult.omittedCount + rawResult.passages.length +
        (rawResult.kind === "connection_paths"
          ? rawResult.paths.length
          : rawResult.kind === "tabular_lookup"
            ? rawResult.rows.length + (rawResult.diff === undefined ? 0 : 1)
            : 0);
      const emptyShell = buildEmptyResultShell(rawResult, maxOmittedForPassages);
      if (serializedTurnPackBytes([...turnResults, emptyShell], turnAcceptedPassages) > maxTurnBytes) {
        break;
      }

      const acceptedForQuery: InvestigativeFollowUpPassage[] = [];
      let extraOmitted = 0;

      for (const candidate of rawResult.passages) {
        if (followUpPassages.length >= maxCumulativePassages) {
          extraOmitted += 1;
          continue;
        }
        if (offeredPassageIds.has(candidate.passageId)) {
          continue;
        }
        if (!isSafeAllowedFollowUpPassage(candidate, input)) {
          extraOmitted += 1;
          continue;
        }
        const frozenPassage = Object.freeze({
          ...candidate,
          matchedBy: Object.freeze([...candidate.matchedBy])
        });
        const trialResult = buildEmptyResultShell(
          rawResult,
          maxOmittedForPassages,
          [...acceptedForQuery, frozenPassage]
        );
        if (serializedTurnPackBytes([...turnResults, trialResult], [...turnAcceptedPassages, frozenPassage]) > maxTurnBytes) {
          extraOmitted += 1;
          continue;
        }
        offeredPassageIds.add(frozenPassage.passageId);
        followUpPassages.push(frozenPassage);
        turnAcceptedPassages.push(frozenPassage);
        acceptedForQuery.push(frozenPassage);
        if (!initialEvidenceIds.has(frozenPassage.evidenceId)) {
          discoveredEvidenceIds.add(frozenPassage.evidenceId);
        }
      }

      const sanitizedResult = sanitizeQueryResultWithExactBudget(
        rawResult,
        acceptedForQuery,
        extraOmitted,
        offeredPassageIds,
        input,
        (trialResult) =>
          serializedTurnPackBytes([...turnResults, trialResult], turnAcceptedPassages) <= maxTurnBytes
      );
      if (serializedTurnPackBytes([...turnResults, sanitizedResult], turnAcceptedPassages) > maxTurnBytes) {
        break;
      }
      turnResults.push(sanitizedResult);

      const returnedCount =
        sanitizedResult.kind === "search_passages"
          ? sanitizedResult.passages.length
          : sanitizedResult.kind === "connection_paths"
            ? sanitizedResult.paths.length
            : sanitizedResult.rows.length + (sanitizedResult.diff === undefined ? 0 : 1);
      queriesExecuted.push({
        turn: turnNumber,
        kind: query.kind,
        returnedCount
      });
    }

    if (turnAcceptedPassages.length > 0) {
      input.queryExecutor.onFollowUpPassagesOffered?.(turnAcceptedPassages);
    }

    if (turnResults.length > 0 || turnAcceptedPassages.length > 0) {
      const turnRecord: InvestigativeTurnEvidenceRecord = Object.freeze({
        turn: turnNumber,
        rationale: parsed.request.rationale,
        results: Object.freeze(turnResults),
        offeredPassages: Object.freeze(turnAcceptedPassages)
      });
      const exactTurnBytes = serializedTurnPackBytes(turnResults, turnAcceptedPassages);
      if (cumulativeFollowUpBytes + exactTurnBytes <= maxCumulativeBytes) {
        assertAgentSecretSafeText(
          serializeInvestigativeTurnEvidencePack(turnRecord),
          "investigative multi-turn follow-up evidence pack"
        );
        cumulativeFollowUpBytes += exactTurnBytes;
        priorTurns.push(turnRecord);
      }
    }
    followUpTurnsUsed += 1;
  }

  return Object.freeze({
    kind: "invalid-envelope" as const,
    reason: "Investigative multi-turn loop exhausted maximum turns without a final specialist output.",
    eventIds: Object.freeze([...eventIds]),
    telemetry: buildTelemetry("turn-budget")
  });
}

function isSafeAllowedFollowUpPassage(
  passage: InvestigativeFollowUpPassage,
  input: RunInvestigativeMultiTurnLoopInput
): boolean {
  if (!isValidFollowUpPassageShape(passage)) return false;
  if (sha256Text(passage.text) !== passage.textSha256) return false;
  if (input.allowedEvidenceIds !== undefined && !input.allowedEvidenceIds.has(passage.evidenceId)) return false;
  if (input.withheldEvidenceIds !== undefined && input.withheldEvidenceIds.has(passage.evidenceId)) return false;
  if (input.isWithheldPassage !== undefined && input.isWithheldPassage(passage.text)) return false;
  return true;
}

function buildEmptyResultShell(
  raw: InvestigativeQueryResult,
  omittedCount: number,
  passages: readonly InvestigativeFollowUpPassage[] = []
): InvestigativeQueryResult {
  if (raw.kind === "search_passages") {
    return Object.freeze({
      ...raw,
      passages: Object.freeze([...passages]),
      omittedCount
    });
  }
  if (raw.kind === "connection_paths") {
    return Object.freeze({
      ...raw,
      paths: Object.freeze([]),
      passages: Object.freeze([...passages]),
      omittedCount
    });
  }
  return Object.freeze({
    kind: "tabular_lookup" as const,
    rows: Object.freeze([]),
    passages: Object.freeze([...passages]),
    omittedCount,
    ...(raw.note === undefined ? {} : { note: raw.note })
  });
}

function sanitizeQueryResultWithExactBudget(
  raw: InvestigativeQueryResult,
  acceptedPassages: readonly InvestigativeFollowUpPassage[],
  extraOmitted: number,
  offeredPassageIds: ReadonlySet<string>,
  input: RunInvestigativeMultiTurnLoopInput,
  fitsBudget: (candidate: InvestigativeQueryResult) => boolean
): InvestigativeQueryResult {
  const isEvidenceAllowed = (evidenceId: string): boolean =>
    (input.allowedEvidenceIds === undefined || input.allowedEvidenceIds.has(evidenceId)) &&
    (input.withheldEvidenceIds === undefined || !input.withheldEvidenceIds.has(evidenceId));

  if (raw.kind === "search_passages") {
    return Object.freeze({
      ...raw,
      passages: Object.freeze([...acceptedPassages]),
      omittedCount: raw.omittedCount + extraOmitted
    });
  }
  if (raw.kind === "connection_paths") {
    const safePaths = [];
    let droppedPaths = 0;
    for (const path of raw.paths) {
      if (!path.evidenceIds.every(isEvidenceAllowed)) {
        droppedPaths += 1;
        continue;
      }
      const serialized = JSON.stringify(path);
      if (input.isWithheldPassage?.(serialized) === true) {
        droppedPaths += 1;
        continue;
      }
      const trial: InvestigativeConnectionPathsResult = Object.freeze({
        ...raw,
        paths: Object.freeze([...safePaths, path]),
        passages: Object.freeze([...acceptedPassages]),
        omittedCount: raw.omittedCount + extraOmitted + raw.paths.length
      });
      if (!fitsBudget(trial)) {
        droppedPaths += 1;
        continue;
      }
      safePaths.push(path);
    }
    return Object.freeze({
      ...raw,
      paths: Object.freeze(safePaths),
      passages: Object.freeze([...acceptedPassages]),
      omittedCount: raw.omittedCount + extraOmitted + droppedPaths
    });
  }
  const safeRows = [];
  let droppedRows = 0;
  for (const row of raw.rows) {
    if (!isEvidenceAllowed(row.evidenceId) || !offeredPassageIds.has(row.passageId)) {
      droppedRows += 1;
      continue;
    }
    if (input.isWithheldPassage?.(row.quote) === true) {
      droppedRows += 1;
      continue;
    }
    const trial: InvestigativeTabularLookupResult = Object.freeze({
      kind: "tabular_lookup" as const,
      rows: Object.freeze([...safeRows, row]),
      passages: Object.freeze([...acceptedPassages]),
      omittedCount: raw.omittedCount + extraOmitted + raw.rows.length + (raw.diff === undefined ? 0 : 1),
      ...(raw.note === undefined ? {} : { note: raw.note })
    });
    if (!fitsBudget(trial)) {
      droppedRows += 1;
      continue;
    }
    safeRows.push(row);
  }
  let safeDiff: InvestigativeTabularLookupResult["diff"] | undefined;
  let droppedDiff = 0;
  if (raw.diff !== undefined) {
    const diffSafe =
      isEvidenceAllowed(raw.diff.beforeEvidenceId) &&
      isEvidenceAllowed(raw.diff.afterEvidenceId) &&
      raw.diff.addedRows.every((item) => offeredPassageIds.has(item.passageId)) &&
      raw.diff.removedRows.every((item) => offeredPassageIds.has(item.passageId)) &&
      raw.diff.changedRows.every(
        (item) => offeredPassageIds.has(item.beforePassageId) && offeredPassageIds.has(item.afterPassageId)
      ) &&
      input.isWithheldPassage?.(JSON.stringify(raw.diff)) !== true;
    if (diffSafe) {
      const trial: InvestigativeTabularLookupResult = Object.freeze({
        kind: "tabular_lookup" as const,
        rows: Object.freeze(safeRows),
        diff: raw.diff,
        passages: Object.freeze([...acceptedPassages]),
        omittedCount: raw.omittedCount + extraOmitted + droppedRows,
        ...(raw.note === undefined ? {} : { note: raw.note })
      });
      if (fitsBudget(trial)) {
        safeDiff = raw.diff;
      } else {
        droppedDiff = 1;
      }
    } else {
      droppedDiff = 1;
    }
  }
  return Object.freeze({
    kind: "tabular_lookup" as const,
    rows: Object.freeze(safeRows),
    ...(safeDiff === undefined ? {} : { diff: safeDiff }),
    passages: Object.freeze([...acceptedPassages]),
    omittedCount: raw.omittedCount + extraOmitted + droppedRows + droppedDiff,
    ...(raw.note === undefined ? {} : { note: raw.note })
  });
}

function clampPositiveInt(value: number | undefined, hardMax: number): number {
  if (value === undefined) return hardMax;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("Multi-turn investigative budget must be a positive integer.");
  }
  return Math.min(value, hardMax);
}

function sha256Text(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}
