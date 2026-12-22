import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderParseApprovalService } from "../../ingestion/src/provider-adapter.js";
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
  SecretMaterial,
  StaticSecretStore,
  createAgentRuntime,
  createAgentToolGateway,
  createByokModelProvider,
  createContextPackRegistry,
  createProviderCapabilityDescriptor,
  createSpecialistDerivativeArtifactStore,
  hashAgentToolPreview,
  productionSpecialistPromptRegistrationFor,
  promptArtifactAuditMetadata,
  rebuildProviderByteTransferCurrentPreview,
  renderProductionSpecialistPrompt,
  validateProductionSpecialistProviderOutput,
  runInvestigationPlannerWorkflow,
  runPrrNegotiationWorkflow,
  type AgentContextPackJsonValue,
  type ModelProviderAdapter,
  type ProviderReadinessDto,
  type ProviderSetupCard,
  type RebuildProviderByteTransferCurrentPreviewInput
} from "../src/index.js";
import { registerContextPackPayloadParserAuthority } from "../src/context-packs.js";
import { registerCorpusPassagesContextPack } from "../src/investigative-specialist-tools.js";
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
const providerId = "provider_mistral";
const credentialRefId = "agent_credref_mistral";
const plannerPassage = "The county file includes a vendor payment list dated March and a public meeting notice for the same month.";
const human = { id: "actor_provider_reviewer", kind: "human" as const, label: "Provider Reviewer" };
const mountedDirs: string[] = [];
const mountedHandles: LocalRuntimeHandle[] = [];

afterEach(() => {
  for (const handle of mountedHandles.splice(0)) handle.close();
  for (const dir of mountedDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface LiveMistral {
  readonly adapter: ModelProviderAdapter;
  readonly completions: string[];
}

function liveMistralProvider(): LiveMistral {
  const key = process.env.MISTRAL_AI_API_KEY;
  if (key === undefined || key.length === 0) throw new Error("MISTRAL_AI_API_KEY is missing.");
  const inner = createByokModelProvider({
    provider: "mistral",
    model: liveModel,
    secretStore: new StaticSecretStore({ [credentialRefId]: SecretMaterial.fromRuntimeValue(key) }),
    fetch: liveEvalFetch((url, init) => fetch(url, init))
  });
  const completions: string[] = [];
  const adapter: ModelProviderAdapter = {
    describe: () => inner.describe(),
    async invoke(request) {
      const result = await inner.invoke(request);
      completions.push(result.outputText);
      return result;
    }
  };
  return { adapter, completions };
}

function transientProviderStatus(status: number): boolean {
  return status === 520 || (status >= 500 && status <= 599);
}

function liveEvalFetch(
  base: (url: string, init: RequestInit) => Promise<Response>
): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const call = (signal: AbortSignal | null) => base(url, { ...init, signal });
    try {
      const response = await call(init.signal ?? null);
      if (!transientProviderStatus(response.status)) return response;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      return await call(AbortSignal.timeout(120_000));
    }
    return await call(AbortSignal.timeout(120_000));
  };
}

describe("live planner harness", () => {
  it("reaches the provider instead of blocking before invocation", async () => {
    const calls: string[] = [];
    const inner = createByokModelProvider({
      provider: "mistral",
      model: liveModel,
      secretStore: new StaticSecretStore({ [credentialRefId]: SecretMaterial.fromTestValue("dry-run") }),
      fetch: async () => { throw new Error("dry-run fetch"); }
    });
    const provider: LiveMistral = {
      completions: [],
      adapter: {
        describe: () => inner.describe(),
        async invoke(request) {
          calls.push(request.invocationId);
          const outputText = "{\"planSummary\":\"Review the verified file.\"}";
          provider.completions.push(outputText);
          return {
            outputText,
            outputArtifactHash: hashText(outputText),
            usage: { inputUnits: 1, outputUnits: 1 }
          };
        }
      }
    };
    const result = await runLivePlanner(provider);
    expect(calls, result.handoff.safeSummary).toHaveLength(1);
    expect(result.handoff.status).not.toBe("blocked");
  }, 120_000);

  it("binds matching corpus passages into the planner prompt and verifies grounded claims while keeping empty gapIds fail-closed", async () => {
    const prompts: string[] = [];
    const inner = createByokModelProvider({
      provider: "mistral",
      model: liveModel,
      secretStore: new StaticSecretStore({ [credentialRefId]: SecretMaterial.fromTestValue("dry-run") }),
      fetch: async () => { throw new Error("dry-run fetch"); }
    });
    const groundedReply = JSON.stringify({
      planSummary: "Review the county vendor payment list and meeting notice before proposing local follow-up work.",
      objectiveRefs: ["objective_procurement_001"],
      gapIds: ["gap_vendor_payment_records_001"],
      prioritizedGaps: [{
        gapId: "gap_vendor_payment_records_001",
        priority: "high",
        linkedEvidenceRefs: ["ev_planner_001"],
        timelineRefs: ["timeline_procurement_001"],
        contradictionRefs: ["contradiction_procurement_001"],
        rationale: "The vendor payment list and public meeting notice need underlying procurement records.",
        hypothesis: "County procurement vouchers or board minutes may link the March vendor payment to an approval record.",
        dependencyRefs: ["objective_procurement_001"]
      }],
      taskCandidates: [{
        taskId: "task_review_vendor_payments_001",
        summary: "Review the March vendor payment list alongside the county meeting notice.",
        priorityRationale: "Clarifies whether the meeting notice corresponds to the vendor payment.",
        linkedRefs: ["ev_planner_001", "gap_vendor_payment_records_001"],
        approvalRequirements: ["human-review"]
      }],
      claims: [{
        claimId: "claim_vendor_payment_001",
        statement: "The county file references a March vendor payment list and a public meeting notice.",
        passageId: "passage:ev_planner_001",
        quote: "vendor payment list dated March and a public meeting notice"
      }]
    });
    const groundedProvider: LiveMistral = {
      completions: [],
      adapter: {
        describe: () => inner.describe(),
        async invoke(request) {
          prompts.push(request.inputText ?? "");
          groundedProvider.completions.push(groundedReply);
          return {
            outputText: groundedReply,
            outputArtifactHash: hashText(groundedReply),
            usage: { inputUnits: 1, outputUnits: 1 }
          };
        }
      }
    };
    const groundedResult = await runLivePlanner(groundedProvider);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Corpus passages status: bound; bm25: \"ranked\"; passages: 1");
    expect(prompts[0]).toContain("\"passage:ev_planner_001\"");
    expect(prompts[0]).toContain(hashText(plannerPassage));
    expect(prompts[0]).toContain(plannerPassage);
    expect(prompts[0]).toContain("Corpus passages omitted: {\"budget\":0,\"governance\":0,\"outOfScope\":0,\"overLength\":0,\"secretRisk\":0}");
    expect(groundedResult.handoff.status).toBe("ready-for-review");
    expect(groundedResult.handoff.safeSummary).toContain("Corpus claims: 1 cited, 0 dropped");

    const emptyGapReply = JSON.stringify({
      planSummary: "Review the verified file.",
      objectiveRefs: ["objective_procurement_001"],
      gapIds: [],
      prioritizedGaps: [],
      taskCandidates: [],
      claims: [{
        claimId: "claim_vendor_payment_001",
        statement: "The county file references a March vendor payment list and a public meeting notice.",
        passageId: "passage:ev_planner_001",
        quote: "vendor payment list dated March and a public meeting notice"
      }]
    });
    const emptyGapProvider: LiveMistral = {
      completions: [],
      adapter: {
        describe: () => inner.describe(),
        async invoke() {
          emptyGapProvider.completions.push(emptyGapReply);
          return {
            outputText: emptyGapReply,
            outputArtifactHash: hashText(emptyGapReply),
            usage: { inputUnits: 1, outputUnits: 1 }
          };
        }
      }
    };
    const emptyGapResult = await runLivePlanner(emptyGapProvider);
    expect(emptyGapResult.handoff.status).toBe("failed");
    expect(emptyGapResult.handoff.failure?.code).toBe("investigation-planner-reference-binding-invalid");
  }, 120_000);
});

liveDescribe("live investigative workflows on synthetic corpora", () => {
  it("reads the Florida mailbox reply", async () => {
    console.log(`MISTRAL_MODEL ${liveModel}`);
    const provider = liveMistralProvider();
    const florida = await runLiveNegotiation(provider, "florida-mailbox");
    console.log(`FLORIDA_COMPLETION ${provider.completions[0] ?? ""}`);
    expect(["ready-for-review", "waiting-for-approval"]).toContain(florida.handoff.status);
    expectReplyMatchesSchema(provider, florida.handoff, "two-stage-header-log");
    expect(provider.completions[0] ?? "").not.toMatch(/5 U\.S\.C|OGIS/);
  }, 900_000);

  it("reads the federal ledger reply", async () => {
    console.log(`MISTRAL_MODEL ${liveModel}`);
    const provider = liveMistralProvider();
    const federal = await runLiveNegotiation(provider, "federal-ledger");
    console.log(`FEDERAL_COMPLETION ${provider.completions[0] ?? ""}`);
    expect(["ready-for-review", "waiting-for-approval"]).toContain(federal.handoff.status);
    expectReplyMatchesSchema(provider, federal.handoff, "native-trough");
    expect(provider.completions[0] ?? "").not.toMatch(/119\.|Chapter 119/);
  }, 900_000);

  it("reads the planner reply", async () => {
    console.log(`MISTRAL_MODEL ${liveModel}`);
    const provider = liveMistralProvider();
    const plannerResult = await runLivePlanner(provider);
    console.log(`PLANNER_COMPLETION ${provider.completions[0] ?? ""}`);
    expect(plannerResult.handoff.status).toBe("ready-for-review");
    const plannerChecked = validateProductionSpecialistProviderOutput({
      runType: "investigation-planner",
      value: JSON.parse(provider.completions[0] ?? "")
    });
    if (plannerChecked.runType !== "investigation-planner") throw new Error("planner reply did not match the v2 schema");
    expect(plannerChecked.value.planSummary.length).toBeGreaterThan(0);
    const fixtureNames = [
      plannerPassage,
      "The March payment list names a vendor and an amount.",
      "A meeting notice is dated the same month as the payment list.",
      "The notice and the payment list do not share a document title.",
      "The file is a county vendor payment list and a meeting notice."
    ];
    expect(plannerChecked.value.prioritizedGaps.some((gap) => {
      const hypothesis = gap.hypothesis ?? "";
      return hypothesis.length > 0 && fixtureNames.every((name) => hypothesis !== name);
    })).toBe(true);
  }, 900_000);
});

function expectReplyMatchesSchema(
  provider: LiveMistral,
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

async function runLiveNegotiation(provider: LiveMistral, kind: "florida-mailbox" | "federal-ledger") {
  const ledger = new InMemoryEventLedger();
  const runtime = createAgentRuntime({ ledger, actor, now, providers: [provider.adapter] });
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
  const transferEvidence = await appendLiveTransferEvidence(ledger, {
    evidenceId: "ev_fee_001",
    narrative: facts.narrative
  });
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
        safeSummary: `synthetic ${facts.jurisdiction.toLowerCase()} corpus for live review`,
        ...liveTransferPackBinding(transferEvidence, ["event:evt_prr_created_001"]),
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
    retainedRendererEnvelope: rendered,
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
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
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
    providerTransferApproval: await mistralTransferApproval({
      ledger,
      promptArtifact: rendered,
      taskId: "task_prr_001",
      runId: "run_prr_001",
      transferEvidence
    }),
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
  readonly initialSubject: string;
  readonly agencyName: string;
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
      initialSubject: "request for the mailbox export",
      agencyName: "example county",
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
    initialSubject: "request for the vendor ledger",
    agencyName: "example federal administration",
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
    packVersions: { core: "0.1.0", [facts.packName]: "0.1.0" }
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
        agencyKind: facts.packName === "florida-public-records" ? "county-department" : "federal-agency",
        agency: { name: facts.agencyName },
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
        subject: facts.initialSubject,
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
        from: { name: facts.agencyName },
        receivedAt: "2026-06-20T12:00:00.000Z",
        evidenceIds: ["ev_fee_001"]
      }
    }
  ] as KnowledgeEvent[];
}

async function runLivePlanner(provider: LiveMistral) {
  const ledger = new InMemoryEventLedger();
  const runtime = createAgentRuntime({ ledger, actor, now, providers: [provider.adapter] });
  await runtime.initializeDefaultIdentity({ workspaceId: "ws_investigation" });
  await runtime.createTask({
    taskId: "task_investigation_001",
    title: "Plan county vendor payment list investigation",
    requestedBy: "actor_investigator",
    priority: "normal"
  });
  await runtime.startRun({
    runId: "run_investigation_001",
    taskId: "task_investigation_001",
    runType: "investigation-planner",
    investigationId: "inv_scope_001",
    scope: { kind: "investigation", refs: ["inv_scope_001"] }
  });
  await appendAttemptBinding(ledger, { runId: "run_investigation_001" });
  const transferEvidence = await appendLiveTransferEvidence(ledger, {
    evidenceId: "ev_planner_001",
    narrative: plannerPassage,
    sourceLabel: "county-vendor-payment-list.txt"
  });
  const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-live-planner-")));
  await blobStore.put(Buffer.from(plannerPassage));
  const derivative = createSpecialistDerivativeArtifactStore(blobStore);
  const handoffStore = Object.freeze({ put: derivative.put, get: blobStore.get.bind(blobStore) });
  const contextPacks = createPlannerContextPacks((await ledger.readAll()).map((event) => event.id), transferEvidence);
  registerCorpusPassagesContextPack(contextPacks, {
    generatedAt: now(),
    querySeeds: {
      taskTitle: "Plan county vendor payment list investigation",
      evidenceLabels: { ev_planner_001: "county-vendor-payment-list.txt" }
    },
    source: {
      client: createFixtureHelixReadClient([{
        label: "Passage",
        row: {
          stableKey: "passage:ev_planner_001",
          _db: "ws_local_corpus",
          text: plannerPassage,
          evidenceId: "ev_planner_001",
          contentHash: transferEvidence.contentHash
        }
      }]),
      databaseName: "ws_local_corpus",
      readEvents: async () => await ledger.readAll()
    }
  });
  const input: RunInvestigationPlannerWorkflowInput = {
    ledger,
    actor,
    now,
    contextPacks,
    runtime,
    providerReadiness: liveReadiness(),
    runId: "run_investigation_001",
    taskId: "task_investigation_001",
    providerId,
    modelFamily: liveModel,
    credentialRef: { credentialRefId, providerId, kind: "api-key-bearer" },
    derivativeStore: handoffStore,
    handoffStore,
    investigationId: "inv_scope_001",
    scope: { kind: "investigation", refs: ["inv_scope_001"] }
  };
  const claim = (await ledger.readAll()).findLast((event): event is KnowledgeEventOf<"agent.task.orchestration.claimed"> =>
    event.type === "agent.task.orchestration.claimed" && event.payload.taskId === input.taskId
  );
  const highWaterEventId = (await ledger.readAll()).at(-1)?.id;
  if (claim === undefined || highWaterEventId === undefined) throw new Error("planner attempt missing");
  const mountedPrompt = await mountedPlannerPromptReadback(input);
  return await runInvestigationPlannerWorkflow({
    ...input,
    promptArtifact: mountedPrompt.rendered,
    providerTransferApproval: await mistralTransferApproval({
      ledger,
      promptArtifact: mountedPrompt.rendered,
      taskId: "task_investigation_001",
      runId: "run_investigation_001",
      transferEvidence
    }),
    mountedPromptReadbackWitness: mountedPrompt.witness,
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

async function mountedPlannerPromptReadback(input: RunInvestigationPlannerWorkflowInput) {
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
  return { rendered, witness: readback.witness };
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

function createPlannerContextPacks(sourceEventIds: readonly string[], transferEvidence: LiveTransferEvidence) {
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
        payload: plannerContextPayload(contextPackId, transferEvidence.contentHash),
        safeSummary: `${contextPackId} is safe for planning.`,
        ...liveTransferPackBinding(transferEvidence, ["event:evt_context_001"]),
        sourceEventIds: [...new Set([...sourceEventIds, transferEvidence.evidenceEventId, transferEvidence.linkEventId])],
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

function plannerContextPayload(contextPackId: string, contentHash: `sha256:${string}`): AgentContextPackJsonValue {
  switch (contextPackId) {
    case "accepted-graph-projection.v1": return { items: { assertions: [{ assertionId: "assertion_planner_001", evidenceId: "ev_planner_001", evidenceContentHash: contentHash, proposedByEventId: "evt_planner_context_001", acceptedByEventId: "evt_planner_context_001", sourceEventIds: ["evt_planner_context_001"], rowHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111", safeStatement: "The March payment list names a vendor and an amount." }], entities: [{ entityId: "objective_procurement_001" }], relationships: [] } };
    case "evidence-summary.v1": return { items: [{ evidenceId: "ev_planner_001", ingestionEventId: "evt_planner_context_001", contentHash, occurrenceIds: ["occurrence_planner_001"], safeNarrative: plannerPassage }] };
    case "timeline-draft-summary.v1": return { items: [{ itemId: "timeline_procurement_001", summary: "A meeting notice is dated the same month as the payment list." }], omissions: [] };
    case "contradiction-candidate-summary.v1": return { items: [{ candidateId: "contradiction_procurement_001", rationale: "The notice and the payment list do not share a document title." }], omissions: [] };
    case "governance-locks.v1": return { items: { activeLocks: [], governanceRestrictions: [{ restrictionId: "restriction_planner_001", restrictionKind: "review", affectedRef: "inv_scope_001", sourceEventIds: ["evt_planner_context_001"], projectionProvenanceRefs: ["evt_planner_context_001"], policyVersion: "v1", safeReasonCode: "review-required" }] } };
    case "agent-memory-summary.v1": return { memory: { activeMemory: [{ memoryId: "memory_planner_001", scope: "investigation", memoryKind: "summary", summary: "The file is a county vendor payment list and a meeting notice.", confidence: 1, sourceEventIds: ["evt_planner_context_001"], artifactHashes: [] }], aggregateCounts: { active: 1 }, sourceEventIds: ["evt_planner_context_001"], artifactHashes: [] } };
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
    cards: [liveReadinessCard()],
    diagnostics: []
  };
}

function liveReadinessCard(): ProviderSetupCard {
  return {
    providerId,
    label: "Mistral",
    backendKind: "mistral-api",
    capabilitySummary: ["text", liveModel],
    credentialKindSummary: ["api-key-bearer"],
    state: "requires-byte-transfer-approval",
    requiredApprovalClass: "provider-byte-transfer",
    credentialHealth: "local-binding-healthy",
    dataHandlingPosture: "remote-prompt-byte-transfer-gated",
    credentialRefId,
    safeActionIds: ["action_request_provider_byte_transfer_approval"]
  };
}

function hashText(text: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

interface LiveTransferEvidence {
  readonly evidenceId: string;
  readonly evidenceEventId: string;
  readonly linkEventId: string;
  readonly contentHash: `sha256:${string}`;
  readonly byteCount: number;
}

function liveTransferPackBinding(evidence: LiveTransferEvidence, provenanceRefs: readonly string[]) {
  return {
    provenanceRefs: [...provenanceRefs, evidence.evidenceId, evidence.evidenceEventId, evidence.contentHash],
    sourceEventIds: [evidence.evidenceEventId, evidence.linkEventId],
    artifactHashes: [evidence.contentHash]
  };
}

async function appendLiveTransferEvidence(ledger: InMemoryEventLedger, input: {
  readonly evidenceId: string;
  readonly narrative: string;
  readonly sourceLabel?: string;
}): Promise<LiveTransferEvidence> {
  const contentHash = hashText(input.narrative);
  const byteCount = Buffer.byteLength(input.narrative);
  const evidenceEvent = await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: {
      actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" },
      occurredAt: now(),
      correlationId: `corr_${input.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      evidenceId: input.evidenceId,
      source: { kind: "file", label: input.sourceLabel ?? "live-transfer.txt" },
      contentHash,
      mediaType: "text/plain",
      sizeBytes: byteCount
    }
  });
  const linkEvent = await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_evidence_link_src_live_transfer_${input.evidenceId}`,
    context: {
      actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" },
      occurredAt: now(),
      causationId: evidenceEvent.id,
      correlationId: `corr_imp_${input.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      evidenceId: input.evidenceId,
      importBatchId: "imp_live_transfer",
      sourceCollectionId: "src_live_transfer",
      contentHash,
      occurrenceIds: ["occ_live_transfer_001"]
    }
  });
  return {
    evidenceId: input.evidenceId,
    evidenceEventId: evidenceEvent.id,
    linkEventId: linkEvent.id,
    contentHash,
    byteCount
  };
}

async function mistralTransferApproval(input: {
  readonly ledger: InMemoryEventLedger;
  readonly promptArtifact: ReturnType<typeof renderProductionSpecialistPrompt>;
  readonly taskId: string;
  readonly runId: string;
  readonly transferEvidence: LiveTransferEvidence;
}) {
  const providerCapability = createProviderCapabilityDescriptor({
    providerId,
    label: "Mistral",
    adapterVersion: "byok-model-turn.v1",
    backendKind: "mistral-api",
    modelFamilies: [liveModel],
    modalities: ["text"],
    toolSupport: "none",
    structuredOutputSupport: "unsupported",
    contextLimits: { maxInputTokens: 32768, maxOutputTokens: 32768 },
    credentialRequirements: [{ credentialKind: "api-key-bearer", required: true }],
    dataHandlingNotes: "Approved conversation text is sent to this remote model.",
    costPolicy: "metered-api",
    workspaceScopes: ["workspace"],
    approvalProfile: "remote-byte-transfer-gated",
    diagnosticContract: ["requires-byte-transfer-approval"],
    fakeSupport: false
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
  const card = liveReadinessCard();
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
    evidenceBindings: [{
      evidenceId: input.transferEvidence.evidenceId,
      evidenceEventId: input.transferEvidence.evidenceEventId,
      linkEventId: input.transferEvidence.linkEventId,
      contentHash: input.transferEvidence.contentHash,
      byteCount: input.transferEvidence.byteCount,
      mediaType: "text/plain"
    }],
    approvedProviderCapability: providerCapability,
    approvedProviderReadiness: card,
    approvedPromptArtifact: promptArtifactAuditMetadata(input.promptArtifact),
    excerptPolicy: "send-full-technically-eligible",
    providerRegistry: { require: () => providerCapability },
    readProviderReadiness: async () => liveReadiness(),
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
    rationale: "Approve provider byte transfer for the live specialist prompt."
  });
  return { currentPreviewInput, approvedPreviewHash };
}
