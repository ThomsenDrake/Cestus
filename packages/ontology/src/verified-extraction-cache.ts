import { sha256ContentHash, type ContentHash } from "../../helix-contrib/src/index.js";
import { containsCredentialShapedEvidenceText } from "./credential-text.js";
import { extractionArtifactSchema, type ExtractionArtifact } from "./extraction-contracts.js";

export interface VerifiedExtractionEntry {
  readonly contentHash: ContentHash;
  readonly artifact: ExtractionArtifact;
  readonly textHasCredential: boolean;
}

export interface VerifiedExtractionCache {
  getExtraction(
    contentHash: ContentHash,
    readBytes: (contentHash: ContentHash) => Promise<Buffer>,
    hashErrorMessage?: string
  ): Promise<VerifiedExtractionEntry>;
  sourceMatches(
    contentHash: ContentHash,
    readBytes: (contentHash: ContentHash) => Promise<Buffer>
  ): Promise<boolean>;
}

export function createVerifiedExtractionCache(): VerifiedExtractionCache {
  const extractions = new Map<ContentHash, Promise<VerifiedExtractionEntry>>();
  const verifiedSources = new Map<ContentHash, Promise<boolean>>();

  return {
    getExtraction(
      contentHash: ContentHash,
      readBytes: (contentHash: ContentHash) => Promise<Buffer>,
      hashErrorMessage = "Extraction bytes do not match canonical hash."
    ): Promise<VerifiedExtractionEntry> {
      let pending = extractions.get(contentHash);
      if (pending === undefined) {
        pending = (async () => {
          const bytes = await readBytes(contentHash);
          if (sha256ContentHash(bytes) !== contentHash) {
            throw new Error(hashErrorMessage);
          }
          const artifact = extractionArtifactSchema.parse(JSON.parse(bytes.toString("utf8")));
          return Object.freeze({
            contentHash,
            artifact,
            textHasCredential: containsCredentialShapedEvidenceText(artifact.text)
          });
        })().catch((error: unknown) => {
          extractions.delete(contentHash);
          throw error;
        });
        extractions.set(contentHash, pending);
      }
      return pending;
    },

    sourceMatches(
      contentHash: ContentHash,
      readBytes: (contentHash: ContentHash) => Promise<Buffer>
    ): Promise<boolean> {
      let pending = verifiedSources.get(contentHash);
      if (pending === undefined) {
        pending = readBytes(contentHash)
          .then((bytes) => {
            const matched = sha256ContentHash(bytes) === contentHash;
            if (!matched) verifiedSources.delete(contentHash);
            return matched;
          })
          .catch((error: unknown) => {
            verifiedSources.delete(contentHash);
            throw error;
          });
        verifiedSources.set(contentHash, pending);
      }
      return pending;
    }
  };
}
