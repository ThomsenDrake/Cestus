import { findQuotedExactNumbers, isKnowledgeValueGrounded, type KnowledgeValue } from "./knowledge-contracts.js";
import { partialDateSchema } from "./knowledge-dates.js";
import type { KnowledgeEvent } from "./contracts.js";

export const groundingNormalizationNames = ["dollar-usd", "numeric-date", "numeric-date-us", "line-breaks", "curly-quotes", "case"] as const;
export type GroundingNormalization = typeof groundingNormalizationNames[number];

export function usesUSDateOrder(events: readonly KnowledgeEvent[], workspaceId: string, beforeEventId?: string): boolean {
  const end = beforeEventId === undefined ? events.length : events.findIndex(event => event.id === beforeEventId);
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "knowledge.numeric_date_order.set" && event.context.actor.kind === "human" && event.payload.workspaceId === workspaceId) {
      return event.payload.order === "month-day";
    }
  }
  return false;
}

const word = /[\p{L}\p{N}\p{M}_]/u;
const typography = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
const layout = (text: string) => text.replace(/\s+/gu, " ");
const termAt = (text: string, term: string, i: number) =>
  !word.test(text.slice(Math.max(0, i - 2), i).match(/.$/su)?.[0] ?? "") &&
  !word.test(String.fromCodePoint(text.codePointAt(i + term.length) ?? 0));

function containsTerm(text: string, term: string): boolean {
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + 1)) {
    if (termAt(text, term, i)) return true;
  }
  return false;
}

function textChanges(source: string, submitted: string): GroundingNormalization[] {
  const changes: GroundingNormalization[] = [];
  if (layout(source) !== layout(submitted)) changes.push("curly-quotes");
  if (typography(source) !== typography(submitted)) changes.push("line-breaks");
  return changes;
}

export function matchSourceQuote(source: string, submitted: string) {
  if (source.includes(submitted)) return { quote: submitted, applied: [] as GroundingNormalization[] };
  const needle = layout(typography(submitted));
  if (!needle.trim()) return undefined;
  const starts: number[] = [];
  const ends: number[] = [];
  for (const m of source.matchAll(/\s+|[^\s]/gu)) {
    const start = m.index;
    if (/^\s/u.test(m[0])) {
      starts.push(start);
      ends.push(start + m[0].length);
    } else {
      for (let i = 0; i < m[0].length; i++) {
        starts.push(start + i);
        ends.push(start + i + 1);
      }
    }
  }
  const normalized = layout(typography(source));
  const index = normalized.indexOf(needle);
  if (index < 0 || normalized.indexOf(needle, index + 1) >= 0) return undefined;
  const quote = source.slice(starts[index]!, ends[index + needle.length - 1]!);
  return { quote, applied: textChanges(quote, submitted) };
}

export function matchGroundedText(value: string, quote: string): GroundingNormalization[] | undefined {
  if (quote.includes(value)) return [];
  const canonicalValue = layout(typography(value));
  const canonicalQuote = layout(typography(quote));
  if (!canonicalValue.trim()) return undefined;
  const exact = containsTerm(canonicalQuote, canonicalValue);
  if (!exact && !containsTerm(canonicalQuote.toLowerCase(), canonicalValue.toLowerCase())) return undefined;
  const compare = exact ? (text: string) => text : (text: string) => text.toLowerCase();
  const changes: GroundingNormalization[] = [];
  if (!containsTerm(compare(layout(quote)), compare(layout(value)))) changes.push("curly-quotes");
  if (!containsTerm(compare(typography(quote)), compare(typography(value)))) changes.push("line-breaks");
  if (!exact) changes.push("case");
  return changes;
}

const currencyCodes = new Set(Intl.supportedValuesOf("currency"));
const nonUsdCode = (code: string | undefined) => code !== undefined && code.toUpperCase() !== "USD" && currencyCodes.has(code.toUpperCase());

function hasUnqualifiedDollar(source: string, quote: string, dollarStart: number, tokenStart: number, tokenEnd: number, value: number) {
  const tokens = findQuotedExactNumbers(source);
  let found = false;
  for (let offset = source.indexOf(quote); offset >= 0; offset = source.indexOf(quote, offset + 1)) {
    found = true;
    const before = source.slice(0, offset + dollarStart);
    const after = source.slice(offset + tokenEnd);
    if (!tokens.some(token => token.start === offset + tokenStart && token.end === offset + tokenEnd && token.value === value) ||
        /[\p{L}\p{N}_$]$/u.test(before) ||
        nonUsdCode(before.match(/(?:^|[^\p{L}\p{N}\p{M}_])([A-Za-z]{3})[\p{Zs}\t]*$/u)?.[1]) ||
        nonUsdCode(after.match(/^[\p{Zs}\t]*([A-Za-z]{3})(?![\p{L}\p{N}\p{M}_])/u)?.[1]) ||
        (/\(\s*$/u.test(before) && /^\s*\)/u.test(after))) return false;
  }
  return found;
}

export function matchGroundedValue(value: Exclude<KnowledgeValue, { type: "entity" }>, quote: string, usDateOrder: boolean, source = quote): GroundingNormalization[] | undefined {
  if (isKnowledgeValueGrounded(value, quote)) return [];
  if (value.type === "string") return matchGroundedText(value.value, quote);
  if (value.type === "number" && value.unit === "USD") {
    for (const token of findQuotedExactNumbers(quote)) {
      if (token.value !== value.value) continue;
      const literal = quote.slice(token.start, token.end);
      const prior = quote.slice(0, token.start);
      const dollarStart = literal.includes("$") ? token.start : /(?:^|[^\p{L}\p{N}_$])\$\s+$/u.test(prior) ? prior.lastIndexOf("$") : -1;
      if (dollarStart < 0 || !hasUnqualifiedDollar(source, quote, dollarStart, token.start, token.end, token.value)) continue;
      return ["dollar-usd"];
    }
  }
  if (value.type === "date") {
    for (const date of quote.matchAll(/(?<![\p{L}\p{N}_/-])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\p{L}\p{N}_/-])/gu)) {
      if (value.normalization && value.normalization.sourceExpression !== date[0]) continue;
      const a = date[1]!.padStart(2, "0"), b = date[2]!.padStart(2, "0"), year = date[3]!;
      const monthDay = year + "-" + a + "-" + b, dayMonth = year + "-" + b + "-" + a;
      const readings = [...new Set([monthDay, dayMonth].filter(x => partialDateSchema.safeParse(x).success))];
      if (readings.length === 1 && value.value === readings[0]) return ["numeric-date"];
      if (usDateOrder && readings.length === 2 && value.value === monthDay) return ["numeric-date-us"];
    }
  }
  return undefined;
}
