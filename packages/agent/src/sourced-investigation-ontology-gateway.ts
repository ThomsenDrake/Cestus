import { createHash } from "node:crypto";
import { z } from "zod";
import type { ActorRef, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { EvidenceReviewService, evaluateEvidenceProposalEligibility } from "../../ontology/src/evidence-service.js";
import type { ModelTurnResult } from "./model-turn.js";
import { isAgentSecretSafeText } from "./secret-safety.js";

const text = z.string().trim().min(1).max(512).refine(isAgentSecretSafeText);
const argsSchema = z.object({
  choiceId: z.string(),
  assertion: z.object({
    subjectRef: text.optional(),
    predicate: text,
    object: z.union([text, z.number().finite(), z.boolean(), z.null()]),
    confidence: z.number().min(0).max(1)
  }).strict().optional()
}).strict();

const tool = Object.freeze({
  name: "select_graph_review_target",
  description: "Select one offered assertion for human review. Supply assertion fields only for a propose choice.",
  parametersJson: JSON.stringify({
    type: "object",
    properties: {
      choiceId: { type: "string" },
      assertion: {
        type: "object",
        properties: {
          subjectRef: { type: "string" },
          predicate: { type: "string" },
          object: { type: ["string", "number", "boolean", "null"] },
          confidence: { type: "number" }
        },
        required: ["predicate", "object", "confidence"],
        additionalProperties: false
      }
    },
    required: ["choiceId"],
    additionalProperties: false
  })
});

export interface SourcedInvestigationReviewEvidence {
  readonly evidenceId: string;
  readonly evidenceEventId: string;
  readonly contentHash: string;
}

type Target = {
  readonly evidence: KnowledgeEventOf<"evidence.ingested">;
  readonly proposal?: KnowledgeEventOf<"assertion.proposed">;
};

export async function prepareSourcedInvestigationOntologyActions(input: {
  readonly ledger: EventLedger;
  readonly actor: ActorRef;
  readonly runId: string;
  readonly evidence: readonly SourcedInvestigationReviewEvidence[];
  readonly assertCurrent: () => void | Promise<void>;
  readonly now: () => string;
}) {
  const { ledger, runId, assertCurrent, now } = input;
  const actor = Object.freeze({ ...input.actor });
  const selectedEvidence = input.evidence.map((entry) => Object.freeze({ ...entry }));
  if (actor.kind !== "agent" || !/^run_[a-zA-Z0-9_-]+$/.test(runId) ||
    selectedEvidence.length === 0 ||
    new Set(selectedEvidence.map(({ evidenceId }) => evidenceId)).size !== selectedEvidence.length) {
    throw new Error("Sourced ontology review requires a resident run and exact selected evidence.");
  }
  const readTargets = (events: readonly KnowledgeEvent[]) => targetsByChoice(events, selectedEvidence);
  await assertCurrent();
  const offered = readTargets(await ledger.readAll());
  await assertCurrent();
  const choices = Object.freeze([...offered].map(([id, target]) => Object.freeze({
    id,
    evidenceId: target.evidence.payload.evidenceId,
    ...(target.proposal === undefined
      ? { action: "propose" as const }
      : {
          action: "review" as const,
          assertionId: target.proposal.payload.assertionId,
          assertion: {
            subjectRef: target.proposal.payload.subjectRef?.slice(0, 512),
            predicate: target.proposal.payload.predicate.slice(0, 512),
            object: typeof target.proposal.payload.object === "string"
              ? target.proposal.payload.object.slice(0, 512) : target.proposal.payload.object
          }
        })
  })));

  return Object.freeze({
    tool,
    choices,
    async select(input: {
      readonly turn: ModelTurnResult;
      readonly invocationId: string;
      readonly completedEventId: string;
    }): Promise<{
      readonly evidence: KnowledgeEventOf<"evidence.ingested">;
      readonly proposal: KnowledgeEventOf<"assertion.proposed">;
    }> {
      const [call] = input.turn.message.toolCalls;
      if (input.turn.message.toolCalls.length !== 1 || call?.name !== tool.name) {
        throw new Error("The sourced model turn must select exactly one ontology action.");
      }
      const args = readActionArguments(call.argumentsJson);
      await assertCurrent();
      const events = await ledger.readAll();
      await assertCurrent();
      const audit = events.find((event) => event.id === input.completedEventId);
      if (audit?.type !== "agent.model-invocation.completed" ||
        audit.context.actor.kind !== "agent" || audit.context.actor.id !== actor.id ||
        audit.payload.runId !== runId || audit.payload.invocationId !== input.invocationId ||
        audit.payload.outputArtifactHash !== sourcedOntologyModelTurnHash(input.turn)) {
        throw new Error("The sourced ontology action must match the completed model turn.");
      }
      const current = readTargets(events);
      if (offered.size !== current.size || [...offered.keys()].some((id) => !current.has(id))) {
        throw new Error("The sourced ontology action choices changed.");
      }
      const target = current.get(args.choiceId);
      if (target === undefined || (target.proposal === undefined) !== (args.assertion !== undefined)) {
        throw new Error("The model selected an unavailable sourced ontology action.");
      }
      if (target.proposal !== undefined) {
        return Object.freeze({ evidence: target.evidence, proposal: target.proposal });
      }
      const { subjectRef, ...assertion } = args.assertion!;
      const prepared = await new EvidenceReviewService({ ledger, now }).prepareAssertionCandidate({
        ...assertion,
        ...(subjectRef === undefined ? {} : { subjectRef }),
        assertionId: `as_sourced_${digest(JSON.stringify([runId, target.evidence.id])).slice(0, 32)}`,
        evidenceId: target.evidence.payload.evidenceId,
        actor,
        modelInvocation: { runId, invocationId: input.invocationId, completedEventId: audit.id }
      }, { expectedGlobalEventCount: events.length });
      await assertCurrent();
      return Object.freeze({ evidence: target.evidence, proposal: prepared.event });
    }
  });
}

function readActionArguments(json: string): z.infer<typeof argsSchema> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("The sourced ontology action arguments are invalid.");
  }
  const parsed = argsSchema.safeParse(value);
  if (!parsed.success) throw new Error("The sourced ontology action arguments are invalid.");
  return parsed.data;
}

function targetsByChoice(
  events: readonly KnowledgeEvent[],
  selected: readonly SourcedInvestigationReviewEvidence[]
): Map<string, Target> {
  const pending: Target[] = [];
  const evidenceTargets: Target[] = [];
  for (const binding of selected) {
    const eligibility = evaluateEvidenceProposalEligibility(events, binding.evidenceId);
    const evidence = eligibility.evidence;
    if (!eligibility.selectable || evidence?.id !== binding.evidenceEventId ||
      evidence.payload.contentHash !== binding.contentHash ||
      !isAgentSecretSafeText(evidence.payload.evidenceId)) {
      throw new Error("Selected evidence is no longer eligible for sourced ontology review.");
    }
    evidenceTargets.push({ evidence });
    for (const event of events) {
      if (event.type !== "assertion.proposed" || event.payload.evidenceId !== binding.evidenceId) continue;
      const stream = events.filter((entry) => entry.streamId === event.streamId);
      const [first, accepted] = stream;
      if (first?.id !== event.id || event.sequence !== 1 ||
        event.streamId !== `assertion_${event.payload.assertionId}` ||
        event.context.causationId !== evidence.id || !isAgentSecretSafeText(event.payload.assertionId)) {
        throw new Error("Selected evidence has ambiguous assertion provenance.");
      }
      if (stream.length === 1) {
        pending.push({ evidence, proposal: event });
      } else if (stream.length !== 2 || accepted?.type !== "assertion.accepted" ||
        accepted.payload.assertionId !== event.payload.assertionId || accepted.context.causationId !== event.id ||
        accepted.context.actor.kind !== "human" || accepted.payload.acceptedBy !== accepted.context.actor.id) {
        throw new Error("Selected evidence has ambiguous assertion review state.");
      }
    }
  }
  const targets = pending.length === 0 ? evidenceTargets : pending;
  if (targets.length > 16) throw new Error("Narrow the evidence selection for sourced ontology review.");
  return new Map(targets.map((target) => [
    `choice_${digest(target.proposal?.id ?? target.evidence.id).slice(0, 32)}`,
    target
  ]));
}

export function sourcedOntologyModelTurnHash(turn: ModelTurnResult): `sha256:${string}` {
  return `sha256:${digest(JSON.stringify(turn))}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
