import { describe, expect, it, vi } from "vitest";
import { goldenIngestionLedgerEvents } from "../../ingestion/test/fixtures/golden-ingestion-ledger.js";
import type { AppendableKnowledgeEvent } from "../../ontology/src/contracts.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { selectModelDrivenSourcedInvestigationGraphTarget } from "../src/model-driven-resident-plan.js";
import type { ModelTurnRequest, ModelTurnResult } from "../src/model-turn.js";
import { FakeModelProvider } from "../src/provider.js";
import { prepareSourcedInvestigationOntologyActions, sourcedClaimPassage } from "../src/sourced-investigation-ontology-gateway.js";

const actor = { id: "agent_default", kind: "agent", label: "Resident Agent" } as const;
const context = {
  actor,
  occurredAt: "2026-07-05T12:08:00.000Z",
  correlationId: "corr_sourced_graph_review",
  coreVersion: "0.1.0",
  packVersions: { core: "0.1.0" }
};
const model = {
  runId: "run_sourced_graph_review",
  invocationId: "inv_sourced_graph_review",
  modelFamily: "test-model"
};
const providerId = "provider_test";
const contentHash = `sha256:${"1".repeat(64)}` as const;
const quote = "The footbridge will reopen next week.";
const passage = `From: Morgan Vale\nDate: 2026-03-14\nSubject: X\n${quote}`;
const grounding = { claimKind: "reported-statement", sourceActor: "Morgan Vale", asOfDate: "2026-03-14", quote } as const;
const assertion = { predicate: "stated", object: quote, confidence: 0.92, grounding };
const persistedGrounding = { ...grounding, startUtf16: 46, endUtf16: 46 + quote.length };

describe("sourced investigation ontology gateway", () => {
  it("persists attribution and the exact supporting quote span from the selected passage", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    expect(sourcedClaimPassage("ev_ing_001", passage).document).toEqual({ author: "Morgan Vale", date: "2026-03-14" });
    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion });
    expect(result).toMatchObject({ status: "review-target", target: { proposal: { payload: {
      grounding: persistedGrounding
    } } } });
  });

  it("does not persist an invented supporting quote", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: { ...assertion, grounding: {
      claimKind: "reported-statement", sourceActor: "Morgan Vale", asOfDate: "2026-03-14",
      quote: "The footbridge is open today."
    } } })).rejects.toThrow("supporting quote");
    expect((await f.ledger.readAll()).filter(event => event.type === "assertion.proposed")).toEqual([]);
  });

  it("matches whitespace runs and persists the source quote and exact UTF-16 offsets", async () => {
    const prefix = "🚧 Header\r\n  ";
    const sourceQuote = "The footbridge\r\n    will\treopen\u0085next week.";
    const f = await fixture(`${prefix}${sourceQuote}\nAfterward.`);
    const gateway = await f.gateway();
    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      ...assertion, grounding: { ...grounding, quote: "\u0085  The\tfootbridge will   reopen next week.\r\n" }
    } });
    expect(result).toMatchObject({ status: "review-target", target: { proposal: { payload: { grounding: {
      ...grounding, quote: sourceQuote, startUtf16: prefix.length, endUtf16: prefix.length + sourceQuote.length
    } } } } });
  });

  it.each([
    ["The signer�s statement.", "The signer's statement."],
    ["The footbridge will reopen next week.", "The footbridge will reopen next week!"],
    ["The footbridge will reopen next week.", "the footbridge will reopen next week."],
    ["The café will reopen.", "The cafe\u0301 will reopen."],
    ["The footbridge will reopen next week.", "The footbridge willreopen next week."]
  ])("rejects a non-whitespace difference in the quote: %s", async (source, modelQuote) => {
    const f = await fixture(source);
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      ...assertion, grounding: { ...grounding, quote: modelQuote }
    } })).rejects.toThrow("supporting quote");
  });

  it("rejects normalized ambiguity even if one source occurrence is exact", async () => {
    const f = await fixture(`${passage}\nThe footbridge\n\twill reopen next week.`);
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion })).rejects.toThrow("verbatim and uniquely");
    expect((await f.ledger.readAll()).filter(event => event.type === "assertion.proposed")).toEqual([]);
  });

  it("rejects a reported statement whose proposition asserts the underlying fact", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      subjectRef: "Footbridge", predicate: "is reportedly open", object: true, confidence: 0.9, grounding
    } })).rejects.toThrow("speaker as its subject or a speech-act predicate");
    expect((await f.ledger.readAll()).filter(event => event.type === "assertion.proposed")).toEqual([]);
  });

  it.each([
    { subjectRef: "Vale, Morgan", predicate: "expects_reopening" },
    { predicate: "reportedThat" }
  ])("allows a reported proposition with a speaker subject or speech-act predicate: %j", async fields => {
    const f = await fixture();
    const gateway = await f.gateway();
    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: { ...assertion, ...fields } });
    expect(result.status).toBe("review-target");
  });

  it.each(["has stated", "WAS_quoted-asSaying"])("allows a speech-act predicate with a leading auxiliary: %s", async predicate => {
    const f = await fixture();
    const gateway = await f.gateway();
    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: { ...assertion, predicate } });
    expect(result.status).toBe("review-target");
  });

  it.each(["is pursuing construction", "is open, as reported", "has_state_funding"])("rejects an underlying fact despite an auxiliary or speech word: %s", async predicate => {
    const f = await fixture();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      ...assertion, subjectRef: "Footbridge", predicate
    } })).rejects.toThrow("speaker as its subject or a speech-act predicate");
  });

  it.each([
    ["Vale, Morgan Ellis", "MORGAN ELLIS VALE"],
    ["Morgan C. Vale (Town Office)", "Vale, Morgan C (Town Office)"]
  ])("matches speaker name %s to subject %s after normalization", async (sourceActor, subjectRef) => {
    const f = await fixture();
    const gateway = await f.gateway();
    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      ...assertion, subjectRef, predicate: "expects_reopening", grounding: { ...grounding, sourceActor }
    } });
    expect(result.status).toBe("review-target");
  });

  it("does not match a subject with a missing name component", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      ...assertion, subjectRef: "Morgan Vale (Town Office)", predicate: "expects_reopening",
      grounding: { ...grounding, sourceActor: "Morgan Ellis Vale" }
    } })).rejects.toThrow("speaker as its subject or a speech-act predicate");
  });

  it("does not conflate similarly named organizations with different qualifiers", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion: {
      ...assertion, subjectRef: "Parks Board (West)", predicate: "expects_reopening",
      grounding: { ...grounding, sourceActor: "Parks Board (East)" }
    } })).rejects.toThrow("speaker as its subject or a speech-act predicate");
  });

  it("rejects an ambiguous quote instead of picking an occurrence", async () => {
    const f = await fixture(`${passage}\n${quote}`);
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion })).rejects.toThrow("verbatim and uniquely");
    expect((await f.ledger.readAll()).filter(event => event.type === "assertion.proposed")).toEqual([]);
  });

  it("lets the model propose an unaccepted assertion only for the chosen evidence", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    expect(gateway.choices).toEqual([{ id: expect.any(String), action: "propose", evidenceId: "ev_ing_001" }]);

    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion });
    expect(result.status).toBe("review-target");
    if (result.status !== "review-target") throw new Error("Expected graph review target.");
    expect(result.target.proposal.context.causationId).toBe(f.evidence.id);
    expect(result.target.proposal.payload).toMatchObject({
      ...assertion,
      evidenceId: "ev_ing_001",
      reviewState: "proposed",
      modelProvenance: { ...model, providerId }
    });
    expect(await f.ledger.readStream(result.target.proposal.streamId)).toEqual([result.target.proposal]);
    expect((await f.gateway()).choices).toEqual([
      { id: expect.any(String), evidenceId: "ev_ing_001", action: "review", assertionId: result.target.proposal.payload.assertionId,
        assertion: { predicate: assertion.predicate, object: assertion.object, grounding: persistedGrounding } }
    ]);
  });

  it("offers a pending proposal instead of allowing a new write, and returns the exact review target", async () => {
    const f = await fixture();
    const proposal = await f.appendPending();
    const gateway = await f.gateway();
    expect(gateway.choices).toEqual([
      { id: expect.any(String), evidenceId: "ev_ing_001", action: "review", assertionId: "as_pending",
        assertion: expect.objectContaining({ predicate: expect.any(String), object: expect.anything() }) }
    ]);
    const result = await f.run(gateway, { choiceId: gateway.choices[0]!.id });
    expect(result).toMatchObject({ status: "review-target", target: { evidence: f.evidence, proposal } });
    expect(await f.ledger.readStream(proposal.streamId)).toEqual([proposal]);
  });

  it.each([
    ["a foreign choice", { choiceId: "choice_foreign", assertion }, false, /unavailable sourced ontology action/],
    ["a replacement for a pending choice", { assertion }, true, /unavailable sourced ontology action/],
    ["an extra acceptance action", { assertion, accept: true }, false, /action arguments are invalid/],
    ["a model-authored evidence ID", { assertion: { ...assertion, evidenceId: "ev_foreign" } }, false, /action arguments are invalid/],
    ["missing grounding", { assertion: { ...assertion, grounding: undefined } }, false, /action arguments are invalid/],
    ["missing quote", { assertion: { ...assertion, grounding: { ...grounding, quote: undefined } } }, false, /action arguments are invalid/],
    ["a reported statement without a speaker", { assertion: { ...assertion, grounding: { ...grounding, sourceActor: null } } }, false, /requires a source actor and statement date/],
    ["a reported statement without a date", { assertion: { ...assertion, grounding: { ...grounding, asOfDate: null } } }, false, /requires a source actor and statement date/]
  ] as const)("rejects %s", async (_name, args, pending, message) => {
    const f = await fixture();
    if (pending) await f.appendPending();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, ...args })).rejects.toThrow(message);
    expect((await f.ledger.readAll()).filter((event) => event.type.startsWith("assertion.")).map((event) => event.type))
      .toEqual(pending ? ["assertion.proposed"] : []);
  });

  it("rejects a stale create choice when another proposal is added during the turn", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    await expect(f.run(gateway, { choiceId: gateway.choices[0]!.id, assertion }, {
      duringTurn: async () => { await f.appendPending(); }
    })).rejects.toThrow("ontology action choices changed");
    expect((await f.ledger.readAll()).filter((event) => event.type === "assertion.proposed")).toHaveLength(1);
  });

  it("does not invoke the provider before exact transfer authorization or write without the audited turn hash", async () => {
    const f = await fixture();
    const gateway = await f.gateway();
    const args = { choiceId: gateway.choices[0]!.id, assertion };
    const invoked = vi.fn();
    await expect(f.run(gateway, args, {
      authorize: async () => { throw new Error("Transfer approval pending."); },
      duringTurn: invoked
    })).rejects.toThrow("Transfer approval pending");
    expect(invoked).not.toHaveBeenCalled();
    await expect(f.run(gateway, args, { outputHash: contentHash })).rejects.toThrow("match the completed model turn");
    expect((await f.ledger.readAll()).filter((event) => event.type.startsWith("assertion."))).toEqual([]);
  });
});

async function fixture(sourcePassage = passage) {
  const ledger = new InMemoryEventLedger();
  for (const { id: _id, sequence: _sequence, ...event } of goldenIngestionLedgerEvents) {
    await ledger.append(event as AppendableKnowledgeEvent);
  }
  const evidence = await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "evidence_ev_ing_001",
    context,
    payload: {
      evidenceId: "ev_ing_001",
      source: { kind: "file", label: "a.txt", uri: "file:///source/contracts/a.txt" },
      contentHash,
      mediaType: "text/plain",
      sizeBytes: 4
    }
  });
  const gateway = () => prepareSourcedInvestigationOntologyActions({
    actor, ledger, runId: model.runId, now: () => context.occurredAt,
    assertCurrent: () => undefined,
    evidence: [{ evidenceId: "ev_ing_001", evidenceEventId: evidence.id, contentHash }],
    passages: [sourcedClaimPassage("ev_ing_001", sourcePassage)]
  });
  const appendPending = () => ledger.append({
    type: "assertion.proposed",
    version: 1,
    streamId: "assertion_as_pending",
    context: { ...context, causationId: evidence.id },
    payload: { ...assertion, grounding: persistedGrounding, evidenceId: "ev_ing_001", assertionId: "as_pending", reviewState: "proposed" }
  });
  async function run(
    gateway: Awaited<ReturnType<typeof prepareSourcedInvestigationOntologyActions>>,
    args: object,
    options: {
      authorize?: (turn: Readonly<Omit<ModelTurnRequest, "beforeTransfer">>) => Promise<void>;
      duringTurn?: () => Promise<void>;
      outputHash?: `sha256:${string}`;
    } = {}
  ) {
    const fake = new FakeModelProvider({ providerId, modelFamilies: [model.modelFamily], responseText: "unused" });
    const streamId = `agent_model_invocation_${model.invocationId}`;
    const request = {
      ...model,
      credentialRef: { providerId, credentialRefId: "agent_credref_test", kind: "api-key-bearer" as const },
      messages: [{ role: "user" as const, content: "Select a grounded assertion for review." }]
    };
    let inputArtifactHash: `sha256:${string}` | undefined;
    return selectModelDrivenSourcedInvestigationGraphTarget({
      gateway, request,
      provider: {
        describe: () => fake.describe(),
        invoke: (input) => fake.invoke(input),
        async invokeTurn(input): Promise<ModelTurnResult> {
          await input.beforeTransfer?.();
          inputArtifactHash = input.inputArtifactHash as `sha256:${string}`;
          await options.duringTurn?.();
          return {
            message: { role: "assistant", content: "", toolCalls: [
              { id: "call_review", name: gateway.tool.name, argumentsJson: JSON.stringify(args) }
            ] },
            usage: null
          };
        }
      },
      authorizeTransfer: options.authorize ?? (async (turn) => {
        expect(turn.tools).toEqual([gateway.tool]);
        expect(turn.messages.at(-1)?.content).toBe(JSON.stringify(gateway.choices));
      }),
      async recordTurn(_turn, outputArtifactHash) {
        const requested = await ledger.append({
          type: "agent.model-invocation.requested",
          version: 1,
          streamId,
          context,
          payload: { ...model, providerId, inputArtifactHash: inputArtifactHash!, safetyClass: "provider-approved" }
        });
        return (await ledger.append({
          type: "agent.model-invocation.completed",
          version: 1,
          streamId,
          context: { ...context, causationId: requested.id },
          payload: {
            ...model, providerId, outputArtifactHash: options.outputHash ?? outputArtifactHash, completedAt: context.occurredAt
          }
        })).id;
      }
    });
  }
  return { ledger, evidence, gateway, appendPending, run };
}
