import { byokModelProviders, type ByokModelProviderName } from "../../agent/src/byok-model-provider.js";
import { supportsMountedByokBackend } from "./agent-provider-configuration.js";
import { sourcedTurnTransferToolId, verifySourcedTurnTransferPacket } from "../../agent/src/sourced-investigation-turn-transfer.js";
import { sourcedTurnModelInputPolicyRef, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";

type Request = KnowledgeEventOf<"agent.tool.requested">;
type Authorization = KnowledgeEventOf<"agent.provider.mounted-authorized.v1">;
type TransferDecision = KnowledgeEventOf<"agent.tool.approved" | "agent.tool.policy-authorized.v1">;
type Append = KnowledgeEventOf<
  "agent.tool.requested" | "agent.tool.approved" | "agent.tool.policy-authorized.v1" | "agent.tool.denied" |
  "agent.model-invocation.requested" | "agent.model-invocation.completed"
>;

function isTransferDecision(event: KnowledgeEvent | undefined): event is TransferDecision {
  return event?.type === "agent.tool.approved" || event?.type === "agent.tool.policy-authorized.v1";
}

function transferDecisionOperatorId(decision: TransferDecision): string {
  return decision.type === "agent.tool.policy-authorized.v1" ? decision.payload.operatorId : decision.context.actor.id;
}

interface MountedTurnScope {
  readonly events: readonly KnowledgeEvent[];
  readonly workspaceId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly policyVersion: string;
  readonly policyDigest: string;
  readonly claimOrdinal: number;
}

export function mountedSourcedTurnAuthorization(input: MountedTurnScope): Authorization | undefined {
  const baseline = input.events.slice(0, input.claimOrdinal - 1);
  const anchor = input.events[input.claimOrdinal - 1];
  if (anchor?.type !== "agent.task.orchestration.claimed" ||
    anchor.payload.taskId !== input.taskId ||
    !["timeline-builder", "contradiction-finder", "report-builder"].includes(anchor.payload.runType)) return undefined;
  const bootstrap = readMountedSourcedTurnBootstrap(input);
  if (bootstrap !== undefined) return bootstrap.authorization;
  const latest = baseline.findLast((event): event is Authorization =>
    event.type === "agent.provider.mounted-authorized.v1" &&
    event.payload.workspaceId === input.workspaceId && event.payload.taskId === input.taskId &&
    event.payload.runId === input.runId);
  return latest?.payload.policyVersion === input.policyVersion &&
    latest.payload.policyDigest === input.policyDigest ? latest : undefined;
}

export function mountedSourcedTurnClaimOrdinal(events: readonly KnowledgeEvent[], authorizationOrdinal: number): number {
  const authorization = events[authorizationOrdinal - 1];
  if (authorization?.type !== "agent.provider.mounted-authorized.v1") return 0;
  const request = events.slice(0, authorizationOrdinal - 1).find(event => event.id === authorization.payload.requestEventId);
  if (request?.type !== "agent.tool.requested") return 0;
  return events.findIndex(event => event.type === "agent.task.orchestration.claimed" &&
    event.id === request.context.causationId) + 1;
}

export function hasOnlyForeignSourcedTurnInterleavings(
  events: readonly KnowledgeEvent[],
  claim: KnowledgeEventOf<"agent.task.orchestration.claimed">,
  request: Request,
  decision?: TransferDecision,
  authorization?: Authorization
): boolean {
  const claimIndex = events.indexOf(claim);
  const requestIndex = events.indexOf(request);
  const decisionIndex = decision === undefined ? events.length : events.indexOf(decision);
  const end = authorization === undefined ? events.length : events.indexOf(authorization);
  if (claimIndex < 0 || claimIndex >= requestIndex || requestIndex >= decisionIndex ||
    (authorization !== undefined && decisionIndex >= end)) return false;
  const protectedRefs = new Set([
    claim.id, claim.streamId, claim.context.correlationId, claim.payload.taskId, claim.payload.attemptId,
    request.id, request.streamId, request.context.correlationId, request.payload.runId, request.payload.toolRequestId,
    `agent_run_${request.payload.runId}`, `agent_task_${claim.payload.taskId}`,
    request.payload.previewHash, ...(request.payload.inputArtifactHashes ?? []),
    ...(decision === undefined ? [] : [decision.id]),
    ...(authorization === undefined ? [] : [authorization.id, authorization.streamId,
      authorization.payload.endpointPolicyId, authorization.payload.feasibilityId])
  ]);
  const touches = (value: unknown): boolean => typeof value === "string" ? protectedRefs.has(value)
    : value !== null && typeof value === "object" && Object.values(value).some(touches);
  const foreignRequests = new Map<string, Request>();
  for (const event of events.slice(0, claimIndex)) {
    if (event.type === "agent.tool.requested" && !touches(event.payload) && !touches(event.context) &&
      !touches(event.streamId)) foreignRequests.set(event.id, event);
  }
  for (const event of events.slice(claimIndex + 1, end)) {
    if (event === request || event === decision) continue;
    if (event.type.startsWith("agent.wake.supervisor.")) {
      // Lease highWaterMark is the latest ledger event id, which can be the pending
      // sourced-turn request. That lifecycle pointer is not investigation provenance.
      continue;
    }
    if (touches(event.streamId) || touches(event.context) || touches(event.payload)) return false;
    const payload = event.payload as Record<string, unknown>;
    if (typeof payload.taskId === "string" || typeof payload.runId === "string") {
      if (event.type === "agent.tool.requested") foreignRequests.set(event.id, event);
      continue;
    }
    if ((event.type === "agent.tool.approved" || event.type === "agent.tool.policy-authorized.v1" ||
      event.type === "agent.tool.denied") && event.context.causationId !== undefined) {
      const foreign = foreignRequests.get(event.context.causationId);
      if (foreign !== undefined && event.streamId === foreign.streamId &&
        event.payload.toolRequestId === foreign.payload.toolRequestId) continue;
    }
    return false;
  }
  return true;
}

function readMountedSourcedTurnBootstrap(input: MountedTurnScope) {
  const { events, claimOrdinal } = input;
  const claim = events[claimOrdinal - 1];
  const tail = events.slice(claimOrdinal);
  const request = tail.find(event => event.type === "agent.tool.requested" &&
    event.payload.runId === input.runId && event.context.causationId === claim?.id);
  const decision = tail.find(event => isTransferDecision(event) && event.context.causationId === request?.id);
  const authorization = tail.find(event => event.type === "agent.provider.mounted-authorized.v1" &&
    event.context.causationId === decision?.id);
  if (claim?.type !== "agent.task.orchestration.claimed" ||
    !["timeline-builder", "contradiction-finder", "report-builder"].includes(claim.payload.runType) ||
    claim.payload.taskId !== input.taskId || !isResident(claim) || claim.payload.workerId !== "agent_default" ||
    request?.type !== "agent.tool.requested" ||
    request.payload.runId !== input.runId || request.context.causationId !== claim.id || !isTurnAppend(request) ||
    !isTransferDecision(decision) || !isExactDecision(decision, request, transferDecisionOperatorId(decision)) ||
    authorization?.type !== "agent.provider.mounted-authorized.v1" || !isResident(authorization) ||
    authorization.sequence !== 1 || authorization.context.causationId !== decision.id ||
    authorization.context.correlationId !== request.context.correlationId) return undefined;
  const scope = authorization.payload;
  if (scope.workspaceId !== input.workspaceId || scope.taskId !== input.taskId || scope.runId !== input.runId ||
    scope.policyVersion !== input.policyVersion || scope.policyDigest !== input.policyDigest ||
    scope.requestEventId !== request.id || scope.approvalEventId !== decision.id ||
    scope.toolRequestId !== request.payload.toolRequestId || scope.approvalPreviewHash !== request.payload.previewHash ||
    scope.turnPacketHash !== request.payload.inputArtifactHashes?.[0] ||
    events.slice(0, claimOrdinal).some(event => event.streamId === request.streamId ||
      (event.type === "agent.provider.mounted-authorized.v1" &&
        event.payload.taskId === input.taskId && event.payload.runId === input.runId)) ||
    !request.payload.sourceEventIds?.every(id => events.slice(0, claimOrdinal - 1).some(event => event.id === id)) ||
    !hasOnlyForeignSourcedTurnInterleavings(events, claim, request, decision, authorization)) {
    return undefined;
  }
  return { claim, request, decision, authorization };
}

export async function verifyMountedSourcedTurnBootstrap(input: Omit<MountedTurnScope, "claimOrdinal"> & {
  readonly authorizationOrdinal: number;
  readonly readPacket: (hash: `sha256:${string}`) => Promise<Buffer>;
}) {
  if (input.authorizationOrdinal < 4) return undefined;
  const bootstrap = readMountedSourcedTurnBootstrap({
    ...input, claimOrdinal: mountedSourcedTurnClaimOrdinal(input.events, input.authorizationOrdinal)
  });
  if (bootstrap === undefined || bootstrap.authorization !== input.events[input.authorizationOrdinal - 1]) return undefined;
  const { request, decision, authorization } = bootstrap;
  const scope = authorization.payload;
  const destination = mountedSourcedTurnDestination(scope.providerId);
  if (destination === undefined) return undefined;
  try {
    const packet = verifySourcedTurnTransferPacket({
      request, bytes: await input.readPacket(scope.turnPacketHash as `sha256:${string}`), claimEventId: bootstrap.claim.id,
      scope: { ...scope, operatorId: transferDecisionOperatorId(decision), destination }
    });
    return packet.inputArtifactHash === scope.turnInputHash ? bootstrap : undefined;
  } catch {
    return undefined;
  }
}

function mountedSourcedTurnDestination(providerId: string) {
  const name = providerId.replace(/^provider_/, "") as ByokModelProviderName;
  return providerId === `provider_${name}` && Object.hasOwn(byokModelProviders, name) &&
    supportsMountedByokBackend(providerId, byokModelProviders[name].kind) ? byokModelProviders[name].endpoint : undefined;
}

export async function exactMountedSourcedTurnAppendIds(input: MountedTurnScope & {
  readonly beforeCount: number;
  readonly readPacket: (hash: `sha256:${string}`) => Promise<Buffer>;
}): Promise<ReadonlySet<string> | undefined> {
  const { events, beforeCount, claimOrdinal } = input;
  if (!events.slice(beforeCount).some(isTurnAppend)) return new Set();
  const bootstrap = readMountedSourcedTurnBootstrap(input);
  const turnStart = bootstrap === undefined ? claimOrdinal : events.indexOf(bootstrap.authorization) + 1;
  const baseline = events.slice(0, bootstrap === undefined ? claimOrdinal - 1 : turnStart);
  const authorization = mountedSourcedTurnAuthorization(input);
  if (authorization === undefined ||
    authorization.sequence !== 1 || !isResident(authorization) ||
    authorization.context.causationId !== authorization.payload.approvalEventId) return undefined;
  const scope = authorization.payload;
  const mountedDestination = mountedSourcedTurnDestination(scope.providerId);
  if (mountedDestination === undefined) return undefined;
  const destination: string = mountedDestination;
  const firstDecisionIndex = baseline.findIndex((event) => event.id === scope.approvalEventId);
  const firstRequest = baseline.slice(0, firstDecisionIndex).find((event) => event.id === scope.requestEventId);
  const firstDecision = baseline[firstDecisionIndex];
  if (firstRequest?.type !== "agent.tool.requested" || !isTransferDecision(firstDecision) ||
    firstRequest.payload.toolRequestId !== scope.toolRequestId ||
    firstRequest.payload.previewHash !== scope.approvalPreviewHash ||
    firstRequest.payload.inputArtifactHashes?.[0] !== scope.turnPacketHash ||
    firstDecisionIndex >= baseline.indexOf(authorization)) return undefined;
  const operatorId = transferDecisionOperatorId(firstDecision);
  if (!isExactDecision(firstDecision, firstRequest, operatorId)) return undefined;
  const sourceEventIds = JSON.stringify(firstRequest.payload.sourceEventIds);

  const packets = new Map<string, Awaited<ReturnType<typeof verifyPacket>>>();
  async function verifyPacket(request: Request) {
    const hash = request.payload.inputArtifactHashes?.[0];
    if (typeof hash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(hash) ||
      JSON.stringify(request.payload.sourceEventIds) !== sourceEventIds) {
      throw new Error("Invalid turn packet provenance.");
    }
    return verifySourcedTurnTransferPacket({
      request, bytes: await input.readPacket(hash as `sha256:${string}`),
      ...(bootstrap?.request === request ? { claimEventId: bootstrap.claim.id } : {}),
      scope: { ...scope, operatorId, destination }
    });
  }
  async function readPacket(request: Request) {
    const prior = packets.get(request.id);
    if (prior !== undefined) return prior;
    const packet = await verifyPacket(request);
    packets.set(request.id, packet);
    return packet;
  }

  try {
    if ((await readPacket(firstRequest)).inputArtifactHash !== scope.turnInputHash) return undefined;
    const transcript = events.slice(turnStart).filter(isTurnAppend);
    let pending: { request: Request; decision?: string; invocation?: string } | undefined =
      baseline.some((event) => event.type === "agent.model-invocation.requested" &&
        event.context.causationId === firstDecision.id)
        ? undefined
        : { request: firstRequest, decision: firstDecision.id };
    const ids = new Set<string>();
    for (const event of transcript) {
      const index = events.indexOf(event);
      const prefix = events.slice(0, index);
      const stream = prefix.filter((prior) => prior.streamId === event.streamId);
      switch (event.type) {
        case "agent.tool.requested":
          if (stream.length !== 0 || pending !== undefined) return undefined;
          await readPacket(event);
          if (!event.payload.sourceEventIds?.every((id) => prefix.some((prior) => prior.id === id))) return undefined;
          pending = { request: event };
          break;
        case "agent.tool.approved":
        case "agent.tool.policy-authorized.v1":
        case "agent.tool.denied": {
          const request = stream[0];
          if (stream.length !== 1 || request?.type !== "agent.tool.requested" || pending?.request !== request ||
            !isExactDecision(event, request, operatorId)) return undefined;
          await readPacket(request);
          pending = event.type === "agent.tool.denied" ? undefined : { request, decision: event.id };
          break;
        }
        case "agent.model-invocation.requested":
        case "agent.model-invocation.completed": {
          const started = event.type === "agent.model-invocation.requested" ? event : stream[0];
          if (started?.type !== "agent.model-invocation.requested" ||
            started.sequence !== 1 || !isResident(started) || !isResident(event) ||
            event.streamId !== `agent_model_invocation_${started.payload.invocationId}` ||
            started.payload.runId !== input.runId || started.payload.providerId !== scope.providerId ||
            started.payload.modelFamily !== scope.modelId || started.payload.credentialRefId !== scope.credentialRefId ||
            started.payload.credentialKind !== scope.credentialKind ||
            (started.payload.safetyClass !== "provider-approved" && started.payload.safetyClass !== "policy-authorized") ||
            started.payload.transferApprovalClass !== "provider-byte-transfer" ||
            started.context.correlationId !== `corr_${started.payload.invocationId}`) return undefined;
          if (event.type === "agent.model-invocation.requested") {
            if (stream.length !== 0) return undefined;
          } else if (stream.length !== 1 || event.sequence !== 2 ||
            event.context.correlationId !== started.context.correlationId || event.context.causationId !== started.id ||
            event.payload.runId !== started.payload.runId || event.payload.providerId !== started.payload.providerId ||
            event.payload.modelFamily !== started.payload.modelFamily || event.payload.invocationId !== started.payload.invocationId) {
            return undefined;
          }
          const decision = prefix.find((prior) => prior.id === started.context.causationId);
          if (!isTransferDecision(decision) ||
            (decision.id !== scope.approvalEventId && baseline.some((prior) => prior.id === decision.id))) return undefined;
          const request = prefix.find((prior) => prior.id === decision.context.causationId);
          if (request?.type !== "agent.tool.requested" ||
            !isExactDecision(decision, request, operatorId) ||
            prefix.indexOf(request) >= prefix.indexOf(decision)) return undefined;
          if (pending?.request !== request || pending.decision !== decision.id ||
            prefix.filter((prior) => prior.streamId === request.streamId).length !== 2) return undefined;
          const packet = await readPacket(request);
          if (packet.invocationId !== started.payload.invocationId ||
            packet.inputArtifactHash !== started.payload.inputArtifactHash) return undefined;
          if (event.type === "agent.model-invocation.requested") {
            if (pending.invocation !== undefined) return undefined;
            pending.invocation = started.id;
          } else {
            if (pending.invocation !== started.id) return undefined;
            pending = undefined;
          }
          break;
        }
      }
      if (index >= beforeCount) ids.add(event.id);
    }
    return ids;
  } catch {
    return undefined;
  }
}

function isResident(event: KnowledgeEvent): boolean {
  return event.context.actor.kind === "agent" && event.context.actor.id === "agent_default";
}

function isTurnAppend(event: KnowledgeEvent): event is Append {
  return (event.type === "agent.tool.requested" && event.payload.toolId === sourcedTurnTransferToolId) ||
    ((event.type === "agent.tool.approved" || event.type === "agent.tool.policy-authorized.v1" ||
      event.type === "agent.tool.denied") && event.payload.toolRequestId.startsWith("toolreq_turn_")) ||
    event.type === "agent.model-invocation.requested" || event.type === "agent.model-invocation.completed";
}

function isExactDecision(
  decision: KnowledgeEventOf<"agent.tool.approved" | "agent.tool.policy-authorized.v1" | "agent.tool.denied">,
  request: Request,
  operatorId: string
): boolean {
  if (decision.type === "agent.tool.policy-authorized.v1") {
    return decision.sequence === 2 && decision.streamId === request.streamId &&
      decision.context.correlationId === request.context.correlationId &&
      decision.context.causationId === request.id && isResident(decision) &&
      decision.payload.toolRequestId === request.payload.toolRequestId &&
      decision.payload.runId === request.payload.runId && decision.payload.operatorId === operatorId &&
      decision.payload.approvalClass === "provider-byte-transfer" &&
      decision.payload.authorizedPreviewHash === request.payload.previewHash &&
      decision.payload.packetHash === request.payload.inputArtifactHashes?.[0] &&
      decision.payload.policyRef === sourcedTurnModelInputPolicyRef;
  }
  return decision.sequence === 2 && decision.streamId === request.streamId &&
    decision.context.correlationId === request.context.correlationId &&
    decision.context.causationId === request.id && decision.context.actor.kind === "human" &&
    decision.context.actor.id === operatorId && decision.payload.toolRequestId === request.payload.toolRequestId &&
    decision.payload.approvalClass === "provider-byte-transfer" &&
    (decision.type === "agent.tool.approved"
      ? decision.payload.approvedBy === operatorId && decision.payload.approvedPreviewHash === request.payload.previewHash
      : decision.payload.deniedBy === operatorId);
}
