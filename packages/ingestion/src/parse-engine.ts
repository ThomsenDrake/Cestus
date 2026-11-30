import {
  mistralOcrEndpoint,
  mistralOcrModel
} from "../../ontology/src/extraction-contracts.js";
import type { AppendableKnowledgeEvent, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { hasOcrRejectionAfter } from "./ocr-approval.js";

export type ParseEngineMode = "mistral-ocr" | "poppler-with-approval";
export type ParseEngineEvent = KnowledgeEventOf<"ingestion.parse-engine.configured">;

const defaultActor = { id: "actor_local_workspace_bootstrap", kind: "system" as const, label: "Local Workspace Bootstrap" };

export function parseEngineStreamId(workspaceId: string): string {
  return `ingestion_parse_engine_${workspaceId}`;
}

export function latestParseEngine(events: readonly KnowledgeEvent[], workspaceId: string): {
  readonly mode: ParseEngineMode;
  readonly event?: ParseEngineEvent;
  readonly approved: boolean;
} {
  const event = [...events].reverse().find((candidate): candidate is ParseEngineEvent =>
    candidate.type === "ingestion.parse-engine.configured" && candidate.payload.workspaceId === workspaceId);
  if (event === undefined) return { mode: "poppler-with-approval", approved: false };
  const approved = event.payload.engine === "mistral-ocr"
    && event.payload.modelAlias === mistralOcrModel
    && event.payload.regionRetention !== undefined
    && event.payload.regionRetention.trim().length > 0
    && event.context.actor.kind === "human";
  return { mode: event.payload.engine, event, approved };
}

export async function recordDefaultParseEngine(ledger: EventLedger, workspaceId: string, now = new Date().toISOString()): Promise<void> {
  const streamId = parseEngineStreamId(workspaceId);
  const existing = await ledger.readStream(streamId);
  if (existing.some((event) => event.type === "ingestion.parse-engine.configured")) return;
  await ledger.append({
    type: "ingestion.parse-engine.configured",
    version: 1,
    streamId,
    context: {
      actor: defaultActor,
      occurredAt: now,
      correlationId: `corr_parse_engine_${workspaceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      workspaceId,
      engine: "mistral-ocr",
      configuredBy: defaultActor.id,
      configuredAt: now
    }
  } as AppendableKnowledgeEvent<"ingestion.parse-engine.configured">, { expectedNextSequence: existing.length + 1 });
}

export async function configureParseEngine(input: {
  readonly ledger: EventLedger;
  readonly human: { readonly id: string; readonly kind: "human"; readonly label: string };
  readonly workspaceId: string;
  readonly engine: ParseEngineMode;
  readonly regionRetention?: string;
  readonly now?: () => string;
}): Promise<ParseEngineEvent | "approval" | "blocked"> {
  if (input.human.kind !== "human") return "approval";
  if (input.engine === "mistral-ocr" && (input.regionRetention === undefined || input.regionRetention.trim().length === 0)) return "approval";
  const now = (input.now ?? (() => new Date().toISOString()))();
  const payload = {
    workspaceId: input.workspaceId,
    engine: input.engine,
    configuredBy: input.human.id,
    configuredAt: now,
    ...(input.engine === "mistral-ocr"
      ? { regionRetention: input.regionRetention!, endpoint: mistralOcrEndpoint, modelAlias: mistralOcrModel }
      : {})
  };
  const streamId = parseEngineStreamId(input.workspaceId);
  const existing = await input.ledger.readStream(streamId);
  const latest = [...existing].reverse().find((event): event is ParseEngineEvent => event.type === "ingestion.parse-engine.configured");
  if (latest !== undefined && sameEngineChoice(latest.payload, payload)
    && (input.engine !== "mistral-ocr" || !hasOcrRejectionAfter(await input.ledger.readAll(), latest))) return latest;
  try {
    const appended = await input.ledger.append({
      type: "ingestion.parse-engine.configured",
      version: 1,
      streamId,
      context: {
        actor: input.human,
        occurredAt: now,
        correlationId: `corr_parse_engine_${input.workspaceId}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      },
      payload
    } as AppendableKnowledgeEvent<"ingestion.parse-engine.configured">, { expectedNextSequence: existing.length + 1 });
    return appended.type === "ingestion.parse-engine.configured" ? appended : "blocked";
  } catch {
    return "blocked";
  }
}

function sameEngineChoice(existing: ParseEngineEvent["payload"], next: ParseEngineEvent["payload"]): boolean {
  const { configuredAt: _left, ...left } = existing;
  const { configuredAt: _right, ...right } = next;
  return JSON.stringify(left) === JSON.stringify(right);
}
