import {
  buildCitationEdge,
  sha256ContentHash,
  type ContentHash,
  type ReplayLogEntry,
  type ScalarPropertyValue
} from "../../helix-contrib/src/index.js";
import type { KnowledgeEvent } from "./contracts.js";
import type { ExtractionArtifact } from "./extraction-contracts.js";
import { buildGraphProjection } from "./graph-projection.js";
import { bridgeEntry, mentionBridgeKind, quoteNamesBridge } from "./helix-bridge.js";
import { partialDateSchema } from "./knowledge-dates.js";
import { matchGroundedValue, usesUSDateOrder } from "./knowledge-grounding.js";
import type { ReviewedKnowledgeProposal } from "./knowledge-projection.js";

export const COUNTY_NA_BLINDSPOT_KIND = "county-na";
export const HELIX_STRUCTURED_PROPERTIES_VERSION = 1;

const CANONICAL_ISO_DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const AMOUNT_PREDICATE_PATTERN =
  /(?:^|[_-])(?:amount|cost|fee|fees|price|payment|paid|salary|budget|total|value|award|invoice|spend|funding|dollar|usd)(?:$|[_-])/i;
const CURRENCY_AMOUNT_PATTERN =
  /^\s*(?:(?<sign1>-)\s*)?(?<currency>[$€£]|USD\s+|EUR\s+|GBP\s+)?(?<sign2>-)?\s*(?<digits>(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?<suffix>USD|EUR|GBP)?\s*$/i;

export function canonicalIsoDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length !== 10 || !CANONICAL_ISO_DATE_PATTERN.test(trimmed)) return undefined;
  return partialDateSchema.safeParse(trimmed).success ? trimmed : undefined;
}

export function canonicalNumericAmount(value: unknown, predicate?: string): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  const match = CURRENCY_AMOUNT_PATTERN.exec(trimmed);
  if (match?.groups === undefined) return undefined;
  const { sign1, sign2, currency, digits, suffix } = match.groups;
  if (sign1 !== undefined && sign2 !== undefined) return undefined;
  if (digits === undefined) return undefined;
  const hasCurrency = currency !== undefined || suffix !== undefined;
  const isAmountPredicate = predicate !== undefined && AMOUNT_PREDICATE_PATTERN.test(predicate);
  if (!hasCurrency && !isAmountPredicate) return undefined;
  const normalized = digits.replaceAll(",", "");
  const whole = normalized.split(".")[0] ?? "";
  if (whole.length > 1 && whole.startsWith("0")) return undefined;
  const sign = sign1 !== undefined || sign2 !== undefined ? -1 : 1;
  const parsed = sign * Number(normalized);
  if (!Number.isFinite(parsed)) return undefined;
  return Object.is(parsed, -0) ? 0 : parsed;
}

export function passageBlindspotKind(
  locator: ExtractionArtifact["passages"][number]["locator"]
): typeof COUNTY_NA_BLINDSPOT_KIND | undefined {
  if (locator.kind !== "csv" && locator.kind !== "xlsx") return undefined;
  if (!("cells" in locator)) return undefined;
  const hasCountyNa = locator.cells.some(
    (cell) => cell.header.trim().toLowerCase() === "county" && /^n\s*\/\s*a$/i.test(cell.value.trim())
  );
  return hasCountyNa ? COUNTY_NA_BLINDSPOT_KIND : undefined;
}

export function extractProposalIsoDate(proposal: ReviewedKnowledgeProposal): string | undefined {
  if (proposal.value.type === "date") {
    return canonicalIsoDate(proposal.value.value);
  }
  if (proposal.kind === "occurrence") {
    return proposal.occurredTime !== undefined
      ? canonicalIsoDate(proposal.occurredTime.start)
      : canonicalIsoDate(proposal.publicationTime?.start);
  }
  if (proposal.attributes !== undefined) {
    for (const attribute of proposal.attributes) {
      if (attribute.value.type === "date") {
        const parsed = canonicalIsoDate(attribute.value.value);
        if (parsed !== undefined) return parsed;
      }
    }
  }
  return undefined;
}

export function extractProposalNumericAmount(proposal: ReviewedKnowledgeProposal): number | undefined {
  if (proposal.value.type === "number") {
    return canonicalNumericAmount(proposal.value.value, proposal.predicate);
  }
  if (proposal.value.type === "string") {
    const fromValue = canonicalNumericAmount(proposal.value.value, proposal.predicate);
    if (fromValue !== undefined) return fromValue;
  }
  if (proposal.attributes !== undefined) {
    for (const attribute of proposal.attributes) {
      if (attribute.value.type === "number" && AMOUNT_PREDICATE_PATTERN.test(attribute.predicate)) {
        const parsed = canonicalNumericAmount(attribute.value.value, attribute.predicate);
        if (parsed !== undefined) return parsed;
      }
    }
    for (const attribute of proposal.attributes) {
      if (attribute.value.type === "number") {
        const parsed = canonicalNumericAmount(attribute.value.value, attribute.predicate);
        if (parsed !== undefined) return parsed;
      }
      if (attribute.value.type === "string") {
        const parsed = canonicalNumericAmount(attribute.value.value, attribute.predicate);
        if (parsed !== undefined) return parsed;
      }
    }
  }
  return undefined;
}

export function helixPassageStableKey(evidenceId: string, extractionId: string, passageIndex: number): string {
  return `passage:${evidenceId}:${extractionId}:${passageIndex}`;
}

export interface Version2KnowledgeReplayInput {
  readonly entries: ReplayLogEntry[];
  readonly events: readonly KnowledgeEvent[];
  readonly passageExists: (evidenceId: string, extractionId: string, passageIndex: number) => boolean;
  readonly contentHashByEvidenceId: ReadonlyMap<string, ContentHash>;
  readonly entityLabels: ReadonlyMap<string, string>;
}

/**
 * Projects accepted version-2 proposals onto the replay log.
 * Unaccepted proposals stay in the ledger and are not written as nodes.
 */
export function applyVersion2KnowledgeProjection(input: Version2KnowledgeReplayInput): void {
  const knowledge = buildGraphProjection(input.events).knowledge;
  const factsByEntity = new Map<string, AcceptedFactRecord[]>();
  const mentions = new Map<string, MentionWrite>();
  const edges: ReplayLogEntry[] = [];

  for (const binding of knowledge.bindings) {
    const proposal = knowledge.proposals.find((item) => item.assertionId === binding.assertionId);
    if (proposal?.reviewState !== "accepted") continue;
    const citation = primaryCitation(proposal, input);
    if (citation === undefined) continue;
    const entityKey = `entity:${binding.entityId}`;
    const entityLabel = input.entityLabels.get(binding.entityId);
    const history = knowledge.bindingHistory.filter((item) => item.mentionId === binding.mentionId);
    const authority = history.at(-1);
    if (entityLabel === undefined || authority === undefined) continue;
    const write: MentionWrite = {
      mentionId: binding.mentionId,
      entityId: binding.entityId,
      entityType: binding.entityType,
      label: binding.label,
      assertionId: binding.assertionId,
      evidenceId: citation.evidenceId,
      contentHash: citation.contentHash,
      authorityId: authority.eventId,
      locator: JSON.stringify(citation.locator),
      supersedes: history.slice(0, -1).map((item) => item.eventId)
    };
    mentions.set(binding.mentionId, write);
    edges.push({
      kind: "edge",
      edgeLabel: "BOUND_TO",
      stableKey: `bound:${binding.mentionId}:${binding.entityId}:${authority.eventId}`,
      from: { label: "Mention", stableKey: `mention:${binding.mentionId}` },
      to: { label: entityLabel, stableKey: entityKey },
      provenance: {
        sourceId: citation.evidenceId,
        contentHash: citation.contentHash,
        authorityId: authority.eventId,
        locator: JSON.stringify(citation.locator)
      },
      properties: {
        mentionId: binding.mentionId,
        entityId: binding.entityId,
        entityType: binding.entityType,
        assertionId: binding.assertionId,
        ...(binding.previousEntityId ? { previousEntityId: binding.previousEntityId } : {})
      }
    });
  }

  for (const mention of mentions.values()) {
    input.entries.push({
      kind: "node",
      label: "Mention",
      stableKey: `mention:${mention.mentionId}`,
      provenance: {
        sourceId: mention.evidenceId,
        contentHash: mention.contentHash,
        authorityId: mention.authorityId,
        locator: mention.locator
      },
      ...(mention.supersedes.length === 0 ? {} : { supersedesAuthorityIds: mention.supersedes }),
      properties: {
        mentionId: mention.mentionId,
        entityId: mention.entityId,
        entityType: mention.entityType,
        label: mention.label,
        assertionId: mention.assertionId
      }
    });
  }

  for (const proposal of knowledge.proposals) {
    if (proposal.reviewState !== "accepted" || groundedCitations(proposal, input).length === 0) continue;
    const acceptEventId = proposal.history.findLast((item) => item.action === "accept")?.eventId;
    if (acceptEventId === undefined) continue;
    for (const [citationIndex, citation] of proposal.evidence.entries()) {
      const recorded = input.contentHashByEvidenceId.get(citation.evidenceId);
      if (recorded === undefined || recorded !== citation.sourceContentHash) continue;
      const passageKey = helixPassageStableKey(citation.evidenceId, citation.extractionId, citation.passageIndex);
      if (!input.passageExists(citation.evidenceId, citation.extractionId, citation.passageIndex)) continue;
      const quoteHash = sha256ContentHash(citation.quote);
      const contentHash = recorded;
      const factAuthority = proposal.kind === "entity"
        ? mentions.get(proposal.mentionId ?? "")?.authorityId ?? acceptEventId
        : acceptEventId;
      if (proposal.kind === "fact" && proposal.subjectEntityId) {
        const records = factsByEntity.get(proposal.subjectEntityId) ?? [];
        records.push({
          assertionId: proposal.assertionId,
          predicate: proposal.predicate,
          value: factValue(proposal),
          ...(proposal.value.type === "number" && proposal.value.unit ? { unit: proposal.value.unit } : {}),
          ...(proposal.value.type === "date" && proposal.value.normalization
            ? { sourceExpression: proposal.value.normalization.sourceExpression }
            : {}),
          quoteHash,
          passageKey,
          evidenceId: citation.evidenceId,
          contentHash,
          authorityId: factAuthority
        });
        factsByEntity.set(proposal.subjectEntityId, records);
      }
      for (const from of citationSources(proposal, input, mentions)) {
        const citationEdge = buildCitationEdge({
          edgeLabel: "CITES",
          stableKey: `cites:${from.stableKey}:${proposal.assertionId}:${citationIndex}:${quoteHash}`,
          from: { label: from.label, stableKey: from.stableKey },
          to: { label: "Passage", stableKey: passageKey },
          provenance: {
            sourceId: citation.evidenceId,
            contentHash,
            authorityId: from.label === "Mention" ? (mentions.get(from.mentionId ?? "")?.authorityId ?? factAuthority) : factAuthority,
            locator: JSON.stringify(citation.locator)
          },
          quote: citation.quote,
          properties: {
            assertionId: proposal.assertionId,
            predicate: proposal.predicate,
            passageKey
          }
        });
        edges.push({ kind: "edge", ...citationEdge });
      }
    }
  }

  const proposalsByAssertionId = new Map<string, ReviewedKnowledgeProposal>();
  for (const proposal of knowledge.proposals) {
    if (proposal.reviewState === "accepted") {
      proposalsByAssertionId.set(proposal.assertionId, proposal);
    }
  }

  for (const entry of input.entries) {
    if (entry.kind !== "node" || entry.properties === undefined) continue;
    if (entry.label === "Assertion") {
      const assertionId = typeof entry.properties.assertionId === "string" ? entry.properties.assertionId : undefined;
      const proposal = assertionId === undefined ? undefined : proposalsByAssertionId.get(assertionId);
      if (proposal !== undefined) {
        const props = entry.properties as Record<string, ScalarPropertyValue>;
        const isoDate = extractProposalIsoDate(proposal);
        if (isoDate !== undefined) {
          props.isoDate = isoDate;
        }
        const numericAmount = extractProposalNumericAmount(proposal);
        if (numericAmount !== undefined) {
          props.numericAmount = numericAmount;
        }
      }
      continue;
    }
    const entityId = typeof entry.properties.entityId === "string" ? entry.properties.entityId : undefined;
    if (entityId === undefined || entry.stableKey !== `entity:${entityId}`) continue;
    const facts = factsByEntity.get(entityId);
    if (facts === undefined || facts.length === 0) continue;
    facts.sort((left, right) =>
      left.assertionId.localeCompare(right.assertionId) ||
      left.passageKey.localeCompare(right.passageKey) ||
      left.quoteHash.localeCompare(right.quoteHash)
    );
    (entry.properties as Record<string, ScalarPropertyValue>).acceptedFactsJson = JSON.stringify(facts);
  }

  appendInvestigativeStructure(input, knowledge, edges);
  input.entries.push(...edges);
}

interface MentionWrite {
  mentionId: string;
  entityId: string;
  entityType: string;
  label: string;
  assertionId: string;
  evidenceId: string;
  contentHash: ContentHash;
  authorityId: string;
  locator: string;
  supersedes: string[];
}

interface AcceptedFactRecord {
  assertionId: string;
  predicate: string;
  value: string | number | boolean;
  unit?: string;
  sourceExpression?: string;
  quoteHash: string;
  passageKey: string;
  evidenceId: string;
  contentHash: string;
  authorityId: string;
}

function appendInvestigativeStructure(
  input: Version2KnowledgeReplayInput,
  knowledge: ReturnType<typeof buildGraphProjection>["knowledge"],
  edges: ReplayLogEntry[]
): void {
  const { entries, events, entityLabels } = input;
  const matterKeys = new Set<string>();
  const emittedOccurrences = new Set<string>();
  for (const proposal of [...knowledge.proposals].reverse()) {
    const citations = groundedCitations(proposal, input);
    if (!citations.length) continue;
    // Retain immutable name references outside the accepted graph. Readback checks review state.
    const mentionKind = proposal.kind === "entity" ? mentionBridgeKind(proposal.entityType) : undefined;
    if (mentionKind && proposal.value.type === "string") {
      for (const citation of citations) {
        if (!quoteNamesBridge(mentionKind, proposal.value.value, citation.quote)) continue;
        entries.push(bridgeEntry({
          kind: mentionKind, value: proposal.value.value, assertionId: proposal.assertionId,
          authorityId: proposal.proposalEventId, citation, citationIndex: citation.citationIndex, role: "name"
        }));
      }
    }
    if (proposal.reviewState !== "accepted") continue;
    const authorityId = proposal.history.findLast((item) => item.action === "accept")?.eventId;
    const assertionKey = assertionStableKey(entries, proposal.assertionId);
    if (!assertionKey || !authorityId) continue;
    const usDateOrder = usesUSDateOrder(events, proposal.workspaceId, authorityId);

    const provenanceFor = (citation: (typeof citations)[number]) => ({
      sourceId: citation.evidenceId,
      contentHash: citation.contentHash,
      authorityId,
      locator: JSON.stringify(citation.locator)
    });
    const cite = (label: string, stableKey: string, citation: (typeof citations)[number], index: number) => {
      const passageKey = helixPassageStableKey(citation.evidenceId, citation.extractionId, citation.passageIndex);
      edges.push({ kind: "edge", ...buildCitationEdge({
        edgeLabel: "CITES",
        stableKey: `cites:${stableKey}:${proposal.assertionId}:${index}`,
        from: { label, stableKey },
        to: { label: "Passage", stableKey: passageKey },
        provenance: provenanceFor(citation),
        quote: citation.quote,
        properties: { assertionId: proposal.assertionId, passageKey }
      }) });
    };
    const addDate = (
      from: { label: string; stableKey: string },
      role: string,
      value: string,
      normalization?: NonNullable<ReviewedKnowledgeProposal["occurredTime"]>["startNormalization"]
    ) => {
      const grounded = citations.filter((citation) =>
        (normalization === undefined || citation.citationIndex === normalization.citationIndex) &&
        matchGroundedValue({ type: "date", value, ...(normalization ? { normalization } : {}) }, citation.quote, usDateOrder) !== undefined
      );
      if (!grounded.length) return;
      const stableKey = `date:${proposal.assertionId}:${role}`;
      const provenance = provenanceFor(grounded[0]!);
      const isoDate = canonicalIsoDate(value);
      entries.push({
        kind: "node",
        label: "Date",
        stableKey,
        provenance,
        properties: {
          date: value,
          role,
          ...(isoDate === undefined ? {} : { isoDate })
        }
      });
      edges.push({ kind: "edge", edgeLabel: "HAS_DATE", stableKey: `has:${stableKey}`, from,
        to: { label: "Date", stableKey }, provenance });
      for (const citation of grounded) {
        cite("Date", stableKey, citation, citations.indexOf(citation));
        entries.push(bridgeEntry({
          kind: "date", value, assertionId: proposal.assertionId, authorityId,
          citation, citationIndex: citation.citationIndex, role
        }));
      }
    };

    if (proposal.kind === "fact" && proposal.value.type === "date") {
      const label = proposal.subjectEntityId ? entityLabels.get(proposal.subjectEntityId) : undefined;
      addDate(label ? { label, stableKey: `entity:${proposal.subjectEntityId}` } : { label: "Assertion", stableKey: assertionKey },
        "fact", proposal.value.value, proposal.value.normalization);
    }
    if (proposal.kind !== "occurrence" || !proposal.occurrenceId) continue;
    const stableKey = `occurrence:${proposal.occurrenceId}`;
    const occurrence = { label: "Occurrence", stableKey };
    const provenance = provenanceFor(citations[0]!);
    edges.push({ kind: "edge", edgeLabel: "SUPPORTS_OCCURRENCE",
      stableKey: `supports_occurrence:${proposal.assertionId}`,
      from: { label: "Assertion", stableKey: assertionKey }, to: occurrence, provenance });
    citations.forEach((citation, index) => cite("Occurrence", stableKey, citation, index));
    const selected = !emittedOccurrences.has(stableKey);
    const dateSubject = selected ? occurrence : { label: "Assertion", stableKey: assertionKey };
    for (const [role, time] of [["occurred", proposal.occurredTime], ["published", proposal.publicationTime]] as const) {
      if (!time) continue;
      addDate(dateSubject, `${role}-start`, time.start, time.startNormalization);
      if (time.end) addDate(dateSubject, `${role}-end`, time.end, time.endNormalization);
    }
    if (!selected) continue;
    emittedOccurrences.add(stableKey);
    const occurrenceIsoDate = extractProposalIsoDate(proposal);
    const occurrenceNumericAmount = extractProposalNumericAmount(proposal);
    entries.push({ kind: "node", ...occurrence, provenance, properties: {
      occurrenceId: proposal.occurrenceId,
      occurrenceType: proposal.predicate,
      value: factValue(proposal),
      ...(proposal.occurredTime ? { occurredTimeJson: JSON.stringify(proposal.occurredTime) } : {}),
      ...(proposal.publicationTime ? { publicationTimeJson: JSON.stringify(proposal.publicationTime) } : {}),
      ...(occurrenceIsoDate === undefined ? {} : { isoDate: occurrenceIsoDate }),
      ...(occurrenceNumericAmount === undefined ? {} : { numericAmount: occurrenceNumericAmount })
    } });
    for (const [index, participant] of (proposal.participants ?? []).entries()) {
      const binding = knowledge.bindings.find((item) => item.mentionId === participant.mentionId);
      const label = binding && entityLabels.get(binding.entityId);
      if (!label || !binding) continue;
      edges.push({ kind: "edge", edgeLabel: "PARTICIPATED_IN",
        stableKey: `participant:${proposal.assertionId}:${index}`,
        from: { label, stableKey: `entity:${binding.entityId}` }, to: occurrence, provenance,
        properties: { role: participant.role } });
    }
  }

  for (const matter of knowledge.cases) {
    const event = events.findLast((item) => item.type === "investigation.created" && item.payload.caseId === matter.caseId);
    if (!event) continue;
    const stableKey = `matter:${matter.caseId}`;
    matterKeys.add(stableKey);
    entries.push({ kind: "node", label: "Matter", stableKey, properties: { ...matter },
      provenance: { sourceId: matter.caseId, authorityId: event.id, sourceEventId: event.id } });
  }
  for (const member of knowledge.memberships) {
    const event = events.findLast((item) => item.type === "investigation.membership.changed" &&
      item.payload.caseId === member.caseId && item.payload.targetKind === member.targetKind && item.payload.targetId === member.targetId);
    const from = { label: "Matter", stableKey: `matter:${member.caseId}` };
    const targetKey = member.targetKind === "evidence" ? `doc:${member.targetId}`
      : member.targetKind === "entity" ? `entity:${member.targetId}` : assertionStableKey(entries, member.targetId);
    const target = entries.find((entry) => entry.kind === "node" && entry.stableKey === targetKey);
    if (!event || !matterKeys.has(from.stableKey) || target?.kind !== "node" || target.provenance.contentHash === undefined) continue;
    edges.push({ kind: "edge", edgeLabel: "MATTER_INCLUDES", stableKey: `membership:${event.id}`,
      from, to: { label: target.label, stableKey: target.stableKey },
      provenance: { ...target.provenance, authorityId: event.id } });
  }
  for (const hypothesis of knowledge.hypotheses) {
    const references = new Set([...hypothesis.supporting, ...hypothesis.contradicting]);
    const referenced = knowledge.proposals.filter((proposal) => references.has(proposal.assertionId));
    if (referenced.some((proposal) => !groundedCitations(proposal, input).length)) continue;
    const event = events.findLast((item) => item.type === "investigation.hypothesis.recorded" &&
      item.payload.hypothesisId === hypothesis.hypothesisId);
    if (!event || !matterKeys.has(`matter:${hypothesis.caseId}`)) continue;
    const citation = referenced.flatMap((proposal) => groundedCitations(proposal, input))[0];
    const provenance = citation
      ? { sourceId: citation.evidenceId, authorityId: event.id, contentHash: citation.contentHash }
      : { sourceId: hypothesis.hypothesisId, authorityId: event.id, sourceEventId: event.id };
    entries.push({ kind: "node", label: "Hypothesis", stableKey: `hypothesis:${hypothesis.hypothesisId}`, provenance,
      properties: { hypothesisId: hypothesis.hypothesisId, caseId: hypothesis.caseId, statement: hypothesis.statement,
        supportingJson: JSON.stringify(hypothesis.currentSupporting.filter((id) => assertionStableKey(entries, id))),
        contradictingJson: JSON.stringify(hypothesis.currentContradicting.filter((id) => assertionStableKey(entries, id))) } });
  }
}

function citationSources(
  proposal: ReviewedKnowledgeProposal,
  input: Version2KnowledgeReplayInput,
  mentions: ReadonlyMap<string, MentionWrite>
): Array<{ label: string; stableKey: string; mentionId?: string }> {
  const sources: Array<{ label: string; stableKey: string; mentionId?: string }> = [];
  const entityId = proposal.kind === "entity"
    ? mentions.get(proposal.mentionId ?? "")?.entityId
    : proposal.subjectEntityId;
  const label = entityId === undefined ? undefined : input.entityLabels.get(entityId);
  if (label !== undefined) {
    sources.push({ label, stableKey: `entity:${entityId}` });
  }
  if (proposal.kind === "entity" && proposal.mentionId && mentions.has(proposal.mentionId)) {
    sources.push({ label: "Mention", stableKey: `mention:${proposal.mentionId}`, mentionId: proposal.mentionId });
  }
  if (sources.length === 0) {
    const assertionKey = assertionStableKey(input.entries, proposal.assertionId);
    if (assertionKey !== undefined) sources.push({ label: "Assertion", stableKey: assertionKey });
  }
  return sources;
}

function groundedCitations(
  proposal: ReviewedKnowledgeProposal,
  input: Version2KnowledgeReplayInput
): Array<ReviewedKnowledgeProposal["evidence"][number] & { contentHash: ContentHash; citationIndex: number }> {
  const citations = [];
  for (const [citationIndex, citation] of proposal.evidence.entries()) {
    const recorded = input.contentHashByEvidenceId.get(citation.evidenceId);
    if (recorded === undefined || recorded !== citation.sourceContentHash) return [];
    if (!input.passageExists(citation.evidenceId, citation.extractionId, citation.passageIndex)) continue;
    citations.push({ ...citation, contentHash: recorded, citationIndex });
  }
  return citations;
}

function primaryCitation(
  proposal: ReviewedKnowledgeProposal,
  input: Version2KnowledgeReplayInput
): (ReviewedKnowledgeProposal["evidence"][number] & { contentHash: ContentHash }) | undefined {
  return groundedCitations(proposal, input)[0];
}

function factValue(proposal: ReviewedKnowledgeProposal): string | number | boolean {
  if (proposal.value.type === "entity") return proposal.value.mentionId;
  return proposal.value.value;
}

function assertionStableKey(entries: readonly ReplayLogEntry[], assertionId: string): string | undefined {
  for (const entry of entries) {
    if (entry.kind === "node" && entry.label === "Assertion" && entry.properties?.assertionId === assertionId) {
      return entry.stableKey;
    }
  }
  return undefined;
}
