import { createHash } from "node:crypto";
import type { KnowledgeEvent } from "./contracts.js";
import { buildGovernanceProjection } from "./governance-projection.js";

export function textContentHash(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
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
  const withheld = new Set<string>();
  for (const evidenceId of evidenceIds) {
    const own = [...(contentHashes.get(evidenceId) ?? []), ...(options.evidenceTextHashes?.get(evidenceId) ?? [])];
    if (restricted.has(evidenceId) || own.some(hash => restrictedContent.has(hash))) withheld.add(evidenceId);
  }
  return withheld;
}
