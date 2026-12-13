import { g, NodeRef, Order, Predicate, readBatch, sub, type ReadBatch, type Traversal } from "@helix-db/helix-db";
import {
  isValidContentHash, sha256ContentHash, storedNodesFromReadRows, type ContentHash, type HelixReadClient, type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import type { KnowledgeEvent } from "./contracts.js";
import { containsCredentialShapedEvidenceText } from "./evidence-service.js";
import { extractionArtifactSchema, extractionMediaType } from "./extraction-contracts.js";
import { buildGovernanceProjection } from "./governance-projection.js";
import { buildGraphProjection } from "./graph-projection.js";
import type { ReadOnlyBlobStore } from "./helix-adapter.js";
import { bridgeKinds, investigativeBridgeLabel, investigativeProjectionKey, investigativeProjectionLabel, mentionBridgeKind,
  normalizeBridgeValue, quoteNamesBridge, type BridgeKind } from "./helix-bridge.js";
import { CESTUS_HELIX_ALLOWLIST } from "./helix-schema.js";
import { assertHelixWatermarkCurrent, ledgerWatermarkFromEvents, readHelixWatermark } from "./helix-watermark.js";
import { projectIngestionProducers } from "./ingestion-producer.js";
import type { KnowledgeCitation } from "./knowledge-contracts.js";
import { matchGroundedValue, usesUSDateOrder } from "./knowledge-grounding.js";
import type { ReviewedKnowledgeProposal } from "./knowledge-projection.js";

type Nodes = Traversal<"nodes", "read">;
type Edges = Traversal<"edges", "read">;

export interface InvestigativeReadScope {
  readonly client: HelixReadClient;
  readonly databaseName: string;
  readonly workspaceId: string;
  readonly readEvents: () => Promise<readonly KnowledgeEvent[]>;
  readonly blobStore: ReadOnlyBlobStore;
  readonly derivativeStore: ReadOnlyBlobStore;
  readonly evidenceIds?: readonly string[];
  readonly allowAgentLedgerTail?: boolean;
  /** Trusted local callers must enforce workspace-wide read access. Not an export or transfer grant. */
  readonly authorizeLocalRead: (events: readonly KnowledgeEvent[]) => void | Promise<void>;
}

export interface BridgeSource {
  readonly assertionId: string;
  readonly reviewState: "proposed" | "accepted";
  readonly agency: string;
  readonly agencyId: string;
  readonly sourceCollectionId: string;
  readonly value: string;
  readonly mentionId: string | null;
  readonly boundEntityId: string | null;
  readonly evidenceId: string;
  readonly contentHash: ContentHash;
  readonly extractionId: string;
  readonly locator: KnowledgeCitation["locator"];
  readonly quote: string;
  readonly sourceEventIds: readonly string[];
}

const rowBudget = 200;
const limitFor = (limit = 20) => {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("limit must be between 1 and 50.");
  return limit;
};
const ordered = (nodes: Nodes, limit: number) => nodes.dedup().orderBy("stableKey", Order.Asc).limit(limit);

async function currentRead<T>(scope: InvestigativeReadScope, run: (events: readonly KnowledgeEvent[], graph: ReturnType<typeof scopedGraph>) => Promise<T>): Promise<T> {
  const events = await scope.readEvents();
  await scope.authorizeLocalRead(events);
  const head = ledgerWatermarkFromEvents(events);
  const watermark = await readHelixWatermark(scope.client, scope.databaseName);
  const projectionEvents = scope.allowAgentLedgerTail && watermark && watermark.revision > 0 &&
    watermark.revision < events.length && events.slice(watermark.revision).every(event => event.type.startsWith("agent."))
    ? events.slice(0, watermark.revision) : events;
  const projectionHead = ledgerWatermarkFromEvents(projectionEvents);
  assertHelixWatermarkCurrent(scope.databaseName, projectionHead, watermark);
  const graph = scopedGraph(scope.databaseName, events);
  const marker = readBatch().varAs("marker", graph.start(investigativeProjectionLabel)
    .has("stableKey", investigativeProjectionKey).limit(2).valueMap()).returning(["marker"]);
  const markers = decode(await scope.client.executeRead(marker), "marker", scope, investigativeProjectionLabel, 2);
  if (markers.length !== 1 || markers[0]!.properties.authorityId !== events[0]?.id)
    throw new Error("Investigative projection is not initialized; sync the ledger before querying.");
  const result = await run(events, graph);
  assertHelixWatermarkCurrent(scope.databaseName, projectionHead, await readHelixWatermark(scope.client, scope.databaseName));
  const current = await scope.readEvents();
  await scope.authorizeLocalRead(current);
  assertHelixWatermarkCurrent(scope.databaseName, ledgerWatermarkFromEvents(current), {
    revision: head.revision, lastAuthorityId: head.lastEventId, logDigest: head.logDigest
  });
  return result;
}

function scopedGraph(databaseName: string, events: readonly KnowledgeEvent[]) {
  const governance = buildGovernanceProjection(events);
  const hidden = [...governance.evidenceGovernance.values()]
    .filter(state => state.quarantined || state.tombstoned).map(state => state.evidenceId);
  const visible = Predicate.not(Predicate.isIn("sourceId", hidden));
  const nodes = (start: Nodes): Nodes => {
    const scoped = start.has("_db", databaseName);
    return hidden.length ? scoped.where(visible) : scoped;
  };
  const edges = (start: Edges): Edges => {
    const scoped = start.edgeHas("_db", databaseName);
    return hidden.length ? scoped.where(visible) : scoped;
  };
  const relationshipEdges = new Set(["RELATES_TO", "paid", "awarded", "employed_by", "owns", "associated_with"]);
  const hop = (start: Nodes, direction: "out" | "in", label: string) => {
    let next = edges(direction === "out" ? start.outE(label) : start.inE(label));
    if (relationshipEdges.has(label)) next = next.edgeHas("reviewState", "accepted");
    return nodes(direction === "out" ? next.outN() : next.inN());
  };
  return { nodes, edges, hop, start: (label: string) => nodes(g().nWithLabel(label)), hidden: new Set(hidden) };
}

function decode(rows: Record<string, unknown>, binding: string, scope: InvestigativeReadScope, label: string, max: number): readonly StoredHelixNode[] {
  const raw = rows[binding];
  if (!Array.isArray(raw) || raw.length > max) throw new Error("Invalid bounded Helix result.");
  const nodes = storedNodesFromReadRows(raw, scope.databaseName, label);
  for (const node of nodes) {
    if (node.properties._db !== scope.databaseName || node.label !== label || !node.stableKey)
      throw new Error("Helix result is outside the requested graph scope.");
  }
  return nodes;
}

export async function findCrossAgencyBridges(scope: InvestigativeReadScope, query: {
  readonly kinds: readonly BridgeKind[];
  readonly value?: string;
  readonly limit?: number;
  readonly acceptedOnly?: boolean;
  readonly cursor?: string;
}) {
  const limit = limitFor(query.limit);
  const kinds = [...new Set(query.kinds)];
  if (!kinds.length || kinds.some(kind => !bridgeKinds.includes(kind)) ||
      (query.value !== undefined && (query.value.length > 200 || kinds.some(kind => !normalizeBridgeValue(kind, query.value!)))))
    throw new Error("Invalid bridge query.");
  return currentRead(scope, async (events, graph) => {
    const cursorScope = sha256ContentHash(JSON.stringify([
      scope.workspaceId, scope.databaseName, ledgerWatermarkFromEvents(events),
      scope.evidenceIds, kinds, query.value, query.acceptedOnly === true
    ]));
    const offset = query.cursor === undefined ? 0 : Number(query.cursor.split("/")[1]);
    if (query.cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 ||
        query.cursor !== `${cursorScope}/${offset}`))
      throw new Error("Invalid or stale bridge cursor.");
    const knowledge = buildGraphProjection(events).knowledge;
    const eligibleAuthorities = knowledge.proposals.flatMap(proposal => {
      if (proposal.workspaceId !== scope.workspaceId || proposal.evidence.some(citation => graph.hidden.has(citation.evidenceId))) return [];
      if (scope.evidenceIds && proposal.evidence.some(citation => !scope.evidenceIds!.includes(citation.evidenceId))) return [];
      const mentionKind = proposal.kind === "entity" ? mentionBridgeKind(proposal.entityType) : undefined;
      if (mentionKind && kinds.includes(mentionKind) && proposal.value.type === "string" &&
          (proposal.reviewState === "accepted" || (!query.acceptedOnly && proposal.reviewState === "proposed")) &&
          (query.value === undefined || normalizeBridgeValue(mentionKind, proposal.value.value) === normalizeBridgeValue(mentionKind, query.value)))
        return [proposal.proposalEventId];
      if (kinds.includes("date") && proposal.reviewState === "accepted" &&
          (proposal.kind === "occurrence" || (proposal.kind === "fact" && proposal.value.type === "date"))) {
        const accepted = proposal.history.findLast(item => item.action === "accept");
        if (accepted) return [accepted.eventId];
      }
      return [];
    });
    const matches = kinds.map(kind => query.value === undefined ? Predicate.eq("kind", kind) : Predicate.and([
      Predicate.eq("kind", kind), Predicate.eq("normalizedValue", normalizeBridgeValue(kind, query.value))
    ]));
    const candidates = graph.start(investigativeBridgeLabel)
      .where(Predicate.isIn("authorityId", eligibleAuthorities))
      .where(matches.length === 1 ? matches[0]! : Predicate.or(matches));
    const verify = bridgeVerifier(scope, events, graph.hidden, knowledge);
    const groups = new Map<string, { kind: BridgeKind; normalizedValue: string; sources: BridgeSource[] }>();
    let after: string | undefined;
    while (eligibleAuthorities.length) {
      const start = after === undefined ? candidates : candidates.where(Predicate.gt("stableKey", after));
      const batch = readBatch().varAs("bridges", ordered(start, rowBudget + 1).valueMap()).returning(["bridges"]);
      const rows = decode(await scope.client.executeRead(batch), "bridges", scope, investigativeBridgeLabel, rowBudget + 1);
      for (const row of rows.slice(0, rowBudget)) {
        const key = JSON.stringify([row.properties.kind, row.properties.normalizedValue]);
        const candidate = await verify(row, rowBudget - (groups.get(key)?.sources.length ?? 0));
        if (candidate === undefined) continue;
        const { kind, normalizedValue, sources } = candidate;
        if (query.acceptedOnly && sources.some(source => source.reviewState !== "accepted"))
          throw new Error("Helix bridge is outside the requested review state.");
        const group = groups.get(key) ?? { kind, normalizedValue, sources: [] };
        for (const source of sources) group.sources.push(source);
        groups.set(key, group);
      }
      if (rows.length <= rowBudget) break;
      const next = rows[rowBudget - 1]!.stableKey;
      if (next === rows[rowBudget]!.stableKey || next === after)
        throw new Error("Helix bridge page has ambiguous stable keys.");
      after = next;
    }
    const hits = [...groups.values()].filter(group =>
      new Set(group.sources.map(source => source.agencyId)).size >= 2)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.normalizedValue.localeCompare(b.normalizedValue));
    const reviews = rankBridgeReviews(hits);
    const end = offset + limit;
    const truncated = hits.length > end || reviews.length > end;
    return { hits: hits.slice(offset, end), reviews: reviews.slice(offset, end), truncated,
      ...(truncated ? { nextCursor: `${cursorScope}/${end}` } : {}) };
  });
}

function rankBridgeReviews(hits: readonly { kind: BridgeKind; normalizedValue: string; sources: readonly BridgeSource[] }[]) {
  const reviews = new Map<string, {
    kind: Exclude<BridgeKind, "date">; normalizedValue: string; signal: "same" | "not-same" | "unresolved";
    score: number; left: BridgeSource; right: BridgeSource;
  }>();
  for (const { kind, normalizedValue, sources } of hits) {
    if (kind === "date") continue;
    const references = sources.map(source => ({
      source, agency: source.agencyId,
      identity: source.mentionId === null ? `assertion:${source.assertionId}` : `mention:${source.mentionId}`
    }));
    for (const [index, left] of references.entries()) {
      for (let i = index + 1; i < references.length; i += 1) {
        const right = references[i]!;
        if (left.agency === right.agency || left.identity === right.identity) continue;
        const key = JSON.stringify([kind, ...[left.identity, right.identity].sort()]);
        const leftEntity = left.source.boundEntityId;
        const rightEntity = right.source.boundEntityId;
        const signal = leftEntity && rightEntity ? leftEntity === rightEntity ? "same" : "not-same" : "unresolved";
        const score = signal === "unresolved" ? 1 : 2;
        if (score > (reviews.get(key)?.score ?? 0))
          reviews.set(key, { kind, normalizedValue, signal, score, left: left.source, right: right.source });
      }
    }
  }
  return [...reviews.values()].sort((a, b) => b.score - a.score);
}

function bridgeVerifier(scope: InvestigativeReadScope, events: readonly KnowledgeEvent[], hidden: ReadonlySet<string>,
  knowledge: ReturnType<typeof buildGraphProjection>["knowledge"]) {
  const proposals = new Map(knowledge.proposals.map(item => [item.assertionId, item]));
  const bindings = new Map(knowledge.bindings.map(item => [item.mentionId, item]));
  const originals = new Map<string, Extract<KnowledgeEvent, { type: "evidence.ingested" }>>();
  type Producer = Pick<BridgeSource, "sourceCollectionId" | "agencyId" | "agency" | "sourceEventIds">;
  const productions = new Map<string, Map<string, Map<string, Producer>>>();
  const { agencies, byLink, attributions } = projectIngestionProducers(events);
  const registrationIds = new Map<string, string>();
  const extractions = new Map<string, Extract<KnowledgeEvent, { type: "ingestion.parse.completed" }>>();
  for (const event of events) {
    if (event.type === "evidence.ingested") originals.set(event.payload.evidenceId, event);
    if (event.type === "ingestion.source.registered") registrationIds.set(event.payload.sourceCollectionId, event.id);
    if (event.type === "ingestion.evidence.linked") {
      const { evidenceId, sourceCollectionId, contentHash } = event.payload;
      const producer = byLink.get(event.id);
      if (!producer) continue;
      const registrationId = registrationIds.get(sourceCollectionId);
      const agencyRegistrationId = agencies.get(producer.agencyId)?.registration.id;
      if (registrationId === undefined || agencyRegistrationId === undefined)
        throw new Error("Helix bridge producer has no canonical registration.");
      const byHash = productions.get(evidenceId) ?? new Map<string, Map<string, Producer>>();
      const collections = byHash.get(contentHash) ?? new Map<string, Producer>();
      if (!collections.has(sourceCollectionId)) collections.set(sourceCollectionId, {
        sourceCollectionId, agencyId: producer.agencyId, agency: producer.name,
        sourceEventIds: [...new Set([
          registrationId, agencyRegistrationId, attributions.get(sourceCollectionId)?.id ?? registrationId, event.id
        ])]
      });
      byHash.set(contentHash, collections);
      productions.set(evidenceId, byHash);
    }
    if (event.type === "ingestion.parse.completed")
      extractions.set(JSON.stringify([event.payload.evidenceId, event.payload.parseJobId]), event);
    if (event.type === "ingestion.parse.failed")
      extractions.delete(JSON.stringify([event.payload.evidenceId, event.payload.parseJobId]));
  }
  return async (row: StoredHelixNode, remainingSources: number) => {
    const p = row.properties;
    const proposal = typeof p.assertionId === "string" ? proposals.get(p.assertionId) : undefined;
    const index = p.citationIndex;
    if (!proposal || proposal.workspaceId !== scope.workspaceId ||
        typeof index !== "number" || !Number.isInteger(index) || typeof p.role !== "string")
      throw new Error("Helix bridge has no current review authority.");
    const { reviewState } = proposal;
    if (reviewState !== "proposed" && reviewState !== "accepted") return undefined;
    const citation = proposal.evidence[index];
    const acceptanceId = reviewState === "accepted" ? proposal.history.findLast(item => item.action === "accept")?.eventId : undefined;
    if (reviewState === "accepted" && acceptanceId === undefined)
      throw new Error("Helix bridge has no acceptance decision.");
    const authorityId = p.role === "name" ? proposal.proposalEventId : acceptanceId;
    if (!citation || citation.workspaceId !== scope.workspaceId || !authorityId || p.authorityId !== authorityId ||
        row.stableKey !== `bridge:${authorityId}:${p.role}:${index}` ||
        p.evidenceId !== citation.evidenceId || p.sourceId !== citation.evidenceId ||
        p.contentHash !== citation.sourceContentHash || p.quoteHash !== sha256ContentHash(citation.quote) ||
        p.locator !== JSON.stringify(citation.locator))
      throw new Error("Helix bridge citation does not match ledger authority.");
    if (hidden.has(citation.evidenceId)) return undefined;
    const value = bridgeValue(proposal, p.role, citation, index,
      acceptanceId !== undefined && usesUSDateOrder(events, proposal.workspaceId, acceptanceId));
    if (!value || p.kind !== value.kind || p.normalizedValue !== normalizeBridgeValue(value.kind, value.value))
      throw new Error("Helix bridge value is not grounded by its citation.");
    const production = productions.get(citation.evidenceId)?.get(citation.sourceContentHash);
    if (!production?.size) return undefined;
    if (production.size > remainingSources)
      throw new Error("Bridge query exceeds the source budget; narrow it by normalized value.");
    const producers = [...production.values()];
    producers.sort((a, b) => a.sourceCollectionId < b.sourceCollectionId ? -1 : a.sourceCollectionId > b.sourceCollectionId ? 1 : 0);
    const original = originals.get(citation.evidenceId);
    const extraction = extractions.get(JSON.stringify([citation.evidenceId, citation.extractionId]));
    if (!original || original.payload.contentHash !== citation.sourceContentHash ||
        extraction?.payload.outputHash !== citation.extractionContentHash || extraction.payload.outputMediaType !== extractionMediaType)
      throw new Error("Helix bridge citation has no canonical original and derivative.");
    if (citation.provenanceEventIds.length !== 2 ||
        !citation.provenanceEventIds.includes(original.id) || !citation.provenanceEventIds.includes(extraction.id))
      throw new Error("Helix bridge citation has invalid source event references.");
    const { sourceContentHash, extractionContentHash } = citation;
    if (!isValidContentHash(sourceContentHash) || !isValidContentHash(extractionContentHash))
      throw new Error("Invalid bridge citation hash.");
    const [originalBytes, derivativeBytes] = await Promise.all([
      scope.blobStore.get(sourceContentHash), scope.derivativeStore.get(extractionContentHash)
    ]);
    if (sha256ContentHash(originalBytes) !== citation.sourceContentHash ||
        sha256ContentHash(derivativeBytes) !== citation.extractionContentHash)
      throw new Error("Helix bridge citation bytes do not match canonical hashes.");
    const artifact = extractionArtifactSchema.parse(JSON.parse(derivativeBytes.toString("utf8")));
    if (containsCredentialShapedEvidenceText(artifact.text))
      throw new Error("Helix bridge content requires credential-risk review.");
    const passage = artifact.passages[citation.passageIndex];
    if (artifact.evidenceId !== citation.evidenceId || artifact.sourceContentHash !== citation.sourceContentHash ||
        artifact.extractionId !== citation.extractionId || !passage || !passage.text.includes(citation.quote) ||
        JSON.stringify(passage.locator) !== JSON.stringify(citation.locator))
      throw new Error("Helix bridge quote and locator do not match the canonical passage.");
    const mentionId = value.kind !== "date" ? proposal.mentionId ?? null : null;
    const binding = mentionId === null ? undefined : bindings.get(mentionId);
    const sources = producers.map((producer): BridgeSource => ({
      ...producer, assertionId: proposal.assertionId, reviewState, value: value.value, mentionId,
      boundEntityId: binding?.assertionId === proposal.assertionId ? binding.entityId : null,
      evidenceId: citation.evidenceId, contentHash: sourceContentHash, extractionId: citation.extractionId,
      locator: citation.locator, quote: citation.quote,
      sourceEventIds: [...new Set([
        proposal.proposalEventId, ...(acceptanceId === undefined ? [] : [acceptanceId]),
        ...citation.provenanceEventIds, ...producer.sourceEventIds
      ])]
    }));
    return { kind: value.kind, normalizedValue: normalizeBridgeValue(value.kind, value.value), sources };
  };
}

function bridgeValue(proposal: ReviewedKnowledgeProposal, role: string, citation: KnowledgeCitation, index: number, usDateOrder: boolean):
  { kind: BridgeKind; value: string } | undefined {
  if (role === "name" && proposal.kind === "entity" && proposal.value.type === "string") {
    const kind = mentionBridgeKind(proposal.entityType);
    if (kind && quoteNamesBridge(kind, proposal.value.value, citation.quote)) return { kind, value: proposal.value.value };
    return undefined;
  }
  const time = role.startsWith("occurred-") ? proposal.occurredTime : proposal.publicationTime;
  const date = role === "fact" && proposal.kind === "fact" && proposal.value.type === "date" ? proposal.value :
    proposal.kind !== "occurrence" || !time ? undefined :
    role === "occurred-start" || role === "published-start" ? { value: time.start, normalization: time.startNormalization } :
    role === "occurred-end" || role === "published-end" ? { value: time.end, normalization: time.endNormalization } : undefined;
  if (date?.value &&
      (!date.normalization || date.normalization.citationIndex === index) &&
      matchGroundedValue({ type: "date", value: date.value, ...(date.normalization ? { normalization: date.normalization } : {}) },
        citation.quote, usDateOrder) !== undefined) return { kind: "date", value: date.value };
  return undefined;
}

export interface InvestigativeHop {
  readonly edge: string;
  readonly direction: "out" | "in";
  readonly toLabel: string;
}

export async function readInvestigativeNeighborhood(scope: InvestigativeReadScope, query: {
  readonly start: { readonly label: string; readonly stableKey: string };
  readonly hops: readonly InvestigativeHop[];
  readonly limit?: number;
}) {
  const limit = limitFor(query.limit);
  if (query.hops.length < 1 || query.hops.length > 3 || !query.start.stableKey || query.start.stableKey.length > 500)
    throw new Error("Neighborhood requires a scoped start and one to three hops.");
  let from = query.start.label;
  for (const hop of query.hops) {
    if (!CESTUS_HELIX_ALLOWLIST.rules.some(rule => rule.edgeLabel === hop.edge && (
      hop.direction === "out" ? rule.fromLabel === from && rule.toLabel === hop.toLabel :
        hop.direction === "in" && rule.toLabel === from && rule.fromLabel === hop.toLabel
    ))) throw new Error("Neighborhood hop is not in the accepted graph schema.");
    from = hop.toLabel;
  }
  return currentRead(scope, async (_events, graph) => {
    let batch = readBatch().varAs("seed", graph.start(query.start.label).has("stableKey", query.start.stableKey).limit(1));
    let previous = "seed";
    const names: string[] = [];
    for (const [index, hop] of query.hops.entries()) {
      const window = `hop${index}`;
      batch = batch.varAs(window, ordered(graph.hop(g().n(NodeRef.var(previous)).limit(limit), hop.direction, hop.edge)
        .hasLabel(hop.toLabel), limit + 1));
      previous = window;
      names.push(`result${index}`);
      batch = batch.varAs(names[index]!, g().n(NodeRef.var(window)).valueMap());
    }
    const result = await scope.client.executeRead(batch.returning(names));
    let truncated = false;
    const layers = names.map((name, index) => {
      const rows = decode(result, name, scope, query.hops[index]!.toLabel, limit + 1);
      truncated ||= rows.length > limit;
      return rows.slice(0, limit).map(row => ({ label: row.label, stableKey: row.stableKey }));
    });
    return { layers, truncated };
  });
}

export type InvestigativeGap = "missing-employment" | "missing-grounded-date" | "missing-place";

export async function findInvestigativeGaps(scope: InvestigativeReadScope, query: {
  readonly kind: InvestigativeGap;
  readonly limit?: number;
}) {
  const limit = limitFor(query.limit);
  return currentRead(scope, async (events, graph) => {
    const { start, hop, edges, nodes } = graph;
    let label: string;
    let grounded: Nodes;
    switch (query.kind) {
      case "missing-employment":
        label = "Person";
        grounded = hop(hop(start(label), "out", "employed_by"), "in", "employed_by").hasLabel(label);
        break;
      case "missing-grounded-date":
        label = "Document";
        grounded = hop(hop(start("Date"), "out", "CITES").hasLabel("Passage"), "in", "HAS_PASSAGE").hasLabel(label);
        break;
      case "missing-place": {
        label = "Occurrence";
        const places = hop(start(label), "in", "PARTICIPATED_IN")
          .union([sub().hasLabel("Address"), sub().hasLabel("Facility")]);
        grounded = nodes(edges(places.outE("PARTICIPATED_IN")).edgeHas("role", "place").outN()).hasLabel(label);
        break;
      }
      default: throw new Error("Unknown investigative gap.");
    }
    const candidates = scope.evidenceIds ? start(label).where(Predicate.isIn("sourceId", [...scope.evidenceIds])) : start(label);
    const batch: ReadBatch = readBatch().varAs("grounded", grounded)
      .varAs("gaps", ordered(candidates.without("grounded"), limit + 1).valueMap()).returning(["gaps"]);
    const rows = decode(await scope.client.executeRead(batch), "gaps", scope, label, limit + 1);
    const originals = new Map(events.flatMap(event =>
      event.type === "evidence.ingested" ? [[event.payload.evidenceId, event] as const] : []));
    const gaps = rows.slice(0, limit).map(row => {
      const { evidenceId, sourceId, contentHash } = row.properties;
      const original = typeof evidenceId === "string" ? originals.get(evidenceId) : undefined;
      if (typeof evidenceId !== "string" || evidenceId !== sourceId || graph.hidden.has(evidenceId) ||
          (scope.evidenceIds && !scope.evidenceIds.includes(evidenceId)) ||
          typeof contentHash !== "string" || !isValidContentHash(contentHash) ||
          original?.payload.contentHash !== contentHash || (label === "Document" && row.properties.authorityId !== original.id))
        throw new Error("Helix gap has no current evidence provenance.");
      return { label: row.label, stableKey: row.stableKey, evidenceId, contentHash, sourceEventId: original.id };
    });
    return { gaps, truncated: rows.length > limit };
  });
}
