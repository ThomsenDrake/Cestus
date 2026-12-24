import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { modelInputWithheldEvidenceIds } from "../../ontology/src/model-input-restriction.js";
import type { KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { boundedJsonObject } from "./bounded-json.js";
import { serializeContextPackPayload, type ContextPackRef } from "./context-packs.js";
import {
  assertSpecialistHandoffGates,
  corpusPassagesFromPacks,
  type CorpusPassagesPayload
} from "./investigative-specialist-tools.js";
import {
  MAX_CORPUS_PASSAGE_CITATIONS,
  validateProductionSpecialistProviderOutput,
  type ReportBuilderPacketDraftOutput
} from "./production-specialist-output-contracts.js";
import {
  isProductionSpecialistPromptArtifactRendererVerified,
  type ProductionSpecialistRepairIssue
} from "./production-specialist-prompts.js";
import { assertAgentSecretSafeText } from "./secret-safety.js";
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import {
  assembleLocalReportPacket,
  serializeLocalReportPacket,
  type AssembleLocalReportPacketInput,
  type LocalReportPacket
} from "./report-builder-workflow.js";
import type { MountedSpecialistHandoffAuthorityWitness } from "./specialist-handoff-authority.js";
import {
  buildSpecialistHandoffMaterial,
  parseSpecialistHandoffMaterial,
  type SpecialistHandoffMaterial
} from "./specialist-handoff-manifest.js";
import type { SpecialistHandoffReadback } from "./specialist-handoff-projection.js";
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
  type PreparedSpecialistRun,
  type SpecialistHandoffManifestStore,
  type SpecialistRunnerBaseInput
} from "./specialist-runner-kernel.js";
import { taskOrchestrationStreamId } from "./task-orchestrator-events.js";

export type ReportBuilderCloudPacketBaseInput = Omit<
  AssembleLocalReportPacketInput,
  "runId" | "taskId" | "corpusPassages" | "corpusPassageCitations" | "withheldEvidenceIds"
>;

export interface RunReportBuilderWorkflowInput extends SpecialistRunnerBaseInput {
  readonly investigationId?: string | undefined;
  readonly handoffStore?: SpecialistHandoffManifestStore;
  readonly handoffAuthorityWitness?: MountedSpecialistHandoffAuthorityWitness | undefined;
  readonly withheldEvidenceIds?: ReadonlySet<string> | undefined;
  readonly retryableFailures?: boolean;
  readonly packetInput: ReportBuilderCloudPacketBaseInput;
}

export interface ReportBuilderWorkflowDiagnostic {
  readonly category: "source-stale" | "artifact-missing";
  readonly safeSummary: string;
}

export type ReportBuilderWorkflowHandoff =
  | (LegacySpecialistWorkflowHandoffDto & { readonly lifecycle: "no-output" | "output-persisted" })
  | (SpecialistWorkflowHandoffDto & { readonly lifecycle: "handoff-recorded" });

export interface RunReportBuilderWorkflowResult {
  readonly handoff: ReportBuilderWorkflowHandoff;
  readonly diagnostics: readonly ReportBuilderWorkflowDiagnostic[];
  readonly eventIds: readonly string[];
  readonly readback?: SpecialistHandoffReadback | undefined;
}

export async function runReportBuilderWorkflow(
  input: RunReportBuilderWorkflowInput
): Promise<RunReportBuilderWorkflowResult> {
  if (!(await hasAuthoritativeReportBuilderAttempt(input))) {
    return blockedHandoff(
      input,
      "Report builder orchestration attempt is missing, stale, or does not bind the exact resident task and run."
    );
  }
  if (input.handoffStore !== undefined) {
    const resumed = await resumeDurableFinalOutput(input, input.handoffStore);
    if (resumed !== undefined) return resumed;
  }
  const prepared = await prepareSpecialistRun(input, "report-builder");
  if (hasStaleEvidence(prepared.contextPackRefs)) {
    return blockedHandoff(
      input,
      "Evidence is stale and must be refreshed before report assembly can continue.",
      prepared.contextPackRefs,
      [{
        category: "source-stale",
        safeSummary: "Evidence context indicates a stale source and no advisory handoff was recorded."
      }]
    );
  }
  if (governanceLockIsActive(prepared.contextPackRefs, prepared.promptArtifact.resolvedContextPacks)) {
    return blockedHandoff(input, "Active governance lock blocks report assembly.", prepared.contextPackRefs);
  }
  const handoffStore = requireHandoffStore(input);
  const materialStore = requireMaterialStore(input);
  if (input.handoffAuthorityWitness === undefined) {
    return blockedHandoff(
      input,
      "A current mounted authority is required before report assembly can record a durable handoff.",
      prepared.contextPackRefs
    );
  }
  const sourceEventIds = await verifiedSourceEventIds(input, prepared.contextPackRefs);
  if (sourceEventIds === undefined) {
    return blockedHandoff(
      input,
      "Evidence source bindings are stale and must be refreshed before report assembly can continue.",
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
      "Report assembly could not verify durable handoff dependencies.",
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
    return blockedHandoff(input, "Corpus passages must be bound to the report prompt before assembly.", prepared.contextPackRefs);
  }

  const invocationId = `inv_${input.runId}_report_builder`;
  const firstInvocation = await invokeSpecialistModel(input, prepared, invocationId);
  const first = checkReportModelOutput(
    firstInvocation.outputText,
    input.packetInput,
    corpus,
    input.withheldEvidenceIds
  );
  let checked = first;
  const invocationEventIds = [...firstInvocation.eventIds];
  if (
    first.kind === "repairable" &&
    input.providerTransferApproval === undefined &&
    isProductionSpecialistPromptArtifactRendererVerified(prepared.promptArtifact)
  ) {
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
    checked = applyReportRepair(
      first,
      repair.outputText,
      input.packetInput,
      corpus,
      input.withheldEvidenceIds
    );
  }
  const invocation = { eventIds: Object.freeze([...invocationEventIds]) };
  if (checked.kind !== "valid") {
    return checked.failureKind === "grounding"
      ? await failedGroundingResult(input, prepared, invocation.eventIds)
      : await failedModelOutputResult(input, prepared, invocation.eventIds);
  }

  let packet: LocalReportPacket;
  try {
    verifyReportModelEvidenceGrounding(checked.output, input.packetInput, input.withheldEvidenceIds);
    const existingNoteIds = new Set(input.packetInput.uncertaintyNotes.map((note) => note.noteId));
    const includedNoteSourceRefs = Object.freeze([...checked.output.includedEvidenceIds].sort());
    const cloudUncertaintyNotes = [
      ...input.packetInput.uncertaintyNotes,
      Object.freeze({
        noteId: uniqueNoteId("note_cloud_report_summary", existingNoteIds),
        summary: checked.output.packetSummary,
        sourceRefs: includedNoteSourceRefs
      }),
      ...checked.output.legalReviewFlags.map((flag, index) => Object.freeze({
        noteId: uniqueNoteId(`note_cloud_legal_review_${index + 1}`, existingNoteIds),
        summary: flag,
        sourceRefs: includedNoteSourceRefs
      }))
    ];
    packet = assembleLocalReportPacket({
      ...input.packetInput,
      runId: input.runId,
      taskId: input.taskId,
      uncertaintyNotes: Object.freeze(cloudUncertaintyNotes),
      corpusPassages: corpus,
      corpusPassageCitations: checked.output.passageCitations,
      allowedCitationEvidenceIds: new Set(checked.output.includedEvidenceIds),
      ...(input.withheldEvidenceIds === undefined ? {} : { withheldEvidenceIds: input.withheldEvidenceIds })
    });
  } catch {
    return await failedGroundingResult(input, prepared, invocation.eventIds);
  }

  const outputArtifacts: SpecialistWorkflowOutputArtifactDto[] = [];
  try {
    const packetBytes = serializeLocalReportPacket(packet);
    const packetHash = hashBytes(packetBytes);
    await writeAndReadExact(materialStore, packetHash, Buffer.from(packetBytes));
    const artifactKinds = [
      "report-outline",
      "draft-sections",
      "citation-map",
      "unresolved-risk-note",
      "excluded-evidence-list",
      "export-preview",
      "pending-export-publication-approval-request"
    ] as const;
    for (const artifactKind of artifactKinds) {
      outputArtifacts.push(Object.freeze({
        artifactId: `artifact_${input.runId}_${artifactKind.replaceAll("-", "_")}`,
        artifactKind,
        schemaId: "report-builder-handoff.v1",
        artifactHash: packetHash,
        safeSummary: `Local ${artifactKind} view of the report packet; no export or publication occurred.`
      }));
    }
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

  const approvalRequirements = [
    {
      approvalClass: "export-or-publication" as const,
      reason: "A separate exact human approval is required before any export or publication."
    },
    ...(packet.sensitiveOptInRequirements.length === 0 ? [] : [{
      approvalClass: "human-review" as const,
      reason: `Sensitive evidence remains excluded pending ${packet.sensitiveOptInRequirements.map((item) => item.approvalId).join(", ")}.`
    }])
  ];
  const packetSourceEventIds = uniqueStrings([
    ...sourceEventIds,
    ...packet.citationMap.flatMap((entry) => entry.sourceEventIds),
    ...packet.publicSafePreview.includedEvidence.flatMap((item) => item.governanceEventRefs),
    ...packet.publicSafePreview.excludedEvidence.flatMap((item) => item.governanceEventRefs)
  ]);
  const citationAudit = packet.citationAudit;
  const gate = {
    safeSummary: citationAudit === undefined
      ? "A citation-complete local report packet and public-safe preview are ready for human review."
      : `A citation-complete local report packet and public-safe preview are ready for human review. Passage citations: ${citationAudit.citedPassageCount} cited, ${citationAudit.droppedCitationCount} dropped because the quote or passage did not match.`,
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
    approvalRequirements,
    nextSafeActions: [{
      actionId: `action_${input.runId}_review_report_packet`,
      label: "Review the local report packet and unresolved risks",
      kind: "review",
      effect: "none",
      artifactId: outputArtifacts[0]!.artifactId
    }],
    sourceEventIds: packetSourceEventIds,
    relatedEventIds: uniqueStrings([...packetSourceEventIds, ...invocation.eventIds])
  });
  return await recordDurableHandoff({ input, handoffStore, material, eventIds: invocation.eventIds });
}

function uniqueNoteId(base: string, seen: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  while (seen.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  seen.add(candidate);
  return candidate;
}

function verifyReportModelEvidenceGrounding(
  output: ReportBuilderPacketDraftOutput,
  packetInput: ReportBuilderCloudPacketBaseInput,
  withheldEvidenceIds?: ReadonlySet<string>
): void {
  const requestedSet = new Set(packetInput.requestedEvidenceIds);
  const ledgerWithheld = modelInputWithheldEvidenceIds(
    packetInput.governanceEvents,
    packetInput.requestedEvidenceIds
  );
  const includedSet = new Set<string>();
  for (const evidenceId of output.includedEvidenceIds) {
    if (!requestedSet.has(evidenceId)) {
      throw new Error("Report included evidence must belong to the selected evidence scope.");
    }
    if (ledgerWithheld.has(evidenceId) || withheldEvidenceIds?.has(evidenceId) === true) {
      throw new Error("Report cannot include governance-withheld evidence.");
    }
    includedSet.add(evidenceId);
  }
  for (const evidenceId of output.excludedEvidenceIds) {
    if (!requestedSet.has(evidenceId)) {
      throw new Error("Report excluded evidence must belong to the selected evidence scope.");
    }
    if (includedSet.has(evidenceId)) {
      throw new Error("Report evidence cannot be both included and excluded.");
    }
  }
}

async function hasAuthoritativeReportBuilderAttempt(
  input: RunReportBuilderWorkflowInput
): Promise<boolean> {
  const runStream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const started = runStream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  if (
    started.length !== 1 ||
    started[0]!.payload.runType !== "report-builder" ||
    started[0]!.payload.taskId !== input.taskId ||
    started[0]!.payload.investigationId !== input.investigationId
  ) {
    return false;
  }

  const orchestration = await input.ledger.readStream(
    taskOrchestrationStreamId(input.taskId, "report-builder")
  );
  const checkpoints = orchestration.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.checkpointed"> =>
    event.type === "agent.task.orchestration.checkpointed" &&
    event.payload.taskId === input.taskId &&
    event.payload.runType === "report-builder" &&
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
    event.payload.runType === "report-builder" &&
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
    event.payload.runType === "report-builder" &&
    event.payload.attemptId === checkpoint.payload.attemptId &&
    event.payload.retryGeneration === checkpoint.payload.retryGeneration &&
    event.payload.leaseClaimGeneration === checkpoint.payload.leaseClaimGeneration &&
    event.payload.claimEventId === claims[0]!.id
  );
}

async function resumeDurableFinalOutput(
  input: RunReportBuilderWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore
): Promise<RunReportBuilderWorkflowResult | undefined> {
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const finalOutputs = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
    event.type === "agent.specialist-run.step.recorded" &&
    event.payload.runId === input.runId &&
    event.payload.stepKind === "final-output"
  );
  if (finalOutputs.length === 0) return undefined;
  if (finalOutputs.length !== 1) {
    return blockedHandoff(input, "A unique durable final-output step is required before report handoff recovery.");
  }
  const finalOutput = finalOutputs[0]!;
  if (!isExactReportBuilderRecovery(stream, input)) {
    return blockedHandoff(
      input,
      "Recovered final output does not belong to the exact report builder specialist run."
    );
  }
  const persisted = await readOutputPersistedRecovery(input, handoffStore, finalOutput);
  if (persisted === undefined) {
    return blockedHandoff(input, "Recovered final output cannot be read back as a durable report builder handoff.");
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
    return blockedHandoff(input, "Recovered report handoff did not read back the exact durable final-output event.");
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

function isExactReportBuilderRecovery(
  stream: readonly KnowledgeEvent[],
  input: RunReportBuilderWorkflowInput
): boolean {
  const started = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" &&
    event.payload.runId === input.runId &&
    event.payload.residentAgentId === "agent_default"
  );
  return started.length === 1 &&
    started[0]!.payload.runType === "report-builder" &&
    started[0]!.payload.taskId === input.taskId &&
    started[0]!.payload.investigationId === input.investigationId;
}

async function readOutputPersistedRecovery(
  input: RunReportBuilderWorkflowInput,
  handoffStore: SpecialistHandoffManifestStore,
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">
): Promise<RunReportBuilderWorkflowResult | undefined> {
  const materialHash = finalOutput.payload.handoffMaterialArtifactHash;
  if (materialHash === undefined) return undefined;
  try {
    const bytes = await handoffStore.get(materialHash as `sha256:${string}`);
    if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== materialHash) return undefined;
    const material = parseSpecialistHandoffMaterial(JSON.parse(bytes.toString("utf8")));
    if (
      finalOutput.payload.stepId !== `step_${input.runId}_final_output` ||
      finalOutput.payload.stepKind !== "final-output" ||
      finalOutput.payload.stepSchemaId !== "report-builder-handoff.v1" ||
      finalOutput.payload.idempotencyKey !==
        `specialist-final-output:${input.runId}:${input.taskId}:report-builder:${material.status}:${materialHash}`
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
  input: RunReportBuilderWorkflowInput,
  summary: string,
  contextPackRefs: readonly ContextPackRef[] = [],
  diagnostics: readonly ReportBuilderWorkflowDiagnostic[] = []
): RunReportBuilderWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "report-builder",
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
      label: "Inspect report assembly scope and governance status",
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
  diagnostics: readonly ReportBuilderWorkflowDiagnostic[] = [],
  lifecycle: "no-output" | "output-persisted" = "no-output"
): RunReportBuilderWorkflowResult {
  return Object.freeze({
    handoff: Object.freeze({ ...handoff, lifecycle }),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic }))),
    eventIds: Object.freeze([...eventIds])
  });
}

function requireHandoffStore(input: RunReportBuilderWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.handoffStore;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A durable report handoff store is required before model invocation.");
  }
  return store;
}

function requireMaterialStore(input: RunReportBuilderWorkflowInput): SpecialistHandoffManifestStore {
  const store = input.derivativeStore as SpecialistHandoffManifestStore | undefined;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("A readable report derivative material store is required before model invocation.");
  }
  return store;
}

async function verifiedSourceEventIds(
  input: RunReportBuilderWorkflowInput,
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
    throw new Error("Durable report handoff requires exact resolved context packs.");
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
    throw new Error("Durable report handoff dependency store returned a mismatched receipt.");
  }
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(bytes)) {
    throw new Error("Durable report handoff dependency readback did not match exact bytes.");
  }
}

async function readAndVerifyExisting(store: SpecialistHandoffManifestStore, expectedHash: `sha256:${string}`): Promise<void> {
  const readback = await store.get(expectedHash);
  if (!Buffer.isBuffer(readback) || hashBytes(readback) !== expectedHash) {
    throw new Error("Durable report handoff dependency artifact is unavailable or mismatched.");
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
  readonly input: RunReportBuilderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunReportBuilderWorkflowResult> {
  const materialStore = requireMaterialStore(input.input);
  let finalOutput: Awaited<ReturnType<typeof appendSpecialistFinalOutputStep>>;
  try {
    for (const artifactHash of new Set(input.material.outputArtifacts.map((artifact) => artifact.artifactHash))) {
      await copyExactArtifact(materialStore, input.handoffStore, artifactHash);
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
    throw new Error("Report handoff material source is unavailable or mismatched.");
  }
  if (source !== target) await writeAndReadExact(target, contentHash, Buffer.from(bytes));
}

async function finalOutputStorageFailureResult(input: {
  readonly input: RunReportBuilderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}): Promise<RunReportBuilderWorkflowResult> {
  let failureEventId: string | undefined;
  try {
    const failure = await appendSpecialistFailure({
      ledger: input.input.ledger,
      actor: input.input.actor,
      now: input.input.now,
      runId: input.input.runId,
      category: "external-effect-failed",
      message: "Report builder handoff material could not be persisted.",
      retryable: true,
      allowedActions: ["repair durable report handoff storage and retry"],
      ...(input.eventIds.at(-1) === undefined ? {} : { causationId: input.eventIds.at(-1) })
    });
    failureEventId = failure.id;
  } catch {
    failureEventId = undefined;
  }
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "report-builder",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "failed",
    safeSummary: "Report assembly could not persist its durable handoff material.",
    contextPackRefs: input.material.contextPackRefs,
    promptArtifactHash: input.material.promptArtifactHash,
    outputArtifacts: input.material.outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.input.runId}_repair_handoff_storage`,
      label: "Repair durable report handoff storage and retry",
      kind: "retry",
      effect: "none",
      ...(input.material.outputArtifacts[0] === undefined ? {} : { artifactId: input.material.outputArtifacts[0].artifactId })
    }],
    failure: {
      category: "external-effect-failed",
      code: "report-builder-final-output-storage-failed",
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
  readonly input: RunReportBuilderWorkflowInput;
  readonly handoffStore: SpecialistHandoffManifestStore;
  readonly material: SpecialistHandoffMaterial;
  readonly eventIds: readonly string[];
}, finalOutputEventId: string): RunReportBuilderWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "report-builder",
    runId: input.input.runId,
    taskId: input.input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.input.now(),
    status: "blocked",
    safeSummary: "Report assembly output is persisted, but durable handoff recording must resume after storage is restored.",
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

type ReportOutputFailureKind = "schema" | "grounding";

type ReportOutputCheck =
  | { readonly kind: "valid"; readonly output: ReportBuilderPacketDraftOutput }
  | {
      readonly kind: "repairable";
      readonly json: Record<string, unknown>;
      readonly issues: readonly ProductionSpecialistRepairIssue[];
      readonly failureKind: ReportOutputFailureKind;
    }
  | { readonly kind: "invalid"; readonly failureKind: ReportOutputFailureKind };

const authorityClaimIssue = /must not claim authority, an external effect, or accepted ontology truth$/;
const canonicalReferenceIssue = /^provider output reference must be a canonical identifier or sha256 hash$/;
const reportCanonicalRefArrayFields = new Set([
  "outlineRefs",
  "draftSectionRefs",
  "citationMapRefs",
  "governancePolicyRefs",
  "exportPublicationApprovalRefs"
]);
const reportEvidenceScopeArrayFields = new Set([
  "includedEvidenceIds",
  "excludedEvidenceIds"
]);
const reportEvidenceScopeFormatIssueCodes = new Set([
  "invalid_format",
  "invalid_string",
  "too_small",
  "too_big",
  "custom"
]);

function checkReportModelOutput(
  outputText: string,
  packetInput: ReportBuilderCloudPacketBaseInput,
  corpus: CorpusPassagesPayload | undefined,
  withheldEvidenceIds?: ReadonlySet<string>
): ReportOutputCheck {
  let json: unknown;
  try {
    json = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid", failureKind: "schema" };
  }
  return checkReportOutputValue(json, packetInput, corpus, withheldEvidenceIds);
}

function checkReportOutputValue(
  json: unknown,
  packetInput: ReportBuilderCloudPacketBaseInput,
  corpus: CorpusPassagesPayload | undefined,
  withheldEvidenceIds?: ReadonlySet<string>
): ReportOutputCheck {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return { kind: "invalid", failureKind: "schema" };
  }
  const record = json as Record<string, unknown>;
  try {
    const validated = validateProductionSpecialistProviderOutput({ runType: "report-builder", value: json });
    if (validated.runType !== "report-builder") return { kind: "invalid", failureKind: "schema" };
    const scopeIssues = reportEvidenceScopeIssues(
      validated.value.includedEvidenceIds,
      validated.value.excludedEvidenceIds,
      record.passageCitations,
      corpus,
      packetInput,
      withheldEvidenceIds
    );
    if (scopeIssues.length > 0) {
      return { kind: "repairable", json: record, issues: scopeIssues, failureKind: "grounding" };
    }
    return { kind: "valid", output: validated.value };
  } catch (error) {
    const schemaIssues = reportRepairIssues(record, error);
    if (schemaIssues === undefined) return { kind: "invalid", failureKind: "schema" };
    const included = stringArrayField(record.includedEvidenceIds);
    const excluded = stringArrayField(record.excludedEvidenceIds);
    const scopeIssues = included !== undefined && excluded !== undefined
      ? reportEvidenceScopeIssues(
          included,
          excluded,
          record.passageCitations,
          corpus,
          packetInput,
          withheldEvidenceIds
        )
      : [];
    const byPath = new Map<string, ProductionSpecialistRepairIssue>();
    for (const issue of schemaIssues) {
      if (issue.rule === "report-evidence-scope" && included !== undefined && excluded !== undefined) {
        const hint = buildSafeEvidenceScopeContextHint(
          issue.path as "includedEvidenceIds" | "excludedEvidenceIds",
          included,
          excluded,
          record.passageCitations,
          corpus,
          packetInput,
          withheldEvidenceIds
        );
        byPath.set(issue.path, hint === undefined ? issue : { ...issue, previousText: hint });
      } else {
        byPath.set(issue.path, issue);
      }
    }
    for (const issue of scopeIssues) {
      byPath.set(issue.path, issue);
    }
    const combined = [...byPath.values()];
    if (combined.length === 0 || combined.length > 48) {
      return { kind: "invalid", failureKind: "schema" };
    }
    return { kind: "repairable", json: record, issues: combined, failureKind: "schema" };
  }
}

function verifiedCitedNonWithheldEvidenceIds(
  passageCitations: unknown,
  corpus: CorpusPassagesPayload | undefined,
  requestedSet: ReadonlySet<string>,
  withheldSet: ReadonlySet<string>
): ReadonlySet<string> {
  const cited = new Set<string>();
  if (!Array.isArray(passageCitations) || corpus === undefined) return cited;
  const passageById = new Map(corpus.passages.map((passage) => [passage.passageId, passage] as const));
  for (const item of passageCitations) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.passageId !== "string" || typeof entry.quote !== "string" || entry.quote.length === 0) continue;
    const passage = passageById.get(entry.passageId);
    if (passage === undefined) continue;
    if (!requestedSet.has(passage.evidenceId) || withheldSet.has(passage.evidenceId)) continue;
    if (passage.text.includes(entry.quote)) {
      cited.add(passage.evidenceId);
    }
  }
  return cited;
}

function buildSafeEvidenceScopeContextHint(
  field: "includedEvidenceIds" | "excludedEvidenceIds",
  includedEvidenceIds: readonly string[],
  excludedEvidenceIds: readonly string[],
  passageCitations: unknown,
  corpus: CorpusPassagesPayload | undefined,
  packetInput: ReportBuilderCloudPacketBaseInput,
  withheldEvidenceIds?: ReadonlySet<string>
): string | undefined {
  const requestedSet = new Set(packetInput.requestedEvidenceIds);
  const withheldSet = new Set([
    ...modelInputWithheldEvidenceIds(packetInput.governanceEvents, packetInput.requestedEvidenceIds),
    ...(withheldEvidenceIds ?? [])
  ]);
  const includedSet = new Set(includedEvidenceIds);
  const excludedSet = new Set(excludedEvidenceIds);
  const validExchangeSafe = (ids: readonly string[]) => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (!requestedSet.has(id) || withheldSet.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  };
  const validIncluded = validExchangeSafe(includedEvidenceIds);
  const validExcluded = validExchangeSafe(excludedEvidenceIds);
  const parts: string[] = [];
  if (field === "includedEvidenceIds") {
    const nonConflicting = validIncluded.filter((id) => !excludedSet.has(id));
    const overlapping = validIncluded.filter((id) => excludedSet.has(id));
    const citedValid = [...verifiedCitedNonWithheldEvidenceIds(passageCitations, corpus, requestedSet, withheldSet)]
      .filter((id) => includedSet.has(id))
      .sort();
    if (nonConflicting.length > 0) parts.push(`valid retained IDs: ${JSON.stringify(nonConflicting)}`);
    if (overlapping.length > 0) parts.push(`overlapping valid IDs to assign to one list only: ${JSON.stringify(overlapping)}`);
    if (citedValid.length > 0) parts.push(`cited valid IDs to preserve: ${JSON.stringify(citedValid)}`);
  } else {
    const nonConflicting = validExcluded.filter((id) => !includedSet.has(id));
    const overlapping = validExcluded.filter((id) => includedSet.has(id));
    if (nonConflicting.length > 0) parts.push(`valid retained IDs: ${JSON.stringify(nonConflicting)}`);
    if (overlapping.length > 0) parts.push(`overlapping valid IDs to assign to one list only: ${JSON.stringify(overlapping)}`);
  }
  return parts.length === 0 ? undefined : parts.join("; ");
}

function reportEvidenceScopeIssues(
  includedEvidenceIds: readonly string[],
  excludedEvidenceIds: readonly string[],
  passageCitations: unknown,
  corpus: CorpusPassagesPayload | undefined,
  packetInput: ReportBuilderCloudPacketBaseInput,
  withheldEvidenceIds?: ReadonlySet<string>
): readonly ProductionSpecialistRepairIssue[] {
  const requestedSet = new Set(packetInput.requestedEvidenceIds);
  const ledgerWithheld = modelInputWithheldEvidenceIds(
    packetInput.governanceEvents,
    packetInput.requestedEvidenceIds
  );
  let includedFailed = false;
  let excludedFailed = false;
  const includedSet = new Set<string>();
  for (const evidenceId of includedEvidenceIds) {
    if (!requestedSet.has(evidenceId) || ledgerWithheld.has(evidenceId) || withheldEvidenceIds?.has(evidenceId) === true) {
      includedFailed = true;
    }
    includedSet.add(evidenceId);
  }
  for (const evidenceId of excludedEvidenceIds) {
    if (!requestedSet.has(evidenceId)) {
      excludedFailed = true;
    }
    if (includedSet.has(evidenceId)) {
      includedFailed = true;
      excludedFailed = true;
    }
  }
  const issues: ProductionSpecialistRepairIssue[] = [];
  if (includedFailed) {
    const hint = buildSafeEvidenceScopeContextHint(
      "includedEvidenceIds",
      includedEvidenceIds,
      excludedEvidenceIds,
      passageCitations,
      corpus,
      packetInput,
      withheldEvidenceIds
    );
    issues.push({
      path: "includedEvidenceIds",
      rule: "report-evidence-scope",
      ...(hint === undefined ? {} : { previousText: hint })
    });
  }
  if (excludedFailed) {
    const hint = buildSafeEvidenceScopeContextHint(
      "excludedEvidenceIds",
      includedEvidenceIds,
      excludedEvidenceIds,
      passageCitations,
      corpus,
      packetInput,
      withheldEvidenceIds
    );
    issues.push({
      path: "excludedEvidenceIds",
      rule: "report-evidence-scope",
      ...(hint === undefined ? {} : { previousText: hint })
    });
  }
  return issues;
}

function stringArrayField(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function reportRepairIssues(
  json: Record<string, unknown>,
  error: unknown
): readonly ProductionSpecialistRepairIssue[] | undefined {
  const zodIssues = (error as { readonly issues?: unknown } | null)?.issues;
  if (!Array.isArray(zodIssues) || zodIssues.length === 0) return undefined;
  const issues = new Map<string, ProductionSpecialistRepairIssue>();
  for (const issue of zodIssues as readonly { readonly code?: unknown; readonly message?: unknown; readonly path?: unknown }[]) {
    if (typeof issue.code !== "string" || typeof issue.message !== "string" ||
      !Array.isArray(issue.path) || issue.path.length === 0 ||
      !issue.path.every((segment) => typeof segment === "string" || typeof segment === "number")) {
      return undefined;
    }
    const segments = issue.path as readonly (string | number)[];
    if (
      segments.length === 2 &&
      typeof segments[0] === "string" &&
      reportEvidenceScopeArrayFields.has(segments[0]) &&
      typeof segments[1] === "number" &&
      reportEvidenceScopeFormatIssueCodes.has(issue.code)
    ) {
      const rawEntry = valueAtPath(json, segments);
      if (typeof rawEntry !== "string") return undefined;
      try {
        assertAgentSecretSafeText(rawEntry, "report repair evidence scope entry");
      } catch {
        return undefined;
      }
      issues.set(segments[0], { path: segments[0], rule: "report-evidence-scope" });
      continue;
    }
    if (
      segments.length === 1 &&
      segments[0] === "passageCitations" &&
      issue.code === "too_big"
    ) {
      const rawCitations = json.passageCitations;
      if (!Array.isArray(rawCitations) || rawCitations.length <= MAX_CORPUS_PASSAGE_CITATIONS) {
        return undefined;
      }
      for (const entry of rawCitations) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          return undefined;
        }
        const recordEntry = entry as Record<string, unknown>;
        if (typeof recordEntry.passageId !== "string" || typeof recordEntry.quote !== "string") {
          return undefined;
        }
        try {
          assertAgentSecretSafeText(recordEntry.passageId, "report repair passage citation identifier");
          assertAgentSecretSafeText(recordEntry.quote, "report repair passage citation quote");
        } catch {
          return undefined;
        }
      }
      issues.set("passageCitations", {
        path: "passageCitations",
        rule: "report-passage-citations",
        previousText: `emitted ${rawCitations.length} passageCitations; maximum allowed is ${MAX_CORPUS_PASSAGE_CITATIONS}`
      });
      continue;
    }
    if (issue.code !== "custom") {
      return undefined;
    }
    let rule: "authority-claim" | "canonical-reference" | undefined;
    if (authorityClaimIssue.test(issue.message)) {
      rule = "authority-claim";
    } else if (
      canonicalReferenceIssue.test(issue.message) &&
      typeof segments[0] === "string" &&
      reportCanonicalRefArrayFields.has(segments[0])
    ) {
      rule = "canonical-reference";
    }
    if (rule === undefined) return undefined;
    const previousText = repairableText(valueAtPath(json, segments));
    if (previousText === undefined) return undefined;
    try {
      assertAgentSecretSafeText(previousText, "report repair previous text");
    } catch {
      return undefined;
    }
    const path = segments.join(".");
    issues.set(path, { path, rule, previousText });
  }
  return issues.size === 0 || issues.size > 48 ? undefined : [...issues.values()];
}

function applyReportRepair(
  first: Extract<ReportOutputCheck, { readonly kind: "repairable" }>,
  outputText: string,
  packetInput: ReportBuilderCloudPacketBaseInput,
  corpus: CorpusPassagesPayload | undefined,
  withheldEvidenceIds?: ReadonlySet<string>
): ReportOutputCheck {
  let reply: unknown;
  try {
    reply = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid", failureKind: first.failureKind };
  }
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) {
    return { kind: "invalid", failureKind: first.failureKind };
  }
  const replyRecord = reply as Record<string, unknown>;
  const textPaths = new Set(
    first.issues
      .filter((issue) =>
        issue.rule !== "report-evidence-scope" &&
        issue.rule !== "report-passage-citations"
      )
      .map((issue) => issue.path)
  );
  const scopeFields = new Set(
    first.issues
      .filter((issue) => issue.rule === "report-evidence-scope")
      .map((issue) => issue.path)
  );
  const repairsPassageCitations = first.issues.some(
    (issue) => issue.rule === "report-passage-citations"
  );
  const allowedTopLevelKeys = new Set([
    "repairs",
    ...scopeFields,
    ...(repairsPassageCitations ? ["passageCitations"] : [])
  ]);
  for (const key of Object.keys(replyRecord)) {
    if (!allowedTopLevelKeys.has(key)) return { kind: "invalid", failureKind: first.failureKind };
  }
  const { repairs } = replyRecord;
  if (!Array.isArray(repairs)) return { kind: "invalid", failureKind: first.failureKind };
  const merged = structuredClone(first.json);
  const repaired = new Set<string>();
  for (const item of repairs as readonly unknown[]) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { kind: "invalid", failureKind: first.failureKind };
    }
    const { path, text, ...extra } = item as Record<string, unknown>;
    if (Object.keys(extra).length > 0 || typeof path !== "string" || typeof text !== "string" ||
      !textPaths.has(path) || repaired.has(path)) {
      return { kind: "invalid", failureKind: first.failureKind };
    }
    if (!setValueAtPath(merged, path.split("."), text)) {
      return { kind: "invalid", failureKind: first.failureKind };
    }
    repaired.add(path);
  }
  if (repaired.size !== textPaths.size) {
    return { kind: "invalid", failureKind: first.failureKind };
  }
  for (const field of scopeFields) {
    const updated = stringArrayField(replyRecord[field]);
    if (updated === undefined) return { kind: "invalid", failureKind: first.failureKind };
    merged[field] = [...updated];
  }
  if (repairsPassageCitations) {
    if (!Array.isArray(replyRecord.passageCitations)) {
      return { kind: "invalid", failureKind: first.failureKind };
    }
    merged.passageCitations = structuredClone(replyRecord.passageCitations);
  }
  const checked = checkReportOutputValue(merged, packetInput, corpus, withheldEvidenceIds);
  if (checked.kind !== "valid") {
    return { kind: "invalid", failureKind: checked.failureKind };
  }
  if (scopeFields.has("includedEvidenceIds")) {
    const originalIncluded = new Set(stringArrayField(first.json.includedEvidenceIds) ?? []);
    const requestedSet = new Set(packetInput.requestedEvidenceIds);
    const withheldSet = new Set([
      ...modelInputWithheldEvidenceIds(packetInput.governanceEvents, packetInput.requestedEvidenceIds),
      ...(withheldEvidenceIds ?? [])
    ]);
    const citedValidBefore = verifiedCitedNonWithheldEvidenceIds(
      repairsPassageCitations ? checked.output.passageCitations : first.json.passageCitations,
      corpus,
      requestedSet,
      withheldSet
    );
    const repairedIncluded = new Set(checked.output.includedEvidenceIds);
    for (const citedEvidenceId of citedValidBefore) {
      if (originalIncluded.has(citedEvidenceId) && !repairedIncluded.has(citedEvidenceId)) {
        return { kind: "invalid", failureKind: "grounding" };
      }
    }
  }
  return checked;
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
  input: RunReportBuilderWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[]
): Promise<RunReportBuilderWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "Report builder draft failed exact evidence scope or governance withholding verification.",
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : "retry with exact selected evidence scope and governance exclusions"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "report-builder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "Report assembly returned a draft that failed evidence scope or governance verification.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_grounding", "Retry with verified evidence scope and governance exclusions")],
    failure: {
      category: "model-output-invalid",
      code: "report-builder-grounding-invalid",
      safeSummary: "Report draft failed evidence scope or governance verification.",
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

async function failedModelOutputResult(
  input: RunReportBuilderWorkflowInput,
  prepared: PreparedSpecialistRun,
  invocationEventIds: readonly string[]
): Promise<RunReportBuilderWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "Report assembly could not produce a valid structured report packet draft.",
    retryable: input.retryableFailures !== false,
    allowedActions: [input.retryableFailures === false ? "inspect-model-output" : "retry report builder model output"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "report-builder",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "Report assembly could not produce a valid structured report packet draft.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [failureNextAction(input, "retry_model", "Retry report builder model output")],
    failure: {
      category: "model-output-invalid",
      code: "report-builder-model-output-invalid",
      safeSummary: "Model output failed report builder schema validation.",
      retryable: input.retryableFailures !== false
    }
  });
  return resultWithLegacyHandoff(handoff, [...invocationEventIds, failed.id]);
}

function failureNextAction(
  input: RunReportBuilderWorkflowInput,
  retrySuffix: string,
  retryLabel: string
): { readonly actionId: string; readonly label: string; readonly kind: "retry" | "inspect"; readonly effect: "none" } {
  return input.retryableFailures === false
    ? { actionId: `action_${input.runId}_inspect_model_output`, label: "Inspect the report builder model output", kind: "inspect", effect: "none" }
    : { actionId: `action_${input.runId}_${retrySuffix}`, label: retryLabel, kind: "retry", effect: "none" };
}

async function failedDerivativeArtifactResult(
  input: RunReportBuilderWorkflowInput,
  prepared: PreparedSpecialistRun,
  handoffStore: SpecialistHandoffManifestStore,
  sourceEventIds: readonly string[],
  invocationEventIds: readonly string[],
  outputArtifacts: readonly SpecialistWorkflowOutputArtifactDto[]
): Promise<RunReportBuilderWorkflowResult> {
  const material = buildSpecialistHandoffMaterial({
    status: "failed",
    safeSummary: "Report assembly could not publish local derivative artifacts.",
    ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_retry_storage`,
      label: "Retry report assembly after derivative storage is healthy",
      kind: "retry",
      effect: "none"
    }],
    failure: {
      category: "external-effect-failed",
      code: "report-builder-derivative-storage-failed",
      safeSummary: "Derivative artifact storage failed before the report handoff could complete.",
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
