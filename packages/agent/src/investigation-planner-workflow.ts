import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { serializeContextPackPayload, type ContextPackRef } from "./context-packs.js";
import {
  buildSpecialistHandoffMaterial,
  parseSpecialistHandoffMaterial,
  type SpecialistHandoffMaterial
} from "./specialist-handoff-manifest.js";
import type { KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { boundedJsonObject } from "./bounded-json.js";
import { validateProductionSpecialistProviderOutput } from "./production-specialist-output-contracts.js";
import {
  assertSpecialistHandoffGates,
  corpusPassagesFromPacks,
  jurisdictionPackName,
  residentStatutoryReview,
  specialistOutputCrossContaminated,
  verifyCorpusClaims,
  type CorpusPassage,
  type CorpusPassagesPayload,
  type CorpusReadBinding
} from "./investigative-specialist-tools.js";
import {
  parseMaxFollowUpTurns,
  type InvestigativeFollowUpPassage,
  type InvestigativeMultiTurnTelemetry
} from "./investigative-multiturn-contracts.js";
import {
  followUpPassageToCorpusPassage,
  runInvestigativeMultiTurnLoop,
  type InvestigativeMultiTurnQueryExecutor
} from "./investigative-multiturn-loop.js";
import { investigationHarnessReadTool } from "./investigation-harness.js";
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import type { ProductionSpecialistRepairIssue } from "./production-specialist-prompts.js";
import {
  parseLegacySpecialistWorkflowHandoff,
  type LegacySpecialistWorkflowHandoffDto,
  type SpecialistWorkflowHandoffDto,
  type SpecialistWorkflowOutputArtifactDto
} from "./specialist-handoffs.js";
import {
  appendSpecialistFailure,
  appendSpecialistFinalOutputStep,
  governanceLockIsActive,
  invokeSpecialistModel,
  invokeSpecialistModelRepairTurn,
  prepareSpecialistRun,
  recordAuthorityBoundSpecialistHandoff,
  writeSpecialistDerivativeArtifact,
  type PreparedSpecialistRun,
  type SpecialistHandoffManifestStore,
  type SpecialistRunnerBaseInput
} from "./specialist-runner-kernel.js";
import type { MountedSpecialistHandoffAuthorityWitness } from "./specialist-handoff-authority.js";
import type { SpecialistHandoffReadback } from "./specialist-handoff-projection.js";
import { taskOrchestrationStreamId } from "./task-orchestrator-events.js";

export interface InvestigationPlannerMultiTurnLimits {
  readonly maxCumulativePassages?: number | undefined;
  readonly maxCumulativeBytes?: number | undefined;
  readonly wallClockBudgetMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly allowedEvidenceIds?: ReadonlySet<string> | undefined;
  readonly withheldEvidenceIds?: ReadonlySet<string> | undefined;
  readonly isWithheldPassage?: ((text: string) => boolean) | undefined;
}

export interface RunInvestigationPlannerWorkflowInput extends SpecialistRunnerBaseInput {
  readonly investigationId?: string;
  /** Exact mounted artifact capability for durable handoff dependencies and outputs. */
  readonly handoffStore?: SpecialistHandoffManifestStore;
  /** Factory-injected opaque authority for one exact V2 task/run handoff lifecycle. */
  readonly handoffAuthorityWitness?: MountedSpecialistHandoffAuthorityWitness | undefined;
  readonly mountedCorpusRead?: Omit<CorpusReadBinding, "hits">;
  /** False when a failed run cannot be retried on the same task, as in the mounted runtime. */
  readonly retryableFailures?: boolean;
  readonly maxFollowUpTurns?: number | undefined;
  readonly multiTurnQueryExecutor?: InvestigativeMultiTurnQueryExecutor | undefined;
  readonly multiTurnLimits?: InvestigationPlannerMultiTurnLimits | undefined;
}

export interface InvestigationPlannerWorkflowDiagnostic {
  readonly category: "source-stale" | "artifact-missing";
  readonly safeSummary: string;
}

export type InvestigationPlannerWorkflowHandoff =
  | (LegacySpecialistWorkflowHandoffDto & { readonly lifecycle: "no-output" | "output-persisted" })
  | (SpecialistWorkflowHandoffDto & { readonly lifecycle: "handoff-recorded" });

export interface RunInvestigationPlannerWorkflowResult {
  readonly handoff: InvestigationPlannerWorkflowHandoff;
  readonly diagnostics: readonly InvestigationPlannerWorkflowDiagnostic[];
  readonly eventIds: readonly string[];
  /** Present only after the authority-bound V2 lifecycle has replayed completely. */
  readonly readback?: SpecialistHandoffReadback | undefined;
  readonly multiTurn?: InvestigativeMultiTurnTelemetry | undefined;
}

export async function runInvestigationPlannerWorkflow(
  input: RunInvestigationPlannerWorkflowInput
): Promise<RunInvestigationPlannerWorkflowResult> {
  if (input.investigationId === undefined) {
    return blockedHandoff(input, "Investigation scope is required before planning can begin.");
  }
  if (!(await hasAuthoritativeInvestigationPlannerAttempt(input))) {
    return blockedHandoff(
      input,
      "Investigation planner orchestration attempt is missing, stale, or does not bind the exact resident task and run."
    );
  }
  if (input.handoffStore !== undefined) {
    const resumed = await resumeDurableFinalOutput(input, input.handoffStore);
    if (resumed !== undefined) return resumed;
  }
  const prepared = await prepareSpecialistRun(input, "investigation-planner");
  if (hasStaleEvidence(prepared.contextPackRefs)) {
    return blockedHandoff(
      input,
      "Evidence is stale and must be refreshed before investigation planning can continue.",
      prepared.contextPackRefs,
      [{
        category: "source-stale",
        safeSummary: "Evidence context indicates a stale source and no advisory handoff was recorded."
      }]
    );
  }
  if (governanceLockIsActive(prepared.contextPackRefs, prepared.promptArtifact.resolvedContextPacks)) {
    return blockedHandoff(input, "Active governance lock blocks investigation planning.", prepared.contextPackRefs);
  }
  const handoffStore = requireHandoffStore(input);
  const materialStore = requireMaterialStore(input);
  if (input.handoffAuthorityWitness === undefined) {
    return blockedHandoff(
      input,
      "A current mounted authority is required before investigation planning can record a durable handoff.",
      prepared.contextPackRefs
    );
  }
  const sourceEventIds = await verifiedSourceEventIds(input, prepared.contextPackRefs);
  if (sourceEventIds === undefined) {
    return blockedHandoff(
      input,
      "Evidence source bindings are stale and must be refreshed before investigation planning can continue.",
      prepared.contextPackRefs,
      [{
        category: "source-stale",
        safeSummary: "Evidence source bindings are not current and no advisory handoff was recorded."
      }]
    );
  }
  try {
    if (materialStore !== handoffStore) await persistHandoffDependencies(materialStore, prepared);
    await persistHandoffDependencies(handoffStore, prepared);
  } catch {
    return blockedHandoff(
      input,
      "Investigation planning could not verify durable handoff dependencies.",
      prepared.contextPackRefs,
      [{
        category: "artifact-missing",
        safeSummary: "Durable context or prompt artifact readback was unavailable and no advisory handoff was recorded."
      }]
    );
  }

  const invocationId = `inv_${input.runId}_investigation_planner`;
  const maxFollowUpTurns = parseMaxFollowUpTurns(input.maxFollowUpTurns);
  const corpus = corpusPassagesFromPacks(prepared.promptArtifact.resolvedContextPacks ?? []);
  if (corpus === undefined) {
    return blockedHandoff(input, "Corpus passages must be bound to the planner prompt before planning.", prepared.contextPackRefs);
  }
  if (corpus.status === "unbound" && input.mountedCorpusRead === undefined) {
    return blockedHandoff(input, "A local corpus reader is required before planning.");
  }
  if (maxFollowUpTurns >= 1 && (input.multiTurnQueryExecutor === undefined || input.providerTransferApproval !== undefined)) {
    return blockedHandoff(
      input,
      "Multi-turn investigation planning requires a read-only local query executor and cannot run under single-prompt byte-transfer approval.",
      prepared.contextPackRefs
    );
  }

  let outputText: string;
  let followUpPassages: readonly InvestigativeFollowUpPassage[] = [];
  let multiTurnTelemetry: InvestigativeMultiTurnTelemetry | undefined;
  let repairSourcePrompt: PromptArtifactEnvelope = prepared.promptArtifact;
  let repairBaseInvocationId = invocationId;
  const invocationEventIds: string[] = [];

  const persistDerivedPrompt = async (promptArtifact: PromptArtifactEnvelope): Promise<void> => {
    if (materialStore !== handoffStore) await persistRepairPrompt(materialStore, promptArtifact);
    await persistRepairPrompt(handoffStore, promptArtifact);
  };

  if (maxFollowUpTurns === 0) {
    const firstInvocation = await invokeSpecialistModel(input, prepared, invocationId);
    outputText = firstInvocation.outputText;
    invocationEventIds.push(...firstInvocation.eventIds);
  } else {
    const loopResult = await runInvestigativeMultiTurnLoop({
      runnerInput: input,
      prepared,
      invocationId,
      maxFollowUpTurns,
      initialPassages: corpus.status === "bound" ? corpus.passages : [],
      queryExecutor: input.multiTurnQueryExecutor!,
      persistPrompt: persistDerivedPrompt,
      ...(input.multiTurnLimits?.allowedEvidenceIds === undefined ? {} : { allowedEvidenceIds: input.multiTurnLimits.allowedEvidenceIds }),
      ...(input.multiTurnLimits?.withheldEvidenceIds === undefined ? {} : { withheldEvidenceIds: input.multiTurnLimits.withheldEvidenceIds }),
      ...(input.multiTurnLimits?.isWithheldPassage === undefined ? {} : { isWithheldPassage: input.multiTurnLimits.isWithheldPassage }),
      ...(input.multiTurnLimits?.maxCumulativePassages === undefined ? {} : { maxCumulativePassages: input.multiTurnLimits.maxCumulativePassages }),
      ...(input.multiTurnLimits?.maxCumulativeBytes === undefined ? {} : { maxCumulativeBytes: input.multiTurnLimits.maxCumulativeBytes }),
      ...(input.multiTurnLimits?.wallClockBudgetMs === undefined ? {} : { wallClockBudgetMs: input.multiTurnLimits.wallClockBudgetMs }),
      ...(input.multiTurnLimits?.nowMs === undefined ? {} : { nowMs: input.multiTurnLimits.nowMs })
    });
    invocationEventIds.push(...loopResult.eventIds);
    multiTurnTelemetry = loopResult.telemetry;
    if (loopResult.kind === "cancelled") {
      return withMultiTurnTelemetry(
        blockedHandoff(input, loopResult.reason, prepared.contextPackRefs),
        multiTurnTelemetry
      );
    }
    if (loopResult.kind === "invalid-envelope") {
      return withMultiTurnTelemetry(
        await failedModelOutputResult(input, prepared, handoffStore, sourceEventIds, invocationEventIds),
        multiTurnTelemetry
      );
    }
    outputText = loopResult.outputText;
    followUpPassages = loopResult.followUpPassages;
    repairSourcePrompt = loopResult.finalPromptArtifact;
    repairBaseInvocationId = loopResult.finalInvocationId;
  }

  const effectiveCorpus = mergePlannerCorpusPassages(corpus, followUpPassages);
  const corpusRead = effectiveCorpus.status === "bound"
    ? { harnessToolId: input.mountedCorpusRead?.harnessToolId ?? investigationHarnessReadTool.toolId, helixReportHitCount: effectiveCorpus.passages.length }
    : input.mountedCorpusRead!;
  const claimsRequired = effectiveCorpus.status === "bound" && effectiveCorpus.passages.length > 0;
  const first = checkPlannerModelOutput(outputText, claimsRequired);
  let checked = first;
  if (first.kind === "repairable" && input.providerTransferApproval === undefined) {
    const repair = await invokeSpecialistModelRepairTurn(
      input,
      prepared,
      `${repairBaseInvocationId}_repair`,
      first.issues,
      persistDerivedPrompt,
      repairSourcePrompt
    );
    invocationEventIds.push(...repair.eventIds);
    checked = applyPlannerRepair(first, repair.outputText, claimsRequired);
  }
  const invocation = { eventIds: Object.freeze([...invocationEventIds]) };
  if (checked.kind !== "valid") {
    return withMultiTurnTelemetry(
      await failedModelOutputResult(input, prepared, handoffStore, sourceEventIds, invocation.eventIds),
      multiTurnTelemetry
    );
  }
  const output = checked.output;
  if (!investigationPlannerReferencesAreExact(input, prepared, output, followUpPassages)) {
    return withMultiTurnTelemetry(
      await failedPlannerReferenceResult(input, prepared, invocation.eventIds),
      multiTurnTelemetry
    );
  }
  const resolvedPacks = prepared.promptArtifact.resolvedContextPacks ?? [];
  if (specialistOutputCrossContaminated(jurisdictionPackName(resolvedPacks), output)) {
    return withMultiTurnTelemetry(
      await failedPlannerReferenceResult(input, prepared, invocation.eventIds),
      multiTurnTelemetry
    );
  }
  const verifiedClaims = verifyCorpusClaims(output.claims, effectiveCorpus);
  const claims = verifiedClaims.claims;
  const claimAudit = {
    offeredPassageCount: effectiveCorpus.status === "bound" ? effectiveCorpus.passages.length : 0,
    citedClaimCount: claims.length,
    droppedClaimCount: verifiedClaims.droppedClaimCount
  };
  const artifactPayload = {
    schemaVersion: "investigation-planner-handoff.v1",
    runId: input.runId,
    taskId: input.taskId,
    investigationId: input.investigationId,
    objectiveRefs: [...output.objectiveRefs],
    gapIds: [...output.gapIds],
    prioritizedGaps: output.prioritizedGaps.map((gap) => ({
      gapId: gap.gapId,
      priority: gap.priority,
      linkedEvidenceRefs: [...gap.linkedEvidenceRefs],
      timelineRefs: [...gap.timelineRefs],
      contradictionRefs: [...gap.contradictionRefs],
      rationale: gap.rationale,
      ...(gap.hypothesis === undefined ? {} : { hypothesis: gap.hypothesis }),
      ...(gap.confirmingChanges === undefined ? {} : { confirmingChanges: gap.confirmingChanges }),
      ...(gap.falsifyingChanges === undefined ? {} : { falsifyingChanges: gap.falsifyingChanges }),
      ...(gap.custodian === undefined ? {} : { custodian: gap.custodian }),
      ...(gap.recordSystem === undefined ? {} : { recordSystem: gap.recordSystem }),
      dependencyRefs: [...gap.dependencyRefs]
    })),
    taskCandidates: output.taskCandidates.map((candidate) => ({
      taskId: candidate.taskId,
      summary: candidate.summary,
      priorityRationale: candidate.priorityRationale,
      linkedRefs: [...candidate.linkedRefs],
      approvalRequirements: [...candidate.approvalRequirements]
    })),
    prrDrafts: output.prrDrafts.map((draft) => ({
      draftId: draft.draftId,
      addressee: draft.addressee,
      body: draft.body,
      citedRuleRefs: [...draft.citedRuleRefs],
      evidenceRefs: [...draft.evidenceRefs],
      status: draft.status,
      externalEffect: draft.externalEffect
    })),
    safeNextSteps: [...output.safeNextSteps],
    ...(output.researchActions.length === 0 ? {} : { researchActions: output.researchActions.map((action) => ({
      actionId: action.actionId,
      summary: action.summary,
      evidenceRefs: [...action.evidenceRefs]
    })) }),
    ...(output.contentHashRefs.length === 0 ? {} : { contentHashRefs: [...output.contentHashRefs] }),
    ...(claims.length === 0 ? {} : { claims: claims.map((claim) => ({ ...claim })) }),
    ...(claimAudit.offeredPassageCount === 0 && claimAudit.droppedClaimCount === 0 ? {} : { claimAudit }),
    ...(multiTurnTelemetry === undefined ? {} : { multiTurn: multiTurnTelemetry }),
    corpusRead: { harnessToolId: corpusRead.harnessToolId, helixReportHitCount: corpusRead.helixReportHitCount },
    sourceEventIds: [...sourceEventIds],
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash
  };
  const outputArtifacts: SpecialistWorkflowOutputArtifactDto[] = [];
  let planArtifact: Awaited<ReturnType<typeof writeSpecialistDerivativeArtifact>>;
  let tasksArtifact: Awaited<ReturnType<typeof writeSpecialistDerivativeArtifact>>;
  let draftsArtifact: Awaited<ReturnType<typeof writeSpecialistDerivativeArtifact>>;
  try {
    planArtifact = await writeSpecialistDerivativeArtifact({
      derivativeStore: materialStore,
      artifactKind: "investigation-plan-artifact",
      payload: {
        ...artifactPayload,
        artifactKind: "investigation-plan-artifact",
        planSummary: output.planSummary
      }
    });
    outputArtifacts.push(investigationOutputArtifact(
      input.runId,
      "investigation-plan-artifact",
      planArtifact.artifactHash
    ));
    tasksArtifact = await writeSpecialistDerivativeArtifact({
      derivativeStore: materialStore,
      artifactKind: "task-suggestion-bundle",
      payload: {
        ...artifactPayload,
        artifactKind: "task-suggestion-bundle",
        planSummary: output.planSummary
      }
    });
    outputArtifacts.push(investigationOutputArtifact(
      input.runId,
      "task-suggestion-bundle",
      tasksArtifact.artifactHash
    ));
    draftsArtifact = await writeSpecialistDerivativeArtifact({
      derivativeStore: materialStore,
      artifactKind: "draft-prr-candidate-bundle",
      payload: {
        ...artifactPayload,
        artifactKind: "draft-prr-candidate-bundle",
        planSummary: output.planSummary
      }
    });
    outputArtifacts.push(investigationOutputArtifact(
      input.runId,
      "draft-prr-candidate-bundle",
      draftsArtifact.artifactHash,
      {
        drafts: output.prrDrafts.map((draft) => ({
          draftId: draft.draftId,
          addressee: draft.addressee,
          body: draft.body
        })),
        feeFindings: residentStatutoryReview(prepared.promptArtifact.resolvedContextPacks ?? []).feeFindings,
        oversight: residentStatutoryReview(prepared.promptArtifact.resolvedContextPacks ?? []).oversight,
        enforcementOptions: residentStatutoryReview(prepared.promptArtifact.resolvedContextPacks ?? []).enforcementOptions,
        blockedGates: residentStatutoryReview(prepared.promptArtifact.resolvedContextPacks ?? []).blockedGates
      }
    ));
  } catch {
    return await failedDerivativeArtifactResult(
      input,
      prepared,
      handoffStore,
      sourceEventIds,
      invocation.eventIds,
      outputArtifacts
    );
  }
  const plannerGate = {
    safeSummary: claimAudit.offeredPassageCount === 0 && claimAudit.droppedClaimCount === 0
      ? "Investigation plan, local task suggestions, and PRR draft candidates are ready for review."
      : `Investigation plan, local task suggestions, and PRR draft candidates are ready for review. Corpus claims: ${claimAudit.citedClaimCount} cited, ${claimAudit.droppedClaimCount} dropped because the quote or passage did not match.`,
    nextSafeActions: [{ effect: "none" }]
  };
  assertSpecialistHandoffGates(plannerGate);
  const material = buildSpecialistHandoffMaterial({
    status: "ready-for-review",
    safeSummary: plannerGate.safeSummary,
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_review`,
      label: "Review the investigation planning artifacts",
      kind: "review",
      effect: "none",
      artifactId: `artifact_${input.runId}_plan`
    }],
    sourceEventIds,
    relatedEventIds: [...invocation.eventIds]
  });
  return withMultiTurnTelemetry(
    await recordDurableHandoff({ input, handoffStore, material, eventIds: invocation.eventIds }),
    multiTurnTelemetry
  );
}

function withMultiTurnTelemetry(
  result: RunInvestigationPlannerWorkflowResult,
  multiTurn: InvestigativeMultiTurnTelemetry | undefined
): RunInvestigationPlannerWorkflowResult {
  if (multiTurn === undefined) return result;
  return Object.freeze({ ...result, multiTurn });
}

function mergePlannerCorpusPassages(
  base: CorpusPassagesPayload,
  followUpPassages: readonly InvestigativeFollowUpPassage[]
): CorpusPassagesPayload {
  if (followUpPassages.length === 0) return base;
  const seen = new Set(base.passages.map((passage) => passage.passageId));
  const merged: CorpusPassage[] = [...base.passages];
  for (const followUp of followUpPassages) {
    if (seen.has(followUp.passageId)) continue;
    seen.add(followUp.passageId);
    merged.push(followUpPassageToCorpusPassage(followUp));
  }
  return {
    ...base,
    status: "bound",
    passages: merged
  };
}

async function hasAuthoritativeInvestigationPlannerAttempt(
  input: RunInvestigationPlannerWorkflowInput
): Promise<boolean> {
  const runStream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const started = runStream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  if (
    started.length !== 1 ||
    started[0]!.payload.runType !== "investigation-planner" ||
    started[0]!.payload.taskId !== input.taskId ||
    started[0]!.payload.investigationId !== input.investigationId
  ) {
    return false;
  }

  const orchestration = await input.ledger.readStream(
    taskOrchestrationStreamId(input.taskId, "investigation-planner")
  );
  const checkpoints = orchestration.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.checkpointed"> =>
    event.type === "agent.task.orchestration.checkpointed" &&
    event.payload.taskId === input.taskId &&
    event.payload.runType === "investigation-planner" &&
    event.payload.checkpointKind === "runner-dispatching" &&
    event.payload.runId === input.runId &&
    event.payload.attemptId.length > 0 &&
    Number.isInteger(event.payload.retryGeneration) &&
    event.payload.retryGeneration >= 0 &&
    Number.isInteger(event.payload.leaseClaimGeneration) &&
    event.payload.leaseClaimGeneration > 0
  );
  if (checkpoints.length !== 1) return false;
  const checkpoint = checkpoints[0]!;
  const claims = orchestration.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.claimed"> =>
    event.type === "agent.task.orchestration.claimed" &&
    event.payload.taskId === input.taskId &&
    event.payload.runType === "investigation-planner" &&
    event.payload.attemptId === checkpoint.payload.attemptId &&
    event.payload.retryGeneration === checkpoint.payload.retryGeneration &&
    event.payload.leaseClaimGeneration === checkpoint.payload.leaseClaimGeneration
  );
  if (
    claims.length !== 1 ||
    checkpoint.context.causationId !== claims[0]!.id ||
    claims[0]!.sequence >= checkpoint.sequence
  ) {
    return false;
  }
  return !orchestration.some((event): event is KnowledgeEventOf<"agent.task.orchestration.released"> =>
    event.type === "agent.task.orchestration.released" &&
    event.payload.taskId === input.taskId &&
    event.payload.runType === "investigation-planner" &&
    event.payload.attemptId === checkpoint.payload.attemptId &&
    event.payload.retryGeneration === checkpoint.payload.retryGeneration &&
    event.payload.leaseClaimGeneration === checkpoint.payload.leaseClaimGeneration &&
    event.payload.claimEventId === claims[0]!.id
  );
}

async function resumeDurableFinalOutput(
  input: RunInvestigationPlannerWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore
): Promise<RunInvestigationPlannerWorkflowResult | undefined> {
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const finalOutputs = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
    event.type === "agent.specialist-run.step.recorded" &&
    event.payload.runId === input.runId &&
    event.payload.stepKind === "final-output"
  );
  if (finalOutputs.length === 0) return undefined;
  if (finalOutputs.length !== 1) {
    return blockedHandoff(input, "A unique durable final-output step is required before investigation handoff recovery.");
  }
  const finalOutput = finalOutputs[0]!;
  if (!isExactInvestigationPlannerRecovery(stream, input)) {
    return blockedHandoff(
      input,
      "Recovered final output does not belong to the exact investigation planner specialist run."
    );
  }
  const persisted = await readOutputPersistedRecovery(input, handoffStore, finalOutput);
  if (persisted === undefined) {
    return blockedHandoff(input, "Recovered final output cannot be read back as a durable investigation planner handoff.");
  }
  const handoffAuthorityWitness = input.handoffAuthorityWitness;
  if (handoffAuthorityWitness === undefined) return persisted;
  let recorded: Awaited<ReturnType<typeof recordAuthorityBoundSpecialistHandoff>>;
  try {
    recorded = await recordAuthorityBoundSpecialistHandoff({
      ledger: input.ledger,
      manifestStore: handoffStore,
      actor: input.actor,
      now: input.now,
      runId: input.runId,
      taskId: input.taskId,
      handoffAuthorityWitness
    });
  } catch {
    return persisted;
  }
  if (recorded.manifest.finalOutputEventId !== finalOutput.id) {
    return blockedHandoff(input, "Recovered investigation handoff did not read back the exact durable final-output event.");
  }
  return Object.freeze({
    handoff: Object.freeze({ ...recorded.handoff, lifecycle: "handoff-recorded" as const }),
    diagnostics: Object.freeze([]),
    eventIds: Object.freeze([
      finalOutput.id,
      recorded.prepared.id,
      recorded.recorded.id,
      recorded.terminal.id,
      recorded.taskStatus.id
    ]),
    readback: recorded.readback
  });
}

function isExactInvestigationPlannerRecovery(
  stream: readonly KnowledgeEvent[],
  input: RunInvestigationPlannerWorkflowInput
): boolean {
  const started = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  return started.length === 1 &&
    started[0]!.payload.runType === "investigation-planner" &&
    started[0]!.payload.taskId === input.taskId &&
    started[0]!.payload.investigationId === input.investigationId;
}

async function readOutputPersistedRecovery(
  input: RunInvestigationPlannerWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore,
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">
): Promise<RunInvestigationPlannerWorkflowResult | undefined> {
  const materialHash = finalOutput.payload.handoffMaterialArtifactHash;
  if (materialHash === undefined) return undefined;
  try {
    const bytes = await handoffStore.get(materialHash as `sha256:${string}`);
    if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== materialHash) return undefined;
    const material = parseSpecialistHandoffMaterial(JSON.parse(bytes.toString("utf8")));
    if (
      finalOutput.payload.stepId !== `step_${input.runId}_final_output` ||
      finalOutput.payload.stepKind !== "final-output" ||
      finalOutput.payload.stepSchemaId !== "investigation-planner-handoff.v1" ||
      finalOutput.payload.idempotencyKey !==
        `specialist-final-output:${input.runId}:${input.taskId}:investigation-planner:${material.status}:${materialHash}`
    ) {
      return undefined;
    }
    return outputPersistedResult({
      input,
      handoffStore,
      material,
      eventIds: material.relatedEventIds
    }, finalOutput.id);
  } catch {
    return undefined;
  }
}

function blockedHandoff(
  input: RunInvestigationPlannerWorkflowInput,
  summary: string,
  contextPackRefs: readonly import("./context-packs.js").ContextPackRef[] = [],
  diagnostics: readonly InvestigationPlannerWorkflowDiagnostic[] = []
): RunInvestigationPlannerWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1", runType: "investigation-planner", runId: input.runId, taskId: input.taskId,
    residentAgentId: "agent_default", generatedAt: input.now(), status: "blocked", safeSummary: summary,
    contextPackRefs, outputArtifacts: [], toolRequestIds: [], approvalRequirements: [],
    nextSafeActions: [{ actionId: `action_${input.runId}_inspect`, label: "Inspect investigation scope and governance status", kind: "inspect", effect: "none" }]
  });
  return resultWithLegacyHandoff(handoff, [], diagnostics);
}

function hasStaleEvidence(contextPackRefs: readonly import("./context-packs.js").ContextPackRef[]): boolean {
  return contextPackRefs.some((ref) =>
    ref.contextPackId === "evidence-summary.v1" &&
    (ref.stalenessInputs ?? []).some((input) => /^(?:source-)?stale(?:-source)?$/i.test(input.kind))
  );
}

function resultWithLegacyHandoff(
  handoff: LegacySpecialistWorkflowHandoffDto,
  eventIds: readonly string[],
  diagnostics: readonly InvestigationPlannerWorkflowDiagnostic[] = [],
  lifecycle: "no-output" | "output-persisted" = "no-output"
): RunInvestigationPlannerWorkflowResult {
  return Object.freeze({
    handoff: Object.freeze({ ...handoff, lifecycle }),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
    eventIds: Object.freeze([...eventIds])
  });
}

function requireHandoffStore(input: RunInvestigationPlannerWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.handoffStore;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A durable investigation handoff store is required before model invocation.");
  }
  return store;
}

function requireMaterialStore(input: RunInvestigationPlannerWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.derivativeStore as SpecialistHandoffManifestStore | undefined;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A readable investigation derivative material store is required before model invocation.");
  }
  return store;
}

async function verifiedSourceEventIds(
  input: RunInvestigationPlannerWorkflowInput,
  contextPackRefs: readonly ContextPackRef[]
): Promise<readonly string[] | undefined> {
  const sourceEventIds = uniqueStrings(contextPackRefs.flatMap((ref) => ref.sourceEventIds ?? []));
  if (sourceEventIds.length === 0) return undefined;
  const eventIds = new Set((await input.ledger.readAll()).map((event) => event.id));
  return sourceEventIds.every((eventId) => eventIds.has(eventId)) ? sourceEventIds : undefined;
}

async function persistHandoffDependencies(
  store: SpecialistHandoffManifestStore,
  prepared: PreparedSpecialistRun
): Promise<void> {
  const resolvedContextPacks = prepared.promptArtifact.resolvedContextPacks;
  if (resolvedContextPacks === undefined || resolvedContextPacks.length !== prepared.contextPackRefs.length) {
    throw new Error("Durable investigation handoff requires exact resolved context packs.");
  }
  for (const resolved of resolvedContextPacks) {
    const matchingRef = prepared.contextPackRefs.find((ref) =>
      ref.contextPackId === resolved.ref.contextPackId && ref.contentHash === resolved.ref.contentHash
    );
    if (matchingRef === undefined) {
      throw new Error("Resolved context pack does not match the durable handoff binding.");
    }
    await writeAndReadExact(store, resolved.ref.contentHash as `sha256:${string}`, Buffer.from(serializeContextPackPayload(resolved.payload)));
  }
  const uniqueArtifactHashes = [...new Set(
    prepared.contextPackRefs.flatMap((ref) => ref.artifactHashes ?? [])
  )] as `sha256:${string}`[];
  if (typeof store.verifyArtifacts === "function") {
    await store.verifyArtifacts(uniqueArtifactHashes);
  } else {
    for (const artifactHash of uniqueArtifactHashes) {
      await readAndVerifyExisting(store, artifactHash);
    }
  }
  await writeAndReadExact(
    store,
    prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    canonicalPromptArtifactBytes(prepared.promptArtifact)
  );
}

async function writeAndReadExact(
  store: SpecialistHandoffManifestStore,
  expectedHash: `sha256:${string}`,
  bytes: Buffer
): Promise<void> {
  const stored = await store.put(bytes);
  if (stored.contentHash !== expectedHash || stored.sizeBytes !== bytes.byteLength) {
    throw new Error("Durable investigation handoff dependency store returned a mismatched receipt.");
  }
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(bytes)) {
    throw new Error("Durable investigation handoff dependency readback did not match exact bytes.");
  }
}

async function readAndVerifyExisting(store: SpecialistHandoffManifestStore, expectedHash: `sha256:${string}`): Promise<void> {
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || hashBytes(readback) !== expectedHash) {
    throw new Error("Durable investigation handoff dependency artifact is unavailable or mismatched.");
  }
}

function canonicalPromptArtifactBytes(envelope: PromptArtifactEnvelope): Buffer {
  const { inputArtifactHash: _inputArtifactHash, ...manifest } = envelope.manifest;
  return Buffer.from(serializeContextPackPayload({ manifest, text: envelope.text }));
}

function hashBytes(bytes: Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

function investigationOutputArtifact(
  runId: string,
  artifactKind: "investigation-plan-artifact" | "task-suggestion-bundle" | "draft-prr-candidate-bundle",
  artifactHash: `sha256:${string}`,
  investigativeReview?: SpecialistWorkflowOutputArtifactDto["investigativeReview"]
): SpecialistWorkflowOutputArtifactDto {
  const details = artifactKind === "investigation-plan-artifact"
    ? { artifactId: `artifact_${runId}_plan`, safeSummary: "Local investigation plan artifact hash is ready for review." }
    : artifactKind === "task-suggestion-bundle"
      ? { artifactId: `artifact_${runId}_tasks`, safeSummary: "Local task suggestions require investigator review." }
      : { artifactId: `artifact_${runId}_prr_drafts`, safeSummary: "Local PRR draft candidates have not been sent." };
  return Object.freeze({
    ...details,
    artifactKind,
    schemaId: "investigation-planner-handoff.v1",
    artifactHash,
    ...(investigativeReview === undefined ? {} : { investigativeReview })
  });
}

async function recordDurableHandoff(input: {
  readonly input: RunInvestigationPlannerWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunInvestigationPlannerWorkflowResult> {
  const materialStore = requireMaterialStore(input.input);
  let finalOutput: Awaited<ReturnType<typeof appendSpecialistFinalOutputStep>>;
  try {
    for (const artifact of input.material.outputArtifacts) {
      await copyExactArtifact(materialStore, input.handoffStore, artifact.artifactHash);
    }
    finalOutput = await appendSpecialistFinalOutputStep({
      ledger: input.input.ledger,
      materialStore,
      actor: input.input.actor,
      now: input.input.now,
      runId: input.input.runId,
      taskId: input.input.taskId,
      handoffMaterial: input.material
    });
    await copyExactArtifact(
      materialStore,
      input.handoffStore,
      finalOutput.payload.handoffMaterialArtifactHash as `sha256:${string}`
    );
  } catch {
    return await finalOutputStorageFailureResult(input);
  }
  const handoffAuthorityWitness = input.input.handoffAuthorityWitness;
  if (handoffAuthorityWitness === undefined) return outputPersistedResult(input, finalOutput.id);
  let recorded: Awaited<ReturnType<typeof recordAuthorityBoundSpecialistHandoff>>;
  try {
    recorded = await recordAuthorityBoundSpecialistHandoff({
      ledger: input.input.ledger,
      manifestStore: input.handoffStore,
      actor: input.input.actor,
      now: input.input.now,
      runId: input.input.runId,
      taskId: input.input.taskId,
      handoffAuthorityWitness
    });
  } catch {
    return outputPersistedResult(input, finalOutput.id);
  }
  return Object.freeze({
    handoff: Object.freeze({ ...recorded.handoff, lifecycle: "handoff-recorded" as const }),
    diagnostics: Object.freeze([]),
    eventIds: Object.freeze([
      ...input.eventIds,
      finalOutput.id,
      recorded.prepared.id,
      recorded.recorded.id,
      recorded.terminal.id,
      recorded.taskStatus.id
    ]),
    readback: recorded.readback
  });
}

async function copyExactArtifact(
  source: SpecialistHandoffManifestStore,
  target: SpecialistHandoffManifestStore,
  contentHash: `sha256:${string}`
): Promise<void> {
  const bytes = await source.get(contentHash);
  if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== contentHash) {
    throw new Error("Investigation handoff material source is unavailable or mismatched.");
  }
  if (source !== target) await writeAndReadExact(target, contentHash, Buffer.from(bytes));
}

async function finalOutputStorageFailureResult(input: {
  readonly input: RunInvestigationPlannerWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunInvestigationPlannerWorkflowResult> {
  let failureEventId: string | undefined;
  try {
    const failure = await appendSpecialistFailure({
      ledger: input.input.ledger,
      actor: input.input.actor,
      now: input.input.now,
      runId: input.input.runId,
      category: "external-effect-failed",
      message: "Investigation planner handoff material could not be persisted.",
      retryable: true,
      allowedActions: ["repair durable investigation handoff storage and retry"],
      ...(input.eventIds.at(-1) === undefined ? {} : { causationId: input.eventIds.at(-1) })
    });
    failureEventId = failure.id;
  } catch {
    // The returned handoff remains secret-safe even when the ledger is unavailable.
  }
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "investigation-planner",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "failed",
    safeSummary: "Investigation planning could not persist its durable handoff material.",
    contextPackRefs: input.material.contextPackRefs,
    promptArtifactHash: input.material.promptArtifactHash,
    outputArtifacts: input.material.outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.input.runId}_repair_handoff_storage`,
      label: "Repair durable investigation handoff storage and retry",
      kind: "retry",
      effect: "none",
      ...(input.material.outputArtifacts[0] === undefined ? {} : { artifactId: input.material.outputArtifacts[0].artifactId })
    }],
    failure: {
      category: "external-effect-failed",
      code: "investigation-planner-final-output-storage-failed",
      safeSummary: "Durable handoff material storage failed after safe model invocation.",
      retryable: true
    }
  });
  return resultWithLegacyHandoff(
    handoff,
    [...input.eventIds, ...(failureEventId === undefined ? [] : [failureEventId])],
    [{
      category: "artifact-missing",
      safeSummary: "Durable handoff material storage was unavailable after safe model invocation."
    }]
  );
}

function outputPersistedResult(input: {
  readonly input: RunInvestigationPlannerWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}, finalOutputEventId: string): RunInvestigationPlannerWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "investigation-planner",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "blocked",
    safeSummary: "Investigation output is persisted, but durable handoff recording must resume after storage is restored.",
    contextPackRefs: input.material.contextPackRefs,
    promptArtifactHash: input.material.promptArtifactHash,
    outputArtifacts: input.material.outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.input.runId}_resume_handoff_recording`,
      label: "Restore durable handoff storage and resume recording",
      kind: "retry",
      effect: "none",
      ...(input.material.outputArtifacts[0] === undefined ? {} : { artifactId: input.material.outputArtifacts[0].artifactId })
    }]
  });
  return resultWithLegacyHandoff(
    handoff,
    [...input.eventIds, finalOutputEventId],
    [{
      category: "artifact-missing",
      safeSummary: "Final output is ledger-bound, but durable handoff manifest recording must be resumed."
    }],
    "output-persisted"
  );
}

type PlannerModelOutput = Extract<ReturnType<typeof validateProductionSpecialistProviderOutput>, { readonly runType: "investigation-planner" }>["value"];

type PlannerOutputCheck =
  | { readonly kind: "valid"; readonly output: PlannerModelOutput }
  | { readonly kind: "repairable"; readonly json: Record<string, unknown>; readonly issues: readonly ProductionSpecialistRepairIssue[] }
  | { readonly kind: "invalid" };

const authorityClaimIssue = /must not claim authority, an external effect, or accepted ontology truth$/;

function checkPlannerModelOutput(outputText: string, claimsRequired: boolean): PlannerOutputCheck {
  let json: unknown;
  try {
    json = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid" };
  }
  return checkPlannerOutputValue(json, claimsRequired);
}

function checkPlannerOutputValue(json: unknown, claimsRequired: boolean): PlannerOutputCheck {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return { kind: "invalid" };
  const record = json as Record<string, unknown>;
  const claimsMissing = claimsRequired && (!Array.isArray(record.claims) || record.claims.length === 0);
  const claimsIssue: readonly ProductionSpecialistRepairIssue[] = claimsMissing ? [{ path: "claims", rule: "claims-required" }] : [];
  let output: PlannerModelOutput;
  try {
    const validated = validateProductionSpecialistProviderOutput({ runType: "investigation-planner", value: json });
    if (validated.runType !== "investigation-planner") return { kind: "invalid" };
    output = validated.value;
  } catch (error) {
    const issues = authorityClaimRepairIssues(record, error);
    return issues === undefined ? { kind: "invalid" } : { kind: "repairable", json: record, issues: [...issues, ...claimsIssue] };
  }
  return claimsIssue.length === 0 ? { kind: "valid", output } : { kind: "repairable", json: record, issues: claimsIssue };
}

function authorityClaimRepairIssues(
  json: Record<string, unknown>,
  error: unknown
): readonly ProductionSpecialistRepairIssue[] | undefined {
  const zodIssues = (error as { readonly issues?: unknown } | null)?.issues;
  if (!Array.isArray(zodIssues) || zodIssues.length === 0) return undefined;
  const issues = new Map<string, ProductionSpecialistRepairIssue>();
  for (const issue of zodIssues as readonly { readonly code?: unknown; readonly message?: unknown; readonly path?: unknown }[]) {
    if (issue.code !== "custom" || typeof issue.message !== "string" || !authorityClaimIssue.test(issue.message) ||
      !Array.isArray(issue.path) || issue.path.length === 0 ||
      !issue.path.every((segment) => typeof segment === "string" || typeof segment === "number")) {
      return undefined;
    }
    const segments = issue.path as readonly (string | number)[];
    const previousText = repairableText(valueAtPath(json, segments));
    const path = segments.join(".");
    if (previousText === undefined || path === "claims") return undefined;
    issues.set(path, { path, rule: "authority-claim", previousText });
  }
  return [...issues.values()];
}

function applyPlannerRepair(
  first: Extract<PlannerOutputCheck, { readonly kind: "repairable" }>,
  outputText: string,
  claimsRequired: boolean
): PlannerOutputCheck {
  let reply: unknown;
  try {
    reply = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid" };
  }
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) return { kind: "invalid" };
  const { repairs, claims, ...unknownFields } = reply as Record<string, unknown>;
  if (Object.keys(unknownFields).length > 0 || (repairs !== undefined && !Array.isArray(repairs))) return { kind: "invalid" };
  const textPaths = new Set(first.issues.filter((issue) => issue.rule === "authority-claim").map((issue) => issue.path));
  const claimsListed = first.issues.some((issue) => issue.rule === "claims-required");
  const merged = structuredClone(first.json);
  const repaired = new Set<string>();
  for (const item of (repairs ?? []) as readonly unknown[]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return { kind: "invalid" };
    const { path, text, ...extra } = item as Record<string, unknown>;
    if (Object.keys(extra).length > 0 || typeof path !== "string" || typeof text !== "string" ||
      !textPaths.has(path) || repaired.has(path)) {
      return { kind: "invalid" };
    }
    if (!setValueAtPath(merged, path.split("."), text)) return { kind: "invalid" };
    repaired.add(path);
  }
  if (claims !== undefined && claimsListed) {
    merged.claims = claims;
  } else if (claims !== undefined && !(Array.isArray(claims) && claims.length === 0)) {
    return { kind: "invalid" };
  }
  const checked = checkPlannerOutputValue(merged, claimsRequired);
  return checked.kind === "valid" ? checked : { kind: "invalid" };
}

function repairableText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    return value.filter((item) => item.length > 0).join(" ");
  }
  return undefined;
}

function valueAtPath(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const segment of path) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current) !== (typeof segment === "number")) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

function setValueAtPath(target: Record<string, unknown>, path: readonly string[], text: string): boolean {
  let current: unknown = target;
  for (const [index, raw] of path.entries()) {
    const segment: string | number = Array.isArray(current) && /^(?:0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : raw;
    if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) return false;
    const container = current as Record<string | number, unknown>;
    if (index === path.length - 1) {
      if (repairableText(container[segment]) === undefined) return false;
      container[segment] = text;
      return true;
    }
    current = container[segment];
  }
  return false;
}

async function persistRepairPrompt(store: SpecialistHandoffManifestStore, promptArtifact: PromptArtifactEnvelope): Promise<void> {
  await writeAndReadExact(
    store,
    promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    canonicalPromptArtifactBytes(promptArtifact)
  );
}

function investigationPlannerReferencesAreExact(
  input: RunInvestigationPlannerWorkflowInput,
  prepared: PreparedSpecialistRun,
  output: PlannerModelOutput,
  followUpPassages: readonly InvestigativeFollowUpPassage[] = []
): boolean {
  const resolved = prepared.promptArtifact.resolvedContextPacks ?? [];
  const contextRefs = new Set<string>([input.taskId, input.investigationId ?? ""]);
  for (const pack of resolved) collectContextStrings(pack.payload, contextRefs);
  const evidenceRefs = new Set(contextFieldValues(resolved, "evidence-summary.v1", "evidenceId"));
  for (const passage of followUpPassages) {
    evidenceRefs.add(passage.evidenceId);
    contextRefs.add(passage.evidenceId);
    contextRefs.add(passage.contentHash);
    contextRefs.add(passage.passageId);
  }
  const timelineRefs = contextFieldValues(resolved, "timeline-draft-summary.v1", "itemId");
  const contradictionRefs = contextFieldValues(resolved, "contradiction-candidate-summary.v1", "candidateId");
  const objectiveRefs = new Set(output.objectiveRefs);
  const gapIds = new Set(output.gapIds);
  if (objectiveRefs.size !== output.objectiveRefs.length || objectiveRefs.size === 0 ||
    [...objectiveRefs].some((ref) => !contextRefs.has(ref)) ||
    gapIds.size !== output.gapIds.length || gapIds.size === 0 ||
    output.prioritizedGaps.length !== gapIds.size ||
    new Set(output.prioritizedGaps.map((gap) => gap.gapId)).size !== gapIds.size) {
    return false;
  }
  const linkedRefs = new Set([...contextRefs, ...objectiveRefs, ...gapIds]);
  for (const gap of output.prioritizedGaps) {
    if (!gapIds.has(gap.gapId) ||
      gap.linkedEvidenceRefs.some((ref) => !evidenceRefs.has(ref)) ||
      gap.timelineRefs.some((ref) => !timelineRefs.has(ref)) ||
      gap.contradictionRefs.some((ref) => !contradictionRefs.has(ref)) ||
      gap.dependencyRefs.some((ref) => !linkedRefs.has(ref)) ||
      gap.linkedEvidenceRefs.length + gap.timelineRefs.length + gap.contradictionRefs.length === 0) {
      return false;
    }
  }
  return output.taskCandidates.every((candidate) =>
    candidate.linkedRefs.length > 0 && candidate.linkedRefs.every((ref) => linkedRefs.has(ref))
  );
}

function contextFieldValues(
  resolved: readonly NonNullable<PromptArtifactEnvelope["resolvedContextPacks"]>[number][],
  contextPackId: string,
  field: string
): ReadonlySet<string> {
  const values = new Set<string>();
  for (const pack of resolved) {
    if (pack.ref.contextPackId === contextPackId) collectFieldStrings(pack.payload, field, values);
  }
  return values;
}

function collectContextStrings(value: unknown, output: Set<string>): void {
  if (typeof value === "string") {
    output.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectContextStrings(item, output);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectContextStrings(item, output);
  }
}

function collectFieldStrings(value: unknown, field: string, output: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectFieldStrings(item, field, output);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (key === field && typeof item === "string") output.add(item);
    collectFieldStrings(item, field, output);
  }
}

interface PlannerFailureReason {
  readonly message: string;
  readonly allowedAction: string;
  readonly safeSummary: string;
  readonly actionSuffix: string;
  readonly label: string;
  readonly code: string;
  readonly failureSummary: string;
}

const plannerReferenceFailure: PlannerFailureReason = Object.freeze({
  message: "Investigation planner output references were not bound to the selected resolved context.",
  allowedAction: "retry with exact selected investigation context references",
  safeSummary: "Investigation planning returned references outside the selected context.",
  actionSuffix: "retry_context_refs",
  label: "Retry with exact selected investigation references",
  code: "investigation-planner-reference-binding-invalid",
  failureSummary: "Planner references did not match the selected resolved context."
});

async function failedPlannerReferenceResult(
  input: RunInvestigationPlannerWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[],
  reason: PlannerFailureReason = plannerReferenceFailure
): Promise<RunInvestigationPlannerWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: reason.message,
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : reason.allowedAction],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "investigation-planner",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: reason.safeSummary,
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, reason.actionSuffix, reason.label)],
    failure: {
      category: "model-output-invalid",
      code: reason.code,
      safeSummary: reason.failureSummary,
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

async function failedModelOutputResult(
  input: RunInvestigationPlannerWorkflowInput,
  prepared: PreparedSpecialistRun,
  handoffStore: SpecialistHandoffManifestStore,
  sourceEventIds: readonly string[],
  invocationEventIds: readonly string[]
): Promise<RunInvestigationPlannerWorkflowResult> {
  const material = buildSpecialistHandoffMaterial({
    status: "failed",
    safeSummary: "Investigation planning could not produce valid structured artifacts.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_model", "Retry investigation planner model output")],
    failure: {
      category: "model-output-invalid",
      code: "investigation-planner-model-output-invalid",
      safeSummary: "Model output failed investigation planner schema validation.",
      retryable: input.retryableFailures !== false
    },
    sourceEventIds,
    relatedEventIds: uniqueStrings(invocationEventIds)
  });
  return await recordDurableHandoff({
    input,
    handoffStore,
    material,
    eventIds: invocationEventIds
  });
}

function failureNextAction(
  input: RunInvestigationPlannerWorkflowInput,
  retrySuffix: string,
  retryLabel: string
): { readonly actionId: string; readonly label: string; readonly kind: "retry" | "inspect"; readonly effect: "none" } {
  return input.retryableFailures === false
    ? { actionId: `action_${input.runId}_inspect_model_output`, label: "Inspect the investigation planner model output", kind: "inspect", effect: "none" }
    : { actionId: `action_${input.runId}_${retrySuffix}`, label: retryLabel, kind: "retry", effect: "none" };
}

async function failedDerivativeArtifactResult(
  input: RunInvestigationPlannerWorkflowInput,
  prepared: PreparedSpecialistRun,
  handoffStore: SpecialistHandoffManifestStore,
  sourceEventIds: readonly string[],
  invocationEventIds: readonly string[],
  outputArtifacts: readonly SpecialistWorkflowOutputArtifactDto[]
): Promise<RunInvestigationPlannerWorkflowResult> {
  const material = buildSpecialistHandoffMaterial({
    status: "failed",
    safeSummary: "Investigation planning could not publish local derivative artifacts.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_retry_storage`,
      label: "Retry investigation planning after derivative storage is healthy",
      kind: "retry",
      effect: "none"
    }],
    failure: {
      category: "external-effect-failed",
      code: "investigation-planner-derivative-storage-failed",
      safeSummary: "Derivative artifact storage failed before the investigation handoff could complete.",
      retryable: true
    },
    sourceEventIds,
    relatedEventIds: uniqueStrings(invocationEventIds)
  });
  return await recordDurableHandoff({
    input,
    handoffStore,
    material,
    eventIds: invocationEventIds
  });
}
