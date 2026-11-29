import {
  buildCitationEdge,
  sha256ContentHash,
  type ContentHash,
  type ReplayLogEntry,
  type ScalarPropertyValue
} from "../../helix-contrib/src/index.js";
import type { KnowledgeEvent } from "./contracts.js";
import { buildGraphProjection } from "./graph-projection.js";
import type { ReviewedKnowledgeProposal } from "./knowledge-projection.js";

export function helixPassageStableKey(evidenceId: string, extractionId: string, passageIndex: number): string {
  return `passage:${evidenceId}:${extractionId}:${passageIndex}`;
}

export interface Version2KnowledgeReplayInput {
  readonly entries: ReplayLogEntry[];
  readonly events: readonly KnowledgeEvent[];
  readonly passageStableKeys: ReadonlySet<string>;
  readonly contentHashByEvidenceId: ReadonlyMap<string, ContentHash>;
}

/**
 * Projects accepted version-2 proposals onto the replay log.
 * Unaccepted proposals stay in the ledger and are not written as nodes.
 * Mention, entity, and citation labels are chosen by the caller allowlist;
 * this module does not teach Helix a new domain label set.
 */
export function applyVersion2KnowledgeProjection(input: Version2KnowledgeReplayInput): void {
  const knowledge = buildGraphProjection(input.events).knowledge;
  const factsByEntity = new Map<string, AcceptedFactRecord[]>();
  const mentions = new Map<string, MentionWrite>();
  const edges: ReplayLogEntry[] = [];

  for (const binding of knowledge.bindingHistory) {
    const proposal = knowledge.proposals.find((item) => item.assertionId === binding.assertionId);
    if (proposal?.reviewState !== "accepted") continue;
    const citation = primaryCitation(proposal, input);
    if (citation === undefined) continue;
    const entityKey = `entity:${binding.entityId}`;
    if (!hasNode(input.entries, "Entity", entityKey)) continue;
    const prior = mentions.get(binding.mentionId);
    const write: MentionWrite = {
      mentionId: binding.mentionId,
      entityId: binding.entityId,
      entityType: binding.entityType,
      label: binding.label,
      assertionId: binding.assertionId,
      evidenceId: citation.evidenceId,
      contentHash: citation.contentHash,
      authorityId: binding.eventId,
      locator: JSON.stringify(citation.locator),
      supersedes: prior === undefined ? [] : [...prior.supersedes, prior.authorityId]
    };
    mentions.set(binding.mentionId, write);
    edges.push({
      kind: "edge",
      edgeLabel: "BOUND_TO",
      stableKey: `bound:${binding.mentionId}:${binding.entityId}:${binding.eventId}`,
      from: { label: "Mention", stableKey: `mention:${binding.mentionId}` },
      to: { label: "Entity", stableKey: entityKey },
      provenance: {
        sourceId: citation.evidenceId,
        contentHash: citation.contentHash,
        authorityId: binding.eventId,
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
    if (proposal.reviewState !== "accepted") continue;
    const acceptEventId = proposal.history.findLast((item) => item.action === "accept")?.eventId;
    if (acceptEventId === undefined) continue;
    for (const [citationIndex, citation] of proposal.evidence.entries()) {
      const recorded = input.contentHashByEvidenceId.get(citation.evidenceId);
      if (recorded === undefined || recorded !== citation.sourceContentHash) continue;
      const passageKey = helixPassageStableKey(citation.evidenceId, citation.extractionId, citation.passageIndex);
      if (!input.passageStableKeys.has(passageKey)) continue;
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
      for (const from of citationSources(proposal, input.entries, mentions)) {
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

  for (const entry of input.entries) {
    if (entry.kind !== "node" || entry.label !== "Entity") continue;
    const entityId = typeof entry.properties?.entityId === "string" ? entry.properties.entityId : undefined;
    if (entityId === undefined) continue;
    const facts = factsByEntity.get(entityId);
    if (facts === undefined || facts.length === 0 || entry.properties === undefined) continue;
    facts.sort((left, right) =>
      left.assertionId.localeCompare(right.assertionId) ||
      left.passageKey.localeCompare(right.passageKey) ||
      left.quoteHash.localeCompare(right.quoteHash)
    );
    (entry.properties as Record<string, ScalarPropertyValue>).acceptedFactsJson = JSON.stringify(facts);
  }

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

function citationSources(
  proposal: ReviewedKnowledgeProposal,
  entries: readonly ReplayLogEntry[],
  mentions: ReadonlyMap<string, MentionWrite>
): Array<{ label: "Entity" | "Mention" | "Assertion"; stableKey: string; mentionId?: string }> {
  const sources: Array<{ label: "Entity" | "Mention" | "Assertion"; stableKey: string; mentionId?: string }> = [];
  const entityId = proposal.kind === "entity"
    ? mentions.get(proposal.mentionId ?? "")?.entityId
    : proposal.subjectEntityId;
  if (entityId !== undefined && hasNode(entries, "Entity", `entity:${entityId}`)) {
    sources.push({ label: "Entity", stableKey: `entity:${entityId}` });
  }
  if (proposal.kind === "entity" && proposal.mentionId && mentions.has(proposal.mentionId)) {
    sources.push({ label: "Mention", stableKey: `mention:${proposal.mentionId}`, mentionId: proposal.mentionId });
  }
  if (sources.length === 0) {
    const assertionKey = assertionStableKey(entries, proposal.assertionId);
    if (assertionKey !== undefined) sources.push({ label: "Assertion", stableKey: assertionKey });
  }
  return sources;
}

function groundedCitations(
  proposal: ReviewedKnowledgeProposal,
  input: Version2KnowledgeReplayInput
): Array<ReviewedKnowledgeProposal["evidence"][number] & { contentHash: ContentHash }> {
  const citations = [];
  for (const citation of proposal.evidence) {
    const recorded = input.contentHashByEvidenceId.get(citation.evidenceId);
    if (recorded === undefined || recorded !== citation.sourceContentHash) continue;
    citations.push({ ...citation, contentHash: recorded });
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

function hasNode(entries: readonly ReplayLogEntry[], label: string, stableKey: string): boolean {
  return entries.some((entry) => entry.kind === "node" && entry.label === label && entry.stableKey === stableKey);
}

function assertionStableKey(entries: readonly ReplayLogEntry[], assertionId: string): string | undefined {
  for (const entry of entries) {
    if (entry.kind === "node" && entry.label === "Assertion" && entry.properties?.assertionId === assertionId) {
      return entry.stableKey;
    }
  }
  return undefined;
}
