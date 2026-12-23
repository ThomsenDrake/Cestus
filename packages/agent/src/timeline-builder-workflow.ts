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
import {
  validateProductionSpecialistProviderOutput,
  type TimelineBuilderSourcedTimelineOutput
} from "./production-specialist-output-contracts.js";
import {
  assertSpecialistHandoffGates,
  corpusPassagesFromPacks
} from "./investigative-specialist-tools.js";
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import type { ProductionSpecialistRepairIssue } from "./production-specialist-prompts.js";
import {
  buildTimelineArtifactFromContext,
  validateTimelineBuilderOutputChunked,
  type SourcedTimelineArtifact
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

export interface RunTimelineBuilderWorkflowInput extends SpecialistRunnerBaseInput {
  readonly investigationId?: string | undefined;
  readonly handoffStore?: SpecialistHandoffManifestStore;
  readonly handoffAuthorityWitness?: MountedSpecialistHandoffAuthorityWitness | undefined;
  readonly withheldEvidenceIds?: ReadonlySet<string> | undefined;
  readonly retryableFailures?: boolean;
}

export interface TimelineBuilderWorkflowDiagnostic {
  readonly category: "source-stale" | "artifact-missing";
  readonly safeSummary: string;
}

export type TimelineBuilderWorkflowHandoff =
  | (LegacySpecialistWorkflowHandoffDto & { readonly lifecycle: "no-output" | "output-persisted" })
  | (SpecialistWorkflowHandoffDto & { readonly lifecycle: "handoff-recorded" });

export interface RunTimelineBuilderWorkflowResult {
  readonly handoff: TimelineBuilderWorkflowHandoff;
  readonly diagnostics: readonly TimelineBuilderWorkflowDiagnostic[];
  readonly eventIds: readonly string[];
  readonly readback?: SpecialistHandoffReadback | undefined;
}

export async function runTimelineBuilderWorkflow(
  input: RunTimelineBuilderWorkflowInput
): Promise<RunTimelineBuilderWorkflowResult> {
  if (!(await hasAuthoritativeTimelineBuilderAttempt(input))) {
    return blockedHandoff(
      input,
      "Timeline builder orchestration attempt is missing, stale, or does not bind the exact resident task and run."
    );
  }
  if (input.handoffStore !== undefined) {
    const resumed = await resumeDurableFinalOutput(input, input.handoffStore);
    if (resumed !== undefined) return resumed;
  }
  const prepared = await prepareSpecialistRun(input, "timeline-builder");
  if (hasStaleEvidence(prepared.contextPackRefs)) {
    return blockedHandoff(
      input,
      "Evidence is stale and must be refreshed before timeline review can continue.",
      prepared.contextPackRefs,
      [{
        category: "source-stale",
        safeSummary: "Evidence context indicates a stale source and no advisory handoff was recorded."
      }]
    );
  }
  if (governanceLockIsActive(prepared.contextPackRefs, prepared.promptArtifact.resolvedContextPacks)) {
    return blockedHandoff(input, "Active governance lock blocks timeline review.", prepared.contextPackRefs);
  }
  const handoffStore = requireHandoffStore(input);
  const materialStore = requireMaterialStore(input);
  if (input.handoffAuthorityWitness === undefined) {
    return blockedHandoff(
      input,
      "A current mounted authority is required before timeline review can record a durable handoff.",
      prepared.contextPackRefs
    );
  }
  const sourceEventIds = await verifiedSourceEventIds(input, prepared.contextPackRefs);
  if (sourceEventIds === undefined) {
    return blockedHandoff(
      input,
      "Evidence source bindings are stale and must be refreshed before timeline review can continue.",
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
      "Timeline review could not verify durable handoff dependencies.",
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
    return blockedHandoff(input, "Corpus passages must be bound to the timeline prompt before review.", prepared.contextPackRefs);
  }

  const invocationId = `inv_${input.runId}_timeline_builder`;
  const firstInvocation = await invokeSpecialistModel(input, prepared, invocationId);
  const first = checkTimelineModelOutput(firstInvocation.outputText);
  let checked = first;
  const invocationEventIds = [...firstInvocation.eventIds];
  if (first.kind === "repairable" && input.providerTransferApproval === undefined) {
    const repair = await invokeSpecialistModelRepairTurn(
      input,
      prepared,
      `${invocationId}_repair`,
      first.issues,
      async (promptArtifact) => {
        if (materialStore !== handoffStore) await persistRepairPrompt(materialStore, promptArtifact);
        await persistRepairPrompt(handoffStore, promptArtifact);
      }
    );
    invocationEventIds.push(...repair.eventIds);
    checked = applyTimelineRepair(first, repair.outputText);
  }
  const invocation = { eventIds: Object.freeze([...invocationEventIds]) };
  if (checked.kind !== "valid") {
    return await failedModelOutputResult(input, prepared, invocation.eventIds);
  }

  let artifact: SourcedTimelineArtifact;
  try {
    artifact = buildTimelineArtifactFromContext({
      runId: input.runId,
      taskId: input.taskId,
      ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
      contextPacks: resolvedPacks,
      rawOutput: checked.output,
      executionMode: "remote",
      allowMultipleCitationsPerEvidence: true,
      fillUncitedEvidenceAsOmitted: true,
      ...(input.withheldEvidenceIds === undefined ? {} : { withheldEvidenceIds: input.withheldEvidenceIds })
    });
  } catch {
    return await failedGroundingResult(input, prepared, invocation.eventIds);
  }

  const outputArtifacts: SpecialistWorkflowOutputArtifactDto[] = [];
  try {
    const storedTimeline = await writeSpecialistDerivativeArtifact({
      derivativeStore: materialStore,
      artifactKind: "timeline-artifact",
      payload: artifact
    });
    outputArtifacts.push(Object.freeze({
      artifactId: `artifact_${input.runId}_timeline`,
      artifactKind: "timeline-artifact",
      schemaId: "timeline-builder-handoff.v1",
      artifactHash: storedTimeline.artifactHash,
      safeSummary: artifact.items.length === 0
        ? "Timeline review found no grounded dated timeline items and is ready for human review."
        : `Advisory sourced timeline with ${artifact.items.length} grounded item${artifact.items.length === 1 ? "" : "s"} is ready for human review.`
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

  const citationAudit = artifact.citationAudit;
  const gate = {
    safeSummary: citationAudit === undefined
      ? "A sourced local timeline is ready for human review."
      : `A sourced local timeline is ready for human review. Passage citations: ${citationAudit.citedPassageCount} cited, ${citationAudit.droppedCitationCount} dropped because the quote or passage did not match.`,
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
      artifactId: `artifact_${input.runId}_timeline`
    }],
    sourceEventIds,
    relatedEventIds: uniqueStrings([...sourceEventIds, ...invocation.eventIds])
  });
  return await recordDurableHandoff({ input, handoffStore, material, eventIds: invocation.eventIds });
}

async function hasAuthoritativeTimelineBuilderAttempt(
  input: RunTimelineBuilderWorkflowInput
): Promise<boolean> {
  const runStream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const started = runStream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  if (
    started.length !== 1 ||
    started[0]!.payload.runType !== "timeline-builder" ||
    started[0]!.payload.taskId !== input.taskId ||
    started[0]!.payload.investigationId !== input.investigationId
  ) {
    return false;
  }

  const orchestration = await input.ledger.readStream(
    taskOrchestrationStreamId(input.taskId, "timeline-builder")
  );
  const checkpoints = orchestration.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.checkpointed"> =>
    event.type === "agent.task.orchestration.checkpointed" &&
    event.payload.taskId === input.taskId &&
    event.payload.runType === "timeline-builder" &&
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
    event.payload.runType === "timeline-builder" &&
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
    event.payload.runType === "timeline-builder" &&
    event.payload.attemptId === checkpoint.payload.attemptId &&
    event.payload.retryGeneration === checkpoint.payload.retryGeneration &&
    event.payload.leaseClaimGeneration === checkpoint.payload.leaseClaimGeneration &&
    event.payload.claimEventId === claims[0]!.id
  );
}

async function resumeDurableFinalOutput(
  input: RunTimelineBuilderWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore
): Promise<RunTimelineBuilderWorkflowResult | undefined> {
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const finalOutputs = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
    event.type === "agent.specialist-run.step.recorded" &&
    event.payload.runId === input.runId &&
    event.payload.stepKind === "final-output"
  );
  if (finalOutputs.length === 0) return undefined;
  if (finalOutputs.length !== 1) {
    return blockedHandoff(input, "A unique durable final-output step is required before timeline handoff recovery.");
  }
  const finalOutput = finalOutputs[0]!;
  if (!isExactTimelineBuilderRecovery(stream, input)) {
    return blockedHandoff(
      input,
      "Recovered final output does not belong to the exact timeline builder specialist run."
    );
  }
  const persisted = await readOutputPersistedRecovery(input, handoffStore, finalOutput);
  if (persisted === undefined) {
    return blockedHandoff(input, "Recovered final output cannot be read back as a durable timeline builder handoff.");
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
    return blockedHandoff(input, "Recovered timeline handoff did not read back the exact durable final-output event.");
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

function isExactTimelineBuilderRecovery(
  stream: readonly KnowledgeEvent[],
  input: RunTimelineBuilderWorkflowInput
): boolean {
  const started = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  return started.length === 1 &&
    started[0]!.payload.runType === "timeline-builder" &&
    started[0]!.payload.taskId === input.taskId &&
    started[0]!.payload.investigationId === input.investigationId;
}

async function readOutputPersistedRecovery(
  input: RunTimelineBuilderWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore,
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">
): Promise<RunTimelineBuilderWorkflowResult | undefined> {
  const materialHash = finalOutput.payload.handoffMaterialArtifactHash;
  if (materialHash === undefined) return undefined;
  try {
    const bytes = await handoffStore.get(materialHash as `sha256:${string}`);
    if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== materialHash) return undefined;
    const material = parseSpecialistHandoffMaterial(JSON.parse(bytes.toString("utf8")));
    if (
      finalOutput.payload.stepId !== `step_${input.runId}_final_output` ||
      finalOutput.payload.stepKind !== "final-output" ||
      finalOutput.payload.stepSchemaId !== "timeline-builder-handoff.v1" ||
      finalOutput.payload.idempotencyKey !==
        `specialist-final-output:${input.runId}:${input.taskId}:timeline-builder:${material.status}:${materialHash}`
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
  input: RunTimelineBuilderWorkflowInput,
  summary: string,
  contextPackRefs: readonly ContextPackRef[] = [],
  diagnostics: readonly TimelineBuilderWorkflowDiagnostic[] = []
): RunTimelineBuilderWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "timeline-builder",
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
      label: "Inspect timeline review scope and governance status",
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
  diagnostics: readonly TimelineBuilderWorkflowDiagnostic[] = [],
  lifecycle: "no-output" | "output-persisted" = "no-output"
): RunTimelineBuilderWorkflowResult {
  return Object.freeze({
    handoff: Object.freeze({ ...handoff, lifecycle }),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
    eventIds: Object.freeze([...eventIds])
  });
}

function requireHandoffStore(input: RunTimelineBuilderWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.handoffStore;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A durable timeline handoff store is required before model invocation.");
  }
  return store;
}

function requireMaterialStore(input: RunTimelineBuilderWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.derivativeStore as SpecialistHandoffManifestStore | undefined;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A readable timeline derivative material store is required before model invocation.");
  }
  return store;
}

async function verifiedSourceEventIds(
  input: RunTimelineBuilderWorkflowInput,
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
    throw new Error("Durable timeline handoff requires exact resolved context packs.");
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
    throw new Error("Durable timeline handoff dependency store returned a mismatched receipt.");
  }
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(bytes)) {
    throw new Error("Durable timeline handoff dependency readback did not match exact bytes.");
  }
}

async function readAndVerifyExisting(store: SpecialistHandoffManifestStore, expectedHash: `sha256:${string}`): Promise<void> {
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || hashBytes(readback) !== expectedHash) {
    throw new Error("Durable timeline handoff dependency artifact is unavailable or mismatched.");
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
  readonly input: RunTimelineBuilderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunTimelineBuilderWorkflowResult> {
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
    throw new Error("Timeline handoff material source is unavailable or mismatched.");
  }
  if (source !== target) await writeAndReadExact(target, contentHash, Buffer.from(bytes));
}

async function finalOutputStorageFailureResult(input: {
  readonly input: RunTimelineBuilderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunTimelineBuilderWorkflowResult> {
  let failureEventId: string | undefined;
  try {
    const failure = await appendSpecialistFailure({
      ledger: input.input.ledger,
      actor: input.input.actor,
      now: input.input.now,
      runId: input.input.runId,
      category: "external-effect-failed",
      message: "Timeline builder handoff material could not be persisted.",
      retryable: true,
      allowedActions: ["repair durable timeline handoff storage and retry"],
      ...(input.eventIds.at(-1) === undefined ? {} : { causationId: input.eventIds.at(-1) })
    });
    failureEventId = failure.id;
  } catch {
    failureEventId = undefined;
  }
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "timeline-builder",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "failed",
    safeSummary: "Timeline review could not persist its durable handoff material.",
    contextPackRefs: input.material.contextPackRefs,
    promptArtifactHash: input.material.promptArtifactHash,
    outputArtifacts: input.material.outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.input.runId}_repair_handoff_storage`,
      label: "Repair durable timeline handoff storage and retry",
      kind: "retry",
      effect: "none",
      ...(input.material.outputArtifacts[0] === undefined ? {} : { artifactId: input.material.outputArtifacts[0].artifactId })
    }],
    failure: {
      category: "external-effect-failed",
      code: "timeline-builder-final-output-storage-failed",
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
  readonly input: RunTimelineBuilderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}, finalOutputEventId: string): RunTimelineBuilderWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "timeline-builder",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "blocked",
    safeSummary: "Timeline review output is persisted, but durable handoff recording must resume after storage is restored.",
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

type TimelineOutputCheck =
  | { readonly kind: "valid"; readonly output: TimelineBuilderSourcedTimelineOutput }
  | { readonly kind: "repairable"; readonly json: Record<string, unknown>; readonly issues: readonly ProductionSpecialistRepairIssue[] }
  | { readonly kind: "invalid" };

const authorityClaimIssue = /must not claim authority, an external effect, or accepted ontology truth$/;
const sourcedNarrativeIssue = /must remain source-descriptive and use typed reviewer action fields instead of governed authority morphology$/;

function checkTimelineModelOutput(outputText: string): TimelineOutputCheck {
  let json: unknown;
  try {
    json = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid" };
  }
  return checkTimelineOutputValue(json);
}

function checkTimelineOutputValue(json: unknown): TimelineOutputCheck {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return { kind: "invalid" };
  const record = json as Record<string, unknown>;
  try {
    const validated = validateTimelineBuilderOutputChunked(json);
    return { kind: "valid", output: validated };
  } catch (error) {
    const issues = collectTimelineRepairIssues(record, error);
    return issues === undefined ? { kind: "invalid" } : { kind: "repairable", json: record, issues };
  }
}

function collectTimelineRepairIssues(
  json: Record<string, unknown>,
  firstError: unknown
): readonly ProductionSpecialistRepairIssue[] | undefined {
  const rawOmitted = Array.isArray(json.omittedSources) ? json.omittedSources : undefined;
  const rawUnresolved = Array.isArray(json.unresolvedPrompts) ? json.unresolvedPrompts : undefined;
  const needsChunking =
    (rawOmitted !== undefined && rawOmitted.length > 24) ||
    (rawUnresolved !== undefined && rawUnresolved.length > 24);
  if (!needsChunking) {
    return timelineRepairIssuesFromError(json, firstError, 0);
  }
  const combined = new Map<string, ProductionSpecialistRepairIssue>();
  const collectChunk = (candidate: unknown, offset: number): boolean => {
    try {
      validateProductionSpecialistProviderOutput({ runType: "timeline-builder", value: candidate });
      return true;
    } catch (error) {
      const issues = timelineRepairIssuesFromError(json, error, offset);
      if (issues === undefined) return false;
      for (const issue of issues) combined.set(issue.path, issue);
      return true;
    }
  };
  if (!collectChunk({
    ...json,
    ...(rawOmitted === undefined ? {} : { omittedSources: rawOmitted.slice(0, 24) }),
    ...(rawUnresolved === undefined ? {} : { unresolvedPrompts: rawUnresolved.slice(0, 24) })
  }, 0)) {
    return undefined;
  }
  const maxLength = Math.max(rawOmitted?.length ?? 0, rawUnresolved?.length ?? 0);
  for (let offset = 24; offset < maxLength; offset += 24) {
    if (!collectChunk({
      timelineItems: [],
      omissionReasons: [],
      omittedSources: rawOmitted === undefined ? [] : rawOmitted.slice(offset, offset + 24),
      unresolvedPrompts: rawUnresolved === undefined ? [] : rawUnresolved.slice(offset, offset + 24)
    }, offset)) {
      return undefined;
    }
  }
  return combined.size === 0 || combined.size > 48 ? undefined : [...combined.values()];
}

function timelineRepairIssuesFromError(
  json: Record<string, unknown>,
  error: unknown,
  chunkOffset: number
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
    const rawSegments = issue.path as readonly (string | number)[];
    const segments = chunkOffset > 0 &&
      (rawSegments[0] === "omittedSources" || rawSegments[0] === "unresolvedPrompts") &&
      typeof rawSegments[1] === "number"
      ? [rawSegments[0], rawSegments[1] + chunkOffset, ...rawSegments.slice(2)]
      : rawSegments;
    const previousText = repairableText(valueAtPath(json, segments));
    if (previousText === undefined) return undefined;
    const path = segments.join(".");
    issues.set(path, { path, rule, previousText });
  }
  return issues.size === 0 || issues.size > 48 ? undefined : [...issues.values()];
}

function applyTimelineRepair(
  first: Extract<TimelineOutputCheck, { readonly kind: "repairable" }>,
  outputText: string
): TimelineOutputCheck {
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
  const checked = checkTimelineOutputValue(merged);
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
  input: RunTimelineBuilderWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[]
): Promise<RunTimelineBuilderWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "Timeline builder items failed exact evidence, content-hash, or governance verification.",
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : "retry with exact evidence citations and hashes"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "timeline-builder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "Timeline review returned items that failed provenance or governance verification.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_grounding", "Retry with verified evidence citations and content hashes")],
    failure: {
      category: "model-output-invalid",
      code: "timeline-builder-grounding-invalid",
      safeSummary: "Timeline items failed provenance or governance verification.",
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

async function failedModelOutputResult(
  input: RunTimelineBuilderWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[]
): Promise<RunTimelineBuilderWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "Timeline review could not produce valid structured timeline items.",
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : "retry timeline builder model output"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "timeline-builder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "Timeline review could not produce valid structured timeline items.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_model", "Retry timeline builder model output")],
    failure: {
      category: "model-output-invalid",
      code: "timeline-builder-model-output-invalid",
      safeSummary: "Model output failed timeline builder schema validation.",
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

function failureNextAction(
  input: RunTimelineBuilderWorkflowInput,
  retrySuffix: string,
  retryLabel: string
): { readonly actionId: string; readonly label: string; readonly kind: "retry" | "inspect"; readonly effect: "none" } {
  return input.retryableFailures === false
    ? { actionId: `action_${input.runId}_inspect_model_output`, label: "Inspect the timeline builder model output", kind: "inspect", effect: "none" }
    : { actionId: `action_${input.runId}_${retrySuffix}`, label: retryLabel, kind: "retry", effect: "none" };
}

async function failedDerivativeArtifactResult(
  input: RunTimelineBuilderWorkflowInput,
  prepared: PreparedSpecialistRun,
  handoffStore: SpecialistHandoffManifestStore,
  sourceEventIds: readonly string[],
  invocationEventIds: readonly string[],
  outputArtifacts: readonly SpecialistWorkflowOutputArtifactDto[]
): Promise<RunTimelineBuilderWorkflowResult> {
  const material = buildSpecialistHandoffMaterial({
    status: "failed",
    safeSummary: "Timeline review could not publish local derivative artifacts.",
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_retry_storage`,
      label: "Retry timeline review after derivative storage is healthy",
      kind: "retry",
      effect: "none"
    }],
    failure: {
      category: "external-effect-failed",
      code: "timeline-builder-derivative-storage-failed",
      safeSummary: "Derivative artifact storage failed before the timeline handoff could complete.",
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
