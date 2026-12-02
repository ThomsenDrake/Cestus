import { byokModelProviders, type ByokModelProviderName } from "../../agent/src/byok-model-provider.js";
import { sourcedTurnTransferToolId, verifySourcedTurnTransferPacket } from "../../agent/src/sourced-investigation-turn-transfer.js";
import type { KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";

type Request = KnowledgeEventOf<"agent.tool.requested">;
type Authorization = KnowledgeEventOf<"agent.provider.mounted-authorized.v1">;
type Append = KnowledgeEventOf<
  "agent.tool.requested" | "agent.tool.approved" | "agent.tool.denied" |
  "agent.model-invocation.requested" | "agent.model-invocation.completed"
>;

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
  const latest = baseline.findLast((event): event is Authorization =>
    event.type === "agent.provider.mounted-authorized.v1" &&
    event.payload.workspaceId === input.workspaceId && event.payload.taskId === input.taskId &&
    event.payload.runId === input.runId);
  return latest?.payload.policyVersion === input.policyVersion &&
    latest.payload.policyDigest === input.policyDigest ? latest : undefined;
}

export async function exactMountedSourcedTurnAppendIds(input: MountedTurnScope & {
  readonly beforeCount: number;
  readonly readPacket: (hash: `sha256:${string}`) => Promise<Buffer>;
}): Promise<ReadonlySet<string> | undefined> {
  const { events, beforeCount, claimOrdinal } = input;
  if (!events.slice(beforeCount).some(isTurnAppend)) return new Set();
  const baseline = events.slice(0, claimOrdinal - 1);
  const authorization = mountedSourcedTurnAuthorization(input);
  if (authorization === undefined ||
    authorization.sequence !== 1 || !isResident(authorization) ||
    authorization.context.causationId !== authorization.payload.approvalEventId) return undefined;
  const scope = authorization.payload;
  const name = scope.providerId.replace(/^provider_/, "") as ByokModelProviderName;
  if (scope.providerId !== `provider_${name}` || !Object.hasOwn(byokModelProviders, name) ||
    byokModelProviders[name].kind !== "openai-compatible-api") return undefined;
  const firstDecisionIndex = baseline.findIndex((event) => event.id === scope.approvalEventId);
  const firstRequest = baseline.slice(0, firstDecisionIndex).find((event) => event.id === scope.requestEventId);
  const firstDecision = baseline[firstDecisionIndex];
  if (firstRequest?.type !== "agent.tool.requested" || firstDecision?.type !== "agent.tool.approved" ||
    firstRequest.payload.toolRequestId !== scope.toolRequestId ||
    firstRequest.payload.previewHash !== scope.approvalPreviewHash ||
    firstRequest.payload.inputArtifactHashes?.[0] !== scope.turnPacketHash ||
    firstDecision.context.actor.kind !== "human" ||
    firstDecisionIndex >= baseline.indexOf(authorization)) return undefined;
  const operatorId = firstDecision.context.actor.id;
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
      scope: { ...scope, operatorId, destination: byokModelProviders[name].endpoint }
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
    const transcript = events.slice(claimOrdinal).filter(isTurnAppend);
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
        case "agent.tool.denied": {
          const request = stream[0];
          if (stream.length !== 1 || request?.type !== "agent.tool.requested" || pending?.request !== request ||
            !isExactDecision(event, request, operatorId)) return undefined;
          await readPacket(request);
          pending = event.type === "agent.tool.approved" ? { request, decision: event.id } : undefined;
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
            started.payload.credentialKind !== scope.credentialKind || started.payload.safetyClass !== "provider-approved" ||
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
          if (decision?.type !== "agent.tool.approved" ||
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
    ((event.type === "agent.tool.approved" || event.type === "agent.tool.denied") &&
      event.payload.toolRequestId.startsWith("toolreq_turn_")) ||
    event.type === "agent.model-invocation.requested" || event.type === "agent.model-invocation.completed";
}

function isExactDecision(
  decision: KnowledgeEventOf<"agent.tool.approved" | "agent.tool.denied">,
  request: Request,
  operatorId: string
): boolean {
  return decision.sequence === 2 && decision.streamId === request.streamId &&
    decision.context.correlationId === request.context.correlationId &&
    decision.context.causationId === request.id && decision.context.actor.kind === "human" &&
    decision.context.actor.id === operatorId && decision.payload.toolRequestId === request.payload.toolRequestId &&
    decision.payload.approvalClass === "provider-byte-transfer" &&
    (decision.type === "agent.tool.approved"
      ? decision.payload.approvedBy === operatorId && decision.payload.approvedPreviewHash === request.payload.previewHash
      : decision.payload.deniedBy === operatorId);
}
