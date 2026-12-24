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
  corpusPassagesFromPacks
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
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import type { ProductionSpecialistRepairIssue } from "./production-specialist-prompts.js";
import {
  buildContradictionDossierFromContext,
  type ContradictionCandidateDossier
} from "./sourced-investigation-workflows.js";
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

export interface ContradictionFinderMultiTurnLimits {
  readonly maxCumulativePassages?: number | undefined;
  readonly maxCumulativeBytes?: number | undefined;
  readonly wallClockBudgetMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly allowedEvidenceIds?: ReadonlySet<string> | undefined;
  readonly isWithheldPassage?: ((text: string) => boolean) | undefined;
}

export interface ContradictionFinderAdditionalEvidenceCitation {
  readonly evidenceId: string;
  readonly contentHash: `sha256:${string}`;
  readonly ingestionEventId: string;
}

export interface RunContradictionFinderWorkflowInput extends SpecialistRunnerBaseInput {
  readonly investigationId?: string | undefined;
  readonly handoffStore?: SpecialistHandoffManifestStore;
  readonly handoffAuthorityWitness?: MountedSpecialistHandoffAuthorityWitness | undefined;
  readonly withheldEvidenceIds?: ReadonlySet<string> | undefined;
  readonly retryableFailures?: boolean;
  readonly maxFollowUpTurns?: number | undefined;
  readonly multiTurnQueryExecutor?: InvestigativeMultiTurnQueryExecutor | undefined;
  readonly multiTurnLimits?: ContradictionFinderMultiTurnLimits | undefined;
  readonly additionalEvidenceById?: ReadonlyMap<string, ContradictionFinderAdditionalEvidenceCitation> | undefined;
}

export interface ContradictionFinderWorkflowDiagnostic {
  readonly category: "source-stale" | "artifact-missing";
  readonly safeSummary: string;
}

export type ContradictionFinderWorkflowHandoff =
  | (LegacySpecialistWorkflowHandoffDto & { readonly lifecycle: "no-output" | "output-persisted" })
  | (SpecialistWorkflowHandoffDto & { readonly lifecycle: "handoff-recorded" });

export interface RunContradictionFinderWorkflowResult {
  readonly handoff: ContradictionFinderWorkflowHandoff;
  readonly diagnostics: readonly ContradictionFinderWorkflowDiagnostic[];
  readonly eventIds: readonly string[];
  readonly readback?: SpecialistHandoffReadback | undefined;
  readonly multiTurn?: InvestigativeMultiTurnTelemetry | undefined;
}

export async function runContradictionFinderWorkflow(
  input: RunContradictionFinderWorkflowInput
): Promise<RunContradictionFinderWorkflowResult> {
  if (!(await hasAuthoritativeContradictionFinderAttempt(input))) {
    return blockedHandoff(
      input,
      "Contradiction finder orchestration attempt is missing, stale, or does not bind the exact resident task and run."
    );
  }
  if (input.handoffStore !== undefined) {
    const resumed = await resumeDurableFinalOutput(input, input.handoffStore);
    if (resumed !== undefined) return resumed;
  }
  const prepared = await prepareSpecialistRun(input, "contradiction-finder");
  if (hasStaleEvidence(prepared.contextPackRefs)) {
    return blockedHandoff(
      input,
      "Evidence is stale and must be refreshed before contradiction review can continue.",
      prepared.contextPackRefs,
      [{
        category: "source-stale",
        safeSummary: "Evidence context indicates a stale source and no advisory handoff was recorded."
      }]
    );
  }
  if (governanceLockIsActive(prepared.contextPackRefs, prepared.promptArtifact.resolvedContextPacks)) {
    return blockedHandoff(input, "Active governance lock blocks contradiction review.", prepared.contextPackRefs);
  }
  const handoffStore = requireHandoffStore(input);
  const materialStore = requireMaterialStore(input);
  if (input.handoffAuthorityWitness === undefined) {
    return blockedHandoff(
      input,
      "A current mounted authority is required before contradiction review can record a durable handoff.",
      prepared.contextPackRefs
    );
  }
  const sourceEventIds = await verifiedSourceEventIds(input, prepared.contextPackRefs);
  if (sourceEventIds === undefined) {
    return blockedHandoff(
      input,
      "Evidence source bindings are stale and must be refreshed before contradiction review can continue.",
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
      "Contradiction review could not verify durable handoff dependencies.",
      prepared.contextPackRefs,
      [{
        category: "artifact-missing",
        safeSummary: "Durable context or prompt artifact readback was unavailable and no advisory handoff was recorded."
      }]
    );
  }

  const resolvedPacks = prepared.promptArtifact.resolvedContextPacks ?? [];
  const corpus = corpusPassagesFromPacks(resolvedPacks);
  if (corpus === undefined) {
    return blockedHandoff(input, "Corpus passages must be bound to the contradiction prompt before review.", prepared.contextPackRefs);
  }

  const invocationId = `inv_${input.runId}_contradiction_finder`;
  const maxFollowUpTurns = parseMaxFollowUpTurns(input.maxFollowUpTurns);
  if (maxFollowUpTurns >= 1 && (input.multiTurnQueryExecutor === undefined || input.providerTransferApproval !== undefined)) {
    return blockedHandoff(
      input,
      "Multi-turn contradiction review requires a read-only local query executor and cannot run under single-prompt byte-transfer approval.",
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
      ...(input.withheldEvidenceIds === undefined ? {} : { withheldEvidenceIds: input.withheldEvidenceIds }),
      ...(input.multiTurnLimits?.isWithheldPassage === undefined ? {} : { isWithheldPassage: input.multiTurnLimits.isWithheldPassage }),
      ...(input.multiTurnLimits?.maxCumulativePassages === undefined ? {} : { maxCumulativePassages: input.multiTurnLimits.maxCumulativePassages }),
      ...(input.multiTurnLimits?.maxCumulativeBytes === undefined ? {} : { maxCumulativeBytes: input.multiTurnLimits.maxCumulativeBytes }),
      ...(input.multiTurnLimits?.wallClockBudgetMs === undefined ? {} : { wallClockBudgetMs: input.multiTurnLimits.wallClockBudgetMs }),
      ...(input.multiTurnLimits?.nowMs === undefined ? {} : { nowMs: input.multiTurnLimits.nowMs })
    });
    invocationEventIds.push(...loopResult.eventIds);
    multiTurnTelemetry = loopResult.telemetry;
    if (loopResult.kind === "cancelled") {
      return withContradictionMultiTurnTelemetry(
        blockedHandoff(input, loopResult.reason, prepared.contextPackRefs),
        multiTurnTelemetry
      );
    }
    if (loopResult.kind === "invalid-envelope") {
      return withContradictionMultiTurnTelemetry(
        await failedModelOutputResult(input, prepared, invocationEventIds),
        multiTurnTelemetry
      );
    }
    outputText = loopResult.outputText;
    followUpPassages = loopResult.followUpPassages;
    repairSourcePrompt = loopResult.finalPromptArtifact;
    repairBaseInvocationId = loopResult.finalInvocationId;
  }

  const first = checkContradictionModelOutput(outputText);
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
    checked = applyContradictionRepair(first, repair.outputText);
  }
  const invocation = { eventIds: Object.freeze([...invocationEventIds]) };
  if (checked.kind !== "valid") {
    return withContradictionMultiTurnTelemetry(
      await failedModelOutputResult(input, prepared, invocation.eventIds),
      multiTurnTelemetry
    );
  }

  const additionalPassages = followUpPassages.map(followUpPassageToCorpusPassage);
  const discoveredAdditionalEvidence = buildDiscoveredAdditionalEvidence(
    followUpPassages,
    input.additionalEvidenceById
  );

  let dossier: ContradictionCandidateDossier;
  try {
    dossier = buildContradictionDossierFromContext({
      runId: input.runId,
      taskId: input.taskId,
      ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
      contextPacks: resolvedPacks,
      rawOutput: checked.output,
      requirePassageCitations: corpus.status === "bound" || additionalPassages.length > 0,
      ...(input.withheldEvidenceIds === undefined ? {} : { withheldEvidenceIds: input.withheldEvidenceIds }),
      ...(additionalPassages.length === 0 ? {} : { additionalPassages }),
      ...(discoveredAdditionalEvidence.size === 0 ? {} : { additionalEvidence: discoveredAdditionalEvidence }),
      ...(multiTurnTelemetry === undefined ? {} : { multiTurn: multiTurnTelemetry })
    });
  } catch {
    return withContradictionMultiTurnTelemetry(
      await failedGroundingResult(input, prepared, invocation.eventIds),
      multiTurnTelemetry
    );
  }

  const outputArtifacts: SpecialistWorkflowOutputArtifactDto[] = [];
  try {
    const storedDossier = await writeSpecialistDerivativeArtifact({
      derivativeStore: materialStore,
      artifactKind: "contradiction-candidate-dossier",
      payload: dossier
    });
    outputArtifacts.push(Object.freeze({
      artifactId: `artifact_${input.runId}_contradictions`,
      artifactKind: "contradiction-candidate-dossier",
      schemaId: "contradiction-finder-handoff.v1",
      artifactHash: storedDossier.artifactHash,
      safeSummary: dossier.candidates.length === 0
        ? "Contradiction review found no grounded cross-document contradiction candidates and is ready for human review."
        : `Advisory contradiction dossier with ${dossier.candidates.length} grounded cross-document candidate${dossier.candidates.length === 1 ? "" : "s"} is ready for human review.`
    }));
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

  const citationAudit = dossier.citationAudit;
  const gate = {
    safeSummary: citationAudit === undefined
      ? "A local contradiction-candidate dossier is ready for human review."
      : `A local contradiction-candidate dossier is ready for human review. Passage citations: ${citationAudit.citedPassageCount} cited, ${citationAudit.droppedCitationCount} dropped because the quote or passage did not match.`,
    nextSafeActions: [{ effect: "none" }]
  };
  assertSpecialistHandoffGates(gate);
  const material = buildSpecialistHandoffMaterial({
    status: "ready-for-review",
    safeSummary: gate.safeSummary,
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_review`,
      label: "Human review required",
      kind: "review",
      effect: "none",
      artifactId: `artifact_${input.runId}_contradictions`
    }],
    sourceEventIds,
    relatedEventIds: uniqueStrings([...sourceEventIds, ...invocation.eventIds])
  });
  return withContradictionMultiTurnTelemetry(
    await recordDurableHandoff({ input, handoffStore, material, eventIds: invocation.eventIds }),
    multiTurnTelemetry
  );
}

function withContradictionMultiTurnTelemetry(
  result: RunContradictionFinderWorkflowResult,
  multiTurn: InvestigativeMultiTurnTelemetry | undefined
): RunContradictionFinderWorkflowResult {
  if (multiTurn === undefined) return result;
  return Object.freeze({ ...result, multiTurn });
}

function buildDiscoveredAdditionalEvidence(
  followUpPassages: readonly InvestigativeFollowUpPassage[],
  additionalEvidenceById: ReadonlyMap<string, ContradictionFinderAdditionalEvidenceCitation> | undefined
): ReadonlyMap<string, ContradictionFinderAdditionalEvidenceCitation> {
  const discovered = new Map<string, ContradictionFinderAdditionalEvidenceCitation>();
  if (additionalEvidenceById === undefined || followUpPassages.length === 0) return discovered;
  for (const passage of followUpPassages) {
    const citation = additionalEvidenceById.get(passage.evidenceId);
    if (citation !== undefined && citation.contentHash === passage.contentHash) {
      discovered.set(passage.evidenceId, citation);
    }
  }
  return discovered;
}

async function hasAuthoritativeContradictionFinderAttempt(
  input: RunContradictionFinderWorkflowInput
): Promise<boolean> {
  const runStream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const started = runStream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  if (
    started.length !== 1 ||
    started[0]!.payload.runType !== "contradiction-finder" ||
    started[0]!.payload.taskId !== input.taskId ||
    started[0]!.payload.investigationId !== input.investigationId
  ) {
    return false;
  }

  const orchestration = await input.ledger.readStream(
    taskOrchestrationStreamId(input.taskId, "contradiction-finder")
  );
  const checkpoints = orchestration.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.checkpointed"> =>
    event.type === "agent.task.orchestration.checkpointed" &&
    event.payload.taskId === input.taskId &&
    event.payload.runType === "contradiction-finder" &&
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
    event.payload.runType === "contradiction-finder" &&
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
    event.payload.runType === "contradiction-finder" &&
    event.payload.attemptId === checkpoint.payload.attemptId &&
    event.payload.retryGeneration === checkpoint.payload.retryGeneration &&
    event.payload.leaseClaimGeneration === checkpoint.payload.leaseClaimGeneration &&
    event.payload.claimEventId === claims[0]!.id
  );
}

async function resumeDurableFinalOutput(
  input: RunContradictionFinderWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore
): Promise<RunContradictionFinderWorkflowResult | undefined> {
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const finalOutputs = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
    event.type === "agent.specialist-run.step.recorded" &&
    event.payload.runId === input.runId &&
    event.payload.stepKind === "final-output"
  );
  if (finalOutputs.length === 0) return undefined;
  if (finalOutputs.length !== 1) {
    return blockedHandoff(input, "A unique durable final-output step is required before contradiction handoff recovery.");
  }
  const finalOutput = finalOutputs[0]!;
  if (!isExactContradictionFinderRecovery(stream, input)) {
    return blockedHandoff(
      input,
      "Recovered final output does not belong to the exact contradiction finder specialist run."
    );
  }
  const persisted = await readOutputPersistedRecovery(input, handoffStore, finalOutput);
  if (persisted === undefined) {
    return blockedHandoff(input, "Recovered final output cannot be read back as a durable contradiction finder handoff.");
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
    return blockedHandoff(input, "Recovered contradiction handoff did not read back the exact durable final-output event.");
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

function isExactContradictionFinderRecovery(
  stream: readonly KnowledgeEvent[],
  input: RunContradictionFinderWorkflowInput
): boolean {
  const started = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  return started.length === 1 &&
    started[0]!.payload.runType === "contradiction-finder" &&
    started[0]!.payload.taskId === input.taskId &&
    started[0]!.payload.investigationId === input.investigationId;
}

async function readOutputPersistedRecovery(
  input: RunContradictionFinderWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore,
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">
): Promise<RunContradictionFinderWorkflowResult | undefined> {
  const materialHash = finalOutput.payload.handoffMaterialArtifactHash;
  if (materialHash === undefined) return undefined;
  try {
    const bytes = await handoffStore.get(materialHash as `sha256:${string}`);
    if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== materialHash) return undefined;
    const material = parseSpecialistHandoffMaterial(JSON.parse(bytes.toString("utf8")));
    if (
      finalOutput.payload.stepId !== `step_${input.runId}_final_output` ||
      finalOutput.payload.stepKind !== "final-output" ||
      finalOutput.payload.stepSchemaId !== "contradiction-finder-handoff.v1" ||
      finalOutput.payload.idempotencyKey !==
        `specialist-final-output:${input.runId}:${input.taskId}:contradiction-finder:${material.status}:${materialHash}`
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
  input: RunContradictionFinderWorkflowInput,
  summary: string,
  contextPackRefs: readonly ContextPackRef[] = [],
  diagnostics: readonly ContradictionFinderWorkflowDiagnostic[] = []
): RunContradictionFinderWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "contradiction-finder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "blocked",
    safeSummary: summary,
    contextPackRefs,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_inspect`,
      label: "Inspect contradiction review scope and governance status",
      kind: "inspect",
      effect: "none"
    }]
  });
  return resultWithLegacyHandoff(handoff, [], diagnostics);
}

function hasStaleEvidence(contextPackRefs: readonly ContextPackRef[]): boolean {
  return contextPackRefs.some((ref) =>
    ref.contextPackId === "evidence-summary.v1" &&
    (ref.stalenessInputs ?? []).some((item) => /^(?:source-)?stale(?:-source)?$/i.test(item.kind))
  );
}

function resultWithLegacyHandoff(
  handoff: LegacySpecialistWorkflowHandoffDto,
  eventIds: readonly string[],
  diagnostics: readonly ContradictionFinderWorkflowDiagnostic[] = [],
  lifecycle: "no-output" | "output-persisted" = "no-output"
): RunContradictionFinderWorkflowResult {
  return Object.freeze({
    handoff: Object.freeze({ ...handoff, lifecycle }),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
    eventIds: Object.freeze([...eventIds])
  });
}

function requireHandoffStore(input: RunContradictionFinderWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.handoffStore;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A durable contradiction handoff store is required before model invocation.");
  }
  return store;
}

function requireMaterialStore(input: RunContradictionFinderWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.derivativeStore as SpecialistHandoffManifestStore | undefined;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A readable contradiction derivative material store is required before model invocation.");
  }
  return store;
}

async function verifiedSourceEventIds(
  input: RunContradictionFinderWorkflowInput,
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
    throw new Error("Durable contradiction handoff requires exact resolved context packs.");
  }
  for (const resolved of resolvedContextPacks) {
    const matchingRef = prepared.contextPackRefs.find((ref) =>
      ref.contextPackId === resolved.ref.contextPackId && ref.contentHash === resolved.ref.contentHash
    );
    if (matchingRef === undefined) {
      throw new Error("Resolved context pack does not match the durable handoff binding.");
    }
    await writeAndReadExact(
      store,
      resolved.ref.contentHash as `sha256:${string}`,
      Buffer.from(serializeContextPackPayload(resolved.payload))
    );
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
    throw new Error("Durable contradiction handoff dependency store returned a mismatched receipt.");
  }
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(bytes)) {
    throw new Error("Durable contradiction handoff dependency readback did not match exact bytes.");
  }
}

async function readAndVerifyExisting(store: SpecialistHandoffManifestStore, expectedHash: `sha256:${string}`): Promise<void> {
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || hashBytes(readback) !== expectedHash) {
    throw new Error("Durable contradiction handoff dependency artifact is unavailable or mismatched.");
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

async function recordDurableHandoff(input: {
  readonly input: RunContradictionFinderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunContradictionFinderWorkflowResult> {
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
    throw new Error("Contradiction handoff material source is unavailable or mismatched.");
  }
  if (source !== target) await writeAndReadExact(target, contentHash, Buffer.from(bytes));
}

async function finalOutputStorageFailureResult(input: {
  readonly input: RunContradictionFinderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunContradictionFinderWorkflowResult> {
  let failureEventId: string | undefined;
  try {
    const failure = await appendSpecialistFailure({
      ledger: input.input.ledger,
      actor: input.input.actor,
      now: input.input.now,
      runId: input.input.runId,
      category: "external-effect-failed",
      message: "Contradiction finder handoff material could not be persisted.",
      retryable: true,
      allowedActions: ["repair durable contradiction handoff storage and retry"],
      ...(input.eventIds.at(-1) === undefined ? {} : { causationId: input.eventIds.at(-1) })
    });
    failureEventId = failure.id;
  } catch {
    failureEventId = undefined;
  }
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "contradiction-finder",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "failed",
    safeSummary: "Contradiction review could not persist its durable handoff material.",
    contextPackRefs: input.material.contextPackRefs,
    promptArtifactHash: input.material.promptArtifactHash,
    outputArtifacts: input.material.outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.input.runId}_repair_handoff_storage`,
      label: "Repair durable contradiction handoff storage and retry",
      kind: "retry",
      effect: "none",
      ...(input.material.outputArtifacts[0] === undefined ? {} : { artifactId: input.material.outputArtifacts[0].artifactId })
    }],
    failure: {
      category: "external-effect-failed",
      code: "contradiction-finder-final-output-storage-failed",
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
  readonly input: RunContradictionFinderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}, finalOutputEventId: string): RunContradictionFinderWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "contradiction-finder",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "blocked",
    safeSummary: "Contradiction review output is persisted, but durable handoff recording must resume after storage is restored.",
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

type ContradictionModelOutput = Extract<
  ReturnType<typeof validateProductionSpecialistProviderOutput>,
  { readonly runType: "contradiction-finder" }
>["value"];

type ContradictionOutputCheck =
  | { readonly kind: "valid"; readonly output: ContradictionModelOutput }
  | { readonly kind: "repairable"; readonly json: Record<string, unknown>; readonly issues: readonly ProductionSpecialistRepairIssue[] }
  | { readonly kind: "invalid" };

const authorityClaimIssue = /must not claim authority, an external effect, or accepted ontology truth$/;
const sourcedNarrativeIssue = /must remain source-descriptive and use typed reviewer action fields instead of governed authority morphology$/;

function checkContradictionModelOutput(outputText: string): ContradictionOutputCheck {
  let json: unknown;
  try {
    json = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid" };
  }
  return checkContradictionOutputValue(json);
}

function checkContradictionOutputValue(json: unknown): ContradictionOutputCheck {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return { kind: "invalid" };
  const record = json as Record<string, unknown>;
  try {
    const validated = validateProductionSpecialistProviderOutput({ runType: "contradiction-finder", value: json });
    if (validated.runType !== "contradiction-finder") return { kind: "invalid" };
    return { kind: "valid", output: validated.value };
  } catch (error) {
    const issues = contradictionRepairIssues(record, error);
    return issues === undefined ? { kind: "invalid" } : { kind: "repairable", json: record, issues };
  }
}

function contradictionRepairIssues(
  json: Record<string, unknown>,
  error: unknown
): readonly ProductionSpecialistRepairIssue[] | undefined {
  const zodIssues = (error as { readonly issues?: unknown } | null)?.issues;
  if (!Array.isArray(zodIssues) || zodIssues.length === 0) return undefined;
  const issues = new Map<string, ProductionSpecialistRepairIssue>();
  for (const issue of zodIssues as readonly { readonly code?: unknown; readonly message?: unknown; readonly path?: unknown }[]) {
    if (issue.code !== "custom" || typeof issue.message !== "string" ||
      !Array.isArray(issue.path) || issue.path.length === 0 ||
      !issue.path.every((segment) => typeof segment === "string" || typeof segment === "number")) {
      return undefined;
    }
    const rule: "authority-claim" | "sourced-narrative" | undefined = authorityClaimIssue.test(issue.message)
      ? "authority-claim"
      : sourcedNarrativeIssue.test(issue.message)
        ? "sourced-narrative"
        : undefined;
    if (rule === undefined) return undefined;
    const segments = issue.path as readonly (string | number)[];
    const previousText = repairableText(valueAtPath(json, segments));
    if (previousText === undefined) return undefined;
    const path = segments.join(".");
    issues.set(path, { path, rule, previousText });
  }
  return issues.size === 0 ? undefined : [...issues.values()];
}

function applyContradictionRepair(
  first: Extract<ContradictionOutputCheck, { readonly kind: "repairable" }>,
  outputText: string
): ContradictionOutputCheck {
  let reply: unknown;
  try {
    reply = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid" };
  }
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) return { kind: "invalid" };
  const { repairs, ...unknownFields } = reply as Record<string, unknown>;
  if (Object.keys(unknownFields).length > 0 || !Array.isArray(repairs)) return { kind: "invalid" };
  const textPaths = new Set(first.issues.map((issue) => issue.path));
  const merged = structuredClone(first.json);
  const repaired = new Set<string>();
  for (const item of repairs as readonly unknown[]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return { kind: "invalid" };
    const { path, text, ...extra } = item as Record<string, unknown>;
    if (Object.keys(extra).length > 0 || typeof path !== "string" || typeof text !== "string" ||
      !textPaths.has(path) || repaired.has(path)) {
      return { kind: "invalid" };
    }
    if (!setValueAtPath(merged, path.split("."), text)) return { kind: "invalid" };
    repaired.add(path);
  }
  const checked = checkContradictionOutputValue(merged);
  return checked.kind === "valid" ? checked : { kind: "invalid" };
}

function repairableText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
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

async function failedGroundingResult(
  input: RunContradictionFinderWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[]
): Promise<RunContradictionFinderWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "Contradiction finder candidates failed exact multi-document evidence, hash, or verbatim passage quote verification.",
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : "retry with exact multi-document evidence citations and verbatim passage quotes"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "contradiction-finder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "Contradiction review returned candidates that failed multi-document provenance or verbatim quote verification.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_grounding", "Retry with verified cross-document evidence and passage quotes")],
    failure: {
      category: "model-output-invalid",
      code: "contradiction-finder-grounding-invalid",
      safeSummary: "Contradiction candidates failed multi-document provenance or verbatim quote verification.",
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

async function failedModelOutputResult(
  input: RunContradictionFinderWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[]
): Promise<RunContradictionFinderWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "Contradiction review could not produce valid structured candidates.",
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : "retry contradiction finder model output"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "contradiction-finder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "Contradiction review could not produce valid structured candidates.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_model", "Retry contradiction finder model output")],
    failure: {
      category: "model-output-invalid",
      code: "contradiction-finder-model-output-invalid",
      safeSummary: "Model output failed contradiction finder schema validation.",
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

function failureNextAction(
  input: RunContradictionFinderWorkflowInput,
  retrySuffix: string,
  retryLabel: string
): { readonly actionId: string; readonly label: string; readonly kind: "retry" | "inspect"; readonly effect: "none" } {
  return input.retryableFailures === false
    ? { actionId: `action_${input.runId}_inspect_model_output`, label: "Inspect the contradiction finder model output", kind: "inspect", effect: "none" }
    : { actionId: `action_${input.runId}_${retrySuffix}`, label: retryLabel, kind: "retry", effect: "none" };
}

async function failedDerivativeArtifactResult(
  input: RunContradictionFinderWorkflowInput,
  prepared: PreparedSpecialistRun,
  handoffStore: SpecialistHandoffManifestStore,
  sourceEventIds: readonly string[],
  invocationEventIds: readonly string[],
  outputArtifacts: readonly SpecialistWorkflowOutputArtifactDto[]
): Promise<RunContradictionFinderWorkflowResult> {
  const material = buildSpecialistHandoffMaterial({
    status: "failed",
    safeSummary: "Contradiction review could not publish local derivative artifacts.",
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_retry_storage`,
      label: "Retry contradiction review after derivative storage is healthy",
      kind: "retry",
      effect: "none"
    }],
    failure: {
      category: "external-effect-failed",
      code: "contradiction-finder-derivative-storage-failed",
      safeSummary: "Derivative artifact storage failed before the contradiction handoff could complete.",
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
