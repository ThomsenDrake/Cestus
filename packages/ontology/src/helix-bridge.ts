import { isValidContentHash, sha256ContentHash, type ReplayLogEntry } from "../../helix-contrib/src/index.js";
import type { KnowledgeCitation } from "./knowledge-contracts.js";

export const investigativeBridgeLabel = "InvestigativeBridge";
export const investigativeProjectionLabel = "InvestigativeProjection";
export const investigativeProjectionKey = "investigative:v2";

export const bridgeKinds = ["person", "facility", "organization", "contract", "address", "date"] as const;
export type BridgeKind = typeof bridgeKinds[number];

export function mentionBridgeKind(entityType: string | undefined): Exclude<BridgeKind, "date"> | undefined {
  switch (entityType) {
    case "person": case "facility": case "organization": case "contract": case "address": return entityType;
    case "agency": return "organization";
    case "agreement": return "contract";
    default: return undefined;
  }
}

export function normalizeBridgeValue(kind: BridgeKind, value: string): string {
  const folded = value.normalize("NFKC").toLowerCase();
  return (kind === "contract" || kind === "date"
    ? folded.replace(/[‐‑‒–—−]/gu, "-")
    : folded.replace(/[^\p{L}\p{N}]+/gu, " ")).trim().replace(/\s+/gu, " ");
}

export function quoteNamesBridge(kind: Exclude<BridgeKind, "date">, value: string, quote: string): boolean {
  const normalized = normalizeBridgeValue(kind, value);
  const surface = normalizeBridgeValue(kind, quote);
  if (!normalized) return false;
  if (kind !== "contract") return ` ${surface} `.includes(` ${normalized} `);
  for (let i = surface.indexOf(normalized); i >= 0; i = surface.indexOf(normalized, i + 1)) {
    if (!/[\p{L}\p{N}-]$/u.test(surface.slice(0, i)) &&
        !/^[\p{L}\p{N}-]/u.test(surface.slice(i + normalized.length))) return true;
  }
  return false;
}

export function bridgeEntry(input: {
  kind: BridgeKind; value: string; assertionId: string; authorityId: string;
  citation: KnowledgeCitation; citationIndex: number; role: string;
}): ReplayLogEntry {
  const { kind, value, assertionId, authorityId, citation, citationIndex, role } = input;
  const { sourceContentHash } = citation;
  if (!isValidContentHash(sourceContentHash)) throw new Error("Invalid bridge citation hash.");
  return {
    kind: "node",
    label: investigativeBridgeLabel,
    stableKey: `bridge:${authorityId}:${role}:${citationIndex}`,
    provenance: {
      sourceId: citation.evidenceId, contentHash: sourceContentHash,
      authorityId, locator: JSON.stringify(citation.locator)
    },
    properties: {
      kind, role, normalizedValue: normalizeBridgeValue(kind, value), assertionId, citationIndex,
      evidenceId: citation.evidenceId, quoteHash: sha256ContentHash(citation.quote)
    }
  };
}
