import { createHash } from "node:crypto";
import { z } from "zod";
import { maxModelTurnBytes, parseModelTurnResult, validateModelTurnRequest, type ModelToolCall, type ModelTurnProvider, type ModelTurnRequest, type ModelTurnResult } from "./model-turn.js";
import { readBoundedResponse } from "./openai-compatible-provider.js";
import { ProviderInvocationError, providerDescriptorSchema, type ModelInvocationRequest, type ModelInvocationResult, type ProviderDescriptor } from "./provider.js";
import type { SecretStore } from "./secret-store.js";

export const byokModelProviders = Object.freeze({
  openai: { label: "OpenAI", endpoint: "https://api.openai.com/v1/chat/completions", kind: "openai-api" },
  anthropic: { label: "Anthropic", endpoint: "https://api.anthropic.com/v1/messages", kind: "anthropic-api" },
  google: { label: "Google Gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", kind: "openai-compatible-api" },
  mistral: { label: "Mistral", endpoint: "https://api.mistral.ai/v1/chat/completions", kind: "mistral-api" },
  openrouter: { label: "OpenRouter", endpoint: "https://openrouter.ai/api/v1/chat/completions", kind: "openai-compatible-api" },
  fireworks: { label: "Fireworks", endpoint: "https://api.fireworks.ai/inference/v1/chat/completions", kind: "openai-compatible-api" },
  baseten: { label: "Baseten", endpoint: "https://inference.baseten.co/v1/chat/completions", kind: "openai-compatible-api" },
  nebius: { label: "Nebius", endpoint: "https://api.tokenfactory.nebius.com/v1/chat/completions", kind: "openai-compatible-api" },
  nous_portal: { label: "Nous Portal", endpoint: "https://inference-api.nousresearch.com/v1/chat/completions", kind: "openai-compatible-api" }
} as const);
for (const profile of Object.values(byokModelProviders)) Object.freeze(profile);

export type ByokModelProviderName = keyof typeof byokModelProviders;

export interface ByokModelProviderOptions {
  readonly provider: ByokModelProviderName;
  readonly model: string;
  readonly secretStore: SecretStore;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const rejectedStatuses = new Set([400, 401, 403, 404, 405, 406, 410, 413, 415, 422, 429]);

/** Chat-completions output cap. Reasoning tokens count against this shared budget. */
export const sharedChatOutputTokenBudget = 32_768;
export const maxReasoningChatOutputTokenBudget = 65_536;
/** Turn cap when the request does not ask for high or max reasoning. */
export const standardChatTurnTimeoutMs = 120_000;
/**
 * Finite turn cap for high and max reasoning.
 * A 120s cap scored legitimate mistral-large-4 high-reasoning turns as transport failures.
 */
export const highReasoningChatTurnTimeoutMs = 600_000;
const chatResponse = z.object({
  choices: z.array(z.object({
    finish_reason: z.enum(["stop", "tool_calls", "function_call"]).optional(),
    message: z.object({
      content: z.union([z.string(), z.array(z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({ type: z.literal("thinking") })
      ]))]).nullish(),
      tool_calls: z.array(z.object({
        type: z.literal("function"),
        id: z.string(),
        function: z.object({ name: z.string(), arguments: z.string() }),
        extra_content: z.object({ google: z.object({ thought_signature: z.string().optional() }).optional() }).optional()
      })).nullish()
    })
  })).length(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative()
  }).nullish()
});
const anthropicResponse = z.object({
  stop_reason: z.enum(["end_turn", "tool_use", "stop_sequence"]),
  content: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.json()) })
  ])),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() })
});

export function createByokModelProvider(options: ByokModelProviderOptions): ModelTurnProvider {
  const { provider, model, secretStore, fetch: fetchImpl = fetch } = options;
  if (!Object.hasOwn(byokModelProviders, provider)) throw new Error("Model provider is not supported.");
  const selected = byokModelProviders[provider];
  const credentialKind = provider === "anthropic" ? "api-key-header" : "api-key-bearer";
  const credentialRefId = `agent_credref_${provider}`;
  const descriptor: ProviderDescriptor = providerDescriptorSchema.parse({
    providerId: `provider_${provider}`,
    label: selected.label,
    endpointKind: selected.kind,
    adapterVersion: "byok-model-turn.v1",
    modelFamilies: [model],
    credentialKinds: [credentialKind],
    supportsToolCalling: true,
    supportsStructuredOutput: false,
    safeDataNotes: "Approved conversation text is sent to this remote model."
  });

  function turnRequestBody(request: ModelTurnRequest): string {
    return JSON.stringify(provider === "anthropic" ? anthropicBody(request) : chatBody(provider, request));
  }

  function invocationTurn(request: ModelInvocationRequest): ModelTurnRequest {
    if (request.inputText === undefined) throw new Error("Model input text is required.");
    return { ...request, messages: [{ role: "user", content: request.inputText }], tools: [] };
  }

  async function invokeTurn(request: ModelTurnRequest): Promise<ModelTurnResult> {
    validateModelTurnRequest(request);
    if (request.modelFamily !== model || request.credentialRef.providerId !== descriptor.providerId ||
      request.credentialRef.credentialRefId !== credentialRefId || request.credentialRef.kind !== credentialKind ||
      request.beforeTransfer === undefined) {
      throw new Error("Model turn provider binding or transfer check is missing or invalid.");
    }
    const body = turnRequestBody(request);
    if (request.requestBody !== undefined && request.requestBody !== body) {
      throw new Error("Model request body changed after it was recorded.");
    }
    if (Buffer.byteLength(body) > maxModelTurnBytes) throw new Error("Model turn request is too large.");
    const timeout = AbortSignal.timeout(provider === "anthropic"
      ? standardChatTurnTimeoutMs
      : chatTurnTimeoutMs(chatOutputWire(provider, request.modelFamily)));
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const secret = await secretStore.resolve(credentialRefId);
    if (secret === undefined) throw new Error("Credential binding is missing.");
    await request.beforeTransfer();
    signal.throwIfAborted();

    let response: Response;
    try {
      response = await fetchImpl(selected.endpoint, {
        method: "POST", redirect: "error", body, signal,
        headers: {
          "content-type": "application/json",
          ...(provider === "anthropic"
            ? { "x-api-key": secret.exposeForProviderAdapter(), "anthropic-version": "2023-06-01" }
            : { authorization: `Bearer ${secret.exposeForProviderAdapter()}` })
        }
      });
    } catch {
      throw new ProviderInvocationError("completion-unknown");
    }
    if (response.status !== 200) {
      if (provider === "mistral") console.warn("[cestus] Mistral response rejected", { httpStatus: response.status });
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderInvocationError(rejectedStatuses.has(response.status) ? "rejected" : "completion-unknown");
    }
    let payload: unknown;
    try {
      payload = await readBoundedResponse(response, maxModelTurnBytes);
    } catch (error) {
      throw new ProviderInvocationError(error instanceof SyntaxError ? "invalid-response" : "completion-unknown");
    }
    try {
      return parseModelTurnResult(provider === "anthropic" ? fromAnthropic(payload) : fromChat(provider, payload), request);
    } catch (error) {
      if (provider === "mistral" && error instanceof ProviderInvocationError && error.outcome === "invalid-response") {
        const shape = mistralResponseShape(payload);
        console.warn("[cestus] Mistral response rejected", {
          httpStatus: response.status,
          finishReason: shape.finishReason,
          content: shape.content
        });
      }
      throw error;
    }
  }

  return Object.freeze({
    describe: () => providerDescriptorSchema.parse(descriptor),
    invokeTurn,
    prepareTurnRequestBody(request: ModelTurnRequest): string {
      validateModelTurnRequest(request);
      return turnRequestBody(request);
    },
    prepareRequestBody(request: ModelInvocationRequest): string {
      return turnRequestBody(invocationTurn(request));
    },
    async invoke(request: ModelInvocationRequest): Promise<ModelInvocationResult> {
      const result = await invokeTurn(invocationTurn(request));
      if (!result.usage || !result.message.content) throw new ProviderInvocationError("invalid-response");
      const outputText = result.message.content;
      return {
        outputText,
        outputArtifactHash: `sha256:${createHash("sha256").update(JSON.stringify([
          request.invocationId, request.runId, request.inputArtifactHash, model, outputText
        ])).digest("hex")}`,
        usage: result.usage
      };
    }
  });
}

export function chatBody(provider: ByokModelProviderName, request: Pick<ModelTurnRequest, "modelFamily" | "messages" | "tools">): unknown {
  const tools = request.tools.map(tool => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: JSON.parse(tool.parametersJson) as unknown }
  }));
  return {
    model: request.modelFamily,
    messages: request.messages.map(entry => {
      if (entry.role === "tool") return { role: "tool", tool_call_id: entry.callId, content: entry.content };
      if (entry.role !== "assistant" || entry.toolCalls.length === 0) return { role: entry.role, content: entry.content };
      return {
        role: "assistant", content: entry.content || null,
        tool_calls: entry.toolCalls.map(call => ({
          id: call.id, type: "function", function: { name: call.name, arguments: call.argumentsJson },
          ...(provider === "google" && call.thoughtSignature !== undefined
            ? { extra_content: { google: { thought_signature: call.thoughtSignature } } } : {})
        }))
      };
    }),
    ...chatOutputWire(provider, request.modelFamily),
    ...(provider === "nous_portal" ? { tags: ["user=cestus-local", "product=cestus", "client=cestus-agent-v0.1.0"] } : {}),
    ...(tools.length > 0 ? { tools } : {})
  };
}

function anthropicBody(request: ModelTurnRequest): unknown {
  const system: string[] = [];
  const messages: { role: "user" | "assistant"; content: unknown[] }[] = [];
  for (const entry of request.messages) {
    if (entry.role === "system") {
      if (messages.length > 0) throw new Error("Anthropic requires system instructions before the conversation.");
      system.push(entry.content);
    } else if (entry.role === "tool") {
      const entryBlock = { type: "tool_result", tool_use_id: entry.callId, content: entry.content };
      if (messages.at(-1)?.role === "user") messages.at(-1)!.content.push(entryBlock);
      else messages.push({ role: "user", content: [entryBlock] });
    } else {
      messages.push({
        role: entry.role,
        content: [
          ...(entry.content ? [{ type: "text", text: entry.content }] : []),
          ...(entry.role !== "assistant" ? [] : entry.toolCalls.map(call => ({
            type: "tool_use", id: call.id, name: call.name, input: JSON.parse(call.argumentsJson) as unknown
          })))
        ]
      });
    }
  }
  return {
    model: request.modelFamily, max_tokens: 4096, messages,
    ...(system.length > 0 ? { system: system.join("\n\n") } : {}),
    ...(request.tools.length > 0 ? { tools: request.tools.map(tool => ({
      name: tool.name, description: tool.description, input_schema: JSON.parse(tool.parametersJson) as unknown
    })) } : {})
  };
}

function chatOutputWire(provider: ByokModelProviderName, modelFamily: string): {
  readonly max_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly reasoning_effort?: "high" | "max";
} {
  if (modelFamily === "mistral-large-4") {
    return { max_tokens: sharedChatOutputTokenBudget, reasoning_effort: "high" };
  }
  if (modelFamily === "mistral-5-nano" || modelFamily === "mistral-5-flash") {
    return { max_tokens: maxReasoningChatOutputTokenBudget, reasoning_effort: "max" };
  }
  return provider === "openai"
    ? { max_completion_tokens: sharedChatOutputTokenBudget }
    : { max_tokens: sharedChatOutputTokenBudget };
}

export function chatTurnTimeoutMs(wire: { readonly reasoning_effort?: "high" | "max" }): number {
  return wire.reasoning_effort === "high" || wire.reasoning_effort === "max"
    ? highReasoningChatTurnTimeoutMs
    : standardChatTurnTimeoutMs;
}

function lengthTruncatedChat(payload: unknown): boolean {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const choices = (payload as { readonly choices?: unknown }).choices;
  if (!Array.isArray(choices)) return false;
  const choice = choices[0];
  if (choice === null || typeof choice !== "object" || Array.isArray(choice)) return false;
  return (choice as { readonly finish_reason?: unknown }).finish_reason === "length";
}

function fromChat(provider: ByokModelProviderName, payload: unknown): ModelTurnResult {
  if (lengthTruncatedChat(payload)) throw new ProviderInvocationError("invalid-response");
  const parsed = chatResponse.safeParse(payload);
  const choice = parsed.success ? parsed.data.choices[0] : undefined;
  if (!parsed.success || !choice || (provider !== "mistral" &&
    (Array.isArray(choice.message.content) || choice.message.tool_calls === null))) {
    throw new ProviderInvocationError("invalid-response");
  }
  const { content, tool_calls: toolCalls } = choice.message;
  return {
    message: {
      role: "assistant",
      content: Array.isArray(content) ? content.flatMap(part => part.type === "text" ? [part.text] : []).join("") : content ?? "",
      toolCalls: (toolCalls ?? []).map(call => {
        const thoughtSignature = provider === "google" ? call.extra_content?.google?.thought_signature : undefined;
        return { id: call.id, name: call.function.name, argumentsJson: call.function.arguments,
          ...(thoughtSignature === undefined ? {} : { thoughtSignature }) };
      })
    },
    usage: parsed.data.usage ? { inputUnits: parsed.data.usage.prompt_tokens, outputUnits: parsed.data.usage.completion_tokens } : null
  };
}

function mistralResponseShape(payload: unknown) {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const kind = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const choices = record(payload)?.choices;
  const choice = Array.isArray(choices) ? record(choices[0]) : undefined;
  const finish = choice?.finish_reason;
  const message = record(choice?.message);
  const content = message?.content;
  const blocks = Array.isArray(content) ? new Set(content.map(part => {
    const type = record(part)?.type;
    return type === "text" || type === "thinking" ? type : "other";
  })) : undefined;
  return {
    choices: Array.isArray(choices) ? choices.length : kind(choices),
    finishReason: finish === "stop" || finish === "tool_calls" || finish === "function_call" ||
      finish === "length" || finish === "content_filter" ? finish : kind(finish),
    content: blocks === undefined ? kind(content) : [...blocks].sort().join("+") || "empty-array",
    toolCalls: kind(message?.tool_calls),
    hasReasoningContent: message !== undefined && Object.hasOwn(message, "reasoning_content")
  };
}

function fromAnthropic(payload: unknown): ModelTurnResult {
  const parsed = anthropicResponse.safeParse(payload);
  if (!parsed.success) throw new ProviderInvocationError("invalid-response");
  const toolCalls: ModelToolCall[] = [];
  const text: string[] = [];
  for (const part of parsed.data.content) {
    if (part.type === "text") text.push(part.text);
    else toolCalls.push({ id: part.id, name: part.name, argumentsJson: JSON.stringify(part.input) });
  }
  return {
    message: { role: "assistant", content: text.join(""), toolCalls },
    usage: { inputUnits: parsed.data.usage.input_tokens, outputUnits: parsed.data.usage.output_tokens }
  };
}
