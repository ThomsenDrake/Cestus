import { Buffer } from "node:buffer";
import { buildAgentCockpit, type AgentCockpitDto } from "../../agent/src/cockpit.js";
import type { createContextPackRegistry, VerifiedResolvedContextPack } from "../../agent/src/context-packs.js";
import type { CorpusQuerySeeds } from "../../agent/src/investigative-specialist-tools.js";
import { renderProductionSpecialistPrompt } from "../../agent/src/production-specialist-prompts.js";
import type { ReportBuilderCloudPacketBaseInput } from "../../agent/src/report-builder-cloud-workflow.js";
import type { AgentReportPublicSafePreviewDto } from "../../agent/src/report-builder-workflow.js";
import type { RunTimelineBuilderWorkflowInput } from "../../agent/src/timeline-builder-workflow.js";
import { createAgentRuntime } from "../../agent/src/runtime.js";
import { buildSpecialistHandoffProjection, type SpecialistHandoffProjection } from "../../agent/src/specialist-handoff-projection.js";
import type { SpecialistHandoffManifestStore } from "../../agent/src/specialist-runner-kernel.js";
import type { TaskOrchestratorRunnerDispatchInput } from "../../agent/src/task-orchestrator.js";
import { buildTaskAttemptId } from "../../agent/src/task-orchestrator-events.js";
import type { ModelProviderAdapter } from "../../agent/src/provider.js";
import type { ActorRef, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { createMountedPromptArtifactStore } from "./mounted-prompt-artifact-store.js";
import {
  createMountedReportBuilderSpecialistRunner,
  createMountedTimelineBuilderSpecialistRunner
} from "./agent-runtime-specialist-runners.js";
import type { MountedModelInputRestriction, MountedModelInputRestrictionCache } from "./mounted-model-input-restriction.js";
import { serializeMountedTaskArtifactEffect } from "./mounted-task-effect-coordination.js";
import type { FactoryPortableMountedAgentHandoffProducerResultV1 } from "./portable-mounted-agent-artifact-stores.js";
import type { LocalRuntimeHandle } from "./runtime-factory.js";
import {
  assertMountedCorpusSnapshotCurrent,
  type MountedContextBuildReadSnapshot,
  type MountedSpecialistGraph,
  type MountedSpecialistGraphContext
} from "./specialist-graph-context.js";
import { ResidentSourcedInvestigationLeaseUnavailableError } from "./wake-supervisor-runtime.js";

export interface MountedTimelineReportCloudInput {
  readonly handle: LocalRuntimeHandle;
  readonly specialistGraph: MountedSpecialistGraph;
  readonly now: () => string;
  readonly taskId: string;
  readonly runId: string;
  readonly investigationId?: string;
  readonly evidenceIds: readonly string[];
  readonly operator?: ActorRef;
  readonly beforePromptArtifactWriteForTest?: (() => void | Promise<void>) | undefined;
}

type ContentHash = `sha256:${string}`;

export interface MountedCloudModelBinding {
  readonly provider: ModelProviderAdapter;
  readonly modelFamily: string;
  readonly credentialRef: RunTimelineBuilderWorkflowInput["credentialRef"];
}

export interface MountedCloudFactoryIssued {
  readonly acquireHandoff: () => Promise<FactoryPortableMountedAgentHandoffProducerResultV1>;
  readonly model: MountedCloudModelBinding;
}

export interface MountedCloudEvidenceBinding {
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
}

export interface MountedCloudDraftArtifact {
  readonly contentHash: ContentHash;
  readonly bytes: Buffer;
}

export interface MountedCloudTimelineDraft {
  readonly artifacts: readonly MountedCloudDraftArtifact[];
}

export interface MountedCloudContradictionDraft {
  readonly artifacts: readonly MountedCloudDraftArtifact[];
}

export type MountedCloudFailureCategory = "provider-unavailable" | "model-output-invalid" | "stale-source";

export interface MountedCloudAuthorityConstraint {
  readonly workspaceId: string;
  readonly initialSnapshot: {
    readonly events: readonly KnowledgeEvent[];
    readonly projection: {
      readonly identity?: { readonly residentAgentId: string; readonly workspaceId: string } | undefined;
      readonly tasks: ReadonlyMap<string, { readonly residentAgentId: string; readonly status: string; readonly runId?: string | undefined; readonly title: string }>;
      readonly runs: ReadonlyMap<string, { readonly taskId?: string | undefined }>;
      readonly taskOrchestrator: { readonly attempts: ReadonlyMap<string, { readonly taskId: string }> };
    };
  };
  readonly revalidate: () => Promise<void>;
  readonly revalidateSnapshot: () => Promise<{ readonly events: readonly KnowledgeEvent[] }>;
  readonly readSourceArtifact: (contentHash: ContentHash) => Promise<Buffer>;
  readonly withHandoffReadSnapshot: <T>(
    options: { readonly sourceArtifactHashes?: readonly ContentHash[] },
    operation: (reader: SpecialistHandoffManifestStore) => Promise<T>
  ) => Promise<T>;
}

export interface MountedTimelineReportCloudDeps<
  TAuthority extends MountedCloudAuthorityConstraint,
  TEvidence extends MountedCloudEvidenceBinding = MountedCloudEvidenceBinding,
  TTimelineDraft extends MountedCloudTimelineDraft = MountedCloudTimelineDraft,
  TContradictionDraft extends MountedCloudContradictionDraft = MountedCloudContradictionDraft
> {
  readonly residentAgentId: "agent_default";
  readonly residentActor: ActorRef;
  readonly createLocalRuntime: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly actor: ActorRef;
    readonly now: () => string;
  }) => ReturnType<typeof createAgentRuntime>;
  readonly captureAuthority: (
    handle: LocalRuntimeHandle,
    runtime: ReturnType<typeof createAgentRuntime>,
    runType: "timeline-builder" | "report-builder"
  ) => Promise<TAuthority>;
  readonly exactEvidenceBindings: (
    events: readonly KnowledgeEvent[],
    evidenceIds: readonly string[]
  ) => readonly TEvidence[];
  readonly createRestrictionCache: () => MountedModelInputRestrictionCache;
  readonly mountedModelInputRestriction: (
    handle: LocalRuntimeHandle,
    events: readonly KnowledgeEvent[],
    evidenceIds: readonly string[],
    cache: MountedModelInputRestrictionCache
  ) => Promise<MountedModelInputRestriction>;
  readonly verifyMountedEvidenceSourceBytes: (
    authority: TAuthority,
    evidence: readonly TEvidence[]
  ) => Promise<void>;
  readonly buildContextReadSnapshot: (
    authority: TAuthority,
    events: readonly KnowledgeEvent[],
    cache: MountedModelInputRestrictionCache,
    restriction?: MountedModelInputRestriction,
    governance?: MountedContextBuildReadSnapshot["governance"]
  ) => MountedContextBuildReadSnapshot;
  readonly mountedSpecialistFindings: (
    input: {
      readonly handle: LocalRuntimeHandle;
      readonly specialistGraph: MountedSpecialistGraph;
      readonly runType: "timeline-builder" | "report-builder";
    },
    authority: TAuthority,
    evidence: readonly TEvidence[],
    searchText: string,
    exportableOnly: boolean,
    modelInput: boolean,
    restrictionCache: MountedModelInputRestrictionCache,
    contextBuildSnapshot: MountedContextBuildReadSnapshot
  ) => Promise<MountedSpecialistGraphContext | undefined>;
  readonly readOptionalTimelineDraft: (
    authority: TAuthority,
    events: readonly KnowledgeEvent[],
    evidence: readonly TEvidence[],
    investigationId?: string
  ) => Promise<TTimelineDraft | undefined>;
  readonly readOptionalContradictionDraft: (
    authority: TAuthority,
    events: readonly KnowledgeEvent[],
    evidence: readonly TEvidence[],
    investigationId?: string,
    restriction?: MountedModelInputRestriction
  ) => Promise<TContradictionDraft | undefined>;
  readonly appendClaim: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly authority: TAuthority;
    readonly now: () => string;
    readonly dispatch: TaskOrchestratorRunnerDispatchInput;
  }) => Promise<KnowledgeEventOf<"agent.task.orchestration.claimed">>;
  readonly appendCheckpoint: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly authority: TAuthority;
    readonly now: () => string;
    readonly dispatch: TaskOrchestratorRunnerDispatchInput;
    readonly claim: KnowledgeEventOf<"agent.task.orchestration.claimed">;
  }) => Promise<unknown>;
  readonly startSpecialistRun: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly now: () => string;
    readonly taskId: string;
    readonly runId: string;
    readonly runType: "timeline-builder" | "report-builder";
    readonly authority: TAuthority;
    readonly evidence: readonly TEvidence[];
    readonly investigationId?: string;
  }) => Promise<unknown>;
  readonly onlyAgentTailSince: (
    before: readonly KnowledgeEvent[],
    after: readonly KnowledgeEvent[]
  ) => boolean;
  readonly exactAssociatedPrrRequestId: (
    events: readonly KnowledgeEvent[],
    evidence: readonly TEvidence[]
  ) => string | undefined;
  readonly mountedCorpusQuerySeeds: (
    task: { readonly title: string },
    evidence: readonly TEvidence[],
    events: readonly KnowledgeEvent[]
  ) => CorpusQuerySeeds;
  readonly createContextRegistry: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly authority: TAuthority;
    readonly taskId: string;
    readonly runType: "timeline-builder" | "report-builder";
    readonly evidence: readonly TEvidence[];
    readonly events: readonly KnowledgeEvent[];
    readonly now: () => string;
    readonly graphFindings?: MountedSpecialistGraphContext["findings"] | undefined;
    readonly graphConfigured: boolean;
    readonly modelInput: true;
    readonly restrictionCache: MountedModelInputRestrictionCache;
    readonly contextBuildSnapshot: MountedContextBuildReadSnapshot;
    readonly corpusContextBuildSnapshot: MountedContextBuildReadSnapshot;
    readonly preparedSourceSegments: Set<string>;
    readonly modelInputRestriction: MountedModelInputRestriction;
    readonly specialistGraph: MountedSpecialistGraph;
    readonly querySeeds: CorpusQuerySeeds;
    readonly associatedPrrRequestId?: string;
    readonly timelineDraft?: TTimelineDraft;
    readonly contradictionDraft?: TContradictionDraft;
  }) => ReturnType<typeof createContextPackRegistry>;
  readonly resolveContextPacks: (
    registry: ReturnType<typeof createContextPackRegistry>,
    runType: "timeline-builder" | "report-builder",
    associatedPrr: boolean
  ) => Promise<readonly VerifiedResolvedContextPack[]>;
  readonly assertTaskEffectAllowed: (
    handle: LocalRuntimeHandle,
    taskId: string,
    runId: string,
    allowedTaskStatuses: readonly string[],
    allowedRunStates: readonly string[]
  ) => Promise<unknown>;
  readonly revalidatingLedger: (
    handle: LocalRuntimeHandle,
    authority: TAuthority,
    taskFence: {
      readonly taskId: string;
      readonly runId: string;
      readonly allowedTaskStatuses: readonly string[];
      readonly allowedRunStates: readonly string[];
    },
    modelInputFence: {
      readonly evidenceIds: readonly string[];
      readonly preparedEvents: readonly KnowledgeEvent[];
      readonly preparedPassages: readonly string[];
      readonly restrictionCache: MountedModelInputRestrictionCache;
      readonly preparedRestriction: MountedModelInputRestriction;
      readonly assertContextCurrent?: (liveEvents: readonly KnowledgeEvent[]) => Promise<void>;
    }
  ) => EventLedger;
  readonly preparedModelInputPassages: (
    contextPacks: readonly VerifiedResolvedContextPack[]
  ) => readonly string[];
  readonly taskFencedManifestStore: (
    store: SpecialistHandoffManifestStore,
    handle: LocalRuntimeHandle,
    taskId: string,
    runId: string
  ) => SpecialistHandoffManifestStore;
  readonly seedContextProvenanceArtifacts: (
    store: SpecialistHandoffManifestStore,
    contextPacks: readonly VerifiedResolvedContextPack[],
    events: readonly KnowledgeEvent[]
  ) => Promise<void>;
  readonly putDependencyExact: (
    store: SpecialistHandoffManifestStore,
    contentHash: ContentHash,
    bytes: Buffer,
    label: string
  ) => Promise<void>;
  readonly mountedAdvisoryLiveReadiness: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly now: () => string;
    readonly providerId: string;
  }) => Promise<{ readonly dto: RunTimelineBuilderWorkflowInput["providerReadiness"] }>;
  readonly groundedReportPacketInput: (input: {
    readonly runId: string;
    readonly taskId: string;
    readonly generatedAt: string;
    readonly evidence: readonly TEvidence[];
    readonly events: readonly KnowledgeEvent[];
    readonly contextPacks: readonly VerifiedResolvedContextPack[];
    readonly graphContext?: MountedSpecialistGraphContext | undefined;
    readonly timelineDraft?: TTimelineDraft | undefined;
    readonly contradictionDraft?: TContradictionDraft | undefined;
    readonly withheldEvidenceIds?: ReadonlySet<string> | undefined;
  }) => ReportBuilderCloudPacketBaseInput & { readonly runId: string; readonly taskId: string };
  readonly projectReportPreviews: (input: {
    readonly handoffs: readonly NonNullable<SpecialistHandoffProjection["selectedHandoff"]>[];
    readonly canonicalReader: SpecialistHandoffManifestStore;
  }) => Promise<readonly { readonly runId: string; readonly taskId?: string; readonly preview: AgentReportPublicSafePreviewDto }[]>;
  readonly hasRecordedHandoff: (
    events: readonly KnowledgeEvent[],
    taskId: string,
    runId: string
  ) => boolean;
  readonly failLiveAttempt: (input: {
    readonly handle: LocalRuntimeHandle;
    readonly now: () => string;
    readonly runId: string;
    readonly category: MountedCloudFailureCategory;
    readonly reason: string;
  }) => Promise<unknown>;
  readonly isStaleSourceAuthorityError: (error: unknown) => boolean;
  readonly allowedFailureAction: (category: MountedCloudFailureCategory) => string;
  readonly mountedConflict: (message: string) => Error;
  readonly createMountedError: (
    status: 400 | 404 | 409,
    safeMessage: string,
    allowedRepairActions: readonly string[],
    category?: MountedCloudFailureCategory,
    message?: string
  ) => Error;
  readonly isMountedError: (error: unknown) => error is Error & {
    readonly status: number;
    readonly safeMessage: string;
    readonly allowedRepairActions: readonly string[];
    readonly category?: string | undefined;
  };
}

export async function runMountedTimelineCloudTask<
  TAuthority extends MountedCloudAuthorityConstraint,
  TEvidence extends MountedCloudEvidenceBinding,
  TTimelineDraft extends MountedCloudTimelineDraft,
  TContradictionDraft extends MountedCloudContradictionDraft
>(
  input: MountedTimelineReportCloudInput,
  factoryIssued: MountedCloudFactoryIssued,
  deps: MountedTimelineReportCloudDeps<TAuthority, TEvidence, TTimelineDraft, TContradictionDraft>
): Promise<{
  readonly recorded: { readonly handoff: unknown };
  readonly replay: SpecialistHandoffProjection;
  readonly cockpit: AgentCockpitDto;
}> {
  return await runMountedTimelineOrReportCloudTask("timeline-builder", input, factoryIssued, deps);
}

export async function runMountedReportCloudTask<
  TAuthority extends MountedCloudAuthorityConstraint,
  TEvidence extends MountedCloudEvidenceBinding,
  TTimelineDraft extends MountedCloudTimelineDraft,
  TContradictionDraft extends MountedCloudContradictionDraft
>(
  input: MountedTimelineReportCloudInput,
  factoryIssued: MountedCloudFactoryIssued,
  deps: MountedTimelineReportCloudDeps<TAuthority, TEvidence, TTimelineDraft, TContradictionDraft>
): Promise<{
  readonly recorded: { readonly handoff: unknown };
  readonly replay: SpecialistHandoffProjection;
  readonly cockpit: AgentCockpitDto;
}> {
  return await runMountedTimelineOrReportCloudTask("report-builder", input, factoryIssued, deps);
}

async function runMountedTimelineOrReportCloudTask<
  TAuthority extends MountedCloudAuthorityConstraint,
  TEvidence extends MountedCloudEvidenceBinding,
  TTimelineDraft extends MountedCloudTimelineDraft,
  TContradictionDraft extends MountedCloudContradictionDraft
>(
  runType: "timeline-builder" | "report-builder",
  input: MountedTimelineReportCloudInput,
  factoryIssued: MountedCloudFactoryIssued,
  deps: MountedTimelineReportCloudDeps<TAuthority, TEvidence, TTimelineDraft, TContradictionDraft>
) {
  const label = runType === "timeline-builder" ? "timeline review" : "report assembly";
  if (
    !/^task_[a-zA-Z0-9_-]+$/.test(input.taskId) ||
    !/^run_[a-zA-Z0-9_-]+$/.test(input.runId) ||
    input.evidenceIds.length === 0 ||
    (input.investigationId !== undefined && !/^[a-zA-Z][a-zA-Z0-9._:-]+$/.test(input.investigationId))
  ) {
    throw deps.createMountedError(400, `Mounted ${label} identity is invalid.`, [
      `select one queued ${label} task with valid evidence identifiers`
    ]);
  }
  const operationTimestamp = input.now();
  const operationNow = () => operationTimestamp;
  const runtime = deps.createLocalRuntime({
    handle: input.handle,
    actor: deps.residentActor,
    now: operationNow
  });
  const authority = await deps.captureAuthority(input.handle, runtime, runType);
  const { events: eventsBeforeRun, projection: projectionBeforeRun } = authority.initialSnapshot;
  const task = projectionBeforeRun.tasks.get(input.taskId);
  if (
    projectionBeforeRun.identity?.residentAgentId !== deps.residentAgentId ||
    projectionBeforeRun.identity.workspaceId !== authority.workspaceId
  ) {
    throw deps.mountedConflict("Resident identity does not match the mounted workspace.");
  }
  if (task === undefined || task.residentAgentId !== deps.residentAgentId) {
    throw deps.createMountedError(404, `Mounted resident ${label} task was not found.`, [
      `create the ${label} task under the mounted resident agent before running it`
    ]);
  }
  const priorTaskRuns = [...projectionBeforeRun.runs.values()].filter((run) => run.taskId === input.taskId);
  const priorTaskAttempts = [...projectionBeforeRun.taskOrchestrator.attempts.values()]
    .filter((attempt) => attempt.taskId === input.taskId);
  if (
    task.status !== "queued" ||
    task.runId !== undefined ||
    priorTaskRuns.length !== 0 ||
    priorTaskAttempts.length !== 0 ||
    projectionBeforeRun.runs.has(input.runId)
  ) {
    throw deps.mountedConflict(`Mounted resident task is not an untouched queued ${label} task.`);
  }

  const evidence = deps.exactEvidenceBindings(eventsBeforeRun, input.evidenceIds);
  const restrictionCache = deps.createRestrictionCache();
  const initialRestriction = await deps.mountedModelInputRestriction(
    input.handle,
    eventsBeforeRun,
    evidence.map((binding) => binding.evidenceId),
    restrictionCache
  );
  if (evidence.every((binding) => initialRestriction.isWithheldEvidence(binding.evidenceId))) {
    throw deps.mountedConflict("The selected evidence is withheld from model input by governance.");
  }
  await deps.verifyMountedEvidenceSourceBytes(authority, evidence);
  const preRunSnapshot = deps.buildContextReadSnapshot(authority, eventsBeforeRun, restrictionCache, initialRestriction);
  const graphContext = await deps.mountedSpecialistFindings(
    { handle: input.handle, specialistGraph: input.specialistGraph, runType },
    authority,
    evidence,
    task.title,
    false,
    true,
    restrictionCache,
    preRunSnapshot
  );
  const graphFindings = graphContext?.findings;
  const priorTimelineDraft = runType === "report-builder"
    ? await deps.readOptionalTimelineDraft(authority, eventsBeforeRun, evidence, input.investigationId)
    : undefined;
  const priorContradictionDraft = runType === "report-builder"
    ? await deps.readOptionalContradictionDraft(
        authority,
        eventsBeforeRun,
        evidence,
        input.investigationId,
        initialRestriction
      )
    : undefined;

  const retryGeneration = 0;
  const attemptId = buildTaskAttemptId({ taskId: input.taskId, runType, retryGeneration });
  const dispatch: TaskOrchestratorRunnerDispatchInput = Object.freeze({
    taskId: input.taskId,
    runType,
    attemptId,
    approvedRunId: input.runId
  });
  const issued = await factoryIssued.acquireHandoff().catch((error: unknown) => {
    if (deps.isStaleSourceAuthorityError(error)) {
      throw deps.createMountedError(
        409,
        `Mounted ${label} run stopped before recording a handoff; queue a new ${label} task.`,
        [deps.allowedFailureAction("stale-source")],
        "stale-source",
        error instanceof Error && error.message.length > 0 ? error.message : undefined
      );
    }
    throw error;
  });

  const cloudFailure = async (error: unknown): Promise<never> => {
    const events = await input.handle.ledger.readAll();
    const providerFailed = events.some((event) =>
      event.type === "agent.model-invocation.failed" && event.payload.runId === input.runId);
    const outputInvalid = !providerFailed && events.some((event) =>
      event.type === "agent.specialist-run.failed" && event.payload.runId === input.runId &&
      event.payload.category === "model-output-invalid");
    const durableOutputPersisted = !providerFailed && !outputInvalid && events.some((event) =>
      event.type === "agent.specialist-run.step.recorded" &&
      event.payload.runId === input.runId &&
      event.payload.stepKind === "final-output");
    const handoffRecorded = !providerFailed && !outputInvalid &&
      (deps.hasRecordedHandoff(events, input.taskId, input.runId) || durableOutputPersisted);
    const repairAttempted = events.some((event) =>
      event.type === "agent.model-invocation.requested" && event.payload.runId === input.runId &&
      event.payload.invocationId.endsWith("_repair"));
    const category: MountedCloudFailureCategory = providerFailed
      ? "provider-unavailable"
      : outputInvalid ? "model-output-invalid" : "stale-source";
    const reason = providerFailed
      ? `The ${label} model call failed before a handoff was recorded; queue a new ${label} task to try again.`
      : outputInvalid
        ? `The ${label} model output failed validation${repairAttempted ? " after one repair turn" : ""}; inspect the model output and queue a new ${label} task.`
        : handoffRecorded
          ? `Mounted ${label} handoff was recorded, but final verification stopped because workspace or lease authority changed; inspect or recover the existing ${label} run before queuing another task.`
          : `Mounted ${label} run stopped before recording a handoff; queue a new ${label} task.`;
    const repairAction = handoffRecorded ? "inspect-existing-run" : deps.allowedFailureAction(category);
    if (!handoffRecorded) {
      await deps.failLiveAttempt({
        handle: input.handle,
        now: operationNow,
        runId: input.runId,
        category,
        reason
      }).catch(() => undefined);
    }
    if (providerFailed || outputInvalid) {
      throw deps.createMountedError(409, reason, [repairAction], category);
    }
    if (error instanceof ResidentSourcedInvestigationLeaseUnavailableError) {
      throw error;
    }
    if (deps.isMountedError(error)) {
      if (error.status === 409 && error.category === undefined) {
        throw deps.createMountedError(
          409,
          error.safeMessage,
          error.allowedRepairActions,
          category,
          error.message
        );
      }
      throw error;
    }
    throw deps.createMountedError(
      409,
      reason,
      [repairAction],
      category,
      error instanceof Error && error.message.length > 0 ? error.message : undefined
    );
  };

  const prepareResolution = async () => {
    await authority.revalidate();
    const claim = await deps.appendClaim({
      handle: input.handle,
      authority,
      now: operationNow,
      dispatch
    });
    await deps.appendCheckpoint({
      handle: input.handle,
      authority,
      now: operationNow,
      dispatch,
      claim
    });
    await deps.startSpecialistRun({
      handle: input.handle,
      now: operationNow,
      taskId: input.taskId,
      runId: input.runId,
      runType,
      authority,
      evidence,
      ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId })
    });

    const { events: contextEvents } = await authority.revalidateSnapshot();
    graphContext?.assertCurrent(contextEvents);
    const currentRestriction = deps.onlyAgentTailSince(eventsBeforeRun, contextEvents)
      ? initialRestriction
      : await deps.mountedModelInputRestriction(
          input.handle,
          contextEvents,
          evidence.map((binding) => binding.evidenceId),
          restrictionCache
        );
    if (evidence.every((binding) => currentRestriction.isWithheldEvidence(binding.evidenceId))) {
      throw deps.mountedConflict("The selected evidence is withheld from model input by governance.");
    }
    const contextBuildSnapshot = deps.buildContextReadSnapshot(
      authority,
      contextEvents,
      restrictionCache,
      currentRestriction,
      deps.onlyAgentTailSince(eventsBeforeRun, contextEvents) ? preRunSnapshot.governance : undefined
    );
    const associatedPrrRequestId = deps.exactAssociatedPrrRequestId(contextEvents, evidence);
    const preparedSourceSegments = new Set<string>();
    const contextRegistry = deps.createContextRegistry({
      handle: input.handle,
      authority,
      taskId: input.taskId,
      runType,
      evidence,
      events: contextEvents,
      now: operationNow,
      graphFindings,
      graphConfigured: graphContext !== undefined,
      modelInput: true,
      restrictionCache,
      contextBuildSnapshot,
      corpusContextBuildSnapshot: contextBuildSnapshot,
      preparedSourceSegments,
      modelInputRestriction: currentRestriction,
      specialistGraph: input.specialistGraph,
      querySeeds: deps.mountedCorpusQuerySeeds(task, evidence, contextEvents),
      ...(associatedPrrRequestId === undefined ? {} : { associatedPrrRequestId }),
      ...(priorTimelineDraft === undefined ? {} : { timelineDraft: priorTimelineDraft }),
      ...(priorContradictionDraft === undefined ? {} : { contradictionDraft: priorContradictionDraft })
    });

    const scope = associatedPrrRequestId === undefined
      ? Object.freeze({ kind: "task" as const, refs: Object.freeze([input.taskId]) })
      : Object.freeze({
          kind: "task" as const,
          refs: Object.freeze([input.taskId, associatedPrrRequestId]),
          associatedPrrRequestId
        });
    const contextPacks = await deps.resolveContextPacks(
      contextRegistry,
      runType,
      associatedPrrRequestId !== undefined
    );
    const promptArtifact = renderProductionSpecialistPrompt({
      runType,
      runId: input.runId,
      taskId: input.taskId,
      generatedAt: operationTimestamp,
      scope,
      resolvedContextPacks: contextPacks
    });
    const promptStore = await createMountedPromptArtifactStore({ handle: input.handle });
    await authority.revalidate();
    await input.beforePromptArtifactWriteForTest?.();
    await serializeMountedTaskArtifactEffect({
      handle: input.handle,
      taskId: input.taskId,
      effect: async () => {
        await authority.revalidate();
        await deps.assertTaskEffectAllowed(input.handle, input.taskId, input.runId, ["running"], ["running"]);
        await promptStore.put(promptArtifact);
      }
    });
    const promptReadback = await promptStore.read({
      inputArtifactHash: promptArtifact.manifest.inputArtifactHash as ContentHash,
      authoritativeResolvedContextPacks: contextPacks
    });
    if (
      promptReadback.witness === undefined ||
      promptReadback.envelope.manifest.inputArtifactHash !== promptArtifact.manifest.inputArtifactHash
    ) {
      throw deps.mountedConflict(`Mounted ${label} prompt readback did not match its exact context.`);
    }

    const executionLedger = deps.revalidatingLedger(input.handle, authority, {
      taskId: input.taskId,
      runId: input.runId,
      allowedTaskStatuses: ["running"],
      allowedRunStates: ["running", "completed"]
    }, {
      evidenceIds: evidence.map((binding) => binding.evidenceId),
      preparedEvents: contextEvents,
      preparedPassages: [...deps.preparedModelInputPassages(contextPacks), ...preparedSourceSegments],
      restrictionCache,
      preparedRestriction: currentRestriction,
      ...(input.handle.mountedWorkspace !== undefined
        ? {
            assertContextCurrent: async (liveEvents: readonly KnowledgeEvent[]) => {
              await assertMountedCorpusSnapshotCurrent({
                graph: input.specialistGraph,
                workspaceId: input.handle.mountedWorkspace!.workspaceId,
                preparedEvents: contextEvents,
                currentEvents: liveEvents
              });
            }
          }
        : {})
    });
    const materialStore = deps.taskFencedManifestStore(issued.binding.materialStore, input.handle, input.taskId, input.runId);
    const manifestStore = deps.taskFencedManifestStore(issued.binding.manifestStore, input.handle, input.taskId, input.runId);
    for (const artifact of priorTimelineDraft?.artifacts ?? []) {
      await deps.putDependencyExact(materialStore, artifact.contentHash, artifact.bytes, "timeline source");
      await deps.putDependencyExact(manifestStore, artifact.contentHash, artifact.bytes, "timeline source");
    }
    for (const artifact of priorContradictionDraft?.artifacts ?? []) {
      await deps.putDependencyExact(materialStore, artifact.contentHash, artifact.bytes, "contradiction source");
      await deps.putDependencyExact(manifestStore, artifact.contentHash, artifact.bytes, "contradiction source");
    }
    await deps.seedContextProvenanceArtifacts(materialStore, contextPacks, contextEvents);
    await deps.seedContextProvenanceArtifacts(manifestStore, contextPacks, contextEvents);

    const liveReadiness = await deps.mountedAdvisoryLiveReadiness({
      handle: input.handle,
      now: operationNow,
      providerId: factoryIssued.model.provider.describe().providerId
    });
    const modelRuntime = createAgentRuntime({
      ledger: executionLedger,
      actor: deps.residentActor,
      now: input.now,
      providers: [factoryIssued.model.provider]
    });
    return {
      contextEvents,
      contextPacks,
      currentRestriction,
      base: Object.freeze({
        ledger: executionLedger,
        actor: deps.residentActor,
        now: operationNow,
        contextPacks: contextRegistry,
        scope,
        runtime: modelRuntime,
        providerReadiness: liveReadiness.dto,
        providerId: factoryIssued.model.provider.describe().providerId,
        modelFamily: factoryIssued.model.modelFamily,
        credentialRef: {
          credentialRefId: factoryIssued.model.credentialRef.credentialRefId,
          providerId: factoryIssued.model.credentialRef.providerId,
          kind: factoryIssued.model.credentialRef.kind
        },
        cloudModelTransfer: "audited" as const,
        mountedPromptReadbackWitness: promptReadback.witness,
        ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
        withheldEvidenceIds: currentRestriction.withheldEvidenceIds,
        retryableFailures: false
      })
    };
  };

  const mounted = runType === "timeline-builder"
    ? await createMountedTimelineBuilderSpecialistRunner({
        resolve: async () => (await prepareResolution()).base
      }).dispatch({ dispatch, retryGeneration, handoff: issued }).catch(cloudFailure)
    : await createMountedReportBuilderSpecialistRunner({
        resolve: async () => {
          const prepared = await prepareResolution();
          const fullPacket = deps.groundedReportPacketInput({
            runId: input.runId,
            taskId: input.taskId,
            generatedAt: operationTimestamp,
            evidence,
            events: prepared.contextEvents,
            contextPacks: prepared.contextPacks,
            graphContext,
            timelineDraft: priorTimelineDraft,
            contradictionDraft: priorContradictionDraft,
            withheldEvidenceIds: prepared.currentRestriction.withheldEvidenceIds
          });
          const { runId: _runId, taskId: _taskId, ...packetInput } = fullPacket;
          return Object.freeze({
            ...prepared.base,
            packetInput
          });
        }
      }).dispatch({ dispatch, retryGeneration, handoff: issued }).catch(cloudFailure);

  await authority.revalidate().catch(cloudFailure);
  if (mounted.result.handoff.status !== "ready-for-review" || mounted.authorityConsumption === undefined) {
    await cloudFailure(
      deps.mountedConflict(`Mounted ${label} did not produce and consume an exact reviewable handoff.`)
    );
  }
  const replay = await authority.withHandoffReadSnapshot({}, async (reader) =>
    await buildSpecialistHandoffProjection({
      events: await input.handle.ledger.readAll(),
      manifestReader: reader,
      runId: input.runId,
      taskId: input.taskId
    })
  );
  if (
    replay.state !== "task-completed" ||
    replay.diagnostics.length !== 0 ||
    replay.selectedHandoff?.runType !== runType
  ) {
    throw deps.mountedConflict(`Mounted ${label} handoff did not replay exactly.`);
  }
  const specialistReportPreviews = runType === "report-builder"
    ? await authority.withHandoffReadSnapshot({}, async (reader) =>
        await deps.projectReportPreviews({
          handoffs: [replay.selectedHandoff!],
          canonicalReader: reader
        })
      )
    : Object.freeze([]);
  const cockpit = buildAgentCockpit({
    status: await runtime.status(),
    generatedAt: operationTimestamp,
    selectedRunId: input.runId,
    specialistHandoffs: [replay.selectedHandoff],
    ...(specialistReportPreviews.length === 0 ? {} : { specialistReportPreviews })
  });
  if (cockpit.selectedRun?.runId !== input.runId || cockpit.selectedRun.handoff === undefined) {
    throw deps.mountedConflict(`Mounted ${label} handoff is unavailable in the selected run.`);
  }
  return Object.freeze({
    recorded: Object.freeze({ handoff: mounted.result.handoff }),
    replay,
    cockpit
  });
}
