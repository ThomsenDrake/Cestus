import { describe, expect, it, vi } from "vitest";
import { byokModelProviders, createByokModelProvider, highReasoningChatTurnTimeoutMs, maxReasoningChatOutputTokenBudget, sharedChatOutputTokenBudget, standardChatTurnTimeoutMs, type ByokModelProviderName } from "../src/byok-model-provider.js";
import type { ModelTurnRequest } from "../src/model-turn.js";
import { SecretMaterial, StaticSecretStore } from "../src/secret-store.js";

const cases = [
  ["openai", "https://api.openai.com/v1/chat/completions"],
  ["anthropic", "https://api.anthropic.com/v1/messages"],
  ["google", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"],
  ["mistral", "https://api.mistral.ai/v1/chat/completions"],
  ["openrouter", "https://openrouter.ai/api/v1/chat/completions"],
  ["fireworks", "https://api.fireworks.ai/inference/v1/chat/completions"],
  ["baseten", "https://inference.baseten.co/v1/chat/completions"],
  ["nebius", "https://api.tokenfactory.nebius.com/v1/chat/completions"],
  ["nous_portal", "https://inference-api.nousresearch.com/v1/chat/completions"]
] as const;

function requestFor(name: ByokModelProviderName): ModelTurnRequest {
  return {
    invocationId: "inv_turn", runId: "run_turn", inputArtifactHash: `sha256:${"a".repeat(64)}`, modelFamily: "example",
    credentialRef: {
      providerId: `provider_${name}`, credentialRefId: `agent_credref_${name}`,
      kind: name === "anthropic" ? "api-key-header" : "api-key-bearer"
    },
    messages: [{ role: "system", content: "Use approved evidence." }, { role: "user", content: "Find the contract." }],
    tools: [{ name: "evidence_lookup", description: "Look up evidence.", parametersJson: '{"type":"object"}' }],
    beforeTransfer: vi.fn(async () => undefined)
  };
}

const callId = "abcd12345";
const chatUsage = { prompt_tokens: 20, completion_tokens: 10 };
const anthropicUsage = { input_tokens: 20, output_tokens: 10 };

describe("BYOK model providers", () => {
  it.each(cases)("runs a two-turn tool exchange using %s", async (name, endpoint) => {
    const first = name === "anthropic"
      ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: callId, name: "evidence_lookup", input: { term: "contract" } }], usage: anthropicUsage }
      : { choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{
        type: "function", id: callId, function: { name: "evidence_lookup", arguments: '{"term":"contract"}' },
        ...(name === "google" ? { extra_content: { google: { thought_signature: "YWJjZA==" } } } : {})
      }] } }], usage: chatUsage };
    const second = name === "anthropic"
      ? { stop_reason: "end_turn", content: [{ type: "text", text: "Found the contract." }], usage: anthropicUsage }
      : { choices: [{ finish_reason: "stop", message: {
        content: name === "mistral" ? [{ type: "text", text: "Found the contract." }] : "Found the contract."
      } }], usage: chatUsage };
    const transport = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second));
    const request = requestFor(name);
    const provider = createByokModelProvider({
      provider: name, model: "example", fetch: transport,
      secretStore: new StaticSecretStore({ [request.credentialRef.credentialRefId]: SecretMaterial.fromTestValue("fixture-value") })
    });
    const result = await provider.invokeTurn(request);
    const completed = await provider.invokeTurn({
      ...request,
      messages: [...request.messages, result.message, { role: "tool", callId, content: "Contract evidence." }]
    });
    expect(completed.message.content).toBe("Found the contract.");
    expect(completed.usage).toEqual({ inputUnits: 20, outputUnits: 10 });
    expect(byokModelProviders[name].endpoint).toBe(endpoint);
    expect(transport.mock.calls[0]?.[0]).toBe(endpoint);
    expect(transport.mock.calls[0]?.[1].redirect).toBe("error");
    expect(request.beforeTransfer).toHaveBeenCalledTimes(2);
    const headers = new Headers(transport.mock.calls[0]?.[1].headers);
    const body: unknown = JSON.parse(String(transport.mock.calls[1]?.[1].body));
    if (name === "anthropic") {
      expect(headers.get("x-api-key")).toBe("fixture-value");
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
      expect(body).toMatchObject({ system: "Use approved evidence.", messages: [
        { role: "user" },
        { role: "assistant", content: [{ type: "tool_use", id: callId, input: { term: "contract" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "Contract evidence." }] }
      ] });
    } else {
      expect(headers.get("authorization")).toBe("Bearer fixture-value");
      expect(body).toMatchObject({ messages: [
        { role: "system" }, { role: "user" },
        { role: "assistant", tool_calls: [{ id: callId, ...(name === "google"
          ? { extra_content: { google: { thought_signature: "YWJjZA==" } } } : {}) }] },
        { role: "tool", tool_call_id: callId, content: "Contract evidence." }
      ] });
      if (name === "nous_portal") expect(body).toMatchObject({ tags: expect.arrayContaining(["product=cestus"]) });
    }
  });

  it.each([
    { content: [], expected: "" },
    { content: [{ type: "text", text: "Found " }, { type: "text", text: "the contract." }], expected: "Found the contract." }
  ])("discards Mistral thinking blocks while preserving text and tool calls ($expected)", async ({ content, expected }) => {
    const request = requestFor("mistral");
    const provider = createByokModelProvider({
      provider: "mistral", model: "example",
      secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
      fetch: async () => Response.json({
        choices: [{ finish_reason: "tool_calls", message: {
          content: [
            ...content.slice(0, 1),
            { type: "thinking", thinking: [{ type: "text", text: "Private reasoning must not be retained." }] },
            ...content.slice(1)
          ],
          tool_calls: [{
            type: "function", id: callId, function: { name: "evidence_lookup", arguments: '{"term":"contract"}' }
          }]
        } }],
        usage: chatUsage
      })
    });
    await expect(provider.invokeTurn(request)).resolves.toEqual({
      message: { role: "assistant", content: expected, toolCalls: [
        { id: callId, name: "evidence_lookup", argumentsJson: '{"term":"contract"}' }
      ] },
      usage: { inputUnits: 20, outputUnits: 10 }
    });
  });

  it.each(["mistral", "anthropic"] as const)("sends exactly the %s request body it prepared and refuses a different recorded body", async (name) => {
    const request = requestFor(name);
    const fetch = vi.fn(async () => name === "anthropic"
      ? Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }], usage: anthropicUsage })
      : Response.json({ choices: [{ finish_reason: "stop", message: { content: "Done." } }], usage: chatUsage }));
    const provider = createByokModelProvider({
      provider: name, model: "example",
      secretStore: new StaticSecretStore({ [`agent_credref_${name}`]: SecretMaterial.fromTestValue("fixture-value") }),
      fetch
    });
    const prepared = provider.prepareTurnRequestBody!(request);
    expect(JSON.parse(prepared)).toMatchObject({ model: "example" });
    await provider.invokeTurn({ ...request, requestBody: prepared });
    expect(String((fetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body)).toBe(prepared);
    await expect(provider.invokeTurn({ ...request, requestBody: `${prepared} ` })).rejects.toThrow("request body changed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rechecks approval before fetching, and never exposes errors from the upstream transport", async () => {
    const fetch = vi.fn(async () => { throw new Error("upstream diagnostics"); });
    const request = requestFor("openai");
    const provider = createByokModelProvider({
      provider: "openai", model: "example", fetch,
      secretStore: new StaticSecretStore({ [request.credentialRef.credentialRefId]: SecretMaterial.fromTestValue("fixture-value") })
    });
    await expect(provider.invokeTurn({ ...request, beforeTransfer: async () => { throw new Error("stale approval"); } }))
      .rejects.toThrow("stale approval");
    expect(fetch).not.toHaveBeenCalled();
    await expect(provider.invokeTurn(request)).rejects.toThrow("Provider completion is unknown.");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  const summary = "The operator accepted one sourced assertion.";
  const thinking = { type: "thinking", thinking: [{ type: "text", text: "Private fixture reasoning." }] };
  const text = { type: "text", text: summary };
  it.each([
    { shape: "plain string", message: { content: summary } },
    { shape: "text and thinking", message: { content: [thinking, text] } },
    { shape: "reasoning_content", message: { content: summary, reasoning_content: "Private fixture reasoning." } },
    { shape: "null tool_calls", message: { content: [thinking, text], tool_calls: null } }
  ])("reads a Mistral no-tools summary with $shape", async ({ message }) => {
    const request = { ...requestFor("mistral"), tools: [] };
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).not.toHaveProperty("tools");
      return Response.json({ choices: [{ finish_reason: "stop", message }], usage: chatUsage });
    });
    const provider = createByokModelProvider({
      provider: "mistral", model: "example", fetch,
      secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") })
    });
    await expect(provider.invokeTurn(request)).resolves.toMatchObject({
      message: { role: "assistant", content: summary, toolCalls: [] }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { finish: "stop", message: { content: [thinking], reasoning_content: "Private fixture reasoning." }, shape: "thinking" },
    { finish: "length", message: { content: summary }, shape: "string" },
    { finish: "length", message: {
      content: [thinking, text], reasoning_content: "Private fixture reasoning.", tool_calls: null
    }, shape: "text+thinking" },
    { finish: "content_filter", message: { content: null }, shape: "null" },
    { finish: "tool_calls", message: { content: null, tool_calls: [{
      type: "function", id: callId, function: { name: "evidence_lookup", arguments: "{}" }
    }] }, shape: "null" }
  ])("fails closed and logs only response shape for a Mistral no-tools summary ending in $finish", async ({ finish, message, shape }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const provider = createByokModelProvider({
        provider: "mistral", model: "example",
        secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
        fetch: async () => Response.json({ choices: [{ finish_reason: finish, message }], usage: chatUsage })
      });
      await expect(provider.invokeTurn({ ...requestFor("mistral"), tools: [] })).rejects.toMatchObject({ outcome: "invalid-response" });
      expect(warn).toHaveBeenCalledWith("[cestus] Mistral response rejected", expect.objectContaining({
        finishReason: finish, content: shape
      }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain("Private fixture reasoning.");
      expect(JSON.stringify(warn.mock.calls)).not.toContain(summary);
    } finally {
      warn.mockRestore();
    }
  });

  it("requests the shared chat-completions output budget and raises max-reasoning Mistral 5 models to 65536", async () => {
    expect(sharedChatOutputTokenBudget).toBe(32_768);
    expect(maxReasoningChatOutputTokenBudget).toBe(65_536);
    const wires = [
      ["mistral", "zai-glm-5-3"],
      ["mistral", "zai-glm-5-3-flash"],
      ["mistral", "zai-glm-5-4"],
      ["mistral", "deepseek-v4-1-flash-1017"],
      ["mistral", "mistral-large-4"],
      ["mistral", "mistral-5-nano"],
      ["mistral", "mistral-5-flash"],
      ["mistral", "example"],
      ["openai", "example"],
      ["fireworks", "example"]
    ] as const;
    for (const [name, model] of wires) {
      const request = { ...requestFor(name), modelFamily: model };
      const isMaxReasoning = model === "mistral-5-nano" || model === "mistral-5-flash";
      const expectedBudget = isMaxReasoning ? maxReasoningChatOutputTokenBudget : sharedChatOutputTokenBudget;
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { max_tokens?: number; max_completion_tokens?: number; reasoning_effort?: string };
        if (name === "openai") {
          expect(body.max_completion_tokens).toBe(expectedBudget);
          expect(body.max_tokens).toBeUndefined();
        } else {
          expect(body.max_tokens).toBe(expectedBudget);
          expect(body.max_completion_tokens).toBeUndefined();
        }
        const reasoning = model === "mistral-large-4" ? "high"
          : isMaxReasoning ? "max"
            : undefined;
        expect(body.reasoning_effort).toBe(reasoning);
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: summary } }], usage: chatUsage });
      });
      const provider = createByokModelProvider({
        provider: name, model, fetch,
        secretStore: new StaticSecretStore({ [request.credentialRef.credentialRefId]: SecretMaterial.fromTestValue("fixture-value") })
      });
      await expect(provider.invokeTurn({ ...request, tools: [] })).resolves.toMatchObject({
        message: { content: summary, toolCalls: [] }
      });
    }
  });

  it("reads the Mistral 5 max-reasoning envelope and keeps a longer finite timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      for (const model of ["mistral-5-nano", "mistral-5-flash"] as const) {
        timeout.mockClear();
        const request = { ...requestFor("mistral"), modelFamily: model, tools: [] as ModelTurnRequest["tools"] };
        const provider = createByokModelProvider({
          provider: "mistral", model,
          secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
          fetch: async (_url, init) => {
            const body = JSON.parse(String(init.body)) as { max_tokens?: number; reasoning_effort?: string };
            expect(body.max_tokens).toBe(maxReasoningChatOutputTokenBudget);
            expect(body.reasoning_effort).toBe("max");
            expect(init.signal).toBeInstanceOf(AbortSignal);
            return Response.json({
              choices: [{
                finish_reason: "stop",
                message: {
                  content: [
                    { type: "thinking", thinking: [{ type: "text", text: "Private fixture reasoning." }] },
                    { type: "text", text: summary }
                  ],
                  tool_calls: null
                }
              }],
              usage: chatUsage
            });
          }
        });
        await expect(provider.invokeTurn(request)).resolves.toMatchObject({
          message: { role: "assistant", content: summary, toolCalls: [] }
        });
        expect(timeout).toHaveBeenCalledWith(highReasoningChatTurnTimeoutMs);
      }
      expect(highReasoningChatTurnTimeoutMs).toBeGreaterThan(standardChatTurnTimeoutMs);
      expect(Number.isFinite(highReasoningChatTurnTimeoutMs)).toBe(true);
      timeout.mockClear();
      const high = createByokModelProvider({
        provider: "mistral", model: "mistral-large-4",
        secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
        fetch: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: summary } }], usage: chatUsage })
      });
      await high.invokeTurn({ ...requestFor("mistral"), modelFamily: "mistral-large-4", tools: [] });
      expect(timeout).toHaveBeenCalledWith(highReasoningChatTurnTimeoutMs);
      timeout.mockClear();
      const plain = createByokModelProvider({
        provider: "mistral", model: "zai-glm-5-3",
        secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
        fetch: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: summary } }], usage: chatUsage })
      });
      await plain.invokeTurn({ ...requestFor("mistral"), modelFamily: "zai-glm-5-3", tools: [] });
      expect(timeout).toHaveBeenCalledWith(standardChatTurnTimeoutMs);
      expect(standardChatTurnTimeoutMs).toBe(120_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("accepts a Mistral 5 tool call that arrives beside a thinking block", async () => {
    const request = requestFor("mistral");
    const provider = createByokModelProvider({
      provider: "mistral", model: "mistral-5-flash",
      secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
      fetch: async () => Response.json({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            content: [{ type: "thinking", thinking: [{ type: "text", text: "Private fixture reasoning." }] }],
            tool_calls: [{
              index: 0,
              type: "function",
              id: callId,
              function: { name: "evidence_lookup", arguments: "{\"term\":\"contract\"}" }
            }]
          }
        }],
        usage: chatUsage
      })
    });
    await expect(provider.invokeTurn({ ...request, modelFamily: "mistral-5-flash" })).resolves.toEqual({
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: callId, name: "evidence_lookup", argumentsJson: "{\"term\":\"contract\"}" }]
      },
      usage: { inputUnits: 20, outputUnits: 10 }
    });
  });

  it("does not accept a length-truncated specialist envelope as a completion", async () => {
    const visible = '{"draftSummary":"Imported evidence is ready for human review."}';
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const provider = createByokModelProvider({
        provider: "mistral", model: "zai-glm-5-3",
        secretStore: new StaticSecretStore({ agent_credref_mistral: SecretMaterial.fromTestValue("fixture-value") }),
        fetch: async () => Response.json({
          choices: [{
            finish_reason: "length",
            message: {
              content: [thinking, { type: "text", text: visible }],
              reasoning_content: "Private fixture reasoning.",
              tool_calls: null
            }
          }],
          usage: chatUsage
        })
      });
      const request = { ...requestFor("mistral"), modelFamily: "zai-glm-5-3", tools: [] };
      await expect(provider.invokeTurn(request)).rejects.toMatchObject({ outcome: "invalid-response" });
      await expect(provider.invoke({ ...request, inputText: "Find the contract." })).rejects.toMatchObject({ outcome: "invalid-response" });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(visible);
      expect(logged).not.toContain("Private fixture reasoning.");
      expect(logged).toContain("length");
    } finally {
      warn.mockRestore();
    }
  });
});
