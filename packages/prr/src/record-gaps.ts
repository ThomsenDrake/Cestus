import type { EvidenceItem, InvestigativeCorpus, StructuralGap } from "./investigative-types.js";

const structured = new Set(["ledger", "vendor-table", "calendar", "audit-log", "email-header-log", "budget", "system-export"]);
const unstructured = new Set(["email", "personnel-file", "body-camera", "emergency-call"]);

function sensitivityOf(item: EvidenceItem): StructuralGap["sensitivity"] {
  if (item.sensitivity) return item.sensitivity;
  if (structured.has(item.recordClass)) return "structured-low-exemption";
  if (unstructured.has(item.recordClass)) return "unstructured-high-exemption";
  return "unknown";
}

function sharesEntity(left: EvidenceItem, right: EvidenceItem): boolean {
  const tokens = new Set(left.entities.map((entity) => entity.toLocaleLowerCase()));
  return right.entities.some((entity) => tokens.has(entity.toLocaleLowerCase()));
}

function provenance(items: readonly EvidenceItem[]) {
  return {
    evidenceIds: items.map((item) => item.evidenceId),
    eventIds: [...new Set(items.flatMap((item) => item.eventIds))],
    contentHashes: items.map((item) => item.contentHash),
    sourceSummaries: items.map((item) => item.summary)
  };
}

/**
 * Structural gaps only. Statute citations are applied by the regime handler
 * so a missing contract does not arrive pre-labeled as FOIA or Chapter 119.
 */
export function findStructuralGaps(corpus: InvestigativeCorpus, evidence: readonly EvidenceItem[]): readonly StructuralGap[] {
  const gaps: StructuralGap[] = [];
  const classes = new Set(evidence.map((item) => item.recordClass));
  const hasInstrument = (item: EvidenceItem) => evidence.some((other) =>
    (other.recordClass === "contract" || other.recordClass === "purchase-order" || other.recordClass === "sole-source") &&
    sharesEntity(item, other)
  );

  for (const item of evidence) {
    if ((item.recordClass === "payment" || item.recordClass === "invoice") && !hasInstrument(item)) {
      const party = item.entities[0] ?? "the payee";
      gaps.push({
        id: `gap_${item.evidenceId}_instrument`,
        code: "payment-without-instrument",
        hypothesis: `A disbursement to ${party} implies a voucher packet in the financial system, and that packet should name the purchase order, contract, invoice, or sole-source justification that the check register does not contain.`,
        confirmingChanges: "The voucher number identifies the instrument and the official who authorized the payment.",
        falsifyingChanges: "A voucher with no instrument reference shows the disbursement itself lacks a procurement record.",
        custodianHint: "Finance or the clerk who cuts the payment",
        recordSystem: item.systemOfRecord ?? "financial system voucher packet",
        sensitivity: "structured-low-exemption",
        ...provenance([item])
      });
    }
  }

  if ((classes.has("meeting") || classes.has("agenda") || classes.has("calendar")) && !classes.has("minutes")) {
    const items = evidence.filter((item) => item.recordClass === "meeting" || item.recordClass === "agenda" || item.recordClass === "calendar");
    gaps.push({
      id: "gap_minutes",
      code: "meeting-without-minutes",
      hypothesis: "A meeting held to transact official business has a minutes record, separate from the calendar entry or the agenda cover.",
      confirmingChanges: "Minutes show who attended, what was decided, and what was deferred.",
      falsifyingChanges: "A certified statement that the body did not meet, or that the gathering was not a meeting of the body, closes the gap.",
      custodianHint: "The clerk or secretary of the body",
      recordSystem: "minutes book or electronic minutes",
      sensitivity: "structured-low-exemption",
      ...provenance(items)
    });
  }

  if (classes.has("agenda") && !classes.has("agenda-packet")) {
    const items = evidence.filter((item) => item.recordClass === "agenda");
    gaps.push({
      id: "gap_packet",
      code: "agenda-without-packet",
      hypothesis: "The agenda item's backup packet, including the staff memo and attachments, is a different record series from the minutes and from the agenda cover sheet.",
      confirmingChanges: "The packet names the vendor, the price, and the recommended action that the minutes only summarize.",
      falsifyingChanges: "The clerk certifies that the item was placed on the agenda with no backup.",
      custodianHint: "The clerk of the board or commission",
      recordSystem: "agenda backup for the identified meeting and item",
      sensitivity: "structured-low-exemption",
      ...provenance(items)
    });
  }

  if (classes.has("award") && !classes.has("contract") && !classes.has("sole-source") && !classes.has("purchase-order")) {
    const items = evidence.filter((item) => item.recordClass === "award");
    gaps.push({
      id: "gap_award_justification",
      code: "award-without-justification",
      hypothesis: "An award, including an emergency or professional-services award that does not name the vendor in the minutes, has a scoring sheet, proposal transmittal, or sole-source justification in the procurement file.",
      confirmingChanges: "The justification identifies who selected the vendor and why competition was skipped or scored.",
      falsifyingChanges: "The procurement file has no selection record, which itself becomes the finding.",
      custodianHint: "Purchasing",
      recordSystem: "procurement file for the award date",
      sensitivity: "structured-low-exemption",
      ...provenance(items)
    });
  }

  const emailPressure = corpus.feeQuote?.format === "email-body-review" || classes.has("email");
  if (emailPressure && !classes.has("email-header-log")) {
    const items = evidence.filter((item) => item.recordClass === "email" || item.recordClass === "fee-quote");
    gaps.push({
      id: "gap_header_log",
      code: "email-without-header-log",
      hypothesis: "The mail system can export a header and metadata log, to, from, date, and subject, without a reviewer reading every body.",
      confirmingChanges: "The log shows which messages are worth a second, targeted request.",
      falsifyingChanges: "The agency shows the mail system cannot export headers and that a body-by-body review is the only retrieval method.",
      custodianHint: "The records custodian, with the mail administrator producing the export",
      recordSystem: itemSystem(evidence, "email journal or mailbox header export"),
      sensitivity: "structured-low-exemption",
      ...provenance(items.length > 0 ? items : evidence.slice(0, 1))
    });
  }

  const amounts = evidence.filter((item) => item.amountCents !== undefined);
  const distinctAmounts = new Set(amounts.map((item) => item.amountCents));
  if (amounts.length >= 2 && distinctAmounts.size >= 2) {
    gaps.push({
      id: "gap_amount_reconciliation",
      code: "amount-reconciliation",
      hypothesis: "Two recorded amounts for the same transaction imply a change order, amendment, or journal entry that the system of record uses to reconcile them.",
      confirmingChanges: "The reconciling entry shows which figure the agency's books treat as final.",
      falsifyingChanges: "The figures describe different transactions, and the identifiers do not match.",
      custodianHint: "Finance",
      recordSystem: "journal or change-order file",
      sensitivity: "structured-low-exemption",
      ...provenance(amounts)
    });
  }

  return gaps;
}

function itemSystem(evidence: readonly EvidenceItem[], fallback: string): string {
  return evidence.find((item) => item.systemOfRecord)?.systemOfRecord ?? fallback;
}
