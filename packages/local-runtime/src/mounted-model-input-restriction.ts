import type { ContentHash } from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { extractionMediaType } from "../../ontology/src/extraction-contracts.js";
import {
  isWithheldModelInputDocumentText,
  isWithheldModelInputPassageText,
  modelInputRestrictedEvidenceIds,
  modelInputSegmentHash,
  modelInputSegmentHashesForText,
  modelInputTextSegments,
  modelInputWithheldEvidenceIds,
  normalizedTextContentHash,
  textContentHash
} from "../../ontology/src/model-input-restriction.js";
import {
  createVerifiedExtractionCache,
  type VerifiedExtractionCache
} from "../../ontology/src/verified-extraction-cache.js";

interface ExtractionContentHashes {
  readonly textHashes: ReadonlySet<string>;
  readonly restrictedSegmentHashes: ReadonlySet<string>;
  readonly candidateSegmentHashes: ReadonlySet<string>;
}

export interface MountedModelInputRestrictionCache {
  readonly extractionHashes: Map<string, Promise<ExtractionContentHashes | undefined>>;
  readonly verifiedExtractions: VerifiedExtractionCache;
}

export function createMountedModelInputRestrictionCache(
  verifiedExtractions: VerifiedExtractionCache = createVerifiedExtractionCache()
): MountedModelInputRestrictionCache {
  return { extractionHashes: new Map(), verifiedExtractions };
}

export interface MountedModelInputRestriction {
  readonly withheldEvidenceIds: ReadonlySet<string>;
  readonly restrictedTextHashes: ReadonlySet<string>;
  readonly restrictedSegmentHashes: ReadonlySet<string>;
  readonly evidenceTextHashes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly evidenceSegmentHashes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly isWithheldEvidence: (evidenceId: string) => boolean;
  readonly isWithheldPassage: (text: string) => boolean;
  readonly isWithheldDocumentText: (text: string) => boolean;
}

export async function mountedModelInputRestriction(input: {
  readonly events: readonly KnowledgeEvent[];
  readonly evidenceIds: readonly string[];
  readonly derivativeRoot: string | undefined;
  readonly revalidate?: () => Promise<void>;
  readonly cache?: MountedModelInputRestrictionCache;
}): Promise<MountedModelInputRestriction> {
  const restricted = modelInputRestrictedEvidenceIds(input.events);
  const restrictedTextHashes = new Set<string>();
  const restrictedSegmentHashes = new Set<string>();
  const evidenceTextHashes = new Map<string, Set<string>>();
  const evidenceSegmentHashes = new Map<string, Set<string>>();
  const evidenceSegmentSets = new Map<string, ReadonlySet<string>[]>();
  const parseHashesByEvidenceId = new Map<string, Set<string>>();

  for (const event of input.events) {
    if (event.type === "evidence.ingested" && restricted.has(event.payload.evidenceId)) {
      restrictedTextHashes.add(event.payload.contentHash);
    }
    if (event.type === "ingestion.parse.completed" && event.payload.outputMediaType === extractionMediaType) {
      const hashes = parseHashesByEvidenceId.get(event.payload.evidenceId) ?? new Set<string>();
      hashes.add(event.payload.outputHash);
      parseHashesByEvidenceId.set(event.payload.evidenceId, hashes);
    }
  }

  if (restricted.size === 0) {
    return buildRestrictionResult(
      new Set(),
      restrictedTextHashes,
      restrictedSegmentHashes,
      evidenceTextHashes,
      evidenceSegmentHashes
    );
  }

  if (input.derivativeRoot === undefined) {
    const withheld = modelInputWithheldEvidenceIds(input.events, input.evidenceIds);
    return buildRestrictionResult(
      withheld,
      restrictedTextHashes,
      restrictedSegmentHashes,
      evidenceTextHashes,
      evidenceSegmentHashes
    );
  }

  const store = new FileBlobStore(input.derivativeRoot);
  const cache = input.cache ?? createMountedModelInputRestrictionCache();
  await input.revalidate?.();
  let readUncached = false;

  const readHashes = async (outputHash: string): Promise<ExtractionContentHashes | undefined> => {
    const key = `${input.derivativeRoot}\0${outputHash}`;
    let pending = cache.extractionHashes.get(key);
    if (pending === undefined) {
      readUncached = true;
      pending = readExtractionContentHashes(store, outputHash as ContentHash, cache.verifiedExtractions);
      cache.extractionHashes.set(key, pending);
    }
    const result = await pending;
    if (result === undefined) cache.extractionHashes.delete(key);
    return result;
  };

  for (const evidenceId of restricted) {
    for (const outputHash of parseHashesByEvidenceId.get(evidenceId) ?? []) {
      const hashes = await readHashes(outputHash);
      if (hashes === undefined) {
        throw new Error("A restricted evidence extraction is unreadable, so model input is withheld until it is repaired.");
      }
      for (const hash of hashes.textHashes) restrictedTextHashes.add(hash);
      for (const hash of hashes.restrictedSegmentHashes) restrictedSegmentHashes.add(hash);
    }
  }

  for (const evidenceId of input.evidenceIds) {
    const textSet = new Set<string>();
    const combinedSegments = new Set<string>();
    const extractionSegmentSets: ReadonlySet<string>[] = [];
    for (const outputHash of parseHashesByEvidenceId.get(evidenceId) ?? []) {
      const hashes = await readHashes(outputHash);
      if (hashes === undefined) continue;
      for (const hash of hashes.textHashes) textSet.add(hash);
      if (hashes.candidateSegmentHashes.size > 0) {
        extractionSegmentSets.push(hashes.candidateSegmentHashes);
        for (const hash of hashes.candidateSegmentHashes) combinedSegments.add(hash);
      }
    }
    evidenceTextHashes.set(evidenceId, textSet);
    evidenceSegmentHashes.set(evidenceId, combinedSegments);
    evidenceSegmentSets.set(evidenceId, extractionSegmentSets);
  }

  if (readUncached) {
    await input.revalidate?.();
  }

  const withheld = modelInputWithheldEvidenceIds(input.events, input.evidenceIds, {
    restrictedTextHashes,
    evidenceTextHashes,
    restrictedSegmentHashes,
    evidenceSegmentSets
  });
  return buildRestrictionResult(
    withheld,
    restrictedTextHashes,
    restrictedSegmentHashes,
    evidenceTextHashes,
    evidenceSegmentHashes
  );
}

export async function mountedModelInputWithheldEvidence(input: {
  readonly events: readonly KnowledgeEvent[];
  readonly evidenceIds: readonly string[];
  readonly derivativeRoot: string | undefined;
  readonly revalidate?: () => Promise<void>;
  readonly cache?: MountedModelInputRestrictionCache;
}): Promise<Set<string>> {
  const restriction = await mountedModelInputRestriction(input);
  return new Set(restriction.withheldEvidenceIds);
}

export function hasNewModelInputRestrictionConflict(
  prepared: MountedModelInputRestriction,
  current: MountedModelInputRestriction,
  evidenceIds: readonly string[],
  preparedPassages: readonly string[] = []
): boolean {
  for (const evidenceId of current.withheldEvidenceIds) {
    if (!prepared.withheldEvidenceIds.has(evidenceId)) return true;
  }
  for (const passage of preparedPassages) {
    if (current.isWithheldPassage(passage)) return true;
  }
  for (const evidenceId of evidenceIds) {
    if (prepared.withheldEvidenceIds.has(evidenceId)) continue;
    for (const hash of current.evidenceTextHashes.get(evidenceId) ?? []) {
      if (current.restrictedTextHashes.has(hash) && !prepared.restrictedTextHashes.has(hash)) return true;
    }
    for (const hash of current.evidenceSegmentHashes.get(evidenceId) ?? []) {
      if (current.restrictedSegmentHashes.has(hash) && !prepared.restrictedSegmentHashes.has(hash)) return true;
    }
  }
  return false;
}

function buildRestrictionResult(
  withheldEvidenceIds: ReadonlySet<string>,
  restrictedTextHashes: ReadonlySet<string>,
  restrictedSegmentHashes: ReadonlySet<string>,
  evidenceTextHashes: ReadonlyMap<string, ReadonlySet<string>>,
  evidenceSegmentHashes: ReadonlyMap<string, ReadonlySet<string>>
): MountedModelInputRestriction {
  const restricted = { restrictedTextHashes, restrictedSegmentHashes };
  return Object.freeze({
    withheldEvidenceIds,
    restrictedTextHashes,
    restrictedSegmentHashes,
    evidenceTextHashes,
    evidenceSegmentHashes,
    isWithheldEvidence: (evidenceId: string) => withheldEvidenceIds.has(evidenceId),
    isWithheldPassage: (text: string) => isWithheldModelInputPassageText(text, restricted),
    isWithheldDocumentText: (text: string) => isWithheldModelInputDocumentText(text, restricted)
  });
}

async function readExtractionContentHashes(
  store: FileBlobStore,
  outputHash: ContentHash,
  verifiedExtractions: VerifiedExtractionCache
): Promise<ExtractionContentHashes | undefined> {
  const entry = await verifiedExtractions.getExtraction(
    outputHash,
    (hash) => store.get(hash)
  ).catch(() => undefined);
  if (entry === undefined) return undefined;
  const artifact = entry.artifact;
  const textHashes = new Set<string>();
  const normalizedWhole = normalizedTextContentHash(artifact.text);
  if (normalizedWhole !== undefined) {
    textHashes.add(textContentHash(artifact.text));
    textHashes.add(normalizedWhole);
  }
  const restrictedSegmentHashes = new Set<string>();
  const candidateSegmentHashes = new Set<string>();
  if (artifact.passages.length > 0) {
    for (const passage of artifact.passages) {
      const wholePassageHash = modelInputSegmentHash(passage.text);
      if (wholePassageHash !== undefined) restrictedSegmentHashes.add(wholePassageHash);
      for (const segment of modelInputTextSegments(passage.text)) {
        const segmentHash = modelInputSegmentHash(segment);
        if (segmentHash !== undefined) restrictedSegmentHashes.add(segmentHash);
      }
      for (const hash of modelInputSegmentHashesForText(passage.text)) {
        candidateSegmentHashes.add(hash);
      }
    }
  } else {
    for (const segment of modelInputTextSegments(artifact.text)) {
      const segmentHash = modelInputSegmentHash(segment);
      if (segmentHash !== undefined) restrictedSegmentHashes.add(segmentHash);
    }
    for (const hash of modelInputSegmentHashesForText(artifact.text)) {
      candidateSegmentHashes.add(hash);
    }
  }
  return { textHashes, restrictedSegmentHashes, candidateSegmentHashes };
}
