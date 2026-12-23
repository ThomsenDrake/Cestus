import { createHash } from "node:crypto";
import type { KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { buildGraphProjection } from "../../ontology/src/graph-projection.js";
import {
  buildGovernanceExportPreview,
  type GovernanceExportApprovalId,
  type GovernanceExportExclusionCategory
} from "../../ontology/src/governance-export-preview.js";
import { assertSecretSafeText, type GovernanceTag } from "../../ontology/src/governance-policy.js";
import { acceptedKnowledgeSource } from "../../ontology/src/accepted-knowledge-source.js";
import {
  parseLocalReportPacket,
  serializeLocalReportPacket,
  type LocalReportPacket
} from "./report-builder-workflow.js";
import { isAgentSecretSafeText } from "./secret-safety.js";

type ContentHash = `sha256:${string}`;

export interface ReportCanonicalCitation {
  readonly number: number;
  readonly document: string;
  readonly locator: string;
  readonly quote: string;
  readonly passageId: string;
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
}

export interface ReportExportOptIn {
  readonly evidenceId: string;
  readonly category: GovernanceExportExclusionCategory;
  readonly approvalId: GovernanceExportApprovalId;
  readonly rationale: string;
}

export interface ReportExportChecklist {
  readonly checklistId: string;
  readonly checklistEventId?: string;
  readonly packetHash: ContentHash;
  readonly signedBy: string;
  readonly signerKind: "human";
  readonly redactionAttested: true;
  readonly publicationApproved: true;
  readonly includedEvidenceIds: readonly string[];
  readonly sensitiveOptIns: readonly ReportExportOptIn[];
  readonly statement: string;
}

export interface ReportExportEvaluation {
  readonly packetHash: ContentHash;
  readonly publishable: boolean;
  readonly status: "blocked" | "preview" | "publishable";
  readonly reasons: readonly string[];
  readonly markdown?: string;
  readonly html?: string;
  readonly citations: readonly ReportCanonicalCitation[];
}

const approvalTags: Readonly<Record<GovernanceExportApprovalId, readonly GovernanceTag[]>> = {
  "human-approve-private-evidence-inclusion": ["contains_pii", "private_correspondence"],
  "human-approve-source-identity-inclusion": ["source_identity"],
  "human-approve-credential-risk-inclusion": ["credential_risk"],
  "human-approve-export-restricted-inclusion": ["export_restricted"],
  "human-approve-other-unsafe-evidence-inclusion": ["legal_risk", "law_enforcement_sensitive"],
  "human-affirm-public-safe-eligibility": [],
  "governance-classification-required-before-preview": [],
  "quarantine-release-unavailable-in-preview": [],
  "tombstone-reversal-unavailable-in-preview": []
};

export function hashReportPacket(packet: LocalReportPacket): ContentHash {
  return `sha256:${createHash("sha256").update(serializeLocalReportPacket(packet)).digest("hex")}`;
}

export function renderReportMarkdown(packet: LocalReportPacket, events: readonly KnowledgeEvent[]): string {
  const sources = resolveReportSources(parseLocalReportPacket(packet), events);
  if (!sources.ok) throw new Error("A cited source has no ledger quote or locator.");
  return renderReportViews(parseLocalReportPacket(packet), sources.citations).markdown;
}

export function renderReportHtml(packet: LocalReportPacket, events: readonly KnowledgeEvent[]): string {
  const sources = resolveReportSources(parseLocalReportPacket(packet), events);
  if (!sources.ok) throw new Error("A cited source has no ledger quote or locator.");
  return renderReportViews(parseLocalReportPacket(packet), sources.citations).html;
}

export function evaluateReportExport(input: {
  readonly packet: LocalReportPacket;
  readonly events: readonly KnowledgeEvent[];
  readonly actorId: string;
  readonly checklist?: ReportExportChecklist | undefined;
}): ReportExportEvaluation {
  const packet = parseLocalReportPacket(input.packet);
  const packetHash = hashReportPacket(packet);
  const sources = resolveReportSources(packet, input.events);
  const evidenceIds = unique([
    ...(sources.ok ? sources.evidenceIds : citedEvidenceIds(packet)),
    ...riskNoteEvidenceIds(packet)
  ]).sort();
  const contentReasons = [
    ...(sources.ok ? [] : sources.reasons),
    ...governanceReasons(input.events, input.checklist, evidenceIds)
  ];
  if (!sources.ok || contentReasons.length > 0) {
    return blocked(packetHash, contentReasons);
  }

  const views = renderReportViews(packet, sources.citations);
  if (!outputIsSecretSafe(views.markdown) || !outputIsSecretSafe(views.html)) {
    return blocked(packetHash, ["The rendered report failed the safety scan."]);
  }

  const checklistReasons = checklistReasonsFor(packet, packetHash, input.actorId, input.checklist);
  const publishable = checklistReasons.length === 0;
  return Object.freeze({
    packetHash,
    publishable,
    status: publishable ? "publishable" as const : "preview" as const,
    reasons: Object.freeze([...checklistReasons]),
    markdown: views.markdown,
    html: views.html,
    citations: views.citations
  });
}

export function tagsForExportApproval(approvalId: GovernanceExportApprovalId): readonly GovernanceTag[] {
  return approvalTags[approvalId];
}

export function governedOptInTags(
  checklist: ReportExportChecklist | undefined,
  evidenceId: string
): readonly GovernanceTag[] {
  if (checklist === undefined) return [];
  const tags = new Set<GovernanceTag>();
  for (const optIn of checklist.sensitiveOptIns) {
    if (optIn.evidenceId !== evidenceId) continue;
    for (const tag of approvalTags[optIn.approvalId]) tags.add(tag);
  }
  return [...tags].sort();
}

interface ResolvedCitation extends ReportCanonicalCitation {
  readonly passageId: string;
}

function resolveReportSources(packet: LocalReportPacket, events: readonly KnowledgeEvent[]):
  | { readonly ok: true; readonly citations: readonly ResolvedCitation[]; readonly evidenceIds: readonly string[] }
  | { readonly ok: false; readonly reasons: readonly string[] } {
  const graph = buildGraphProjection(events);
  const citations: ResolvedCitation[] = [];
  const reasons: string[] = [];
  for (const section of packet.draftSections) {
    for (const passage of section.passages) {
      const entry = packet.citationMap.find((item) => item.passageId === passage.passageId);
      if (entry === undefined) {
        reasons.push("A citation does not match the ledger evidence for its assertion or claim.");
        continue;
      }
      const sources: Array<Omit<ResolvedCitation, "number" | "passageId">> = [];
      for (const assertionId of entry.acceptedAssertionRefs) {
        const resolved = assertionSources(assertionId, events, graph);
        if (!resolved.ok) reasons.push(resolved.reason);
        else sources.push(...resolved.sources);
      }
      for (const claimId of entry.reviewedClaimRefs) {
        const resolved = claimSources(claimId, events);
        if (!resolved.ok) reasons.push(resolved.reason);
        else sources.push(...resolved.sources);
      }
      const ledgerIds = unique(sources.map((source) => source.evidenceId)).sort();
      const citedIds = unique(entry.evidenceCitations.map((item) => item.evidenceId)).sort();
      const hashesMatch = entry.evidenceCitations.every((item) =>
        sources.some((source) => source.evidenceId === item.evidenceId && source.contentHash === item.contentHash)
      );
      if (!sameStrings(ledgerIds, citedIds) || !hashesMatch || sources.length === 0) {
        reasons.push("A citation does not match the ledger evidence for its assertion or claim.");
        continue;
      }
      if (sources.some((source) => source.quote.length === 0 || source.locator.length === 0 || source.document.length === 0)) {
        reasons.push("A cited source has no ledger quote or locator.");
        continue;
      }
      for (const source of sources) {
        citations.push({ ...source, number: citations.length + 1, passageId: passage.passageId });
      }
    }
  }
  if (reasons.length > 0) return { ok: false, reasons: Object.freeze(unique(reasons)) };
  return {
    ok: true,
    citations: Object.freeze(citations),
    evidenceIds: Object.freeze(unique(citations.map((citation) => citation.evidenceId)).sort())
  };
}

function assertionSources(
  assertionId: string,
  events: readonly KnowledgeEvent[],
  graph: ReturnType<typeof buildGraphProjection>
): { readonly ok: true; readonly sources: Array<Omit<ResolvedCitation, "number" | "passageId">> } | { readonly ok: false; readonly reason: string } {
  const projected = graph.assertions.get(assertionId);
  const acceptedEvent = projected?.acceptedByEventId === undefined
    ? undefined
    : events.find((event) => event.id === projected.acceptedByEventId);
  const rich = acceptedKnowledgeSource(graph, events, assertionId);
  const humanAccepted = acceptedEvent?.type === "assertion.accepted" && acceptedEvent.context.actor.kind === "human" &&
    projected?.reviewState === "accepted";
  if (!humanAccepted && rich === undefined) {
    return { ok: false, reason: "An assertion cited by the report is not an accepted human review." };
  }
  if (rich !== undefined) {
    const sources = rich.evidence.map((item) => sourceFromKnowledge(
      events,
      item.evidenceId,
      item.sourceContentHash as ContentHash,
      item.quote,
      formatLedgerLocator(item.locator as { kind: string })
    ));
    if (sources.some((source) => source === undefined)) {
      return { ok: false, reason: "A cited source has no ledger quote or locator." };
    }
    return { ok: true, sources: sources.filter((source): source is NonNullable<typeof source> => source !== undefined) };
  }
  const proposed = events.find((event): event is KnowledgeEventOf<"assertion.proposed"> =>
    event.type === "assertion.proposed" && event.payload.assertionId === assertionId
  );
  const grounding = proposed?.payload.grounding;
  const evidenceId = projected?.evidenceId;
  const ingested = evidenceId === undefined ? undefined : ingestedEvidence(events, evidenceId);
  if (evidenceId === undefined || ingested === undefined || grounding === undefined) {
    return { ok: false, reason: "A cited source has no ledger quote or locator." };
  }
  const source = sourceFromKnowledge(
    events,
    evidenceId,
    ingested.payload.contentHash as ContentHash,
    grounding.quote,
    `utf16:${grounding.startUtf16}-${grounding.endUtf16}`
  );
  return source === undefined
    ? { ok: false, reason: "A cited source has no ledger quote or locator." }
    : { ok: true, sources: [source] };
}

function claimSources(
  claimId: string,
  events: readonly KnowledgeEvent[]
): { readonly ok: true; readonly sources: Array<Omit<ResolvedCitation, "number" | "passageId">> } | { readonly ok: false; readonly reason: string } {
  const claims = events.filter((event): event is KnowledgeEventOf<"claim.created"> =>
    event.type === "claim.created" && event.payload.claimId === claimId
  );
  const claim = claims.length === 1 ? claims[0] : undefined;
  if (claim === undefined || claim.context.actor.kind !== "human") {
    return { ok: false, reason: "A reviewed claim cited by the report is missing or was not recorded by a human." };
  }
  const ingested = events.find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
    event.type === "evidence.ingested" && event.id === claim.context.causationId
  );
  if (ingested === undefined) {
    return { ok: false, reason: "A citation does not match the ledger evidence for its assertion or claim." };
  }
  return { ok: false, reason: "A cited source has no ledger quote or locator." };
}

function sourceFromKnowledge(
  events: readonly KnowledgeEvent[],
  evidenceId: string,
  contentHash: ContentHash,
  quote: string | undefined,
  locator: string
): Omit<ResolvedCitation, "number" | "passageId"> | undefined {
  const ingested = ingestedEvidence(events, evidenceId, contentHash);
  const document = ingested?.payload.source.label?.trim() ?? "";
  if (ingested === undefined || document.length === 0 || quote === undefined || quote.trim().length === 0 || locator.length === 0) {
    return undefined;
  }
  return { document, locator, quote, evidenceId, contentHash };
}

function ingestedEvidence(events: readonly KnowledgeEvent[], evidenceId: string, contentHash?: string) {
  return events.find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
    event.type === "evidence.ingested" &&
    event.payload.evidenceId === evidenceId &&
    (contentHash === undefined || event.payload.contentHash === contentHash)
  );
}

function formatLedgerLocator(locator: { kind: string; [key: string]: unknown }): string {
  if (locator.kind === "text" || locator.kind === "pdf") {
    const page = locator.kind === "pdf" ? `page=${String(locator.page)}:` : "";
    return `${locator.kind}:${page}block=${String(locator.block)}:${String(locator.start)}-${String(locator.end)}`;
  }
  if ((locator.kind === "csv" || locator.kind === "xlsx") && typeof locator.row === "number" && typeof locator.column === "number") {
    const sheet = locator.kind === "xlsx" ? `sheet=${String(locator.sheet)}:` : "";
    return `${locator.kind}:${sheet}row=${String(locator.row)}:column=${String(locator.column)}`;
  }
  if (typeof locator.row === "number") return `${locator.kind}:row=${String(locator.row)}`;
  return "";
}

function governanceReasons(
  events: readonly KnowledgeEvent[],
  checklist: ReportExportChecklist | undefined,
  evidenceIds: readonly string[]
): string[] {
  let preview: ReturnType<typeof buildGovernanceExportPreview>;
  try {
    preview = buildGovernanceExportPreview(events);
  } catch {
    return ["Governance for the cited evidence could not be verified."];
  }
  const reasons: string[] = [];
  for (const evidenceId of evidenceIds) {
    const included = preview.includedEvidence.some((item) => item.evidenceRef === evidenceId);
    const excluded = preview.excludedEvidence.find((item) => item.evidenceRef === evidenceId);
    if (included) continue;
    if (excluded === undefined) {
      reasons.push("Cited evidence is missing from the governance preview.");
      continue;
    }
    if (excluded.requiredApprovals.some((approval) => !approval.optInAvailableInPreview)) {
      reasons.push("Cited evidence is quarantined, tombstoned, or otherwise unavailable for export.");
      continue;
    }
    const missing = excluded.requiredApprovals.filter((approval) =>
      checklist?.sensitiveOptIns.some((optIn) =>
        optIn.evidenceId === evidenceId &&
        optIn.approvalId === approval.approvalId &&
        optIn.category === approval.category &&
        optIn.rationale.trim().length > 0
      ) !== true
    );
    if (missing.length > 0) {
      reasons.push("Cited evidence is restricted and has no explicit human opt-in.");
    }
  }
  return unique(reasons);
}

function checklistReasonsFor(
  packet: LocalReportPacket,
  packetHash: ContentHash,
  actorId: string,
  checklist: ReportExportChecklist | undefined
): string[] {
  if (checklist === undefined) {
    return ["A human-signed redaction and publication checklist must be in the ledger before a publishable export."];
  }
  const reasons: string[] = [];
  if (checklist.signerKind !== "human" || checklist.signedBy !== actorId) {
    reasons.push("The checklist signer is not the current human actor.");
  }
  if (checklist.packetHash !== packetHash || checklist.redactionAttested !== true || checklist.publicationApproved !== true) {
    reasons.push("The checklist does not match this report packet.");
  }
  const cited = unique([...citedEvidenceIds(packet), ...riskNoteEvidenceIds(packet)]).sort();
  if (!sameStrings(cited, checklist.includedEvidenceIds)) {
    reasons.push("The checklist does not match this report packet.");
  }
  return unique(reasons);
}

function renderReportViews(packet: LocalReportPacket, citations: readonly ResolvedCitation[]): {
  readonly markdown: string;
  readonly html: string;
  readonly citations: readonly ReportCanonicalCitation[];
} {
  const byPassage = new Map<string, ResolvedCitation[]>();
  for (const citation of citations) {
    const list = byPassage.get(citation.passageId) ?? [];
    list.push(citation);
    byPassage.set(citation.passageId, list);
  }
  const markdown = [
    `# Report ${packet.runId}`,
    "",
    `Generated ${packet.generatedAt}.`,
    "",
    "This file is a local report export. It was not sent or published.",
    "",
    ...packet.draftSections.flatMap((section) => [
      `## ${section.title}`,
      "",
      ...section.passages.flatMap((passage) => {
        const marks = (byPassage.get(passage.passageId) ?? []).map((citation) => `[${citation.number}]`).join(" ");
        return [`${passage.text}${marks.length === 0 ? "" : ` ${marks}`}`, ""];
      })
    ]),
    ...riskSection("Timeline and contradictions", packet.riskNotes.filter((note) => note.kind === "contradiction")),
    ...riskSection("Uncertainty", packet.riskNotes.filter((note) => note.kind === "uncertainty")),
    "## Sources",
    "",
    ...citations.map((citation) =>
      `[${citation.number}] document: ${citation.document}; locator: ${citation.locator}; quote: ${JSON.stringify(citation.quote)}`
    ),
    ""
  ].join("\n");
  const html = renderHtml(packet, byPassage, citations);
  return { markdown, html, citations: Object.freeze(citations.map((citation) => Object.freeze({ ...citation }))) };
}

function riskSection(
  title: string,
  notes: LocalReportPacket["riskNotes"]
): string[] {
  if (notes.length === 0) return [];
  return [
    `## ${title}`,
    "",
    ...notes.flatMap((note) => [
      `- ${note.summary}`,
      ...(note.caveat === undefined ? [] : [`  Caveat: ${note.caveat}`]),
      `  Sources: ${note.sourceRefs.join(", ")}`,
      ""
    ])
  ];
}

function renderHtml(
  packet: LocalReportPacket,
  byPassage: ReadonlyMap<string, readonly ResolvedCitation[]>,
  citations: readonly ResolvedCitation[]
): string {
  const sections = packet.draftSections.map((section) => {
    const passages = section.passages.map((passage) => {
      const marks = (byPassage.get(passage.passageId) ?? [])
        .map((citation) => `<sup>[${citation.number}]</sup>`)
        .join("");
      return `<p>${escapeHtml(passage.text)}${marks}</p>`;
    }).join("");
    return `<section><h2>${escapeHtml(section.title)}</h2>${passages}</section>`;
  }).join("");
  const contradictions = htmlNotes("Timeline and contradictions", packet.riskNotes.filter((note) => note.kind === "contradiction"));
  const uncertainty = htmlNotes("Uncertainty", packet.riskNotes.filter((note) => note.kind === "uncertainty"));
  const sources = citations.map((citation) =>
    `<li>document: ${escapeHtml(citation.document)}; locator: ${escapeHtml(citation.locator)}; quote: ${escapeHtml(JSON.stringify(citation.quote))}</li>`
  ).join("");
  return [
    "<!DOCTYPE html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    `<title>${escapeHtml(`Report ${packet.runId}`)}</title>`,
    "<style>",
    "body{font-family:Georgia,serif;max-width:40rem;margin:2rem auto;line-height:1.5;color:#1a1a1a;background:#fff}",
    "h1,h2{font-family:Palatino,Georgia,serif}",
    "</style>",
    "</head>",
    "<body>",
    `<h1>${escapeHtml(`Report ${packet.runId}`)}</h1>`,
    `<p>Generated ${escapeHtml(packet.generatedAt)}.</p>`,
    "<p>This file is a local report export. It was not sent or published.</p>",
    sections,
    contradictions,
    uncertainty,
    "<section><h2>Sources</h2><ol>",
    sources,
    "</ol></section>",
    "</body>",
    "</html>",
    ""
  ].join("\n");
}

function htmlNotes(title: string, notes: LocalReportPacket["riskNotes"]): string {
  if (notes.length === 0) return "";
  const items = notes.map((note) => {
    const caveat = note.caveat === undefined ? "" : ` Caveat: ${escapeHtml(note.caveat)}`;
    return `<li>${escapeHtml(note.summary)}${caveat} Sources: ${escapeHtml(note.sourceRefs.join(", "))}</li>`;
  }).join("");
  return `<section><h2>${escapeHtml(title)}</h2><ul>${items}</ul></section>`;
}

function citedEvidenceIds(packet: LocalReportPacket): string[] {
  return unique(packet.citationMap.flatMap((entry) => entry.evidenceCitations.map((item) => item.evidenceId))).sort();
}

function riskNoteEvidenceIds(packet: LocalReportPacket): string[] {
  return unique(packet.riskNotes.flatMap((note) =>
    note.sourceRefs.filter((ref) => /^ev_[a-zA-Z0-9_-]+$/.test(ref))
  )).sort();
}

function outputIsSecretSafe(value: string): boolean {
  if (!isAgentSecretSafeText(value)) return false;
  try {
    assertSecretSafeText(value);
    return true;
  } catch {
    return false;
  }
}

function blocked(packetHash: ContentHash, reasons: readonly string[]): ReportExportEvaluation {
  return Object.freeze({
    packetHash,
    publishable: false,
    status: "blocked" as const,
    reasons: Object.freeze(unique(reasons)),
    citations: Object.freeze([])
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
