import { isDeepStrictEqual } from "node:util";
import { validateResidentLoopEventSequence, type ActorRef, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { AppendableKnowledgeEvent } from "../../ontology/src/event-ledger.js";
import type { PrecommitGuardedEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { residentLoopStreamId } from "../../agent/src/plan-observation-contracts.js";
import { taskOrchestrationStreamId } from "../../agent/src/task-orchestrator-events.js";
import { exactMountedSourcedTurnAppendIds, verifyMountedSourcedTurnBootstrap } from "./mounted-sourced-turn-currentness.js";

type Claim = KnowledgeEventOf<"agent.task.orchestration.claimed">;
type Checkpoint = KnowledgeEventOf<"agent.task.orchestration.checkpointed">;

function graphCheckpoint(
  stream: readonly KnowledgeEvent[],
  locator: { readonly taskId: string; readonly attemptId: string; readonly runId: string },
  requestEventId: string
): Checkpoint | undefined {
  const matches = stream.filter((event): event is Checkpoint =>
    event.type === "agent.task.orchestration.checkpointed" &&
    event.payload.checkpointKind === "resident-loop-suspension" &&
    event.payload.taskId === locator.taskId && event.payload.attemptId === locator.attemptId &&
    event.payload.runId === locator.runId &&
    event.payload.residentLoopSuspension?.suspensionCategory === "approval-required" &&
    event.payload.residentLoopSuspension.requestEventId === requestEventId);
  return matches.length === 1 ? matches[0] : undefined;
}

export function hasExactSourcedTransferAdmission(events: readonly KnowledgeEvent[], claim: Claim): boolean {
  const prefix = events.slice(0, events.indexOf(claim));
  const stream = prefix.filter(event => event.streamId === claim.streamId);
  return claim.sequence === stream.length + 1 &&
    stream.length === (claim.payload.leaseClaimGeneration - 1) * 2 &&
    stream.every((prior, index) => {
      if (index % 2 !== 0) return true;
      const release = stream[index + 1];
      const generation = index / 2 + 1;
      return prior.type === "agent.task.orchestration.claimed" && prior.sequence === index + 1 &&
        prior.payload.taskId === claim.payload.taskId && prior.payload.runType === claim.payload.runType &&
        prior.payload.attemptId === claim.payload.attemptId && prior.payload.retryGeneration === claim.payload.retryGeneration &&
        prior.payload.leaseClaimGeneration === generation &&
        prior.payload.workerId === "agent_default" && prior.payload.causationEventId === claim.payload.causationEventId &&
        prior.context.actor.id === "agent_default" && prior.context.actor.kind === "agent" &&
        release?.type === "agent.task.orchestration.released" && release.sequence === index + 2 &&
        (release.payload.releaseReason === "transfer-suspension-failed" || release.payload.releaseReason === "wake-admission-failed") &&
        release.payload.checkpointEventId === undefined &&
        release.payload.taskId === prior.payload.taskId && release.payload.runType === prior.payload.runType &&
        release.payload.attemptId === prior.payload.attemptId && release.payload.retryGeneration === prior.payload.retryGeneration &&
        release.payload.leaseClaimGeneration === generation && release.payload.claimEventId === prior.id &&
        release.context.causationId === prior.id && release.payload.releasedBy === "agent_default" &&
        release.context.actor.id === "agent_default" && release.context.actor.kind === "agent" &&
        !prefix.some(event => event.type === "agent.tool.requested" && event.context.causationId === prior.id);
    });
}

export async function claimSourcedGraphReview(input: {
  readonly ledger: PrecommitGuardedEventLedger;
  readonly approval: KnowledgeEventOf<"agent.resident-domain.human-approved.v1">;
  readonly actor: ActorRef;
  readonly runType: "timeline-builder" | "contradiction-finder" | "report-builder";
  readonly mounted: Parameters<typeof readExactResidentGraphReclaim>[3];
  readonly now: () => string;
  readonly assertCurrent: () => void;
}) {
  const { approval, ledger, actor, runType } = input;
  const { taskId, attemptId, runId } = approval.payload.logicalLocator;
  const events = await ledger.readAll();
  const streamId = taskOrchestrationStreamId(taskId, runType);
  const stream = events.filter(event => event.streamId === streamId);
  const checkpoint = graphCheckpoint(stream, { taskId, attemptId, runId }, approval.payload.requestEventId);
  const original = stream.find(event => event.id === checkpoint?.payload.residentLoopSuspension?.orchestrationClaimEventId);
  const [release, existing, ...suffix] = stream.slice(checkpoint?.sequence ?? stream.length);
  if (original?.type !== "agent.task.orchestration.claimed" || checkpoint === undefined ||
    release?.type !== "agent.task.orchestration.released" || suffix.length !== 0 ||
    !isDeepStrictEqual(events.find(event => event.id === approval.id), approval)) {
    throw new Error("Sourced graph approval has no exact released claim.");
  }
  const claimedAt = input.now();
  const leaseClaimGeneration = original.payload.leaseClaimGeneration + 1;
  const draft: AppendableKnowledgeEvent<"agent.task.orchestration.claimed"> = {
    type: "agent.task.orchestration.claimed",
    version: 1,
    streamId,
    context: { ...release.context, actor, causationId: release.id, occurredAt: claimedAt },
    payload: {
      ...original.payload,
      leaseClaimGeneration,
      workerId: actor.id,
      claimedAt,
      leaseExpiresAt: new Date(Date.parse(claimedAt) + 300_000).toISOString(),
      causationEventId: release.id,
      idempotencyKey: `resident-loop-reclaim:${taskId}:${attemptId}:${leaseClaimGeneration}`
    }
  };
  const prospective = existing ?? { ...draft, id: "evt_pending_sourced_graph_reclaim", sequence: release.sequence + 1 };
  const scope = { taskId, attemptId, runId, runType, retryGeneration: original.payload.retryGeneration };
  const exact = await readExactResidentGraphReclaim(
    existing === undefined ? [...events, prospective] : events, scope, prospective.id, input.mounted
  );
  if (exact === undefined || exact.checkpoint.id !== checkpoint.id || !exact.residentEventIds.has(approval.id) ||
    !isDeepStrictEqual(exact.worker, actor) || Date.parse(exact.reclaim.payload.leaseExpiresAt) <= Date.parse(claimedAt)) {
    throw new Error("Sourced graph reclaim does not match the exact approved suspension.");
  }
  input.assertCurrent();
  if (existing === undefined) await ledger.appendWithPrecommitGuard(draft, {
    expectedNextSequence: release.sequence + 1,
    expectedGlobalEventCount: events.length
  }, input.assertCurrent);
  return Object.freeze({
    taskId, attemptId, runId,
    checkpointSemanticKey: checkpoint.payload.resumeIdempotencyKey,
    requestEventId: approval.payload.requestEventId,
    previewHash: approval.payload.approvedPreviewHash
  });
}

export async function readExactResidentGraphReclaim(
  events: readonly KnowledgeEvent[],
  binding: { readonly taskId: string; readonly attemptId: string; readonly runId: string; readonly runType: string; readonly retryGeneration: number },
  highWaterId: string,
  mounted: {
    readonly workspaceId: string;
    readonly policyVersion: string;
    readonly policyDigest: string;
    readonly readPacket: (hash: `sha256:${string}`) => Promise<Buffer>;
  }
) {
  if (binding.runType !== "timeline-builder" && binding.runType !== "contradiction-finder" &&
    binding.runType !== "report-builder") return undefined;
  const streamId = taskOrchestrationStreamId(binding.taskId, binding.runType);
  const highWaterIndex = events.findIndex(event => event.id === highWaterId);
  const reclaim = events[highWaterIndex];
  const orchestration = events.slice(0, highWaterIndex + 1).filter(event => event.streamId === streamId);
  if (reclaim?.type !== "agent.task.orchestration.claimed") return undefined;
  const release = orchestration.find(event => event.id === reclaim.context.causationId);
  if (release?.type !== "agent.task.orchestration.released" || release.payload.checkpointEventId === undefined) return undefined;
  const releasedCheckpoint = orchestration.find(event => event.id === release.payload.checkpointEventId);
  const requestId = releasedCheckpoint?.type === "agent.task.orchestration.checkpointed"
    ? releasedCheckpoint.payload.residentLoopSuspension?.requestEventId : undefined;
  const checkpoint = requestId === undefined ? undefined : graphCheckpoint(orchestration, binding, requestId);
  const original = orchestration.find(event => event.id === checkpoint?.payload.residentLoopSuspension?.orchestrationClaimEventId);
  if (checkpoint === undefined || checkpoint !== releasedCheckpoint || original?.type !== "agent.task.orchestration.claimed" ||
    release.sequence !== checkpoint.sequence + 1 || reclaim.sequence !== release.sequence + 1) return undefined;
  const between = orchestration.slice(original.sequence, checkpoint.sequence - 1);
  const dispatch = between[0];
  if (between.length > 1 || (dispatch !== undefined && (dispatch.type !== "agent.task.orchestration.checkpointed" ||
    dispatch.payload.checkpointKind !== "runner-dispatching"))) return undefined;

  const instruction = checkpoint.payload.residentLoopSuspension;
  const worker = checkpoint.context.actor;
  const correlationId = `corr_${binding.taskId}`;
  const generation = original.payload.leaseClaimGeneration;
  const claim = reclaim.payload;
  const sameAttempt = (event: Claim | typeof checkpoint | typeof release) =>
    event.payload.taskId === binding.taskId && event.payload.runType === binding.runType &&
    event.payload.attemptId === binding.attemptId && event.payload.retryGeneration === binding.retryGeneration &&
    event.context.correlationId === correlationId;
  if (events.some(event => event.type === "agent.task.status.changed" &&
    event.payload.taskId === binding.taskId && event.payload.status === "canceled") ||
    !orchestration.every((event, index) => event.sequence === index + 1) ||
    ![original, checkpoint, release, reclaim].every(sameAttempt) ||
    original.context.actor.kind !== "agent" || original.context.actor.id !== "agent_default" ||
    original.payload.workerId !== "agent_default" || original.payload.causationEventId !== original.context.causationId ||
    worker.kind !== "agent" || worker.id === original.payload.workerId ||
    checkpoint.payload.checkpointKind !== "resident-loop-suspension" || checkpoint.payload.runId !== binding.runId ||
    checkpoint.payload.leaseClaimGeneration !== generation || checkpoint.context.causationId !== original.id ||
    checkpoint.context.occurredAt !== checkpoint.payload.checkpointedAt ||
    instruction?.suspensionCategory !== "approval-required" || instruction.orchestrationClaimEventId !== original.id ||
    instruction.taskId !== binding.taskId || instruction.attemptId !== binding.attemptId ||
    instruction.runId !== binding.runId || instruction.leaseClaimGeneration !== generation ||
    release.payload.releaseReason !== "resident-loop-suspended" ||
    release.payload.claimEventId !== original.id || release.payload.checkpointEventId !== checkpoint.id ||
    release.payload.leaseClaimGeneration !== generation || release.payload.releasedBy !== worker.id ||
    !isDeepStrictEqual(release.context.actor, worker) || release.context.occurredAt !== release.payload.releasedAt ||
    !isDeepStrictEqual(release.payload.safeNextActions, checkpoint.payload.safeNextActions) ||
    !isDeepStrictEqual(reclaim.context.actor, worker) || claim.workerId !== worker.id ||
    claim.leaseClaimGeneration !== generation + 1 || claim.claimedAt !== reclaim.context.occurredAt ||
    claim.causationEventId !== release.id || reclaim.context.causationId !== release.id ||
    claim.idempotencyKey !== `resident-loop-reclaim:${binding.taskId}:${binding.attemptId}:${claim.leaseClaimGeneration}` ||
    Date.parse(claim.leaseExpiresAt) !== Date.parse(claim.claimedAt) + 300_000 ||
    Date.parse(claim.claimedAt) >= Date.parse(instruction.resumptionDeadlineAt) ||
    !isDeepStrictEqual(claim.selectedOrderingPosition, original.payload.selectedOrderingPosition) ||
    !isDeepStrictEqual(claim.activeBudgetSnapshot, original.payload.activeBudgetSnapshot)) return undefined;

  const originalIndex = events.indexOf(original);
  const authorizationOrdinal = events.findIndex(event =>
    event.type === "agent.provider.mounted-authorized.v1" && event.payload.runId === binding.runId &&
    event.payload.taskId === binding.taskId) + 1;
  const bootstrapIds = new Set<string>();
  let authorityAnchor = original.id;
  let envelopeStart = originalIndex + 1;
  if (authorizationOrdinal !== 0) {
    if (dispatch !== undefined || authorizationOrdinal <= envelopeStart || authorizationOrdinal > highWaterIndex ||
      worker.id !== "agent_wake_resident" || !hasExactSourcedTransferAdmission(events, original)) return undefined;
    const request = events.find(event => event.id === requestId && event.type === "agent.resident-domain.requested.v1");
    const authorization = events[authorizationOrdinal - 1];
    if (request?.type !== "agent.resident-domain.requested.v1" ||
      authorization?.type !== "agent.provider.mounted-authorized.v1") return undefined;
    const protectedRefs = new Set([
      binding.taskId, binding.attemptId, binding.runId, correlationId, original.id, checkpoint.id, release.id, reclaim.id,
      streamId, `agent_task_${binding.taskId}`, `agent_run_${binding.runId}`, residentLoopStreamId(binding),
      request.id, request.streamId, request.payload.logicalLocator.toolRequestId, request.payload.previewHash,
      authorization.id, authorization.streamId, authorization.payload.requestEventId, authorization.payload.approvalEventId,
      authorization.payload.toolRequestId, authorization.payload.endpointPolicyId, authorization.payload.feasibilityId
    ]);
    const touches = (value: unknown): boolean => typeof value === "string" ? protectedRefs.has(value)
      : value !== null && typeof value === "object" && Object.values(value).some(touches);
    const foreign = (event: KnowledgeEvent) => {
      const payload = event.payload as Record<string, unknown>;
      return (typeof payload.taskId === "string" || typeof payload.runId === "string") &&
        !touches(event.streamId) && !touches(event.context) && !touches(event.payload);
    };
    events = events.filter((event, index) => index < authorizationOrdinal || !foreign(event));
    const scope = { ...mounted, events, taskId: binding.taskId, runId: binding.runId };
    const bootstrap = await verifyMountedSourcedTurnBootstrap({ ...scope, authorizationOrdinal });
    if (bootstrap?.claim !== original) return undefined;
    const invocationEvents = events.slice(authorizationOrdinal, events.indexOf(reclaim));
    const [invoked, finished, ...afterTurn] = invocationEvents.filter(event =>
      event.type !== "agent.wake.supervisor.lease.claimed.v1");
    if (invoked?.type !== "agent.model-invocation.requested" ||
      finished?.type !== "agent.model-invocation.completed") return undefined;
    const turnEvents = await exactMountedSourcedTurnAppendIds({
      ...scope, events: events.slice(0, events.indexOf(finished) + 1),
      claimOrdinal: originalIndex + 1, beforeCount: authorizationOrdinal
    });
    if (turnEvents?.size !== 2 || !turnEvents.has(invoked.id) || !turnEvents.has(finished.id)) return undefined;
    for (const event of [bootstrap.request, bootstrap.decision, bootstrap.authorization, invoked, finished]) {
      bootstrapIds.add(event.id);
    }
    const proposal = afterTurn[0];
    if (proposal?.type === "assertion.proposed") {
      const provenance = proposal.payload.modelProvenance;
      const evidence = events.find(event => event.id === proposal.context.causationId);
      if (proposal.context.actor.kind !== "agent" || proposal.context.actor.id !== "agent_default" ||
        proposal.sequence !== 1 || proposal.streamId !== `assertion_${proposal.payload.assertionId}` ||
        provenance?.completedInvocationEventId !== finished.id || provenance.runId !== binding.runId ||
        provenance.invocationId !== finished.payload.invocationId || provenance.providerId !== finished.payload.providerId ||
        provenance.modelFamily !== finished.payload.modelFamily ||
        evidence?.type !== "evidence.ingested" || evidence.payload.evidenceId !== proposal.payload.evidenceId ||
        !bootstrap.request.payload.sourceEventIds?.includes(evidence.id)) return undefined;
      bootstrapIds.add(proposal.id);
    }
    const nextPlan = afterTurn[proposal?.type === "assertion.proposed" ? 1 : 0];
    if (nextPlan?.type !== "agent.resident-plan.recorded.v2" ||
      nextPlan.payload.causationId !== finished.id || nextPlan.context.causationId !== finished.id ||
      (proposal?.type === "assertion.proposed" && !nextPlan.payload.sourceEventIds.includes(proposal.id))) return undefined;
    authorityAnchor = bootstrap.authorization.id;
    envelopeStart = events.indexOf(nextPlan);
  } else if (original !== orchestration[0]) return undefined;
  const envelope = events.slice(envelopeStart, events.indexOf(reclaim))
    .filter(event => event.type !== "agent.wake.supervisor.lease.claimed.v1");
  if (dispatch !== undefined) {
    const [dispatchEvent, started, running] = envelope.splice(0, 3);
    if (dispatchEvent !== dispatch || dispatch.type !== "agent.task.orchestration.checkpointed" ||
      !sameAttempt(dispatch) || dispatch.payload.runId !== binding.runId ||
      dispatch.payload.leaseClaimGeneration !== generation || dispatch.context.causationId !== original.id ||
      started?.type !== "agent.specialist-run.started" || started.streamId !== `agent_run_${binding.runId}` ||
      started.payload.runId !== binding.runId || started.payload.taskId !== binding.taskId ||
      started.payload.runType !== binding.runType || started.context.causationId !== original.context.causationId ||
      started.context.correlationId !== `corr_${binding.runId}` ||
      started.payload.startedBy !== "agent_default" || started.payload.residentAgentId !== "agent_default" ||
      running?.type !== "agent.task.status.changed" || running.streamId !== `agent_task_${binding.taskId}` ||
      running.payload.runId !== binding.runId || running.payload.taskId !== binding.taskId ||
      running.payload.status !== "running" || running.payload.changedBy !== "agent_default" ||
      running.context.causationId !== started.id || running.context.correlationId !== correlationId ||
      [dispatch, started, running].some(event => event.context.actor.kind !== "agent" ||
        event.context.actor.id !== "agent_default")) return undefined;
  }
  const plan = envelope.shift();
  const context = envelope[0]?.type === "agent.resident-observation.recorded.v2" ? envelope.shift() : undefined;
  const request = envelope.shift();
  const step = envelope[0]?.type === "agent.resident-tool-step.recorded.v2" ? envelope.shift() : undefined;
  const [observation, checkpointEvent, suspension, result, releaseEvent, approval] = envelope;
  if (plan?.type !== "agent.resident-plan.recorded.v2" || request?.type !== "agent.resident-domain.requested.v1" ||
    envelope.length !== 6 || checkpointEvent !== checkpoint || releaseEvent !== release ||
    observation?.type !== "agent.resident-observation.recorded.v2" ||
    suspension?.type !== "agent.resident-loop.suspended.v2" || result?.type !== "agent.resident-loop.result.recorded.v2" ||
    approval?.type !== "agent.resident-domain.human-approved.v1") return undefined;

  const locator = request.payload.logicalLocator;
  const planned = plan.payload.steps[0];
  const wait = suspension.payload.checkpoint;
  const residentEvents = [plan, ...(context === undefined ? [] : [context]), ...(step === undefined ? [] : [step]), observation, suspension, result];
  const times = [original, plan, request, observation, checkpoint, suspension, result, release, approval, reclaim]
    .map(event => Date.parse(event.context.occurredAt));
  if (times.some((time, index) => !Number.isFinite(time) || (index > 0 && time < times[index - 1]!)) ||
    Date.parse(approval.context.occurredAt) <= Date.parse(request.context.occurredAt) ||
    !validateResidentLoopEventSequence(residentEvents).success ||
    residentEvents.some(event => !isDeepStrictEqual(event.context.actor, worker) || event.context.correlationId !== correlationId) ||
    plan.streamId !== residentLoopStreamId(binding) ||
    plan.payload.taskId !== binding.taskId || plan.payload.attemptId !== binding.attemptId ||
    plan.payload.runId !== binding.runId || plan.payload.runMode !== binding.runType ||
    plan.payload.authority.ledgerHighWaterEventId !== authorityAnchor || plan.payload.steps.length !== 1 ||
    request.sequence !== 1 || request.context.actor.kind !== "agent" || request.context.actor.id !== "agent_default" ||
    request.context.correlationId !== correlationId || request.context.causationId !== plan.id ||
    request.payload.planRecordEventId !== plan.id || instruction.planRecordEventId !== plan.id ||
    !isDeepStrictEqual(request.payload.authority, plan.payload.authority) ||
    request.payload.authorizationKind !== "human-approval" || request.payload.requiredApprovalClass !== "ledger-review" ||
    request.payload.sideEffectClass !== "ledger-review" || instruction.requestEventId !== request.id ||
    locator.workspaceId !== plan.payload.workspaceId || locator.taskId !== binding.taskId ||
    locator.attemptId !== binding.attemptId || locator.runId !== binding.runId ||
    locator.planId !== plan.payload.planId || locator.planRevision !== plan.payload.planRevision ||
    locator.toolId !== "ontology.assertion.accept" || locator.toolVersion !== "0.1.0" ||
    planned?.toolId !== locator.toolId || planned?.toolVersion !== locator.toolVersion ||
    planned?.ordinal !== locator.stepOrdinal || planned?.toolRequestId !== locator.toolRequestId ||
    planned?.executionCapabilityHash !== locator.executionCapabilityHash ||
    instruction.finalObservationEventId !== observation.id || suspension.context.causationId !== checkpoint.id ||
    suspension.payload.suspensionCategory !== "approval-required" || wait.authorizationKind !== "awaiting-human-approval" ||
    wait.orchestrationCheckpointEventId !== checkpoint.id || wait.requestEventId !== request.id ||
    wait.resumptionDeadlineAt !== instruction.resumptionDeadlineAt || wait.nextSafeAction !== instruction.nextSafeAction ||
    result.payload.outcome !== "resumable" || result.context.causationId !== suspension.id ||
    release.context.causationId !== result.id ||
    approval.streamId !== request.streamId || approval.sequence !== 2 || approval.context.actor.kind !== "human" ||
    approval.context.actor.id === worker.id || approval.context.actor.id === request.context.actor.id ||
    approval.context.causationId !== request.id || approval.context.correlationId !== correlationId ||
    approval.payload.requestEventId !== request.id || approval.payload.decisionEventId !== approval.id ||
    approval.payload.approvedBy !== approval.context.actor.id || approval.payload.approvedPreviewHash !== request.payload.previewHash ||
    approval.payload.executionCapabilityHash !== request.payload.executionCapabilityHash ||
    !isDeepStrictEqual(approval.payload.logicalLocator, locator)) return undefined;

  return { original, reclaim, checkpoint, worker, plan, authorityAnchor, deadline: instruction.resumptionDeadlineAt, residentEventIds: new Set([
    ...bootstrapIds, ...residentEvents.map(event => event.id), request.id, checkpoint.id, release.id, approval.id
  ]) };
}
