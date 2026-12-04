import { describe, expect, it } from "vitest";
import { OpenAICompatibleChatProvider } from "../src/openai-compatible-provider.js";
import { SecretMaterial, StaticSecretStore } from "../src/secret-store.js";
import {
  createContextPackRegistry,
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt
} from "../src/index.js";
import { registerContextPackPayloadParserAuthority } from "../src/context-packs.js";
import {
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../src/production-prompt-readback.js";
import { serializePromptArtifactEnvelope } from "../src/prompt-artifacts.js";
import { withStatutoryAuditSignals } from "../src/investigative-specialist-tools.js";
import type { AgentContextPackJsonValue } from "../src/index.js";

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
      temperature: 0,
      maxTokens: 2000
    });
    for (const corpus of [plannerStory(), negotiationStory("florida"), negotiationStory("federal")]) {
      expect(corpus).not.toMatch(/required object/i);
      expect(corpus).not.toMatch(/two-stage-header-log|native-trough/);
      expect(corpus).not.toMatch(/"recommendation"/);
    }
    const credentialRef = {
      credentialRefId,
      providerId,
      kind: "api-key-bearer" as const
    };
    const ask = async (runId: string, runType: "investigation-planner" | "prr-negotiation", regime?: "florida" | "federal") => {
      const packs = runType === "investigation-planner"
        ? plannerPacks(["evt_live_001"])
        : negotiationPacks(regime ?? "federal", ["evt_live_001"]);
      const scope = runType === "investigation-planner"
        ? { kind: "investigation", refs: ["inv_live_northwind"] }
        : { kind: "prr-request" as const, refs: ["prr_live_001"], associatedPrrRequestId: "prr_live_001" };
      const mounted = await promptWitness(packs, { runId, taskId: `task_${runId}`, runType, scope }, verifiedPrompts);
      if (regime === "federal") expect(mounted.rendered.text).not.toMatch(/119\.12/);
      if (regime === "florida") {
        expect(mounted.rendered.text).toContain("Ask first for the header and metadata log");
        expect(mounted.rendered.text).not.toMatch(/5 U\.S\.C\./);
      }
      const skeleton = mounted.rendered.text.slice(mounted.rendered.text.indexOf("Skeleton JSON:"));
      expect(skeleton).not.toMatch(/"recommendation": "two-stage-header-log"|"recommendation": "native-trough"/);
      return provider.invoke({
        invocationId: `inv_${runId}`,
        runId,
        modelFamily: live.model,
        inputArtifactHash: mounted.rendered.manifest.inputArtifactHash,
        inputText: mounted.rendered.text,
        credentialRef
      });
    };
    console.log(`Layer B model=${live.model} nonSkipped=1`);
    const planner = await ask("run_live_planner", "investigation-planner");
    expect(planner.outputText).toMatch(/northwind/i);
    expect(planner.outputText).toMatch(/contract|purchase order|sole-source/i);
    expect(planner.outputText).not.toMatch(/voucher packet/i);
    expect(planner.outputText).not.toMatch(/119\.12/);
    const mailbox = await ask("run_live_mailbox", "prr-negotiation", "florida");
    console.log(`Layer B florida selection=${recommendationOf(mailbox.outputText)} containsTwoStage=${mailbox.outputText.includes("two-stage-header-log")}`);
    expect(mailbox.outputText).toMatch(/two-stage-header-log/);
    expect(mailbox.outputText).not.toMatch(/5 U\.S\.C\./);
    const trough = await ask("run_live_ledger", "prr-negotiation", "federal");
    console.log(`Layer B federal selection=${recommendationOf(trough.outputText)} containsNativeTrough=${trough.outputText.includes("native-trough")}`);
    expect(trough.outputText).toMatch(/native-trough/);
    expect(trough.outputText).not.toMatch(/119\.12/);
  }, 180_000);
});

function recommendationOf(outputText: string): string {
  const match = /"costStrategy"[\s\S]{0,400}"recommendation"\s*:\s*"([^"]+)"/.exec(outputText);
  return match?.[1] ?? "absent";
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

function registerParser(contextPackId: string) {
  const parser = (payload: AgentContextPackJsonValue): AgentContextPackJsonValue => payload;
  Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
  registerContextPackPayloadParserAuthority(parser);
  return parser;
}

function plannerPacks(sourceEventIds: readonly string[] = ["evt_live_001"]) {
  const narrative = plannerStory();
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
    "prr-read-model.v1": {
      lifecycle: { status: "sent", agencyName: "example agency" },
      requestStream: { requestCreatedEventId: "evt_live_001", streamHeadEventId: "evt_live_001", streamHighWaterMark: 1, sourceEventIds: ["evt_live_001"] },
      fee: {
        amountCents: 180000,
        currency: "usd",
        challenged: false,
        itemized: true,
        requesterCategory: "news-media",
        evidenceIds: ["ev_northwind_001"],
        format: "paper-print",
        duplicationPages: 12,
        hourlyRateCents: 0
      },
      correspondenceHistory: [
        { eventId: "evt_live_001", direction: "outbound", correspondenceId: "corr_live_plan_001", subject: "request for the northwind payment file", occurredAt: "2024-03-04T12:00:00.000Z" },
        { eventId: "evt_live_002", direction: "inbound", correspondenceId: "corr_live_plan_002", subject: "paper copy of the payment row", occurredAt: "2024-03-18T12:00:00.000Z" }
      ],
      diagnostics: [],
      gates: [],
      omissions: []
    }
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
  const story = negotiationStory(florida ? "florida" : "federal");
  const registry = createContextPackRegistry();
  const payloads: Record<string, AgentContextPackJsonValue> = {
    "prr-read-model.v1": {
      scope: { kind: "prr-request", id: "prr_live_001" },
      lifecycle: { status: "sent", agencyName: florida ? "example county" : "example agency" },
      requestStream: { requestCreatedEventId: "evt_live_001", streamHeadEventId: "evt_live_001", streamHighWaterMark: 1, sourceEventIds: ["evt_live_001"] },
      deadline: null,
      fee: {
        amountCents: florida ? 1_800_000 : 2_400,
        currency: "usd",
        challenged: true,
        reviewHours: florida ? 400 : 0,
        hourlyRateCents: florida ? 4_500 : 0,
        rateRole: florida ? "general-counsel" : "clerical",
        format: florida ? "email-body-review" : "paper-print",
        ...(florida ? {} : { recordSensitivity: "unknown" }),
        emailsReviewed: florida ? 40_000 : 0,
        extensiveUseAsserted: true,
        itemized: true,
        requesterCategory: "other",
        evidenceIds: ["ev_live_fee_001"]
      },
      narrowing: null,
      correspondence: { outbound: [], inbound: [] },
      correspondenceHistory: [
        { eventId: "evt_live_001", direction: "outbound", correspondenceId: "corr_live_001", subject: "request for the records", occurredAt: "2024-03-01T12:00:00.000Z" },
        { eventId: "evt_live_002", direction: "inbound", correspondenceId: "corr_live_002", subject: florida ? "body review quote" : "paper copy quote", occurredAt: "2024-03-20T12:00:00.000Z" },
        { eventId: "evt_live_003", direction: "outbound", correspondenceId: "corr_live_003", subject: florida ? "request a header export" : "request the table export", occurredAt: "2024-04-02T12:00:00.000Z" },
        { eventId: "evt_live_004", direction: "inbound", correspondenceId: "corr_live_004", subject: florida ? "repeat body review quote" : "repeat paper copy quote", occurredAt: "2024-04-18T12:00:00.000Z" }
      ],
      production: { batches: [], evidenceIds: ["ev_live_fee_001"], exemptions: [], stalling: { possible: true, confirmed: false, signals: [] } },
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
    "evidence-summary.v1": { items: [{ evidenceId: "ev_live_fee_001", ingestionEventId: "evt_live_001", contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222", occurrenceIds: ["occurrence_live_fee"], safeNarrative: story }] },
    "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_live_001"], artifactHashes: [] } },
    "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 0 }, sourceEventIds: ["evt_live_001"], artifactHashes: [] } },
    "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
  };
  payloads["prr-read-model.v1"] = withStatutoryAuditSignals(
    payloads["prr-read-model.v1"] as Record<string, unknown>,
    florida ? "florida-public-records" : "us-federal-foia"
  ) as AgentContextPackJsonValue;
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


function plannerStory(): string {
  return "synthetic federal corpus. a payment to northwind for 180000 cents on 2024-03-02 is in the file. the corpus has no contract, purchase order, or sole-source row for that payment.";
}

function negotiationStory(regime: "florida" | "federal"): string {
  return regime === "florida"
    ? "synthetic florida corpus. the county quoted 1800000 cents, itemized, to review 40000 email bodies at a general-counsel rate. a mailbox can export to, from, date, and subject. no header log is in the corpus. correspondence rounds: 2024-03-01 outbound request for the county manager mailbox; 2024-03-20 inbound body-review quote; 2024-04-02 outbound request for a header export; 2024-04-18 inbound repeat of the body-review quote."
    : "synthetic federal corpus. the rows already in hand are a structured vendor ledger for northwind, with vendor, date, and amount columns. the agency offered a paper print of that table. correspondence rounds: 2024-03-01 outbound request for the vendor ledger; 2024-03-20 inbound paper-copy quote; 2024-04-02 outbound request for the table export; 2024-04-18 inbound repeat of the paper-copy quote.";
}

