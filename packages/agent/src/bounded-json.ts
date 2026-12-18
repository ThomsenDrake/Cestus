/** First `{` through the last `}`. Shared by PRR negotiation, the investigation planner, and evidence triage. */
export function boundedJsonObject(text: string): string {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : text;
}
