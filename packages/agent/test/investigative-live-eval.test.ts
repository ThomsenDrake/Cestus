import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureHelixReadClient } from "../fixtures/fixture-helix-read-client.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger, type EventLedger } from "../../ontology/src/event-ledger.js";
import { validateKnowledgeEvent, type KnowledgeEvent, type KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { buildPrrProjection, projectPrrRequests } from "../../prr/src/projection.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { resolveLocalRuntimeConfig } from "../../local-runtime/src/config.js";
import { createMountedPromptArtifactStore } from "../../local-runtime/src/mounted-prompt-artifact-store.js";
import { createSqlitePrrRuntime, type LocalRuntimeHandle } from "../../local-runtime/src/runtime-factory.js";
import {
  createAgentRuntime,
  createContextPackRegistry,
  createSpecialistDerivativeArtifactStore,
  productionSpecialistPromptRegistrationFor,
  ProviderInvocationError,
  renderProductionSpecialistPrompt,
  validateProductionSpecialistProviderOutput,
  runInvestigationPlannerWorkflow,
  runPrrNegotiationWorkflow,
  type AgentContextPackJsonValue,
  type ModelInvocationRequest,
  type ModelInvocationResult,
  type ModelProviderAdapter,
  type ProviderDescriptor,
  type ProviderReadinessDto
} from "../src/index.js";
import { registerContextPackPayloadParserAuthority } from "../src/context-packs.js";
import { buildPrrReadModelContextPack } from "../src/prr-context-packs.js";
import {
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../src/production-prompt-readback.js";
import { serializePromptArtifactEnvelope } from "../src/prompt-artifacts.js";
import { issueMountedSpecialistHandoffAuthorityWitness } from "../src/specialist-handoff-authority.js";
import { buildTaskAttemptId, taskOrchestrationStreamId } from "../src/task-orchestrator-events.js";
import type { RunInvestigationPlannerWorkflowInput } from "../src/investigation-planner-workflow.js";

const liveEval = process.env.CESTUS_AGENT_LIVE_EVAL === "1";
const liveDescribe = liveEval ? describe : describe.skip;
const liveModel = process.env.MISTRAL_MODEL ?? "mistral-large-4";
const now = () => "2026-07-10T01:00:00.000Z";
const actor = { id: "actor_agent", kind: "agent" as const, label: "Cestus Agent" };
const providerId = "provider_mistral_live";
const mountedDirs: string[] = [];
const mountedHandles: LocalRuntimeHandle[] = [];

afterEach(() => {
  for (const handle of mountedHandles.splice(0)) handle.close();
  for (const dir of mountedDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class MistralLiveProvider implements ModelProviderAdapter {
  readonly calls: ModelInvocationRequest[] = [];
  readonly completions: string[] = [];

  describe(): ProviderDescriptor {
    return {
      providerId,
      label: "Mistral live eval",
      adapterVersion: "mistral-live-eval.v1",
      endpointKind: "local-engine",
      modelFamilies: [liveModel],
      credentialKinds: ["local-no-secret"],
      supportsStructuredOutput: false,
      supportsToolCalling: false,
      safeDataNotes: "Live eval calls the configured Mistral chat model with the rendered resident prompt."
    };
  }

  async invoke(request: ModelInvocationRequest): Promise<ModelInvocationResult> {
    this.calls.push(request);
    const inputText = request.inputText;
    const key = process.env.MISTRAL_AI_API_KEY;
    if (inputText === undefined || inputText.length === 0 || key === undefined || key.length === 0) {
      throw new ProviderInvocationError("rejected");
    }
    const response = await fetch("https://api.mistral.ai/v1/chat/completions", {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: liveModel,
        temperature: 0,
        messages: [{ role: "user", content: inputText }]
      })
    });
    if (!response.ok) {
      throw new ProviderInvocationError(response.status >= 500 ? "completion-unknown" : "rejected");
    }
    const body = await response.json() as {
      choices?: readonly { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new ProviderInvocationError("invalid-response");
    }
    this.completions.push(content);
    return {
      outputText: content,
      outputArtifactHash: `sha256:${createHash("sha256").update(content).digest("hex")}`,
      usage: {
        inputUnits: body.usage?.prompt_tokens ?? 0,
        outputUnits: body.usage?.completion_tokens ?? 0
      }
    };
  }
}

liveDescribe("live investigative workflows on synthetic corpora", () => {
  it("reads the Florida mailbox and federal ledger replies", async () => {
    console.log(`MISTRAL_MODEL ${liveModel}`);
    const floridaProvider = new MistralLiveProvider();
    const federalProvider = new MistralLiveProvider();
    const planner = new MistralLiveProvider();
    const florida = await runLiveNegotiation(floridaProvider, "florida-mailbox");
    const federal = await runLiveNegotiation(federalProvider, "federal-ledger");
    const plannerResult = await runLivePlanner(planner);
    console.log(`FLORIDA_COMPLETION ${floridaProvider.completions[0] ?? ""}`);
    console.log(`FEDERAL_COMPLETION ${federalProvider.completions[0] ?? ""}`);
    console.log(`PLANNER_COMPLETION ${planner.completions[0] ?? ""}`);
    expect(florida.handoff.status).toBe("ready-for-review");
    expect(federal.handoff.status).toBe("ready-for-review");
    expect(plannerResult.handoff.status).toBe("ready-for-review");
    expectReplyMatchesSchema(floridaProvider, florida.handoff, "two-stage-header-log");
    expectReplyMatchesSchema(federalProvider, federal.handoff, "native-trough");
    const plannerChecked = validateProductionSpecialistProviderOutput({
      runType: "investigation-planner",
      value: JSON.parse(planner.completions[0] ?? "")
    });
    if (plannerChecked.runType !== "investigation-planner") throw new Error("planner reply did not match the v2 schema");
    expect(plannerChecked.value.planSummary.length).toBeGreaterThan(0);
    const fixtureNames = [
      "Verified planning evidence.",
      "Verified planning graph statement.",
      "Verified timeline item.",
      "Verified contradiction candidate.",
      "Verified planning memory."
    ];
    expect(plannerChecked.value.prioritizedGaps.some((gap) => {
      const hypothesis = gap.hypothesis ?? "";
      return hypothesis.length > 0 && fixtureNames.every((name) => hypothesis !== name);
    })).toBe(true);
  }, 900_000);
});

function expectReplyMatchesSchema(
  provider: MistralLiveProvider,
  handoff: { readonly outputArtifacts?: readonly { readonly investigativeReview?: { readonly costStrategy?: string } }[] },
  recommendation: "two-stage-header-log" | "native-trough"
): void {
  const checked = validateProductionSpecialistProviderOutput({
    runType: "prr-negotiation",
    value: JSON.parse(provider.completions[0] ?? "")
  });
  if (checked.runType !== "prr-negotiation") throw new Error("negotiation reply did not match the v2 schema");
  expect(checked.value.costStrategy.recommendation).toBe(recommendation);
  expect(checked.value.costStrategy.tradeoff.length).toBeGreaterThan(0);
  expect(storedCostStrategy(handoff)).toContain(recommendation);
}

function storedCostStrategy(handoff: { readonly outputArtifacts?: readonly { readonly investigativeReview?: { readonly costStrategy?: string } }[] }): string {
  const strategy = handoff.outputArtifacts?.find((artifact) => artifact.investigativeReview?.costStrategy !== undefined)?.investigativeReview?.costStrategy;
  if (strategy === undefined) throw new Error("workflow reply has no cost strategy");
  return strategy;
}

async function runLiveNegotiation(provider: MistralLiveProvider, kind: "florida-mailbox" | "federal-ledger") {
  const ledger = new InMemoryEventLedger();
  const runtime = createAgentRuntime({ ledger, actor, now, providers: [provider] });
  await runtime.initializeDefaultIdentity({ workspaceId: "ws_prr" });
  await runtime.createTask({
    taskId: "task_prr_001",
    title: "Review the mailbox quote",
    requestedBy: "actor_investigator",
    priority: "normal"
  });
  await runtime.startRun({
    runId: "run_prr_001",
    taskId: "task_prr_001",
    runType: "prr-negotiation",
    scope: { kind: "workspace", refs: ["ws_prr"] }
  });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-live-prr-")));
  const derivative = createSpecialistDerivativeArtifactStore(blobStore);
  const readHash = async (hash: `sha256:${string}`) => Buffer.from(await blobStore.get(hash));
  const store = { put: derivative.put, get: readHash };
  const facts = liveCaseFacts(kind);
  const rule = `jurisdiction-rule:${facts.packName}@0.1.0:${facts.ruleId}`;
  const payloads = liveNegotiationPayloads(rule, facts);
  const registry = createContextPackRegistry();
  for (const contextPackId of Object.keys(payloads)) {
    const parser = (payload: AgentContextPackJsonValue) => payload;
    Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
    registerContextPackPayloadParserAuthority(parser);
    registry.register({
      descriptor: {
        contextPackId,
        version: 1,
        label: contextPackId,
        maxBytes: 262_144,
        requiredProvenanceKinds: ["event"],
        redactionPolicy: "safe-summary-only",
        sourceProjection: "live-eval"
      },
      parsePayload: parser,
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload: payloads[contextPackId]!,
        safeSummary: "synthetic florida corpus for live review",
        provenanceRefs: ["event:evt_prr_created_001"],
        ...(contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request" as const, id: "prr_req_001" } } : {}),
        sizeBudgetBytes: 262_144
      })
    });
  }
  const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements.map(async (requirement) =>
    await registry.buildResolved(requirement.contextPackId)
  ));
  const scope = { kind: "prr-request" as const, refs: ["prr_req_001"], associatedPrrRequestId: "prr_req_001" };
  const rendered = renderProductionSpecialistPrompt({
    taskId: "task_prr_001",
    runId: "run_prr_001",
    runType: "prr-negotiation",
    generatedAt: now(),
    scope,
    resolvedContextPacks
  });
  const serialized = Buffer.from(serializePromptArtifactEnvelope(rendered));
  const mountedPromptReadbackWitness = await issueMountedProductionPromptReadback({
    serializedEnvelope: serialized,
    authoritativeResolvedContextPacks: rendered.resolvedContextPacks,
    authority: createMountedProductionPromptReadbackAuthority({
      currentMount: () => ({ workspaceId: "ws_prr", rootDir: "/mounted/prr", blobRoot: "/mounted/prr/blobs" })
    }),
    rereadCanonicalBytes: async () => Buffer.from(serialized)
  });
  const started = (await ledger.readStream("agent_run_run_prr_001")).find((event) => event.type === "agent.specialist-run.started");
  if (started === undefined) throw new Error("negotiation run did not start");
  return await runPrrNegotiationWorkflow({
    ledger,
    actor,
    now,
    contextPacks: registry,
    runtime,
    providerReadiness: liveReadiness(),
    runId: "run_prr_001",
    taskId: "task_prr_001",
    providerId,
    modelFamily: liveModel,
    credentialRef: { credentialRefId: "agent_credref_mistral_live", providerId, kind: "local-no-secret" },
    derivativeStore: store,
    handoffStore: store,
    prrRequestId: "prr_req_001",
    correspondenceId: "corr_prr_001",
    jurisdictionRuleRefs: [rule],
    followUpApprovalPreview: {
      provider: "gmail",
      messageSourceEventId: "evt_prr_created_001",
      message: {
        from: "investigator@example.org",
        to: ["records@example.gov"],
        cc: [],
        subject: "synthetic follow-up",
        subjectHash: hashText("synthetic follow-up"),
        bodyHash: hashText("body"),
        renderedBodyHash: hashText("rendered"),
        attachments: [],
        requiresLegalConfirmation: false,
        providerIdempotencyKey: "followup_prr_req_001_corr_prr_001"
      },
      requestState: {
        requestCreatedEventId: "evt_prr_created_001",
        status: "sent",
        jurisdictionPack: { name: facts.packName, version: "0.1.0" },
        confirmedStalling: false,
        initialSentEventId: "evt_prr_initial_sent_001"
      },
      providerCapability: {
        provider: "gmail",
        canSend: true,
        canSync: true,
        canFetchAttachments: false,
        capabilityRef: hashText("gmail")
      },
      legalGateChecks: [{ id: "legal-confirmation-not-required", ready: true, locked: false, detail: "Routine follow-up does not require legal escalation confirmation." }],
      legalEvidenceBindings: [],
      lockSnapshot: [],
      projectionHighWaterMark: 1
    },
    scope,
    corpusClient: createFixtureHelixReadClient([{
      label: "Passage",
      row: {
        stableKey: "passage:ev_fee_001",
        _db: "ws_local_corpus",
        text: facts.narrative,
        evidenceId: "ev_fee_001",
        contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222"
      }
    }]),
    promptArtifact: rendered,
    mountedPromptReadbackWitness,
    handoffAuthorityWitness: issueMountedSpecialistHandoffAuthorityWitness({
      authorityBinding: {
        workspaceIdentityHash: hashText("prr mounted workspace"),
        mountGeneration: "prr-mounted-generation-001",
        ledgerStoreIdentity: "prr-mounted-ledger-001",
        artifactStoreIdentity: "prr-mounted-artifacts-001",
        ledgerHighWaterEventId: started.id,
        policyHash: hashText("prr mounted policy"),
        activeLocksHash: hashText("prr mounted locks")
      },
      taskLifecycle: {
        taskId: "task_prr_001",
        attemptId: buildTaskAttemptId({ taskId: "task_prr_001", runType: "prr-negotiation", retryGeneration: 0 }),
        runId: "run_prr_001",
        runType: "prr-negotiation",
        retryGeneration: 0
      },
      revalidateCurrent: async () => undefined
    })
  });
}

function liveNegotiationPayloads(rule: string, facts: LiveCaseFacts): Record<string, AgentContextPackJsonValue> {
  return {
    "prr-read-model.v1": projectedNegotiationPayload(facts),
    "jurisdiction-pack-summary.v1": {
      schemaVersion: "jurisdiction-pack-summary-context.v1",
      packName: facts.packName,
      packVersion: "0.1.0",
      jurisdiction: facts.jurisdiction,
      citedRules: [{ kind: "deadline", id: facts.ruleId, ruleRef: rule, label: facts.label, citation: facts.citation, marker: facts.marker }],
      advisoryPosture: { summary: "advisory only", status: "review" },
      omissions: []
    },
    "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
    "evidence-summary.v1": { items: [{ evidenceId: "ev_fee_001", ingestionEventId: "evt_prr_created_001", contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222", occurrenceIds: ["occurrence_fee"], safeNarrative: facts.narrative }] },
    "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_prr_created_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_prr_001", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_prr_created_001"], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
}

function projectedNegotiationPayload(facts: LiveCaseFacts): AgentContextPackJsonValue {
  const events = livePrrLedgerEvents(facts);
  for (const event of events) {
    const parsed = validateKnowledgeEvent(event);
    if (!parsed.success) throw new Error(parsed.error.message);
  }
  const projection = buildPrrProjection(events);
  const request = projectPrrRequests(events).get("prr_req_001");
  if (request === undefined) throw new Error("projected request missing");
  const timeline = projection.timelineForRequest("prr_req_001");
  const sourceEventIds = timeline.map((entry) => entry.eventId);
  return buildPrrReadModelContextPack({
    generatedAt: "2026-07-10T01:00:00.000Z",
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
    correspondenceHashes: [{
      id: "corr_prr_001_body",
      contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      sourceEventId: "evt_prr_initial_sent_001"
    }],
    evidenceHashes: [{
      id: "ev_fee_001",
      contentHash: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      sourceEventId: "evt_prr_reply_001"
    }],
    gates: [],
    sizeBudgetBytes: 262_144
  }).payload as AgentContextPackJsonValue;
}

interface LiveCaseFacts {
  readonly packName: "florida-public-records" | "us-federal-foia";
  readonly jurisdiction: string;
  readonly ruleId: string;
  readonly label: string;
  readonly citation: string;
  readonly marker: string;
  readonly narrative: string;
  readonly requestText: string;
  readonly replySubject: string;
  readonly fee: Record<string, unknown>;
}

function liveCaseFacts(kind: "florida-mailbox" | "federal-ledger"): LiveCaseFacts {
  if (kind === "florida-mailbox") {
    return {
      packName: "florida-public-records",
      jurisdiction: "Florida",
      ruleId: "rule_fl_copying_001",
      label: "copying",
      citation: "chapter 119 copying",
      marker: "jurisdiction_florida_public_records_001",
      narrative: "the county quoted a counsel-rate review of 6000 email bodies",
      requestText: "the county quoted a counsel-rate review of 6000 email bodies",
      replySubject: "counsel-rate quote for 6000 email bodies",
      fee: {
        amountCents: 1_800_000,
        requesterCategory: "other",
        rateRole: "general-counsel",
        reviewHours: 120,
        hourlyRateCents: 15_000,
        format: "email-body-review",
        emailsReviewed: 6000,
        extensiveUseAsserted: true,
        itemized: false
      }
    };
  }
  return {
    packName: "us-federal-foia",
    jurisdiction: "United States",
    ruleId: "rule_foia_deadline_001",
    label: "determination",
    citation: "5 U.S.C. 552 determination",
    marker: "jurisdiction_us_federal_foia_001",
    narrative: "The agency delivered three columns of the vendor ledger and withheld the remaining columns.",
    requestText: "The vendor ledger, including the columns missing from the partial export.",
    replySubject: "partial ledger export and the withheld columns",
    fee: {
      amountCents: 4_000,
      requesterCategory: "other",
      itemized: true,
      searchHours: 3,
      duplicationPages: 40
    }
  };
}

function livePrrLedgerEvents(facts: LiveCaseFacts): KnowledgeEvent[] {
  const context = {
    actor: { id: "actor_system", kind: "system" as const, label: "live projection" },
    occurredAt: "2026-06-01T12:00:00.000Z",
    correlationId: "corr_live_prr",
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0", "florida-public-records": "0.1.0" }
  };
  const pack = { name: facts.packName, version: "0.1.0" };
  return [
    {
      id: "evt_prr_created_001",
      type: "prr.request.created",
      version: 1,
      streamId: "prr_req_001",
      sequence: 1,
      context,
      payload: {
        prrRequestId: "prr_req_001",
        jurisdictionPack: pack,
        agency: { name: "example county" },
        requester: { name: "example requester" },
        requestText: facts.requestText,
        status: "draft"
      }
    },
    {
      id: "evt_prr_fee_001",
      type: "prr.fee.estimated",
      version: 1,
      streamId: "prr_req_001",
      sequence: 2,
      context: { ...context, occurredAt: "2026-06-20T12:00:00.000Z", causationId: "evt_prr_created_001" },
      payload: {
        prrRequestId: "prr_req_001",
        currency: "USD",
        sourceEvidenceId: "ev_fee_001",
        evidenceIds: ["ev_fee_001"],
        ...facts.fee
      }
    },
    {
      id: "evt_prr_initial_sent_001",
      type: "prr.request.sent",
      version: 1,
      streamId: "prr_req_001",
      sequence: 3,
      context: {
        ...context,
        actor: { id: "actor_investigator", kind: "human" as const, label: "investigator" },
        occurredAt: "2026-06-01T12:00:00.000Z",
        causationId: "evt_prr_created_001"
      },
      payload: {
        prrRequestId: "prr_req_001",
        correspondenceId: "corr_prr_001",
        provider: "gmail",
        providerMessageId: "msg_prr_001",
        idempotencyKey: "idem_prr_001",
        subject: "request for the mailbox export",
        bodyHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
        attachmentEvidenceIds: [],
        sentAt: "2026-06-01T12:00:00.000Z",
        approvedBy: "actor_investigator",
        rawMetadata: {}
      }
    },
    {
      id: "evt_prr_reply_001",
      type: "prr.correspondence.received",
      version: 1,
      streamId: "prr_req_001",
      sequence: 4,
      context: { ...context, occurredAt: "2026-06-20T12:00:00.000Z", causationId: "evt_prr_initial_sent_001" },
      payload: {
        prrRequestId: "prr_req_001",
        correspondenceId: "corr_prr_002",
        provider: "gmail",
        providerMessageId: "msg_prr_002",
        subject: facts.replySubject,
        from: { name: "example county" },
        receivedAt: "2026-06-20T12:00:00.000Z",
        evidenceIds: ["ev_fee_001"]
      }
    }
  ] as KnowledgeEvent[];
}

async function runLivePlanner(provider: MistralLiveProvider) {
  const ledger = new InMemoryEventLedger();
  const runtime = createAgentRuntime({ ledger, actor, now, providers: [provider] });
  await runtime.initializeDefaultIdentity({ workspaceId: "ws_investigation" });
  await runtime.createTask({
    taskId: "task_investigation_001",
    title: "Plan investigation",
    requestedBy: "actor_investigator",
    priority: "normal"
  });
  await runtime.startRun({
    runId: "run_investigation_001",
    taskId: "task_investigation_001",
    runType: "investigation-planner",
    scope: { kind: "investigation", refs: ["inv_scope_001"] }
  });
  await appendAttemptBinding(ledger, { runId: "run_investigation_001" });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-live-planner-")));
  const derivative = createSpecialistDerivativeArtifactStore(blobStore);
  const handoffStore = Object.freeze({ put: derivative.put, get: blobStore.get.bind(blobStore) });
  const input: RunInvestigationPlannerWorkflowInput = {
    ledger,
    actor,
    now,
    contextPacks: createPlannerContextPacks((await ledger.readAll()).map((event) => event.id)),
    runtime,
    providerReadiness: liveReadiness(),
    runId: "run_investigation_001",
    taskId: "task_investigation_001",
    providerId,
    modelFamily: liveModel,
    credentialRef: { credentialRefId: "agent_credref_mistral_live", providerId, kind: "local-no-secret" },
    derivativeStore: handoffStore,
    handoffStore,
    investigationId: "inv_scope_001",
    corpusClient: createFixtureHelixReadClient([]),
    scope: { kind: "investigation", refs: ["inv_scope_001"] }
  };
  const claim = (await ledger.readAll()).findLast((event): event is KnowledgeEventOf<"agent.task.orchestration.claimed"> =>
    event.type === "agent.task.orchestration.claimed" && event.payload.taskId === input.taskId
  );
  const highWaterEventId = (await ledger.readAll()).at(-1)?.id;
  if (claim === undefined || highWaterEventId === undefined) throw new Error("planner attempt missing");
  return await runInvestigationPlannerWorkflow({
    ...input,
    mountedPromptReadbackWitness: await mountedPlannerPromptReadbackWitness(input),
    handoffAuthorityWitness: issueMountedSpecialistHandoffAuthorityWitness({
      authorityBinding: {
        workspaceIdentityHash: hashText("planner workspace"),
        mountGeneration: "mount_generation_investigation_001",
        ledgerStoreIdentity: "ledger_store_investigation_001",
        artifactStoreIdentity: "artifact_store_investigation_001",
        ledgerHighWaterEventId: highWaterEventId,
        policyHash: hashText("planner policy"),
        activeLocksHash: hashText("planner locks")
      },
      taskLifecycle: {
        taskId: input.taskId,
        attemptId: claim.payload.attemptId,
        runId: input.runId,
        runType: "investigation-planner",
        retryGeneration: claim.payload.retryGeneration
      },
      revalidateCurrent: async () => undefined
    })
  });
}

async function mountedPlannerPromptReadbackWitness(input: RunInvestigationPlannerWorkflowInput) {
  const scope = input.scope ?? { kind: "task" as const, refs: [input.taskId] };
  const registration = productionSpecialistPromptRegistrationFor("investigation-planner");
  const resolvedContextPacks = await Promise.all(registration.contextRequirements
    .filter((requirement) => requirement.requirementMode === "always" || scope.associatedPrrRequestId !== undefined)
    .map(async (requirement) => await input.contextPacks.buildResolved(requirement.contextPackId)));
  const rendered = renderProductionSpecialistPrompt({
    taskId: input.taskId,
    runId: input.runId,
    runType: "investigation-planner",
    generatedAt: input.now(),
    scope,
    resolvedContextPacks
  });
  const store = await createMountedPromptArtifactStore({ handle: mountedPlannerHandle("ws_investigation") });
  await store.put(rendered);
  const readback = await store.read({
    inputArtifactHash: rendered.manifest.inputArtifactHash as `sha256:${string}`,
    authoritativeResolvedContextPacks: rendered.resolvedContextPacks
  });
  if (readback.witness === undefined) throw new Error("Expected mounted investigation planner prompt witness.");
  return readback.witness;
}

function mountedPlannerHandle(workspaceId: string): LocalRuntimeHandle {
  const root = mkdtempSync(join(tmpdir(), "cestus-live-planner-mounted-"));
  const cwd = mkdtempSync(join(tmpdir(), "cestus-live-planner-mounted-cwd-"));
  mountedDirs.push(root, cwd);
  createPortableWorkspace({
    rootDir: root,
    workspaceId,
    label: "Live planner mounted prompt",
    createdAt: now(),
    createdBy: "actor_investigation_planner_test"
  });
  const handle = createSqlitePrrRuntime({
    config: {
      ...resolveLocalRuntimeConfig({ cwd, env: {} }),
      storage: {
        strategy: "portable-workspace",
        workspaceRoot: root,
        expectedWorkspaceId: workspaceId,
        sqlitePath: join(root, "ledger", "ontology.sqlite")
      }
    },
    actor: { id: "actor_investigation_planner_test", kind: "system", label: "Live Planner" },
    now
  });
  mountedHandles.push(handle);
  return handle;
}

async function appendAttemptBinding(ledger: EventLedger, input: { readonly runId: string }) {
  const taskId = "task_investigation_001";
  const runType = "investigation-planner" as const;
  const retryGeneration = 0;
  const leaseClaimGeneration = 1;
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
      leaseClaimGeneration,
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
      actor: claim.context.actor,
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
      leaseClaimGeneration,
      checkpointKind: "runner-dispatching",
      checkpointedAt: now(),
      runId: input.runId,
      resumeIdempotencyKey: `task-orchestrator:${taskId}:${runType}:${retryGeneration}:${attemptId}:runner-dispatching`,
      contextBindings: [],
      safeNextActions: ["wait for durable specialist handoff readback"]
    }
  }, { expectedNextSequence: checkpointStream.length + 1 });
}

function createPlannerContextPacks(sourceEventIds: readonly string[]) {
  const registry = createContextPackRegistry();
  for (const contextPackId of [
    "accepted-graph-projection.v1", "evidence-summary.v1", "prr-read-model.v1",
    "timeline-draft-summary.v1", "contradiction-candidate-summary.v1", "governance-locks.v1",
    "agent-memory-summary.v1", "task-run-history.v1", "workspace-runtime-status.v1"
  ]) {
    registry.register({
      descriptor: {
        contextPackId,
        version: 1,
        label: `${contextPackId} summary`,
        maxBytes: 16_384,
        requiredProvenanceKinds: ["event"],
        redactionPolicy: "safe-summary-only",
        sourceProjection: "live-eval"
      },
      parsePayload: plannerContextPackParser(contextPackId),
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: now(),
        payload: plannerContextPayload(contextPackId),
        safeSummary: `${contextPackId} is safe for planning.`,
        provenanceRefs: ["event:evt_context_001"],
        sourceEventIds,
        sizeBudgetBytes: 16_384
      })
    });
  }
  return registry;
}

function plannerContextPackParser(contextPackId: string) {
  const parser = (payload: AgentContextPackJsonValue) => payload;
  Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
  registerContextPackPayloadParserAuthority(parser);
  return parser;
}

function plannerContextPayload(contextPackId: string): AgentContextPackJsonValue {
  switch (contextPackId) {
    case "accepted-graph-projection.v1": return { items: { assertions: [{ assertionId: "assertion_planner_001", evidenceId: "ev_planner_001", evidenceContentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", proposedByEventId: "evt_planner_context_001", acceptedByEventId: "evt_planner_context_001", sourceEventIds: ["evt_planner_context_001"], rowHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", safeStatement: "Verified planning graph statement." }], entities: [{ entityId: "objective_procurement_001" }], relationships: [] } };
    case "evidence-summary.v1": return { items: [{ evidenceId: "ev_planner_001", ingestionEventId: "evt_planner_context_001", contentHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", occurrenceIds: ["occurrence_planner_001"], safeNarrative: "Verified planning evidence." }] };
    case "timeline-draft-summary.v1": return { items: [{ itemId: "timeline_procurement_001", summary: "Verified timeline item." }], omissions: [] };
    case "contradiction-candidate-summary.v1": return { items: [{ candidateId: "contradiction_procurement_001", rationale: "Verified contradiction candidate." }], omissions: [] };
    case "governance-locks.v1": return { items: { activeLocks: [], governanceRestrictions: [{ restrictionId: "restriction_planner_001", restrictionKind: "review", affectedRef: "inv_scope_001", sourceEventIds: ["evt_planner_context_001"], projectionProvenanceRefs: ["evt_planner_context_001"], policyVersion: "v1", safeReasonCode: "review-required" }] } };
    case "agent-memory-summary.v1": return { memory: { activeMemory: [{ memoryId: "memory_planner_001", scope: "investigation", memoryKind: "summary", summary: "Verified planning memory.", confidence: 1, sourceEventIds: ["evt_planner_context_001"], artifactHashes: [] }], aggregateCounts: { active: 1 }, sourceEventIds: ["evt_planner_context_001"], artifactHashes: [] } };
    case "task-run-history.v1": return { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_investigation_001", status: "running", priority: "normal", statusReasonCode: "Planning context prepared." }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_planner_context_001"], artifactHashes: [] } };
    case "workspace-runtime-status.v1": return { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } };
    case "prr-read-model.v1": return { lifecycle: {}, requestStream: {}, diagnostics: [], gates: [], omissions: [] };
    default: throw new Error(`Unknown planner context pack ${contextPackId}`);
  }
}

function liveReadiness(): ProviderReadinessDto {
  return {
    schemaVersion: "agent-provider-readiness.v1",
    generatedAt: now(),
    cards: [{
      providerId,
      label: "Mistral live eval",
      backendKind: "local-engine",
      capabilitySummary: ["text"],
      credentialKindSummary: ["local-no-secret"],
      state: "works-locally",
      requiredApprovalClass: "none",
      credentialHealth: "not-required",
      dataHandlingPosture: "local-only",
      safeActionIds: ["action_use_local_provider"]
    }],
    diagnostics: []
  };
}

function hashText(text: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}
