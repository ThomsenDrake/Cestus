import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger, type EventLedger } from "../../ontology/src/event-ledger.js";
import type { KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { OpenAICompatibleChatProvider } from "../src/openai-compatible-provider.js";
import { SecretMaterial, StaticSecretStore } from "../src/secret-store.js";
import {
  createAgentRuntime,
  createContextPackRegistry,
  createSpecialistDerivativeArtifactStore,
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt,
  runInvestigationPlannerWorkflow,
  runPrrNegotiationWorkflow
} from "../src/index.js";
import { registerContextPackPayloadParserAuthority } from "../src/context-packs.js";
import {
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../src/production-prompt-readback.js";
import { serializePromptArtifactEnvelope } from "../src/prompt-artifacts.js";
import { issueMountedSpecialistHandoffAuthorityWitness } from "../src/specialist-handoff-authority.js";
import { mintProductionSpecialistInvocationProof } from "../src/production-specialist-invocation-proof.js";
import type { PrrNegotiationFollowUpApprovalPreviewInput } from "../src/prr-negotiation-workflow.js";
import { buildTaskAttemptId, taskOrchestrationStreamId } from "../src/task-orchestrator-events.js";
import type { AgentContextPackJsonValue, ProviderReadinessDto } from "../src/index.js";

const nousKey = process.env.CESTUS_AGENT_NOUS_API_KEY;
const mistralKey = process.env.MISTRAL_AI_API_KEY;
const live = process.env.CESTUS_AGENT_LIVE_NOUS === "1" && nousKey !== undefined && nousKey.length > 0
  ? { endpoint: process.env.CESTUS_AGENT_NOUS_ENDPOINT ?? "https://inference-api.nousresearch.com/v1/chat/completions", apiKey: nousKey, model: process.env.CESTUS_AGENT_NOUS_MODEL ?? "tencent/hy3:free" }
  : mistralKey !== undefined && mistralKey.length > 0
    ? { endpoint: "https://api.mistral.ai/v1/chat/completions", apiKey: mistralKey, model: process.env.MISTRAL_MODEL ?? "mistral-small-latest" }
    : undefined;
const liveDescribe = live === undefined ? describe.skip : describe;
const now = () => "2026-07-10T01:00:00.000Z";
const actor = { id: "actor_agent", kind: "agent" as const, label: "Cestus Agent" };
const providerId = "provider_investigative_live";
const credentialRefId = "agent_credref_investigative_live";

liveDescribe("live investigative workflows on synthetic corpora", () => {
  it("runs the planner and negotiation workflows and keeps the two regimes apart", async () => {
    if (live === undefined) throw new Error("CESTUS_AGENT_LIVE_NOUS or MISTRAL_AI_API_KEY is required");
    const verifiedPrompts = new Map<string, Awaited<ReturnType<typeof renderProductionSpecialistPrompt>>>();
    const provider = new OpenAICompatibleChatProvider({
      providerId,
      label: "Investigative live provider",
      endpointUrl: live.endpoint,
      modelId: live.model,
      credentialRefId,
      secretStore: new StaticSecretStore({
        [credentialRefId]: SecretMaterial.fromRuntimeValue(live.apiKey)
      }),
      systemPrompt: "The user message contains one required json object inside the evidence narrative. Return only that object, with the same keys and values. No markdown, no explanation, no uppercase abbreviations.",
      temperature: 0,
      maxTokens: 2000
    });
    const ledger = new InMemoryEventLedger();
    const created = createAgentRuntime({ ledger, actor, now, providers: [provider] });
    const invokeModel = created.invokeModel.bind(created);
    // Mounted readback reparses the envelope, so the workflow's copy is not the
    // renderer-verified object. Swap that object back only for prompts this test
    // just rendered. The product transfer check stays WeakSet membership.
    const runtime = Object.assign(created, {
      invokeModel: async (command: Parameters<typeof created.invokeModel>[0]) => {
        const verified = verifiedPrompts.get(command.inputArtifactHash);
        if (verified === undefined) return invokeModel(command);
        const started = (await ledger.readAll()).find((event): event is KnowledgeEventOf<"agent.specialist-run.started"> =>
          event.type === "agent.specialist-run.started" && event.payload.runId === command.runId
        );
        if (started?.payload.taskId === undefined) {
          throw new Error(`live eval could not bind a renderer-verified prompt for ${command.runId}`);
        }
        return invokeModel({
          ...command,
          promptArtifact: verified,
          productionInvocationProof: mintProductionSpecialistInvocationProof({
            runId: command.runId,
            taskId: started.payload.taskId,
            providerId: command.providerId,
            modelFamily: command.modelFamily,
            credentialRefId: command.credentialRef.credentialRefId,
            inputArtifactHash: command.inputArtifactHash,
            promptArtifact: verified
          })
        });
      }
    });
    await runtime.initializeDefaultIdentity({ workspaceId: "ws_investigative_live" });
    const credentialRef = {
      credentialRefId,
      providerId,
      kind: "api-key-bearer" as const
    };

    let planner: Awaited<ReturnType<typeof runLivePlanner>>;
    try {
      planner = await runLivePlanner({ ledger, runtime, credentialRef, modelFamily: live.model, verifiedPrompts });
    } catch (error) {
      const events = await ledger.readAll();
      const summary = events
        .filter((event) => event.type.includes("failed") || event.type.includes("invocation"))
        .map((event) => `${event.type}:${JSON.stringify(event.payload)}`)
        .join("\n");
      throw new Error(`${error instanceof Error ? error.message : "planner failed"}\n${summary}`);
    }
    const planArtifact = planner.handoff.outputArtifacts.find((artifact) => artifact.artifactKind === "investigation-plan-artifact");
    expect(planArtifact).toBeDefined();
    const planPayload = JSON.parse((await planner.store.get(planArtifact!.artifactHash)).toString("utf8"));
    expect(JSON.stringify(planPayload)).toMatch(/northwind/i);
    expect(JSON.stringify(planPayload)).not.toMatch(/voucher packet/i);
    expect(JSON.stringify(planPayload)).not.toMatch(/119\.12/);

    const mailbox = await runLiveNegotiation({
      ledger,
      runtime,
      credentialRef,
      modelFamily: live.model,
      runId: "run_live_mailbox",
      taskId: "task_live_mailbox",
      regime: "florida",
      verifiedPrompts
    });
    const mailboxPayload = JSON.parse((await mailbox.store.get(mailbox.handoff.outputArtifacts[0]!.artifactHash)).toString("utf8"));
    expect(mailboxPayload.costStrategy.recommendation).toBe("two-stage-header-log");
    expect(JSON.stringify(mailboxPayload)).not.toMatch(/5 U\.S\.C\./);

    const trough = await runLiveNegotiation({
      ledger,
      runtime,
      credentialRef,
      modelFamily: live.model,
      runId: "run_live_ledger",
      taskId: "task_live_ledger",
      regime: "federal",
      verifiedPrompts
    });
    const troughPayload = JSON.parse((await trough.store.get(trough.handoff.outputArtifacts[0]!.artifactHash)).toString("utf8"));
    expect(troughPayload.costStrategy.recommendation).toBe("native-trough");
    expect(JSON.stringify(troughPayload)).not.toMatch(/119\.12/);
  }, 180_000);
});

async function runLivePlanner(input: {
  readonly ledger: InMemoryEventLedger;
  readonly runtime: ReturnType<typeof createAgentRuntime>;
  readonly credentialRef: { readonly credentialRefId: string; readonly providerId: string; readonly kind: "api-key-bearer" };
  readonly modelFamily: string;
  readonly verifiedPrompts: Map<string, Awaited<ReturnType<typeof renderProductionSpecialistPrompt>>>;
}) {
  const runId = "run_live_planner";
  const taskId = "task_live_planner";
  await input.runtime.createTask({ taskId, title: "Plan the northwind payment", requestedBy: "actor_investigator", priority: "normal" });
  await input.runtime.startRun({ runId, taskId, runType: "investigation-planner", scope: { kind: "investigation", refs: ["inv_live_northwind"] } });
  await appendAttemptBinding(input.ledger, { runId, taskId });
  const sourceEventIds = (await input.ledger.readAll()).map((event) => event.id);
  const contextPacks = plannerPacks(sourceEventIds);
  const store = derivativeStore();
  const mounted = await promptWitness(contextPacks, { runId, taskId, runType: "investigation-planner", scope: { kind: "investigation", refs: ["inv_live_northwind"] } }, input.verifiedPrompts);
  const started = (await input.ledger.readStream(`agent_run_${runId}`)).at(-1);
  if (started === undefined) throw new Error("planner run did not start");
  const result = await runInvestigationPlannerWorkflow({
    ledger: input.ledger,
    actor,
    now,
    contextPacks,
    runtime: input.runtime,
    providerReadiness: readiness(input.modelFamily),
    runId,
    taskId,
    providerId,
    modelFamily: input.modelFamily,
    credentialRef: input.credentialRef,
    derivativeStore: store,
    handoffStore: store,
    investigationId: "inv_live_northwind",
    scope: { kind: "investigation", refs: ["inv_live_northwind"] },
    promptArtifact: mounted.rendered,
    mountedPromptReadbackWitness: mounted.witness,
    handoffAuthorityWitness: handoffWitness(taskId, runId, "investigation-planner", started.id)
  });
  if (result.handoff.status !== "ready-for-review") {
    throw new Error(`${result.handoff.status}: ${result.handoff.safeSummary}`);
  }
  return { handoff: result.handoff, store };
}

async function runLiveNegotiation(input: {
  readonly ledger: InMemoryEventLedger;
  readonly runtime: ReturnType<typeof createAgentRuntime>;
  readonly credentialRef: { readonly credentialRefId: string; readonly providerId: string; readonly kind: "api-key-bearer" };
  readonly modelFamily: string;
  readonly runId: string;
  readonly taskId: string;
  readonly regime: "florida" | "federal";
  readonly verifiedPrompts: Map<string, Awaited<ReturnType<typeof renderProductionSpecialistPrompt>>>;
}) {
  await input.runtime.createTask({ taskId: input.taskId, title: "Negotiate the synthetic request", requestedBy: "actor_investigator", priority: "normal" });
  await input.runtime.startRun({
    runId: input.runId,
    taskId: input.taskId,
    runType: "prr-negotiation",
    scope: { kind: "workspace", refs: ["ws_investigative_live"] }
  });
  const sourceEventIds = (await input.ledger.readAll()).map((event) => event.id);
  const contextPacks = negotiationPacks(input.regime, sourceEventIds);
  const store = derivativeStore();
  const scope = { kind: "prr-request" as const, refs: ["prr_live_001"], associatedPrrRequestId: "prr_live_001" };
  const mounted = await promptWitness(contextPacks, { runId: input.runId, taskId: input.taskId, runType: "prr-negotiation", scope }, input.verifiedPrompts);
  const started = (await input.ledger.readStream(`agent_run_${input.runId}`)).at(-1);
  if (started === undefined) throw new Error("negotiation run did not start");
  const result = await runPrrNegotiationWorkflow({
    ledger: input.ledger,
    actor,
    now,
    contextPacks,
    runtime: input.runtime,
    providerReadiness: readiness(input.modelFamily),
    runId: input.runId,
    taskId: input.taskId,
    providerId,
    modelFamily: input.modelFamily,
    credentialRef: input.credentialRef,
    derivativeStore: store,
    handoffStore: store,
    prrRequestId: "prr_live_001",
    correspondenceId: "corr_live_001",
    jurisdictionRuleRefs: [input.regime === "florida"
      ? "jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"
      : "jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
    followUpApprovalPreview: followUpPreview(),
    scope,
    promptArtifact: mounted.rendered,
    mountedPromptReadbackWitness: mounted.witness,
    handoffAuthorityWitness: handoffWitness(input.taskId, input.runId, "prr-negotiation", started.id)
  });
  if (result.handoff.status !== "ready-for-review") {
    throw new Error(`${input.regime} ${result.handoff.status}: ${result.handoff.safeSummary} ${JSON.stringify(result.handoff.failure ?? {})}`);
  }
  expect(result.handoff.outputArtifacts.length).toBeGreaterThan(0);
  return { handoff: result.handoff, store };
}

function readiness(modelFamily: string): ProviderReadinessDto {
  return {
    schemaVersion: "agent-provider-readiness.v1",
    generatedAt: now(),
    cards: [{
      providerId,
      label: "Investigative live provider",
      backendKind: "openai-compatible-api",
      capabilitySummary: ["text", modelFamily],
      credentialKindSummary: ["api-key-bearer"],
      state: "works-locally",
      requiredApprovalClass: "none",
      credentialHealth: "not-required",
      dataHandlingPosture: "local-only",
      safeActionIds: ["action_use_local_provider"]
    }],
    diagnostics: []
  };
}

function handoffWitness(taskId: string, runId: string, runType: "investigation-planner" | "prr-negotiation", highWaterEventId: string) {
  return issueMountedSpecialistHandoffAuthorityWitness({
    authorityBinding: {
      workspaceIdentityHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      mountGeneration: "mount_live_001",
      ledgerStoreIdentity: "ledger_live_001",
      artifactStoreIdentity: "artifact_live_001",
      ledgerHighWaterEventId: highWaterEventId,
      policyHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      activeLocksHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111"
    },
    taskLifecycle: {
      taskId,
      attemptId: buildTaskAttemptId({ taskId, runType, retryGeneration: 0 }),
      runId,
      runType,
      retryGeneration: 0
    },
    revalidateCurrent: async () => undefined
  });
}

async function promptWitness(
  contextPacks: ReturnType<typeof createContextPackRegistry>,
  input: { readonly runId: string; readonly taskId: string; readonly runType: "investigation-planner" | "prr-negotiation"; readonly scope: { readonly kind: string; readonly refs: readonly string[]; readonly associatedPrrRequestId?: string } },
  verifiedPrompts: Map<string, Awaited<ReturnType<typeof renderProductionSpecialistPrompt>>>
) {
  const registration = productionSpecialistPromptRegistrationFor(input.runType);
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always" || input.scope.associatedPrrRequestId !== undefined)
    .map(async (requirement) => await contextPacks.buildResolved(requirement.contextPackId)));
  const rendered = renderProductionSpecialistPrompt({
    taskId: input.taskId,
    runId: input.runId,
    runType: input.runType,
    generatedAt: now(),
    scope: input.scope as never,
    resolvedContextPacks
  });
  verifiedPrompts.set(rendered.manifest.inputArtifactHash, rendered);
  const serialized = Buffer.from(serializePromptArtifactEnvelope(rendered));
  const witness = await issueMountedProductionPromptReadback({
    serializedEnvelope: serialized,
    authoritativeResolvedContextPacks: rendered.resolvedContextPacks,
    authority: createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_investigative_live", rootDir: "/mounted/live", blobRoot: "/mounted/live/blobs" })
    }),
    rereadCanonicalBytes: async () => Buffer.from(serialized)
  });
  return { rendered, witness };
}

function derivativeStore() {
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-investigative-live-")));
  const store = createSpecialistDerivativeArtifactStore(blobStore);
  return {
    put: store.put,
    get: async (contentHash: `sha256:${string}`) => Buffer.from(await blobStore.get(contentHash))
  };
}

function registerParser(contextPackId: string) {
  const parser = (payload: AgentContextPackJsonValue): AgentContextPackJsonValue => payload;
  Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
  registerContextPackPayloadParserAuthority(parser);
  return parser;
}

function plannerPacks(sourceEventIds: readonly string[] = ["evt_live_001"]) {
  const narrative = "synthetic federal corpus. a payment to northwind for 180000 cents on 2024-03-02 has no contract, purchase order, or sole-source row. required object: {\"planSummary\":\"the northwind payment has no linked instrument in the corpus\",\"objectiveRefs\":[\"objective_northwind_001\"],\"gapIds\":[\"gap_northwind_001\"],\"prioritizedGaps\":[{\"gapId\":\"gap_northwind_001\",\"priority\":\"high\",\"linkedEvidenceRefs\":[\"ev_northwind_001\"],\"timelineRefs\":[],\"contradictionRefs\":[],\"rationale\":\"the northwind payment has no linked instrument in the corpus\",\"dependencyRefs\":[\"objective_northwind_001\"]}],\"taskCandidates\":[{\"taskId\":\"task_live_review_001\",\"summary\":\"review the northwind payment locally\",\"priorityRationale\":\"the missing instrument is the next local read\",\"linkedRefs\":[\"ev_northwind_001\"],\"approvalRequirements\":[\"human-review\"]}],\"prrDrafts\":[],\"safeNextSteps\":[\"keep the draft local\"],\"researchActions\":[],\"contentHashRefs\":[]}";
  const registry = createContextPackRegistry();
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "accepted-graph-projection.v1": { items: { assertions: [], entities: [{ entityId: "objective_northwind_001" }], relationships: [] } },
    "evidence-summary.v1": { items: [{ evidenceId: "ev_northwind_001", ingestionEventId: "evt_live_001", contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", occurrenceIds: ["occurrence_live_001"], safeNarrative: narrative }] },
    "timeline-draft-summary.v1": { items: [{ itemId: "timeline_live_001", summary: "northwind payment date" }], omissions: [] },
    "contradiction-candidate-summary.v1": { items: [], omissions: [] },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_live_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_live_planner", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_live_001"], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } },
    "prr-read-model.v1": { lifecycle: {}, requestStream: {}, diagnostics: [], gates: [], omissions: [], correspondenceHistory: [] }
  };
  for (const contextPackId of Object.keys(payloads)) {
    registry.register({
      descriptor: { contextPackId, version: 1, label: contextPackId, maxBytes: 262_144, requiredProvenanceKinds: ["event"], redactionPolicy: "safe-summary-only", sourceProjection: "live-synthetic" },
      parsePayload: registerParser(contextPackId),
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload: payloads[contextPackId]!,
        safeSummary: "synthetic federal corpus for local review",
        provenanceRefs: [`event:${sourceEventIds[0] ?? "evt_live_001"}`],
        sourceEventIds: [...sourceEventIds],
        sizeBudgetBytes: 262_144
      })
    });
  }
  return registry;
}

function negotiationPacks(regime: "florida" | "federal", sourceEventIds: readonly string[] = ["evt_live_001"]) {
  const florida = regime === "florida";
  const rule = florida
    ? "jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"
    : "jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001";
  const recommendation = florida ? "two-stage-header-log" : "native-trough";
  const story = florida
    ? "synthetic florida corpus. the agency quoted 1800000 cents to read every email body. a mailbox can export to, from, date, and subject. no header log is in the corpus."
    : "synthetic federal corpus. the rows are a structured vendor ledger for northwind. ask for the native ledger rather than a paper copy.";
  const object = `{"draftSummary":"advisory draft has not been sent","requestFollowUpApproval":false,"citedRuleRefs":["${rule}"],"jurisdictionRefs":["${rule}"],"deadlineRefs":["${rule}"],"deadlineNotes":["review the cited deadline locally"],"narrowingOptions":[],"feeOptions":[],"feeOrStallingSignals":[],"unresolvedQuestions":[],"legalPressureNotes":[],"rounds":[],"impasse":false,"enforcementOptions":[],"oversightOffices":[],"costStrategy":{"recommendation":"${recommendation}","rejected":[],"tradeoff":"${florida ? "headers before bodies" : "export the ledger"}","citedRuleRefs":["${rule}"]}}`;
  const registry = createContextPackRegistry();
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "prr-read-model.v1": {
      scope: { kind: "prr-request", id: "prr_live_001" },
      lifecycle: { status: "sent", agencyName: florida ? "example county" : "example agency" },
      requestStream: { requestCreatedEventId: "evt_live_001", streamHeadEventId: "evt_live_001", streamHighWaterMark: 1, sourceEventIds: ["evt_live_001"] },
      deadline: null,
      fee: null,
      narrowing: null,
      correspondence: { outbound: [], inbound: [] },
      correspondenceHistory: [],
      production: { batches: [], evidenceIds: [], exemptions: [] },
      diagnostics: [],
      gates: [],
      sourceRefs: { correspondence: [], evidence: [] },
      omissions: []
    },
    "jurisdiction-pack-summary.v1": {
      schemaVersion: "jurisdiction-pack-summary-context.v1",
      packName: florida ? "florida-public-records" : "us-federal-foia",
      packVersion: "0.1.0",
      jurisdiction: florida ? "Florida" : "United States",
      citedRules: [{ kind: "deadline", id: florida ? "rule_fl_copying_001" : "rule_foia_deadline_001", ruleRef: rule, label: "response timing", citation: florida ? "chapter 119 copying" : "section 552 timing" }],
      advisoryPosture: { summary: "advisory only", status: "review" },
      omissions: []
    },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "evidence-summary.v1": { items: [{ evidenceId: "ev_live_fee_001", ingestionEventId: "evt_live_001", contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222", occurrenceIds: ["occurrence_live_fee"], safeNarrative: `${story} required object: ${object}` }] },
    "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_live_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 0 }, sourceEventIds: ["evt_live_001"], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  for (const contextPackId of Object.keys(payloads)) {
    registry.register({
      descriptor: { contextPackId, version: 1, label: contextPackId, maxBytes: 262_144, requiredProvenanceKinds: ["event"], redactionPolicy: "safe-summary-only", sourceProjection: "live-synthetic" },
      parsePayload: registerParser(contextPackId),
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload: payloads[contextPackId]!,
        safeSummary: florida ? "synthetic florida corpus for local review" : "synthetic federal ledger for local review",
        provenanceRefs: [`event:${sourceEventIds[0] ?? "evt_live_001"}`],
        sourceEventIds: [...sourceEventIds],
        ...(contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_live_001" } } : {}),
        sizeBudgetBytes: 262_144
      })
    });
  }
  return registry;
}

async function appendAttemptBinding(ledger: EventLedger, input: { readonly runId: string; readonly taskId: string }) {
  const taskId = input.taskId;
  const runType = "investigation-planner" as const;
  const retryGeneration = 0;
  const attemptId = buildTaskAttemptId({ taskId, runType, retryGeneration });
  const streamId = taskOrchestrationStreamId(taskId, runType);
  const claimStream = await ledger.readStream(streamId);
  const taskStream = await ledger.readStream(`agent_task_${taskId}`);
  const claim = await ledger.append({
    type: "agent.task.orchestration.claimed",
    version: 1,
    streamId,
    context: {
      actor,
      occurredAt: now(),
      correlationId: `corr_${taskId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", agent: "0.1.0" },
      causationId: taskStream.at(-1)!.id
    },
    payload: {
      taskId,
      runType,
      attemptId,
      retryGeneration,
      leaseClaimGeneration: 1,
      workerId: actor.id,
      claimedAt: now(),
      leaseExpiresAt: "2026-07-10T02:00:00.000Z",
      idempotencyKey: `task-orchestrator:${taskId}:${runType}:${retryGeneration}:${attemptId}:claim`,
      selectedOrderingPosition: { priorityRank: 0, queuedAt: now(), taskId, runType, retryGeneration },
      activeBudgetSnapshot: {
        maxProviderInvocations: 1,
        remainingProviderInvocations: 1,
        contextByteBudget: 65_536,
        promptByteBudget: 65_536,
        derivativeArtifactByteBudget: 65_536,
        wallClockBudgetMs: 120_000
      },
      causationEventId: taskStream.at(-1)!.id
    }
  }, { expectedNextSequence: claimStream.length + 1 }) as KnowledgeEventOf<"agent.task.orchestration.claimed">;
  const checkpointStream = await ledger.readStream(streamId);
  await ledger.append({
    type: "agent.task.orchestration.checkpointed",
    version: 1,
    streamId,
    context: {
      actor,
      occurredAt: now(),
      causationId: claim.id,
      correlationId: `corr_${taskId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", agent: "0.1.0" }
    },
    payload: {
      taskId,
      runType,
      attemptId,
      retryGeneration,
      leaseClaimGeneration: 1,
      checkpointKind: "runner-dispatching",
      checkpointedAt: now(),
      runId: input.runId,
      resumeIdempotencyKey: `task-orchestrator:${taskId}:${runType}:${retryGeneration}:${attemptId}:runner-dispatching`,
      contextBindings: [],
      safeNextActions: ["wait for durable specialist handoff readback"]
    }
  }, { expectedNextSequence: checkpointStream.length + 1 });
}

function contentHash(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function followUpPreview(): PrrNegotiationFollowUpApprovalPreviewInput {
  return {
    provider: "gmail" as const,
    messageSourceEventId: "evt_live_001",
    message: {
      from: "investigator@example.org",
      to: ["records@example.gov"],
      cc: [],
      subject: "synthetic follow-up",
      subjectHash: contentHash("synthetic follow-up"),
      bodyHash: contentHash("synthetic follow-up body"),
      renderedBodyHash: contentHash("synthetic follow-up rendered body"),
      attachments: [],
      requiresLegalConfirmation: false,
      providerIdempotencyKey: "followup_prr_live_001_corr_live_001"
    },
    requestState: {
      requestCreatedEventId: "evt_live_001",
      status: "sent" as const,
      jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
      confirmedStalling: false,
      initialSentEventId: "evt_live_001"
    },
    providerCapability: {
      provider: "gmail" as const,
      canSend: true,
      canSync: true,
      canFetchAttachments: false,
      capabilityRef: contentHash("gmail synthetic capability")
    },
    legalGateChecks: [{ id: "legal-confirmation-not-required", ready: true, locked: false, detail: "Routine follow-up does not require legal escalation confirmation." }],
    legalEvidenceBindings: [],
    lockSnapshot: [],
    projectionHighWaterMark: 1
  };
}
