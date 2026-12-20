import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentToolGateway,
  hashAgentToolPreview,
  promptArtifactAuditMetadata,
  providerDescriptorToCapabilityDescriptor,
  type PromptArtifactEnvelope,
  type ProviderDescriptor,
  type ProviderSetupCard
} from "../../agent/src/index.js";
import {
  rebuildProviderByteTransferCurrentPreview,
  type RebuildProviderByteTransferCurrentPreviewInput
} from "../../agent/src/adapters/provider-byte-transfer.js";
import type { SpecialistRunnerProviderTransferApprovalProof } from "../../agent/src/specialist-runner-kernel.js";
import type { ActorRef, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { buildLocalAgentProviderReadiness } from "./agent-provider-readiness.js";
import { serializeMountedTaskArtifactEffect } from "./mounted-task-effect-coordination.js";
import type { LocalRuntimeHandle } from "./runtime-factory.js";
import { buildAgentProjection } from "../../agent/src/projection.js";

const residentAgentId = "agent_default";
const transferToolId = "provider.bytes.transfer";
const transferToolVersion = "0.1.0";

export interface MountedAdvisoryLiveEvidence {
  readonly evidenceId: string;
  readonly evidenceEventId: string;
  readonly linkEventId: string;
  readonly contentHash: `sha256:${string}`;
  readonly mediaType?: string;
  readonly sizeBytes?: number;
  readonly sourceCollectionId: string;
  readonly importBatchId: string;
}

export interface MountedAdvisoryLiveModel {
  readonly operator: ActorRef;
  readonly provider: { describe(): ProviderDescriptor };
  readonly modelFamily: string;
  readonly credentialRef: {
    readonly providerId: string;
    readonly credentialRefId: string;
    readonly kind: "api-key-bearer";
  };
}

export function mountedAdvisoryTransferToolRequestId(runId: string): string {
  return `toolreq_provider_transfer_${runId}`;
}

export function mountedAdvisoryProviderJobId(runId: string): string {
  return `provider_advisory_${runId}`;
}

export async function mountedAdvisoryLiveReadiness(input: {
  readonly handle: LocalRuntimeHandle;
  readonly now: () => string;
  readonly providerId: string;
}): Promise<{
  readonly dto: Awaited<ReturnType<typeof buildLocalAgentProviderReadiness>>;
  readonly card: ProviderSetupCard;
}> {
  const dto = await buildLocalAgentProviderReadiness({
    cwd: input.handle.config.cwd,
    now: input.now
  });
  const card = dto.cards.find((candidate) => candidate.providerId === input.providerId);
  if (card === undefined || card.state !== "requires-byte-transfer-approval" ||
    card.requiredApprovalClass !== "provider-byte-transfer" ||
    card.credentialHealth !== "local-binding-healthy") {
    throw new Error("live-advisory-provider-not-ready");
  }
  return Object.freeze({ dto, card });
}

export function exactMountedAdvisoryProviderApproval(input: {
  readonly events: readonly KnowledgeEvent[];
  readonly operator: ActorRef;
  readonly providerId: string;
  readonly adapterVersion: string;
  readonly runId: string;
  readonly evidence: readonly MountedAdvisoryLiveEvidence[];
}): KnowledgeEventOf<"ingestion.provider.approved"> {
  if (input.operator.kind !== "human") {
    throw new Error("Live advisory transfer requires the configured human operator.");
  }
  if (input.evidence.length === 0) {
    throw new Error("Live advisory transfer requires exact mounted evidence.");
  }
  const sourceCollectionId = input.evidence[0]!.sourceCollectionId;
  const importBatchId = input.evidence[0]!.importBatchId;
  if (input.evidence.some((binding) =>
    binding.sourceCollectionId !== sourceCollectionId || binding.importBatchId !== importBatchId
  )) {
    throw new Error("Live advisory transfer requires evidence from one approved import batch.");
  }
  const providerJobId = mountedAdvisoryProviderJobId(input.runId);
  const matches = input.events.filter((event): event is KnowledgeEventOf<"ingestion.provider.approved"> =>
    event.type === "ingestion.provider.approved" &&
    event.payload.providerJobId === providerJobId &&
    event.payload.sourceCollectionId === sourceCollectionId &&
    event.payload.importBatchId === importBatchId &&
    event.payload.provider.name === input.providerId &&
    event.payload.provider.version === input.adapterVersion &&
    event.payload.approvedBy === input.operator.id &&
    event.context.actor.kind === "human" &&
    event.context.actor.id === input.operator.id
  );
  if (matches.length !== 1) {
    throw new Error("Live advisory transfer requires one human provider approval for this run and import batch.");
  }
  return matches[0]!;
}

export async function buildMountedAdvisoryTransferPreviewInput(input: {
  readonly handle: LocalRuntimeHandle;
  readonly now: () => string;
  readonly taskId: string;
  readonly runId: string;
  readonly model: MountedAdvisoryLiveModel;
  readonly evidence: readonly MountedAdvisoryLiveEvidence[];
  readonly promptArtifact: PromptArtifactEnvelope;
}): Promise<RebuildProviderByteTransferCurrentPreviewInput> {
  const events = await input.handle.ledger.readAll();
  const descriptor = input.model.provider.describe();
  const capability = providerDescriptorToCapabilityDescriptor(descriptor);
  const readiness = await mountedAdvisoryLiveReadiness({
    handle: input.handle,
    now: input.now,
    providerId: descriptor.providerId
  });
  const approval = exactMountedAdvisoryProviderApproval({
    events,
    operator: input.model.operator,
    providerId: descriptor.providerId,
    adapterVersion: descriptor.adapterVersion,
    runId: input.runId,
    evidence: input.evidence
  });
  const evidenceBindings = input.evidence.map((binding) => {
    if (binding.sizeBytes === undefined || binding.mediaType === undefined) {
      throw new Error("Live advisory transfer requires exact evidence size and media type.");
    }
    return Object.freeze({
      evidenceId: binding.evidenceId,
      evidenceEventId: binding.evidenceEventId,
      linkEventId: binding.linkEventId,
      contentHash: binding.contentHash,
      byteCount: binding.sizeBytes,
      mediaType: binding.mediaType
    });
  });
  return Object.freeze({
    ledger: input.handle.ledger,
    reviewer: input.model.operator,
    residentAgentId,
    taskId: input.taskId,
    providerJobId: approval.payload.providerJobId,
    sourceCollectionId: approval.payload.sourceCollectionId,
    importBatchId: approval.payload.importBatchId,
    providerId: descriptor.providerId,
    approvalEventId: approval.id,
    credentialRefId: input.model.credentialRef.credentialRefId,
    evidenceBindings: Object.freeze(evidenceBindings),
    approvedProviderCapability: capability,
    approvedProviderReadiness: readiness.card,
    approvedPromptArtifact: promptArtifactAuditMetadata(input.promptArtifact),
    excerptPolicy: "send-full-technically-eligible" as const,
    providerRegistry: { require: () => capability },
    readProviderReadiness: async () => readiness.dto,
    readPromptArtifactAudit: async () => promptArtifactAuditMetadata(input.promptArtifact),
    toolRequestId: mountedAdvisoryTransferToolRequestId(input.runId),
    toolId: transferToolId,
    toolVersion: transferToolVersion,
    runId: input.runId
  });
}

export interface MountedPrrAdvisoryResumeFields {
  readonly schemaVersion: "mounted-prr-advisory-resume.v1";
  readonly runId: string;
  readonly taskId: string;
  readonly prrRequestId: string;
  readonly correspondenceId: string;
  readonly jurisdictionRuleRefs: readonly string[];
  readonly artifactHash: `sha256:${string}`;
}

function mountedPrrAdvisoryResumeRoot(handle: LocalRuntimeHandle): string {
  const mounted = handle.mountedWorkspace;
  if (mounted === undefined) {
    throw new Error("Live PRR advisory resume requires a mounted portable workspace.");
  }
  return join(mounted.paths.derivativeRoot, "mounted-prr-advisory-resume");
}

function mountedPrrAdvisoryResumeBytes(fields: Omit<MountedPrrAdvisoryResumeFields, "artifactHash">): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: "mounted-prr-advisory-resume.v1",
    runId: fields.runId,
    taskId: fields.taskId,
    prrRequestId: fields.prrRequestId,
    correspondenceId: fields.correspondenceId,
    jurisdictionRuleRefs: [...fields.jurisdictionRuleRefs]
  }));
}

function sameOrderedHashes(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return left !== undefined && left.length === right.length && left.every((value, index) => value === right[index]);
}

export async function writeMountedPrrAdvisoryResumeFields(input: {
  readonly handle: LocalRuntimeHandle;
  readonly taskId: string;
  readonly runId: string;
  readonly prrRequestId: string;
  readonly correspondenceId: string;
  readonly jurisdictionRuleRefs: readonly string[];
}): Promise<MountedPrrAdvisoryResumeFields> {
  if (!/^run_[a-zA-Z0-9_-]+$/.test(input.runId) || !/^task_[a-zA-Z0-9_-]+$/.test(input.taskId) ||
    !/^prr_[a-zA-Z0-9_-]+$/.test(input.prrRequestId) || !/^corr_[a-zA-Z0-9_-]+$/.test(input.correspondenceId) ||
    input.jurisdictionRuleRefs.length === 0 ||
    input.jurisdictionRuleRefs.some((ruleRef) =>
      !/^jurisdiction-rule:[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+$/.test(ruleRef)
    ) || new Set(input.jurisdictionRuleRefs).size !== input.jurisdictionRuleRefs.length) {
    throw new Error("Live PRR advisory resume identity is invalid.");
  }
  const fields = Object.freeze({
    schemaVersion: "mounted-prr-advisory-resume.v1" as const,
    runId: input.runId,
    taskId: input.taskId,
    prrRequestId: input.prrRequestId,
    correspondenceId: input.correspondenceId,
    jurisdictionRuleRefs: Object.freeze([...input.jurisdictionRuleRefs])
  });
  const bytes = mountedPrrAdvisoryResumeBytes(fields);
  const root = mountedPrrAdvisoryResumeRoot(input.handle);
  const stored = await new FileBlobStore(root).put(bytes);
  const pointerDir = join(root, "runs");
  await mkdir(pointerDir, { recursive: true });
  const pointerPath = join(pointerDir, input.runId);
  try {
    await writeFile(pointerPath, stored.contentHash, { flag: "wx" });
  } catch (error) {
    const existing = await readFile(pointerPath, "utf8").catch(() => undefined);
    if (existing !== stored.contentHash) {
      throw error;
    }
  }
  return Object.freeze({ ...fields, artifactHash: stored.contentHash });
}

export async function readMountedPrrAdvisoryResumeFields(input: {
  readonly handle: LocalRuntimeHandle;
  readonly taskId: string;
  readonly runId: string;
}): Promise<MountedPrrAdvisoryResumeFields> {
  const root = mountedPrrAdvisoryResumeRoot(input.handle);
  const pointer = (await readFile(join(root, "runs", input.runId), "utf8")).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(pointer)) {
    throw new Error("Live PRR advisory resume identity is missing or stale.");
  }
  const bytes = await new FileBlobStore(root).get(pointer as `sha256:${string}`);
  const parsed = JSON.parse(bytes.toString("utf8")) as Partial<MountedPrrAdvisoryResumeFields>;
  if (parsed.schemaVersion !== "mounted-prr-advisory-resume.v1" ||
    parsed.runId !== input.runId || parsed.taskId !== input.taskId ||
    typeof parsed.prrRequestId !== "string" || typeof parsed.correspondenceId !== "string" ||
    !Array.isArray(parsed.jurisdictionRuleRefs)) {
    throw new Error("Live PRR advisory resume identity is missing or stale.");
  }
  const fields = await writeMountedPrrAdvisoryResumeFields({
    handle: input.handle,
    taskId: parsed.taskId,
    runId: parsed.runId,
    prrRequestId: parsed.prrRequestId,
    correspondenceId: parsed.correspondenceId,
    jurisdictionRuleRefs: parsed.jurisdictionRuleRefs
  });
  if (fields.artifactHash !== pointer ||
    createHash("sha256").update(bytes).digest("hex") !== pointer.slice("sha256:".length)) {
    throw new Error("Live PRR advisory resume identity is missing or stale.");
  }
  return fields;
}

export async function suspendMountedAdvisoryForLiveTransfer(input: {
  readonly handle: LocalRuntimeHandle;
  readonly now: () => string;
  readonly taskId: string;
  readonly runId: string;
  readonly previewInput: RebuildProviderByteTransferCurrentPreviewInput;
}): Promise<{
  readonly toolRequestId: string;
  readonly previewHash: `sha256:${string}`;
}> {
  const current = await rebuildProviderByteTransferCurrentPreview(input.previewInput);
  if (current.activeLocks.length > 0) {
    throw new Error("Live advisory transfer is blocked by an active lock.");
  }
  return await serializeMountedTaskArtifactEffect({
    handle: input.handle,
    taskId: input.taskId,
    effect: async () => {
      const events = await input.handle.ledger.readAll();
      const projection = buildAgentProjection(events);
      const task = projection.tasks.get(input.taskId);
      const run = projection.runs.get(input.runId);
      if (task?.status !== "running" || task.runId !== input.runId ||
        run?.state !== "running" || run.taskId !== input.taskId) {
        throw new Error("Live advisory transfer can wait only while the exact task is running.");
      }
      const gateway = createAgentToolGateway({
        ledger: input.handle.ledger,
        actor: { id: residentAgentId, kind: "agent", label: "Cestus Agent" },
        now: input.now
      });
      const requested = await gateway.requestTool({
        toolRequestId: input.previewInput.toolRequestId,
        residentAgentId,
        taskId: input.taskId,
        runId: input.runId,
        toolId: transferToolId,
        toolVersion: transferToolVersion,
        sideEffectClass: "external-byte-transfer",
        requiredApprovalClass: "provider-byte-transfer",
        preview: current.preview,
        inputArtifactHashes: current.inputArtifactHashes
      });
      const taskStream = events.filter((event) => event.streamId === `agent_task_${input.taskId}`);
      await input.handle.ledger.append({
        type: "agent.task.status.changed",
        version: 1,
        streamId: `agent_task_${input.taskId}`,
        context: {
          actor: { id: residentAgentId, kind: "agent", label: "Cestus Agent" },
          occurredAt: input.now(),
          causationId: requested.id,
          correlationId: `corr_${input.taskId}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0", agent: "0.1.0" }
        },
        payload: {
          taskId: input.taskId,
          status: "waiting-for-approval",
          changedBy: residentAgentId,
          reason: "Provider byte transfer requires explicit human approval.",
          runId: input.runId
        }
      }, {
        expectedGlobalEventCount: (await input.handle.ledger.readAll()).length,
        expectedNextSequence: taskStream.length + 1
      });
      return Object.freeze({
        toolRequestId: input.previewInput.toolRequestId,
        previewHash: hashAgentToolPreview(current.preview)
      });
    }
  });
}

export async function assertMountedAdvisoryTransferPreviewCurrent(input: {
  readonly previewInput: RebuildProviderByteTransferCurrentPreviewInput;
  readonly recordedPreviewHash: string;
}): Promise<void> {
  const current = await rebuildProviderByteTransferCurrentPreview(input.previewInput);
  if (hashAgentToolPreview(current.preview) !== input.recordedPreviewHash) {
    throw new Error("Live advisory transfer approval is missing or stale.");
  }
}

export async function readMountedAdvisoryTransferApprovalProof(input: {
  readonly ledger: EventLedger;
  readonly previewInput: RebuildProviderByteTransferCurrentPreviewInput;
}): Promise<SpecialistRunnerProviderTransferApprovalProof> {
  const current = await rebuildProviderByteTransferCurrentPreview(input.previewInput);
  const approvedPreviewHash = hashAgentToolPreview(current.preview);
  const stream = await input.ledger.readStream(`agent_tool_request_${input.previewInput.toolRequestId}`);
  const requested = stream.find((event): event is KnowledgeEventOf<"agent.tool.requested"> =>
    event.type === "agent.tool.requested"
  );
  const approved = stream.findLast((event): event is KnowledgeEventOf<"agent.tool.approved"> =>
    event.type === "agent.tool.approved"
  );
  if (requested === undefined || approved === undefined || stream.at(-1)?.id !== approved.id ||
    requested.payload.previewHash !== approvedPreviewHash ||
    approved.payload.approvedPreviewHash !== approvedPreviewHash ||
    !sameOrderedHashes(requested.payload.inputArtifactHashes, current.inputArtifactHashes)) {
    throw new Error("Live advisory transfer approval is missing or stale.");
  }
  return Object.freeze({
    currentPreviewInput: input.previewInput,
    approvedPreviewHash
  });
}
