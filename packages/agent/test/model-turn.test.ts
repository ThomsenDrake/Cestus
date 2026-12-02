import { describe, expect, it } from "vitest";
import { maxModelTurnBytes, parseModelTurnResult, validateModelTurnRequest, type ModelTurnRequest } from "../src/model-turn.js";

const request: ModelTurnRequest = {
  invocationId: "inv_turn",
  runId: "run_turn",
  modelFamily: "example",
  inputArtifactHash: `sha256:${"a".repeat(64)}`,
  credentialRef: { providerId: "provider_test", credentialRefId: "agent_credref_test", kind: "api-key-bearer" },
  messages: [{ role: "user", content: "Find relevant evidence." }],
  tools: [{ name: "evidence_lookup", description: "Look up evidence.", parametersJson: '{"type":"object"}' }]
};
const call = { id: "lookup_1", name: "evidence_lookup", argumentsJson: '{"term":"contract"}', thoughtSignature: "YWJjZA==" };
const reply = { message: { role: "assistant", content: "", toolCalls: [call] }, usage: { inputUnits: 6, outputUnits: 10 } };

describe("model turns", () => {
  it("accepts ordinary private-key discussion but rejects actual key material", () => {
    const withContent = (content: string) => ({ ...request, messages: [{ role: "user" as const, content }] });
    expect(() => validateModelTurnRequest(withContent("Private key rotation completed"))).not.toThrow();
    expect(() => validateModelTurnRequest(withContent("private key: example-secret"))).toThrow();
    expect(() => validateModelTurnRequest(withContent("-----BEGIN PRIVATE KEY-----"))).toThrow();
  });
  it("keeps a tool call, its signature and its matching observation in the next turn", () => {
    expect(() => validateModelTurnRequest(request)).not.toThrow();
    const result = parseModelTurnResult(reply, request);
    expect(result).toEqual(reply);
    expect(() => validateModelTurnRequest({
      ...request,
      messages: [...request.messages, result.message, { role: "tool", callId: call.id, content: "Evidence found." }]
    })).not.toThrow();
  });

  it("rejects mismatched history, undeclared calls, and duplicate call IDs", () => {
    const { message } = parseModelTurnResult(reply, request);
    expect(() => validateModelTurnRequest({
      ...request,
      messages: [...request.messages, message, { role: "tool", callId: "other", content: "Evidence found." }]
    })).toThrow("Model turn request is invalid.");
    expect(() => parseModelTurnResult(reply, { ...request, tools: [] })).toThrow("Provider returned invalid output.");
    expect(() => parseModelTurnResult({ ...reply, message: { ...reply.message, toolCalls: [call, call] } }, request))
      .toThrow("Provider returned invalid output.");
  });

  it("checks the aggregate UTF-8 byte limit in each direction", () => {
    const content = "é".repeat(maxModelTurnBytes / 2);
    expect(() => validateModelTurnRequest({ ...request, messages: [{ role: "user", content }] }))
      .toThrow("Model turn request is invalid.");
    expect(() => parseModelTurnResult({ ...reply, message: { ...reply.message, content } }, request))
      .toThrow("Provider returned invalid output.");
  });
});
