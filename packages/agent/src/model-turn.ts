import { z } from "zod";
import { assertCredentialReferenceIsSafe, ProviderInvocationError, type ModelInvocationRequest, type ModelProviderAdapter } from "./provider.js";
import { isAgentSecretSafeText } from "./secret-safety.js";

export const maxModelTurnBytes = 1_048_576;
const text = z.string().max(maxModelTurnBytes).refine(isAgentSecretSafeText);
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const callId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).refine(isAgentSecretSafeText);
const objectJson = text.refine(value => {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
});

const toolCall = z.object({
  id: callId,
  name,
  argumentsJson: objectJson,
  thoughtSignature: z.string().min(1).max(maxModelTurnBytes).regex(/^[a-zA-Z0-9+/_=-]+$/).optional()
}).strict();
const tool = z.object({ name, description: text, parametersJson: objectJson }).strict();
const assistant = z.object({
  role: z.literal("assistant"),
  content: text,
  toolCalls: z.array(toolCall).max(16)
}).strict().refine(message => message.content.length > 0 || message.toolCalls.length > 0);
const message = z.union([
  z.object({ role: z.enum(["system", "user"]), content: text.min(1) }).strict(),
  assistant,
  z.object({ role: z.literal("tool"), callId, content: text }).strict()
]);
const usage = z.object({
  inputUnits: z.number().int().nonnegative(),
  outputUnits: z.number().int().nonnegative()
}).strict();
const result = z.object({ message: assistant, usage: usage.nullable() }).strict();
const conversation = z.object({
  messages: z.array(message).min(1).max(128),
  tools: z.array(tool).max(32)
}).strict();

export type ModelToolCall = z.infer<typeof toolCall>;
export type ModelToolDefinition = z.infer<typeof tool>;
export type ModelTurnMessage = z.infer<typeof message>;
export type ModelTurnResult = z.infer<typeof result>;

export interface ModelTurnRequest extends Omit<ModelInvocationRequest, "inputText"> {
  readonly messages: readonly ModelTurnMessage[];
  readonly tools: readonly ModelToolDefinition[];
}

export interface ModelTurnProvider extends ModelProviderAdapter {
  invokeTurn(request: ModelTurnRequest): Promise<ModelTurnResult>;
  prepareTurnRequestBody?(request: ModelTurnRequest): string;
}

export function validateModelTurnRequest(request: ModelTurnRequest): void {
  const body = { messages: request.messages, tools: request.tools };
  const parsed = bounded(body) ? conversation.safeParse(body) : undefined;
  if (!parsed?.success ||
    !/^inv_[a-zA-Z0-9_-]{1,128}$/.test(request.invocationId) ||
    !/^run_[a-zA-Z0-9_-]{1,128}$/.test(request.runId) ||
    !/^sha256:[a-f0-9]{64}$/.test(request.inputArtifactHash) ||
    !request.modelFamily || !isAgentSecretSafeText(request.modelFamily)) {
    throw invalidRequest();
  }
  try {
    assertCredentialReferenceIsSafe(request.credentialRef);
  } catch {
    throw invalidRequest();
  }
  const names = new Set(parsed.data.tools.map(definition => definition.name));
  if (names.size !== parsed.data.tools.length) throw invalidRequest();

  const seen = new Set<string>();
  const pending = new Set<string>();
  let hasUserMessage = false;
  for (const entry of parsed.data.messages) {
    if (entry.role === "tool") {
      if (!pending.delete(entry.callId)) throw invalidRequest();
      continue;
    }
    if (pending.size !== 0) throw invalidRequest();
    if (entry.role === "user") hasUserMessage = true;
    if (entry.role === "assistant") {
      if (!hasUserMessage) throw invalidRequest();
      for (const call of entry.toolCalls) {
        if (!names.has(call.name) || seen.has(call.id)) throw invalidRequest();
        seen.add(call.id);
        pending.add(call.id);
      }
    }
  }
  const lastRole = parsed.data.messages.at(-1)?.role;
  if (!hasUserMessage || pending.size !== 0 || (lastRole !== "user" && lastRole !== "tool")) throw invalidRequest();
}

export function parseModelTurnResult(value: unknown, request: ModelTurnRequest): ModelTurnResult {
  const parsed = bounded(value) ? result.safeParse(value) : undefined;
  if (!parsed?.success) throw new ProviderInvocationError("invalid-response");
  const names = new Set(request.tools.map(definition => definition.name));
  const seen = new Set(request.messages.flatMap(entry => entry.role === "assistant" ? entry.toolCalls.map(call => call.id) : []));
  for (const call of parsed.data.message.toolCalls) {
    if (!names.has(call.name) || seen.has(call.id)) throw new ProviderInvocationError("invalid-response");
    seen.add(call.id);
  }
  return parsed.data;
}

function bounded(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized) <= maxModelTurnBytes;
  } catch {
    return false;
  }
}

function invalidRequest(): Error {
  return new Error("Model turn request is invalid.");
}
