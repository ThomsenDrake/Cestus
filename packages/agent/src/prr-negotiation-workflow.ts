import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { AppendableKnowledgeEvent, KnowledgeEvent } from "../../ontology/src/contracts.js";
import {
  buildPrrCorrespondenceApprovalPreview,
  prrFollowUpExecuteDescriptor,
  type BuildPrrCorrespondencePreviewInput
} from "./adapters/prr-correspondence.js";
import { assertAgentSecretSafeText } from "./secret-safety.js";
import { serializeContextPackPayload } from "./context-packs.js";
import { buildSpecialistHandoffMaterial } from "./specialist-handoff-manifest.js";
import { boundedJsonObject } from "./bounded-json.js";
import { validateProductionSpecialistProviderOutput } from "./production-specialist-output-contracts.js";
import type { HelixReadClient } from "../../helix-contrib/src/index.js";
import {
  assertSpecialistHandoffGates,
  bindCorpusRead,
  bindDeterministicFeeAudit,
  corpusPassagesFromPacks,
  corpusTermsFromPacks,
  jurisdictionPackName,
  residentStatutoryReview,
  specialistOutputCrossContaminated,
  verifyCorpusPassageCitations,
  type CorpusCitationAudit,
  type CorpusReadBinding
} from "./investigative-specialist-tools.js";
import { createAgentToolGateway } from "./tool-gateway.js";
import { investigationHarnessReadTool } from "./investigation-harness.js";
import {
  parseLegacySpecialistWorkflowHandoff,
  type LegacySpecialistWorkflowHandoffDto,
  type SpecialistOutputArtifactRef,
  type SpecialistWorkflowHandoffDto
} from "./specialist-handoffs.js";
import type { PromptArtifactEnvelope } from "./prompt-artifacts.js";
import {
  isProductionSpecialistPromptArtifactRendererVerified,
  type ProductionSpecialistRepairIssue
} from "./production-specialist-prompts.js";
import type { MountedSpecialistHandoffAuthorityWitness } from "./specialist-handoff-authority.js";
import {
  appendSpecialistFinalOutputStep,
  appendSpecialistDerivativeStep,
  appendSpecialistFailure,
  assertSpecialistDerivativeStoreAvailable,
  assertSpecialistStepNotRecorded,
  governanceLockIsActive,
  invokeSpecialistModel,
  invokeSpecialistModelRepairTurn,
  normalizeSpecialistJsonValue,
  prepareSpecialistRun,
  recordAuthorityBoundSpecialistHandoff,
  writeSpecialistDerivativeArtifact,
  type SpecialistHandoffManifestStore,
  type SpecialistRunnerBaseInput
} from "./specialist-runner-kernel.js";

export interface RunPrrNegotiationWorkflowInput extends SpecialistRunnerBaseInput {
  readonly prrRequestId: string;
  readonly correspondenceId: string;
  readonly jurisdictionRuleRefs: readonly string[];
  readonly followUpApprovalPreview?: PrrNegotiationFollowUpApprovalPreviewInput;
  /** Opaque current factory authority; this workflow must never construct it. */
  readonly handoffAuthorityWitness?: MountedSpecialistHandoffAuthorityWitness;
  /** Mounted content-addressed handoff storage, distinct from derivative storage. */
  readonly handoffStore?: SpecialistHandoffManifestStore;
  readonly corpusClient?: HelixReadClient;
  readonly corpusDatabaseName?: string;
  readonly mountedCorpusRead?: Omit<CorpusReadBinding, "hits">;
}

export interface RunPrrNegotiationWorkflowResult {
  readonly handoff: LegacySpecialistWorkflowHandoffDto | SpecialistWorkflowHandoffDto;
  readonly eventIds: readonly string[];
}

export type PrrNegotiationFollowUpApprovalPreviewInput = Omit<
  BuildPrrCorrespondencePreviewInput,
  | "toolRequestId"
  | "toolId"
  | "toolVersion"
  | "runId"
  | "taskId"
  | "residentAgentId"
  | "prrRequestId"
  | "correspondenceId"
>;

interface PrrNegotiationFollowUpApprovalPreflight {
  readonly toolRequestId: string;
  readonly previewInput: PrrNegotiationFollowUpApprovalPreviewInput;
  readonly preflightPreview: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>;
}

export async function runPrrNegotiationWorkflow(
  input: RunPrrNegotiationWorkflowInput
): Promise<RunPrrNegotiationWorkflowResult> {
  const resumed = await resumePrrNegotiationDraftHandoff(input);
  if (resumed !== undefined) return resumed;
  await assertSpecialistStepNotRecorded(input.ledger, input.runId, "step_prr_negotiation_draft");
  const toolRequestId = `toolreq_${input.runId}_followup`;
  const followUpPreflight = preflightFollowUpApprovalPreview(input, toolRequestId);
  assertSpecialistDerivativeStoreAvailable(input);
  const handoffStore = requirePrrNegotiationHandoffStore(input);
  const handoffAuthorityWitness = requirePrrNegotiationHandoffAuthority(input);
  const runnerInput: SpecialistRunnerBaseInput = {
    ...input,
    scope: input.scope ?? Object.freeze({
      kind: "prr-request",
      refs: Object.freeze([input.prrRequestId]),
      associatedPrrRequestId: input.prrRequestId
    })
  };
  let prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>;
  try {
    prepared = await prepareSpecialistRun(runnerInput, "prr-negotiation");
  } catch {
    return blockedPrrContextHandoff(input, []);
  }
  if (governanceLockIsActive(prepared.contextPackRefs, prepared.promptArtifact.resolvedContextPacks) ||
    hasStalePrrAdvisoryContext(prepared.contextPackRefs)) {
    return blockedPrrContextHandoff(input, prepared.contextPackRefs);
  }
  if (!trustedPrrReferencesAreCurrent(input, prepared)) {
    return blockedPrrContextHandoff(input, prepared.contextPackRefs);
  }
  const invocationId = `inv_${input.runId}_prr_negotiation`;
  const resolvedBeforeModel = prepared.promptArtifact.resolvedContextPacks ?? [];
  const statutory = residentStatutoryReview(resolvedBeforeModel);
  if (statutory.promptSentences.some((sentence) => !prepared.promptArtifact.text.includes(sentence))) {
    return blockedPrrContextHandoff(input, prepared.contextPackRefs);
  }
  const corpusTerms = corpusTermsFromPacks(resolvedBeforeModel);
  if (input.corpusClient === undefined && input.mountedCorpusRead === undefined) {
    return blockedPrrContextHandoff(input, prepared.contextPackRefs);
  }
  const corpusDatabaseName = input.corpusDatabaseName ?? "ws_local_corpus";
  const corpusRead = input.corpusClient === undefined
    ? input.mountedCorpusRead!
    : corpusTerms.length === 0
    ? { harnessToolId: investigationHarnessReadTool.toolId, helixReportHitCount: 0 }
    : await bindCorpusRead({
      runId: input.runId,
      taskId: input.taskId,
      databaseName: corpusDatabaseName,
      terms: corpusTerms,
      client: input.corpusClient
    });
  const resolvedPacks = prepared.promptArtifact.resolvedContextPacks ?? [];
  const firstInvocation = await invokeSpecialistModel(runnerInput, prepared, invocationId);
  const first = checkPrrNegotiationModelOutput(firstInvocation.outputText);
  let checked = first;
  const invocationEventIds = [...firstInvocation.eventIds];
  let activeInvocationId = invocationId;
  let activeInputArtifactHash = prepared.promptArtifact.manifest.inputArtifactHash;
  let activeOutputArtifactHash = firstInvocation.outputArtifactHash;
  if (
    first.kind === "repairable" &&
    input.providerTransferApproval === undefined &&
    isProductionSpecialistPromptArtifactRendererVerified(prepared.promptArtifact) &&
    prrRawOutputAllowsRepair(input, prepared, resolvedPacks, first.json)
  ) {
    const repairInvocationId = `${invocationId}_repair`;
    const repair = await invokeSpecialistModelRepairTurn(
      runnerInput,
      prepared,
      repairInvocationId,
      first.issues,
      async (promptArtifact) => {
        const materialStore = requirePrrNegotiationMaterialStore(input);
        if (materialStore !== handoffStore) await persistPrrRepairPrompt(materialStore, promptArtifact);
        await persistPrrRepairPrompt(handoffStore, promptArtifact);
      }
    );
    invocationEventIds.push(...repair.eventIds);
    activeInvocationId = repairInvocationId;
    activeInputArtifactHash = repair.promptArtifact.manifest.inputArtifactHash;
    activeOutputArtifactHash = repair.outputArtifactHash;
    checked = applyPrrNegotiationRepair(first, repair.outputText);
  }
  const invocation = { eventIds: Object.freeze([...invocationEventIds]) };
  if (checked.kind !== "valid") {
    return await failedModelOutputResult(input, prepared, invocation.eventIds);
  }
  const output = checked.output;
  if (!prrNegotiationReferencesAreExact(input, prepared, output)) {
    return await failedModelOutputResult(input, prepared, invocation.eventIds);
  }
  const { passageCitations: _passageCitations, ...advisoryOutput } = output;
  if (specialistOutputCrossContaminated(jurisdictionPackName(resolvedPacks), advisoryOutput)) {
    return await failedModelOutputResult(input, prepared, invocation.eventIds);
  }
  const feeBinding = bindDeterministicFeeAudit(resolvedPacks);
  const corpus = corpusPassagesFromPacks(resolvedPacks);
  const allowedEvidence = prrEvidenceContentHashes(resolvedPacks);
  const verifiedCitations = verifyCorpusPassageCitations(output.passageCitations, corpus, allowedEvidence);
  const offeredPassageCount = corpus?.status === "bound" ? corpus.passages.length : 0;
  const citationAudit: CorpusCitationAudit | undefined =
    corpus?.status !== "bound" && offeredPassageCount === 0 && verifiedCitations.droppedCitationCount === 0
      ? undefined
      : Object.freeze({
          offeredPassageCount,
          citedPassageCount: verifiedCitations.citations.length,
          droppedCitationCount: verifiedCitations.droppedCitationCount
        });
  const draftPayload = {
    schemaVersion: "prr-negotiation-handoff.v1",
    artifactKind: "correspondence-draft-artifact",
    runId: input.runId,
    taskId: input.taskId,
    prrRequestId: input.prrRequestId,
    correspondenceId: input.correspondenceId,
    domainSourceBindings: prrAdvisoryDomainSourceBindings(followUpPreflight),
    draftSummary: output.draftSummary,
    citedRuleRefs: [...output.citedRuleRefs],
    jurisdictionRefs: [...output.jurisdictionRefs],
    deadlineRefs: [...output.deadlineRefs],
    deadlineNotes: [...output.deadlineNotes],
    narrowingOptions: [...output.narrowingOptions],
    feeOptions: output.feeOptions.map((option) => ({
      optionId: option.optionId,
      recommendation: option.recommendation,
      tradeoff: option.tradeoff,
      citedRuleRefs: [...option.citedRuleRefs]
    })),
    feeOrStallingSignals: [...output.feeOrStallingSignals],
    unresolvedQuestions: [...output.unresolvedQuestions],
    legalPressureNotes: [...output.legalPressureNotes],
    ...(feeBinding === undefined ? {} : { feeAuditRef: feeBinding.feeAuditRef }),
    ...(output.costStrategy === undefined ? {} : { costStrategy: output.costStrategy }),
    ...(output.rounds.length === 0 ? {} : { rounds: output.rounds.map((round) => ({ ...round })) }),
    ...(output.impasse ? { impasse: true } : {}),
    ...(output.enforcementOptions.length === 0 ? {} : { enforcementOptions: output.enforcementOptions.map((option) => ({ ...option })) }),
    ...(output.oversightOffices.length === 0 ? {} : { oversightOffices: output.oversightOffices.map((office) => ({ ...office })) }),
    ...(verifiedCitations.citations.length === 0 ? {} : { passageCitations: verifiedCitations.citations }),
    ...(citationAudit === undefined ? {} : { citationAudit }),
    corpusRead: { harnessToolId: corpusRead.harnessToolId, helixReportHitCount: corpusRead.helixReportHitCount }
  };
  let draftArtifact: Awaited<ReturnType<typeof writeSpecialistDerivativeArtifact>>;
  try {
    draftArtifact = await writeSpecialistDerivativeArtifact({
      derivativeStore: input.derivativeStore,
      artifactKind: "correspondence-draft-artifact",
      payload: draftPayload
    });
  } catch {
    return await failedDerivativeArtifactResult(input, prepared, invocation.eventIds);
  }
  const draftHash = draftArtifact.artifactHash;
  const draftStep = await appendSpecialistDerivativeStep({
    ledger: input.ledger, actor: input.actor, now: input.now, runId: input.runId,
    stepId: "step_prr_negotiation_draft", summary: "Created a local PRR negotiation advisory artifact for human review; the sendable message remains domain supplied.",
    invocationId: activeInvocationId, inputArtifactHashes: [activeInputArtifactHash, activeOutputArtifactHash],
    outputArtifactHashes: [draftHash]
  });
  try {
    const materialStore = requirePrrNegotiationMaterialStore(input);
    await persistPrrNegotiationDraftArtifact(materialStore, handoffStore, draftArtifact);
  } catch {
    return await failedDraftHandoffStorageResult(input, prepared, [
      ...invocation.eventIds,
      draftStep.id
    ]);
  }

  const approval = output.requestFollowUpApproval
    ? await requestFollowUpApproval(input, followUpPreflight, output.citedRuleRefs)
    : undefined;
  const outputArtifacts = prrNegotiationDraftOutputArtifacts(input, draftHash, {
    drafts: [{
      draftId: `draft_${input.correspondenceId}`,
      addressee: statutory.addressee,
      body: output.draftSummary
    }],
    feeFindings: statutory.feeFindings,
    ...(output.costStrategy?.recommendation === undefined ? {} : { costStrategy: `${output.costStrategy.recommendation}: ${output.costStrategy.tradeoff}` }),
    oversight: statutory.oversight.length > 0 ? statutory.oversight : output.oversightOffices.map((office) => office.name),
    enforcementOptions: statutory.enforcementOptions.length > 0
      ? statutory.enforcementOptions
      : output.enforcementOptions.map((option) => option.label),
    blockedGates: statutory.blockedGates
  });
  if (approval !== undefined) {
    const handoff = waitingForApprovalPrrHandoff(input, prepared, outputArtifacts, toolRequestId, citationAudit);
    assertSpecialistHandoffGates(handoff);
    return Object.freeze({
      handoff,
      eventIds: Object.freeze([
        ...invocation.eventIds,
        draftStep.id,
        approval.drafted.id,
        approval.requested.id
      ])
    });
  }
  let publication: Awaited<ReturnType<typeof appendPrrNegotiationDraftFinalOutput>>;
  try {
    publication = await appendPrrNegotiationDraftFinalOutput(input, prepared, handoffStore, readyForReviewPrrHandoffMaterial(
      input,
      prepared,
      outputArtifacts,
      {
        sourceEventIds: [draftStep.id, ...invocation.eventIds],
        relatedEventIds: [...invocation.eventIds, draftStep.id]
      },
      citationAudit
    ));
  } catch {
    return await failedDraftHandoffStorageResult(input, prepared, [
      ...invocation.eventIds,
      draftStep.id
    ]);
  }
  let recorded: Awaited<ReturnType<typeof recordAuthorityBoundSpecialistHandoff>>;
  try {
    recorded = await recordAuthorityBoundSpecialistHandoff({
      ledger: input.ledger,
      manifestStore: publication.handoffStore,
      actor: input.actor,
      now: input.now,
      runId: input.runId,
      taskId: input.taskId,
      handoffAuthorityWitness
    });
  } catch {
    return blockedDraftHandoffAfterRecordFailure(input, prepared, outputArtifacts, [
      ...invocation.eventIds,
      draftStep.id,
      publication.finalOutput.id
    ]);
  }
  return Object.freeze({
    handoff: recorded.handoff,
    eventIds: Object.freeze([
      ...invocation.eventIds,
      draftStep.id,
      publication.finalOutput.id,
      recorded.prepared.id,
      recorded.recorded.id,
      recorded.terminal.id,
      recorded.taskStatus.id
    ])
  });
}

function blockedPrrContextHandoff(
  input: RunPrrNegotiationWorkflowInput,
  contextPackRefs: readonly import("./context-packs.js").ContextPackRef[]
): RunPrrNegotiationWorkflowResult {
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "blocked",
    safeSummary: "PRR request context, jurisdiction, evidence, or governance posture is unavailable or stale.",
    contextPackRefs,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_inspect_context`,
      label: "Inspect current PRR request, jurisdiction, evidence, and governance context",
      kind: "inspect",
      effect: "none"
    }]
  });
  return Object.freeze({ handoff, eventIds: Object.freeze([]) });
}

function hasStalePrrAdvisoryContext(
  contextPackRefs: readonly import("./context-packs.js").ContextPackRef[]
): boolean {
  return contextPackRefs.some((ref) =>
    ["prr-read-model.v1", "jurisdiction-pack-summary.v1", "evidence-summary.v1"].includes(ref.contextPackId) &&
    (ref.stalenessInputs ?? []).some((input) => /(?:^|[-_])(?:stale|missing|unavailable)(?:$|[-_])/i.test(input.kind))
  );
}

async function resumePrrNegotiationDraftHandoff(
  input: RunPrrNegotiationWorkflowInput
): Promise<RunPrrNegotiationWorkflowResult | undefined> {
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const finalOutput = stream.findLast((event) =>
    event.type === "agent.specialist-run.step.recorded" &&
    event.payload.runId === input.runId &&
    event.payload.stepKind === "final-output" &&
    event.payload.stepId === `step_${input.runId}_final_output`
  );
  if (finalOutput === undefined) return undefined;
  try {
    const recorded = await recordAuthorityBoundSpecialistHandoff({
      ledger: input.ledger,
      manifestStore: requirePrrNegotiationHandoffStore(input),
      actor: input.actor,
      now: input.now,
      runId: input.runId,
      taskId: input.taskId,
      handoffAuthorityWitness: requirePrrNegotiationHandoffAuthority(input)
    });
    return Object.freeze({
      handoff: recorded.handoff,
      eventIds: Object.freeze([
        finalOutput.id,
        recorded.prepared.id,
        recorded.recorded.id,
        recorded.terminal.id,
        recorded.taskStatus.id
      ])
    });
  } catch {
    return resumableDraftHandoffFromFinalOutput(input, finalOutput.id);
  }
}

function resumableDraftHandoffFromFinalOutput(
  input: RunPrrNegotiationWorkflowInput,
  finalOutputEventId: string
): RunPrrNegotiationWorkflowResult {
  const blocked = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "blocked",
    safeSummary: "A durable PRR final output awaits verified handoff recording before review.",
    contextPackRefs: [],
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_resume_handoff_recording`,
      label: "Repair PRR handoff storage and resume verified handoff recording",
      kind: "retry",
      effect: "none"
    }]
  });
  return Object.freeze({ handoff: blocked, eventIds: Object.freeze([finalOutputEventId]) });
}

function blockedDraftHandoffAfterRecordFailure(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  outputArtifacts: readonly SpecialistOutputArtifactRef[],
  eventIds: readonly string[]
): RunPrrNegotiationWorkflowResult {
  const blocked = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "blocked",
    safeSummary: "PRR negotiation draft remains local and requires handoff storage repair before review.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_repair_handoff_storage`,
      label: "Repair PRR handoff storage and resume verified handoff recording",
      kind: "retry",
      effect: "none",
      artifactId: `artifact_${input.runId}_draft`
    }]
  });
  return Object.freeze({ handoff: blocked, eventIds: Object.freeze([...eventIds]) });
}

async function failedDraftHandoffStorageResult(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  eventIds: readonly string[]
): Promise<RunPrrNegotiationWorkflowResult> {
  const failure = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "external-effect-failed",
    message: "PRR negotiation handoff storage could not be verified before review.",
    retryable: true,
    allowedActions: ["inspect local PRR handoff storage and start a new draft run"],
    ...(eventIds.at(-1) === undefined ? {} : { causationId: eventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "PRR negotiation could not verify local handoff storage before review.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_inspect_handoff_storage`,
      label: "Inspect local PRR handoff storage before starting a new draft run",
      kind: "inspect",
      effect: "none"
    }],
    failure: {
      category: "external-effect-failed",
      code: "prr-negotiation-handoff-storage-failed",
      safeSummary: "PRR negotiation handoff storage could not be verified before review.",
      retryable: true
    }
  });
  return Object.freeze({ handoff, eventIds: Object.freeze([...eventIds, failure.id]) });
}

async function appendPrrNegotiationDraftFinalOutput(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  handoffStore: SpecialistHandoffManifestStore,
  handoffMaterial: ReturnType<typeof buildSpecialistHandoffMaterial>
) {
  const materialStore = requirePrrNegotiationMaterialStore(input);
  if (materialStore !== handoffStore) {
    await seedPrrNegotiationHandoffReferences(materialStore, prepared, handoffMaterial.outputArtifacts);
  }
  await seedPrrNegotiationHandoffReferences(handoffStore, prepared, handoffMaterial.outputArtifacts);
  const finalOutput = await appendSpecialistFinalOutputStep({
    ledger: input.ledger,
    materialStore,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    taskId: input.taskId,
    handoffMaterial
  });
  await copyPrrArtifactExact(
    materialStore,
    handoffStore,
    finalOutput.payload.handoffMaterialArtifactHash as `sha256:${string}`
  );
  return Object.freeze({ handoffStore, finalOutput });
}

function requirePrrNegotiationMaterialStore(
  input: RunPrrNegotiationWorkflowInput
): SpecialistHandoffManifestStore {
  const store = input.derivativeStore as SpecialistHandoffManifestStore | undefined;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("PRR negotiation requires the readable mounted material store before provider invocation.");
  }
  return store;
}

function requirePrrNegotiationHandoffStore(
  input: RunPrrNegotiationWorkflowInput
): SpecialistHandoffManifestStore {
  const store = input.handoffStore;
  if (store === undefined || typeof store.put !== "function" || typeof store.get !== "function") {
    throw new Error("PRR negotiation requires the current mounted handoff store before provider invocation.");
  }
  return store;
}

function requirePrrNegotiationHandoffAuthority(
  input: RunPrrNegotiationWorkflowInput
): MountedSpecialistHandoffAuthorityWitness {
  if (input.handoffAuthorityWitness === undefined) {
    throw new Error("PRR negotiation requires the current mounted handoff authority before provider invocation.");
  }
  return input.handoffAuthorityWitness;
}

function prrNegotiationDraftOutputArtifacts(
  input: RunPrrNegotiationWorkflowInput,
  draftHash: `sha256:${string}`,
  review?: SpecialistOutputArtifactRef["investigativeReview"]
): readonly SpecialistOutputArtifactRef[] {
  return Object.freeze([{
    artifactId: `artifact_${input.runId}_draft`,
    artifactKind: "correspondence-draft-artifact",
    schemaId: "prr-negotiation-handoff.v1",
    artifactHash: draftHash,
    safeSummary: "Local PRR negotiation advisory artifact hash is ready for human review.",
    ...(review === undefined ? {} : { investigativeReview: review })
  }]);
}

function prrEvidenceContentHashes(
  resolvedPacks: readonly { readonly ref: { readonly contextPackId: string }; readonly payload: unknown }[]
): ReadonlyMap<string, `sha256:${string}`> {
  const evidencePack = resolvedPacks.find((pack) => pack.ref.contextPackId === "evidence-summary.v1");
  const payload = prrContextRecord(evidencePack?.payload);
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const hashes = new Map<string, `sha256:${string}`>();
  for (const entry of items) {
    const row = prrContextRecord(entry);
    const evidenceId = row?.evidenceId;
    const contentHash = row?.contentHash;
    if (typeof evidenceId === "string" && typeof contentHash === "string" && /^sha256:[a-f0-9]{64}$/.test(contentHash)) {
      hashes.set(evidenceId, contentHash as `sha256:${string}`);
    }
  }
  return hashes;
}

function readyForReviewPrrHandoffMaterial(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  outputArtifacts: readonly SpecialistOutputArtifactRef[],
  refs: {
    readonly sourceEventIds: readonly string[];
    readonly relatedEventIds: readonly string[];
  },
  citationAudit?: CorpusCitationAudit
) {
  const safeSummary = citationAudit === undefined
    ? "PRR negotiation advisory artifact is ready for human review."
    : `PRR negotiation advisory artifact is ready for human review. Passage citations: ${citationAudit.citedPassageCount} cited, ${citationAudit.droppedCitationCount} dropped because the quote or passage did not match.`;
  const material = {
    status: "ready-for-review" as const,
    safeSummary,
    nextSafeActions: [{
      actionId: `action_${input.runId}_review`,
      label: "Review the PRR correspondence draft",
      kind: "review" as const,
      effect: "none" as const,
      artifactId: `artifact_${input.runId}_draft`
    }]
  };
  assertSpecialistHandoffGates(material);
  return buildSpecialistHandoffMaterial({
    status: material.status,
    safeSummary: material.safeSummary,
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    outputArtifacts,
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: material.nextSafeActions,
    sourceEventIds: refs.sourceEventIds,
    relatedEventIds: refs.relatedEventIds
  });
}

function waitingForApprovalPrrHandoff(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  outputArtifacts: readonly SpecialistOutputArtifactRef[],
  toolRequestId: string,
  citationAudit?: CorpusCitationAudit
): LegacySpecialistWorkflowHandoffDto {
  const safeSummary = citationAudit === undefined
    ? "PRR negotiation advisory artifact is ready for review and domain-supplied follow-up approval."
    : `PRR negotiation advisory artifact is ready for review and domain-supplied follow-up approval. Passage citations: ${citationAudit.citedPassageCount} cited, ${citationAudit.droppedCitationCount} dropped because the quote or passage did not match.`;
  return parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "waiting-for-approval",
    safeSummary,
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts,
    toolRequestIds: [toolRequestId],
    approvalRequirements: [{
      approvalClass: "external-message-send",
      reason: "Human approval is required before a PRR follow-up can leave draft state.",
      toolRequestId
    }],
    nextSafeActions: [
      {
        actionId: `action_${input.runId}_review`,
        label: "Review the PRR correspondence draft",
        kind: "review",
        effect: "none",
        artifactId: `artifact_${input.runId}_draft`
      },
      {
        actionId: `action_${input.runId}_approval`,
        label: "Request follow-up send approval",
        kind: "request-approval",
        effect: "request-approval",
        toolRequestId
      }
    ]
  });
}

async function persistPrrNegotiationDraftArtifact(
  materialStore: SpecialistHandoffManifestStore,
  handoffStore: SpecialistHandoffManifestStore,
  artifact: Awaited<ReturnType<typeof writeSpecialistDerivativeArtifact>>
): Promise<void> {
  await copyPrrArtifactExact(materialStore, handoffStore, artifact.artifactHash, artifact.sizeBytes);
}

async function copyPrrArtifactExact(
  source: SpecialistHandoffManifestStore,
  target: SpecialistHandoffManifestStore,
  artifactHash: `sha256:${string}`,
  expectedSize?: number
): Promise<void> {
  const bytes = await source.get(artifactHash);
  if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== artifactHash ||
    (expectedSize !== undefined && bytes.byteLength !== expectedSize)) {
    throw new Error("PRR negotiation mounted material bytes are unavailable or mismatched.");
  }
  if (source !== target) {
    await assertStoreBindsHash(target, artifactHash, Buffer.from(bytes), "copied material artifact");
  }
}

async function seedPrrNegotiationHandoffReferences(
  store: SpecialistHandoffManifestStore,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[]
): Promise<void> {
  const resolvedContextPacks = prepared.promptArtifact.resolvedContextPacks ?? [];
  const resolvedByHash = new Map(resolvedContextPacks.map((resolved) => [resolved.ref.contentHash, resolved]));
  for (const ref of prepared.contextPackRefs) {
    const resolved = resolvedByHash.get(ref.contentHash);
    if (resolved === undefined) {
      throw new Error("PRR negotiation durable handoff requires resolved context payload bytes for every context ref.");
    }
    await assertStoreBindsHash(
      store,
      ref.contentHash as `sha256:${string}`,
      Buffer.from(serializeContextPackPayload(resolved.payload)),
      "context pack payload"
    );
  }
  await assertStoreBindsHash(
    store,
    prepared.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    promptArtifactReferenceBytes(prepared.promptArtifact),
    "prompt artifact"
  );
  for (const artifact of outputArtifacts) {
    const bytes = await store.get(artifact.artifactHash);
    if (!Buffer.isBuffer(bytes) || hashBytes(bytes) !== artifact.artifactHash) {
      throw new Error("PRR negotiation durable handoff output artifact readback failed.");
    }
  }
}

async function assertStoreBindsHash(
  store: SpecialistHandoffManifestStore,
  contentHash: `sha256:${string}`,
  bytes: Buffer,
  label: string
): Promise<void> {
  const stored = await store.put(bytes);
  if (stored.contentHash !== contentHash || stored.sizeBytes !== bytes.byteLength) {
    throw new Error(`PRR negotiation durable handoff ${label} bytes do not match their content hash.`);
  }
  const readback = await store.get(contentHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(bytes)) {
    throw new Error(`PRR negotiation durable handoff ${label} readback failed.`);
  }
}

function promptArtifactReferenceBytes(
  promptArtifact: Awaited<ReturnType<typeof prepareSpecialistRun>>["promptArtifact"]
): Buffer {
  const { inputArtifactHash: _inputArtifactHash, ...manifestWithoutHash } = promptArtifact.manifest;
  return Buffer.from(serializeContextPackPayload({
    manifest: manifestWithoutHash,
    text: promptArtifact.text
  }));
}

function hashBytes(bytes: Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

type PrrNegotiationModelOutput = Extract<
  ReturnType<typeof validateProductionSpecialistProviderOutput>,
  { readonly runType: "prr-negotiation" }
>["value"];

type PrrNegotiationOutputCheck =
  | { readonly kind: "valid"; readonly output: PrrNegotiationModelOutput }
  | { readonly kind: "repairable"; readonly json: Record<string, unknown>; readonly issues: readonly ProductionSpecialistRepairIssue[] }
  | { readonly kind: "invalid" };

const prrAuthorityClaimIssue = /must not claim authority, an external effect, or accepted ontology truth$/;

function checkPrrNegotiationModelOutput(outputText: string): PrrNegotiationOutputCheck {
  let json: unknown;
  try {
    json = JSON.parse(boundedJsonObject(outputText));
  } catch {
    return { kind: "invalid" };
  }
  return checkPrrNegotiationOutputValue(json);
}

function checkPrrNegotiationOutputValue(json: unknown): PrrNegotiationOutputCheck {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return { kind: "invalid" };
  const record = json as Record<string, unknown>;
  try {
    const validated = validateProductionSpecialistProviderOutput({ runType: "prr-negotiation", value: json });
    if (validated.runType !== "prr-negotiation") return { kind: "invalid" };
    return { kind: "valid", output: validated.value };
  } catch (error) {
    const issues = prrNegotiationRepairIssues(record, error);
    return issues === undefined ? { kind: "invalid" } : { kind: "repairable", json: record, issues };
  }
}

function isPrrRepairableNarrativePath(segments: readonly (string | number)[]): boolean {
  if (segments.length === 1) return segments[0] === "draftSummary";
  if (segments.length === 2) {
    const [head, second] = segments;
    if (head === "costStrategy") return second === "tradeoff";
    return typeof second === "number" && (
      head === "deadlineNotes" ||
      head === "narrowingOptions" ||
      head === "feeOrStallingSignals" ||
      head === "unresolvedQuestions" ||
      head === "legalPressureNotes"
    );
  }
  if (segments.length === 3) {
    const [head, second, third] = segments;
    if (head === "costStrategy") return second === "rejected" && typeof third === "number";
    if (typeof second !== "number") return false;
    return (head === "feeOptions" && third === "tradeoff") ||
      (head === "enforcementOptions" && third === "label") ||
      (head === "oversightOffices" && third === "name");
  }
  return false;
}

function prrNegotiationRepairIssues(
  json: Record<string, unknown>,
  error: unknown
): readonly ProductionSpecialistRepairIssue[] | undefined {
  const zodIssues = (error as { readonly issues?: unknown } | null)?.issues;
  if (!Array.isArray(zodIssues) || zodIssues.length === 0) return undefined;
  const issues = new Map<string, ProductionSpecialistRepairIssue>();
  for (const issue of zodIssues as readonly { readonly code?: unknown; readonly message?: unknown; readonly path?: unknown }[]) {
    if (issue.code !== "custom" || typeof issue.message !== "string" || !prrAuthorityClaimIssue.test(issue.message) ||
      !Array.isArray(issue.path) || issue.path.length === 0 ||
      !issue.path.every((segment) => typeof segment === "string" || typeof segment === "number")) {
      return undefined;
    }
    const segments = issue.path as readonly (string | number)[];
    if (!isPrrRepairableNarrativePath(segments)) return undefined;
    const previousText = prrRepairableText(prrValueAtPath(json, segments));
    if (previousText === undefined) return undefined;
    const path = segments.join(".");
    issues.set(path, { path, rule: "authority-claim", previousText });
  }
  return issues.size === 0 ? undefined : [...issues.values()];
}

function applyPrrNegotiationRepair(
  first: Extract<PrrNegotiationOutputCheck, { readonly kind: "repairable" }>,
  outputText: string
): PrrNegotiationOutputCheck {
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
    if (!setPrrValueAtPath(merged, path.split("."), text)) return { kind: "invalid" };
    repaired.add(path);
  }
  if (repaired.size !== textPaths.size) return { kind: "invalid" };
  const checked = checkPrrNegotiationOutputValue(merged);
  return checked.kind === "valid" ? checked : { kind: "invalid" };
}

function prrRepairableText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function prrValueAtPath(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const segment of path) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current) !== (typeof segment === "number")) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

function setPrrValueAtPath(target: Record<string, unknown>, path: readonly string[], text: string): boolean {
  let current: unknown = target;
  for (const [index, raw] of path.entries()) {
    const segment: string | number = Array.isArray(current) && /^(?:0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : raw;
    if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) return false;
    const container = current as Record<string | number, unknown>;
    if (index === path.length - 1) {
      if (prrRepairableText(container[segment]) === undefined) return false;
      container[segment] = text;
      return true;
    }
    current = container[segment];
  }
  return false;
}

async function persistPrrRepairPrompt(
  store: SpecialistHandoffManifestStore,
  promptArtifact: PromptArtifactEnvelope
): Promise<void> {
  await assertStoreBindsHash(
    store,
    promptArtifact.manifest.inputArtifactHash as `sha256:${string}`,
    promptArtifactReferenceBytes(promptArtifact),
    "repair prompt artifact"
  );
}

function trustedPrrReferencesAreCurrent(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>
): boolean {
  const trusted = input.jurisdictionRuleRefs;
  if (trusted.length === 0 || new Set(trusted).size !== trusted.length) return false;
  const context = prrResolvedContextStrings(prepared);
  return trusted.every((ref) => context.has(ref));
}

function prrRequestJurisdictionPack(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>
): { readonly name: string; readonly version: string } | undefined {
  let fromReadModel: { readonly name: string; readonly version: string } | undefined;
  for (const pack of prepared.promptArtifact.resolvedContextPacks ?? []) {
    if (pack.ref.contextPackId !== "prr-read-model.v1") continue;
    const payload = prrContextRecord(pack.payload);
    if (payload === undefined) return undefined;
    if (payload.schemaVersion !== undefined && payload.schemaVersion !== "prr-read-model-context.v1") {
      return undefined;
    }
    const scope = prrContextRecord(payload.scope);
    if (scope !== undefined && (scope.kind !== "prr-request" || scope.id !== input.prrRequestId)) {
      return undefined;
    }
    const lifecycle = prrContextRecord(payload.lifecycle);
    const jurisdictionPack = prrContextRecord(lifecycle?.jurisdictionPack);
    if (payload.schemaVersion === "prr-read-model-context.v1" || jurisdictionPack !== undefined) {
      if (
        typeof jurisdictionPack?.name !== "string" || jurisdictionPack.name.length === 0 ||
        typeof jurisdictionPack?.version !== "string" || jurisdictionPack.version.length === 0
      ) {
        return undefined;
      }
      if (
        fromReadModel !== undefined &&
        (fromReadModel.name !== jurisdictionPack.name || fromReadModel.version !== jurisdictionPack.version)
      ) {
        return undefined;
      }
      fromReadModel = { name: jurisdictionPack.name, version: jurisdictionPack.version };
    }
  }
  const fromPreview = input.followUpApprovalPreview?.requestState?.jurisdictionPack;
  if (fromReadModel !== undefined && fromPreview !== undefined) {
    if (fromReadModel.name !== fromPreview.name || fromReadModel.version !== fromPreview.version) {
      return undefined;
    }
    return fromReadModel;
  }
  if (fromReadModel !== undefined) return fromReadModel;
  if (
    fromPreview !== undefined &&
    typeof fromPreview.name === "string" && fromPreview.name.length > 0 &&
    typeof fromPreview.version === "string" && fromPreview.version.length > 0
  ) {
    return { name: fromPreview.name, version: fromPreview.version };
  }
  return undefined;
}

function prrBoundJurisdictionRuleRefs(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>
): ReadonlySet<string> {
  const requestJurisdiction = prrRequestJurisdictionPack(input, prepared);
  if (requestJurisdiction === undefined) return new Set();
  const refs = new Set<string>();
  let matchedPackCount = 0;
  for (const pack of prepared.promptArtifact.resolvedContextPacks ?? []) {
    if (pack.ref.contextPackId !== "jurisdiction-pack-summary.v1") continue;
    const payload = prrContextRecord(pack.payload);
    if (
      payload?.schemaVersion !== "jurisdiction-pack-summary-context.v1" ||
      payload.packName !== requestJurisdiction.name ||
      payload.packVersion !== requestJurisdiction.version
    ) {
      return new Set();
    }
    const scope = prrContextRecord(payload.scope);
    if (scope !== undefined && (scope.kind !== "prr-request" || scope.id !== input.prrRequestId)) {
      return new Set();
    }
    const citedRules = Array.isArray(payload.citedRules) ? payload.citedRules : [];
    matchedPackCount += 1;
    for (const value of citedRules) {
      const rule = prrContextRecord(value);
      if (typeof rule?.id !== "string" || rule.id.length === 0) continue;
      const canonicalRef = `jurisdiction-rule:${requestJurisdiction.name}@${requestJurisdiction.version}:${rule.id}`;
      if (rule.ruleRef !== undefined && rule.ruleRef !== canonicalRef) continue;
      refs.add(canonicalRef);
    }
  }
  return matchedPackCount > 0 ? refs : new Set();
}

function prrCitedRuleRefsAreExact(
  refs: readonly string[],
  allowedRules: ReadonlySet<string>,
  requireNonEmpty: boolean
): boolean {
  return (!requireNonEmpty || refs.length > 0) &&
    new Set(refs).size === refs.length &&
    refs.every((ref) => allowedRules.has(ref));
}

function prrStringArrayField(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function prrRawOutputAllowsRepair(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  resolvedPacks: NonNullable<Awaited<ReturnType<typeof prepareSpecialistRun>>["promptArtifact"]["resolvedContextPacks"]>,
  raw: Record<string, unknown>
): boolean {
  const citedRuleRefs = prrStringArrayField(raw.citedRuleRefs);
  const jurisdictionRefs = prrStringArrayField(raw.jurisdictionRefs);
  const deadlineRefs = prrStringArrayField(raw.deadlineRefs);
  const costStrategy = prrContextRecord(raw.costStrategy);
  const costStrategyCitedRuleRefs = prrStringArrayField(costStrategy?.citedRuleRefs);
  const rawFeeOptions = raw.feeOptions === undefined ? [] : raw.feeOptions;
  if (
    citedRuleRefs === undefined ||
    jurisdictionRefs === undefined ||
    deadlineRefs === undefined ||
    costStrategyCitedRuleRefs === undefined ||
    !Array.isArray(rawFeeOptions)
  ) {
    return false;
  }
  const feeOptionCitedRuleRefs: (readonly string[])[] = [];
  for (const item of rawFeeOptions) {
    const option = prrContextRecord(item);
    const optionRefs = prrStringArrayField(option?.citedRuleRefs);
    if (optionRefs === undefined) return false;
    feeOptionCitedRuleRefs.push(optionRefs);
  }
  const referencesValid = prrNegotiationReferencesAreExact(input, prepared, {
    citedRuleRefs,
    jurisdictionRefs,
    deadlineRefs,
    costStrategy: { citedRuleRefs: costStrategyCitedRuleRefs },
    feeOptions: feeOptionCitedRuleRefs.map((refs) => ({ citedRuleRefs: refs }))
  });
  if (!referencesValid) return false;
  const { passageCitations: _passageCitations, ...advisoryOutput } = raw;
  return !specialistOutputCrossContaminated(jurisdictionPackName(resolvedPacks), advisoryOutput);
}

function prrNegotiationReferencesAreExact(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  output: {
    readonly citedRuleRefs: readonly string[];
    readonly jurisdictionRefs: readonly string[];
    readonly deadlineRefs: readonly string[];
    readonly costStrategy: { readonly citedRuleRefs: readonly string[] };
    readonly feeOptions: readonly { readonly citedRuleRefs: readonly string[] }[];
  }
): boolean {
  const context = prrResolvedContextStrings(prepared);
  const allowedRules = prrBoundJurisdictionRuleRefs(input, prepared);
  const typedDeadlineRefs = prrTypedDeadlineRefs(input, prepared);
  return prrCitedRuleRefsAreExact(output.citedRuleRefs, allowedRules, true) &&
    prrCitedRuleRefsAreExact(output.costStrategy.citedRuleRefs, allowedRules, false) &&
    output.feeOptions.every((option) => prrCitedRuleRefsAreExact(option.citedRuleRefs, allowedRules, false)) &&
    output.jurisdictionRefs.length > 0 &&
    new Set(output.jurisdictionRefs).size === output.jurisdictionRefs.length &&
    output.jurisdictionRefs.every((ref) => context.has(ref)) &&
    output.deadlineRefs.length > 0 &&
    new Set(output.deadlineRefs).size === output.deadlineRefs.length &&
    output.deadlineRefs.every((ref) => typedDeadlineRefs.has(ref));
}

function prrTypedDeadlineRefs(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>
): ReadonlySet<string> {
  const requestJurisdiction = prrRequestJurisdictionPack(input, prepared);
  const refs = new Set<string>();
  for (const pack of prepared.promptArtifact.resolvedContextPacks ?? []) {
    const payload = prrContextRecord(pack.payload);
    if (pack.ref.contextPackId === "jurisdiction-pack-summary.v1" &&
      payload?.schemaVersion === "jurisdiction-pack-summary-context.v1") {
      const packName = payload.packName;
      const packVersion = payload.packVersion;
      const citedRules = Array.isArray(payload.citedRules) ? payload.citedRules : [];
      if (
        requestJurisdiction === undefined ||
        packName !== requestJurisdiction.name ||
        packVersion !== requestJurisdiction.version
      ) {
        continue;
      }
      const scope = prrContextRecord(payload.scope);
      if (scope !== undefined && (scope.kind !== "prr-request" || scope.id !== input.prrRequestId)) {
        continue;
      }
      for (const value of citedRules) {
        const rule = prrContextRecord(value);
        if (rule?.kind !== "deadline" || typeof rule.id !== "string" || rule.id.length === 0) continue;
        const canonicalRef = `jurisdiction-rule:${packName}@${packVersion}:${rule.id}`;
        if (rule.ruleRef !== undefined && rule.ruleRef !== canonicalRef) continue;
        refs.add(canonicalRef);
      }
      continue;
    }
    if (pack.ref.contextPackId === "prr-read-model.v1" &&
      payload?.schemaVersion === "prr-read-model-context.v1") {
      const deadline = prrContextRecord(payload.deadline);
      const requestStream = prrContextRecord(payload.requestStream);
      if (deadline !== undefined &&
        (deadline.source === "estimated" || deadline.source === "confirmed") &&
        typeof requestStream?.streamHeadEventId === "string" &&
        /^evt_[a-zA-Z0-9_-]+$/.test(requestStream.streamHeadEventId)) {
        refs.add(requestStream.streamHeadEventId);
      }
    }
  }
  return refs;
}

function prrContextRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function prrResolvedContextStrings(
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>
): ReadonlySet<string> {
  const values = new Set<string>();
  for (const pack of prepared.promptArtifact.resolvedContextPacks ?? []) {
    collectPrrContextStrings(pack.payload, values);
    for (const ref of pack.ref.provenanceRefs) values.add(ref);
    for (const ref of pack.ref.sourceEventIds ?? []) values.add(ref);
    for (const ref of pack.ref.artifactHashes ?? []) values.add(ref);
  }
  return values;
}

function collectPrrContextStrings(value: unknown, output: Set<string>): void {
  if (typeof value === "string") {
    output.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPrrContextStrings(item, output);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectPrrContextStrings(item, output);
  }
}

async function failedModelOutputResult(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  invocationEventIds: readonly string[]
): Promise<RunPrrNegotiationWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "model-output-invalid",
    message: "PRR negotiation model output did not match the required structured schema.",
    retryable: true,
    allowedActions: ["retry with a provider that returns the approved PRR negotiation schema"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "PRR negotiation could not produce a valid structured draft.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_retry_model`,
      label: "Retry PRR negotiation model output",
      kind: "retry",
      effect: "none"
    }],
    failure: {
      category: "model-output-invalid",
      code: "prr-negotiation-model-output-invalid",
      safeSummary: "Model output failed PRR negotiation schema validation.",
      retryable: true
    }
  });
  return Object.freeze({ handoff, eventIds: Object.freeze([...invocationEventIds, failed.id]) });
}

async function failedDerivativeArtifactResult(
  input: RunPrrNegotiationWorkflowInput,
  prepared: Awaited<ReturnType<typeof prepareSpecialistRun>>,
  invocationEventIds: readonly string[]
): Promise<RunPrrNegotiationWorkflowResult> {
  const failed = await appendSpecialistFailure({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now,
    runId: input.runId,
    category: "external-effect-failed",
    message: "PRR negotiation derivative artifact storage failed before ledger publication.",
    retryable: true,
    allowedActions: ["inspect local derivative artifact storage and retry PRR negotiation"],
    ...(invocationEventIds.at(-1) === undefined ? {} : { causationId: invocationEventIds.at(-1) })
  });
  const handoff = parseLegacySpecialistWorkflowHandoff({
    schemaVersion: "agent-specialist-handoff.v1",
    runType: "prr-negotiation",
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    generatedAt: input.now(),
    status: "failed",
    safeSummary: "PRR negotiation could not publish the local advisory artifact.",
    contextPackRefs: prepared.contextPackRefs,
    promptArtifactHash: prepared.promptArtifact.manifest.inputArtifactHash,
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [{
      actionId: `action_${input.runId}_retry_storage`,
      label: "Retry PRR negotiation after derivative storage is healthy",
      kind: "retry",
      effect: "none"
    }],
    failure: {
      category: "external-effect-failed",
      code: "prr-negotiation-derivative-storage-failed",
      safeSummary: "Derivative artifact storage failed before any specialist step or tool request was recorded.",
      retryable: true
    }
  });
  return Object.freeze({ handoff, eventIds: Object.freeze([...invocationEventIds, failed.id]) });
}

async function requestFollowUpApproval(
  input: RunPrrNegotiationWorkflowInput,
  preflight: PrrNegotiationFollowUpApprovalPreflight,
  citedRuleRefs: readonly string[]
): Promise<{ readonly drafted: KnowledgeEvent; readonly requested: KnowledgeEvent }> {
  const drafted = await appendPrrFollowupDrafted(input, preflight.previewInput, citedRuleRefs);
  const preview = buildFollowUpApprovalPreview(input, preflight, drafted.id);
  const gateway = createAgentToolGateway({ ledger: input.ledger, actor: input.actor, now: input.now });
  const requested = await gateway.requestTool({
    toolRequestId: preflight.toolRequestId,
    residentAgentId: "agent_default",
    taskId: input.taskId,
    runId: input.runId,
    toolId: preview.toolId,
    toolVersion: preview.toolVersion,
    sideEffectClass: preview.sideEffectClass,
    requiredApprovalClass: "external-message-send",
    preview,
    inputArtifactHashes: prrPreviewArtifactHashes(preview)
  });
  return Object.freeze({ drafted, requested });
}

function preflightFollowUpApprovalPreview(
  input: RunPrrNegotiationWorkflowInput,
  toolRequestId: string
): PrrNegotiationFollowUpApprovalPreflight {
  if (input.followUpApprovalPreview === undefined) {
    throw new Error("PRR follow-up approval preview is required before running approval-capable PRR negotiation.");
  }
  const previewInput = normalizeSpecialistJsonValue(
    input.followUpApprovalPreview,
    "PRR follow-up approval preview"
  ) as PrrNegotiationFollowUpApprovalPreviewInput;
  const preflight = buildPrrCorrespondenceApprovalPreview({
    ...previewInput,
    toolRequestId,
    toolId: prrFollowUpExecuteDescriptor.toolId,
    toolVersion: prrFollowUpExecuteDescriptor.toolVersion,
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    prrRequestId: input.prrRequestId,
    correspondenceId: input.correspondenceId,
    messageSourceEventId: previewInput.messageSourceEventId
  });
  return Object.freeze({
    toolRequestId,
    previewInput,
    preflightPreview: preflight
  });
}

function buildFollowUpApprovalPreview(
  input: RunPrrNegotiationWorkflowInput,
  preflight: PrrNegotiationFollowUpApprovalPreflight,
  messageSourceEventId: string
): ReturnType<typeof buildPrrCorrespondenceApprovalPreview> {
  const preview = buildPrrCorrespondenceApprovalPreview({
    ...preflight.previewInput,
    toolRequestId: preflight.toolRequestId,
    toolId: prrFollowUpExecuteDescriptor.toolId,
    toolVersion: prrFollowUpExecuteDescriptor.toolVersion,
    runId: input.runId,
    taskId: input.taskId,
    residentAgentId: "agent_default",
    prrRequestId: input.prrRequestId,
    correspondenceId: input.correspondenceId,
    messageSourceEventId
  });
  assertFollowUpPreviewStillMatchesPreflight(preflight.preflightPreview, preview);
  return preview;
}

function assertFollowUpPreviewStillMatchesPreflight(
  preflight: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>,
  preview: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>
): void {
  if (
    preview.toolId !== preflight.toolId ||
    preview.toolVersion !== preflight.toolVersion ||
    preview.runId !== preflight.runId ||
    preview.taskId !== preflight.taskId ||
    preview.residentAgentId !== preflight.residentAgentId ||
    preview.prrRequestId !== preflight.prrRequestId ||
    preview.correspondenceId !== preflight.correspondenceId ||
    preview.provider !== preflight.provider ||
    preview.subjectHash !== preflight.subjectHash ||
    preview.bodyHash !== preflight.bodyHash ||
    preview.renderedBodyHash !== preflight.renderedBodyHash ||
    preview.providerIdempotencyKey !== preflight.providerIdempotencyKey ||
    !sameOrderedStrings(preview.artifactHashes ?? [], preflight.artifactHashes ?? [])
  ) {
    throw new Error("PRR follow-up approval preview changed after preflight validation.");
  }
}

function prrAdvisoryDomainSourceBindings(preflight: PrrNegotiationFollowUpApprovalPreflight) {
  const preview = preflight.preflightPreview;
  return Object.freeze({
    normalizedInputHash: requiredPreviewHash(preview, "normalizedInputHash"),
    relatedEventIds: Object.freeze([...(preview.relatedEventIds ?? [])]),
    artifactHashes: prrPreviewArtifactHashes(preview),
    provider: requiredPreviewString(preview, "provider"),
    subjectHash: requiredPreviewHash(preview, "subjectHash"),
    bodyHash: requiredPreviewHash(preview, "bodyHash"),
    renderedBodyHash: requiredPreviewHash(preview, "renderedBodyHash"),
    projectionHighWaterMarks: projectionHighWaterMarksFromPreview(preview)
  });
}

function requiredPreviewString(
  preview: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>,
  key: string
): string {
  const value = preview[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`PRR advisory domain source binding missing ${key}.`);
  }
  assertAgentSecretSafeText(value, `PRR advisory domain source binding ${key}`);
  return value;
}

function requiredPreviewHash(
  preview: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>,
  key: string
): `sha256:${string}` {
  const value = requiredPreviewString(preview, key);
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error(`PRR advisory domain source binding has invalid ${key}.`);
  }
  return value as `sha256:${string}`;
}

function projectionHighWaterMarksFromPreview(
  preview: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>
): readonly { readonly projectionName: string; readonly highWaterMark: number }[] {
  const value = preview.projectionHighWaterMarks;
  if (!Array.isArray(value)) {
    throw new Error("PRR advisory domain source binding missing projection high-water marks.");
  }
  return Object.freeze(value.map((candidate) => {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("PRR advisory domain source binding has invalid projection high-water mark.");
    }
    const projectionName = (candidate as { readonly projectionName?: unknown }).projectionName;
    const highWaterMark = (candidate as { readonly highWaterMark?: unknown }).highWaterMark;
    if (
      typeof projectionName !== "string" ||
      typeof highWaterMark !== "number" ||
      !Number.isSafeInteger(highWaterMark) ||
      highWaterMark < 0
    ) {
      throw new Error("PRR advisory domain source binding has invalid projection high-water mark.");
    }
    assertAgentSecretSafeText(projectionName, "PRR advisory projection high-water mark name");
    return Object.freeze({ projectionName, highWaterMark });
  }));
}

function prrPreviewArtifactHashes(preview: ReturnType<typeof buildPrrCorrespondenceApprovalPreview>): readonly `sha256:${string}`[] {
  const hashes = (preview.artifactHashes ?? []).map((hash) => {
    if (typeof hash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(hash)) {
      throw new Error("PRR follow-up approval preview contains an invalid artifact hash.");
    }
    return hash as `sha256:${string}`;
  });
  return Object.freeze([...new Set(hashes)]);
}

function sameOrderedStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

async function appendPrrFollowupDrafted(
  input: RunPrrNegotiationWorkflowInput,
  previewInput: PrrNegotiationFollowUpApprovalPreviewInput,
  citedRuleRefs: readonly string[]
): Promise<KnowledgeEvent> {
  const event: AppendableKnowledgeEvent<"prr.followup.drafted"> = {
    type: "prr.followup.drafted",
    version: 1,
    streamId: input.prrRequestId,
    context: {
      actor: input.actor,
      occurredAt: input.now(),
      causationId: previewInput.requestState.initialSentEventId ?? previewInput.requestState.requestCreatedEventId,
      correlationId: `corr_${input.runId}_prr_followup_drafted`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", prr: "0.1.0", agent: "0.1.0" }
    },
    payload: {
      prrRequestId: input.prrRequestId,
      correspondenceId: input.correspondenceId,
      subject: previewInput.message.subject,
      bodyHash: previewInput.message.renderedBodyHash,
      citedRules: citedRulesForDraft(previewInput, citedRuleRefs)
    }
  };
  return await input.ledger.append(event);
}

function citedRulesForDraft(
  previewInput: PrrNegotiationFollowUpApprovalPreviewInput,
  citedRuleRefs: readonly string[]
) {
  const projectedRules = previewInput.requestState.legalEscalation?.citedRules
    ?? previewInput.requestState.activeDeadline?.citedRules
    ?? [];
  if (projectedRules.length > 0) {
    return projectedRules.map((rule) => ({ ...rule, jurisdictionPack: { ...rule.jurisdictionPack } }));
  }
  return citedRuleRefs.map((ref) => ({
    jurisdictionPack: { ...previewInput.requestState.jurisdictionPack },
    label: ref,
    citation: ref
  }));
}
