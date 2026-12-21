import { createHash } from "node:crypto";
import { sourcedTurnModelInputPolicyRef, type ActorRef, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import type { PrecommitGuardedEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { parseModelTurnResult, validateModelTurnRequest, type ModelTurnProvider, type ModelTurnRequest } from "./model-turn.js";
import { createAgentToolGateway, hashAgentToolPreview } from "./tool-gateway.js";
import { isAgentSecretSafeText } from "./secret-safety.js";
import { buildAgentProjection } from "./projection.js";

type Turn = Omit<ModelTurnRequest, "beforeTransfer" | "signal">;
type Request = KnowledgeEventOf<"agent.tool.requested">;
type Approval = KnowledgeEventOf<"agent.tool.approved"> | KnowledgeEventOf<"agent.tool.policy-authorized.v1">;
type Hash = `sha256:${string}`;
export const sourcedTurnTransferToolId = "agent.provider-byte-transfer.turn";
const version = "1.0.0";
const maxReviewedTurnBytes = 16_384;

export function assertSourcedTurnCredentialSafe(text: string): void {
  if (!isAgentSecretSafeText(text) ||
    /(?<![\w-])eyJ[\w-]{5,}\.[\w-]+\.[\w-]*(?![\w-])/.test(text) ||
    /(?<![\da-f])0x[\da-f]{64}(?![\da-f])/i.test(text) ||
    /(?<![\w-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+\b/.test(text) ||
    /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/.test(text)) {
    throw new Error("The sourced model packet contains possible credential material and cannot be approved.");
  }
}

export function assertSourcedTurnReviewable(turn: Pick<Turn, "messages" | "tools">): string {
  const text = JSON.stringify({ messages: turn.messages, tools: turn.tools });
  if (Buffer.byteLength(text) > maxReviewedTurnBytes) {
    throw new Error("The sourced model packet exceeds the approval preview limit.");
  }
  for (const message of turn.messages) {
    if (typeof message.content === "string") assertSourcedTurnCredentialSafe(message.content);
  }
  assertSourcedTurnCredentialSafe(text);
  return text;
}

type TurnBinding = {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly operatorId: string;
  readonly providerBinding: string;
  readonly sourceEventIds: readonly string[];
};

function transferPreview(binding: TurnBinding, turn: Turn, packetHash: Hash, sizeBytes: number, destination: string) {
  return {
    summary: "Approve the exact sourced-investigation model turn.",
    scope: `Send one model turn to ${destination} using ${turn.modelFamily}.`,
    relatedEventIds: binding.sourceEventIds,
    artifactHashes: [packetHash],
    sizeBytes,
    workspaceId: binding.workspaceId,
    taskId: binding.taskId,
    runId: turn.runId,
    invocationId: turn.invocationId,
    providerBinding: binding.providerBinding,
    estimatedEffect: "One external model request; no ontology acceptance."
  };
}

function transferRequestId(turn: Turn) {
  return `toolreq_turn_${sha256(Buffer.from(JSON.stringify([turn.runId, turn.invocationId]))).slice(7)}`;
}

export function verifySourcedTurnTransferPacket(input: {
  readonly bytes: Buffer;
  readonly request: Request;
  readonly claimEventId?: string;
  readonly scope: Omit<TurnBinding, "sourceEventIds"> & {
    readonly runId: string;
    readonly destination: string;
    readonly providerId: string;
    readonly modelId: string;
    readonly credentialRefId: string;
    readonly credentialKind: "api-key-bearer";
  };
}) {
  const { request, bytes, scope } = input;
  const { sourceEventIds, inputArtifactHashes } = request.payload;
  if (sourceEventIds === undefined || sourceEventIds.length === 0 ||
    inputArtifactHashes?.length !== 1 || inputArtifactHashes[0] !== sha256(bytes) ||
    request.payload.inputArtifactSizeBytes !== bytes.byteLength) throw unavailable();
  const { turn } = JSON.parse(bytes.toString("utf8")) as { turn: Turn };
  if (turn === undefined) throw unavailable();
  validateModelTurnRequest(turn);
  const { workspaceId, taskId, operatorId, providerBinding } = scope;
  const binding = { workspaceId, taskId, operatorId, providerBinding, sourceEventIds };
  const { invocationId, runId, modelFamily, inputArtifactHash, credentialRef, messages, tools } = turn;
  const normalized = { invocationId, runId, modelFamily, inputArtifactHash, credentialRef, messages, tools };
  assertSourcedTurnReviewable(normalized);
  const preview = transferPreview(binding, normalized, sha256(bytes), bytes.byteLength, scope.destination);
  if (!bytes.equals(Buffer.from(JSON.stringify({ binding, turn: normalized }))) ||
    runId !== scope.runId || request.payload.runId !== runId ||
    credentialRef.providerId !== scope.providerId || credentialRef.credentialRefId !== scope.credentialRefId ||
    credentialRef.kind !== scope.credentialKind || modelFamily !== scope.modelId ||
    inputArtifactHash !== sha256(Buffer.from(JSON.stringify({ messages, tools }))) ||
    request.sequence !== 1 || request.context.actor.kind !== "agent" || request.context.actor.id !== "agent_default" ||
    request.payload.requestedBy !== "agent_default" || request.payload.toolRequestId !== transferRequestId(turn) ||
    request.streamId !== `agent_tool_request_${request.payload.toolRequestId}` ||
    request.context.correlationId !== `corr_${request.payload.toolRequestId}` ||
    request.context.causationId !== input.claimEventId ||
    request.payload.residentSourceBoundary !== undefined ||
    request.payload.toolId !== sourcedTurnTransferToolId || request.payload.toolVersion !== version ||
    request.payload.requiredApprovalClass !== "provider-byte-transfer" ||
    request.payload.sideEffectClass !== "external-byte-transfer" ||
    request.payload.previewHash !== hashAgentToolPreview(preview) ||
    request.payload.scope !== preview.scope || request.payload.estimatedEffect !== preview.estimatedEffect) throw unavailable();
  return Object.freeze({ invocationId, inputArtifactHash });
}

export function createSourcedInvestigationTurnTransfer(input: {
  readonly ledger: PrecommitGuardedEventLedger;
  readonly artifacts: Pick<FileBlobStore, "put" | "get">;
  readonly provider: ModelTurnProvider;
  readonly actor: ActorRef;
  readonly operatorId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly destination: string;
  readonly sourceEventIds: readonly string[];
  readonly assertCurrent: () => void;
  readonly now: () => string;
}) {
  const { ledger, artifacts, provider, operatorId, workspaceId, runId, taskId, destination, assertCurrent, now } = input;
  const actor = Object.freeze({ ...input.actor });
  const sourceEventIds = Object.freeze([...input.sourceEventIds]);
  const descriptor = provider.describe();
  const providerBinding = sha256(Buffer.from(JSON.stringify({ descriptor, destination })));
  if (actor.kind !== "agent" || actor.id !== "agent_default" || actor.id === operatorId ||
    sourceEventIds.length === 0 || new Set(sourceEventIds).size !== sourceEventIds.length ||
    !destination || !isAgentSecretSafeText(destination)) throw unavailable();
  const guardedLedger: EventLedger = {
    append: (event, options = {}) => ledger.appendWithPrecommitGuard(event, options, assertCurrent),
    readAll: () => ledger.readAll(),
    readStream: (stream) => ledger.readStream(stream)
  };
  const gateway = createAgentToolGateway({ ledger: guardedLedger, actor, now });
  const binding = Object.freeze({ workspaceId, taskId, operatorId, providerBinding, sourceEventIds });

  function assertCurrentSnapshot(events: readonly KnowledgeEvent[]) {
    assertCurrent();
    const projection = buildAgentProjection(events);
    const task = projection.tasks.get(taskId);
    if (projection.identity?.workspaceId !== workspaceId || projection.identity.residentAgentId !== actor.id ||
      task?.residentAgentId !== actor.id || !["queued", "running", "waiting-for-approval"].includes(task.status) ||
      (task.runId !== undefined && task.runId !== runId) ||
      [...projection.locks.values()].some((lock) => lock.state === "active") ||
      !sourceEventIds.every((id) => events.some((event) => event.id === id))) throw unavailable();
  }

  function prepare(turn: Turn) {
    assertSourcedTurnReviewable(turn);
    validateModelTurnRequest(turn);
    if (turn.runId !== runId || turn.credentialRef.providerId !== descriptor.providerId ||
      !descriptor.modelFamilies.includes(turn.modelFamily) || !descriptor.credentialKinds.includes(turn.credentialRef.kind) ||
      turn.inputArtifactHash !== sha256(Buffer.from(JSON.stringify({ messages: turn.messages, tools: turn.tools })))) throw unavailable();
    const { invocationId, modelFamily, inputArtifactHash, credentialRef, messages, tools } = turn;
    const normalized = { invocationId, runId, modelFamily, inputArtifactHash, credentialRef, messages, tools };
    const bytes = Buffer.from(JSON.stringify({ binding, turn: normalized }));
    const packetHash = sha256(bytes);
    const toolRequestId = transferRequestId(normalized);
    if (bytes.byteLength > 32_768) throw new Error("The sourced model packet exceeds the approval preview limit.");
    const preview = transferPreview(binding, normalized, packetHash, bytes.byteLength, destination);
    return { normalized, bytes, packetHash, toolRequestId, preview, previewHash: hashAgentToolPreview(preview) };
  }

  function assertRequest(event: KnowledgeEvent | undefined, prepared: ReturnType<typeof prepare>): asserts event is Request {
    if (event?.type !== "agent.tool.requested" || event.sequence !== 1 || event.context.actor.id !== actor.id ||
      event.context.actor.kind !== "agent" || event.payload.requestedBy !== actor.id ||
      event.payload.toolId !== sourcedTurnTransferToolId || event.payload.toolVersion !== version ||
      event.payload.runId !== runId || event.payload.toolRequestId !== prepared.toolRequestId ||
      event.payload.requiredApprovalClass !== "provider-byte-transfer" || event.payload.sideEffectClass !== "external-byte-transfer" ||
      event.payload.previewHash !== prepared.previewHash ||
      event.payload.inputArtifactSizeBytes !== prepared.bytes.byteLength ||
      event.payload.scope !== prepared.preview.scope ||
      JSON.stringify(event.payload.inputArtifactHashes) !== JSON.stringify([prepared.packetHash]) ||
      JSON.stringify(event.payload.sourceEventIds) !== JSON.stringify(sourceEventIds)) throw unavailable();
  }

  function validApproval(approval: KnowledgeEvent | undefined, request: Request): approval is Approval {
    if (approval?.type === "agent.tool.policy-authorized.v1") {
      return approval.sequence === 2 && approval.streamId === request.streamId &&
        approval.context.causationId === request.id && approval.context.correlationId === request.context.correlationId &&
        approval.context.actor.kind === "agent" && approval.context.actor.id === actor.id &&
        approval.payload.toolRequestId === request.payload.toolRequestId && approval.payload.runId === runId &&
        approval.payload.operatorId === operatorId &&
        approval.payload.authorizedPreviewHash === request.payload.previewHash &&
        approval.payload.packetHash === request.payload.inputArtifactHashes?.[0] &&
        approval.payload.approvalClass === "provider-byte-transfer" &&
        approval.payload.policyRef === sourcedTurnModelInputPolicyRef;
    }
    return approval?.type === "agent.tool.approved" && approval.sequence === 2 &&
      approval.context.causationId === request.id &&
      approval.context.actor.kind === "human" && approval.context.actor.id === operatorId &&
      approval.payload.approvedBy === operatorId && approval.payload.approvedPreviewHash === request.payload.previewHash &&
      approval.payload.toolRequestId === request.payload.toolRequestId && approval.payload.approvalClass === "provider-byte-transfer";
  }

  async function readDecision(toolRequestId: string) {
    if (!/^toolreq_turn_[a-f0-9]{64}$/.test(toolRequestId)) throw unavailable();
    assertCurrent();
    const streamId = `agent_tool_request_${toolRequestId}`;
    const events = await ledger.readAll();
    assertCurrentSnapshot(events);
    const stream = events.filter((event) => event.streamId === streamId);
    const [request, decision] = stream;
    const packetHash = request?.type === "agent.tool.requested" ? request.payload.inputArtifactHashes?.[0] : undefined;
    if (packetHash === undefined || !/^sha256:[a-f0-9]{64}$/.test(packetHash)) throw unavailable();
    const packet = await artifacts.get(packetHash as Hash);
    if (sha256(packet) !== packetHash) throw unavailable();
    let prepared: ReturnType<typeof prepare>;
    try {
      prepared = prepare((JSON.parse(packet.toString("utf8")) as { turn: Turn }).turn);
    } catch {
      throw unavailable();
    }
    if (!packet.equals(prepared.bytes) || prepared.toolRequestId !== toolRequestId) throw unavailable();
    assertRequest(request, prepared);
    assertCurrent();
    if (stream.length === 1) return { status: "waiting-for-approval" as const, prepared };
    if (stream.length === 2 && decision?.type === "agent.tool.denied" && decision.context.actor.kind === "human" &&
      decision.context.actor.id === operatorId && decision.context.causationId === request.id) return { status: "denied" as const };
    if (stream.length !== 2 || !validApproval(decision, request)) throw unavailable();
    return { status: "approved" as const, events, streamId, request, decision, prepared };
  }

  function requestCommand(prepared: ReturnType<typeof prepare>, causationId?: string) {
    return {
      toolRequestId: prepared.toolRequestId, runId, taskId, residentAgentId: actor.id,
      toolId: sourcedTurnTransferToolId, toolVersion: version, sideEffectClass: "external-byte-transfer" as const,
      requiredApprovalClass: "provider-byte-transfer" as const, preview: prepared.preview,
      inputArtifactSizeBytes: prepared.bytes.byteLength,
      ...(causationId === undefined ? {} : { causationId })
    };
  }

  return Object.freeze({
    async validate(turn: Turn) {
      const prepared = prepare(turn);
      assertCurrentSnapshot(await ledger.readAll());
      gateway.validateToolRequest(requestCommand(prepared, "evt_validation"));
    },

    async suspend(turn: Turn, causationId?: string) {
      const prepared = prepare(structuredClone(turn));
      assertCurrentSnapshot(await ledger.readAll());
      const sealed = await artifacts.put(prepared.bytes);
      if (sealed.contentHash !== prepared.packetHash) throw unavailable();
      assertCurrent();
      const stream = await ledger.readStream(`agent_tool_request_${prepared.toolRequestId}`);
      const created = stream[0] === undefined;
      const checkpoint = stream[0] ?? await gateway.requestTool(requestCommand(prepared, causationId));
      assertRequest(checkpoint, prepared);
      return { status: "waiting-for-approval" as const, checkpointEventId: checkpoint.id, toolRequestId: prepared.toolRequestId, previewHash: prepared.previewHash, created };
    },

    async readApproved(toolRequestId: string) {
      const read = await readDecision(toolRequestId);
      if (read.status !== "approved") return undefined;
      const turn = read.prepared.normalized;
      return Object.freeze({
        workspaceId, taskId, runId, operatorId, destination, providerBinding,
        descriptor: structuredClone(descriptor),
        credentialRef: Object.freeze({ ...turn.credentialRef }),
        modelFamily: turn.modelFamily,
        invocationId: turn.invocationId,
        inputArtifactHash: turn.inputArtifactHash,
        packetHash: read.prepared.packetHash,
        messages: structuredClone(turn.messages),
        request: read.request,
        decision: read.decision,
        ledgerEventCount: read.events.length
      });
    },

    async authorizeByPolicy(toolRequestId: string) {
      const read = await readDecision(toolRequestId);
      if (read.status === "approved" && read.decision.type === "agent.tool.policy-authorized.v1") return read.decision;
      if (read.status !== "waiting-for-approval") throw unavailable();
      const streamId = `agent_tool_request_${toolRequestId}`;
      const events = await ledger.readAll();
      assertCurrentSnapshot(events);
      const stream = events.filter((event) => event.streamId === streamId);
      const request = stream[0];
      assertRequest(request, read.prepared);
      if (stream.length !== 1) throw unavailable();
      const authorizedAt = now();
      const authorization = await ledger.appendWithPrecommitGuard({
        type: "agent.tool.policy-authorized.v1", version: 1, streamId,
        context: {
          actor, occurredAt: authorizedAt, causationId: request.id, correlationId: request.context.correlationId,
          coreVersion: request.context.coreVersion, packVersions: request.context.packVersions
        },
        payload: {
          toolRequestId, runId, operatorId,
          authorizedPreviewHash: request.payload.previewHash,
          packetHash: read.prepared.packetHash,
          approvalClass: "provider-byte-transfer",
          policyRef: sourcedTurnModelInputPolicyRef,
          authorizedAt
        }
      }, { expectedNextSequence: 2, expectedGlobalEventCount: events.length }, assertCurrent);
      if (!validApproval(authorization, request)) throw unavailable();
      return authorization;
    },

    async assertPending(toolRequestId: string) {
      if ((await readDecision(toolRequestId)).status !== "waiting-for-approval") throw unavailable();
    },

    async readPendingPreview(toolRequestId: string) {
      const read = await readDecision(toolRequestId);
      if (read.status !== "waiting-for-approval") throw unavailable();
      return {
        text: read.prepared.bytes.toString("utf8"),
        previewHash: read.prepared.previewHash,
        packetHash: read.prepared.packetHash,
        sizeBytes: read.prepared.bytes.byteLength
      };
    },

    async resume(toolRequestId: string, boundLedgerEventCount?: number) {
      const read = await readDecision(toolRequestId);
      if (read.status !== "approved") return { status: read.status };
      const { streamId, events, request, decision, prepared } = read;
      const turn = prepared.normalized;
      const invocationStream = `agent_model_invocation_${turn.invocationId}`;
      const invocations = events.filter((event) => event.streamId === invocationStream);
      const [started, finished] = invocations;
      if (boundLedgerEventCount !== undefined && events.length !== boundLedgerEventCount) throw unavailable();
      const invocation = {
        invocationId: turn.invocationId, runId, providerId: descriptor.providerId, modelFamily: turn.modelFamily
      };
      const eventContext = (causationId: string) => ({
        actor, occurredAt: now(), causationId, correlationId: `corr_${turn.invocationId}`,
        coreVersion: "0.1.0", packVersions: { core: "0.1.0", agent: "0.1.0" }
      });
      assertCurrent();
      if (started !== undefined) {
        if (started.type !== "agent.model-invocation.requested" || started.context.causationId !== decision.id ||
          started.context.actor.id !== actor.id || started.payload.inputArtifactHash !== turn.inputArtifactHash ||
          started.payload.runId !== runId || started.payload.providerId !== invocation.providerId ||
          started.payload.modelFamily !== invocation.modelFamily) throw unavailable();
        if (invocations.length === 1) return { status: "outcome-unknown" as const };
        if (invocations.length !== 2 || finished?.type !== "agent.model-invocation.completed" ||
          finished.context.causationId !== started.id || finished.context.actor.id !== actor.id ||
          finished.payload.runId !== runId || finished.payload.providerId !== invocation.providerId ||
          finished.payload.modelFamily !== invocation.modelFamily) throw unavailable();
        const raw = await artifacts.get(finished.payload.outputArtifactHash as Hash);
        if (sha256(raw) !== finished.payload.outputArtifactHash) throw unavailable();
        assertCurrent();
        return { status: "completed" as const, turn: parseModelTurnResult(JSON.parse(raw.toString("utf8")), turn), completedEventId: finished.id };
      }

      const requestBody = provider.prepareTurnRequestBody?.(turn);
      const claim = await ledger.appendWithPrecommitGuard({
        type: "agent.model-invocation.requested", version: 1, streamId: invocationStream, context: eventContext(decision.id),
        payload: { ...invocation, inputArtifactHash: turn.inputArtifactHash,
          safetyClass: decision.type === "agent.tool.policy-authorized.v1" ? "policy-authorized" : "provider-approved",
          ...(requestBody === undefined ? {} : {
            requestBodyHash: sha256(Buffer.from(requestBody, "utf8")), requestBodySizeBytes: Buffer.byteLength(requestBody, "utf8")
          }),
          transferApprovalClass: "provider-byte-transfer", credentialRefId: turn.credentialRef.credentialRefId, credentialKind: turn.credentialRef.kind }
      }, { expectedNextSequence: 1, expectedGlobalEventCount: events.length }, assertCurrent);
      const beforeTransfer = async () => {
        assertCurrent();
        const snapshot = await ledger.readAll();
        assertCurrentSnapshot(snapshot);
        if (boundLedgerEventCount !== undefined &&
          (snapshot.length !== boundLedgerEventCount + 1 || snapshot.at(-1)?.id !== claim.id)) throw unavailable();
        const latest = snapshot.filter((event) => event.streamId === streamId);
        if (latest.length !== 2 || latest[0]?.id !== request.id || latest[1]?.id !== decision.id ||
          !validApproval(latest[1], request)) throw unavailable();
        assertCurrent();
      };
      await beforeTransfer();
      const result = parseModelTurnResult(await provider.invokeTurn({
        ...turn, beforeTransfer, ...(requestBody === undefined ? {} : { requestBody })
      }), turn);
      assertCurrent();
      const output = Buffer.from(JSON.stringify(result));
      const outputHash = sha256(output);
      if ((await artifacts.put(output)).contentHash !== outputHash) throw unavailable();
      const terminal = await ledger.appendWithPrecommitGuard({
        type: "agent.model-invocation.completed", version: 1, streamId: invocationStream, context: eventContext(claim.id),
        payload: { ...invocation, outputArtifactHash: outputHash, completedAt: now(),
          ...(result.usage === null ? {} : { usage: { inputTokens: result.usage.inputUnits, outputTokens: result.usage.outputUnits } }) }
      }, { expectedNextSequence: 2 }, assertCurrent);
      return { status: "completed" as const, turn: result, completedEventId: terminal.id };
    }
  });
}

function sha256(bytes: Buffer): Hash {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function unavailable() {
  return new Error("Sourced model turn transfer is not current.");
}
