import { buildAgentProjection, type AgentStatusDto } from "../../agent/src/index.js";
import { assertSourcedTurnCredentialSafe } from "../../agent/src/sourced-investigation-turn-transfer.js";
import type { ActorRef, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { hasPrecommitGuardedAppend, SQLiteEventLedger, type PrecommitGuardedEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { EvidenceContentError } from "./evidence-content.js";

type GraphRequest = KnowledgeEventOf<"agent.resident-domain.requested.v1">;

function isGraphRequest(event: KnowledgeEvent): event is GraphRequest {
  return event.type === "agent.resident-domain.requested.v1" &&
    event.payload.authorizationKind === "human-approval" &&
    event.payload.sideEffectClass === "ledger-review" &&
    event.payload.requiredApprovalClass === "ledger-review" &&
    event.payload.logicalLocator.toolId === "ontology.assertion.accept" &&
    event.payload.logicalLocator.toolVersion === "0.1.0";
}

export function readResidentGraphGrounding(
  events: readonly KnowledgeEvent[],
  toolRequestId: string,
  previewHash: string,
  authorizedContentHash: (evidenceId: string) => string | undefined
) {
  const requests = events.filter((event): event is GraphRequest =>
    isGraphRequest(event) && event.payload.logicalLocator.toolRequestId === toolRequestId &&
    event.payload.previewHash === previewHash);
  if (requests.length !== 1) return undefined;
  const request = requests[0]!;
  const sources = new Set(request.payload.sourceEventIds);
  const proposals = events.filter((event): event is KnowledgeEventOf<"assertion.proposed"> =>
    event.type === "assertion.proposed" && sources.has(event.id));
  const records = events.filter((event): event is KnowledgeEventOf<"evidence.ingested"> =>
    event.type === "evidence.ingested" && sources.has(event.id));
  const proposal = proposals.length === 1 ? proposals[0] : undefined;
  const evidence = records.length === 1 ? records[0] : undefined;
  if (proposal === undefined || evidence === undefined ||
    proposal.context.causationId !== evidence.id || proposal.payload.evidenceId !== evidence.payload.evidenceId ||
    !request.payload.inputArtifactHashes.includes(evidence.payload.contentHash)) return undefined;
  const { assertionId, evidenceId, subjectRef, predicate, object, grounding } = proposal.payload;
  if (grounding === undefined) return undefined;
  try {
    if (authorizedContentHash(evidenceId) !== evidence.payload.contentHash) return undefined;
  } catch (error) {
    if (!(error instanceof EvidenceContentError)) throw error;
    return undefined;
  }
  const preview = { assertionId, evidenceId, ...(subjectRef === undefined ? {} : { subjectRef }), predicate, object, grounding };
  try {
    assertSourcedTurnCredentialSafe(JSON.stringify(preview));
  } catch {
    return undefined;
  }
  return preview;
}

function approvalWait(events: readonly KnowledgeEvent[], request: GraphRequest) {
  const locator = request.payload.logicalLocator;
  const checkpoints = events.filter((event) =>
    event.type === "agent.task.orchestration.checkpointed" &&
    event.payload.residentLoopSuspension?.suspensionCategory === "approval-required" &&
    event.payload.residentLoopSuspension.requestEventId === request.id &&
    event.payload.residentLoopSuspension.planRecordEventId === request.payload.planRecordEventId &&
    event.payload.taskId === locator.taskId &&
    event.payload.attemptId === locator.attemptId &&
    event.payload.runId === locator.runId
  );
  const checkpoint = checkpoints[0];
  if (checkpoints.length !== 1 || checkpoint?.type !== "agent.task.orchestration.checkpointed") return undefined;
  const instruction = checkpoint.payload.residentLoopSuspension!;
  const releases = events.filter((event) =>
    event.type === "agent.task.orchestration.released" &&
    event.streamId === checkpoint.streamId &&
    event.payload.releaseReason === "resident-loop-suspended" &&
    event.payload.checkpointEventId === checkpoint.id &&
    event.payload.claimEventId === instruction.orchestrationClaimEventId
  );
  const release = releases[0];
  if (releases.length !== 1 || release?.type !== "agent.task.orchestration.released") return undefined;
  return { checkpoint, release, deadline: Date.parse(instruction.resumptionDeadlineAt) };
}

function graphApprovalTaskIsLive(events: readonly KnowledgeEvent[], request: GraphRequest): boolean {
  const { taskId, attemptId } = request.payload.logicalLocator;
  return !events.some(event =>
    (event.type === "agent.task.status.changed" && event.payload.taskId === taskId &&
      event.payload.status === "canceled") ||
    ((event.type === "agent.task.orchestration.completed" || event.type === "agent.task.orchestration.failed") &&
      event.payload.taskId === taskId && event.payload.attemptId === attemptId)
  );
}

export function residentGraphApprovalCockpitInput(
  events: readonly KnowledgeEvent[],
  status: AgentStatusDto
) {
  const additionalTaskIdsByRunId = new Map<string, string>();
  const requests: AgentStatusDto["toolRequests"][number][] = [];
  const existingIds = new Set(status.toolRequests.map((request) => request.toolRequestId));
  const streams = new Map<string, KnowledgeEvent[]>();
  for (const event of events) {
    if (!event.type.startsWith("agent.resident-domain.")) continue;
    const stream = streams.get(event.streamId) ?? [];
    stream.push(event);
    streams.set(event.streamId, stream);
  }
  for (const stream of streams.values()) {
    const request = stream[0]!;
    if (!isGraphRequest(request)) continue;
    const locator = request.payload.logicalLocator;
    if (existingIds.has(locator.toolRequestId)) continue;
    const wait = approvalWait(events, request);
    if (wait === undefined) continue;
    const decision = stream[1];
    const outcome = stream.find((event) => event.type === "agent.resident-domain.outcome-observed.v1");
    const terminal = stream.at(-1);
    const statusOfRequest = terminal?.type === "agent.resident-domain.completed.v1" ? "completed"
      : terminal?.type === "agent.resident-domain.failed.v1" ? "failed"
      : decision?.type === "agent.resident-domain.denied.v1" ? "denied"
      : decision?.type === "agent.resident-domain.human-approved.v1" ? "approved"
      : stream.length === 1 ? "requested" : undefined;
    if (statusOfRequest === undefined) continue;
    additionalTaskIdsByRunId.set(locator.runId, locator.taskId);
    requests.push({
      toolRequestId: locator.toolRequestId,
      runId: locator.runId,
      toolId: locator.toolId,
      toolVersion: locator.toolVersion,
      requestedBy: request.context.actor.id,
      sideEffectClass: "ledger-review",
      requiredApprovalClass: "ledger-review",
      previewHash: request.payload.previewHash,
      scope: "Review the sourced ontology assertion for acceptance.",
      estimatedEffect: "Accept one proposed assertion into the canonical ontology ledger.",
      state: statusOfRequest,
      requestedAt: request.context.occurredAt,
      sourceEventIds: request.payload.sourceEventIds,
      inputArtifactHashes: request.payload.inputArtifactHashes,
      eventIds: stream.map((event) => event.id),
      causationIds: stream.flatMap((event) => event.context.causationId ?? []),
      resultEventIds: outcome?.payload.domainEventIds ?? [],
      artifactHashes: outcome?.payload.artifactHashes ?? [],
      readModelChanges: [],
      allowedActions: [],
      ...(decision?.type === "agent.resident-domain.human-approved.v1" ? {
        approvedBy: decision.payload.approvedBy,
        approvedPreviewHash: decision.payload.approvedPreviewHash,
        approvedAt: decision.context.occurredAt,
        approvalRationale: decision.payload.rationale ?? "Approved exact resident graph preview."
      } : {}),
      ...(decision?.type === "agent.resident-domain.denied.v1" ? {
        deniedBy: decision.payload.deniedBy,
        deniedAt: decision.context.occurredAt,
        denialRationale: decision.payload.denialReason
      } : {}),
      ...(terminal?.type === "agent.resident-domain.completed.v1" ? {
        completedAt: terminal.context.occurredAt,
        resultSummary: outcome?.payload.resultSummary
      } : {}),
      ...(terminal?.type === "agent.resident-domain.failed.v1" ? {
        failedAt: terminal.context.occurredAt,
        failureCategory: "domain-gate-failed" as const,
        failureMessage: terminal.payload.safeMessage,
        retryable: false
      } : {})
    });
  }
  return {
    status: { ...status, toolRequests: [...status.toolRequests, ...requests] },
    additionalTaskIdsByRunId
  };
}

export function readResumableSourcedGraphApproval(
  events: readonly KnowledgeEvent[],
  toolRequestId: string,
  actor: ActorRef,
  previewHash: string,
  now: string
): KnowledgeEventOf<"agent.resident-domain.human-approved.v1"> | undefined {
  const request = events.find((event): event is GraphRequest =>
    isGraphRequest(event) && event.payload.logicalLocator.toolRequestId === toolRequestId);
  if (request === undefined || actor.kind !== "human" || request.payload.previewHash !== previewHash ||
    !events.some(event => event.type === "agent.provider.mounted-authorized.v1" &&
      event.id === request.payload.authority.ledgerHighWaterEventId)) return undefined;
  if (!graphApprovalTaskIsLive(events, request)) return undefined;
  const approval = events.find(event => event.type === "agent.resident-domain.human-approved.v1" &&
    event.streamId === request.streamId && event.payload.requestEventId === request.id);
  if (approval?.type !== "agent.resident-domain.human-approved.v1" || approval.context.actor.id !== actor.id ||
    approval.payload.approvedBy !== actor.id || approval.payload.approvedPreviewHash !== previewHash) return undefined;
  const completed = events.find(event => event.type === "agent.resident-domain.completed.v1" &&
    event.streamId === request.streamId && event.payload.requestEventId === request.id);
  if (completed?.type === "agent.resident-domain.completed.v1") {
    const authorization = completed.payload.authorization;
    return authorization.authorizationKind === "human-approval" && authorization.decisionEventId === approval.id &&
      !events.some(event => event.type === "agent.tool.requested" && event.context.causationId === completed.id)
      ? approval : undefined;
  }
  const wait = approvalWait(events, request);
  return wait !== undefined && Date.parse(now) < wait.deadline ? approval : undefined;
}

export async function decideResidentGraphApproval(input: {
  readonly ledger: EventLedger;
  readonly events: readonly KnowledgeEvent[];
  readonly toolRequestId: string;
  readonly actor: ActorRef;
  readonly decision: {
    readonly kind: "approve";
    readonly rationale: string;
    readonly previewHash: string;
  } | {
    readonly kind: "deny";
    readonly rationale: string;
  };
  readonly now: () => string;
  readonly assertMounted: () => void;
}): Promise<KnowledgeEvent | undefined> {
  const matches = input.events.filter((event): event is GraphRequest =>
    isGraphRequest(event) && event.payload.logicalLocator.toolRequestId === input.toolRequestId
  );
  const request = matches[0];
  if (request === undefined) return undefined;
  const wait = approvalWait(input.events, request);
  const locator = request.payload.logicalLocator;
  const now = input.now();
  const requestIndex = input.events.indexOf(request);
  if (
    matches.length !== 1 || wait === undefined ||
    request.sequence !== 1 ||
    request.context.actor.kind !== "agent" || request.context.actor.id !== locator.residentAgentId ||
    input.events.some((event) => event.type === "agent.tool.requested" && event.payload.toolRequestId === input.toolRequestId) ||
    input.events.some((event) => event.streamId === request.streamId && event.id !== request.id) ||
    !(Date.parse(request.context.occurredAt) < Date.parse(now) && Date.parse(now) < wait.deadline) ||
    !graphApprovalTaskIsLive(input.events, request) ||
    input.events.some((event, index) =>
      index > requestIndex && (event.type === "agent.identity.updated" || event.type === "agent.policy.installed")
    ) ||
    !hasPrecommitGuardedAppend(input.ledger)
  ) {
    throw new Error("Concurrency conflict: resident graph approval wait is not current.");
  }
  if (input.actor.kind !== "human" || input.actor.id === request.context.actor.id ||
    input.actor.id === locator.residentAgentId || input.actor.id === wait.release.payload.releasedBy) {
    throw new Error("Tool approval requires an independent human actor.");
  }
  if (input.decision.kind === "approve" && input.decision.previewHash !== request.payload.previewHash) {
    throw new Error("Stale approval preview hash.");
  }
  const authority = input.events.find(event => event.id === request.payload.authority.ledgerHighWaterEventId);
  if (authority?.type === "agent.provider.mounted-authorized.v1") {
    const transferApproval = input.events.find(event => event.id === authority.payload.approvalEventId);
    const transferOperatorId = transferApproval?.type === "agent.tool.approved" &&
      transferApproval.context.actor.kind === "human" && transferApproval.payload.approvedBy === transferApproval.context.actor.id
      ? transferApproval.context.actor.id
      : transferApproval?.type === "agent.tool.policy-authorized.v1" && transferApproval.context.actor.kind === "agent" &&
        transferApproval.context.actor.id === locator.residentAgentId
        ? transferApproval.payload.operatorId : undefined;
    if (authority.payload.taskId !== locator.taskId || authority.payload.runId !== locator.runId ||
      transferOperatorId === undefined || transferOperatorId !== input.actor.id) {
      throw new Error("Concurrency conflict: sourced graph decision does not match the authorized operator.");
    }
  }
  const context = {
    ...request.context,
    actor: input.actor,
    occurredAt: now,
    causationId: request.id
  };
  const binding = {
    logicalLocator: locator,
    executionCapabilityHash: request.payload.executionCapabilityHash,
    causationId: request.id,
    correlationId: request.payload.correlationId,
    authorizationKind: "human-approval" as const,
    requestEventId: request.id
  };
  if (input.decision.kind === "deny") {
    const denied = {
      type: "agent.resident-domain.denied.v1",
      version: 1,
      streamId: request.streamId,
      context,
      payload: {
        ...binding,
        schemaVersion: "resident-domain-denied.v1",
        deniedBy: input.actor.id,
        denialReason: input.decision.rationale
      }
    } as const;
    if (authority?.type !== "agent.provider.mounted-authorized.v1") {
      return await input.ledger.appendWithPrecommitGuard(denied, {
        expectedGlobalEventCount: input.events.length, expectedNextSequence: 2
      }, input.assertMounted);
    }
    const orchestration = input.events.filter(event => event.streamId === wait.release.streamId);
    const taskStreamId = `agent_task_${locator.taskId}`;
    const taskStream = input.events.filter(event => event.streamId === taskStreamId);
    const task = buildAgentProjection(input.events).tasks.get(locator.taskId);
    if (!(input.ledger instanceof SQLiteEventLedger) || orchestration.at(-1)?.id !== wait.release.id ||
      task?.status !== "queued" || task.runId !== undefined) {
      throw new Error("Concurrency conflict: sourced graph denial is not current.");
    }
    const reason = "The operator denied the sourced graph review.";
    const terminalContext = { ...context, actor: request.context.actor };
    const [decision] = await input.ledger.appendBatchWithPrecommitGuard([
      denied,
      {
        type: "agent.task.orchestration.failed", version: 1, streamId: wait.release.streamId, context: terminalContext,
        payload: {
          taskId: locator.taskId, runType: wait.checkpoint.payload.runType, attemptId: locator.attemptId,
          retryGeneration: wait.checkpoint.payload.retryGeneration, runId: locator.runId,
          failedAt: now, category: "approval-denied", message: reason, retryable: false,
          allowedActions: ["inspect-denial"], relatedEventIds: [request.id]
        }
      },
      {
        type: "agent.task.status.changed", version: 1, streamId: taskStreamId, context: terminalContext,
        payload: { taskId: locator.taskId, runId: locator.runId, status: "failed", changedBy: locator.residentAgentId, reason }
      }
    ], {
      decisionId: `sourced-graph-denial:${request.id}`, expectedGlobalEventCount: input.events.length,
      expectedNextSequences: {
        [request.streamId]: 2, [wait.release.streamId]: wait.release.sequence + 1, [taskStreamId]: taskStream.length + 1
      }
    }, input.assertMounted);
    return decision;
  }
  const event: Parameters<PrecommitGuardedEventLedger["appendWithPrecommitGuard"]>[0] = {
    type: "agent.resident-domain.human-approved.v1",
    version: 1,
    streamId: request.streamId,
    context,
    payload: {
      ...binding,
      schemaVersion: "resident-domain-human-approved.v1",
      approvedBy: input.actor.id,
      approvedPreviewHash: request.payload.previewHash,
      rationale: input.decision.rationale
    }
  };
  return await input.ledger.appendWithPrecommitGuard(event, {
    expectedGlobalEventCount: input.events.length,
    expectedNextSequence: 2
  }, input.assertMounted);
}
