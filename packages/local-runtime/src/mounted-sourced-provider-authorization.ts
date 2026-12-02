import { isDeepStrictEqual } from "node:util";
import { byokModelProviders, type ByokModelProviderName } from "../../agent/src/byok-model-provider.js";
import { providerDescriptorToCapabilityDescriptor } from "../../agent/src/provider.js";
import type { SecretStore } from "../../agent/src/secret-store.js";
import type { createSourcedInvestigationTurnTransfer } from "../../agent/src/sourced-investigation-turn-transfer.js";
import { hashCanonicalSpecialistHandoffJson } from "../../agent/src/specialist-handoff-manifest.js";
import type { AppendableKnowledgeEvent } from "../../ontology/src/contracts.js";
import type { PrecommitGuardedEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createAgentProviderConfiguration, supportsMountedByokBackend } from "./agent-provider-configuration.js";

type Transfer = ReturnType<typeof createSourcedInvestigationTurnTransfer>;
type Authorization = AppendableKnowledgeEvent<"agent.provider.mounted-authorized.v1">;

export async function readOrRecordMountedSourcedProviderAuthorization(input: {
  readonly ledger: PrecommitGuardedEventLedger;
  readonly transfer: Transfer;
  readonly toolRequestId: string;
  readonly secretStore: Pick<SecretStore, "health">;
  readonly policy: { readonly version: string; readonly digest: `sha256:${string}` };
  readonly assertCurrent: () => void;
  readonly now: () => string;
}) {
  const { ledger, transfer, toolRequestId, policy, assertCurrent } = input;
  const approved = await transfer.readApproved(toolRequestId);
  if (approved === undefined) throw unavailable();

  const { providerId } = approved.descriptor;
  const name = providerId.replace(/^provider_/, "") as ByokModelProviderName;
  const ref = approved.credentialRef;
  if (providerId !== `provider_${name}` || !Object.hasOwn(byokModelProviders, name) ||
    !supportsMountedByokBackend(providerId, byokModelProviders[name].kind) ||
    approved.descriptor.endpointKind !== byokModelProviders[name].kind ||
    approved.destination !== byokModelProviders[name].endpoint ||
    ref.kind !== "api-key-bearer" || ref.credentialRefId !== `agent_credref_${name}` ||
    approved.descriptor.modelFamilies.length !== 1 || !approved.descriptor.supportsToolCalling) {
    throw unavailable();
  }
  const health = await input.secretStore.health(ref.credentialRefId);
  if (health.credentialRefId !== ref.credentialRefId || health.status !== "healthy") throw unavailable();
  const capability = {
    ...providerDescriptorToCapabilityDescriptor(approved.descriptor),
    credentialRequirements: [{ credentialKind: ref.kind, required: true }],
    diagnosticContract: ["model-output-invalid", "provider-ready", "requires-byte-transfer-approval"]
  };
  const capabilityHash = hashCanonicalSpecialistHandoffJson(capability);
  const scope = {
    workspaceId: approved.workspaceId,
    taskId: approved.taskId,
    runId: approved.runId,
    providerId,
    providerBinding: approved.providerBinding,
    modelId: approved.modelFamily,
    adapterVersion: capability.adapterVersion,
    capabilityHash,
    credentialRefId: ref.credentialRefId,
    credentialKind: ref.kind,
    policyVersion: policy.version,
    policyDigest: policy.digest
  } as const;
  const events = await ledger.readAll();
  if (events.length !== approved.ledgerEventCount) throw unavailable();
  const latest = events.findLast((event): event is Extract<typeof event, {
    type: "agent.provider.mounted-authorized.v1";
  }> =>
    event.type === "agent.provider.mounted-authorized.v1" &&
    event.payload.workspaceId === scope.workspaceId &&
    event.payload.taskId === scope.taskId &&
    event.payload.runId === scope.runId);
  const existing = latest !== undefined &&
    Object.entries(scope).every(([key, value]) => Reflect.get(latest.payload, key) === value) ? latest : undefined;
  const first = existing === undefined ? approved : await transfer.readApproved(existing.payload.toolRequestId);
  if (first === undefined || first.providerBinding !== approved.providerBinding ||
    first.modelFamily !== approved.modelFamily || !isDeepStrictEqual(first.credentialRef, ref)) {
    throw unavailable();
  }
  if (existing === undefined && latest !== undefined &&
    events.findIndex((event) => event.id === approved.decision.id) <= events.indexOf(latest)) throw unavailable();
  const fingerprint = hashCanonicalSpecialistHandoffJson({
    ...scope, operatorId: approved.operatorId, approvalEventId: first.decision.id
  }).slice(7);
  const endpointPolicyId = `endpoint_policy_${fingerprint}`;
  const feasibilityId = `provider_feasibility_${fingerprint}`;
  const streamId = `agent_mounted_provider_${endpointPolicyId}`;

  const payload = {
    ...scope, endpointPolicyId, feasibilityId,
    toolRequestId: first.request.payload.toolRequestId,
    requestEventId: first.request.id,
    approvalEventId: first.decision.id,
    turnInputHash: first.inputArtifactHash,
    turnPacketHash: first.packetHash,
    approvalPreviewHash: first.request.payload.previewHash
  } as const;
  if (events.length !== first.ledgerEventCount ||
    ![first.request, first.decision, approved.request, approved.decision].every((expected) =>
      events.some((event) => isDeepStrictEqual(event, expected)))) throw unavailable();
  assertCurrent();

  if (existing !== undefined && (existing.sequence !== 1 || existing.streamId !== streamId ||
    existing.context.actor.kind !== "agent" || existing.context.actor.id !== "agent_default" ||
    existing.context.causationId !== first.decision.id || !isDeepStrictEqual(existing.payload, payload))) {
    throw unavailable();
  }
  const now = input.now();
  const draft: Authorization = {
    type: "agent.provider.mounted-authorized.v1",
    version: 1,
    streamId,
    context: {
      actor: first.request.context.actor,
      correlationId: first.request.context.correlationId,
      causationId: first.decision.id,
      occurredAt: now,
      coreVersion: first.request.context.coreVersion,
      packVersions: first.request.context.packVersions
    },
    payload
  };
  const record = existing ?? await ledger.appendWithPrecommitGuard(draft, {
    expectedNextSequence: 1,
    expectedGlobalEventCount: events.length
  }, assertCurrent);

  const capabilitySourceEventId = first.request.id;
  const capabilityRevision = `provider_capability_${capabilityHash.slice(7)}`;
  const configuration = createAgentProviderConfiguration({
    capabilities: [{ capability, capabilityHash, capabilityRevision, capabilitySourceEventId }],
    credentialReferences: [{
      credentialRefId: ref.credentialRefId, providerId, credentialKind: ref.kind,
      scopeKind: "workspace", capabilityScopes: ["model-inference"], safeLabel: "Mounted model account",
      authorizedBy: first.operatorId, authorizedAt: first.decision.context.occurredAt,
      status: "healthy", policyVersion: policy.version, sourceEventIds: [first.decision.id]
    }],
    endpointPolicies: [{
      endpointPolicyId, providerId, modelId: approved.modelFamily,
      adapterVersion: capability.adapterVersion, policyVersion: policy.version,
      scope: "exact-provider-model", status: "approved", sourceEventIds: [record.id]
    }],
    feasibility: [{
      feasibilityId, state: "current", lane: "byok", providerId, modelId: approved.modelFamily,
      capabilityHash, capabilitySourceEventId, capabilityRevision,
      credentialRefId: ref.credentialRefId, credentialKind: ref.kind, endpointPolicyId,
      policyVersion: policy.version, assessedAt: record.context.occurredAt,
      sourceEventIds: [capabilitySourceEventId, first.decision.id, record.id].sort()
    }]
  });
  assertCurrent();
  return Object.freeze({ configuration, authorizationEventId: record.id, approved });
}

function unavailable() {
  return new Error("Mounted sourced provider authorization is not current.");
}
