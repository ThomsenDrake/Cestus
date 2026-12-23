export const BOILERPLATE_SEGMENT_MIN_CHARS = 40;
export const BOILERPLATE_OVERLAP_THRESHOLD = 0.75;
export const UNATTRIBUTED_AGENCY_BUCKET = "unattributed";
export const UNDATED_TIME_BUCKET = "undated";

export interface CorpusSelectionCandidate<T> {
  readonly passageId: string;
  readonly documentId: string;
  readonly producerAgency?: string | undefined;
  readonly yearMonth?: string | undefined;
  readonly earliestTimestamp?: string | undefined;
  readonly text: string;
  readonly matchedBy: ReadonlySet<"exact" | "bm25">;
  readonly retrieval?: "bm25" | "hybrid" | undefined;
  readonly score: number;
  readonly textBytes: number;
  readonly entryBytes: number;
  readonly value: T;
}

export interface CorpusPassageSelectionOptions {
  readonly maxPassages: number;
  readonly perDocumentQuota: number;
  readonly textBudgetBytes: number;
  readonly payloadBudgetBytes: number;
  readonly initialPayloadBytes: number;
}

export interface CorpusPassageSelectionResult<T> {
  readonly selected: readonly CorpusSelectionCandidate<T>[];
  readonly duplicateBoilerplate: number;
  readonly budgetOmitted: number;
}

export interface PassageFactsSignature {
  readonly amounts: ReadonlySet<string>;
  readonly numbers: ReadonlySet<string>;
  readonly dates: ReadonlySet<string>;
  readonly earliestYearMonth?: string | undefined;
}

interface BoilerplateFingerprint {
  readonly normalized: string;
  readonly paragraphSegments: ReadonlySet<string>;
  readonly lineSegments: ReadonlySet<string>;
  readonly windowSegments: ReadonlySet<string>;
}

interface PreparedCandidate<T> {
  readonly candidate: CorpusSelectionCandidate<T>;
  readonly agency: string;
  readonly timeBucket: string;
  readonly agencyTimeKey: string;
  readonly earliestSortKey: string;
  readonly factKey: string;
  readonly fingerprint: BoilerplateFingerprint;
}

const monthIndexByName: Readonly<Record<string, string>> = Object.freeze({
  jan: "01", january: "01", feb: "02", february: "02", mar: "03", march: "03",
  apr: "04", april: "04", may: "05", jun: "06", june: "06", jul: "07", july: "07",
  aug: "08", august: "08", sep: "09", sept: "09", september: "09",
  oct: "10", october: "10", nov: "11", november: "11", dec: "12", december: "12"
});
const monthNamesPattern = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const isoDatePattern = /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;
const isoYearMonthPattern = /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])\b/g;
const slashDatePattern = /\b(0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])[/-]((?:19|20)\d{2}|\d{2})\b/g;
const monthDayDatePattern = new RegExp(`\\b(${monthNamesPattern})\\.?\\s+(0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:,?\\s+((?:19|20)\\d{2}))?\\b`, "gi");
const dayMonthDatePattern = new RegExp(`\\b(0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNamesPattern})\\.?(?:,?\\s+((?:19|20)\\d{2}))?\\b`, "gi");
const monthYearDatePattern = new RegExp(`\\b(${monthNamesPattern})\\.?\\s+((?:19|20)\\d{2})\\b`, "gi");
const prefixCurrencyPattern = /(-?)(?:(\$|€|£)|\b(usd|eur|gbp)\b)\s*(-?\d[\d,]*(?:\.\d+)?)(?:(?:\s*(thousand|million|billion))|([kmb]))?\b/gi;
const suffixCurrencyPattern = /(?<![A-Za-z0-9])(-?\d[\d,]*(?:\.\d+)?)(?:\s*(thousand|million|billion))?\s*(dollars|usd|cents|euros|eur|pounds|gbp)\b/gi;
const plainNumberPattern = /(?:^|[\s(])(-?\d[\d,]*(?:\.\d+)?)(?:\s*(thousand|million|billion)\b)?(%?)|\b(\d[\d,]*(?:\.\d+)?)(?:\s*(thousand|million|billion)\b)?(%?)/gi;
const validYearMonthPattern = /^((?:19|20)\d{2})-(0[1-9]|1[0-2])$/;

export function normalizeBoilerplateText(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}

export function extractPassageFactsSignature(text: string): PassageFactsSignature {
  const dates = new Set<string>();
  const amounts = new Set<string>();
  const numbers = new Set<string>();
  const yearMonths: string[] = [];
  const recordDate = (token: string, ym?: string): string => {
    dates.add(token);
    if (ym !== undefined) yearMonths.push(ym);
    return " ";
  };
  let remaining = text.normalize("NFKC");
  remaining = remaining.replace(isoDatePattern, (_, y: string, m: string, d: string) => recordDate(`${y}-${m}-${d}`, `${y}-${m}`));
  remaining = remaining.replace(slashDatePattern, (_, m: string, d: string, y: string) => {
    const mm = m.padStart(2, "0");
    const dd = d.padStart(2, "0");
    return y.length === 4 ? recordDate(`${y}-${mm}-${dd}`, `${y}-${mm}`) : recordDate(`yy${y}-${mm}-${dd}`);
  });
  const recordMonthDay = (monthRaw: string, dayRaw: string, yearRaw?: string): string => {
    const mm = monthIndexByName[monthRaw.toLowerCase()];
    if (mm === undefined) return " ";
    const dd = dayRaw.padStart(2, "0");
    return yearRaw !== undefined ? recordDate(`${yearRaw}-${mm}-${dd}`, `${yearRaw}-${mm}`) : recordDate(`${mm}-${dd}`);
  };
  remaining = remaining.replace(monthDayDatePattern, (_, m: string, d: string, y?: string) => recordMonthDay(m, d, y));
  remaining = remaining.replace(dayMonthDatePattern, (_, d: string, m: string, y?: string) => recordMonthDay(m, d, y));
  remaining = remaining.replace(monthYearDatePattern, (_, m: string, y: string) => {
    const mm = monthIndexByName[m.toLowerCase()];
    return mm === undefined ? " " : recordDate(`${y}-${mm}`, `${y}-${mm}`);
  });
  remaining = remaining.replace(isoYearMonthPattern, (_, y: string, m: string) => recordDate(`${y}-${m}`, `${y}-${m}`));
  remaining = remaining.replace(
    prefixCurrencyPattern,
    (_, leadSign: string, symbol: string | undefined, code: string | undefined, rawNum: string, wordMult?: string, shortMult?: string) => {
      const value = canonicalNumericValue(`${leadSign}${rawNum}`, wordMult ?? shortMult);
      if (value !== undefined) amounts.add(`${canonicalCurrency(symbol ?? code ?? "$")}:${value}`);
      return " ";
    }
  );
  remaining = remaining.replace(suffixCurrencyPattern, (_, rawNum: string, wordMult: string | undefined, unit: string) => {
    const lowered = unit.toLowerCase();
    const value = canonicalNumericValue(rawNum, wordMult, lowered === "cents" ? 0.01 : 1);
    if (value !== undefined) amounts.add(`${canonicalCurrency(lowered)}:${value}`);
    return " ";
  });
  for (const match of remaining.matchAll(plainNumberPattern)) {
    const rawNum = match[1] ?? match[4];
    if (rawNum === undefined) continue;
    const value = canonicalNumericValue(rawNum, match[2] ?? match[5]);
    if (value !== undefined) numbers.add(`${value}${match[3] ?? match[6] ?? ""}`);
  }
  yearMonths.sort();
  return Object.freeze({ amounts, numbers, dates, ...(yearMonths[0] === undefined ? {} : { earliestYearMonth: yearMonths[0] }) });
}

export function extractYearMonthFromText(text: string): string | undefined {
  return extractPassageFactsSignature(text).earliestYearMonth;
}

export function deduplicateCleanPassages<T>(
  candidates: readonly CorpusSelectionCandidate<T>[]
): { readonly kept: readonly CorpusSelectionCandidate<T>[]; readonly duplicateBoilerplate: number } {
  const { kept, duplicateBoilerplate } = deduplicatePrepared(candidates.map(prepareCandidate).sort(comparePreparedCanonical));
  return { kept: kept.map((entry) => entry.candidate), duplicateBoilerplate };
}

export function selectCorpusPassages<T>(
  candidates: readonly CorpusSelectionCandidate<T>[],
  options: CorpusPassageSelectionOptions
): CorpusPassageSelectionResult<T> {
  const { kept, duplicateBoilerplate } = deduplicatePrepared(candidates.map(prepareCandidate).sort(comparePreparedCanonical));
  const distinctDocuments = new Set(kept.map((entry) => entry.candidate.documentId)).size;
  const perDocCap = distinctDocuments > 1 ? options.perDocumentQuota : options.maxPassages;
  const selected: CorpusSelectionCandidate<T>[] = [];
  const remaining = [...kept];
  const agencyCounts = new Map<string, number>();
  const timeBucketCounts = new Map<string, number>();
  const agencyTimeCounts = new Map<string, number>();
  const docCounts = new Map<string, number>();
  let textBytes = 0;
  let payloadBytes = options.initialPayloadBytes;

  while (selected.length < options.maxPassages && remaining.length > 0) {
    let bestIndex = -1;
    let bestEntry: PreparedCandidate<T> | undefined;
    for (let index = 0; index < remaining.length; index += 1) {
      const entry = remaining[index]!;
      if ((docCounts.get(entry.candidate.documentId) ?? 0) >= perDocCap) continue;
      if (textBytes + entry.candidate.textBytes > options.textBudgetBytes ||
        payloadBytes + entry.candidate.entryBytes > options.payloadBudgetBytes) continue;
      if (bestEntry === undefined || compareDiversityStep(entry, bestEntry, agencyCounts, timeBucketCounts, docCounts, agencyTimeCounts) < 0) {
        bestEntry = entry;
        bestIndex = index;
      }
    }
    if (bestIndex === -1 || bestEntry === undefined) break;
    remaining.splice(bestIndex, 1);
    selected.push(bestEntry.candidate);
    textBytes += bestEntry.candidate.textBytes;
    payloadBytes += bestEntry.candidate.entryBytes;
    agencyCounts.set(bestEntry.agency, (agencyCounts.get(bestEntry.agency) ?? 0) + 1);
    timeBucketCounts.set(bestEntry.timeBucket, (timeBucketCounts.get(bestEntry.timeBucket) ?? 0) + 1);
    agencyTimeCounts.set(bestEntry.agencyTimeKey, (agencyTimeCounts.get(bestEntry.agencyTimeKey) ?? 0) + 1);
    docCounts.set(bestEntry.candidate.documentId, (docCounts.get(bestEntry.candidate.documentId) ?? 0) + 1);
  }
  return { selected, duplicateBoilerplate, budgetOmitted: remaining.length };
}

function deduplicatePrepared<T>(
  prepared: readonly PreparedCandidate<T>[]
): { readonly kept: PreparedCandidate<T>[]; readonly duplicateBoilerplate: number } {
  const kept: PreparedCandidate<T>[] = [];
  const byFactKey = new Map<string, PreparedCandidate<T>[]>();
  let duplicateBoilerplate = 0;
  for (const entry of prepared) {
    const bucket = byFactKey.get(entry.factKey);
    if (bucket !== undefined && bucket.some((canonical) => isNearDuplicateBoilerplate(entry.fingerprint, canonical.fingerprint))) {
      duplicateBoilerplate += 1;
      continue;
    }
    kept.push(entry);
    if (bucket === undefined) byFactKey.set(entry.factKey, [entry]);
    else bucket.push(entry);
  }
  return { kept, duplicateBoilerplate };
}

function prepareCandidate<T>(candidate: CorpusSelectionCandidate<T>): PreparedCandidate<T> {
  const facts = extractPassageFactsSignature(candidate.text);
  const agency = candidate.producerAgency?.trim() || UNATTRIBUTED_AGENCY_BUCKET;
  const explicitYm = candidate.yearMonth !== undefined && validYearMonthPattern.test(candidate.yearMonth)
    ? candidate.yearMonth
    : undefined;
  const timeBucket = explicitYm ?? facts.earliestYearMonth ?? UNDATED_TIME_BUCKET;
  const earliestSortKey = timeBucket !== UNDATED_TIME_BUCKET
    ? `0:${timeBucket}`
    : candidate.earliestTimestamp
      ? `1:${candidate.earliestTimestamp}`
      : "2:";
  return {
    candidate,
    agency,
    timeBucket,
    agencyTimeKey: `${agency}\0${timeBucket}`,
    earliestSortKey,
    factKey: JSON.stringify([[...facts.amounts].sort(), [...facts.numbers].sort(), [...facts.dates].sort()]),
    fingerprint: extractBoilerplateFingerprint(candidate.text)
  };
}

function extractBoilerplateFingerprint(text: string): BoilerplateFingerprint {
  const normalized = normalizeBoilerplateText(text);
  const paragraphSegments = collectSegments(text.split(/\r?\n[ \t]*\r?\n+/));
  const lineSegments = collectSegments(text.split(/\r?\n/));
  const windowSegments = new Set<string>();
  if (normalized.length >= BOILERPLATE_SEGMENT_MIN_CHARS) {
    const maxStart = normalized.length - BOILERPLATE_SEGMENT_MIN_CHARS;
    for (let index = 0; index <= maxStart; index += 1) {
      if (index === 0 || normalized[index - 1] === " ") {
        windowSegments.add(normalized.slice(index, index + BOILERPLATE_SEGMENT_MIN_CHARS));
      }
    }
    windowSegments.add(normalized.slice(maxStart));
  }
  return { normalized, paragraphSegments, lineSegments, windowSegments };
}

function collectSegments(parts: readonly string[]): ReadonlySet<string> {
  const segments = new Set<string>();
  for (const part of parts) {
    const segment = normalizeBoilerplateText(part);
    if (segment.length >= BOILERPLATE_SEGMENT_MIN_CHARS) segments.add(segment);
  }
  return segments;
}

function isNearDuplicateBoilerplate(candidate: BoilerplateFingerprint, canonical: BoilerplateFingerprint): boolean {
  if (candidate.normalized.length > 0 && candidate.normalized === canonical.normalized) return true;
  if (hasSegmentOverlap(candidate.paragraphSegments, canonical.paragraphSegments)) return true;
  if (hasSegmentOverlap(candidate.lineSegments, canonical.lineSegments)) return true;
  return candidate.windowSegments.size >= 4 &&
    segmentOverlapRatio(candidate.windowSegments, canonical.windowSegments) >= BOILERPLATE_OVERLAP_THRESHOLD;
}

function hasSegmentOverlap(candidate: ReadonlySet<string>, canonical: ReadonlySet<string>): boolean {
  if (candidate.size === 0 || canonical.size === 0) return false;
  if (candidate.size < 2 && canonical.size <= candidate.size) return false;
  return segmentOverlapRatio(candidate, canonical) >= BOILERPLATE_OVERLAP_THRESHOLD;
}

function segmentOverlapRatio(candidate: ReadonlySet<string>, canonical: ReadonlySet<string>): number {
  let matched = 0;
  for (const segment of candidate) {
    if (canonical.has(segment)) matched += 1;
  }
  return matched / candidate.size;
}

function provenanceRank<T>(candidate: CorpusSelectionCandidate<T>): number {
  const hasExact = candidate.matchedBy.has("exact");
  const isHybrid = candidate.retrieval === "hybrid";
  if (hasExact && isHybrid) return 4;
  if (hasExact && candidate.matchedBy.has("bm25")) return 3;
  if (hasExact) return 2;
  return isHybrid ? 1 : 0;
}

function comparePreparedCanonical<T>(left: PreparedCandidate<T>, right: PreparedCandidate<T>): number {
  return provenanceRank(right.candidate) - provenanceRank(left.candidate) ||
    right.candidate.score - left.candidate.score ||
    left.earliestSortKey.localeCompare(right.earliestSortKey) ||
    left.candidate.passageId.localeCompare(right.candidate.passageId);
}

function compareDiversityStep<T>(
  left: PreparedCandidate<T>,
  right: PreparedCandidate<T>,
  agencyCounts: ReadonlyMap<string, number>,
  timeBucketCounts: ReadonlyMap<string, number>,
  docCounts: ReadonlyMap<string, number>,
  agencyTimeCounts: ReadonlyMap<string, number>
): number {
  return ((agencyCounts.get(left.agency) ?? 0) - (agencyCounts.get(right.agency) ?? 0)) ||
    ((timeBucketCounts.get(left.timeBucket) ?? 0) - (timeBucketCounts.get(right.timeBucket) ?? 0)) ||
    ((docCounts.get(left.candidate.documentId) ?? 0) - (docCounts.get(right.candidate.documentId) ?? 0)) ||
    ((agencyTimeCounts.get(left.agencyTimeKey) ?? 0) - (agencyTimeCounts.get(right.agencyTimeKey) ?? 0)) ||
    comparePreparedCanonical(left, right);
}

function canonicalCurrency(raw: string): string {
  const lowered = raw.toLowerCase();
  if (lowered === "$" || lowered === "usd" || lowered === "dollars" || lowered === "cents") return "usd";
  if (lowered === "€" || lowered === "eur" || lowered === "euros") return "eur";
  if (lowered === "£" || lowered === "gbp" || lowered === "pounds") return "gbp";
  return lowered;
}

function canonicalNumericValue(raw: string, multiplier?: string, extraScale = 1): string | undefined {
  const parsed = Number(raw.replace(/,/g, "").replace(/^--/, "-"));
  if (!Number.isFinite(parsed)) return undefined;
  const lowered = multiplier?.toLowerCase();
  const mult = lowered === "k" || lowered === "thousand" ? 1e3
    : lowered === "m" || lowered === "million" ? 1e6
      : lowered === "b" || lowered === "billion" ? 1e9 : 1;
  const scaled = Number((parsed * mult * extraScale).toPrecision(12));
  return Object.is(scaled, -0) ? "0" : String(scaled);
}
