import type { EvidenceItem, InvestigativeCorpus, StructuralGap } from "./investigative-types.js";

const instrumentClasses = new Set(["contract", "purchase-order", "sole-source"]);

function sharesEntity(left: EvidenceItem, right: EvidenceItem): boolean {
  const tokens = new Set(left.entities.map((entity) => entity.toLocaleLowerCase()));
  return right.entities.some((entity) => tokens.has(entity.toLocaleLowerCase()));
}

function gap(item: EvidenceItem, code: string, hypothesis: string): StructuralGap {
  return {
    id: `gap_${item.evidenceId}_${code}`,
    code,
    hypothesis,
    confirmingChanges: `A linked record for ${item.evidenceId} is present in the corpus.`,
    falsifyingChanges: `The corpus still has no linked record for ${item.evidenceId}.`,
    custodianHint: "unspecified",
    recordSystem: item.systemOfRecord ?? item.recordClass,
    sensitivity: item.sensitivity ?? "unknown",
    evidenceIds: [item.evidenceId],
    eventIds: [...item.eventIds],
    contentHashes: [item.contentHash],
    sourceSummaries: [item.summary]
  };
}

/**
 * Gaps come from the records that are actually in the corpus. The hypothesis
 * quotes that evidence instead of a fixed narrative template.
 */
export function findStructuralGaps(corpus: InvestigativeCorpus, evidence: readonly EvidenceItem[]): readonly StructuralGap[] {
  const gaps: StructuralGap[] = [];
  const classes = new Set(evidence.map((item) => item.recordClass));
  for (const item of evidence) {
    if ((item.recordClass === "payment" || item.recordClass === "invoice") &&
      !evidence.some((other) => instrumentClasses.has(other.recordClass) && sharesEntity(item, other))) {
      gaps.push(gap(item, "observed-missing-instrument", `${item.summary} No linked instrument for ${item.evidenceId} is in the corpus.`));
    }
  }
  if ((classes.has("meeting") || classes.has("agenda") || classes.has("calendar")) && !classes.has("minutes")) {
    const item = evidence.find((entry) => entry.recordClass === "meeting" || entry.recordClass === "agenda" || entry.recordClass === "calendar");
    if (item !== undefined) gaps.push(gap(item, "observed-missing-minutes", `${item.summary} No minutes record is in the corpus.`));
  }
  if (classes.has("agenda") && !classes.has("agenda-packet")) {
    const item = evidence.find((entry) => entry.recordClass === "agenda");
    if (item !== undefined) gaps.push(gap(item, "observed-missing-packet", `${item.summary} No agenda packet is in the corpus.`));
  }
  if (classes.has("award") && !classes.has("contract") && !classes.has("sole-source") && !classes.has("purchase-order")) {
    const item = evidence.find((entry) => entry.recordClass === "award");
    if (item !== undefined) gaps.push(gap(item, "observed-missing-award-file", `${item.summary} No award justification is in the corpus.`));
  }
  const emailPressure = corpus.feeQuote?.format === "email-body-review" || classes.has("email");
  if (emailPressure && !classes.has("email-header-log")) {
    const item = evidence.find((entry) => entry.recordClass === "email" || entry.recordClass === "fee-quote") ?? evidence[0];
    if (item !== undefined) gaps.push(gap(item, "observed-missing-header-log", `${item.summary} No header log is in the corpus.`));
  }
  const amounts = evidence.filter((item) => item.amountCents !== undefined);
  if (amounts.length >= 2 && new Set(amounts.map((item) => item.amountCents)).size >= 2) {
    const item = amounts[0]!;
    gaps.push(gap(item, "observed-unreconciled-amount", `${amounts.map((entry) => entry.summary).join(" ")} The amounts are not reconciled in the corpus.`));
  }
  return gaps;
}
