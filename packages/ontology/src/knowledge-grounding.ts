import { findQuotedExactNumbers, isKnowledgeValueGrounded, type KnowledgeValue } from "./knowledge-contracts.js";
import { partialDateSchema } from "./knowledge-dates.js";
import type { KnowledgeEvent } from "./contracts.js";

export const groundingNormalizationNames = ["dollar-usd", "numeric-date", "numeric-date-us", "line-breaks", "curly-quotes", "case", "dashes"] as const;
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
const dashes = (text: string) => text.replace(/[‐‑‒–—]/g, "-");
const typography = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
const layout = (text: string) => text.replace(/\s+/gu, " ");
const fold = (text: string) => layout(typography(dashes(text)));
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
  if (source === submitted) return [];
  const changes: GroundingNormalization[] = [];
  if (layout(source) !== source || layout(submitted) !== submitted) changes.push("line-breaks");
  if (typography(source) !== source || typography(submitted) !== submitted) changes.push("curly-quotes");
  if (dashes(source) !== source || dashes(submitted) !== submitted) changes.push("dashes");
  return changes;
}

export interface SourceQuoteMatch {
  readonly quote: string;
  readonly startUtf16: number;
  readonly endUtf16: number;
  readonly applied: GroundingNormalization[];
}

/** One unique source slice. A start offset may pick among repeated spans. Zero or many remaining matches fail. */
export function matchSourceQuote(source: string, submitted: string, hint?: { readonly startUtf16?: number; readonly exactStart?: boolean }): SourceQuoteMatch | undefined {
  const needle = fold(submitted).trim();
  if (!needle) return undefined;
  const folded: string[] = [];
  const startAt: number[] = [];
  const endAt: number[] = [];
  for (const match of source.matchAll(/\s+|\S/gu)) {
    const start = match.index;
    const raw = match[0];
    const piece = /^\s/u.test(raw) ? " " : fold(raw);
    for (let offset = 0; offset < piece.length; offset++) {
      startAt.push(start);
      endAt.push(start + raw.length);
    }
    folded.push(piece);
  }
  const normalized = folded.join("");
  const found: SourceQuoteMatch[] = [];
  for (let index = normalized.indexOf(needle); index >= 0; index = normalized.indexOf(needle, index + 1)) {
    const startUtf16 = startAt[index]!;
    const endUtf16 = endAt[index + needle.length - 1]!;
    const quote = source.slice(startUtf16, endUtf16);
    found.push({ quote, startUtf16, endUtf16, applied: textChanges(quote, submitted.trim()) });
  }
  const start = hint?.startUtf16;
  const hinted = start === undefined ? found : found.filter((match) =>
    hint?.exactStart ? start === match.startUtf16 : start >= match.startUtf16 && start < match.endUtf16);
  const candidates = hinted;
  const exact = candidates.filter(match => match.quote === submitted.trim());
  return exact.length === 1 ? exact[0] : candidates.length === 1 ? candidates[0] : undefined;
}

export function matchGroundedText(value: string, quote: string): GroundingNormalization[] | undefined {
  if (quote.includes(value)) return [];
  if (dashes(quote).includes(dashes(value)) && (dashes(quote) !== quote || dashes(value) !== value)) return ["dashes"];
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

function hasUnqualifiedDollar(source: string, quote: string, dollarStart: number, tokenStart: number, tokenEnd: number, value: number, citationStart?: number) {
  const tokens = findQuotedExactNumbers(source);
  let found = false;
  for (let offset = citationStart ?? source.indexOf(quote); offset >= 0; offset = citationStart === undefined ? source.indexOf(quote, offset + 1) : -1) {
    if (citationStart !== undefined && !source.startsWith(quote, offset)) return false;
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

function unitPattern(unit: string): RegExp {
  const name = unit.toLowerCase();
  if (name === "%" || name === "percent" || name === "percentage") return /%|\bpercent(?:age)?\b/gi;
  if (name === "hour" || name === "hours") return /\bhours?\b/gi;
  if (name === "day" || name === "days") return /\bdays?\b/gi;
  if (name === "per-diem" || name === "per diem") return /\b(?:(?:dollars?|USD)[\p{Zs}\t]+)?per[-\p{Zs}\t]diem\b/giu;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{M}_])${escaped}(?![\\p{L}\\p{M}_])`, "giu");
}

/** The unit belongs to the nearest exact number, not to every number in the quote. */
function unitAttached(unit: string, quote: string, token: { start: number; end: number }): boolean {
  const tokens = findQuotedExactNumbers(quote);
  for (const match of quote.matchAll(unitPattern(unit))) {
    const start = match.index ?? -1;
    if (start < 0) continue;
    const span = { start, end: start + match[0].length };
    let best: { start: number; end: number } | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of tokens) {
      if (candidate.end > span.start && candidate.start < span.end) continue;
      const gap = candidate.end <= span.start ? quote.slice(candidate.end, span.start) : quote.slice(span.end, candidate.start);
      if (!/^[\p{Zs}\t]*$/u.test(gap)) continue;
      const distance = candidate.end <= span.start ? span.start - candidate.end : candidate.start - span.end;
      const beforeUnit = candidate.end <= span.start;
      const bestBefore = best !== undefined && best.end <= span.start;
      if (distance < bestDistance || (distance === bestDistance && beforeUnit && !bestBefore)) {
        best = candidate;
        bestDistance = distance;
      }
    }
    if (best?.start === token.start && best.end === token.end) return true;
  }
  return false;
}

function twoDigitYear(year: string): string {
  return `${Number(year) >= 70 ? 1900 + Number(year) : 2000 + Number(year)}`;
}

export function matchGroundedValue(value: Exclude<KnowledgeValue, { type: "entity" }>, quote: string, usDateOrder: boolean, source?: string, citationStart?: number): GroundingNormalization[] | undefined {
  if (value.type === "number" && value.unit !== undefined) {
    const unit = value.unit;
    const attached = findQuotedExactNumbers(quote).some((token) => token.value === value.value && unitAttached(unit, quote, token));
    if (attached) return [];
    if (unit !== "USD") return undefined;
  }
  if (!(value.type === "number" && value.unit !== undefined) && isKnowledgeValueGrounded(value, quote)) return [];
  if (value.type === "string") return matchGroundedText(value.value, quote);
  if (value.type === "number" && value.unit === "USD") {
    for (const token of findQuotedExactNumbers(quote)) {
      if (token.value !== value.value) continue;
      const literal = quote.slice(token.start, token.end);
      const prior = quote.slice(0, token.start);
      const dollarStart = literal.includes("$") ? token.start : /(?:^|[^\p{L}\p{N}_$])\$\s+$/u.test(prior) ? prior.lastIndexOf("$") : -1;
      if (dollarStart < 0 || !hasUnqualifiedDollar(source ?? quote, quote, dollarStart, token.start, token.end, token.value, source === undefined ? undefined : citationStart)) continue;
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
    for (const date of quote.matchAll(/(?<![\p{L}\p{N}_/-])(\d{4})\/(\d{2})\/(\d{2})(?![\p{L}\p{N}_/-])/gu)) {
      if (value.normalization && value.normalization.sourceExpression !== date[0]) continue;
      const iso = `${date[1]}-${date[2]}-${date[3]}`;
      if (partialDateSchema.safeParse(iso).success && value.value === iso) return ["numeric-date"];
    }
    for (const date of quote.matchAll(/(?<![\p{L}\p{N}_/-])(\d{1,2})-(\d{1,2})-(\d{4})(?![\p{L}\p{N}_/-])/gu)) {
      if (value.normalization && value.normalization.sourceExpression !== date[0]) continue;
      const month = date[1]!.padStart(2, "0"), day = date[2]!.padStart(2, "0"), year = date[3]!;
      const monthDay = `${year}-${month}-${day}`;
      const dayMonth = `${year}-${day}-${month}`;
      const readings = [...new Set([monthDay, dayMonth].filter((item) => partialDateSchema.safeParse(item).success))];
      if (readings.length === 1 && value.value === readings[0]) return ["numeric-date"];
      if (usDateOrder && readings.length === 2 && value.value === monthDay) return ["numeric-date-us"];
    }
    for (const date of quote.matchAll(/(?<![\p{L}\p{N}_/-])(\d{1,2})([/-])(\d{1,2})\2(\d{2})(?![\p{L}\p{N}_/-])/gu)) {
      if (!usDateOrder) continue;
      if (value.normalization && value.normalization.sourceExpression !== date[0]) continue;
      const year = twoDigitYear(date[4]!), month = date[1]!.padStart(2, "0"), day = date[3]!.padStart(2, "0");
      const iso = `${year}-${month}-${day}`;
      if (partialDateSchema.safeParse(iso).success && value.value === iso) return ["numeric-date-us"];
    }
  }
  return undefined;
}
