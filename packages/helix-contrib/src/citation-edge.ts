import type { AppendEdgeInput } from "./append-only-writer.js";
import {
  HelixProvenanceError,
  sha256ContentHash,
  validateProvenanceRecord,
  type ProvenanceRecord
} from "./provenance.js";
import type { ScalarPropertyValue } from "./text-span.js";

export interface CitationEdgeInput {
  readonly edgeLabel: string;
  readonly stableKey: string;
  readonly from: {
    readonly label: string;
    readonly stableKey: string;
  };
  readonly to: {
    readonly label: string;
    readonly stableKey: string;
  };
  readonly provenance: ProvenanceRecord;
  /** Quoted source text. Stored only as a sha256 content hash. */
  readonly quote: string;
  readonly properties?: Readonly<Record<string, ScalarPropertyValue>>;
}

/**
 * Generic citation edge. The caller chooses both labels and the edge label.
 * The quote itself is not copied onto the edge; `quoteHash` is `sha256:` of
 * the UTF-8 quote so a later read can confirm the cited span without this
 * helper learning a domain type.
 */
export function buildCitationEdge(input: CitationEdgeInput): AppendEdgeInput & { readonly provenance: ProvenanceRecord } {
  if (input.quote.length === 0) {
    throw new HelixProvenanceError("Citation quote must be a non-empty string.");
  }
  const provenance = validateProvenanceRecord(input.provenance);
  const quoteHash = sha256ContentHash(input.quote);
  return {
    edgeLabel: input.edgeLabel,
    stableKey: input.stableKey,
    from: input.from,
    to: input.to,
    provenance,
    properties: {
      ...(input.properties ?? {}),
      quoteHash
    }
  };
}
