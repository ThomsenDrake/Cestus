import { createHash } from "node:crypto";
import type { KnowledgeEvent } from "./contracts.js";
import { buildGovernanceProjection } from "./governance-projection.js";

export const modelInputSegmentMinNormalizedLength = 40;

const segmentPattern = /[^\r\n]+(?:\r?\n(?!\r?\n)[^\r\n]+)*/g;

export function textContentHash(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function normalizeModelInputText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function normalizedTextContentHash(text: string): string | undefined {
  const normalized = normalizeModelInputText(text);
  return normalized.length === 0 ? undefined : textContentHash(normalized);
}

export function modelInputTextSegments(text: string): string[] {
  const segments: string[] = [];
  for (const match of text.matchAll(segmentPattern)) {
    const normalized = normalizeModelInputText(match[0]);
    if (normalized.length > 0) segments.push(normalized);
  }
  return segments;
}

export function modelInputSegmentHash(text: string): string | undefined {
  const normalized = normalizeModelInputText(text);
  if (normalized.length < modelInputSegmentMinNormalizedLength) return undefined;
  return textContentHash(normalized);
}

export function modelInputSegmentHashesForText(text: string): Set<string> {
  const hashes = new Set<string>();
  for (const segment of modelInputTextSegments(text)) {
    const hash = modelInputSegmentHash(segment);
    if (hash !== undefined) hashes.add(hash);
  }
  if (hashes.size === 0) {
    const whole = modelInputSegmentHash(text);
    if (whole !== undefined) hashes.add(whole);
  }
  return hashes;
}

export function hasRestrictedSegmentOverlap(
  segmentHashes: Iterable<string>,
  restrictedSegmentHashes: ReadonlySet<string>
): boolean {
  if (restrictedSegmentHashes.size === 0) return false;
  const distinct = segmentHashes instanceof Set ? segmentHashes : new Set(segmentHashes);
  if (distinct.size === 0) return false;
  let matched = 0;
  for (const hash of distinct) {
    if (restrictedSegmentHashes.has(hash)) matched += 1;
  }
  return matched * 2 >= distinct.size;
}

export function isWithheldModelInputPassageText(
  text: string,
  restricted: {
    readonly restrictedTextHashes?: ReadonlySet<string>;
    readonly restrictedSegmentHashes?: ReadonlySet<string>;
  }
): boolean {
  const restrictedText = restricted.restrictedTextHashes;
  const restrictedSegments = restricted.restrictedSegmentHashes;
  if ((restrictedText === undefined || restrictedText.size === 0) &&
    (restrictedSegments === undefined || restrictedSegments.size === 0)) {
    return false;
  }
  const normalized = normalizeModelInputText(text);
  if (normalized.length === 0) return false;
  if (restrictedText !== undefined && (restrictedText.has(textContentHash(text)) || restrictedText.has(textContentHash(normalized)))) {
    return true;
  }
  if (restrictedSegments !== undefined) {
    const wholeSegment = modelInputSegmentHash(normalized);
    if (wholeSegment !== undefined && restrictedSegments.has(wholeSegment)) return true;
  }
  for (const segment of modelInputTextSegments(text)) {
    if (restrictedText !== undefined && restrictedText.has(textContentHash(segment))) return true;
    if (restrictedSegments !== undefined) {
      const hash = modelInputSegmentHash(segment);
      if (hash !== undefined && restrictedSegments.has(hash)) return true;
    }
  }
  return false;
}

export function isWithheldModelInputDocumentText(
  text: string,
  restricted: {
    readonly restrictedTextHashes?: ReadonlySet<string>;
    readonly restrictedSegmentHashes?: ReadonlySet<string>;
  }
): boolean {
  const normalized = normalizeModelInputText(text);
  if (normalized.length === 0) return false;
  if (restricted.restrictedTextHashes !== undefined &&
    (restricted.restrictedTextHashes.has(textContentHash(text)) || restricted.restrictedTextHashes.has(textContentHash(normalized)))) {
    return true;
  }
  if (restricted.restrictedSegmentHashes !== undefined &&
    hasRestrictedSegmentOverlap(modelInputSegmentHashesForText(text), restricted.restrictedSegmentHashes)) {
    return true;
  }
  return false;
}

export function modelInputPrefixSegments(
  text: string,
  maxChars: number,
  mode: "raw" | "normalized"
): string[] {
  const segments: string[] = [];
  let normalizedOffset = 0;
  for (const match of text.matchAll(segmentPattern)) {
    const normalized = normalizeModelInputText(match[0]);
    if (normalized.length === 0) continue;
    if (mode === "raw") {
      if (match.index >= maxChars) break;
    } else {
      if (normalizedOffset >= maxChars) break;
      normalizedOffset += (normalizedOffset > 0 ? 1 : 0) + normalized.length;
    }
    segments.push(match[0]);
  }
  return segments;
}

export function hasWithheldModelInputPrefixSegment(
  text: string,
  maxChars: number,
  mode: "raw" | "normalized",
  isWithheldPassage: (text: string) => boolean
): boolean {
  return modelInputPrefixSegments(text, maxChars, mode).some(isWithheldPassage);
}

export function modelInputRestrictedEvidenceIds(events: readonly KnowledgeEvent[]): ReadonlySet<string> {
  const governance = buildGovernanceProjection(events);
  const restricted = new Set<string>();
  for (const [evidenceId, state] of governance.evidenceGovernance) {
    if (state.tombstoned || state.quarantined || state.currentTags.get("credential_risk")?.status === "active") {
      restricted.add(evidenceId);
    }
  }
  return restricted;
}

export function modelInputWithheldEvidenceIds(
  events: readonly KnowledgeEvent[],
  evidenceIds: Iterable<string>,
  options: {
    readonly restrictedTextHashes?: Iterable<string>;
    readonly evidenceTextHashes?: ReadonlyMap<string, Iterable<string>>;
    readonly restrictedSegmentHashes?: Iterable<string>;
    readonly evidenceSegmentHashes?: ReadonlyMap<string, Iterable<string>>;
    readonly evidenceSegmentSets?: ReadonlyMap<string, readonly Iterable<string>[]>;
  } = {}
): Set<string> {
  const restricted = modelInputRestrictedEvidenceIds(events);
  const contentHashes = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.type !== "evidence.ingested") continue;
    const hashes = contentHashes.get(event.payload.evidenceId) ?? new Set<string>();
    hashes.add(event.payload.contentHash);
    contentHashes.set(event.payload.evidenceId, hashes);
  }
  const restrictedContent = new Set<string>(options.restrictedTextHashes ?? []);
  for (const evidenceId of restricted) {
    for (const hash of contentHashes.get(evidenceId) ?? []) restrictedContent.add(hash);
  }
  const restrictedSegments = new Set<string>(options.restrictedSegmentHashes ?? []);
  const withheld = new Set<string>();
  for (const evidenceId of evidenceIds) {
    const own = [...(contentHashes.get(evidenceId) ?? []), ...(options.evidenceTextHashes?.get(evidenceId) ?? [])];
    const singleSegmentSet = options.evidenceSegmentHashes?.get(evidenceId);
    const segmentSets = options.evidenceSegmentSets?.get(evidenceId);
    const segmentOverlap =
      (singleSegmentSet !== undefined && hasRestrictedSegmentOverlap(singleSegmentSet, restrictedSegments)) ||
      (segmentSets !== undefined && segmentSets.some(set => hasRestrictedSegmentOverlap(set, restrictedSegments)));
    if (restricted.has(evidenceId) || own.some(hash => restrictedContent.has(hash)) || segmentOverlap) {
      withheld.add(evidenceId);
    }
  }
  return withheld;
}
