import { createHash } from "node:crypto";
import type { ResidentBoundedAgentLoop } from "./bounded-agent-loop.js";
import { parseModelTurnResult, validateModelTurnRequest, type ModelTurnProvider, type ModelTurnRequest, type ModelTurnResult } from "./model-turn.js";
import { ProviderInvocationError } from "./provider.js";
import {
  sourcedOntologyModelTurnHash,
  type prepareSourcedInvestigationOntologyActions
} from "./sourced-investigation-ontology-gateway.js";

export const residentPlanChoiceSafetyCap = 500;

export function assertResidentPlanChoices(ids: readonly string[]): void {
  if (
    ids.length < 1 ||
    ids.length > residentPlanChoiceSafetyCap ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !/^[a-zA-Z0-9_-]{1,64}$/.test(id))
  ) {
    throw new Error("Invalid resident plan choices.");
  }
}

const proposePlan = Object.freeze({
  name: "propose_resident_plan",
  description: "Choose one of the listed resident actions by its ID. Cestus validates and authorizes any resulting action.",
  parametersJson: '{"type":"object","properties":{"candidateId":{"type":"string"}},"required":["candidateId"],"additionalProperties":false}'
});

type ResidentPlanTurn = Omit<ModelTurnRequest, "tools" | "beforeTransfer" | "inputArtifactHash">;

export async function selectModelDrivenSourcedInvestigationGraphTarget(input: {
  readonly provider: ModelTurnProvider;
  readonly request: ResidentPlanTurn;
  readonly gateway: Awaited<ReturnType<typeof prepareSourcedInvestigationOntologyActions>>;
  readonly authorizeTransfer: (turn: Readonly<Omit<ModelTurnRequest, "beforeTransfer">>) => Promise<void>;
  readonly recordTurn: (
    turn: ModelTurnResult,
    outputArtifactHash: `sha256:${string}`
  ) => Promise<string>;
}) {
  const approved = structuredClone({
    messages: [
      ...input.request.messages,
      { role: "user" as const, content: JSON.stringify(input.gateway.choices) }
    ],
    tools: [input.gateway.tool]
  });
  const request = {
    ...input.request,
    ...approved,
    inputArtifactHash: hash(JSON.stringify(approved))
  };
  const { signal: _signal, ...transfer } = request;
  const authorize = async () => { await input.authorizeTransfer(structuredClone(transfer)); };
  const checked = { ...request, beforeTransfer: authorize };
  validateModelTurnRequest(checked);
  await authorize();
  input.request.signal?.throwIfAborted();
  const turn = parseModelTurnResult(await input.provider.invokeTurn(checked), checked);
  input.request.signal?.throwIfAborted();
  const completedEventId = await input.recordTurn(turn, sourcedOntologyModelTurnHash(turn));
  if (turn.message.toolCalls.length === 0) return { status: "needs-input" as const, turn };
  input.request.signal?.throwIfAborted();
  const target = await input.gateway.select({ turn, invocationId: request.invocationId, completedEventId });
  return { status: "review-target" as const, turn, target };
}

export async function advanceModelDrivenResidentPlan(input: {
  readonly provider: ModelTurnProvider;
  readonly loop: Pick<ResidentBoundedAgentLoop, "advance">;
  readonly request: ResidentPlanTurn;
  readonly choices: readonly { readonly id: string; readonly description: string; readonly candidate: unknown }[];
  readonly authorizeTransfer: (turn: Readonly<Omit<ModelTurnRequest, "beforeTransfer">>) => Promise<void>;
}): Promise<
  | { readonly status: "needs-input"; readonly first: ModelTurnResult }
  | { readonly status: "waiting"; readonly first: ModelTurnResult; readonly gateway: unknown }
  | { readonly status: "completed"; readonly first: ModelTurnResult; readonly gateway: unknown; readonly followUp: ModelTurnResult }
> {
  const choices = new Map(input.choices.map(choice => [choice.id, choice]));
  assertResidentPlanChoices(input.choices.map(choice => choice.id));
  if (choices.size !== input.choices.length) throw new Error("Invalid resident plan choices.");
  const messages: ModelTurnRequest["messages"] = [
    ...input.request.messages,
    { role: "user", content: JSON.stringify(input.choices.map(({ id, description }) => ({ id, description }))) }
  ];
  const first = await invoke(input.request.invocationId, messages);
  const calls = first.message.toolCalls;
  if (calls.length === 0) return { status: "needs-input", first };
  if (calls.length !== 1 || calls[0]?.name !== proposePlan.name) throw new ProviderInvocationError("invalid-response");
  const args = JSON.parse(calls[0].argumentsJson) as Record<string, unknown>;
  const choice = Object.keys(args).length === 1 && typeof args.candidateId === "string" ? choices.get(args.candidateId) : undefined;
  if (!choice) throw new ProviderInvocationError("invalid-response");
  input.request.signal?.throwIfAborted();
  const gateway = await input.loop.advance(choice.candidate);
  const receipt = completedGatewayReceipt(gateway);
  if (!receipt) return { status: "waiting", first, gateway };

  const followUp = await invoke(`inv_followup_${hash(input.request.invocationId).slice(7, 39)}`, [
    ...messages, first.message, { role: "tool", callId: calls[0].id, content: JSON.stringify(receipt) }
  ]);
  return { status: "completed", first, gateway, followUp };

  async function invoke(invocationId: string, messages: ModelTurnRequest["messages"]): Promise<ModelTurnResult> {
    const tools = [proposePlan];
    const approved = structuredClone({ messages, tools });
    const request = {
      ...input.request,
      invocationId,
      messages: approved.messages,
      tools: approved.tools,
      inputArtifactHash: hash(JSON.stringify(approved))
    };
    const { signal: _signal, ...transfer } = request;
    const checked = {
      ...request,
      beforeTransfer: async () => { await input.authorizeTransfer(structuredClone(transfer)); }
    };
    validateModelTurnRequest(checked);
    return parseModelTurnResult(await input.provider.invokeTurn(checked), checked);
  }
}

function completedGatewayReceipt(value: unknown) {
  if (value === null || typeof value !== "object" || !("type" in value) || value.type !== "agent.resident-loop.result.recorded.v2" ||
    !("payload" in value) || value.payload === null || typeof value.payload !== "object") return undefined;
  const payload = value.payload;
  if (!("outcome" in payload) || payload.outcome !== "completed" || !("resultHash" in payload) ||
    typeof payload.resultHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(payload.resultHash)) return undefined;
  return { type: value.type, outcome: payload.outcome, resultHash: payload.resultHash };
}

function hash(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
