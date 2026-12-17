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
  readonly passage: string;
  readonly quote: string;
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
  return renderReportViews(parseLocalReportPacket(packet), events).markdown;
}

export function renderReportHtml(packet: LocalReportPacket, events: readonly KnowledgeEvent[]): string {
  return renderReportViews(parseLocalReportPacket(packet), events).html;
}

export function evaluateReportExport(input: {
  readonly packet: LocalReportPacket;
  readonly events: readonly KnowledgeEvent[];
  readonly actorId: string;
  readonly checklist?: ReportExportChecklist | undefined;
}): ReportExportEvaluation {
  const packet = parseLocalReportPacket(input.packet);
  const packetHash = hashReportPacket(packet);
  const contentReasons = [
    ...unreviewedReasons(packet, input.events),
    ...governanceReasons(packet, input.events, input.checklist)
  ];
  if (contentReasons.length > 0) {
    return blocked(packetHash, contentReasons);
  }

  const views = renderReportViews(packet, input.events);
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

function unreviewedReasons(packet: LocalReportPacket, events: readonly KnowledgeEvent[]): string[] {
  const graph = buildGraphProjection(events);
  const reasons: string[] = [];
  for (const citation of packet.citationMap) {
    for (const assertionId of citation.acceptedAssertionRefs) {
      const projected = graph.assertions.get(assertionId);
      const acceptedEvent = projected?.acceptedByEventId === undefined
        ? undefined
        : events.find((event) => event.id === projected.acceptedByEventId);
      const rich = acceptedKnowledgeSource(graph, events, assertionId);
      const humanAccepted = acceptedEvent?.type === "assertion.accepted" && acceptedEvent.context.actor.kind === "human";
      const evidenceMatches = projected?.evidenceId !== undefined &&
        citation.evidenceCitations.some((item) => item.evidenceId === projected.evidenceId);
      if ((!humanAccepted && rich === undefined) || (projected?.reviewState === "accepted" && !evidenceMatches && rich === undefined)) {
        reasons.push("An assertion cited by the report is not an accepted human review.");
      }
    }
    for (const claimId of citation.reviewedClaimRefs) {
      const claims = events.filter((event): event is KnowledgeEventOf<"claim.created"> =>
        event.type === "claim.created" && event.payload.claimId === claimId
      );
      const claim = claims.length === 1 ? claims[0] : undefined;
      if (claim === undefined || claim.context.actor.kind !== "human" ||
        !citation.sourceEventIds.includes(claim.id)) {
        reasons.push("A reviewed claim cited by the report is missing or was not recorded by a human.");
      }
    }
  }
  return unique(reasons);
}

function governanceReasons(
  packet: LocalReportPacket,
  events: readonly KnowledgeEvent[],
  checklist: ReportExportChecklist | undefined
): string[] {
  let preview: ReturnType<typeof buildGovernanceExportPreview>;
  try {
    preview = buildGovernanceExportPreview(events);
  } catch {
    return ["Governance for the cited evidence could not be verified."];
  }
  const reasons: string[] = [];
  for (const evidenceId of citedEvidenceIds(packet)) {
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
  const cited = citedEvidenceIds(packet);
  if (!sameStrings(cited, checklist.includedEvidenceIds)) {
    reasons.push("The checklist does not match this report packet.");
  }
  return unique(reasons);
}

function renderReportViews(packet: LocalReportPacket, events: readonly KnowledgeEvent[]): {
  readonly markdown: string;
  readonly html: string;
  readonly citations: readonly ReportCanonicalCitation[];
} {
  const citations = canonicalCitations(packet, events);
  const byPassage = new Map<string, ReportCanonicalCitation[]>();
  for (const citation of citations) {
    const list = byPassage.get(citation.passage) ?? [];
    list.push(citation);
    byPassage.set(citation.passage, list);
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
      `[${citation.number}] document: ${citation.document}; passage: ${citation.passage}; quote: ${JSON.stringify(citation.quote)}`
    ),
    ""
  ].join("\n");
  const html = renderHtml(packet, byPassage, citations);
  return { markdown, html, citations: Object.freeze(citations.map((citation) => Object.freeze({ ...citation }))) };
}

function canonicalCitations(packet: LocalReportPacket, events: readonly KnowledgeEvent[]): ReportCanonicalCitation[] {
  const citations: ReportCanonicalCitation[] = [];
  const seen = new Map<string, number>();
  for (const section of packet.draftSections) {
    for (const passage of section.passages) {
      const entry = packet.citationMap.find((item) => item.passageId === passage.passageId);
      const evidence = [...(entry?.evidenceCitations ?? [])].sort((left, right) =>
        left.evidenceId.localeCompare(right.evidenceId) || left.contentHash.localeCompare(right.contentHash)
      );
      for (const item of evidence) {
        const key = `${passage.passageId}:${item.evidenceId}:${item.contentHash}`;
        if (seen.has(key)) continue;
        const number = citations.length + 1;
        seen.set(key, number);
        citations.push({
          number,
          document: documentLabel(events, item.evidenceId, item.contentHash),
          passage: passage.passageId,
          quote: passage.text,
          evidenceId: item.evidenceId,
          contentHash: item.contentHash
        });
      }
    }
  }
  return citations;
}

function documentLabel(events: readonly KnowledgeEvent[], evidenceId: string, contentHash: string): string {
  const ingested = events.find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
    event.type === "evidence.ingested" &&
    event.payload.evidenceId === evidenceId &&
    event.payload.contentHash === contentHash
  );
  const label = ingested?.payload.source.label;
  return label !== undefined && label.trim().length > 0 ? label : evidenceId;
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
  byPassage: ReadonlyMap<string, readonly ReportCanonicalCitation[]>,
  citations: readonly ReportCanonicalCitation[]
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
    `<li>document: ${escapeHtml(citation.document)}; passage: ${escapeHtml(citation.passage)}; quote: ${escapeHtml(JSON.stringify(citation.quote))}</li>`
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
