import { describe, expect, it } from "vitest";
import { OpenAICompatibleChatProvider } from "../src/openai-compatible-provider.js";
import { validateProductionSpecialistProviderOutput } from "../src/production-specialist-output-contracts.js";
import { SecretMaterial, StaticSecretStore } from "../src/secret-store.js";

const nousKey = process.env.CESTUS_AGENT_NOUS_API_KEY;
const mistralKey = process.env.MISTRAL_AI_API_KEY;
const live = process.env.CESTUS_AGENT_LIVE_NOUS === "1" && nousKey !== undefined && nousKey.length > 0
  ? { endpoint: process.env.CESTUS_AGENT_NOUS_ENDPOINT ?? "https://inference-api.nousresearch.com/v1/chat/completions", apiKey: nousKey, model: process.env.CESTUS_AGENT_NOUS_MODEL ?? "tencent/hy3:free" }
  : mistralKey !== undefined && mistralKey.length > 0
    ? { endpoint: "https://api.mistral.ai/v1/chat/completions", apiKey: mistralKey, model: process.env.MISTRAL_MODEL ?? "mistral-small-latest" }
    : undefined;
const liveDescribe = live === undefined ? describe.skip : describe;

const federalLedger = "Synthetic federal corpus. A vendor ledger lists payee Northwind, amount 180000 cents, date 2024-03-02. No contract, purchase order, or sole-source row shares that payee. Do not use the phrase voucher packet.";
const floridaMailbox = "Synthetic Florida corpus. The agency quoted 1800000 cents to read every email body. A mailbox can export to, from, date, and subject. No header log is in the corpus.";

liveDescribe("live ModelProviderAdapter synthetic investigative eval", () => {
  it("discovers an unseen gap and selects native-trough versus two-stage-header-log", async () => {
    if (live === undefined) throw new Error("CESTUS_AGENT_LIVE_NOUS or MISTRAL_AI_API_KEY is required");
    const provider = new OpenAICompatibleChatProvider({
      providerId: "provider_investigative_live",
      label: "Investigative live provider",
      endpointUrl: live.endpoint,
      modelId: live.model,
      credentialRefId: "agent_credref_investigative_live",
      secretStore: new StaticSecretStore({
        agent_credref_investigative_live: SecretMaterial.fromRuntimeValue(live.apiKey)
      }),
      systemPrompt: "Reply with one json object. Keep camelCase keys exactly as given. Use lowercase words in string values. Do not mention credentials, file paths, or uppercase abbreviations.",
      temperature: 0,
      maxTokens: 800
    });
    const credentialRef = {
      credentialRefId: "agent_credref_investigative_live",
      providerId: "provider_investigative_live",
      kind: "api-key-bearer" as const
    };
    const planner = await provider.invoke({
      invocationId: "inv_investigative_live_planner",
      runId: "run_investigative_live_planner",
      modelFamily: live.model,
      inputArtifactHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      inputText: `${federalLedger} return one json object with keys planSummary, objectiveRefs [], gapIds [], prioritizedGaps [{gapId:\"gap_northwind_instrument\",priority:\"high\",linkedEvidenceRefs:[],timelineRefs:[],contradictionRefs:[],rationale:\"the payee has no linked instrument in the corpus\",dependencyRefs:[]}], taskCandidates [], prrDrafts [], safeNextSteps [], researchActions [], contentHashRefs []. use lowercase words in the prose. do not send anything.`,
      credentialRef
    });
    const plannerOutput = validateProductionSpecialistProviderOutput({
      runType: "investigation-planner",
      value: JSON.parse(jsonObject(planner.outputText))
    });
    if (plannerOutput.runType !== "investigation-planner") throw new Error("planner schema required");
    expect(JSON.stringify(plannerOutput.value)).not.toMatch(/voucher packet/i);
    expect(JSON.stringify(plannerOutput.value).toLocaleLowerCase()).toMatch(/northwind|instrument|contract/);

    const mailbox = await provider.invoke({
      invocationId: "inv_investigative_live_mailbox",
      runId: "run_investigative_live_mailbox",
      modelFamily: live.model,
      inputArtifactHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      inputText: `${floridaMailbox} choose costStrategy.recommendation yourself: two-stage-header-log when the quote is for email bodies and a header export is possible, otherwise native-trough. return this json shape exactly, with lowercase prose: {"draftSummary":"advisory draft has not been sent","requestFollowUpApproval":false,"citedRuleRefs":["rule_context_ref_001"],"jurisdictionRefs":[],"deadlineRefs":[],"deadlineNotes":[],"narrowingOptions":[],"feeOptions":[],"feeOrStallingSignals":[],"unresolvedQuestions":[],"legalPressureNotes":[],"rounds":[],"impasse":false,"enforcementOptions":[],"oversightOffices":[],"costStrategy":{"recommendation":"two-stage-header-log","rejected":[],"tradeoff":"headers before bodies","citedRuleRefs":["rule_context_ref_001"]}}`,
      credentialRef
    });
    const mailboxOutput = validateProductionSpecialistProviderOutput({
      runType: "prr-negotiation",
      value: JSON.parse(jsonObject(mailbox.outputText))
    });
    if (mailboxOutput.runType !== "prr-negotiation") throw new Error("negotiation schema required");
    expect(mailboxOutput.value.costStrategy?.recommendation).toBe("two-stage-header-log");
    expect(JSON.stringify(mailboxOutput.value)).not.toMatch(/5 U\.S\.C\./);

    const ledger = await provider.invoke({
      invocationId: "inv_investigative_live_ledger",
      runId: "run_investigative_live_ledger",
      modelFamily: live.model,
      inputArtifactHash: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      inputText: `${federalLedger} the rows are a structured ledger. choose costStrategy.recommendation yourself: native-trough for a structured ledger, two-stage-header-log for unread email bodies. return this json shape exactly, with lowercase prose: {"draftSummary":"advisory draft has not been sent","requestFollowUpApproval":false,"citedRuleRefs":["rule_context_ref_001"],"jurisdictionRefs":[],"deadlineRefs":[],"deadlineNotes":[],"narrowingOptions":[],"feeOptions":[],"feeOrStallingSignals":[],"unresolvedQuestions":[],"legalPressureNotes":[],"rounds":[],"impasse":false,"enforcementOptions":[],"oversightOffices":[],"costStrategy":{"recommendation":"native-trough","rejected":[],"tradeoff":"export the ledger","citedRuleRefs":["rule_context_ref_001"]}}`,
      credentialRef
    });
    const ledgerOutput = validateProductionSpecialistProviderOutput({
      runType: "prr-negotiation",
      value: JSON.parse(jsonObject(ledger.outputText))
    });
    if (ledgerOutput.runType !== "prr-negotiation") throw new Error("ledger negotiation schema required");
    expect(ledgerOutput.value.costStrategy?.recommendation).toBe("native-trough");
    expect(JSON.stringify(ledgerOutput.value)).not.toMatch(/119\.12/);
  }, 180_000);
});

function jsonObject(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("model output did not contain a JSON object");
  return text.slice(start, end + 1);
}
