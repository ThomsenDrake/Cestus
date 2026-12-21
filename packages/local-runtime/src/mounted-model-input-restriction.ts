import type { ContentHash } from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { extractionArtifactSchema, extractionMediaType } from "../../ontology/src/extraction-contracts.js";
import {
  modelInputRestrictedEvidenceIds,
  modelInputWithheldEvidenceIds,
  textContentHash
} from "../../ontology/src/model-input-restriction.js";

export async function mountedModelInputWithheldEvidence(input: {
  readonly events: readonly KnowledgeEvent[];
  readonly evidenceIds: readonly string[];
  readonly derivativeRoot: string | undefined;
  readonly revalidate?: () => Promise<void>;
}): Promise<Set<string>> {
  const restricted = modelInputRestrictedEvidenceIds(input.events);
  if (input.derivativeRoot === undefined || restricted.size === 0) {
    return modelInputWithheldEvidenceIds(input.events, input.evidenceIds);
  }
  const store = new FileBlobStore(input.derivativeRoot);
  const textHashes = new Map<string, string>();
  const extractionTextHashes = async (evidenceId: string) => {
    const hashes = new Set<string>();
    for (const event of input.events) {
      if (event.type !== "ingestion.parse.completed" || event.payload.evidenceId !== evidenceId ||
        event.payload.outputMediaType !== extractionMediaType) continue;
      let hash = textHashes.get(event.payload.outputHash);
      if (hash === undefined) {
        await input.revalidate?.();
        const bytes = await store.get(event.payload.outputHash as ContentHash).catch(() => undefined);
        await input.revalidate?.();
        if (bytes === undefined) continue;
        let json: unknown;
        try {
          json = JSON.parse(bytes.toString("utf8"));
        } catch {
          continue;
        }
        const parsed = extractionArtifactSchema.safeParse(json);
        if (!parsed.success || parsed.data.text.trim().length === 0) continue;
        hash = textContentHash(parsed.data.text);
        textHashes.set(event.payload.outputHash, hash);
      }
      hashes.add(hash);
    }
    return hashes;
  };
  const restrictedTextHashes = new Set<string>();
  for (const evidenceId of restricted) {
    for (const hash of await extractionTextHashes(evidenceId)) restrictedTextHashes.add(hash);
  }
  const evidenceTextHashes = new Map<string, Set<string>>();
  for (const evidenceId of input.evidenceIds) evidenceTextHashes.set(evidenceId, await extractionTextHashes(evidenceId));
  return modelInputWithheldEvidenceIds(input.events, input.evidenceIds, { restrictedTextHashes, evidenceTextHashes });
}
