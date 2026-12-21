import { isDeepStrictEqual } from "node:util";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { validateKnowledgeEvent, type AppendableKnowledgeEvent, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { guardedDecisionEventId, type SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { authoritativeFinalOutputStepSchemaId, buildSpecialistHandoffProjection } from "../../agent/src/specialist-handoff-projection.js";
import {
  buildAuthorityBoundSpecialistHandoffManifest,
  canonicalSpecialistHandoffJson,
  canonicalSpecialistHandoffMaterialBytes,
  computeSpecialistHandoffId,
  hashSpecialistHandoffManifest
} from "../../agent/src/specialist-handoff-manifest.js";
import { assertSourcedTurnCredentialSafe } from "../../agent/src/sourced-investigation-turn-transfer.js";

export const sourcedGraphReviewDraftKind = "sourced-graph-review-draft";
export const sourcedGraphReviewDraftSchema = "model-turn-result.v1";

export async function completeMountedSourcedGraphInvestigation(input: {
  readonly ledger: SQLiteEventLedger;
  readonly events: readonly KnowledgeEvent[];
  readonly assertCurrent: () => void;
  readonly manifestStore: FileBlobStore;
  readonly materialStore: FileBlobStore;
  readonly modelStore: FileBlobStore;
  readonly graphRequest: KnowledgeEventOf<"agent.resident-domain.requested.v1">;
  readonly graphCompleted: KnowledgeEventOf<"agent.resident-domain.completed.v1">;
  readonly acceptance: KnowledgeEventOf<"assertion.accepted">;
  readonly reclaim: KnowledgeEventOf<"agent.task.orchestration.claimed">;
  readonly firstTransfer: KnowledgeEventOf<"agent.tool.requested">;
  readonly secondTransfer: KnowledgeEventOf<"agent.tool.requested">;
  readonly modelCompleted: KnowledgeEventOf<"agent.model-invocation.completed">;
}) {
  const { events, graphRequest, graphCompleted, acceptance, reclaim, firstTransfer, secondTransfer, modelCompleted } = input;
  const { workspaceId, taskId, runId, attemptId } = graphRequest.payload.logicalLocator;
  const { runType, retryGeneration } = reclaim.payload;
  input.assertCurrent();
  if (reclaim.payload.taskId !== taskId || reclaim.payload.attemptId !== attemptId ||
    modelCompleted.payload.runId !== runId || firstTransfer.payload.runId !== runId ||
    secondTransfer.payload.runId !== runId || secondTransfer.context.causationId !== graphCompleted.id ||
    ![graphRequest, graphCompleted, acceptance, reclaim, firstTransfer, secondTransfer, modelCompleted]
      .every(expected => events.some(event => isDeepStrictEqual(event, expected)))) throw unavailable();

  const invocation = events.find(event => event.id === modelCompleted.context.causationId);
  const transferDecision = events.find(event => event.id === invocation?.context.causationId);
  if (invocation?.type !== "agent.model-invocation.requested" ||
    invocation.streamId !== modelCompleted.streamId || invocation.sequence !== 1 || modelCompleted.sequence !== 2 ||
    invocation.payload.invocationId !== modelCompleted.payload.invocationId ||
    invocation.payload.runId !== runId || invocation.payload.providerId !== modelCompleted.payload.providerId ||
    invocation.payload.modelFamily !== modelCompleted.payload.modelFamily ||
    (transferDecision?.type !== "agent.tool.approved" && transferDecision?.type !== "agent.tool.policy-authorized.v1") ||
    transferDecision.streamId !== secondTransfer.streamId ||
    transferDecision.context.causationId !== secondTransfer.id ||
    (transferDecision.type === "agent.tool.approved"
      ? transferDecision.payload.approvedPreviewHash : transferDecision.payload.authorizedPreviewHash) !== secondTransfer.payload.previewHash ||
    graphCompleted.payload.authorization.authorizationKind !== "human-approval" ||
    (transferDecision.type === "agent.tool.approved"
      ? transferDecision.payload.approvedBy : transferDecision.payload.operatorId) !== graphCompleted.payload.authorization.approvedBy) throw unavailable();

  const stepSchemaId = authoritativeFinalOutputStepSchemaId(runType);
  if (stepSchemaId === undefined) throw unavailable();
  const decisionId = `sourced-graph-completion:${graphCompleted.id}:${modelCompleted.id}`;
  const ids = Array.from({ length: 8 }, (_, index) => guardedDecisionEventId(decisionId, index));
  const [startedId, , finalId, preparedId, recordedId, terminalId, completedId] = ids as [
    string, string, string, string, string, string, string, string
  ];
  const occurredAt = modelCompleted.context.occurredAt;
  const runStream = `agent_run_${runId}`;
  const taskStream = `agent_task_${taskId}`;
  const context = (causationId: string) => ({
    ...modelCompleted.context, causationId, correlationId: `corr_${runId}_sourced_graph_completion`
  });
  const sourceEventIds = [...new Set([...(secondTransfer.payload.sourceEventIds ?? []), acceptance.id])];
  const relatedEventIds = [graphRequest.id, graphCompleted.id, secondTransfer.id, transferDecision.id, modelCompleted.id];
  const safeSummary = "The operator accepted one sourced assertion. The follow-up model draft is ready for review.";
  const outputHash = modelCompleted.payload.outputArtifactHash as `sha256:${string}`;
  const output = await input.modelStore.get(outputHash);
  assertSourcedTurnCredentialSafe(output.toString("utf8"));
  if ((await input.materialStore.put(output)).contentHash !== outputHash) throw unavailable();
  const material = {
    status: "ready-for-review" as const, safeSummary,
    contextPackRefs: [],
    outputArtifacts: [{
      artifactId: `artifact_${runId}_graph_review`, artifactKind: sourcedGraphReviewDraftKind,
      schemaId: sourcedGraphReviewDraftSchema, artifactHash: outputHash, safeSummary
    }],
    toolRequestIds: [firstTransfer.payload.toolRequestId, secondTransfer.payload.toolRequestId],
    approvalRequirements: [], nextSafeActions: [],
    sourceEventIds, relatedEventIds
  };
  const materialBytes = canonicalSpecialistHandoffMaterialBytes({ ...material, schemaVersion: "agent-specialist-handoff-material.v1" });
  const { contentHash: materialHash } = await input.manifestStore.put(materialBytes);
  const outputArtifactHashes = [outputHash];
  const finalOutputStepId = `step_${runId}_final_output`;
  const handoffId = computeSpecialistHandoffId({
    runId, taskId, runType, status: material.status, finalOutputEventId: finalId, outputArtifactHashes, handoffRevision: 1
  });
  const manifest = buildAuthorityBoundSpecialistHandoffManifest({
    ...material, handoffId, handoffRevision: 1, runId, taskId, runType,
    residentAgentId: "agent_default", generatedAt: occurredAt, stateKind: "completed",
    finalOutputStepId, finalOutputEventId: finalId, handoffMaterialArtifactHash: materialHash,
    authorityBinding: {
      ...graphRequest.payload.authority,
      workspaceIdentityHash: contentHash(graphRequest.payload.authority.workspaceIdentityHash),
      policyHash: contentHash(graphRequest.payload.authority.policyHash),
      activeLocksHash: contentHash(graphRequest.payload.authority.activeLocksHash)
    }
  });
  const manifestHash = hashSpecialistHandoffManifest(manifest);
  if ((await input.manifestStore.put(canonicalSpecialistHandoffJson(manifest))).contentHash !== manifestHash) throw unavailable();
  const handoffBinding = {
    handoffId, handoffRevision: 1,
    idempotencyKey: `specialist-handoff:${runId}:${taskId}:${runType}:${material.status}:${manifestHash}`,
    handoffManifestHash: manifestHash, handoffDtoHash: manifest.handoffDtoHash,
    handoffMaterialArtifactHash: materialHash, manifestSchemaVersion: manifest.schemaVersion,
    authorityBinding: manifest.authorityBinding, runId, taskId, runType,
    residentAgentId: "agent_default" as const, status: material.status, safeSummary,
    finalOutputStepId, finalOutputEventId: finalId, contextPackHashes: [],
    outputArtifactHashes, toolRequestIds: material.toolRequestIds, sourceEventIds, relatedEventIds
  };
  const drafts: AppendableKnowledgeEvent[] = [
    {
      type: "agent.specialist-run.started", version: 1, streamId: runStream, context: context(graphCompleted.id),
      payload: { runId, taskId, workspaceId, runType, residentAgentId: "agent_default", startedBy: "agent_default", sourceEventIds }
    }, {
      type: "agent.task.status.changed", version: 1, streamId: taskStream, context: context(startedId),
      payload: { taskId, runId, status: "running", changedBy: "agent_default", reason: "Sourced graph review completed." }
    }, {
      type: "agent.specialist-run.step.recorded", version: 1, streamId: runStream, context: context(modelCompleted.id),
      payload: {
        runId, stepId: finalOutputStepId, summary: safeSummary, stepKind: "final-output", stepSchemaId,
        idempotencyKey: `specialist-final-output:${runId}:${taskId}:${runType}:${material.status}:${materialHash}`,
        handoffMaterialArtifactHash: materialHash, inputArtifactHashes: [], outputArtifactHashes
      }
    }, {
      type: "agent.specialist-handoff.prepared", version: 1, streamId: runStream,
      context: context(finalId), payload: handoffBinding
    }, {
      type: "agent.specialist-handoff.recorded", version: 1, streamId: runStream,
      context: context(preparedId), payload: { ...handoffBinding, preparedEventId: preparedId, verifiedAt: occurredAt }
    }, {
      type: "agent.specialist-run.completed", version: 1, streamId: runStream, context: context(recordedId),
      payload: { runId, completedAt: occurredAt, outputArtifactHashes, relatedEventIds, summary: safeSummary }
    }, {
      type: "agent.task.orchestration.completed", version: 1, streamId: reclaim.streamId, context: context(terminalId),
      payload: {
        taskId, attemptId, runId, runType, retryGeneration, completedAt: occurredAt,
        specialistRunCompletedEventId: terminalId, finalOutputStepEventId: finalId,
        handoffPreparedEventId: preparedId, handoffRecordedEventId: recordedId,
        handoffReadback: { handoffId, handoffManifestHash: manifestHash, handoffRecordedEventId: recordedId, verifiedAt: occurredAt }
      }
    }, {
      type: "agent.task.status.changed", version: 1, streamId: taskStream, context: context(completedId),
      payload: { taskId, runId, status: "completed", changedBy: "agent_default", reason: safeSummary }
    }
  ];
  const previous = events.filter(event => ids.includes(event.id));
  const expectedNextSequences = Object.fromEntries([runStream, taskStream, reclaim.streamId].map(stream => [
    stream, events.filter(event => event.streamId === stream).length + 1
  ]));
  const nextSequences = { ...expectedNextSequences };
  const staged = previous.length === 0 ? drafts.map((draft, index) => {
    const sequence = nextSequences[draft.streamId]!;
    nextSequences[draft.streamId] = sequence + 1;
    const checked = validateKnowledgeEvent({ ...draft, id: ids[index], sequence });
    if (!checked.success) throw unavailable();
    return checked.data;
  }) : previous;
  if (previous.length === 0 && (expectedNextSequences[runStream] !== 1 ||
    events.filter(event => event.streamId === reclaim.streamId).at(-1)?.id !== reclaim.id ||
    events.some(event => event.type === "agent.task.status.changed" && event.payload.taskId === taskId &&
      ["canceled", "failed", "completed"].includes(event.payload.status)))) throw unavailable();
  if (staged.length !== drafts.length) throw unavailable();
  const replay = await buildSpecialistHandoffProjection({
    events: previous.length === 0 ? [...events, ...staged] : events,
    runId, taskId, manifestReader: input.manifestStore
  });
  if (replay.state !== "task-completed" || replay.diagnostics.length !== 0 ||
    replay.selectedHandoff?.handoffId !== handoffId) throw unavailable();
  input.assertCurrent();
  return await input.ledger.appendLinkedBatchWithPrecommitGuard(drafts, {
    decisionId, expectedGlobalEventCount: events.length, expectedNextSequences
  }, input.assertCurrent);
}

function unavailable() {
  return new Error("The sourced graph completion has no exact verified handoff.");
}

function contentHash(value: string): `sha256:${string}` {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw unavailable();
  return value as `sha256:${string}`;
}
