import type { EvidenceItem, InvestigativeCorpus, StructuralGap } from "./investigative-types.js";

/**
 * Structural gap sentences are not canned here. The resident specialist
 * workflows read the corpus and record the gaps a reviewer can check.
 */
export function findStructuralGaps(
  _corpus: InvestigativeCorpus,
  _evidence: readonly EvidenceItem[]
): readonly StructuralGap[] {
  return [];
}
