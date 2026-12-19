const fencedJsonObject = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/;

/**
 * Unwrap a model response that is only a JSON object, or only one markdown
 * fence around that object. Prose before or after the object stays in place
 * so callers fail the parse instead of dropping it.
 */
export function boundedJsonObject(text: string): string {
  const trimmed = text.trim();
  const fenced = fencedJsonObject.exec(trimmed);
  if (fenced !== null) {
    const inner = fenced[1]?.trim() ?? "";
    return inner.startsWith("{") && inner.endsWith("}") ? inner : text;
  }
  return trimmed.startsWith("{") && trimmed.endsWith("}") ? trimmed : text;
}
