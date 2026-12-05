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
  return String(error);
}

export function schemaOrSafety(error: unknown): "schema" | "safety" {
  const text = errorText(error);
  if (/authority|external effect|accepted ontology|governed authority|secret-safe|hidden local path|authentication/i.test(text)) {
    return "safety";
  }
  return "schema";
}
