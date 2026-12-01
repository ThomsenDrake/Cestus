import { isDeepStrictEqual } from "node:util";
import { validateResidentLoopEventSequence, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { residentLoopStreamId } from "../../agent/src/plan-observation-contracts.js";
import { taskOrchestrationStreamId } from "../../agent/src/task-orchestrator-events.js";

type Claim = KnowledgeEventOf<"agent.task.orchestration.claimed">;

export function readExactResidentGraphReclaim(
  events: readonly KnowledgeEvent[],
  binding: { readonly taskId: string; readonly attemptId: string; readonly runId: string; readonly runType: string; readonly retryGeneration: number },
  highWaterId: string
) {
  if (binding.runType !== "timeline-builder" && binding.runType !== "contradiction-finder" &&
    binding.runType !== "report-builder") return undefined;
  const streamId = taskOrchestrationStreamId(binding.taskId, binding.runType);
  const highWaterIndex = events.findIndex(event => event.id === highWaterId);
  const reclaim = events[highWaterIndex];
  const orchestration = events.slice(0, highWaterIndex + 1).filter(event => event.streamId === streamId);
  const [original, ...tail] = orchestration;
  const dispatch = tail[0]?.type === "agent.task.orchestration.checkpointed" &&
    tail[0].payload.checkpointKind === "runner-dispatching" ? tail.shift() : undefined;
  const [checkpoint, release, next] = tail;
  if (original?.type !== "agent.task.orchestration.claimed" || reclaim?.type !== "agent.task.orchestration.claimed" ||
    tail.length !== 3 || next !== reclaim ||
    checkpoint?.type !== "agent.task.orchestration.checkpointed" ||
    release?.type !== "agent.task.orchestration.released") return undefined;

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

  const envelope = events.slice(events.indexOf(original) + 1, highWaterIndex)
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
    plan.payload.authority.ledgerHighWaterEventId !== original.id || plan.payload.steps.length !== 1 ||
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

  return { original, reclaim, checkpoint, worker, plan, deadline: instruction.resumptionDeadlineAt, residentEventIds: new Set([
    ...residentEvents.map(event => event.id), request.id, checkpoint.id, release.id, approval.id
  ]) };
}
