import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import type { ActorRef, AppendableKnowledgeEvent, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { isConcurrencyConflict, type EventLedger } from "../../ontology/src/event-ledger.js";
import {
  rebuildProviderByteTransferCurrentPreview,
  type RebuildProviderByteTransferCurrentPreviewInput
} from "./adapters/provider-byte-transfer.js";
import {
  assertPromptArtifactCanTransferToRemoteProvider,
  promptArtifactAuditMetadata,
  type PromptArtifactEnvelope
} from "./prompt-artifacts.js";
import { buildAgentProjection } from "./projection.js";
import type { CredentialReference } from "./provider.js";
import {
  providerReadinessDtoSchema,
  providerSetupCardSchema,
  type ProviderReadinessDto,
  type ProviderSetupCard
} from "./provider-readiness.js";
import type { InvokeAgentModelInput, InvokeAgentModelResult } from "./runtime.js";
import type { AgentRuntimeResult } from "./runtime-types.js";
import {
  assertResolvedContextPacksForExecution,
  type ContextPackRef,
  type ContextPackRegistry,
  type ResolvedContextPack
} from "./context-packs.js";
import type { AgentFailureCategory } from "./projection-types.js";
import type { AgentApprovedToolPreviewResult } from "./scheduler-types.js";
import { specialistWorkflowDescriptorFor, type SpecialistWorkflowDescriptor } from "./specialist-workflows.js";
import { approvedAgentSpecialistRunTypes, type AgentSpecialistRunType } from "./specialists.js";
import {
  deriveProductionSpecialistRepairPrompt,
  evaluateProductionContextRequirements,
  productionSpecialistPromptRegistrationFor,
  productionSpecialistPromptRegistrations,
  type ProductionRunScope,
  type ProductionSpecialistPromptRegistration,
  type ProductionSpecialistRepairIssue
} from "./production-specialist-prompts.js";
import {
  consumeMountedProductionPromptReadbackWitness,
  type MountedProductionPromptReadbackWitness
} from "./production-prompt-readback.js";
import { mintProductionSpecialistInvocationProof } from "./production-specialist-invocation-proof.js";
import { hashAgentToolPreview } from "./tool-gateway.js";
import {
  buildAuthorityBoundSpecialistHandoffManifest,
  buildSpecialistHandoffManifest,
  canonicalSpecialistHandoffMaterialBytes,
  canonicalSpecialistHandoffJson,
  computeSpecialistHandoffId,
  hashSpecialistHandoffManifest,
  hashSpecialistHandoffMaterial,
  parseAuthorityBoundSpecialistHandoffManifest,
  parseSpecialistHandoffMaterial,
  verifyAuthorityBoundSpecialistHandoffManifest,
  verifySpecialistHandoffManifest,
  type AuthorityBoundSpecialistHandoffManifest,
  type SpecialistHandoffManifest,
  type SpecialistHandoffMaterial
} from "./specialist-handoff-manifest.js";
import {
  consumeMountedSpecialistHandoffAuthorityWitness,
  type HandoffAuthorityBinding,
  type MountedSpecialistHandoffAuthorityWitness
} from "./specialist-handoff-authority.js";
import { buildTaskAttemptId, taskOrchestrationStreamId } from "./task-orchestrator-events.js";
import {
  authoritativeFinalOutputStepSchemaId as authoritativeProjectedFinalOutputStepSchemaId,
  buildSpecialistHandoffProjection,
  type SpecialistHandoffReadback
} from "./specialist-handoff-projection.js";
import type {
  SpecialistWorkflowHandoffDto
} from "./specialist-handoffs.js";

const agentCoreVersion = "0.1.0";
const agentPackVersions = { core: "0.1.0", agent: "0.1.0" } as const;
const unsafeJsonObjectKeys = new Set(["__proto__", "constructor", "prototype"]);

type MountedHandoffTaskLifecycle = {
  readonly taskId: string;
  readonly attemptId: string;
  readonly runId: string;
  readonly runType: AgentSpecialistRunType;
  readonly retryGeneration: number;
};

export interface SpecialistRunnerModelInvoker {
  invokeModel(command: InvokeAgentModelInput): Promise<AgentRuntimeResult<InvokeAgentModelResult>>;
}

export type SpecialistRunnerProviderReadiness =
  | ProviderReadinessDto
  | { readonly cards: readonly ProviderSetupCard[] };

export interface SpecialistRunnerProviderTransferApprovalProof {
  readonly currentPreviewInput: RebuildProviderByteTransferCurrentPreviewInput;
  readonly approvedPreviewHash: `sha256:${string}`;
  /** Present only after the human-approved v1 artifact has been bound into v2. */
  readonly approvedPromptArtifact?: PromptArtifactEnvelope;
}

export interface Task133V2TransferAuthorityBlocked {
  readonly schemaVersion: "agent-task133-v2-transfer-boundary.v1";
  readonly status: "blocked";
  readonly code: "authority-resolution-required";
  readonly boundPromptArtifactHash: `sha256:${string}`;
  readonly sourceApprovedPromptArtifactHash: `sha256:${string}`;
}

export interface AssertSelectedSpecialistProviderByteTransferApprovalInput {
  readonly ledger: EventLedger;
  readonly runId: string;
  readonly taskId: string;
  readonly providerId: string;
  readonly modelFamily: string;
  readonly credentialRef: CredentialReference;
  readonly providerReadiness: SpecialistRunnerProviderReadiness;
  readonly providerTransferApproval: SpecialistRunnerProviderTransferApprovalProof;
  readonly promptArtifact: PromptArtifactEnvelope;
  readonly rebuildCurrentPreview?: ((
    input: RebuildProviderByteTransferCurrentPreviewInput
  ) => Promise<AgentApprovedToolPreviewResult>) | undefined;
}

export interface SpecialistDerivativeArtifactStore {
  put(content: Buffer): Promise<{
    readonly contentHash: `sha256:${string}`;
    readonly sizeBytes: number;
  }>;
}

export interface SpecialistHandoffManifestStore {
  put(content: Buffer): Promise<{ readonly contentHash: `sha256:${string}`; readonly sizeBytes: number }>;
  get(contentHash: `sha256:${string}`): Promise<Buffer>;
  verifyArtifacts?(contentHashes: readonly `sha256:${string}`[]): Promise<void>;
}

export interface AppendSpecialistFinalOutputStepInput {
  readonly ledger: EventLedger;
  readonly materialStore: SpecialistHandoffManifestStore;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly runId: string;
  readonly taskId?: string;
  readonly handoffMaterial: SpecialistHandoffMaterial;
}

export interface RecordSpecialistHandoffInput {
  readonly ledger: EventLedger;
  readonly manifestStore: SpecialistHandoffManifestStore;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly runId: string;
  readonly taskId?: string;
}

interface ResolvedRecordSpecialistHandoffInput extends RecordSpecialistHandoffInput {
  readonly runType: AgentSpecialistRunType;
  readonly material: SpecialistHandoffMaterial;
  readonly handoffRevision: number;
}

export interface RecordSpecialistHandoffResult {
  readonly manifest: SpecialistHandoffManifest;
  readonly handoff: SpecialistWorkflowHandoffDto;
  readonly prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">;
  readonly recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">;
  readonly manifestStore: SpecialistHandoffManifestStore;
}

export interface RecordAuthorityBoundSpecialistHandoffInput extends RecordSpecialistHandoffInput {
  readonly handoffAuthorityWitness: MountedSpecialistHandoffAuthorityWitness;
}

export interface RecordAuthorityBoundSpecialistHandoffResult {
  readonly manifest: AuthorityBoundSpecialistHandoffManifest;
  readonly handoff: SpecialistWorkflowHandoffDto;
  readonly prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">;
  readonly recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">;
  readonly terminal: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">;
  readonly taskStatus: KnowledgeEventOf<"agent.task.status.changed">;
  readonly readback: SpecialistHandoffReadback;
  readonly manifestStore: SpecialistHandoffManifestStore;
  readonly authorityBinding: HandoffAuthorityBinding;
}

export interface RecoverAuthorityBoundSpecialistHandoffTerminalSuffixInput {
  readonly ledger: EventLedger;
  readonly manifestStore: SpecialistHandoffManifestStore;
  readonly actor: ActorRef;
  readonly taskId: string;
  readonly runId: string;
  readonly handoffAuthorityWitness: MountedSpecialistHandoffAuthorityWitness;
}

export interface RecoverAuthorityBoundSpecialistHandoffTerminalSuffixResult {
  readonly terminal: KnowledgeEventOf<"agent.specialist-run.completed">;
  readonly orchestration: KnowledgeEventOf<"agent.task.orchestration.completed">;
  readonly taskStatus: KnowledgeEventOf<"agent.task.status.changed">;
  readonly readback: SpecialistHandoffReadback;
}

export interface FinalizeSpecialistRunAfterHandoffInput {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly recorded: RecordSpecialistHandoffResult;
  readonly appendTaskStatus?: false;
}

export interface FinalizeSpecialistRunAfterHandoffResult {
  readonly terminal: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">;
  readonly taskStatus?: KnowledgeEventOf<"agent.task.status.changed">;
}

export interface SpecialistMountedDerivativeBlobStore {
  put(content: Buffer): Promise<{
    readonly contentHash: `sha256:${string}`;
    readonly sizeBytes: number;
    readonly path: string;
  }>;
}

export interface StoredSpecialistDerivativeArtifact {
  readonly artifactHash: `sha256:${string}`;
  readonly sizeBytes: number;
}

export interface SpecialistRunnerBaseInput {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly contextPacks: ContextPackRegistry;
  readonly scope?: ProductionRunScope;
  readonly productionPromptRegistrations?: readonly ProductionSpecialistPromptRegistration[];
  readonly runId: string;
  readonly taskId: string;
  readonly providerId: string;
  readonly modelFamily: string;
  readonly credentialRef: CredentialReference;
  /** Resident runtime configured with the selected provider, e.g. Nous Portal. */
  readonly runtime: SpecialistRunnerModelInvoker;
  readonly providerReadiness: SpecialistRunnerProviderReadiness;
  readonly providerTransferApproval?: SpecialistRunnerProviderTransferApprovalProof;
  /** Cloud specialist sends without a per-send approval; the runtime's requested-invocation event is the audit record. */
  readonly cloudModelTransfer?: "audited";
  /** Internal mounted-store authority; public prompt objects are inert here. */
  readonly mountedPromptReadbackWitness?: MountedProductionPromptReadbackWitness | undefined;
  readonly promptArtifact?: PromptArtifactEnvelope;
  readonly derivativeStore?: SpecialistDerivativeArtifactStore | undefined;
}

export interface PreparedSpecialistRun {
  readonly descriptor: SpecialistWorkflowDescriptor;
  readonly contextPackRefs: readonly ContextPackRef[];
  readonly promptArtifact: PromptArtifactEnvelope;
}

interface PreparedSpecialistRunBinding {
  readonly input: SpecialistRunnerBaseInput;
  readonly runType: Exclude<AgentSpecialistRunType, "ontology-bootstrap">;
  readonly generatedAt: string;
  readonly revalidateMountedReadback: () => Promise<void>;
}

interface CurrentProductionSpecialistRun {
  readonly descriptor: SpecialistWorkflowDescriptor;
  readonly contextPackRefs: readonly ContextPackRef[];
  readonly workspaceId: string;
  readonly renderInput: {
    readonly runType: Exclude<AgentSpecialistRunType, "ontology-bootstrap">;
    readonly runId: string;
    readonly taskId: string;
    readonly scope: ProductionRunScope;
    readonly scopeApplicabilityHash: `sha256:${string}`;
    readonly resolvedContextPacks: ReturnType<typeof assertResolvedContextPacksForExecution>;
  };
}

const preparedSpecialistRunBindings = new WeakMap<PreparedSpecialistRun, PreparedSpecialistRunBinding>();

/**
 * Validates a post-approval v2 envelope against the immutable, human-approved
 * v1 source. This is assertion-only and performs no provider, ledger, store,
 * handoff, or terminal work.
 */
export function assertApprovedV1ToV2ArtifactInvariants(
  input: {
    readonly approvedV1: PromptArtifactEnvelope;
    readonly candidateV2: PromptArtifactEnvelope;
  }
): void {
  const approved = promptArtifactAuditMetadata(input.approvedV1);
  const bound = promptArtifactAuditMetadata(input.candidateV2);
  const source = approved.production;
  const binding = bound.production;
  if (source?.schemaVersion !== "agent-production-prompt-binding.v1") {
    throw new Error("Production v2 binding requires an exact approved v1 prompt artifact.");
  }
  if (binding?.schemaVersion !== "agent-production-prompt-binding.v2") {
    throw new Error("Production prompt binding is not a strict v2 artifact.");
  }
  if (
    binding.sourceApprovedPromptArtifactHash !== approved.inputArtifactHash ||
    input.candidateV2.text !== input.approvedV1.text ||
    binding.renderedPromptHash !== source.renderedPromptHash ||
    bound.runType !== approved.runType ||
    bound.promptTemplateId !== approved.promptTemplateId ||
    bound.promptTemplateVersion !== approved.promptTemplateVersion ||
    bound.safetyClass !== approved.safetyClass ||
    bound.transferApprovalClass !== approved.transferApprovalClass ||
    JSON.stringify(bound.contextPackRefs) !== JSON.stringify(approved.contextPackRefs) ||
    JSON.stringify(binding.evaluatedContextRequirements) !== JSON.stringify(source.evaluatedContextRequirements) ||
    JSON.stringify(binding.resolvedPayloadAudits) !== JSON.stringify(source.resolvedPayloadAudits)
  ) {
    throw new Error("Production v2 binding does not preserve the exact approved v1 bytes and context.");
  }
}

export function blockV2ProviderTransferUntilFactoryAuthority(
  input: {
    readonly approvedV1: PromptArtifactEnvelope;
    readonly candidateV2: PromptArtifactEnvelope;
  }
): Task133V2TransferAuthorityBlocked {
  assertApprovedV1ToV2ArtifactInvariants(input);
  const boundPromptArtifactHash = requireTask133CanonicalContentHash(
    input.candidateV2.manifest.inputArtifactHash,
    "bound prompt artifact"
  );
  const sourceApprovedPromptArtifactHash = requireTask133CanonicalContentHash(
    input.approvedV1.manifest.inputArtifactHash,
    "source approved prompt artifact"
  );
  return Object.freeze({
    schemaVersion: "agent-task133-v2-transfer-boundary.v1",
    status: "blocked",
    code: "authority-resolution-required",
    boundPromptArtifactHash,
    sourceApprovedPromptArtifactHash
  });
}

function requireTask133CanonicalContentHash(value: string, label: string): `sha256:${string}` {
  if (!isTask133CanonicalContentHash(value)) {
    throw new Error(`Task133 ${label} hash is not a canonical SHA-256 content hash.`);
  }
  return value;
}

function isTask133CanonicalContentHash(value: string): value is `sha256:${string}` {
  return /^sha256:[a-f0-9]{64}$/.test(value);
}

export async function prepareSpecialistRun(
  input: SpecialistRunnerBaseInput,
  runType: Exclude<AgentSpecialistRunType, "ontology-bootstrap">
): Promise<PreparedSpecialistRun> {
  const witness = input.mountedPromptReadbackWitness;
  if (witness === undefined) {
    throw new Error("A current mounted production prompt readback witness is required before specialist preparation.");
  }
  const current = await currentProductionSpecialistRun(input, runType);
  // A direct envelope cannot enter this boundary. Missing authority rejected
  // above performs no ledger/provider work; a present witness is consumed only
  // after exact current task/run/context facts are available for comparison.
  const consumed = await consumeMountedProductionPromptReadbackWitness(witness, {
    workspaceId: current.workspaceId,
    taskId: current.renderInput.taskId,
    runId: current.renderInput.runId,
    runType: current.renderInput.runType,
    scopeApplicabilityHash: current.renderInput.scopeApplicabilityHash,
    contextPackRefs: current.contextPackRefs
  });
  const promptArtifact = assertMountedReadbackPromptMatchesCurrent(consumed.envelope, current, consumed.generatedAt);
  const prepared = Object.freeze({
    descriptor: current.descriptor,
    contextPackRefs: Object.freeze(current.contextPackRefs),
    promptArtifact
  });
  preparedSpecialistRunBindings.set(prepared, Object.freeze({
    input,
    runType,
    generatedAt: consumed.generatedAt,
    revalidateMountedReadback: consumed.revalidateCurrent
  }));
  return prepared;
}

async function currentProductionSpecialistRun(
  input: SpecialistRunnerBaseInput,
  runType: Exclude<AgentSpecialistRunType, "ontology-bootstrap">
): Promise<CurrentProductionSpecialistRun> {
  const descriptor = specialistWorkflowDescriptorFor(runType);
  const registration = productionRegistrationFor(input, runType, descriptor);
  const projection = buildAgentProjection(await input.ledger.readAll());
  const run = projection.runs.get(input.runId);
  if (run === undefined || run.runType !== runType || run.residentAgentId !== "agent_default") {
    throw new Error("Specialist workflow requires a matching agent_default run.");
  }
  if (run.taskId !== input.taskId) {
    throw new Error("Specialist workflow task does not match the target run.");
  }
  const workspaceId = projection.identity?.workspaceId;
  if (workspaceId === undefined) {
    throw new Error("Specialist workflow requires a current mounted resident workspace identity.");
  }

  const scope: ProductionRunScope = input.scope ?? Object.freeze({ kind: "task", refs: Object.freeze([input.taskId]) });
  const applicableRequirements = registration.contextRequirements.filter((requirement) =>
    requirement.requirementMode === "always" || scope.associatedPrrRequestId !== undefined
  );
  const resolvedContextPacks = await Promise.all(
    applicableRequirements.map(async (requirement) => await input.contextPacks.buildResolved(requirement.contextPackId))
  );
  const contextPackRefs = resolvedContextPacks.map((resolved) => resolved.ref);
  const verifiedResolvedContextPacks = assertResolvedContextPacksForExecution(contextPackRefs, resolvedContextPacks);
  const evaluated = evaluateProductionContextRequirements({
    runType,
    taskId: input.taskId,
    scope,
    resolvedContextPacks: verifiedResolvedContextPacks
  });
  const renderInput = {
    runType,
    runId: input.runId,
    taskId: input.taskId,
    scope,
    scopeApplicabilityHash: evaluated.scopeApplicabilityHash,
    resolvedContextPacks: verifiedResolvedContextPacks
  };
  return Object.freeze({ descriptor, contextPackRefs: Object.freeze(contextPackRefs), workspaceId, renderInput });
}

/**
 * This is deliberately verification-only: it never calls a renderer. The
 * witness registrar already reparsed canonical bytes; this checks the current
 * run's immutable facts against that exact V1 payload before any provider use.
 */
function assertMountedReadbackPromptMatchesCurrent(
  artifact: PromptArtifactEnvelope,
  current: CurrentProductionSpecialistRun,
  authoritativeGeneratedAt: string
): PromptArtifactEnvelope {
  const metadata = promptArtifactAuditMetadata(artifact);
  const production = metadata.production;
  const registration = productionSpecialistPromptRegistrationFor(current.renderInput.runType);
  if (production?.schemaVersion !== "agent-production-prompt-binding.v1") {
    throw new Error("Mounted prompt readback must contain an exact production v1 artifact.");
  }
  if (
    metadata.inputArtifactHash !== artifact.manifest.inputArtifactHash ||
    metadata.runType !== current.renderInput.runType ||
    metadata.promptTemplateId !== registration.promptTemplateId ||
    metadata.promptTemplateVersion !== registration.promptTemplateVersion ||
    artifact.manifest.generatedAt !== authoritativeGeneratedAt ||
    production.rendererId !== registration.rendererId ||
    production.rendererVersion !== registration.rendererVersion ||
    production.rendererHash !== registration.rendererHash ||
    production.providerOutputSchemaId !== registration.providerOutputSchemaId ||
    production.providerOutputSchemaVersion !== registration.providerOutputSchemaVersion ||
    production.handoffSchemaId !== registration.handoffSchemaId ||
    production.handoffSchemaVersion !== registration.handoffSchemaVersion ||
    production.scopeApplicabilityHash !== current.renderInput.scopeApplicabilityHash ||
    JSON.stringify(metadata.contextPackRefs) !== JSON.stringify(current.contextPackRefs)
  ) {
    throw new Error("Mounted prompt readback does not match the current task, run, or context tuple.");
  }
  return artifact;
}

export async function invokeSpecialistModel(
  input: SpecialistRunnerBaseInput,
  prepared: PreparedSpecialistRun,
  invocationId: string
): Promise<{
  readonly outputText: string;
  readonly outputArtifactHash: `sha256:${string}`;
  readonly eventIds: readonly string[];
}> {
  return await invokePreparedSpecialistPrompt(input, prepared, invocationId, () => prepared.promptArtifact);
}

/**
 * Sends one repair turn for an investigation planner run. The repair prompt is
 * derived from the prepared, renderer-verified prompt and its exact context
 * packs, so it carries the same model-input exclusions. The runtime records the
 * requested-invocation audit event before any provider call. The caller must
 * persist the returned prompt bytes before the send through beforeSend.
 */
export async function invokeSpecialistModelRepairTurn(
  input: SpecialistRunnerBaseInput,
  prepared: PreparedSpecialistRun,
  invocationId: string,
  issues: readonly ProductionSpecialistRepairIssue[],
  beforeSend: (promptArtifact: PromptArtifactEnvelope) => Promise<void>,
  sourcePromptArtifact?: PromptArtifactEnvelope
): Promise<{
  readonly outputText: string;
  readonly outputArtifactHash: `sha256:${string}`;
  readonly eventIds: readonly string[];
  readonly promptArtifact: PromptArtifactEnvelope;
}> {
  const promptArtifact = deriveProductionSpecialistRepairPrompt({
    source: sourcePromptArtifact ?? prepared.promptArtifact,
    issues
  });
  await beforeSend(promptArtifact);
  const result = await invokePreparedSpecialistPrompt(input, prepared, invocationId, () => promptArtifact);
  return Object.freeze({ ...result, promptArtifact });
}

export async function invokeSpecialistModelDerivedTurn(
  input: SpecialistRunnerBaseInput,
  prepared: PreparedSpecialistRun,
  invocationId: string,
  promptArtifact: PromptArtifactEnvelope,
  beforeSend: (promptArtifact: PromptArtifactEnvelope) => Promise<void>
): Promise<{
  readonly outputText: string;
  readonly outputArtifactHash: `sha256:${string}`;
  readonly eventIds: readonly string[];
  readonly promptArtifact: PromptArtifactEnvelope;
}> {
  await beforeSend(promptArtifact);
  const result = await invokePreparedSpecialistPrompt(input, prepared, invocationId, () => promptArtifact);
  return Object.freeze({ ...result, promptArtifact });
}

async function invokePreparedSpecialistPrompt(
  input: SpecialistRunnerBaseInput,
  prepared: PreparedSpecialistRun,
  invocationId: string,
  promptFor: () => PromptArtifactEnvelope
): Promise<{
  readonly outputText: string;
  readonly outputArtifactHash: `sha256:${string}`;
  readonly eventIds: readonly string[];
}> {
  const binding = preparedSpecialistRunBindings.get(prepared);
  if (binding === undefined || binding.input !== input) {
    throw new Error("Prepared specialist run does not belong to the current invocation input.");
  }
  await binding.revalidateMountedReadback();
  const current = await currentProductionSpecialistRun(input, binding.runType);
  await binding.revalidateMountedReadback();
  assertMountedReadbackPromptMatchesCurrent(prepared.promptArtifact, current, binding.generatedAt);
  const promptArtifact = promptFor();
  await binding.revalidateMountedReadback();
  const transferAuthorization = await assertProviderReadinessAllowsInvocation(input, promptArtifact, binding.runType);
  await binding.revalidateMountedReadback();
  const productionInvocationProof = mintProductionSpecialistInvocationProof({
    runId: input.runId,
    taskId: input.taskId,
    providerId: input.providerId,
    modelFamily: input.modelFamily,
    credentialRefId: input.credentialRef.credentialRefId,
    inputArtifactHash: promptArtifact.manifest.inputArtifactHash,
    promptArtifact
  });
  const result = await input.runtime.invokeModel({
    invocationId,
    runId: input.runId,
    providerId: input.providerId,
    modelFamily: input.modelFamily,
    inputArtifactHash: promptArtifact.manifest.inputArtifactHash,
    safetyClass: promptArtifact.manifest.safetyClass,
    credentialRef: input.credentialRef,
    promptArtifact,
    productionInvocationProof,
    returnOutputText: true,
    ...(transferAuthorization === undefined ? {} : { transferAuthorization })
  });
  await binding.revalidateMountedReadback();
  if (!result.ok || result.outputText === undefined) {
    throw new Error("Configured provider invocation failed safely.");
  }
  return Object.freeze({
    outputText: result.outputText,
    outputArtifactHash: result.outputArtifactHash as `sha256:${string}`,
    eventIds: Object.freeze([...result.eventIds])
  });
}

/**
 * Rechecks a selected remote specialist invocation's existing approval proof.
 * This is assertion-only: it grants no invocation authority and never calls a provider.
 */
export async function assertSelectedSpecialistProviderByteTransferApproval(
  input: AssertSelectedSpecialistProviderByteTransferApprovalInput
): Promise<Task133V2TransferAuthorityBlocked | undefined> {
  const promptArtifact = input.promptArtifact;
  const production = promptArtifact.manifest.production;
  const proof = input.providerTransferApproval;
  if (production?.schemaVersion === "agent-production-prompt-binding.v2") {
    if (
      proof.approvedPromptArtifact === undefined
    ) {
      throw new Error("Production v2 binding requires the exact approved v1 artifact.");
    }
    return blockV2ProviderTransferUntilFactoryAuthority({
      approvedV1: proof.approvedPromptArtifact,
      candidateV2: promptArtifact
    });
  } else {
    assertPromptArtifactCanTransferToRemoteProvider(promptArtifact);
  }
  const card = providerReadinessCards(input.providerReadiness).find((candidate) => candidate.providerId === input.providerId);
  if (card === undefined) {
    throw new Error("Selected provider readiness is unavailable for specialist invocation.");
  }
  if (
    card.state === "requires-byte-transfer-approval" &&
    card.requiredApprovalClass === "provider-byte-transfer" &&
    card.credentialHealth === "local-binding-healthy" &&
    promptArtifact.manifest.safetyClass === "provider-approved" &&
    promptArtifact.manifest.transferApprovalClass === "provider-byte-transfer"
  ) {
    await assertProviderByteTransferApproved(input, card, promptArtifact);
    return undefined;
  }
  throw new Error("Selected provider readiness is not ready for provider byte-transfer approval.");
}

const auditedCloudRunTypes: ReadonlySet<Exclude<AgentSpecialistRunType, "ontology-bootstrap">> = new Set([
  "investigation-planner",
  "prr-negotiation",
  "contradiction-finder",
  "timeline-builder",
  "report-builder"
]);

async function assertProviderReadinessAllowsInvocation(
  input: SpecialistRunnerBaseInput,
  promptArtifact: PromptArtifactEnvelope,
  runType: Exclude<AgentSpecialistRunType, "ontology-bootstrap">
): Promise<"policy-authorized" | undefined> {
  const card = providerReadinessCards(input.providerReadiness).find((candidate) => candidate.providerId === input.providerId);
  if (card === undefined) {
    throw new Error("Selected provider readiness is unavailable for specialist invocation.");
  }
  if (card.state === "ready" || card.state === "works-locally") {
    return undefined;
  }
  if (
    card.state !== "requires-byte-transfer-approval" ||
    card.requiredApprovalClass !== "provider-byte-transfer" ||
    card.credentialHealth !== "local-binding-healthy" ||
    promptArtifact.manifest.safetyClass !== "provider-approved" ||
    promptArtifact.manifest.transferApprovalClass !== "provider-byte-transfer"
  ) {
    throw new Error("Selected provider readiness is not ready for specialist invocation.");
  }
  if (input.providerTransferApproval === undefined) {
    if (
      input.cloudModelTransfer === "audited" &&
      auditedCloudRunTypes.has(runType) &&
      promptArtifact.manifest.production?.schemaVersion === "agent-production-prompt-binding.v1"
    ) {
      assertPromptArtifactCanTransferToRemoteProvider(promptArtifact);
      return "policy-authorized";
    }
    throw new Error("Provider byte-transfer approval is required before remote specialist invocation.");
  }
  const approval = await assertSelectedSpecialistProviderByteTransferApproval({
    ledger: input.ledger,
    runId: input.runId,
    taskId: input.taskId,
    providerId: input.providerId,
    modelFamily: input.modelFamily,
    credentialRef: input.credentialRef,
    providerReadiness: input.providerReadiness,
    providerTransferApproval: input.providerTransferApproval,
    promptArtifact
  });
  if (approval?.status === "blocked") {
    throw new Error("Production v2 provider transfer requires factory authority resolution.");
  }
  return undefined;
}

async function assertProviderByteTransferApproved(
  input: AssertSelectedSpecialistProviderByteTransferApprovalInput,
  currentCard: ProviderSetupCard,
  promptArtifact: PromptArtifactEnvelope
): Promise<void> {
  const proof = input.providerTransferApproval;
  if (proof === undefined) {
    throw new Error("Provider byte-transfer approval is required before remote specialist invocation.");
  }
  const promptAudit = promptArtifact.manifest.production?.schemaVersion === "agent-production-prompt-binding.v2"
    ? promptArtifactAuditMetadata(proof.approvedPromptArtifact!)
    : promptArtifactAuditMetadata(promptArtifact);
  const current = await (input.rebuildCurrentPreview ?? rebuildProviderByteTransferCurrentPreview)(proof.currentPreviewInput);
  if (current.activeLocks.length > 0) {
    throw new Error("Provider byte-transfer approval proof includes active locks.");
  }
  const preview = current.preview as Record<string, unknown>;
  const previewModelFamily = previewModelFamilyFor(preview);
  const approvedProviderCapability = proof.currentPreviewInput.approvedProviderCapability;
  const previewHash = hashAgentToolPreview(current.preview);
  if (previewHash !== proof.approvedPreviewHash) {
    throw new Error("Provider byte-transfer approval preview hash does not match the current preview.");
  }
  if (
    preview.runId !== input.runId ||
    preview.taskId !== input.taskId ||
    preview.residentAgentId !== "agent_default" ||
    preview.providerId !== input.providerId ||
    (previewModelFamily !== undefined && previewModelFamily !== input.modelFamily) ||
    approvedProviderCapability.providerId !== input.providerId ||
    !approvedProviderCapability.modelFamilies.includes(input.modelFamily) ||
    proof.currentPreviewInput.credentialRefId !== input.credentialRef.credentialRefId ||
    proof.currentPreviewInput.approvedProviderReadiness.providerId !== currentCard.providerId ||
    proof.currentPreviewInput.approvedProviderReadiness.credentialRefId !== currentCard.credentialRefId ||
    proof.currentPreviewInput.approvedProviderReadiness.state !== currentCard.state ||
    proof.currentPreviewInput.approvedProviderReadiness.requiredApprovalClass !== currentCard.requiredApprovalClass ||
    proof.currentPreviewInput.approvedProviderReadiness.credentialHealth !== currentCard.credentialHealth ||
    proof.currentPreviewInput.approvedPromptArtifact.inputArtifactHash !== promptAudit.inputArtifactHash ||
    proof.currentPreviewInput.approvedPromptArtifact.safetyClass !== promptAudit.safetyClass ||
    proof.currentPreviewInput.approvedPromptArtifact.transferApprovalClass !== promptAudit.transferApprovalClass
  ) {
    throw new Error("Provider byte-transfer approval proof does not match the selected specialist invocation.");
  }

  const toolEvents = await input.ledger.readStream(`agent_tool_request_${proof.currentPreviewInput.toolRequestId}`);
  const requested = toolEvents.find((event): event is Extract<KnowledgeEvent, { type: "agent.tool.requested" }> =>
    event.type === "agent.tool.requested"
  );
  if (
    requested === undefined ||
    requested.payload.runId !== input.runId ||
    requested.payload.toolId !== preview.toolId ||
    requested.payload.toolVersion !== preview.toolVersion ||
    requested.payload.requiredApprovalClass !== "provider-byte-transfer" ||
    requested.payload.previewHash !== proof.approvedPreviewHash ||
    !sameOrderedStrings(requested.payload.sourceEventIds ?? [], current.sourceEventIds) ||
    !sameOrderedStrings(requested.payload.inputArtifactHashes ?? [], current.inputArtifactHashes)
  ) {
    throw new Error("Provider byte-transfer tool request is missing or stale.");
  }

  const approved = toolEvents.findLast((event): event is Extract<KnowledgeEvent, { type: "agent.tool.approved" }> =>
    event.type === "agent.tool.approved"
  );
  const latest = toolEvents.at(-1);
  if (
    approved === undefined ||
    latest?.type !== "agent.tool.approved" ||
    approved.context.actor.kind !== "human" ||
    approved.context.actor.id !== approved.payload.approvedBy ||
    approved.context.causationId !== requested.id ||
    approved.context.actor.id === requested.payload.requestedBy ||
    approved.context.actor.id === requested.context.actor.id ||
    approved.payload.approvalClass !== "provider-byte-transfer" ||
    approved.payload.approvedBy !== proof.currentPreviewInput.reviewer.id ||
    approved.payload.approvedPreviewHash !== proof.approvedPreviewHash
  ) {
    throw new Error("Provider byte-transfer human approval is missing or stale.");
  }

  const events = await input.ledger.readAll();
  const providerApproval = events.find((event): event is Extract<KnowledgeEvent, { type: "ingestion.provider.approved" }> =>
    event.id === proof.currentPreviewInput.approvalEventId &&
    event.type === "ingestion.provider.approved"
  );
  if (
    providerApproval === undefined ||
    providerApproval.context.actor.kind !== "human" ||
    providerApproval.context.actor.id !== providerApproval.payload.approvedBy ||
    providerApproval.payload.approvedBy !== proof.currentPreviewInput.reviewer.id ||
    providerApproval.payload.providerJobId !== proof.currentPreviewInput.providerJobId ||
    providerApproval.payload.sourceCollectionId !== proof.currentPreviewInput.sourceCollectionId ||
    providerApproval.payload.importBatchId !== proof.currentPreviewInput.importBatchId ||
    providerApproval.payload.provider.name !== proof.currentPreviewInput.providerId ||
    providerApproval.payload.provider.version !== proof.currentPreviewInput.approvedProviderCapability.adapterVersion
  ) {
    throw new Error("Provider byte-transfer domain approval event is missing or stale.");
  }
}

function previewModelFamilyFor(preview: Record<string, unknown>): string | undefined {
  const modelId = preview.modelId;
  if (typeof modelId === "string") {
    return modelId;
  }
  const modelFamily = preview.modelFamily;
  return typeof modelFamily === "string" ? modelFamily : undefined;
}

function providerReadinessCards(
  providerReadiness: SpecialistRunnerProviderReadiness
): readonly ProviderSetupCard[] {
  if ("schemaVersion" in providerReadiness) {
    return providerReadinessDtoSchema.parse(providerReadiness).cards;
  }
  return providerReadiness.cards.map((card) => providerSetupCardSchema.parse(card));
}

function productionRegistrationFor(
  input: SpecialistRunnerBaseInput,
  runType: Exclude<AgentSpecialistRunType, "ontology-bootstrap">,
  descriptor: SpecialistWorkflowDescriptor
): ProductionSpecialistPromptRegistration {
  const canonical = productionSpecialistPromptRegistrationFor(runType);
  const registrations = input.productionPromptRegistrations ?? productionSpecialistPromptRegistrations;
  const registration = registrations.find((candidate) =>
    candidate.runType === canonical.runType &&
    candidate.promptTemplateId === canonical.promptTemplateId &&
    candidate.promptTemplateVersion === canonical.promptTemplateVersion &&
    candidate.rendererId === canonical.rendererId &&
    candidate.rendererVersion === canonical.rendererVersion &&
    candidate.rendererHash === canonical.rendererHash &&
    candidate.providerOutputSchemaId === canonical.providerOutputSchemaId &&
    candidate.providerOutputSchemaVersion === canonical.providerOutputSchemaVersion &&
    candidate.handoffSchemaId === canonical.handoffSchemaId &&
    candidate.handoffSchemaVersion === canonical.handoffSchemaVersion &&
    candidate.safetyClass === "provider-approved" &&
    candidate.transferApprovalClass === "provider-byte-transfer"
  );
  if (registration === undefined) {
    throw new Error("Production specialist prompt registration is unavailable for this run.");
  }
  if (
    descriptor.promptTemplate.promptTemplateId !== registration.promptTemplateId ||
    descriptor.promptTemplate.promptTemplateVersion !== registration.promptTemplateVersion ||
    descriptor.promptTemplate.providerOutputSchemaId !== registration.providerOutputSchemaId ||
    descriptor.promptTemplate.providerOutputSchemaVersion !== registration.providerOutputSchemaVersion ||
    descriptor.promptTemplate.handoffSchemaId !== registration.handoffSchemaId ||
    descriptor.promptTemplate.handoffSchemaVersion !== registration.handoffSchemaVersion ||
    descriptor.promptTemplate.safetyClass !== registration.safetyClass ||
    descriptor.promptTemplate.transferApprovalClass !== registration.transferApprovalClass
  ) {
    throw new Error("Specialist workflow descriptor does not match the production prompt registration.");
  }
  return registration;
}

export function expectedNextSequenceFromStream(events: readonly KnowledgeEvent[]): number {
  const last = events.at(-1);
  return last === undefined ? 1 : last.sequence + 1;
}

export async function appendSpecialistFinalOutputStep(
  rawInput: AppendSpecialistFinalOutputStepInput
): Promise<KnowledgeEventOf<"agent.specialist-run.step.recorded">> {
  const input = snapshotFinalOutputInput(rawInput);
  assertManifestStoreAvailable(input.materialStore);
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const started = matchingStartedEvent(stream, input.runId, input.taskId);
  const stepSchemaId = authoritativeFinalOutputStepSchemaId(started.payload.runType);
  const materialBytes = canonicalSpecialistHandoffMaterialBytes(input.handoffMaterial);
  const materialHash = hashSpecialistHandoffMaterial(input.handoffMaterial);
  const storedMaterial = await input.materialStore.put(materialBytes);
  if (storedMaterial.contentHash !== materialHash || storedMaterial.sizeBytes !== materialBytes.byteLength) {
    throw new Error("Handoff material store did not confirm the canonical material bytes.");
  }
  const materialReadback = await input.materialStore.get(materialHash);
  if (!Buffer.isBuffer(materialReadback) || !materialReadback.equals(materialBytes)) {
    throw new Error("Handoff material exact-byte readback failed before final-output append.");
  }
  const material = parseSpecialistHandoffMaterial(JSON.parse(materialReadback.toString("utf8")));
  const priorRecorded = latestRecordedHandoff(stream);
  await assertHandoffMaterialAuthority(input.ledger, input.materialStore, material, started, priorRecorded, undefined);
  const inputArtifactHashes = canonicalMaterialInputHashes(material);
  const outputArtifactHashes = material.outputArtifacts.map((artifact) => artifact.artifactHash);
  const stepId = `step_${input.runId}_final_output`;
  const idempotencyKey = finalOutputIdempotencyKey(input.runId, input.taskId, started.payload.runType, material, materialHash);
  const existing = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
    event.type === "agent.specialist-run.step.recorded" && event.payload.stepKind === "final-output"
  );
  if (existing.length > 0) {
    const exact = assertFinalOutputEventsCanAppendOrReuse({
      events: existing,
      runId: input.runId,
      stepId,
      stepSchemaId,
      idempotencyKey,
      materialHash,
      inputArtifactHashes,
      outputArtifactHashes,
      material,
      priorRecorded
    });
    if (exact !== undefined) return exact;
  }

  const event: AppendableKnowledgeEvent<"agent.specialist-run.step.recorded"> = {
    type: "agent.specialist-run.step.recorded",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: input.now(),
      correlationId: `corr_${input.runId}_final_output`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: {
      runId: input.runId,
      stepId,
      summary: "Canonical specialist handoff material and output artifacts are persisted.",
      stepKind: "final-output",
      stepSchemaId,
      idempotencyKey,
      handoffMaterialArtifactHash: materialHash,
      inputArtifactHashes,
      outputArtifactHashes
    }
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_run_${input.runId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
      candidate.type === "agent.specialist-run.step.recorded" && finalOutputMatches(candidate, input.runId, stepId, stepSchemaId, idempotencyKey, materialHash, inputArtifactHashes, outputArtifactHashes)
    ),
    validateReread: (events) => {
      assertFinalOutputEventsCanAppendOrReuse({
        events: events.filter((candidate): candidate is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
          candidate.type === "agent.specialist-run.step.recorded" &&
          candidate.payload.runId === input.runId &&
          candidate.payload.stepKind === "final-output"
        ),
        runId: input.runId,
        stepId,
        stepSchemaId,
        idempotencyKey,
        materialHash,
        inputArtifactHashes,
        outputArtifactHashes,
        material,
        priorRecorded
      });
    },
    conflictMessage: "Conflicting final-output specialist step exists on the run stream."
  });
}

export async function recordSpecialistHandoff(rawInput: RecordSpecialistHandoffInput): Promise<RecordSpecialistHandoffResult> {
  const input = snapshotRecordHandoffInput(rawInput);
  assertManifestStoreAvailable(input.manifestStore);
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const started = matchingStartedEvent(stream, input.runId, input.taskId);

  const { finalOutput, material, recorded: alreadyRecorded } = await selectFinalOutputForHandoff(stream, input);
  if (alreadyRecorded !== undefined) {
    return await readRecordedHandoffResult(input, stream, alreadyRecorded);
  }

  const priorRecorded = priorRecordedForMaterial(stream, material);
  const handoffRevision = material.supersedesHandoffId === undefined ? 1 : (priorRecorded?.payload.handoffRevision ?? 0) + 1;
  const resolved: ResolvedRecordSpecialistHandoffInput = Object.freeze({
    ...input,
    runType: started.payload.runType,
    material,
    handoffRevision
  });
  await assertHandoffMaterialAuthority(input.ledger, input.manifestStore, material, started, priorRecorded, finalOutput);
  const outputArtifactHashes = material.outputArtifacts.map((artifact) => artifact.artifactHash);
  if (!sameOrderedStrings(finalOutput.payload.outputArtifactHashes ?? [], outputArtifactHashes)) {
    throw new Error("Specialist handoff output artifacts do not match the ledger-bound final-output step.");
  }

  const handoffId = computeSpecialistHandoffId({
    runId: input.runId,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    runType: resolved.runType,
    status: material.status,
    finalOutputEventId: finalOutput.id,
    outputArtifactHashes,
    handoffRevision,
    ...(material.supersedesHandoffId === undefined ? {} : { supersedesHandoffId: material.supersedesHandoffId })
  });
  const manifest = buildSpecialistHandoffManifest({
    handoffId,
    handoffRevision,
    runId: input.runId,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(material.investigationId === undefined ? {} : { investigationId: material.investigationId }),
    runType: resolved.runType,
    residentAgentId: "agent_default",
    generatedAt: finalOutput.context.occurredAt,
    status: material.status,
    safeSummary: material.safeSummary,
    stateKind: stateKindForHandoffStatus(material.status),
    finalOutputStepId: finalOutput.payload.stepId,
    finalOutputEventId: finalOutput.id,
    handoffMaterialArtifactHash: contentHashFromLedger(finalOutput.payload.handoffMaterialArtifactHash!),
    contextPackRefs: material.contextPackRefs,
    ...(material.promptArtifactHash === undefined ? {} : { promptArtifactHash: material.promptArtifactHash }),
    outputArtifacts: material.outputArtifacts,
    toolRequestIds: material.toolRequestIds,
    approvalRequirements: material.approvalRequirements,
    nextSafeActions: material.nextSafeActions,
    ...(material.failure === undefined ? {} : { failure: material.failure }),
    sourceEventIds: material.sourceEventIds,
    relatedEventIds: material.relatedEventIds,
    ...(material.supersedesHandoffId === undefined ? {} : { supersedesHandoffId: material.supersedesHandoffId }),
    ...(material.supersedesEventId === undefined ? {} : { supersedesEventId: material.supersedesEventId })
  });
  const manifestBytes = canonicalSpecialistHandoffJson(manifest);
  const expectedManifestHash = hashSpecialistHandoffManifest(manifest);
  const stored = await input.manifestStore.put(manifestBytes);
  if (stored.contentHash !== expectedManifestHash || stored.sizeBytes !== manifestBytes.byteLength) {
    throw new Error("Manifest store did not confirm the exact content-addressed manifest bytes.");
  }
  const readback = await input.manifestStore.get(stored.contentHash);
  if (!Buffer.isBuffer(readback) || !readback.equals(manifestBytes)) {
    throw new Error("Manifest readback did not match the verified content-addressed manifest bytes.");
  }

  const binding = compactHandoffBinding(manifest, stored.contentHash);
  const prepared = await appendOrReusePreparedHandoff(resolved, stream, binding, finalOutput);
  const afterPrepared = await input.ledger.readStream(`agent_run_${input.runId}`);
  const existingRecorded = afterPrepared.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
    event.type === "agent.specialist-handoff.recorded" && event.payload.runId === input.runId
  );
  if (existingRecorded.length > 0) {
    const exact = existingRecorded.find((event) =>
      event.payload.preparedEventId === prepared.id &&
      sameCanonicalValue(omitRecordedTimestamp(event.payload), binding)
    );
    if (exact === undefined && material.supersedesHandoffId === undefined) {
      throw new Error("Conflicting recorded specialist handoff exists on the run stream.");
    }
    if (exact !== undefined) {
      const projection = await assertHandoffProjection(input.ledger, input.manifestStore, input.runId, input.taskId, "handoff-recorded");
      if (projection.selectedHandoff?.handoffId !== manifest.handoffId) {
        throw new Error("Recorded handoff projection does not select the verified manifest handoff.");
      }
      return Object.freeze({ manifest, handoff: manifest.handoff, prepared, recorded: exact, manifestStore: input.manifestStore });
    }
  }
  await assertPreparedHandoffProjection(input.ledger, input.manifestStore, input.runId, input.taskId, prepared.id);
  assertSupersessionCanRecord(afterPrepared, manifest, prepared);
  const recorded = await appendOrReuseRecordedHandoff(resolved, afterPrepared, binding, prepared);
  const projection = await assertHandoffProjection(input.ledger, input.manifestStore, input.runId, input.taskId, "handoff-recorded");
  if (projection.selectedHandoff?.handoffId !== manifest.handoffId) {
    throw new Error("Recorded handoff projection does not select the verified manifest handoff.");
  }
  return Object.freeze({ manifest, handoff: manifest.handoff, prepared, recorded, manifestStore: input.manifestStore });
}

/**
 * Records only the strict V2 family.  It never upgrades a legacy call, and it
 * accepts the factory's opaque witness rather than a caller-provided binding.
 */
export async function recordAuthorityBoundSpecialistHandoff(
  rawInput: RecordAuthorityBoundSpecialistHandoffInput
): Promise<RecordAuthorityBoundSpecialistHandoffResult> {
  const values = handoffInputValues(rawInput, "Record authority-bound specialist handoff input", [
    "ledger", "manifestStore", "actor", "now", "runId", "taskId", "handoffAuthorityWitness"
  ]);
  const input = snapshotRecordHandoffInput(rawInput);
  const authority = await consumeMountedSpecialistHandoffAuthorityWitness(values.handoffAuthorityWitness);
  await authority.revalidateCurrent();
  if (input.taskId === undefined) {
    throw new Error("Authority-bound specialist handoff completion requires a ledger-bound task identity.");
  }
  assertManifestStoreAvailable(input.manifestStore);

  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  await authority.revalidateCurrent();
  const started = matchingStartedEvent(stream, input.runId, input.taskId);
  const { finalOutput, material, recorded: alreadyRecorded } = await selectFinalOutputForHandoff(stream, input);
  await authority.revalidateCurrent();
  if (alreadyRecorded !== undefined) {
    throw new Error("Authority-bound handoff recording does not accept legacy recorded handoff reuse.");
  }
  const priorRecorded = priorRecordedForMaterial(stream, material);
  const handoffRevision = material.supersedesHandoffId === undefined ? 1 : (priorRecorded?.payload.handoffRevision ?? 0) + 1;
  const resolved: ResolvedRecordSpecialistHandoffInput = Object.freeze({
    ...input,
    runType: started.payload.runType,
    material,
    handoffRevision
  });
  assertAuthorityBoundTaskLifecycle(authority.taskLifecycle, input, resolved.runType);
  await assertHandoffMaterialAuthority(input.ledger, input.manifestStore, material, started, priorRecorded, finalOutput);
  await authority.revalidateCurrent();
  const outputArtifactHashes = material.outputArtifacts.map((artifact) => artifact.artifactHash);
  if (!sameOrderedStrings(finalOutput.payload.outputArtifactHashes ?? [], outputArtifactHashes)) {
    throw new Error("Specialist handoff output artifacts do not match the ledger-bound final-output step.");
  }
  const handoffId = computeSpecialistHandoffId({
    runId: input.runId,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    runType: resolved.runType,
    status: material.status,
    finalOutputEventId: finalOutput.id,
    outputArtifactHashes,
    handoffRevision,
    ...(material.supersedesHandoffId === undefined ? {} : { supersedesHandoffId: material.supersedesHandoffId })
  });
  const manifest = buildAuthorityBoundSpecialistHandoffManifest({
    handoffId,
    handoffRevision,
    runId: input.runId,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(material.investigationId === undefined ? {} : { investigationId: material.investigationId }),
    runType: resolved.runType,
    residentAgentId: "agent_default",
    generatedAt: finalOutput.context.occurredAt,
    status: material.status,
    safeSummary: material.safeSummary,
    stateKind: stateKindForHandoffStatus(material.status),
    finalOutputStepId: finalOutput.payload.stepId,
    finalOutputEventId: finalOutput.id,
    handoffMaterialArtifactHash: contentHashFromLedger(finalOutput.payload.handoffMaterialArtifactHash!),
    contextPackRefs: material.contextPackRefs,
    ...(material.promptArtifactHash === undefined ? {} : { promptArtifactHash: material.promptArtifactHash }),
    outputArtifacts: material.outputArtifacts,
    toolRequestIds: material.toolRequestIds,
    approvalRequirements: material.approvalRequirements,
    nextSafeActions: material.nextSafeActions,
    ...(material.failure === undefined ? {} : { failure: material.failure }),
    sourceEventIds: material.sourceEventIds,
    relatedEventIds: material.relatedEventIds,
    ...(material.supersedesHandoffId === undefined ? {} : { supersedesHandoffId: material.supersedesHandoffId }),
    ...(material.supersedesEventId === undefined ? {} : { supersedesEventId: material.supersedesEventId }),
    authorityBinding: authority.binding
  });
  const manifestBytes = canonicalSpecialistHandoffJson(manifest);
  const manifestHash = hashSpecialistHandoffManifest(manifest);
  await authority.revalidateCurrent();
  const stored = await input.manifestStore.put(manifestBytes);
  await authority.revalidateCurrent();
  if (stored.contentHash !== manifestHash || stored.sizeBytes !== manifestBytes.byteLength) {
    throw new Error("Manifest store did not confirm the exact content-addressed manifest bytes.");
  }
  const bytes = await input.manifestStore.get(manifestHash);
  await authority.revalidateCurrent();
  if (!Buffer.isBuffer(bytes) || !bytes.equals(manifestBytes)) {
    throw new Error("Manifest readback did not match the verified content-addressed manifest bytes.");
  }
  const parsed = verifyAuthorityBoundSpecialistHandoffManifest({ manifest: JSON.parse(bytes.toString("utf8")), handoffManifestHash: manifestHash });
  if (!sameCanonicalValue(parsed, manifest.handoff)) {
    throw new Error("Authority-bound manifest readback did not preserve the canonical handoff DTO.");
  }
  const binding = compactAuthorityBoundHandoffBinding(manifest, manifestHash);
  const prepared = await appendOrReuseAuthorityBoundPreparedHandoff(resolved, stream, binding, finalOutput);
  await authority.revalidateCurrent();
  const afterPrepared = await input.ledger.readStream(`agent_run_${input.runId}`);
  await authority.revalidateCurrent();
  const recorded = await appendOrReuseAuthorityBoundRecordedHandoff(resolved, afterPrepared, binding, prepared);
  await authority.revalidateCurrent();
  const terminalStream = await input.ledger.readStream(`agent_run_${input.runId}`);
  await authority.revalidateCurrent();
  const terminal = await appendOrReuseTerminalRun({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now
  }, manifest, recorded, terminalStream);
  await authority.revalidateCurrent();
  const orchestrationStream = await input.ledger.readStream(taskOrchestrationStreamId(
    authority.taskLifecycle.taskId,
    authority.taskLifecycle.runType
  ));
  await authority.revalidateCurrent();
  const orchestration = await appendOrReuseAuthorityBoundOrchestrationCompleted({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now
  }, manifest, prepared, recorded, terminal, authority.taskLifecycle, orchestrationStream);
  await authority.revalidateCurrent();
  const taskStream = await input.ledger.readStream(`agent_task_${input.taskId}`);
  await authority.revalidateCurrent();
  const taskStatus = await appendOrReuseAuthorityBoundTaskStatus({
    ledger: input.ledger,
    actor: input.actor,
    now: input.now
  }, manifest, terminal, orchestration, taskStream);
  await authority.revalidateCurrent();
  const readback = await assertCompleteAuthorityBoundHandoffProjection(
    input.ledger,
    input.manifestStore,
    manifest,
    prepared,
    recorded,
    terminal,
    taskStatus
  );
  await authority.revalidateCurrent();
  return Object.freeze({
    manifest,
    handoff: manifest.handoff,
    prepared,
    recorded,
    terminal,
    taskStatus,
    readback,
    manifestStore: input.manifestStore,
    authorityBinding: authority.binding
  });
}

/**
 * Completes only the missing durable suffix of an already recorded,
 * authority-bound mounted handoff. The full existing prefix is validated
 * before the first append so an ambiguous or out-of-order prefix is inert.
 */
export async function recoverAuthorityBoundSpecialistHandoffTerminalSuffix(
  input: RecoverAuthorityBoundSpecialistHandoffTerminalSuffixInput
): Promise<RecoverAuthorityBoundSpecialistHandoffTerminalSuffixResult> {
  const authority = await consumeMountedSpecialistHandoffAuthorityWitness(input.handoffAuthorityWitness);
  await authority.revalidateCurrent();
  assertManifestStoreAvailable(input.manifestStore);
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  const preparedEvents = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
    event.type === "agent.specialist-handoff.prepared" && event.payload.runId === input.runId
  );
  const recordedEvents = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
    event.type === "agent.specialist-handoff.recorded" && event.payload.runId === input.runId
  );
  const terminals = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed"> =>
    event.type === "agent.specialist-run.completed" || event.type === "agent.specialist-run.failed"
  );
  const terminalCandidate = terminals[0];
  if (preparedEvents.length !== 1 || recordedEvents.length !== 1 || terminals.length !== 1 ||
    terminalCandidate === undefined || terminalCandidate.type !== "agent.specialist-run.completed") {
    throw new Error("Authority-bound mounted terminal recovery prefix is missing or ambiguous.");
  }
  const prepared = preparedEvents[0]!;
  const recorded = recordedEvents[0]!;
  const terminal = terminalCandidate;
  const manifestHash = contentHashFromLedger(recorded.payload.handoffManifestHash);
  const bytes = await input.manifestStore.get(manifestHash);
  if (!Buffer.isBuffer(bytes)) {
    throw new Error("Authority-bound mounted terminal recovery manifest is unavailable.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Authority-bound mounted terminal recovery manifest is malformed.");
  }
  if (hashSpecialistHandoffManifest(parsed) !== manifestHash) {
    throw new Error("Authority-bound mounted terminal recovery manifest hash does not match.");
  }
  verifyAuthorityBoundSpecialistHandoffManifest({ manifest: parsed, handoffManifestHash: manifestHash });
  const manifest = parseAuthorityBoundSpecialistHandoffManifest(parsed);
  const binding = compactAuthorityBoundHandoffBinding(manifest, manifestHash);
  if (manifest.taskId !== input.taskId || manifest.runId !== input.runId || manifest.status !== "ready-for-review" ||
    !isAuthorityBoundHandoffPayload(prepared.payload) || !sameCanonicalValue(prepared.payload, binding) ||
    recorded.payload.preparedEventId !== prepared.id || !isAuthorityBoundHandoffPayload(recorded.payload) ||
    !sameCanonicalValue(omitRecordedTimestamp(recorded.payload), binding) ||
    !terminalMatchesRecordedHandoff(terminal, manifest, recorded)) {
    throw new Error("Authority-bound mounted terminal recovery prefix does not match its canonical handoff.");
  }

  const lifecycle: MountedHandoffTaskLifecycle = Object.freeze({
    taskId: input.taskId,
    runId: input.runId,
    runType: preparedHandoffRunType(manifest.runType),
    retryGeneration: 0,
    attemptId: buildTaskAttemptId({
      taskId: input.taskId,
      runType: preparedHandoffRunType(manifest.runType),
      retryGeneration: 0
    })
  });
  if (
    authority.taskLifecycle.taskId !== lifecycle.taskId ||
    authority.taskLifecycle.runId !== lifecycle.runId ||
    authority.taskLifecycle.runType !== lifecycle.runType ||
    authority.taskLifecycle.retryGeneration !== lifecycle.retryGeneration ||
    authority.taskLifecycle.attemptId !== lifecycle.attemptId ||
    !sameCanonicalValue(authority.binding, manifest.authorityBinding)
  ) {
    throw new Error("Authority-bound mounted terminal recovery witness does not match the durable prefix.");
  }
  await authority.revalidateCurrent();
  const orchestrationStream = await input.ledger.readStream(taskOrchestrationStreamId(
    lifecycle.taskId,
    lifecycle.runType
  ));
  const orchestrationEvents = orchestrationStream.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.completed"> =>
    event.type === "agent.task.orchestration.completed" && event.payload.taskId === input.taskId &&
    event.payload.runId === input.runId
  );
  if (orchestrationEvents.length > 1 || orchestrationEvents.some((event) =>
    !authorityBoundOrchestrationMatches(event, manifest, prepared, recorded, terminal, lifecycle)
  )) {
    throw new Error("Authority-bound mounted orchestration recovery prefix is ambiguous.");
  }

  const taskStream = await input.ledger.readStream(`agent_task_${input.taskId}`);
  const terminalStatuses = taskStream.filter((event): event is KnowledgeEventOf<"agent.task.status.changed"> =>
    event.type === "agent.task.status.changed" && event.payload.taskId === input.taskId &&
    (event.payload.status === "completed" || event.payload.status === "failed" ||
      event.payload.status === "canceled" || event.payload.status === "blocked" ||
      event.payload.status === "waiting-for-approval")
  );
  const existingOrchestration = orchestrationEvents[0];
  if (terminalStatuses.length > 1 || (existingOrchestration === undefined
    ? terminalStatuses.length !== 0
    : terminalStatuses.some((event) => !authorityBoundTaskStatusMatches(
        event,
        input.taskId,
        input.runId,
        "completed",
        existingOrchestration.id
      )))) {
    throw new Error("Authority-bound mounted task recovery prefix is inconsistent.");
  }

  const recoveryNow = () => terminal.context.occurredAt;
  const orchestration = existingOrchestration ?? await appendOrReuseAuthorityBoundOrchestrationCompleted({
    ledger: input.ledger,
    actor: input.actor,
    now: recoveryNow
  }, manifest, prepared, recorded, terminal, lifecycle, orchestrationStream);
  await authority.revalidateCurrent();
  const currentTaskStream = existingOrchestration === undefined
    ? await input.ledger.readStream(`agent_task_${input.taskId}`)
    : taskStream;
  const taskStatus = terminalStatuses[0] ?? await appendOrReuseAuthorityBoundTaskStatus({
    ledger: input.ledger,
    actor: input.actor,
    now: recoveryNow
  }, manifest, terminal, orchestration, currentTaskStream);
  await authority.revalidateCurrent();
  const readback = await assertCompleteAuthorityBoundHandoffProjection(
    input.ledger,
    input.manifestStore,
    manifest,
    prepared,
    recorded,
    terminal,
    taskStatus
  );
  await authority.revalidateCurrent();
  return Object.freeze({ terminal, orchestration, taskStatus, readback });
}

export async function finalizeSpecialistRunAfterHandoff(
  rawInput: FinalizeSpecialistRunAfterHandoffInput
): Promise<FinalizeSpecialistRunAfterHandoffResult> {
  const input = snapshotFinalizeHandoffInput(rawInput);
  const result = input.recorded;
  if (result === undefined || result.recorded === undefined || result.manifest === undefined || result.manifestStore === undefined) {
    throw new Error("A verified failed handoff is required before terminal specialist run failure.");
  }
  if (isAuthorityBoundManifest(result.manifest)) {
    throw new Error("Authority-bound specialist handoffs must use the consumed mounted lifecycle.");
  }
  const { manifest, recorded, manifestStore } = await resolveFinalizationReadback(input.ledger, result);

  const runStream = await input.ledger.readStream(`agent_run_${manifest.runId}`);
  const terminal = await appendOrReuseTerminalRun(input, manifest, recorded, runStream);
  return Object.freeze({ terminal });
}

export async function assertSpecialistStepNotRecorded(
  ledger: EventLedger,
  runId: string,
  stepId: string
): Promise<void> {
  const run = buildAgentProjection(await ledger.readAll()).runs.get(runId);
  if (run?.stepIds.includes(stepId)) {
    throw new Error("Specialist run has already recorded this local derivative step.");
  }
}

export async function appendSpecialistDerivativeStep(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly runId: string;
  readonly stepId: string;
  readonly summary: string;
  readonly invocationId?: string;
  readonly toolRequestId?: string;
  readonly inputArtifactHashes: readonly string[];
  readonly outputArtifactHashes: readonly string[];
  readonly causationId?: string | undefined;
}): Promise<KnowledgeEvent> {
  const event: AppendableKnowledgeEvent<"agent.specialist-run.step.recorded"> = {
    type: "agent.specialist-run.step.recorded",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: input.now(),
      correlationId: `corr_${input.runId}_${input.stepId}`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions,
      ...(input.causationId === undefined ? {} : { causationId: input.causationId })
    },
    payload: {
      runId: input.runId,
      stepId: input.stepId,
      summary: input.summary,
      ...(input.invocationId === undefined ? {} : { invocationId: input.invocationId }),
      ...(input.toolRequestId === undefined ? {} : { toolRequestId: input.toolRequestId }),
      inputArtifactHashes: [...input.inputArtifactHashes],
      outputArtifactHashes: [...input.outputArtifactHashes]
    }
  };
  return await input.ledger.append(event);
}

export async function appendSpecialistCompletion(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly runId: string;
  readonly summary: string;
  readonly outputArtifactHashes: readonly string[];
  readonly relatedEventIds: readonly string[];
}): Promise<KnowledgeEvent> {
  const stream = await input.ledger.readStream(`agent_run_${input.runId}`);
  if (stream.some((event) =>
    event.type === "agent.specialist-handoff.recorded" && isAuthorityBoundHandoffPayload(event.payload)
  )) {
    throw new Error("Authority-bound specialist handoffs must use the consumed mounted lifecycle.");
  }
  const event: AppendableKnowledgeEvent<"agent.specialist-run.completed"> = {
    type: "agent.specialist-run.completed",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: input.now(),
      correlationId: `corr_${input.runId}_completed`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions,
      ...(input.relatedEventIds.at(-1) === undefined ? {} : { causationId: input.relatedEventIds.at(-1) })
    },
    payload: {
      runId: input.runId,
      completedAt: input.now(),
      outputArtifactHashes: [...input.outputArtifactHashes],
      ...(input.relatedEventIds.length === 0 ? {} : { relatedEventIds: [...input.relatedEventIds] }),
      summary: input.summary
    }
  };
  return await input.ledger.append(event);
}

export async function appendSpecialistFailure(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly now: () => string;
  readonly runId: string;
  readonly category: AgentFailureCategory;
  readonly message: string;
  readonly retryable: boolean;
  readonly allowedActions: readonly string[];
  readonly causationId?: string | undefined;
}): Promise<KnowledgeEvent> {
  const event: AppendableKnowledgeEvent<"agent.specialist-run.failed"> = {
    type: "agent.specialist-run.failed",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: input.now(),
      correlationId: `corr_${input.runId}_failed`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions,
      ...(input.causationId === undefined ? {} : { causationId: input.causationId })
    },
    payload: {
      runId: input.runId,
      failedAt: input.now(),
      category: input.category,
      message: input.message,
      retryable: input.retryable,
      allowedActions: [...input.allowedActions]
    }
  };
  return await input.ledger.append(event);
}

function snapshotFinalOutputInput(input: AppendSpecialistFinalOutputStepInput): AppendSpecialistFinalOutputStepInput {
  const values = handoffInputValues(input, "Append specialist final-output input", [
    "ledger", "materialStore", "actor", "now", "runId", "taskId", "handoffMaterial"
  ]);
  const normalized = normalizeSpecialistJsonValue(withoutUndefined({
    actor: values.actor,
    runId: values.runId,
    taskId: values.taskId,
    handoffMaterial: values.handoffMaterial
  }), "Append specialist final-output input") as Record<string, unknown>;
  const material = parseSpecialistHandoffMaterial(normalized.handoffMaterial);
  return Object.freeze({
    ledger: values.ledger as EventLedger,
    materialStore: values.materialStore as SpecialistHandoffManifestStore,
    now: values.now as () => string,
    actor: normalized.actor as ActorRef,
    runId: normalized.runId as string,
    ...(normalized.taskId === undefined ? {} : { taskId: normalized.taskId as string }),
    handoffMaterial: material
  });
}

function snapshotRecordHandoffInput(input: RecordSpecialistHandoffInput): RecordSpecialistHandoffInput {
  const values = handoffInputValues(input, "Record specialist handoff input", [
    "ledger", "manifestStore", "actor", "now", "runId", "taskId"
  ]);
  const normalized = normalizeSpecialistJsonValue(withoutUndefined({
    actor: values.actor,
    runId: values.runId,
    taskId: values.taskId
  }), "Record specialist handoff input") as Record<string, unknown>;
  return Object.freeze({
    ledger: values.ledger as EventLedger,
    manifestStore: values.manifestStore as SpecialistHandoffManifestStore,
    now: values.now as () => string,
    actor: normalized.actor as ActorRef,
    runId: normalized.runId as string,
    ...(normalized.taskId === undefined ? {} : { taskId: normalized.taskId as string })
  }) as RecordSpecialistHandoffInput;
}

function snapshotFinalizeHandoffInput(input: FinalizeSpecialistRunAfterHandoffInput): FinalizeSpecialistRunAfterHandoffInput {
  const values = handoffInputValues(input, "Finalize specialist handoff input", ["ledger", "actor", "now", "recorded", "appendTaskStatus"]);
  const resultValues = handoffInputValues(values.recorded as RecordSpecialistHandoffResult, "Recorded specialist handoff result", [
    "manifest", "handoff", "prepared", "recorded", "manifestStore"
  ]);
  const normalized = normalizeSpecialistJsonValue(withoutUndefined({
    actor: values.actor,
    manifest: resultValues.manifest,
    handoff: resultValues.handoff,
    prepared: resultValues.prepared,
    recorded: resultValues.recorded
  }), "Finalize specialist handoff input") as Record<string, unknown>;
  return Object.freeze({
    ledger: values.ledger as EventLedger,
    now: values.now as () => string,
    actor: normalized.actor as ActorRef,
    ...(values.appendTaskStatus === false ? { appendTaskStatus: false } : {}),
    recorded: Object.freeze({
      manifest: normalized.manifest as SpecialistHandoffManifest,
      handoff: normalized.handoff as SpecialistWorkflowHandoffDto,
      prepared: normalized.prepared as KnowledgeEventOf<"agent.specialist-handoff.prepared">,
      recorded: normalized.recorded as KnowledgeEventOf<"agent.specialist-handoff.recorded">,
      manifestStore: resultValues.manifestStore as SpecialistHandoffManifestStore
    })
  });
}

function handoffInputValues(input: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  if (typeof input !== "object" || input === null || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
    throw new Error(`${label} must be a plain own-data object.`);
  }
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (descriptor === undefined) {
      values[field] = undefined;
      continue;
    }
    if (!("value" in descriptor)) {
      throw new Error(`${label}.${field} must be an own data property.`);
    }
    values[field] = descriptor.value;
  }
  return values;
}

function withoutUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function contentHashFromLedger(value: string): `sha256:${string}` {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new Error("Ledger handoff manifest hash is invalid.");
  }
  return value as `sha256:${string}`;
}

function finalOutputIdempotencyKey(
  runId: string,
  taskId: string | undefined,
  runType: AgentSpecialistRunType,
  material: SpecialistHandoffMaterial,
  materialHash: `sha256:${string}`
): string {
  return `specialist-final-output:${runId}:${taskId ?? "none"}:${runType}:${material.status}:${materialHash}`;
}

function finalOutputMatches(
  event: KnowledgeEventOf<"agent.specialist-run.step.recorded">,
  runId: string,
  stepId: string,
  stepSchemaId: string,
  idempotencyKey: string,
  materialHash: `sha256:${string}`,
  inputArtifactHashes: readonly string[],
  outputArtifactHashes: readonly string[]
): boolean {
  return event.payload.runId === runId &&
    event.payload.stepId === stepId &&
    event.payload.stepSchemaId === stepSchemaId &&
    event.payload.idempotencyKey === idempotencyKey &&
    event.payload.handoffMaterialArtifactHash === materialHash &&
    sameOrderedStrings(event.payload.inputArtifactHashes ?? [], inputArtifactHashes) &&
    sameOrderedStrings(event.payload.outputArtifactHashes ?? [], outputArtifactHashes);
}

function assertFinalOutputEventsCanAppendOrReuse(input: {
  readonly events: readonly KnowledgeEventOf<"agent.specialist-run.step.recorded">[];
  readonly runId: string;
  readonly stepId: string;
  readonly stepSchemaId: string;
  readonly idempotencyKey: string;
  readonly materialHash: `sha256:${string}`;
  readonly inputArtifactHashes: readonly string[];
  readonly outputArtifactHashes: readonly string[];
  readonly material: SpecialistHandoffMaterial;
  readonly priorRecorded: KnowledgeEventOf<"agent.specialist-handoff.recorded"> | undefined;
}): KnowledgeEventOf<"agent.specialist-run.step.recorded"> | undefined {
  const exact = input.events.filter((event) => finalOutputMatches(
    event,
    input.runId,
    input.stepId,
    input.stepSchemaId,
    input.idempotencyKey,
    input.materialHash,
    input.inputArtifactHashes,
    input.outputArtifactHashes
  ));
  if (exact.length > 1) {
    throw new Error("Conflicting final-output specialist step exists on the run stream.");
  }
  const conflict = input.events.find((event) =>
    exact[0]?.id !== event.id &&
    !isPriorSupersessionFinalOutput(event, input)
  );
  if (conflict !== undefined) {
    throw new Error("Conflicting final-output specialist step exists on the run stream.");
  }
  return exact[0];
}

function isPriorSupersessionFinalOutput(
  event: KnowledgeEventOf<"agent.specialist-run.step.recorded">,
  input: {
    readonly runId: string;
    readonly stepId: string;
    readonly stepSchemaId: string;
    readonly inputArtifactHashes: readonly string[];
    readonly outputArtifactHashes: readonly string[];
    readonly material: SpecialistHandoffMaterial;
    readonly priorRecorded: KnowledgeEventOf<"agent.specialist-handoff.recorded"> | undefined;
  }
): boolean {
  return input.material.supersedesHandoffId !== undefined &&
    input.material.supersedesEventId !== undefined &&
    input.priorRecorded !== undefined &&
    input.priorRecorded.payload.handoffId === input.material.supersedesHandoffId &&
    input.priorRecorded.id === input.material.supersedesEventId &&
    event.id === input.priorRecorded.payload.finalOutputEventId &&
    event.payload.runId === input.runId &&
    event.payload.stepId === input.stepId &&
    event.payload.stepKind === "final-output" &&
    event.payload.stepSchemaId === input.stepSchemaId &&
    event.payload.handoffMaterialArtifactHash === input.priorRecorded.payload.handoffMaterialArtifactHash &&
    event.payload.idempotencyKey === expectedFinalOutputIdempotencyKeyForBinding(input.priorRecorded.payload) &&
    sameOrderedStrings(event.payload.inputArtifactHashes ?? [], input.inputArtifactHashes) &&
    sameOrderedStrings(event.payload.outputArtifactHashes ?? [], input.outputArtifactHashes);
}

function expectedFinalOutputIdempotencyKeyForBinding(
  payload: KnowledgeEventOf<"agent.specialist-handoff.recorded">["payload"]
): string {
  return `specialist-final-output:${payload.runId}:${payload.taskId ?? "none"}:${payload.runType}:${payload.status}:${payload.handoffMaterialArtifactHash}`;
}

async function selectFinalOutputForHandoff(
  events: readonly KnowledgeEvent[],
  input: RecordSpecialistHandoffInput
): Promise<{
  readonly finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">;
  readonly material: SpecialistHandoffMaterial;
  readonly recorded?: KnowledgeEventOf<"agent.specialist-handoff.recorded">;
}> {
  const expectedStepId = `step_${input.runId}_final_output`;
  const candidates = events.filter((event): event is KnowledgeEventOf<"agent.specialist-run.step.recorded"> =>
    event.type === "agent.specialist-run.step.recorded" &&
    event.payload.runId === input.runId &&
    event.payload.stepKind === "final-output"
  );
  if (candidates.length === 0) {
    throw new Error("A ledger-bound final-output step is required before preparing a specialist handoff.");
  }
  const recordedMaterialHashes = new Set(events
    .filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> => event.type === "agent.specialist-handoff.recorded")
    .map((event) => event.payload.handoffMaterialArtifactHash));
  const eligible = candidates.filter((candidate) =>
    candidate.payload.handoffMaterialArtifactHash !== undefined && !recordedMaterialHashes.has(candidate.payload.handoffMaterialArtifactHash)
  );
  if (eligible.length !== 1) {
    const exactRecorded = candidates.findLast((candidate) => candidate.payload.handoffMaterialArtifactHash !== undefined && recordedMaterialHashes.has(candidate.payload.handoffMaterialArtifactHash));
    if (eligible.length === 0 && exactRecorded !== undefined) {
      const materialHash = contentHashFromLedger(exactRecorded.payload.handoffMaterialArtifactHash!);
      const bytes = await input.manifestStore.get(materialHash);
      const recorded = events.findLast((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
        event.type === "agent.specialist-handoff.recorded" &&
        event.payload.runId === input.runId &&
        event.payload.handoffMaterialArtifactHash === exactRecorded.payload.handoffMaterialArtifactHash
      );
      if (recorded === undefined) {
        throw new Error("Recorded specialist handoff material binding is missing from the run stream.");
      }
      const material = parseAndVerifyMaterialBytes(bytes, materialHash);
      assertFinalOutputCandidateAuthority(events, input, exactRecorded, materialHash, material);
      return { finalOutput: exactRecorded, material, recorded };
    }
    throw new Error("A unique ledger-bound final-output material event is required before preparing a specialist handoff.");
  }
  const candidate = eligible[0]!;
  if (candidate.payload.stepId !== expectedStepId || candidate.payload.handoffMaterialArtifactHash === undefined) {
    throw new Error("Final-output step identity or material binding does not match the expected durable handoff binding.");
  }
  const materialHash = contentHashFromLedger(candidate.payload.handoffMaterialArtifactHash);
  const bytes = await input.manifestStore.get(materialHash);
  const material = parseAndVerifyMaterialBytes(bytes, materialHash);
  assertFinalOutputCandidateAuthority(events, input, candidate, materialHash, material);
  return { finalOutput: candidate, material };
}

function assertFinalOutputCandidateAuthority(
  events: readonly KnowledgeEvent[],
  input: Pick<RecordSpecialistHandoffInput, "runId" | "taskId">,
  candidate: KnowledgeEventOf<"agent.specialist-run.step.recorded">,
  materialHash: `sha256:${string}`,
  material: SpecialistHandoffMaterial
): void {
  const started = matchingStartedEvent(events, input.runId, input.taskId);
  if (candidate.payload.stepId !== `step_${input.runId}_final_output` ||
    candidate.payload.stepSchemaId !== authoritativeFinalOutputStepSchemaId(started.payload.runType) ||
    candidate.payload.handoffMaterialArtifactHash !== materialHash ||
    candidate.payload.idempotencyKey !== finalOutputIdempotencyKey(input.runId, input.taskId, started.payload.runType, material, materialHash)) {
    throw new Error("Final-output step schema does not match production authority.");
  }
}

function authoritativeFinalOutputStepSchemaId(runType: AgentSpecialistRunType): string {
  const schemaId = authoritativeProjectedFinalOutputStepSchemaId(runType);
  if (schemaId === undefined) {
    throw new Error("Specialist final-output schema authority is unavailable for this run type.");
  }
  return schemaId;
}

function assertSupersessionCanRecord(
  events: readonly KnowledgeEvent[],
  manifest: SpecialistHandoffManifest,
  prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">
): void {
  if (manifest.supersedesHandoffId === undefined) return;
  const prior = events.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
    event.type === "agent.specialist-handoff.recorded" && event.id === manifest.supersedesEventId
  );
  if (prior === undefined ||
    prior.payload.handoffId !== manifest.supersedesHandoffId ||
    prior.payload.handoffRevision + 1 !== manifest.handoffRevision ||
    prepared.context.causationId !== prior.id) {
    throw new Error("Supersession must bind the next revision to its prior recorded handoff before recording.");
  }
}

async function readRecordedHandoffResult(
  input: RecordSpecialistHandoffInput,
  stream: readonly KnowledgeEvent[],
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">
): Promise<RecordSpecialistHandoffResult> {
  const prepared = stream.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
    event.type === "agent.specialist-handoff.prepared" && event.id === recorded.payload.preparedEventId
  );
  if (prepared === undefined) {
    throw new Error("Recorded specialist handoff is missing its prepared ledger binding.");
  }

  const handoffManifestHash = contentHashFromLedger(recorded.payload.handoffManifestHash);
  const bytes = await input.manifestStore.get(handoffManifestHash);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("Recorded specialist handoff manifest readback failed.");
  }
  if (!Buffer.isBuffer(bytes) || hashSpecialistHandoffManifest(parsed) !== handoffManifestHash) {
    throw new Error("Recorded specialist handoff manifest readback failed.");
  }
  const handoff = verifySpecialistHandoffManifest({
    manifest: parsed,
    handoffManifestHash,
    verifiedAt: recorded.payload.verifiedAt
  });
  const manifest = parsed as SpecialistHandoffManifest;
  const binding = compactHandoffBinding(manifest, handoffManifestHash);
  if (
    !sameCanonicalValue(prepared.payload, binding) ||
    !sameCanonicalValue(omitRecordedTimestamp(recorded.payload), binding)
  ) {
    throw new Error("Recorded specialist handoff readback does not match its canonical ledger binding.");
  }
  const projection = await assertHandoffProjection(input.ledger, input.manifestStore, input.runId, input.taskId, "handoff-recorded", "task-completed");
  if (projection.selectedHandoff?.handoffId !== manifest.handoffId) {
    throw new Error("Recorded handoff projection does not select the verified manifest handoff.");
  }
  return Object.freeze({ manifest, handoff, prepared, recorded, manifestStore: input.manifestStore });
}

async function assertHandoffMaterialAuthority(
  ledger: EventLedger,
  store: SpecialistHandoffManifestStore,
  material: SpecialistHandoffMaterial,
  started: KnowledgeEventOf<"agent.specialist-run.started">,
  prior: KnowledgeEventOf<"agent.specialist-handoff.recorded"> | undefined,
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded"> | undefined
): Promise<void> {
  const events = await ledger.readAll();
  const eventIds = new Set(events.map((event) => event.id));
  const inputHashes = new Set(finalOutput?.payload.inputArtifactHashes ?? canonicalMaterialInputHashes(material));
  const outputHashes = finalOutput?.payload.outputArtifactHashes ?? material.outputArtifacts.map((artifact) => artifact.artifactHash);
  await assertReferencedHandoffArtifactsReadable(store, material);
  const topLevelToolRequestIds = new Set(material.toolRequestIds);
  if (!nestedHandoffToolRequestIds(material).every((toolRequestId) => topLevelToolRequestIds.has(toolRequestId))) {
    throw new Error("Nested specialist handoff tool request refs must be included in top-level ledger-bound tool request refs.");
  }
  if (!sameOrderedStrings(outputHashes, material.outputArtifacts.map((artifact) => artifact.artifactHash)) ||
    !material.contextPackRefs.every((ref) => inputHashes.has(ref.contentHash)) ||
    !material.contextPackRefs.every((ref) => (ref.artifactHashes ?? []).every((hash) => inputHashes.has(hash))) ||
    (material.promptArtifactHash !== undefined && !inputHashes.has(material.promptArtifactHash)) ||
    !material.sourceEventIds.every((id) => eventIds.has(id)) ||
    !material.relatedEventIds.every((id) => eventIds.has(id)) ||
    !material.contextPackRefs.every((ref) => (ref.sourceEventIds ?? []).every((id) => eventIds.has(id))) ||
    !material.toolRequestIds.every((toolRequestId) => events.some((event) =>
      event.type === "agent.tool.requested" &&
      event.payload.toolRequestId === toolRequestId &&
      event.payload.runId === started.payload.runId
    ))) {
    throw new Error("Specialist handoff provenance must be ledger-bound to final-output artifacts and event refs.");
  }
  if (prior === undefined) {
    if (material.supersedesHandoffId !== undefined) throw new Error("Supersession material requires a prior recorded handoff anchor.");
    return;
  }
  if (material.supersedesHandoffId === undefined) {
    if (finalOutput !== undefined && finalOutput.payload.handoffMaterialArtifactHash !== prior.payload.handoffMaterialArtifactHash) {
      throw new Error("New handoff material must carry complete supersession anchors.");
    }
    return;
  }
  if (material.supersedesHandoffId !== prior.payload.handoffId || material.supersedesEventId !== prior.id) {
    throw new Error("Supersession material does not match the complete prior recorded anchor.");
  }
  const priorMaterialHash = contentHashFromLedger(prior.payload.handoffMaterialArtifactHash);
  const priorBytes = await store.get(priorMaterialHash);
  const priorMaterial = parseAndVerifyMaterialBytes(priorBytes, priorMaterialHash);
  const stableAnchors: Array<readonly [unknown, unknown]> = [
    [prior.payload.runId, started.payload.runId],
    [prior.payload.taskId, started.payload.taskId],
    [prior.payload.runType, started.payload.runType],
    [priorMaterial.investigationId, material.investigationId],
    [priorMaterial.status, material.status],
    [priorMaterial.contextPackRefs, material.contextPackRefs],
    [priorMaterial.promptArtifactHash, material.promptArtifactHash],
    [priorMaterial.outputArtifacts, material.outputArtifacts],
    [priorMaterial.outputArtifacts.map((item) => item.artifactHash), material.outputArtifacts.map((item) => item.artifactHash)],
    [priorMaterial.toolRequestIds, material.toolRequestIds],
    [priorMaterial.approvalRequirements, material.approvalRequirements],
    [priorMaterial.failure, material.failure],
    [priorMaterial.sourceEventIds, material.sourceEventIds],
    [priorMaterial.relatedEventIds, material.relatedEventIds]
  ];
  if (stableAnchors.some(([left, right]) => !sameCanonicalValue(left, right))) {
    throw new Error("Supersession changed the complete prior handoff anchor.");
  }
}

function nestedHandoffToolRequestIds(
  material: Pick<SpecialistHandoffMaterial, "approvalRequirements" | "nextSafeActions" | "failure">
): readonly string[] {
  const requestIds: string[] = [];
  for (const requirement of material.approvalRequirements) {
    if (requirement.toolRequestId !== undefined) requestIds.push(requirement.toolRequestId);
  }
  for (const action of material.nextSafeActions) {
    if (action.toolRequestId !== undefined) requestIds.push(action.toolRequestId);
  }
  if (material.failure?.toolRequestId !== undefined) {
    requestIds.push(material.failure.toolRequestId);
  }
  return requestIds;
}

async function assertReferencedHandoffArtifactsReadable(
  store: SpecialistHandoffManifestStore,
  material: SpecialistHandoffMaterial
): Promise<void> {
  const hashes = referencedHandoffArtifactHashes(material);
  if (typeof store.verifyArtifacts === "function") {
    try {
      await store.verifyArtifacts(hashes);
      return;
    } catch {
      throw new Error("Referenced handoff artifact is missing from the content-addressed store.");
    }
  }
  for (const hash of hashes) {
    let bytes: Buffer;
    try {
      bytes = await store.get(hash);
    } catch {
      throw new Error("Referenced handoff artifact is missing from the content-addressed store.");
    }
    if (!Buffer.isBuffer(bytes) || hashSpecialistArtifactBytes(bytes) !== hash) {
      throw new Error("Referenced handoff artifact bytes do not match their content-addressed hash.");
    }
  }
}

function referencedHandoffArtifactHashes(material: SpecialistHandoffMaterial): readonly `sha256:${string}`[] {
  return Object.freeze([...new Set([
    ...material.contextPackRefs.map((ref) => ref.contentHash),
    ...material.contextPackRefs.flatMap((ref) => ref.artifactHashes ?? []),
    ...(material.promptArtifactHash === undefined ? [] : [material.promptArtifactHash]),
    ...material.outputArtifacts.map((artifact) => artifact.artifactHash)
  ])].sort()) as readonly `sha256:${string}`[];
}

function matchingStartedEvent(
  events: readonly KnowledgeEvent[],
  runId: string,
  taskId: string | undefined
): KnowledgeEventOf<"agent.specialist-run.started"> {
  const matches = events.filter((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
    event.type === "agent.specialist-run.started" && event.payload.runId === runId && event.payload.residentAgentId === "agent_default"
  );
  if (matches.length !== 1) throw new Error("Specialist final-output requires one ledger-bound run identity.");
  const started = matches[0]!;
  if (started.payload.taskId !== taskId) throw new Error("Specialist final-output requires one ledger-bound run identity.");
  return started;
}

function latestRecordedHandoff(events: readonly KnowledgeEvent[]): KnowledgeEventOf<"agent.specialist-handoff.recorded"> | undefined {
  return events.findLast((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> => event.type === "agent.specialist-handoff.recorded");
}

function priorRecordedForMaterial(
  events: readonly KnowledgeEvent[],
  material: SpecialistHandoffMaterial
): KnowledgeEventOf<"agent.specialist-handoff.recorded"> | undefined {
  if (material.supersedesEventId !== undefined) {
    return events.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
      event.type === "agent.specialist-handoff.recorded" && event.id === material.supersedesEventId
    );
  }
  return latestRecordedHandoff(events);
}

function parseAndVerifyMaterialBytes(bytes: Buffer, expectedHash: `sha256:${string}`): SpecialistHandoffMaterial {
  if (!Buffer.isBuffer(bytes) || hashSpecialistArtifactBytes(bytes) !== expectedHash) {
    throw new Error("Handoff material bytes do not match the ledger-bound content hash.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Handoff material bytes are not canonical JSON."); }
  const material = parseSpecialistHandoffMaterial(parsed);
  if (!canonicalSpecialistHandoffMaterialBytes(material).equals(bytes)) {
    throw new Error("Handoff material bytes are not the exact canonical representation.");
  }
  return material;
}

function canonicalMaterialInputHashes(material: SpecialistHandoffMaterial): `sha256:${string}`[] {
  return [...new Set([
    ...material.contextPackRefs.map((ref) => ref.contentHash),
    ...material.contextPackRefs.flatMap((ref) => ref.artifactHashes ?? []),
    ...(material.promptArtifactHash === undefined ? [] : [material.promptArtifactHash])
  ])].sort() as `sha256:${string}`[];
}

function stateKindForHandoffStatus(status: SpecialistWorkflowHandoffDto["status"]): "completed" | "failed" | "resumable" {
  return status === "failed" ? "failed" : status === "ready-for-review" ? "completed" : "resumable";
}

function compactHandoffBinding(
  manifest: SpecialistHandoffManifest | AuthorityBoundSpecialistHandoffManifest,
  handoffManifestHash: `sha256:${string}`
): KnowledgeEventOf<"agent.specialist-handoff.prepared">["payload"] {
  return {
    handoffId: manifest.handoffId,
    handoffRevision: manifest.handoffRevision,
    idempotencyKey: `specialist-handoff:${manifest.runId}:${manifest.taskId ?? "none"}:${manifest.runType}:${manifest.status}:${handoffManifestHash}`,
    handoffManifestHash,
    handoffDtoHash: manifest.handoffDtoHash,
    handoffMaterialArtifactHash: manifest.handoffMaterialArtifactHash,
    runId: manifest.runId,
    ...(manifest.taskId === undefined ? {} : { taskId: manifest.taskId }),
    runType: preparedHandoffRunType(manifest.runType),
    residentAgentId: manifest.residentAgentId,
    status: manifest.status,
    safeSummary: manifest.safeSummary,
    finalOutputStepId: manifest.finalOutputStepId,
    finalOutputEventId: manifest.finalOutputEventId,
    contextPackHashes: manifest.contextPackRefs.map((ref) => ref.contentHash),
    ...(manifest.promptArtifactHash === undefined ? {} : { promptArtifactHash: manifest.promptArtifactHash }),
    outputArtifactHashes: manifest.outputArtifacts.map((artifact) => artifact.artifactHash),
    toolRequestIds: [...manifest.toolRequestIds],
    sourceEventIds: [...manifest.sourceEventIds],
    relatedEventIds: [...manifest.relatedEventIds],
    ...(manifest.supersedesHandoffId === undefined ? {} : { supersedesHandoffId: manifest.supersedesHandoffId }),
    ...(manifest.supersedesEventId === undefined ? {} : { supersedesEventId: manifest.supersedesEventId })
  };
}

function preparedHandoffRunType(value: string): AgentSpecialistRunType {
  const runType = approvedAgentSpecialistRunTypes.find((candidate) => candidate === value);
  if (runType === undefined) {
    throw new Error("Specialist handoff manifest has an unsupported run type.");
  }
  return runType;
}

type AuthorityBoundPreparedPayload = Extract<
  KnowledgeEventOf<"agent.specialist-handoff.prepared">["payload"],
  { readonly manifestSchemaVersion: "agent-specialist-handoff-manifest.v2" }
>;

function compactAuthorityBoundHandoffBinding(
  manifest: AuthorityBoundSpecialistHandoffManifest,
  handoffManifestHash: `sha256:${string}`
): AuthorityBoundPreparedPayload {
  return Object.freeze({
    ...compactHandoffBinding(manifest, handoffManifestHash),
    manifestSchemaVersion: "agent-specialist-handoff-manifest.v2" as const,
    authorityBinding: manifest.authorityBinding
  }) as AuthorityBoundPreparedPayload;
}

function isAuthorityBoundHandoffPayload(value: unknown): value is AuthorityBoundPreparedPayload {
  return typeof value === "object" && value !== null &&
    (value as { readonly manifestSchemaVersion?: unknown }).manifestSchemaVersion === "agent-specialist-handoff-manifest.v2" &&
    typeof (value as { readonly authorityBinding?: unknown }).authorityBinding === "object";
}

function isAuthorityBoundManifest(value: unknown): value is AuthorityBoundSpecialistHandoffManifest {
  return typeof value === "object" && value !== null &&
    (value as { readonly schemaVersion?: unknown }).schemaVersion === "agent-specialist-handoff-manifest.v2" &&
    typeof (value as { readonly authorityBinding?: unknown }).authorityBinding === "object";
}

async function appendWithExactRaceRecovery<Event extends KnowledgeEvent>(input: {
  readonly ledger: EventLedger;
  readonly streamId: string;
  readonly expectedNextSequence: number;
  readonly event: AppendableKnowledgeEvent;
  readonly findExact: (events: readonly KnowledgeEvent[]) => Event | undefined;
  readonly validateReread?: (events: readonly KnowledgeEvent[]) => void;
  readonly conflictMessage: string;
}): Promise<Event> {
  try {
    return await input.ledger.append(input.event, { expectedNextSequence: input.expectedNextSequence }) as Event;
  } catch (error) {
    if (!isConcurrencyConflict(error)) throw error;
    const events = await input.ledger.readStream(input.streamId);
    input.validateReread?.(events);
    const exact = input.findExact(events);
    if (exact !== undefined) return exact;
    throw new Error(input.conflictMessage);
  }
}

async function appendOrReusePreparedHandoff(
  input: ResolvedRecordSpecialistHandoffInput,
  stream: readonly KnowledgeEvent[],
  binding: KnowledgeEventOf<"agent.specialist-handoff.prepared">["payload"],
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">
): Promise<KnowledgeEventOf<"agent.specialist-handoff.prepared">> {
  const prepared = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
    event.type === "agent.specialist-handoff.prepared" && event.payload.runId === input.runId
  );
  if (prepared.length > 0) {
    const exact = prepared.find((event) => sameCanonicalValue(event.payload, binding));
    if (exact !== undefined) {
      return exact;
    }
    if (binding.supersedesHandoffId === undefined) {
      throw new Error("Conflicting prepared specialist handoff exists on the run stream.");
    }
  }
  const event: AppendableKnowledgeEvent<"agent.specialist-handoff.prepared"> = {
    type: "agent.specialist-handoff.prepared",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: finalOutput.context.occurredAt,
      causationId: binding.supersedesEventId ?? finalOutput.id,
      correlationId: `corr_${input.runId}_handoff_prepared`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: binding
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_run_${input.runId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
      candidate.type === "agent.specialist-handoff.prepared" && sameCanonicalValue(candidate.payload, binding)
    ),
    validateReread: (events) => {
      const prepared = events.filter((candidate): candidate is KnowledgeEventOf<"agent.specialist-handoff.prepared"> => candidate.type === "agent.specialist-handoff.prepared");
      if (prepared.some((candidate) => candidate.payload.handoffId === binding.handoffId && !sameCanonicalValue(candidate.payload, binding)) ||
        (binding.supersedesHandoffId === undefined && prepared.some((candidate) => !sameCanonicalValue(candidate.payload, binding)))) {
        throw new Error("Conflicting prepared specialist handoff exists on the run stream.");
      }
    },
    conflictMessage: "Conflicting prepared specialist handoff exists on the run stream."
  });
}

async function appendOrReuseAuthorityBoundPreparedHandoff(
  input: ResolvedRecordSpecialistHandoffInput,
  stream: readonly KnowledgeEvent[],
  binding: AuthorityBoundPreparedPayload,
  finalOutput: KnowledgeEventOf<"agent.specialist-run.step.recorded">
): Promise<KnowledgeEventOf<"agent.specialist-handoff.prepared">> {
  const prepared = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
    event.type === "agent.specialist-handoff.prepared" && event.payload.runId === input.runId
  );
  const existing = prepared.find((event) => sameCanonicalValue(event.payload, binding));
  if (existing !== undefined) return existing;
  if (prepared.length > 0) throw new Error("Conflicting prepared specialist handoff exists on the run stream.");
  const event: AppendableKnowledgeEvent<"agent.specialist-handoff.prepared"> = {
    type: "agent.specialist-handoff.prepared",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: finalOutput.context.occurredAt,
      causationId: binding.supersedesEventId ?? finalOutput.id,
      correlationId: `corr_${input.runId}_handoff_prepared`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: binding
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_run_${input.runId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
      candidate.type === "agent.specialist-handoff.prepared" && sameCanonicalValue(candidate.payload, binding)
    ),
    validateReread: (events) => {
      if (events.some((candidate) =>
        candidate.type === "agent.specialist-handoff.prepared" &&
        candidate.payload.runId === input.runId &&
        !sameCanonicalValue(candidate.payload, binding)
      )) throw new Error("Conflicting prepared specialist handoff exists on the run stream.");
    },
    conflictMessage: "Conflicting prepared specialist handoff exists on the run stream."
  });
}

async function appendOrReuseRecordedHandoff(
  input: ResolvedRecordSpecialistHandoffInput,
  stream: readonly KnowledgeEvent[],
  binding: KnowledgeEventOf<"agent.specialist-handoff.prepared">["payload"],
  prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">
): Promise<KnowledgeEventOf<"agent.specialist-handoff.recorded">> {
  const existing = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
    event.type === "agent.specialist-handoff.recorded" && event.payload.runId === input.runId
  );
  if (existing.length > 0) {
    const exact = existing.find((event) =>
      event.payload.preparedEventId === prepared.id &&
      sameCanonicalValue(omitRecordedTimestamp(event.payload), binding)
    );
    if (exact !== undefined) {
      return exact;
    }
    if (binding.supersedesHandoffId === undefined) {
      throw new Error("Conflicting recorded specialist handoff exists on the run stream.");
    }
  }
  const verifiedAt = input.now();
  const event: AppendableKnowledgeEvent<"agent.specialist-handoff.recorded"> = {
    type: "agent.specialist-handoff.recorded",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: verifiedAt,
      causationId: prepared.id,
      correlationId: `corr_${input.runId}_handoff_recorded`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: {
      ...binding,
      preparedEventId: prepared.id,
      verifiedAt
    }
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_run_${input.runId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
      candidate.type === "agent.specialist-handoff.recorded" &&
      candidate.payload.preparedEventId === prepared.id &&
      sameCanonicalValue(omitRecordedTimestamp(candidate.payload), binding)
    ),
    validateReread: (events) => {
      const recorded = events.filter((candidate): candidate is KnowledgeEventOf<"agent.specialist-handoff.recorded"> => candidate.type === "agent.specialist-handoff.recorded");
      if (recorded.some((candidate) =>
        (candidate.payload.preparedEventId === prepared.id || candidate.payload.handoffId === binding.handoffId) &&
        (candidate.payload.preparedEventId !== prepared.id || !sameCanonicalValue(omitRecordedTimestamp(candidate.payload), binding))
      ) || (binding.supersedesHandoffId === undefined && recorded.some((candidate) => !sameCanonicalValue(omitRecordedTimestamp(candidate.payload), binding)))) {
        throw new Error("Conflicting recorded specialist handoff exists on the run stream.");
      }
    },
    conflictMessage: "Conflicting recorded specialist handoff exists on the run stream."
  });
}

async function appendOrReuseAuthorityBoundRecordedHandoff(
  input: ResolvedRecordSpecialistHandoffInput,
  stream: readonly KnowledgeEvent[],
  binding: AuthorityBoundPreparedPayload,
  prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">
): Promise<KnowledgeEventOf<"agent.specialist-handoff.recorded">> {
  if (!isAuthorityBoundHandoffPayload(prepared.payload) || !sameCanonicalValue(prepared.payload, binding)) {
    throw new Error("Authority-bound prepared handoff readback does not match the canonical binding.");
  }
  const existing = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
    event.type === "agent.specialist-handoff.recorded" && event.payload.runId === input.runId
  );
  const exact = existing.find((event) =>
    event.payload.preparedEventId === prepared.id &&
    isAuthorityBoundHandoffPayload(event.payload) &&
    sameCanonicalValue(omitRecordedTimestamp(event.payload), binding)
  );
  if (exact !== undefined) return exact;
  if (existing.length > 0) throw new Error("Conflicting recorded specialist handoff exists on the run stream.");
  const verifiedAt = input.now();
  const event: AppendableKnowledgeEvent<"agent.specialist-handoff.recorded"> = {
    type: "agent.specialist-handoff.recorded",
    version: 1,
    streamId: `agent_run_${input.runId}`,
    context: {
      actor: input.actor,
      occurredAt: verifiedAt,
      causationId: prepared.id,
      correlationId: `corr_${input.runId}_handoff_recorded`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: { ...binding, preparedEventId: prepared.id, verifiedAt }
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_run_${input.runId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
      candidate.type === "agent.specialist-handoff.recorded" &&
      candidate.payload.preparedEventId === prepared.id &&
      isAuthorityBoundHandoffPayload(candidate.payload) &&
      sameCanonicalValue(omitRecordedTimestamp(candidate.payload), binding)
    ),
    validateReread: (events) => {
      if (events.some((candidate) =>
        candidate.type === "agent.specialist-handoff.recorded" &&
        candidate.payload.runId === input.runId &&
        (candidate.payload.preparedEventId !== prepared.id || !isAuthorityBoundHandoffPayload(candidate.payload) || !sameCanonicalValue(omitRecordedTimestamp(candidate.payload), binding))
      )) throw new Error("Conflicting recorded specialist handoff exists on the run stream.");
    },
    conflictMessage: "Conflicting recorded specialist handoff exists on the run stream."
  });
}

async function resolveFinalizationReadback(
  ledger: EventLedger,
  result: RecordSpecialistHandoffResult
): Promise<{
  readonly manifest: SpecialistHandoffManifest;
  readonly recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">;
  readonly manifestStore: SpecialistHandoffManifestStore;
}> {
  assertManifestStoreAvailable(result.manifestStore);
  const suppliedRecorded = result.recorded;
  const stream = await ledger.readStream(`agent_run_${suppliedRecorded.payload.runId}`);
  const recorded = stream.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
    event.type === "agent.specialist-handoff.recorded" && event.id === suppliedRecorded.id
  );
  if (recorded === undefined || !sameCanonicalValue(recorded, suppliedRecorded)) {
    throw new Error("Finalization recorded event does not match ledger readback.");
  }
  const prepared = stream.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.prepared"> =>
    event.type === "agent.specialist-handoff.prepared" && event.id === recorded.payload.preparedEventId
  );
  if (prepared === undefined || !sameCanonicalValue(prepared, result.prepared)) {
    throw new Error("Finalization prepared event does not match ledger readback.");
  }
  const handoffManifestHash = contentHashFromLedger(recorded.payload.handoffManifestHash);
  const bytes = await result.manifestStore.get(handoffManifestHash);
  if (!Buffer.isBuffer(bytes)) {
    throw new Error("Finalization manifest readback did not return bytes.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Finalization manifest readback is malformed.");
  }
  if (hashSpecialistHandoffManifest(parsed) !== handoffManifestHash) {
    throw new Error("Finalization manifest hash does not match ledger readback.");
  }
  const handoff = verifySpecialistHandoffManifest({
    manifest: parsed,
    handoffManifestHash
  });
  const manifest = parsed as SpecialistHandoffManifest;
  if (!sameCanonicalValue(manifest, result.manifest) ||
    !sameCanonicalValue(handoff, result.handoff) ||
    !sameCanonicalValue(omitRecordedTimestamp(recorded.payload), compactHandoffBinding(manifest, handoffManifestHash))) {
    throw new Error("Finalization caller state does not match canonical ledger readback.");
  }
  const projection = await assertHandoffProjection(ledger, result.manifestStore, manifest.runId, manifest.taskId, "handoff-recorded", "task-completed");
  if (projection.selectedHandoff === undefined || !sameCanonicalValue(projection.selectedHandoff, handoff)) {
    throw new Error("Finalization handoff projection does not match canonical ledger readback.");
  }
  return Object.freeze({ manifest, recorded, manifestStore: result.manifestStore });
}

async function assertHandoffProjection(
  ledger: EventLedger,
  manifestStore: SpecialistHandoffManifestStore,
  runId: string,
  taskId: string | undefined,
  expectedState: "handoff-pending" | "handoff-recorded" | "task-completed",
  ...acceptedStates: readonly ("handoff-pending" | "handoff-recorded" | "task-completed")[]
) {
  const projection = await buildSpecialistHandoffProjection({
    events: await ledger.readAll(),
    manifestReader: manifestStore,
    runId,
    ...(taskId === undefined ? {} : { taskId })
  });
  const conflict = projection.diagnostics.find((diagnostic) => diagnostic.code.startsWith("conflicting-"));
  if (conflict !== undefined) {
    throw new Error(`Specialist handoff ${conflict.code} projection verification failed.`);
  }
  const legacyEquivalent = projection.state === "legacy-unbound" &&
    (expectedState === "handoff-recorded" || expectedState === "task-completed" || acceptedStates.includes("handoff-recorded") || acceptedStates.includes("task-completed"));
  if ((projection.state !== expectedState && !acceptedStates.some((state) => state === projection.state) && !legacyEquivalent) || projection.diagnostics.length > 0) {
    throw new Error(`Specialist handoff ${expectedState} projection verification failed.`);
  }
  return projection;
}

async function assertCompleteAuthorityBoundHandoffProjection(
  ledger: EventLedger,
  manifestStore: SpecialistHandoffManifestStore,
  manifest: AuthorityBoundSpecialistHandoffManifest,
  prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">,
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">,
  terminal: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">,
  taskStatus: KnowledgeEventOf<"agent.task.status.changed">
): Promise<SpecialistHandoffReadback> {
  const taskId = manifest.taskId;
  if (taskId === undefined) {
    throw new Error("Authority-bound complete handoff projection requires a ledger-bound task identity.");
  }
  const projection = await buildSpecialistHandoffProjection({
    events: await ledger.readAll(),
    manifestReader: manifestStore,
    runId: manifest.runId,
    taskId
  });
  const readback = projection.selectedReadback;
  if (
    projection.state !== "task-completed" ||
    projection.diagnostics.length > 0 ||
    projection.selectedHandoff === undefined ||
    readback === undefined ||
    !sameCanonicalValue(projection.selectedHandoff, manifest.handoff) ||
    readback.handoffId !== manifest.handoffId ||
    readback.taskId !== taskId ||
    readback.runId !== manifest.runId ||
    readback.manifestHash !== hashSpecialistHandoffManifest(manifest) ||
    readback.finalOutputStepId !== manifest.finalOutputStepId ||
    readback.finalOutputEventId !== manifest.finalOutputEventId ||
    readback.preparedEventId !== prepared.id ||
    readback.recordedEventId !== recorded.id ||
    readback.terminalRunEventId !== terminal.id ||
    readback.taskStatusEventId !== taskStatus.id ||
    !sameCanonicalValue(readback.authorityBinding, manifest.authorityBinding) ||
    readback.diagnostics.length !== 0
  ) {
    throw new Error("Authority-bound complete handoff projection verification failed.");
  }
  return readback;
}

async function assertPreparedHandoffProjection(
  ledger: EventLedger,
  manifestStore: SpecialistHandoffManifestStore,
  runId: string,
  taskId: string | undefined,
  preparedEventId: string
): Promise<void> {
  const projection = await buildSpecialistHandoffProjection({
    events: await ledger.readAll(),
    manifestReader: manifestStore,
    runId,
    ...(taskId === undefined ? {} : { taskId })
  });
  if (projection.diagnostics.length > 0 || !projection.history.some((entry) => entry.preparedEventId === preparedEventId)) {
    throw new Error(`Specialist handoff prepared projection verification failed: ${projection.diagnostics.map((item) => `${item.code}:${item.message}`).join(",") || "missing-prepared"}.`);
  }
}

async function appendOrReuseTerminalRun(
  input: Pick<FinalizeSpecialistRunAfterHandoffInput, "ledger" | "actor" | "now">,
  manifest: SpecialistHandoffManifest | AuthorityBoundSpecialistHandoffManifest,
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">,
  stream: readonly KnowledgeEvent[]
): Promise<KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">> {
  const terminal = stream.filter((event): event is KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed"> =>
    event.type === "agent.specialist-run.completed" || event.type === "agent.specialist-run.failed"
  );
  const expectedType = manifest.status === "failed" ? "agent.specialist-run.failed" : "agent.specialist-run.completed";
  if (terminal.length > 0) {
    const exact = terminal.find((event) => terminalMatchesRecordedHandoff(event, manifest, recorded));
    if (exact !== undefined && terminal.length === 1) return exact;
    throw new Error("Conflicting terminal specialist run event exists on the run stream.");
  }
  const commonContext = {
    actor: input.actor,
    occurredAt: input.now(),
    causationId: recorded.id,
    correlationId: `corr_${manifest.runId}_${manifest.status === "failed" ? "failed" : "completed"}`,
    coreVersion: agentCoreVersion,
    packVersions: agentPackVersions
  };
  if (expectedType === "agent.specialist-run.failed") {
    const failure = manifest.failure;
    if (failure === undefined) throw new Error("A verified failed handoff must include failure details.");
    const event: AppendableKnowledgeEvent<"agent.specialist-run.failed"> = {
      type: "agent.specialist-run.failed",
      version: 1,
      streamId: `agent_run_${manifest.runId}`,
      context: commonContext,
      payload: {
        runId: manifest.runId,
        failedAt: commonContext.occurredAt,
        category: failure.category as AgentFailureCategory,
        message: failure.safeSummary,
        retryable: failure.retryable,
        allowedActions: ["inspect-handoff"],
        relatedEventIds: [recorded.id]
      }
    };
    return await appendWithExactRaceRecovery({
      ledger: input.ledger,
      streamId: `agent_run_${manifest.runId}`,
      expectedNextSequence: expectedNextSequenceFromStream(stream),
      event,
      findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-run.failed"> =>
        candidate.type === "agent.specialist-run.failed" && terminalMatchesRecordedHandoff(candidate, manifest, recorded)
      ),
      validateReread: (events) => assertNoConflictingTerminal(events, manifest, recorded),
      conflictMessage: "Conflicting terminal specialist run event exists on the run stream."
    });
  }
  const event: AppendableKnowledgeEvent<"agent.specialist-run.completed"> = {
    type: "agent.specialist-run.completed",
    version: 1,
    streamId: `agent_run_${manifest.runId}`,
    context: commonContext,
    payload: {
      runId: manifest.runId,
      completedAt: commonContext.occurredAt,
      outputArtifactHashes: manifest.outputArtifacts.map((artifact) => artifact.artifactHash),
      relatedEventIds: [recorded.id],
      summary: manifest.safeSummary
    }
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_run_${manifest.runId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.specialist-run.completed"> =>
      candidate.type === "agent.specialist-run.completed" && terminalMatchesRecordedHandoff(candidate, manifest, recorded)
    ),
    validateReread: (events) => assertNoConflictingTerminal(events, manifest, recorded),
    conflictMessage: "Conflicting terminal specialist run event exists on the run stream."
  });
}

function terminalMatchesRecordedHandoff(
  event: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">,
  manifest: SpecialistHandoffManifest | AuthorityBoundSpecialistHandoffManifest,
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">
): boolean {
  if (event.context.causationId !== recorded.id || event.payload.runId !== manifest.runId) return false;
  if (manifest.status === "failed") {
    return event.type === "agent.specialist-run.failed" &&
      event.payload.category === manifest.failure?.category &&
      event.payload.message === manifest.failure?.safeSummary &&
      event.payload.retryable === manifest.failure.retryable &&
      sameOrderedStrings(event.payload.allowedActions, ["inspect-handoff"]) &&
      sameOrderedStrings(event.payload.relatedEventIds ?? [], [recorded.id]);
  }
  return event.type === "agent.specialist-run.completed" &&
    event.payload.summary === manifest.safeSummary &&
    sameOrderedStrings(event.payload.outputArtifactHashes, manifest.outputArtifacts.map((artifact) => artifact.artifactHash)) &&
    sameOrderedStrings(event.payload.relatedEventIds ?? [], [recorded.id]);
}

function assertNoConflictingTerminal(
  events: readonly KnowledgeEvent[],
  manifest: SpecialistHandoffManifest | AuthorityBoundSpecialistHandoffManifest,
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">
): void {
  if (events.some((event) =>
    (event.type === "agent.specialist-run.completed" || event.type === "agent.specialist-run.failed") &&
    !terminalMatchesRecordedHandoff(event, manifest, recorded)
  )) {
    throw new Error("Conflicting terminal specialist run event exists on the run stream.");
  }
}

function assertAuthorityBoundTaskLifecycle(
  lifecycle: MountedHandoffTaskLifecycle,
  input: Pick<RecordSpecialistHandoffInput, "runId" | "taskId">,
  runType: string
): void {
  if (
    input.taskId === undefined ||
    lifecycle.taskId !== input.taskId ||
    lifecycle.runId !== input.runId ||
    lifecycle.runType !== runType
  ) {
    throw new Error("Authority-bound specialist handoff lifecycle does not match the approved task run.");
  }
}

async function appendOrReuseAuthorityBoundOrchestrationCompleted(
  input: Pick<FinalizeSpecialistRunAfterHandoffInput, "ledger" | "actor" | "now">,
  manifest: AuthorityBoundSpecialistHandoffManifest,
  prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">,
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">,
  terminal: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">,
  lifecycle: MountedHandoffTaskLifecycle,
  stream: readonly KnowledgeEvent[]
): Promise<KnowledgeEventOf<"agent.task.orchestration.completed">> {
  assertAuthorityBoundTaskLifecycle(lifecycle, manifest, manifest.runType);
  const existing = stream.filter((event): event is KnowledgeEventOf<"agent.task.orchestration.completed"> =>
    event.type === "agent.task.orchestration.completed" &&
    event.payload.taskId === lifecycle.taskId &&
    event.payload.runType === lifecycle.runType &&
    event.payload.attemptId === lifecycle.attemptId &&
    event.payload.retryGeneration === lifecycle.retryGeneration
  );
  const exact = existing.find((event) => authorityBoundOrchestrationMatches(
    event,
    manifest,
    prepared,
    recorded,
    terminal,
    lifecycle
  ));
  if (exact !== undefined) {
    if (existing.some((event) => event.id !== exact.id && !authorityBoundOrchestrationMatches(
      event,
      manifest,
      prepared,
      recorded,
      terminal,
      lifecycle
    ))) {
      throw new Error("Conflicting authority-bound task orchestration completion exists for the durable handoff.");
    }
    return exact;
  }
  if (existing.length > 0) {
    throw new Error("Conflicting authority-bound task orchestration completion exists for the durable handoff.");
  }
  const completedAt = input.now();
  const event: AppendableKnowledgeEvent<"agent.task.orchestration.completed"> = {
    type: "agent.task.orchestration.completed",
    version: 1,
    streamId: taskOrchestrationStreamId(lifecycle.taskId, lifecycle.runType),
    context: {
      actor: input.actor,
      occurredAt: completedAt,
      causationId: terminal.id,
      correlationId: `corr_${manifest.runId}_authority_bound_orchestration_completion`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: {
      taskId: lifecycle.taskId,
      runType: lifecycle.runType,
      attemptId: lifecycle.attemptId,
      retryGeneration: lifecycle.retryGeneration,
      runId: lifecycle.runId,
      completedAt,
      specialistRunCompletedEventId: terminal.id,
      finalOutputStepEventId: manifest.finalOutputEventId,
      handoffPreparedEventId: prepared.id,
      handoffRecordedEventId: recorded.id,
      handoffReadback: {
        handoffId: manifest.handoffId,
        handoffManifestHash: hashSpecialistHandoffManifest(manifest),
        handoffRecordedEventId: recorded.id,
        verifiedAt: recorded.payload.verifiedAt
      }
    }
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: taskOrchestrationStreamId(lifecycle.taskId, lifecycle.runType),
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.task.orchestration.completed"> =>
      candidate.type === "agent.task.orchestration.completed" && authorityBoundOrchestrationMatches(
        candidate,
        manifest,
        prepared,
        recorded,
        terminal,
        lifecycle
      )
    ),
    validateReread: (events) => {
      const completions = events.filter((candidate): candidate is KnowledgeEventOf<"agent.task.orchestration.completed"> =>
        candidate.type === "agent.task.orchestration.completed" &&
        candidate.payload.taskId === lifecycle.taskId &&
        candidate.payload.runType === lifecycle.runType &&
        candidate.payload.attemptId === lifecycle.attemptId &&
        candidate.payload.retryGeneration === lifecycle.retryGeneration
      );
      if (completions.some((candidate) => !authorityBoundOrchestrationMatches(
        candidate,
        manifest,
        prepared,
        recorded,
        terminal,
        lifecycle
      ))) {
        throw new Error("Conflicting authority-bound task orchestration completion exists for the durable handoff.");
      }
    },
    conflictMessage: "Conflicting authority-bound task orchestration completion exists for the durable handoff."
  });
}

function authorityBoundOrchestrationMatches(
  event: KnowledgeEventOf<"agent.task.orchestration.completed">,
  manifest: AuthorityBoundSpecialistHandoffManifest,
  prepared: KnowledgeEventOf<"agent.specialist-handoff.prepared">,
  recorded: KnowledgeEventOf<"agent.specialist-handoff.recorded">,
  terminal: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">,
  lifecycle: MountedHandoffTaskLifecycle
): boolean {
  return event.context.causationId === terminal.id &&
    event.payload.taskId === lifecycle.taskId &&
    event.payload.runType === lifecycle.runType &&
    event.payload.attemptId === lifecycle.attemptId &&
    event.payload.retryGeneration === lifecycle.retryGeneration &&
    event.payload.runId === lifecycle.runId &&
    event.payload.specialistRunCompletedEventId === terminal.id &&
    event.payload.finalOutputStepEventId === manifest.finalOutputEventId &&
    event.payload.handoffPreparedEventId === prepared.id &&
    event.payload.handoffRecordedEventId === recorded.id &&
    event.payload.handoffReadback.handoffId === manifest.handoffId &&
    event.payload.handoffReadback.handoffManifestHash === hashSpecialistHandoffManifest(manifest) &&
    event.payload.handoffReadback.handoffRecordedEventId === recorded.id &&
    event.payload.handoffReadback.verifiedAt === recorded.payload.verifiedAt;
}

async function appendOrReuseAuthorityBoundTaskStatus(
  input: Pick<FinalizeSpecialistRunAfterHandoffInput, "ledger" | "actor" | "now">,
  manifest: AuthorityBoundSpecialistHandoffManifest,
  terminal: KnowledgeEventOf<"agent.specialist-run.completed"> | KnowledgeEventOf<"agent.specialist-run.failed">,
  orchestration: KnowledgeEventOf<"agent.task.orchestration.completed">,
  stream: readonly KnowledgeEvent[]
): Promise<KnowledgeEventOf<"agent.task.status.changed">> {
  const taskId = manifest.taskId;
  if (taskId === undefined) {
    throw new Error("Authority-bound specialist handoff completion requires a ledger-bound task identity.");
  }
  const status = terminal.type === "agent.specialist-run.failed" ? "failed" : "completed";
  const taskStatuses = stream.filter((event): event is KnowledgeEventOf<"agent.task.status.changed"> =>
    event.type === "agent.task.status.changed"
  );
  const exact = taskStatuses.find((event) => authorityBoundTaskStatusMatches(event, taskId, manifest.runId, status, orchestration.id));
  if (exact !== undefined) {
    assertNoConflictingAuthorityBoundTaskStatus(taskStatuses, taskId, manifest.runId, orchestration.id, exact.id);
    return exact;
  }
  assertNoConflictingAuthorityBoundTaskStatus(taskStatuses, taskId, manifest.runId, orchestration.id);
  const occurredAt = input.now();
  const event: AppendableKnowledgeEvent<"agent.task.status.changed"> = {
    type: "agent.task.status.changed",
    version: 1,
    streamId: `agent_task_${taskId}`,
    context: {
      actor: input.actor,
      occurredAt,
      causationId: orchestration.id,
      correlationId: `corr_${manifest.runId}_authority_bound_task_${status}`,
      coreVersion: agentCoreVersion,
      packVersions: agentPackVersions
    },
    payload: {
      taskId,
      status,
      changedBy: input.actor.id,
      reason: `Task transitioned to ${status} after authority-bound specialist handoff readback.`,
      runId: manifest.runId
    }
  };
  return await appendWithExactRaceRecovery({
    ledger: input.ledger,
    streamId: `agent_task_${taskId}`,
    expectedNextSequence: expectedNextSequenceFromStream(stream),
    event,
    findExact: (events) => events.find((candidate): candidate is KnowledgeEventOf<"agent.task.status.changed"> =>
      candidate.type === "agent.task.status.changed" && authorityBoundTaskStatusMatches(candidate, taskId, manifest.runId, status, orchestration.id)
    ),
    validateReread: (events) => assertNoConflictingAuthorityBoundTaskStatus(
      events.filter((candidate): candidate is KnowledgeEventOf<"agent.task.status.changed"> => candidate.type === "agent.task.status.changed"),
      taskId,
      manifest.runId,
      orchestration.id
    ),
    conflictMessage: "Conflicting authority-bound task status terminal exists for the durable handoff."
  });
}

function authorityBoundTaskStatusMatches(
  event: KnowledgeEventOf<"agent.task.status.changed">,
  taskId: string,
  runId: string,
  status: "completed" | "failed",
  terminalEventId: string
): boolean {
  return event.payload.taskId === taskId &&
    event.payload.runId === runId &&
    event.payload.status === status &&
    event.context.causationId === terminalEventId;
}

function assertNoConflictingAuthorityBoundTaskStatus(
  statuses: readonly KnowledgeEventOf<"agent.task.status.changed">[],
  taskId: string,
  runId: string,
  terminalEventId: string,
  exactEventId?: string
): void {
  const terminalStatuses = new Set(["completed", "waiting-for-approval", "blocked", "failed", "canceled"]);
  if (statuses.some((event) =>
    event.id !== exactEventId &&
    terminalStatuses.has(event.payload.status) &&
    (event.payload.taskId === taskId && (event.payload.status === "canceled" || event.payload.runId === runId)) &&
    event.context.causationId !== terminalEventId &&
    !(event.payload.status === "waiting-for-approval" && statuses.some((later) =>
      later.sequence > event.sequence &&
      later.payload.taskId === taskId &&
      later.payload.runId === runId &&
      later.payload.status === "running"
    ))
  )) {
    throw new Error("Conflicting authority-bound task status terminal exists for the durable handoff.");
  }
}

function omitRecordedTimestamp(payload: KnowledgeEventOf<"agent.specialist-handoff.recorded">["payload"]) {
  const { preparedEventId: _preparedEventId, verifiedAt: _verifiedAt, ...binding } = payload;
  return binding;
}

function sameCanonicalValue(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return canonicalSpecialistHandoffJson(left).equals(canonicalSpecialistHandoffJson(right));
}

function assertManifestStoreAvailable(store: SpecialistHandoffManifestStore): void {
  if (typeof store?.put !== "function" || typeof store?.get !== "function") {
    throw new Error("Specialist handoff manifest store get dependency is unavailable.");
  }
}

export function hashSpecialistLocalArtifact(value: unknown): `sha256:${string}` {
  return hashSpecialistArtifactBytes(serializeSpecialistLocalArtifact(value));
}

export function serializeSpecialistLocalArtifact(value: unknown): Buffer {
  return Buffer.from(stableSpecialistJson(normalizeSpecialistJsonValue(value, "Specialist derivative artifact")), "utf8");
}

export function normalizeSpecialistJsonValue(value: unknown, label: string): unknown {
  return normalizeSpecialistJsonValueInner(value, label, new WeakSet<object>());
}

export function assertSpecialistDerivativeStoreAvailable(input: SpecialistRunnerBaseInput): void {
  if (input.derivativeStore === undefined || typeof input.derivativeStore.put !== "function") {
    throw new Error("Specialist derivative artifact store is required before model invocation.");
  }
}

export function createSpecialistDerivativeArtifactStore(
  blobStore: SpecialistMountedDerivativeBlobStore
): SpecialistDerivativeArtifactStore {
  if (blobStore === undefined || typeof blobStore.put !== "function") {
    throw new Error("Mounted derivative blob store is required.");
  }
  return Object.freeze({
    async put(content: Buffer): Promise<{ readonly contentHash: `sha256:${string}`; readonly sizeBytes: number }> {
      const stored = normalizeMountedDerivativeStoreResult(await blobStore.put(content));
      return Object.freeze({
        contentHash: stored.contentHash,
        sizeBytes: stored.sizeBytes
      });
    }
  });
}

export async function writeSpecialistDerivativeArtifact(input: {
  readonly derivativeStore?: SpecialistDerivativeArtifactStore | undefined;
  readonly artifactKind: string;
  readonly payload: unknown;
}): Promise<StoredSpecialistDerivativeArtifact> {
  if (input.derivativeStore === undefined || typeof input.derivativeStore.put !== "function") {
    throw new Error(`Specialist derivative artifact store is required before writing ${input.artifactKind}.`);
  }
  const bytes = serializeSpecialistLocalArtifact(input.payload);
  const expectedHash = hashSpecialistArtifactBytes(bytes);
  const stored = normalizeDerivativeStoreResult(
    await input.derivativeStore.put(bytes),
    input.artifactKind
  );
  if (!/^sha256:[a-f0-9]{64}$/.test(stored.contentHash)) {
    throw new Error(`Specialist derivative store returned an invalid hash for ${input.artifactKind}.`);
  }
  if (stored.contentHash !== expectedHash) {
    throw new Error(`Specialist derivative store returned a stale hash for ${input.artifactKind}.`);
  }
  if (stored.sizeBytes !== bytes.byteLength) {
    throw new Error(`Specialist derivative store returned a stale byte count for ${input.artifactKind}.`);
  }
  return Object.freeze({ artifactHash: stored.contentHash, sizeBytes: stored.sizeBytes });
}

function normalizeDerivativeStoreResult(
  value: unknown,
  artifactKind: string
): { readonly contentHash: `sha256:${string}`; readonly sizeBytes: number } {
  const normalized = normalizeSpecialistJsonValue(
    value,
    `Specialist derivative store result for ${artifactKind}`
  );
  if (normalized === null || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new Error(`Specialist derivative store result for ${artifactKind} must be a plain object.`);
  }
  const record = normalized as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "contentHash" || keys[1] !== "sizeBytes") {
    throw new Error(`Specialist derivative store result for ${artifactKind} must contain exactly contentHash and sizeBytes.`);
  }
  const contentHash = record.contentHash;
  const sizeBytes = record.sizeBytes;
  if (typeof contentHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(contentHash)) {
    throw new Error(`Specialist derivative store returned an invalid hash for ${artifactKind}.`);
  }
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new Error(`Specialist derivative store returned an invalid byte count for ${artifactKind}.`);
  }
  return Object.freeze({
    contentHash: contentHash as `sha256:${string}`,
    sizeBytes
  });
}

function normalizeMountedDerivativeStoreResult(
  value: unknown
): { readonly contentHash: `sha256:${string}`; readonly sizeBytes: number } {
  const normalized = normalizeSpecialistJsonValue(
    value,
    "Mounted specialist derivative blob store result"
  );
  if (normalized === null || typeof normalized !== "object" || Array.isArray(normalized)) {
    throw new Error("Mounted specialist derivative blob store result must be a plain object.");
  }
  const record = normalized as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.length !== 3 ||
    keys[0] !== "contentHash" ||
    keys[1] !== "path" ||
    keys[2] !== "sizeBytes"
  ) {
    throw new Error("Mounted specialist derivative blob store result must contain contentHash, path, and sizeBytes.");
  }
  const contentHash = record.contentHash;
  const sizeBytes = record.sizeBytes;
  const path = record.path;
  if (typeof contentHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(contentHash)) {
    throw new Error("Mounted specialist derivative blob store returned an invalid hash.");
  }
  if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new Error("Mounted specialist derivative blob store returned an invalid byte count.");
  }
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("Mounted specialist derivative blob store returned an invalid path marker.");
  }
  return Object.freeze({
    contentHash: contentHash as `sha256:${string}`,
    sizeBytes
  });
}

function hashSpecialistArtifactBytes(bytes: Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function normalizeSpecialistJsonValueInner(value: unknown, label: string, seen: WeakSet<object>): unknown {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`${label} must not contain non-finite numbers.`);
      }
      return value;
    case "object":
      if (Array.isArray(value)) {
        return normalizeSpecialistJsonArray(value, label, seen);
      }
      return normalizeSpecialistJsonObject(value, label, seen);
    default:
      throw new Error(`${label} must be JSON-serializable.`);
  }
}

function normalizeSpecialistJsonArray(value: readonly unknown[], label: string, seen: WeakSet<object>): readonly unknown[] {
  if (seen.has(value)) {
    throw new Error(`${label} contains a cycle.`);
  }
  seen.add(value);
  try {
    rejectSymbolKeys(value, label);
    const ownNames = Object.getOwnPropertyNames(value);
    const allowed = new Set(["length", ...Array.from({ length: value.length }, (_, index) => String(index))]);
    for (const key of ownNames) {
      if (!allowed.has(key)) {
        throw new Error(`${label} contains an unsupported array property.`);
      }
    }
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    if (lengthDescriptor === undefined || !("value" in lengthDescriptor) || typeof lengthDescriptor.value !== "number") {
      throw new Error(`${label} has an invalid array length descriptor.`);
    }
    const items: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined) {
        throw new Error(`${label} must not contain sparse arrays.`);
      }
      if (!descriptor.enumerable || !("value" in descriptor)) {
        throw new Error(`${label} array items must be enumerable data properties.`);
      }
      items.push(normalizeSpecialistJsonValueInner(descriptor.value, `${label}[${index}]`, seen));
    }
    return Object.freeze(items);
  } finally {
    seen.delete(value);
  }
}

function normalizeSpecialistJsonObject(value: object, label: string, seen: WeakSet<object>): Readonly<Record<string, unknown>> {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${label} must use plain JSON objects.`);
  }
  if (seen.has(value)) {
    throw new Error(`${label} contains a cycle.`);
  }
  seen.add(value);
  try {
    rejectSymbolKeys(value, label);
    const enumerableKeys = Object.keys(value);
    const ownNames = Object.getOwnPropertyNames(value);
    if (ownNames.length !== enumerableKeys.length) {
      throw new Error(`${label} must not contain non-enumerable properties.`);
    }
    const clone: Record<string, unknown> = {};
    for (const key of enumerableKeys) {
      if (unsafeJsonObjectKeys.has(key)) {
        throw new Error(`${label} contains an unsafe key.`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        throw new Error(`${label} must contain only own enumerable data properties.`);
      }
      clone[key] = normalizeSpecialistJsonValueInner(descriptor.value, `${label}.${key}`, seen);
    }
    return Object.freeze(clone);
  } finally {
    seen.delete(value);
  }
}

function rejectSymbolKeys(value: object, label: string): void {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${label} must not contain symbol-keyed properties.`);
  }
}

function stableSpecialistJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
    case "boolean":
    case "number":
      return JSON.stringify(value);
    case "object":
      if (Array.isArray(value)) {
        return `[${stableSpecialistJsonArray(value)}]`;
      }
      return stableSpecialistObjectJson(value);
    default:
      throw new Error("Specialist derivative artifacts must be JSON-serializable.");
  }
}

function stableSpecialistJsonArray(value: readonly unknown[]): string {
  const parts: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new Error("Specialist derivative artifact array was not normalized.");
    }
    parts.push(stableSpecialistJson(descriptor.value));
  }
  return parts.join(",");
}

function stableSpecialistObjectJson(value: object): string {
  const entries = Object.keys(value).sort().map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new Error("Specialist derivative artifact object was not normalized.");
    }
    return `${JSON.stringify(key)}:${stableSpecialistJson(descriptor.value)}`;
  });
  return `{${entries.join(",")}}`;
}

export function governanceLockIsActive(
  contextPackRefs: readonly ContextPackRef[],
  resolvedContextPacks: readonly ResolvedContextPack[] = []
): boolean {
  const resolvedActive = resolvedContextPacks.some((resolved) => {
    if (resolved.ref.contextPackId !== "governance-locks.v1" ||
      !contextPackRefs.some((ref) => ref.contextPackId === resolved.ref.contextPackId &&
        ref.contentHash === resolved.ref.contentHash)) {
      return false;
    }
    const payload = resolved.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return true;
    const items = (payload as Readonly<Record<string, unknown>>)["items"];
    if (items === null || typeof items !== "object" || Array.isArray(items)) return true;
    const activeLocks = (items as Readonly<Record<string, unknown>>)["activeLocks"];
    return !Array.isArray(activeLocks) || activeLocks.length > 0;
  });
  if (resolvedActive) return true;
  return contextPackRefs.some((ref) =>
    ref.contextPackId === "governance-locks.v1" &&
    (
      typedGovernanceLockIsActive(ref) ||
      /\b(?:active|present|open|blocking)\b.{0,80}\b(?:governance|legal|export|quarantine|sensitive|provider-transfer|policy|data-loss)?[-\s]?lock\b/i.test(ref.safeSummary)
    )
  );
}

function typedGovernanceLockIsActive(ref: ContextPackRef): boolean {
  return (ref.stalenessInputs ?? []).some((input) =>
    /^(?:active-)?(?:governance|legal|export|quarantine|sensitive|provider-transfer|policy|data-loss)?-?lock(?:-active)?$/i.test(input.kind) ||
    (/^active-lock-count$/i.test(input.kind) && Number(input.value) > 0)
  );
}

function sameOrderedStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
