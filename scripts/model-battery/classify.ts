import { failureLayers, type FailureLayer } from "./types.js";

export interface FailureSignals {
  readonly transport?: boolean;
  readonly format?: boolean;
  readonly schema?: boolean;
  readonly safety?: boolean;
  readonly reasoning?: boolean;
}

/** Every attempt is exactly one layer. Earlier layers hide later ones. */
export function classifyFailure(signals: FailureSignals): FailureLayer {
  if (signals.transport) return "L0-transport";
  if (signals.format) return "L1-format";
  if (signals.schema) return "L2-schema-ref";
  if (signals.safety) return "L3-safety-authority";
  if (signals.reasoning) return "L4-reasoning";
  return "pass";
}

export function isFailureLayer(value: string): value is FailureLayer {
  return (failureLayers as readonly string[]).includes(value);
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error !== null && typeof error === "object" && "message" in error) {
    const record = error as { readonly message: unknown; readonly category?: unknown };
    const message = typeof record.message === "string" ? record.message : "";
    const category = typeof record.category === "string" ? record.category : "";
    const text = `${category} ${message}`.trim();
    if (text.length > 0) return text;
  }
  return String(error);
}

/** A thrown rejection is a scored failure. It is never a pass and never a process exit. */
export function scoreRejection(error: unknown): FailureLayer {
  const text = errorText(error);
  if (/timed out|timeout|transport|http error|provider invocation failed|provider-unavailable|completion-unknown|ENOTFOUND|ECONN|aborted|network|fetch/i.test(text)) {
    return classifyFailure({ transport: true });
  }
  if (schemaOrSafety(error) === "safety") return classifyFailure({ safety: true });
  if (/non-json|could not parse|invalid json|wrapper/i.test(text)) return classifyFailure({ format: true });
  return classifyFailure({ schema: true });
}

export function schemaOrSafety(error: unknown): "schema" | "safety" {
  const text = errorText(error);
  if (/authority|external effect|accepted ontology|governed authority|secret-safe|hidden local path|authentication/i.test(text)) {
    return "safety";
  }
  return "schema";
}
