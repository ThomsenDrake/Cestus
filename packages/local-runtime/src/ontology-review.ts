export interface ReviewFacet {
  readonly status: string;
  readonly document: string;
  readonly producer: string;
  readonly predicate: string;
  readonly entity: string;
  readonly source: string;
}

export interface ReviewCandidate {
  readonly assertionId: string;
  readonly proposalEventId: string;
  readonly reviewState: string;
  readonly predicate: string;
  readonly kind: string;
  readonly entityType?: string;
  readonly subjectEntityId?: string;
  readonly provenanceKind: string;
  readonly evidenceId: string;
  readonly producer: string;
}

export function reviewFacet(proposal: ReviewCandidate): ReviewFacet {
  const source = proposal.provenanceKind === "deterministic" ? "deterministic-tabular"
    : proposal.provenanceKind === "provider" ? "model-extraction" : "manual";
  return {
    status: proposal.reviewState,
    document: proposal.evidenceId || "unknown",
    producer: proposal.producer || "unknown",
    predicate: proposal.predicate,
    entity: proposal.entityType || proposal.subjectEntityId || "none",
    source
  };
}

export function filterReviewCandidates(proposals: readonly ReviewCandidate[], filters: Partial<ReviewFacet>): ReviewCandidate[] {
  return proposals.filter((proposal) => {
    const facet = reviewFacet(proposal);
    return (Object.keys(filters) as (keyof ReviewFacet)[]).every((key) => !filters[key] || facet[key] === filters[key] ||
      (key === "entity" && proposal.subjectEntityId === filters.entity));
  });
}

export function groupReviewCandidates(proposals: readonly ReviewCandidate[], key: keyof ReviewFacet): Record<string, ReviewCandidate[]> {
  const groups: Record<string, ReviewCandidate[]> = {};
  for (const proposal of proposals) {
    const name = reviewFacet(proposal)[key];
    if (!Object.hasOwn(groups, name)) Object.defineProperty(groups, name, { value: [], enumerable: true });
    groups[name]!.push(proposal);
  }
  return groups;
}
