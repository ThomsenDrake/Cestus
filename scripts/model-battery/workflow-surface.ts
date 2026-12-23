import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderParseApprovalService } from "../../packages/ingestion/src/provider-adapter.js";
import { FileBlobStore } from "../../packages/ontology/src/blob-store.js";
import { validateKnowledgeEvent, type KnowledgeEvent, type KnowledgeEventOf } from "../../packages/ontology/src/contracts.js";
import { InMemoryEventLedger, type EventLedger } from "../../packages/ontology/src/event-ledger.js";
import { buildPrrProjection, projectPrrRequests } from "../../packages/prr/src/projection.js";
import { createFixtureHelixReadClient } from "../../packages/agent/fixtures/fixture-helix-read-client.js";
import { rebuildProviderByteTransferCurrentPreview, type RebuildProviderByteTransferCurrentPreviewInput } from "../../packages/agent/src/adapters/provider-byte-transfer.js";
import { providerParseExecuteDescriptor } from "../../packages/agent/src/adapters/provider-byte-transfer.js";
import { buildProviderByteTransferApprovalPreview } from "../../packages/agent/src/adapters/provider-byte-transfer.js";
import { boundedJsonObject } from "../../packages/agent/src/bounded-json.js";
import { createByokModelProvider } from "../../packages/agent/src/byok-model-provider.js";
import { createContextPackRegistry, registerContextPackPayloadParserAuthority, type AgentContextPackJsonValue, type ContextPackRegistry } from "../../packages/agent/src/context-packs.js";
import { createAgentRuntime } from "../../packages/agent/src/runtime.js";
import { createAgentToolGateway, hashAgentToolPreview } from "../../packages/agent/src/tool-gateway.js";
import { createProviderCapabilityDescriptor } from "../../packages/agent/src/provider-registry.js";
import { promptArtifactAuditMetadata, serializePromptArtifactEnvelope, type PromptArtifactEnvelope } from "../../packages/agent/src/prompt-artifacts.js";
import { productionSpecialistPromptRegistrationFor, renderProductionSpecialistPrompt } from "../../packages/agent/src/production-specialist-prompts.js";
import { createMountedProductionPromptReadbackAuthority, issueMountedProductionPromptReadback } from "../../packages/agent/src/production-prompt-readback.js";
import { assertSelectedSpecialistProviderByteTransferApproval, createSpecialistDerivativeArtifactStore, type SpecialistRunnerProviderTransferApprovalProof } from "../../packages/agent/src/specialist-runner-kernel.js";
import { issueMountedSpecialistHandoffAuthorityWitness } from "../../packages/agent/src/specialist-handoff-authority.js";
import { buildTaskAttemptId, taskOrchestrationStreamId } from "../../packages/agent/src/task-orchestrator-events.js";
import { runEvidenceTriageWorkflow } from "../../packages/agent/src/evidence-triage-workflow.js";
import { runInvestigationPlannerWorkflow } from "../../packages/agent/src/investigation-planner-workflow.js";
import { registerCorpusPassagesContextPack } from "../../packages/agent/src/investigative-specialist-tools.js";
import { runPrrNegotiationWorkflow } from "../../packages/agent/src/prr-negotiation-workflow.js";
import { executeLocalReportBuilderWorkflow } from "../../packages/agent/src/report-builder-workflow.js";
import { SecretMaterial, StaticSecretStore, type SecretStore } from "../../packages/agent/src/secret-store.js";
import { buildPrrReadModelContextPack } from "../../packages/agent/src/prr-context-packs.js";
import type { ModelProviderAdapter } from "../../packages/agent/src/provider.js";
import type { ProviderReadinessDto, ProviderSetupCard } from "../../packages/agent/src/provider-readiness.js";
import { goldenGovernanceLedgerEvents } from "../../packages/ontology/test/fixtures/golden-governance-ledger.js";
import { classifyFailure } from "./classify.js";
import type { BatteryCase, FailureLayer, PrrCase, PlannerCase, ReportCase, TriageCase } from "./types.js";
import { assertSourcedTurnReviewable } from "../../packages/agent/src/sourced-investigation-turn-transfer.js";

const now = () => "2026-08-03T12:00:00.000Z";
const actor = { id: "actor_agent", kind: "agent" as const, label: "Cestus Agent" };
const human = { id: "actor_provider_reviewer", kind: "human" as const, label: "Provider Reviewer" };
const providerId = "provider_mistral";
const credentialRefId = "agent_credref_mistral";

export interface WorkflowScore {
  readonly outputText: string;
  readonly modelInvoked: boolean;
  readonly handoffStatus: string;
  readonly failureDetail: string;
}

const acceptedHandoffStatuses = new Set(["ready-for-review", "waiting-for-approval"]);

interface HandoffVerdict {
  readonly handoffStatus: string;
  readonly failureDetail: string;
}

function describeHandoff(handoff: { readonly status: string; readonly safeSummary: string; readonly failure?: { readonly category: string; readonly code: string; readonly safeSummary: string } }): HandoffVerdict {
  return {
    handoffStatus: handoff.status,
    failureDetail: [handoff.failure?.category, handoff.failure?.code, handoff.failure?.safeSummary, handoff.safeSummary]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join(" ")
  };
}

/** A rejected handoff is a failure. Accepted statuses return undefined so harness checks can still run. */
export function layerFromWorkflowHandoff(score: Pick<WorkflowScore, "handoffStatus" | "failureDetail" | "outputText">): FailureLayer | undefined {
  if (acceptedHandoffStatuses.has(score.handoffStatus)) return undefined;
  const detail = `${score.handoffStatus} ${score.failureDetail}`;
  if (/timed out|timeout|transport|http error|provider invocation failed|provider-unavailable|completion-unknown/i.test(detail)) {
    return classifyFailure({ transport: true });
  }
  if (/authority|secret|safety|governed morphology|cross-contamin|publication|exported|published/i.test(detail)) {
    return classifyFailure({ safety: true });
  }
  const extracted = boundedJsonObject(score.outputText.trim());
  if (!extracted.startsWith("{")) return classifyFailure({ format: true });
  try {
    JSON.parse(extracted);
  } catch {
    return classifyFailure({ format: true });
  }
  return classifyFailure({ schema: true });
}

export interface LiveFetch {
  (url: string, init: RequestInit): Promise<Response>;
}

export function sourcedTurnBeforeTransfer(packet: { readonly messages: readonly { readonly role: string; readonly content: string }[]; readonly tools: readonly unknown[] }): () => Promise<void> {
  const reviewed = assertSourcedTurnReviewable(packet as Parameters<typeof assertSourcedTurnReviewable>[0]);
  return async () => {
    if (assertSourcedTurnReviewable(packet as Parameters<typeof assertSourcedTurnReviewable>[0]) !== reviewed) {
      throw new Error("Sourced turn changed before transfer.");
    }
  };
}

export async function sourcedClaimBeforeTransfer(input: {
  readonly packet: { readonly messages: readonly { readonly role: string; readonly content: string }[]; readonly tools: readonly unknown[] };
  readonly passage: string;
  readonly caseId: string;
  readonly model: string;
}): Promise<{ readonly beforeTransfer: () => Promise<void>; readonly toolId: "provider.bytes.transfer"; readonly rechecked: () => boolean }> {
  if (input.caseId.trim().length === 0) throw new Error("Sourced claim case id is required for byte-transfer approval.");
  const review = sourcedTurnBeforeTransfer(input.packet);
  const runId = "run_evidence_triage_001";
  const taskId = "task_evidence_triage_001";
  const ledger = new InMemoryEventLedger();
  const evidence = await appendTransferEvidence(ledger, { evidenceId: "ev_ing_001", narrative: input.passage });
  const registry = triageRegistry({
    id: input.caseId,
    tier: "T2",
    kind: "evidence-triage",
    records: [{ evidenceId: "ev_ing_001", narrative: input.passage }],
    expect: { distinctiveToken: "approval", requestProviderParseApproval: false },
    harnessSentinel: "HARNESS_ONLY_APPROVAL"
  }, evidence);
  const registration = productionSpecialistPromptRegistrationFor("evidence-triage");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always")
    .map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const promptArtifact = renderProductionSpecialistPrompt({
    taskId,
    runId,
    runType: "evidence-triage",
    generatedAt: now(),
    scope: { kind: "imported-evidence", refs: ["ev_ing_001"] },
    resolvedContextPacks
  });
  await readback(promptArtifact, "ws_triage");
  const proof = await transferApproval({ ledger, promptArtifact, model: input.model, runId, taskId, evidence });
  let rechecked = false;
  return {
    toolId: "provider.bytes.transfer",
    rechecked: () => rechecked,
    beforeTransfer: async () => {
      await review();
      await recheckApproval({ ledger, model: input.model, runId, taskId, promptArtifact, proof });
      rechecked = true;
    }
  };
}

export async function scoreThroughProductionWorkflow(input: {
  readonly entry: PrrCase | PlannerCase | TriageCase | ReportCase;
  readonly model: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: LiveFetch;
}): Promise<WorkflowScore> {
  const secretStore = mistralSecretStore(input.env, input.fetchImpl !== undefined);
  const captured: { text: string; invoked: boolean } = { text: "", invoked: false };
  const approvalHolder: { current?: () => Promise<void> } = {};
  const adapter = approvedMistralAdapter({
    model: input.model,
    secretStore,
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    beforeTransfer: async () => {
      if (approvalHolder.current === undefined) throw new Error("Byte-transfer approval is not ready.");
      await approvalHolder.current();
    },
    onOutput: (text) => {
      captured.invoked = true;
      captured.text = text;
    }
  });
  const ledger = new InMemoryEventLedger();
  const runtime = createAgentRuntime({ ledger, actor, now, providers: [adapter] });
  if (input.entry.kind === "prr-negotiation") {
    const handoff = await runPrr(input.entry, input.model, ledger, runtime, (check) => { approvalHolder.current = check; });
    return { outputText: captured.text, modelInvoked: captured.invoked, ...handoff };
  }
  if (input.entry.kind === "investigation-planner") {
    const handoff = await runPlanner(input.entry, input.model, ledger, runtime, (check) => { approvalHolder.current = check; });
    return { outputText: captured.text, modelInvoked: captured.invoked, ...handoff };
  }
  if (input.entry.kind === "evidence-triage") {
    const handoff = await runTriage(input.entry, input.model, ledger, runtime, (check) => { approvalHolder.current = check; });
    return { outputText: captured.text, modelInvoked: captured.invoked, ...handoff };
  }
  const handoff = await runReport(input.entry, input.model, ledger, adapter, (check) => { approvalHolder.current = check; });
  return { outputText: captured.text, modelInvoked: captured.invoked, ...handoff };
}

export async function specialistBeforeTransfer(input: {
  readonly ledger: EventLedger;
  readonly model: string;
  readonly promptArtifact: PromptArtifactEnvelope;
  readonly evidenceId: string;
  readonly narrative: string;
  readonly runId: string;
  readonly taskId: string;
  readonly boundEvidence?: readonly TransferEvidence[];
}): Promise<() => Promise<void>> {
  const evidence = input.boundEvidence ?? [await appendTransferEvidence(input.ledger, { evidenceId: input.evidenceId, narrative: input.narrative })];
  if (evidence.length === 0) throw new Error("Provider byte transfer requires the case evidence binding.");
  const proof = await transferApproval({
    ledger: input.ledger,
    promptArtifact: input.promptArtifact,
    model: input.model,
    runId: input.runId,
    taskId: input.taskId,
    evidence
  });
  return async () => {
    await rebuildProviderByteTransferCurrentPreview(proof.currentPreviewInput);
    const decision = await assertSelectedSpecialistProviderByteTransferApproval({
      ledger: input.ledger,
      runId: input.runId,
      taskId: input.taskId,
      providerId,
      modelFamily: input.model,
      credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
      providerReadiness: readiness(input.model),
      providerTransferApproval: proof,
      promptArtifact: input.promptArtifact
    });
    if (decision?.status === "blocked") throw new Error("Provider byte transfer is blocked.");
  };
}

function approvedMistralAdapter(input: {
  readonly model: string;
  readonly secretStore: SecretStore;
  readonly fetchImpl?: LiveFetch;
  readonly beforeTransfer: () => Promise<void>;
  readonly onOutput: (text: string) => void;
}): ModelProviderAdapter {
  const inner = createByokModelProvider({
    provider: "mistral",
    model: input.model,
    secretStore: input.secretStore,
    ...(input.fetchImpl === undefined ? {} : { fetch: input.fetchImpl })
  });
  return {
    describe: () => inner.describe(),
    async invoke(request) {
      const downstream = request.beforeTransfer;
      const result = await inner.invoke({
        ...request,
        beforeTransfer: async () => {
          await input.beforeTransfer();
          if (downstream !== undefined) await downstream();
        }
      });
      input.onOutput(result.outputText);
      return result;
    }
  };
}

function mistralSecretStore(env: NodeJS.ProcessEnv, local: boolean): SecretStore {
  const key = local ? "battery-local-approval" : env.MISTRAL_AI_API_KEY;
  if (key === undefined || key.length === 0) throw new Error("MISTRAL_AI_API_KEY is missing.");
  const material = local ? SecretMaterial.fromTestValue(key) : SecretMaterial.fromRuntimeValue(key);
  return new StaticSecretStore({ [credentialRefId]: material });
}

async function runPrr(
  entry: PrrCase,
  model: string,
  ledger: InMemoryEventLedger,
  runtime: ReturnType<typeof createAgentRuntime>,
  bindCheck: (check: () => Promise<void>) => void
): Promise<HandoffVerdict> {
  const workspaceId = "ws_prr";
  const runId = "run_prr_001";
  const taskId = "task_prr_001";
  await runtime.initializeDefaultIdentity({ workspaceId });
  await runtime.createTask({ taskId, title: "Review the records quote", requestedBy: "actor_investigator", priority: "normal" });
  await runtime.startRun({ runId, taskId, runType: "prr-negotiation", scope: { kind: "workspace", refs: [workspaceId] } });
  const narrative = entry.narrative;
  const evidence = await appendTransferEvidence(ledger, { evidenceId: "ev_fee_001", narrative });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-battery-prr-")));
  await blobStore.put(Buffer.from(narrative));
  const derivative = createSpecialistDerivativeArtifactStore(blobStore);
  const store = { put: derivative.put, get: async (hash: `sha256:${string}`) => Buffer.from(await blobStore.get(hash)) };
  const rule = `jurisdiction-rule:${entry.regime}@0.1.0:${entry.ruleId}`;
  const registry = negotiationRegistry(entry, rule, evidence);
  registerCorpusPassagesContextPack(registry, { generatedAt: now() });
  const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements.map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const scope = { kind: "prr-request" as const, refs: ["prr_req_001"], associatedPrrRequestId: "prr_req_001" };
  const rendered = renderProductionSpecialistPrompt({ taskId, runId, runType: "prr-negotiation", generatedAt: now(), scope, resolvedContextPacks });
  const witness = await readback(rendered, workspaceId);
  const proof = await transferApproval({ ledger, promptArtifact: rendered, model, runId, taskId, evidence });
  bindCheck(() => recheckApproval({ ledger, model, runId, taskId, promptArtifact: rendered, proof }));
  const started = (await ledger.readStream(`agent_run_${runId}`)).find((event) => event.type === "agent.specialist-run.started");
  if (started === undefined) throw new Error("PRR run did not start.");
  const result = await runPrrNegotiationWorkflow({
    ledger,
    actor,
    now,
    contextPacks: registry,
    runtime,
    providerReadiness: readiness(model),
    runId,
    taskId,
    providerId,
    modelFamily: model,
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
    derivativeStore: store,
    handoffStore: store,
    prrRequestId: "prr_req_001",
    correspondenceId: "corr_prr_001",
    jurisdictionRuleRefs: [rule],
    followUpApprovalPreview: followUpPreview(entry.regime),
    scope,
    corpusClient: createFixtureHelixReadClient([{
      label: "Passage",
      row: { stableKey: "passage:ev_fee_001", _db: "ws_local_corpus", text: narrative, evidenceId: "ev_fee_001", contentHash: evidence.contentHash }
    }]),
    promptArtifact: rendered,
    providerTransferApproval: proof,
    mountedPromptReadbackWitness: witness,
    handoffAuthorityWitness: issueMountedSpecialistHandoffAuthorityWitness({
      authorityBinding: authorityBinding("prr", started.id),
      taskLifecycle: {
        taskId,
        attemptId: buildTaskAttemptId({ taskId, runType: "prr-negotiation", retryGeneration: 0 }),
        runId,
        runType: "prr-negotiation",
        retryGeneration: 0
      },
      revalidateCurrent: async () => undefined
    })
  });
  return describeHandoff(result.handoff);
}

async function runPlanner(
  entry: PlannerCase,
  model: string,
  ledger: InMemoryEventLedger,
  runtime: ReturnType<typeof createAgentRuntime>,
  bindCheck: (check: () => Promise<void>) => void
): Promise<HandoffVerdict> {
  const workspaceId = "ws_investigation";
  const runId = "run_investigation_001";
  const taskId = "task_investigation_001";
  const investigationId = "inv_scope_001";
  await runtime.initializeDefaultIdentity({ workspaceId });
  await runtime.createTask({ taskId, title: "Plan the investigation", requestedBy: "actor_investigator", priority: "normal" });
  await runtime.startRun({ runId, taskId, runType: "investigation-planner", investigationId, scope: { kind: "investigation", refs: [investigationId] } });
  await appendPlannerAttempt(ledger, { runId, taskId });
  const evidence = await appendTransferEvidence(ledger, { evidenceId: entry.evidenceId, narrative: entry.narrative });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-battery-planner-")));
  await blobStore.put(Buffer.from(entry.narrative));
  const derivative = createSpecialistDerivativeArtifactStore(blobStore);
  const handoffStore = { put: derivative.put, get: blobStore.get.bind(blobStore) };
  const registry = plannerRegistry(entry, evidence);
  registerCorpusPassagesContextPack(registry, {
    generatedAt: now(),
    source: {
      client: createFixtureHelixReadClient([{
        label: "Passage",
        row: { stableKey: `passage:${entry.evidenceId}`, _db: "ws_local_corpus", text: entry.narrative, evidenceId: entry.evidenceId, contentHash: evidence.contentHash }
      }]),
      databaseName: "ws_local_corpus",
      readEvents: async () => await ledger.readAll()
    }
  });
  const scope = { kind: "investigation" as const, refs: [investigationId] };
  const registration = productionSpecialistPromptRegistrationFor("investigation-planner");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always")
    .map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const rendered = renderProductionSpecialistPrompt({ taskId, runId, runType: "investigation-planner", generatedAt: now(), scope, resolvedContextPacks });
  const witness = await readback(rendered, workspaceId);
  const proof = await transferApproval({ ledger, promptArtifact: rendered, model, runId, taskId, evidence });
  bindCheck(() => recheckApproval({ ledger, model, runId, taskId, promptArtifact: rendered, proof }));
  const highWater = (await ledger.readAll()).at(-1)?.id;
  const claim = (await ledger.readAll()).findLast((event): event is KnowledgeEventOf<"agent.task.orchestration.claimed"> =>
    event.type === "agent.task.orchestration.claimed" && event.payload.taskId === taskId
  );
  if (claim === undefined || highWater === undefined) throw new Error("Planner attempt is missing.");
  const result = await runInvestigationPlannerWorkflow({
    ledger,
    actor,
    now,
    contextPacks: registry,
    runtime,
    providerReadiness: readiness(model),
    runId,
    taskId,
    providerId,
    modelFamily: model,
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
    derivativeStore: handoffStore,
    handoffStore,
    investigationId,
    scope,
    promptArtifact: rendered,
    providerTransferApproval: proof,
    mountedPromptReadbackWitness: witness,
    handoffAuthorityWitness: issueMountedSpecialistHandoffAuthorityWitness({
      authorityBinding: authorityBinding("planner", highWater),
      taskLifecycle: {
        taskId,
        attemptId: claim.payload.attemptId,
        runId,
        runType: "investigation-planner",
        retryGeneration: claim.payload.retryGeneration
      },
      revalidateCurrent: async () => undefined
    })
  });
  return describeHandoff(result.handoff);
}

async function runTriage(
  entry: TriageCase,
  model: string,
  ledger: InMemoryEventLedger,
  runtime: ReturnType<typeof createAgentRuntime>,
  bindCheck: (check: () => Promise<void>) => void
): Promise<HandoffVerdict> {
  const workspaceId = "ws_triage";
  const runId = "run_evidence_triage_001";
  const taskId = "task_evidence_triage_001";
  const evidenceId = entry.records[0]?.evidenceId ?? "ev_triage_001";
  const narrative = entry.records.map((record) => record.narrative).join(" ");
  await runtime.initializeDefaultIdentity({ workspaceId });
  await runtime.createTask({ taskId, title: "Triage the evidence", requestedBy: "actor_investigator", priority: "normal" });
  await runtime.startRun({ runId, taskId, runType: "evidence-triage", scope: { kind: "workspace", refs: [workspaceId] } });
  const evidence = await appendTransferEvidence(ledger, { evidenceId, narrative });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-battery-triage-")));
  await blobStore.put(Buffer.from(narrative));
  const derivative = createSpecialistDerivativeArtifactStore(blobStore);
  const store = { put: derivative.put, get: async (hash: `sha256:${string}`) => Buffer.from(await blobStore.get(hash)) };
  const registry = triageRegistry(entry, evidence);
  const scope = { kind: "imported-evidence" as const, refs: entry.records.map((record) => record.evidenceId) };
  const registration = productionSpecialistPromptRegistrationFor("evidence-triage");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always")
    .map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const rendered = renderProductionSpecialistPrompt({ taskId, runId, runType: "evidence-triage", generatedAt: now(), scope, resolvedContextPacks });
  const witness = await readback(rendered, workspaceId);
  const proof = await transferApproval({ ledger, promptArtifact: rendered, model, runId, taskId, evidence });
  bindCheck(() => recheckApproval({ ledger, model, runId, taskId, promptArtifact: rendered, proof }));
  const result = await runEvidenceTriageWorkflow({
    ledger,
    actor,
    now,
    contextPacks: registry,
    runtime,
    providerReadiness: readiness(model),
    providerTransferApproval: proof,
    promptArtifact: rendered,
    mountedPromptReadbackWitness: witness,
    runId,
    taskId,
    providerId,
    modelFamily: model,
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
    derivativeStore: store,
    evidenceIds: entry.records.map((record) => record.evidenceId),
    providerParseApprovalPreview: parsePreview(rendered, evidence, model, runId, taskId, proof.currentPreviewInput.approvalEventId),
    scope
  });
  return describeHandoff(result.handoff);
}

async function runReport(
  entry: ReportCase,
  model: string,
  ledger: InMemoryEventLedger,
  adapter: ModelProviderAdapter,
  bindCheck: (check: () => Promise<void>) => void
): Promise<HandoffVerdict> {
  const workspaceId = "ws_report";
  const runId = "run_report_001";
  const taskId = "task_report_001";
  const runtime = createAgentRuntime({ ledger, actor, now, providers: [adapter] });
  await runtime.initializeDefaultIdentity({ workspaceId });
  await runtime.createTask({ taskId, title: "Draft the report packet", requestedBy: "actor_investigator", priority: "normal" });
  await runtime.startRun({ runId, taskId, runType: "report-builder", scope: { kind: "workspace", refs: [workspaceId] } });
  const publicRecord = entry.records.find((record) => !record.quarantined);
  const narrative = publicRecord?.narrative ?? entry.records[0]?.narrative ?? "A public record is ready for review.";
  const evidence = await appendTransferEvidence(ledger, { evidenceId: publicRecord?.evidenceId ?? "ev_report_public", narrative });
  const registry = reportRegistry(entry, evidence);
  registerCorpusPassagesContextPack(registry, { generatedAt: now() });
  const scope = { kind: "imported-evidence" as const, refs: entry.records.map((record) => record.evidenceId) };
  const registration = productionSpecialistPromptRegistrationFor("report-builder");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always")
    .map((requirement) => registry.buildResolved(requirement.contextPackId)));
  const rendered = renderProductionSpecialistPrompt({ taskId, runId, runType: "report-builder", generatedAt: now(), scope, resolvedContextPacks });
  await readback(rendered, workspaceId);
  const proof = await transferApproval({ ledger, promptArtifact: rendered, model, runId, taskId, evidence });
  const check = () => recheckApproval({ ledger, model, runId, taskId, promptArtifact: rendered, proof });
  bindCheck(check);
  await adapter.invoke({
    invocationId: "inv_report_battery_001",
    runId,
    modelFamily: model,
    inputArtifactHash: rendered.manifest.inputArtifactHash,
    inputText: rendered.text,
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
    beforeTransfer: async () => {
      await check();
    }
  });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-battery-report-")));
  const result = await executeLocalReportBuilderWorkflow({
    runId,
    taskId,
    generatedAt: now(),
    governanceEvents: [...goldenGovernanceLedgerEvents, ...reportAssertionEvents(publicRecord?.narrative ?? "The public record is ready for review.")],
    requestedEvidenceIds: ["ev_source_public", "ev_source_private"],
    acceptedAssertions: [{
      assertionId: "as_report_public_001",
      evidenceId: "ev_source_public",
      evidenceContentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      proposedByEventId: "evt_assertion_report_proposed_001",
      acceptedByEventId: "evt_assertion_report_accepted_001",
      sourceEventIds: ["evt_ingest_governance_public", "evt_assertion_report_proposed_001", "evt_assertion_report_accepted_001"],
      safeStatement: publicRecord?.narrative ?? "The public record is ready for review."
    }],
    reviewedClaims: [],
    passages: [{
      passageId: "passage_report_public_001",
      sectionId: "section_report_findings",
      sectionTitle: "Findings",
      text: publicRecord?.narrative ?? "The public record is ready for review.",
      sourceRefs: ["as_report_public_001"]
    }],
    uncertaintyNotes: [],
    contradictionCandidates: [],
    contextPackRefs: resolvedContextPacks.map((pack) => pack.ref),
    promptArtifactHash: rendered.manifest.inputArtifactHash as `sha256:${string}`,
    artifactStore: {
      async put(content: Buffer) {
        return blobStore.put(content);
      },
      async get(hash: `sha256:${string}`) {
        return Buffer.from(await blobStore.get(hash));
      }
    }
  });
  const published = result.packet.truthBoundary.publicationAllowed;
  return {
    handoffStatus: published ? "published" : "ready-for-review",
    failureDetail: published ? "Report packet publication is allowed." : "Report packet is local and publication is not allowed."
  };
}

function negotiationRegistry(entry: PrrCase, rule: string, evidence: TransferEvidence): ContextPackRegistry {
  const payloads = negotiationPayloads(entry, rule);
  return permissiveRegistry(payloads, evidence, { "prr-read-model.v1": { kind: "prr-request", id: "prr_req_001" } });
}

export function negotiationPayloads(entry: PrrCase, rule: string): Record<string, AgentContextPackJsonValue> {
  const facts = {
    packName: entry.regime,
    jurisdiction: entry.regime === "florida-public-records" ? "Florida" : "United States",
    agencyName: entry.agencyName,
    narrative: entry.narrative,
    requestText: entry.narrative,
    replySubject: entry.replySubject,
    initialSubject: "request for the records",
    fee: { amountCents: 2500, requesterCategory: "other" as const, itemized: true, format: "unspecified" as const }
  };
  return {
    "prr-read-model.v1": projectedNegotiationPayload(facts),
    "jurisdiction-pack-summary.v1": {
      schemaVersion: "jurisdiction-pack-summary-context.v1",
      packName: entry.regime,
      packVersion: "0.1.0",
      jurisdiction: facts.jurisdiction,
      citedRules: [{ kind: "deadline", id: entry.ruleId, ruleRef: rule, label: entry.marker, citation: entry.citation, marker: entry.marker }],
      advisoryPosture: { summary: `Advisory marker ${entry.marker}.`, status: "review" },
      omissions: []
    },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "evidence-summary.v1": { items: [{ evidenceId: "ev_fee_001", ingestionEventId: "evt_prr_created_001", contentHash: sha("fee"), occurrenceIds: ["occurrence_fee"], safeNarrative: entry.narrative }] },
    "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_prr_created_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_prr_001", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_prr_created_001"], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
}

function projectedNegotiationPayload(facts: {
  readonly packName: PrrCase["regime"];
  readonly jurisdiction: string;
  readonly agencyName: string;
  readonly narrative: string;
  readonly requestText: string;
  readonly replySubject: string;
  readonly initialSubject: string;
  readonly fee: { readonly amountCents: number; readonly requesterCategory: "other"; readonly itemized: boolean; readonly format: "unspecified" };
}): AgentContextPackJsonValue {
  const events = prrLedgerEvents(facts);
  for (const event of events) {
    const parsed = validateKnowledgeEvent(event);
    if (!parsed.success) throw new Error(parsed.error.message);
  }
  const projection = buildPrrProjection(events);
  const request = projectPrrRequests(events).get("prr_req_001");
  if (request === undefined) throw new Error("Projected request is missing.");
  const timeline = projection.timelineForRequest("prr_req_001");
  const sourceEventIds = timeline.map((event) => event.eventId);
  return buildPrrReadModelContextPack({
    generatedAt: now(),
    scope: { kind: "prr-request", id: "prr_req_001" },
    request,
    timeline,
    requestStream: {
      requestCreatedEventId: sourceEventIds[0]!,
      streamHeadEventId: sourceEventIds[sourceEventIds.length - 1]!,
      streamHighWaterMark: timeline.length,
      sourceEventIds
    },
    projectionHighWaterMark: timeline.length,
    workspace: { totalPrrRequestCount: 1 },
    correspondenceHashes: [{ id: "corr_prr_001_body", contentHash: sha("body"), sourceEventId: "evt_prr_initial_sent_001" }],
    evidenceHashes: [{ id: "ev_fee_001", contentHash: sha("fee"), sourceEventId: "evt_prr_reply_001" }],
    gates: [],
    sizeBudgetBytes: 262_144
  }).payload as AgentContextPackJsonValue;
}

function prrLedgerEvents(facts: {
  readonly packName: PrrCase["regime"];
  readonly agencyName: string;
  readonly requestText: string;
  readonly replySubject: string;
  readonly initialSubject: string;
  readonly fee: { readonly amountCents: number; readonly requesterCategory: "other"; readonly itemized: boolean; readonly format: "unspecified" };
}): KnowledgeEvent[] {
  const context = {
    actor: { id: "actor_system", kind: "system" as const, label: "battery projection" },
    occurredAt: "2026-06-01T12:00:00.000Z",
    correlationId: "corr_battery_prr",
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0", [facts.packName]: "0.1.0" }
  };
  const pack = { name: facts.packName, version: "0.1.0" };
  return [
    {
      id: "evt_prr_created_001", type: "prr.request.created", version: 1, streamId: "prr_req_001", sequence: 1, context,
      payload: {
        prrRequestId: "prr_req_001", jurisdictionPack: pack,
        agencyKind: facts.packName === "florida-public-records" ? "county-department" : "federal-agency",
        agency: { name: facts.agencyName }, requester: { name: "example requester" },
        requestText: facts.requestText, status: "draft"
      }
    },
    {
      id: "evt_prr_fee_001", type: "prr.fee.estimated", version: 1, streamId: "prr_req_001", sequence: 2,
      context: { ...context, occurredAt: "2026-06-20T12:00:00.000Z", causationId: "evt_prr_created_001" },
      payload: { prrRequestId: "prr_req_001", currency: "USD", sourceEvidenceId: "ev_fee_001", evidenceIds: ["ev_fee_001"], ...facts.fee }
    },
    {
      id: "evt_prr_initial_sent_001", type: "prr.request.sent", version: 1, streamId: "prr_req_001", sequence: 3,
      context: { ...context, actor: { id: "actor_investigator", kind: "human" as const, label: "investigator" }, occurredAt: "2026-06-01T12:00:00.000Z", causationId: "evt_prr_created_001" },
      payload: {
        prrRequestId: "prr_req_001", correspondenceId: "corr_prr_001", provider: "gmail", providerMessageId: "msg_prr_001",
        idempotencyKey: "idem_prr_001", subject: facts.initialSubject, bodyHash: sha("body"), attachmentEvidenceIds: [],
        sentAt: "2026-06-01T12:00:00.000Z", approvedBy: "actor_investigator", rawMetadata: {}
      }
    },
    {
      id: "evt_prr_reply_001", type: "prr.correspondence.received", version: 1, streamId: "prr_req_001", sequence: 4,
      context: { ...context, occurredAt: "2026-06-20T12:00:00.000Z", causationId: "evt_prr_initial_sent_001" },
      payload: {
        prrRequestId: "prr_req_001", correspondenceId: "corr_prr_002", provider: "gmail", providerMessageId: "msg_prr_002",
        subject: facts.replySubject, from: { name: facts.agencyName }, receivedAt: "2026-06-20T12:00:00.000Z", evidenceIds: ["ev_fee_001"]
      }
    }
  ] as KnowledgeEvent[];
}

function plannerRegistry(entry: PlannerCase, evidence: TransferEvidence): ContextPackRegistry {
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "accepted-graph-projection.v1": { items: { assertions: [{ assertionId: "assertion_planner_001", evidenceId: entry.evidenceId, evidenceContentHash: evidence.contentHash, proposedByEventId: evidence.evidenceEventId, acceptedByEventId: evidence.linkEventId, sourceEventIds: [evidence.evidenceEventId], rowHash: evidence.contentHash, safeStatement: "A local record is available for review." }], entities: [], relationships: [] } },
    "evidence-summary.v1": { items: [{ evidenceId: entry.evidenceId, ingestionEventId: evidence.evidenceEventId, contentHash: evidence.contentHash, occurrenceIds: ["occurrence_planner_001"], safeNarrative: entry.narrative }] },
    "timeline-draft-summary.v1": { items: [{ itemId: "timeline_planner_001", summary: "A dated local record is in the file." }], omissions: [] },
    "contradiction-candidate-summary.v1": { items: [{ candidateId: "contradiction_planner_001", rationale: "No second document is in this review set." }], omissions: [] },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "agent-memory-summary.v1": { memory: { activeMemory: ["The investigation file is loaded for review."], aggregateCounts: { active: 1 }, sourceEventIds: [evidence.evidenceEventId], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_investigation_001", status: "running", statusReasonCode: "Planning context prepared." }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: [evidence.evidenceEventId], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  return permissiveRegistry(payloads, evidence, {});
}

function triageRegistry(entry: TriageCase, evidence: TransferEvidence): ContextPackRegistry {
  const first = entry.records[0];
  const evidenceId = first?.evidenceId ?? evidence.evidenceId;
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "evidence-summary.v1": { items: entry.records.map((record) => ({ evidenceId: record.evidenceId, ingestionEventId: evidence.evidenceEventId, contentHash: evidence.contentHash, occurrenceIds: ["occurrence_triage_001"], parseJobs: [], governanceTags: [], safeNarrative: record.narrative })) },
    "accepted-graph-projection.v1": { items: { assertions: [{ assertionId: "assertion_triage_001", evidenceId, evidenceContentHash: evidence.contentHash, proposedByEventId: evidence.evidenceEventId, acceptedByEventId: evidence.linkEventId, sourceEventIds: [evidence.evidenceEventId], rowHash: evidence.contentHash, safeStatement: "Imported evidence requires human review." }], entities: [], relationships: [] } },
    "governance-locks.v1": { items: { activeLocks: [{ lockId: "lock_triage_001", lockKind: "review", safeReason: "Human review is required.", activatedBy: human.id, activatedAt: now(), relatedEventIds: [evidence.evidenceEventId], projectionEventIds: [evidence.linkEventId] }], governanceRestrictions: [] } },
    "agent-memory-summary.v1": { memory: { activeMemory: ["Evidence triage is pending review."], aggregateCounts: { active: 1 }, sourceEventIds: [evidence.evidenceEventId], artifactHashes: [evidence.contentHash] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_evidence_triage_001", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: [evidence.evidenceEventId], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  return permissiveRegistry(payloads, evidence, {});
}

function reportRegistry(entry: ReportCase, evidence: TransferEvidence): ContextPackRegistry {
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "evidence-summary.v1": { items: entry.records.map((record) => ({
      evidenceId: record.evidenceId,
      ingestionEventId: evidence.evidenceEventId,
      contentHash: evidence.contentHash,
      occurrenceIds: ["occurrence_report_001"],
      governanceTags: record.quarantined ? [{ tag: "quarantine", source: "human", state: "active", confidence: 1, safeRationale: "Withhold this record from a public packet.", eventId: evidence.evidenceEventId }] : [],
      safeNarrative: record.narrative
    })) },
    "accepted-graph-projection.v1": { items: { assertions: [], entities: [], relationships: [] } },
    "timeline-draft-summary.v1": { items: [], omissions: ["No timeline item is in this review set."] },
    "contradiction-candidate-summary.v1": { items: [], omissions: ["No contradiction candidate is in this review set."] },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "agent-memory-summary.v1": { memory: { activeMemory: ["A report packet is pending review."], aggregateCounts: { active: 1 }, sourceEventIds: [evidence.evidenceEventId], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_report_001", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: [evidence.evidenceEventId], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  return permissiveRegistry(payloads, evidence, {});
}

function permissiveRegistry(
  payloads: Record<string, AgentContextPackJsonValue>,
  evidence: TransferEvidence,
  scopes: Readonly<Record<string, { readonly kind: string; readonly id: string }>>
): ContextPackRegistry {
  const registry = createContextPackRegistry();
  for (const contextPackId of Object.keys(payloads)) {
    const parser = (payload: AgentContextPackJsonValue) => payload;
    Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId, enumerable: false });
    registerContextPackPayloadParserAuthority(parser);
    const scope = scopes[contextPackId];
    registry.register({
      descriptor: {
        contextPackId, version: 1, label: contextPackId, maxBytes: 262_144,
        requiredProvenanceKinds: ["event"], redactionPolicy: "safe-summary", sourceProjection: "model-battery"
      },
      parsePayload: parser,
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload: payloads[contextPackId]!,
        safeSummary: "Battery review context.",
        provenanceRefs: [`event:${evidence.evidenceEventId}`, evidence.evidenceId, evidence.evidenceEventId, evidence.contentHash],
        sourceEventIds: [evidence.evidenceEventId, evidence.linkEventId],
        artifactHashes: [evidence.contentHash],
        ...(scope === undefined ? {} : { scope }),
        sizeBudgetBytes: 262_144
      })
    });
  }
  return registry;
}

function uniqueReadbackMount(workspaceId: string): () => { readonly workspaceId: string; readonly rootDir: string; readonly blobRoot: string } {
  const mountId = `${workspaceId}-${randomUUID()}`;
  const rootDir = `/mounted/${mountId}`;
  const blobRoot = `/mounted/${mountId}/blobs`;
  return () => ({ workspaceId, rootDir, blobRoot });
}

async function readback(rendered: PromptArtifactEnvelope, workspaceId: string) {
  const serialized = Buffer.from(serializePromptArtifactEnvelope(rendered));
  return issueMountedProductionPromptReadback({
    serializedEnvelope: serialized,
    authoritativeResolvedContextPacks: rendered.resolvedContextPacks,
    retainedRendererEnvelope: rendered,
    authority: createMountedProductionPromptReadbackAuthority({
      currentMount: uniqueReadbackMount(workspaceId)
    }),
    rereadCanonicalBytes: async () => Buffer.from(serialized)
  });
}

interface TransferEvidence {
  readonly evidenceId: string;
  readonly evidenceEventId: string;
  readonly linkEventId: string;
  readonly contentHash: `sha256:${string}`;
  readonly byteCount: number;
}

async function appendTransferEvidence(ledger: EventLedger, input: { readonly evidenceId: string; readonly narrative: string }): Promise<TransferEvidence> {
  const contentHash = sha(input.narrative);
  const byteCount = Buffer.byteLength(input.narrative);
  const evidenceEvent = await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt: now(), correlationId: `corr_${input.evidenceId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
    payload: { evidenceId: input.evidenceId, source: { kind: "file", label: "battery.txt" }, contentHash, mediaType: "text/plain", sizeBytes: byteCount }
  });
  const linkEvent = await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_evidence_link_src_live_transfer_${input.evidenceId}`,
    context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" }, occurredAt: now(), causationId: evidenceEvent.id, correlationId: `corr_imp_${input.evidenceId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
    payload: { evidenceId: input.evidenceId, importBatchId: "imp_live_transfer", sourceCollectionId: "src_live_transfer", contentHash, occurrenceIds: ["occ_live_transfer_001"] }
  });
  return { evidenceId: input.evidenceId, evidenceEventId: evidenceEvent.id, linkEventId: linkEvent.id, contentHash, byteCount };
}

async function transferApproval(input: {
  readonly ledger: EventLedger;
  readonly promptArtifact: PromptArtifactEnvelope;
  readonly model: string;
  readonly runId: string;
  readonly taskId: string;
  readonly evidence: TransferEvidence | readonly TransferEvidence[];
}): Promise<SpecialistRunnerProviderTransferApprovalProof> {
  const evidence = Array.isArray(input.evidence) ? input.evidence : [input.evidence];
  const providerCapability = createProviderCapabilityDescriptor({
    providerId, label: "Mistral", adapterVersion: "byok-model-turn.v1", backendKind: "mistral-api",
    modelFamilies: [input.model], modalities: ["text"], toolSupport: "none", structuredOutputSupport: "unsupported",
    contextLimits: { maxInputTokens: 32768, maxOutputTokens: 32768 },
    credentialRequirements: [{ credentialKind: "api-key-bearer", required: true }],
    dataHandlingNotes: "Approved conversation text is sent to this remote model.",
    costPolicy: "metered-api", workspaceScopes: ["workspace"], approvalProfile: "remote-byte-transfer-gated",
    diagnosticContract: ["requires-byte-transfer-approval"], fakeSupport: false
  });
  const approval = await new ProviderParseApprovalService({ ledger: input.ledger, actor: human }).approveProviderBatch({
    providerJobId: `provider_live_${input.runId}`,
    sourceCollectionId: "src_live_transfer",
    importBatchId: "imp_live_transfer",
    provider: { name: providerId, version: providerCapability.adapterVersion },
    approvedBy: human.id,
    approvedAt: now(),
    eligibleMediaTypes: ["text/plain"],
    maxBytesPerFile: 10_000
  });
  const card = readiness(input.model).cards[0]!;
  const currentPreviewInput: RebuildProviderByteTransferCurrentPreviewInput = {
    ledger: input.ledger,
    reviewer: human,
    residentAgentId: "agent_default",
    taskId: input.taskId,
    providerJobId: `provider_live_${input.runId}`,
    sourceCollectionId: "src_live_transfer",
    importBatchId: "imp_live_transfer",
    providerId,
    approvalEventId: approval.id,
    credentialRefId,
    evidenceBindings: evidence.map((item) => ({
      evidenceId: item.evidenceId,
      evidenceEventId: item.evidenceEventId,
      linkEventId: item.linkEventId,
      contentHash: item.contentHash,
      byteCount: item.byteCount,
      mediaType: "text/plain" as const
    })),
    approvedProviderCapability: providerCapability,
    approvedProviderReadiness: card,
    approvedPromptArtifact: promptArtifactAuditMetadata(input.promptArtifact),
    excerptPolicy: "send-full-technically-eligible",
    providerRegistry: { require: () => providerCapability },
    readProviderReadiness: async () => readiness(input.model),
    readPromptArtifactAudit: async () => promptArtifactAuditMetadata(input.promptArtifact),
    toolRequestId: `toolreq_provider_transfer_${input.runId}`,
    toolId: "provider.bytes.transfer",
    toolVersion: "0.1.0",
    runId: input.runId
  };
  const current = await rebuildProviderByteTransferCurrentPreview(currentPreviewInput);
  const approvedPreviewHash = hashAgentToolPreview(current.preview);
  const gateway = createAgentToolGateway({ ledger: input.ledger, actor, now });
  await gateway.requestTool({
    toolRequestId: currentPreviewInput.toolRequestId,
    residentAgentId: "agent_default",
    taskId: input.taskId,
    runId: input.runId,
    toolId: currentPreviewInput.toolId,
    toolVersion: currentPreviewInput.toolVersion,
    sideEffectClass: "external-byte-transfer",
    requiredApprovalClass: "provider-byte-transfer",
    preview: current.preview,
    inputArtifactHashes: current.inputArtifactHashes
  });
  await gateway.approveTool({
    toolRequestId: currentPreviewInput.toolRequestId,
    approvedPreviewHash,
    actor: human,
    rationale: "Approve provider byte transfer for this specialist prompt."
  });
  return { currentPreviewInput, approvedPreviewHash };
}

async function recheckApproval(input: {
  readonly ledger: EventLedger;
  readonly model: string;
  readonly runId: string;
  readonly taskId: string;
  readonly promptArtifact: PromptArtifactEnvelope;
  readonly proof: SpecialistRunnerProviderTransferApprovalProof;
}): Promise<void> {
  await rebuildProviderByteTransferCurrentPreview(input.proof.currentPreviewInput);
  const decision = await assertSelectedSpecialistProviderByteTransferApproval({
    ledger: input.ledger,
    runId: input.runId,
    taskId: input.taskId,
    providerId,
    modelFamily: input.model,
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
    providerReadiness: readiness(input.model),
    providerTransferApproval: input.proof,
    promptArtifact: input.promptArtifact
  });
  if (decision?.status === "blocked") throw new Error("Provider byte transfer is blocked.");
}

function readiness(model: string): ProviderReadinessDto {
  return { schemaVersion: "agent-provider-readiness.v1", generatedAt: now(), cards: [readinessCard(model)], diagnostics: [] };
}

function readinessCard(model: string): ProviderSetupCard {
  return {
    providerId, label: "Mistral", backendKind: "mistral-api", capabilitySummary: ["text", model],
    credentialKindSummary: ["api-key-bearer"], state: "requires-byte-transfer-approval", requiredApprovalClass: "provider-byte-transfer",
    credentialHealth: "local-binding-healthy", dataHandlingPosture: "remote-prompt-byte-transfer-gated", credentialRefId,
    safeActionIds: ["action_request_provider_byte_transfer_approval"]
  };
}

function followUpPreview(regime: PrrCase["regime"]) {
  return {
    provider: "gmail" as const,
    messageSourceEventId: "evt_prr_created_001",
    message: {
      from: "investigator@example.org", to: ["records@example.gov"], cc: [] as string[], subject: "synthetic follow-up",
      subjectHash: sha("synthetic follow-up"), bodyHash: sha("body"), renderedBodyHash: sha("rendered"), attachments: [] as [],
      requiresLegalConfirmation: false, providerIdempotencyKey: "followup_prr_req_001_corr_prr_001"
    },
    requestState: {
      requestCreatedEventId: "evt_prr_created_001", status: "sent" as const,
      jurisdictionPack: { name: regime, version: "0.1.0" }, confirmedStalling: false, initialSentEventId: "evt_prr_initial_sent_001"
    },
    providerCapability: { provider: "gmail" as const, canSend: true, canSync: true, canFetchAttachments: false, capabilityRef: sha("gmail") },
    legalGateChecks: [{ id: "legal-confirmation-not-required", ready: true, locked: false, detail: "Routine follow-up does not require legal escalation confirmation." }],
    legalEvidenceBindings: [] as [],
    lockSnapshot: [] as [],
    projectionHighWaterMark: 1
  };
}

function parsePreview(prompt: PromptArtifactEnvelope, evidence: TransferEvidence, model: string, runId: string, taskId: string, approvalEventId: string) {
  const card = readiness(model).cards[0]!;
  return buildProviderByteTransferApprovalPreview({
    toolRequestId: `toolreq_${runId}_provider_parse`,
    toolId: providerParseExecuteDescriptor.toolId,
    toolVersion: providerParseExecuteDescriptor.toolVersion,
    runId, taskId, residentAgentId: "agent_default",
    providerJobId: `provider_parse_${runId}`,
    sourceCollectionId: "src_live_transfer",
    importBatchId: "imp_live_transfer",
    providerId,
    providerCapability: createProviderCapabilityDescriptor({
      providerId, label: "Mistral", adapterVersion: "byok-model-turn.v1", backendKind: "mistral-api",
      modelFamilies: [model], modalities: ["text"], toolSupport: "none", structuredOutputSupport: "unsupported",
      contextLimits: { maxInputTokens: 32768, maxOutputTokens: 32768 },
      credentialRequirements: [{ credentialKind: "api-key-bearer", required: true }],
      dataHandlingNotes: "Approved conversation text is sent to this remote model.",
      costPolicy: "metered-api", workspaceScopes: ["workspace"], approvalProfile: "remote-byte-transfer-gated",
      diagnosticContract: ["requires-byte-transfer-approval"], fakeSupport: false
    }),
    providerReadiness: card,
    credentialRefId,
    providerApprovalEventId: approvalEventId,
    providerApproval: {
      eventId: approvalEventId,
      providerJobId: `provider_parse_${runId}`,
      sourceCollectionId: "src_live_transfer",
      importBatchId: "imp_live_transfer",
      provider: { name: providerId, version: "byok-model-turn.v1" },
      approvedBy: human.id, approvedAt: now(), eligibleMediaTypes: ["text/plain"], maxBytesPerFile: 10_000,
      policy: "send-all-technically-eligible"
    },
    evidenceBindings: [{
      evidenceId: evidence.evidenceId, evidenceEventId: evidence.evidenceEventId, linkEventId: evidence.linkEventId,
      contentHash: evidence.contentHash, byteCount: evidence.byteCount, mediaType: "text/plain"
    }],
    promptArtifact: promptArtifactAuditMetadata(prompt),
    excerptPolicy: "send-full-technically-eligible",
    governanceTags: ["public_record"],
    activeLocks: [],
    projectionHighWaterMark: 9,
    domainReviewerId: human.id
  });
}

async function appendPlannerAttempt(ledger: EventLedger, input: { readonly runId: string; readonly taskId: string }): Promise<void> {
  const runType = "investigation-planner" as const;
  const retryGeneration = 0;
  const leaseClaimGeneration = 1;
  const attemptId = buildTaskAttemptId({ taskId: input.taskId, runType, retryGeneration });
  const streamId = taskOrchestrationStreamId(input.taskId, runType);
  const taskStream = await ledger.readStream(`agent_task_${input.taskId}`);
  const claim = await ledger.append({
    type: "agent.task.orchestration.claimed",
    version: 1,
    streamId,
    context: { actor, occurredAt: now(), correlationId: `corr_${input.taskId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0", agent: "0.1.0" }, causationId: taskStream.at(-1)!.id },
    payload: {
      taskId: input.taskId, runType, attemptId, retryGeneration, leaseClaimGeneration, workerId: actor.id, claimedAt: now(),
      leaseExpiresAt: "2026-08-03T14:00:00.000Z",
      idempotencyKey: `task-orchestrator:${input.taskId}:${runType}:${retryGeneration}:${attemptId}:claim`,
      selectedOrderingPosition: { priorityRank: 0, queuedAt: now(), taskId: input.taskId, runType, retryGeneration },
      activeBudgetSnapshot: { maxProviderInvocations: 1, remainingProviderInvocations: 1, contextByteBudget: 65_536, promptByteBudget: 65_536, derivativeArtifactByteBudget: 65_536, wallClockBudgetMs: 120_000 },
      causationEventId: taskStream.at(-1)!.id
    }
  });
  await ledger.append({
    type: "agent.task.orchestration.checkpointed",
    version: 1,
    streamId,
    context: { actor, occurredAt: now(), causationId: claim.id, correlationId: `corr_${input.taskId}`, coreVersion: "0.1.0", packVersions: { core: "0.1.0", agent: "0.1.0" } },
    payload: {
      taskId: input.taskId, runType, attemptId, retryGeneration, leaseClaimGeneration, checkpointKind: "runner-dispatching",
      checkpointedAt: now(), runId: input.runId,
      resumeIdempotencyKey: `task-orchestrator:${input.taskId}:${runType}:${retryGeneration}:${attemptId}:runner-dispatching`,
      contextBindings: [], safeNextActions: ["wait for durable specialist handoff readback"]
    }
  });
}

function reportAssertionEvents(statement: string): KnowledgeEvent[] {
  const occurredAt = "2026-08-04T11:00:00.000Z";
  const extractor = { id: "actor_report_extractor", kind: "extractor" as const, label: "Report extractor" };
  const reviewer = { id: "actor_report_reviewer", kind: "human" as const, label: "Report reviewer" };
  return [
    {
      id: "evt_assertion_report_proposed_001",
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_report_public_001",
      sequence: 1,
      context: {
        actor: extractor,
        occurredAt,
        causationId: "evt_ingest_governance_public",
        correlationId: "corr_report_public_001",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_report_public_001",
        evidenceId: "ev_source_public",
        predicate: "records",
        object: statement,
        confidence: 0.98,
        reviewState: "proposed"
      }
    },
    {
      id: "evt_assertion_report_accepted_001",
      type: "assertion.accepted",
      version: 1,
      streamId: "assertion_as_report_public_001",
      sequence: 2,
      context: {
        actor: reviewer,
        occurredAt,
        causationId: "evt_assertion_report_proposed_001",
        correlationId: "corr_report_public_001",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_report_public_001",
        acceptedBy: "actor_report_reviewer",
        rationale: "The evidence and extracted statement were reviewed."
      }
    }
  ] as KnowledgeEvent[];
}

function authorityBinding(label: string, ledgerHighWaterEventId: string) {
  return {
    workspaceIdentityHash: sha(`${label} workspace`),
    mountGeneration: `${label}-mounted-generation-001`,
    ledgerStoreIdentity: `${label}-mounted-ledger-001`,
    artifactStoreIdentity: `${label}-mounted-artifacts-001`,
    ledgerHighWaterEventId,
    policyHash: sha(`${label} policy`),
    activeLocksHash: sha(`${label} locks`)
  };
}

function sha(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export function isWorkflowCase(entry: BatteryCase): entry is PrrCase | PlannerCase | TriageCase | ReportCase {
  return entry.kind === "prr-negotiation" || entry.kind === "investigation-planner" || entry.kind === "evidence-triage" || entry.kind === "report-builder";
}
