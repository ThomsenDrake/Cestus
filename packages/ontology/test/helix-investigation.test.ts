import { g, NodeRef, readBatch, writeBatch } from "@helix-db/helix-db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  HelixClient, HttpHelixGraphTransport, InMemoryHelixGraphTransport, sha256ContentHash, WATERMARK_NODE_LABEL, type ContentHash
} from "../../helix-contrib/src/index.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionArtifactSchema, extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import { CESTUS_PASSAGE_TEXT_INDEX, planHelixReplayFromLedger, rebuildHelixFromLedger } from "../src/helix-adapter.js";
import { investigativeProjectionKey, investigativeProjectionLabel } from "../src/helix-bridge.js";
import {
  beginInvestigativeReadSnapshot,
  compareInvestigativeTabularSnapshots,
  findCrossAgencyBridges,
  findInvestigativeGaps,
  readInvestigativeNeighborhood,
  searchInvestigativePassages,
  searchInvestigativePassagesBatch,
  verifyInvestigativeReadSnapshot
} from "../src/helix-investigation.js";
import { createVerifiedExtractionCache } from "../src/verified-extraction-cache.js";
import { queryHelixPassages, queryHelixPassagesByBm25 } from "../src/helix-text-query.js";
import { ledgerWatermarkFromEvents } from "../src/helix-watermark.js";
import { investigationVocabulary, type KnowledgeCitation, type KnowledgeProposal } from "../src/knowledge-contracts.js";
import { KnowledgeService } from "../src/knowledge-service.js";

const url = process.env.HELIX_LIVE_TEST_URL;
const env = { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };

it.runIf(Boolean(url))("runs scoped multi-hop bindings and a missing-edge anti-join on pinned Helix", async () => {
  const client = new HelixClient({ url: url!, env });
  const transport = new HttpHelixGraphTransport(client);
  const database = `ws_m3_shape_${Date.now()}`;
  try {
    await transport.insertNode(database, "Person", "person:one", {});
    await transport.insertNode(database, "Person", "person:two", {});
    await transport.insertNode(database, "Organization", "org:one", {});
    await transport.insertNode(database, "Passage", "passage:one", {});
    for (const [edgeLabel, fromLabel, fromStableKey, toLabel, toStableKey] of [
      ["employed_by", "Person", "person:one", "Organization", "org:one"],
      ["CITES", "Organization", "org:one", "Passage", "passage:one"]
    ] as const) {
      await transport.insertEdge({ databaseName: database, edgeLabel, stableKey: edgeLabel,
        fromLabel, fromStableKey, toLabel, toStableKey, properties: {} });
    }
    const people = g().nWithLabel("Person").has("_db", database);
    const first = people.outE("employed_by").edgeHas("_db", database).outN().has("_db", database);
    const batch = readBatch()
      .varAs("employers", first.limit(2))
      .varAs("passages", g().n(NodeRef.var("employers")).out("CITES").has("_db", database).limit(2).values(["stableKey"]))
      .varAs("employed", first.in("employed_by").has("_db", database))
      .varAs("gaps", people.without("employed").limit(2).values(["stableKey"]))
      .returning(["passages", "gaps"]);
    const result = await client.executeRead(batch);
    expect(result.passages).toEqual([{ stableKey: "passage:one" }]);
    expect(result.gaps).toEqual([{ stableKey: "person:two" }]);
  } finally {
    await transport.dropDatabase(database);
  }
});

const workspaceId = "ws_synthetic_m3";
const actor = { id: "actor_fixture", kind: "human" as const, label: "Synthetic investigator" };
const context = { actor, occurredAt: "2026-11-28T00:00:00.000Z", correlationId: "corr_fixture", coreVersion: "2", packVersions: { knowledge: "investigation.v1" } };
const sources = [
  ["alpha", "North Agency", "Alex Silva visited North Gate and reviewed CT-15 on 2025-03-14. Roster. Quinn Doe works for North Agency, which Alex Silva paid."],
  ["beta", "South Agency", "ALEX SILVA visited NORTH GATE and reviewed CT‑15 on March 14, 2025. Roster."],
  ["gamma", "West Agency", "Alex Silva signed a receipt in 2025. Roster."]
] as const;

function memoryStore() {
  const records = new Map<string, Buffer>();
  return {
    put(bytes: string) {
      const buffer = Buffer.from(bytes);
      const hash = sha256ContentHash(buffer);
      records.set(hash, buffer);
      return hash;
    },
    async get(hash: ContentHash) {
      const bytes = records.get(hash);
      if (!bytes) throw new Error("Missing fixture bytes");
      return bytes;
    }
  };
}

async function fixture({ factDates = true, duplicatePersonCitation = false, proposedName = false, slashDates = false } = {}) {
  const ledger = new InMemoryEventLedger();
  const blobStore = memoryStore();
  const derivativeStore = memoryStore();
  const citations: KnowledgeCitation[] = [];
  await ledger.append({ type: "knowledge.schema.recorded", version: 2, streamId: "knowledge", context, payload: investigationVocabulary });
  const schemaId = "investigation.fixture";
  await ledger.append({
    type: "knowledge.schema.extended", version: 2, streamId: "knowledge", context,
    payload: { baseSchemaId: investigationVocabulary.schemaId, schemaId, addition: { kind: "entityType", name: "facility" },
      rationale: "Synthetic site", decisionId: "extend_fixture" }
  });
  await ledger.append({ type: "knowledge.schema.recorded", version: 2, streamId: "knowledge", context,
    payload: { ...investigationVocabulary, schemaId, entityTypes: [...investigationVocabulary.entityTypes, "facility"] } });
  for (const [suffix, label, originalText] of sources) {
    const text = slashDates ? originalText.replace("2025-03-14", "03/14/2025").replace("March 14, 2025", "03/08/2025") : originalText;
    const evidenceId = `ev_${suffix}`;
    const sourceCollectionId = `src_${suffix}`;
    const producer = { agencyId: `agency_${suffix}`, name: label };
    const importBatchId = `imp_${suffix}`;
    const extractionId = `parse_${suffix}`;
    const rootUri = `file:///synthetic/${suffix}`;
    const contentHash = blobStore.put(text);
    const locator = { kind: "text" as const, block: 1, start: 0, end: text.length };
    const extractionContentHash = derivativeStore.put(JSON.stringify({
      schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: contentHash,
      extractor: localExtractorIdentity, format: "text", text, passages: [{ locator, text }]
    }));
    await ledger.append({ type: "ingestion.source.registered", version: 1, streamId: sourceCollectionId, context,
      payload: { sourceCollectionId, label, producer, mode: "read-only", adapter: { name: "local-filesystem", version: "1.0.0" }, rootUri, workspaceUri: "file:///synthetic" } });
    const ingested = await ledger.append({ type: "evidence.ingested", version: 1, streamId: evidenceId, context,
      payload: { evidenceId, source: { kind: "file", label, uri: `${rootUri}/roster.txt` }, contentHash,
        mediaType: "text/plain", sizeBytes: Buffer.byteLength(text) } });
    await ledger.append({ type: "ingestion.evidence.linked", version: 1, streamId: importBatchId, context,
      payload: { sourceCollectionId, importBatchId, evidenceId, contentHash, producer, occurrenceIds: [`occ_${suffix}`] } });
    const parsed = await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: extractionId, context,
      payload: { sourceCollectionId, importBatchId, evidenceId, parseJobId: extractionId, lane: "local",
        parser: localExtractorIdentity, outputHash: extractionContentHash, outputMediaType: extractionMediaType, completedAt: context.occurredAt } });
    const citation = { workspaceId, evidenceId, sourceContentHash: contentHash, extractionId,
      extractionContentHash, locator, quote: text, passageIndex: 0, provenanceEventIds: [ingested.id, parsed.id] };
    citations.push(citation);
    const accept = async (input: Pick<KnowledgeProposal, "kind" | "predicate" | "value"> & Partial<KnowledgeProposal>, name: string, entityId?: string, review = true) => {
      const assertionId = `as_${suffix}_${name}`;
      const proposal = await ledger.append({ type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
        payload: { assertionId, workspaceId, schemaId, evidence: [citation], provenance: { kind: "manual" }, ...input } });
      if (entityId && input.mentionId && input.entityType && input.value.type === "string") {
        await ledger.append({ type: "knowledge.mention.bound", version: 2, streamId: "knowledge", context,
          payload: { assertionId, entityId: `ent_${entityId}`, mentionId: input.mentionId, entityType: input.entityType, label: input.value.value,
            previousEntityId: null, rationale: "Synthetic evidence review", decisionId: `bind_${assertionId}` } });
      }
      if (review) await ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
        payload: { assertionId, proposalEventId: proposal.id, action: "accept", rationale: "Synthetic evidence review", decisionId: `accept_${assertionId}` } });
    };
    const person = `mention_${suffix}`;
    if (proposedName && suffix !== "gamma") await accept({
      kind: "entity", predicate: "name", mentionId: `proposed_${suffix}`, entityType: "person",
      value: { type: "string", value: "2025" }
    }, "proposed_name", undefined, false);
    await accept({ kind: "entity", predicate: "name", mentionId: person, entityType: "person",
      value: { type: "string", value: suffix === "beta" ? "ALEX SILVA" : "Alex Silva" },
      ...(suffix === "alpha" && duplicatePersonCitation ? { evidence: [citation, { ...citation, quote: "Alex Silva visited North Gate" }] } : {})
    }, "name",
    suffix === "gamma" ? undefined : `person_${suffix}`, suffix !== "gamma");
    if (suffix !== "gamma") {
      await accept({ kind: "entity", predicate: "name", entityType: "facility", mentionId: `site_${suffix}`,
        value: { type: "string", value: suffix === "beta" ? "NORTH GATE" : "North Gate" } }, "site", "facility_shared");
      await accept({ kind: "entity", predicate: "name", entityType: "contract", mentionId: `contract_${suffix}`,
        value: { type: "string", value: suffix === "beta" ? "CT‑15" : "CT-15" } }, "contract");
      if (factDates) await accept({ kind: "fact", predicate: "date", subjectMentionId: person, value: {
        type: "date", value: "2025-03-14",
        ...(suffix === "beta" ? { normalization: { sourceExpression: "March 14, 2025", citationIndex: 0, method: "written-date.v1" } } : {})
      } }, "date");
    } else {
      await accept({ kind: "fact", predicate: "date", value: { type: "date", value: "2025-03-14" } }, "ungrounded_date");
    }
    if (suffix === "alpha") {
      await accept({ kind: "entity", predicate: "name", entityType: "person", mentionId: "mention_quinn",
        value: { type: "string", value: "Quinn Doe" } }, "employee", "person_quinn");
      await accept({ kind: "entity", predicate: "name", entityType: "agency", mentionId: "mention_north",
        value: { type: "string", value: "North Agency" } }, "employer", "agency_north");
      await accept({ kind: "relationship", predicate: "employed_by", subjectMentionId: "mention_quinn",
        value: { type: "entity", mentionId: "mention_north" } }, "affiliation");
      await accept({ kind: "relationship", predicate: "paid", subjectMentionId: person,
        value: { type: "entity", mentionId: "mention_north" } }, "paid");
      await accept({ kind: "occurrence", predicate: "payment", value: { type: "string", value: "receipt review" },
        occurrenceId: "occ_payment", participants: [{ role: "place", mentionId: "site_alpha" }] }, "payment");
    }
    if (suffix === "beta") {
      await accept({ kind: "occurrence", predicate: "meeting", value: { type: "string", value: "site visit" },
        occurrenceId: "occ_meeting", participants: [{ role: "place", mentionId: person }] }, "meeting");
    }
  }
  return { ledger, blobStore, derivativeStore, citations };
}

it("projects grounded review bridges without writing bindings for unbound mentions", async () => {
  const { ledger, blobStore, derivativeStore, citations } = await fixture();
  const plan = await planHelixReplayFromLedger({ databaseName: workspaceId, events: await ledger.readAll(), blobStore, derivativeStore });
  const bridges = plan.entries.filter(entry => entry.kind === "node" && entry.label === "InvestigativeBridge");
  expect(bridges.map(entry => entry.properties?.assertionId)).toEqual(expect.arrayContaining(["as_gamma_name", "as_alpha_date", "as_beta_date"]));
  expect(bridges.map(entry => entry.properties?.assertionId)).not.toContain("as_gamma_ungrounded_date");
  expect(plan.entries.some(entry => entry.kind === "edge" && entry.edgeLabel === "BOUND_TO" && entry.from.stableKey === "mention:mention_gamma")).toBe(false);
});

it("projects accepted slash dates under the policy at review time", async () => {
  const { ledger, blobStore, derivativeStore, citations } = await fixture({ factDates: false, slashDates: true });
  const service = new KnowledgeService({ ledger, workspaceId, resolveCitation: async () => {} });
  const decide = async (decisionId: string, command: object) =>
    service.execute({ ...command, decisionId, expectedRevision: (await ledger.readAll()).length }, actor);
  const proposal = (index: number, date: string): KnowledgeProposal => ({
    assertionId: `as_slash_${index}`, workspaceId, schemaId: "investigation.fixture", evidence: [citations[index]!],
    provenance: { kind: "manual" }, kind: "fact", predicate: "date",
    subjectMentionId: index === 0 ? "mention_alpha" : "mention_beta", value: { type: "date", value: date }
  });
  const review = async (index: number) => {
    const p = (await service.read()).proposals.find(item => item.assertionId === `as_slash_${index}`)!;
    await decide(`slash_review_${index}`, { action: "review", reviews: [{ assertionId: p.assertionId, proposalEventId: p.proposalEventId,
      action: "accept", rationale: "Checked the synthetic document" }] });
  };
  await decide("slash_propose_0", { action: "propose", proposals: [proposal(0, "2025-03-14")] });
  await review(0);
  await expect(decide("slash_off", { action: "propose", proposals: [proposal(1, "2025-03-08")] })).rejects.toThrow(/grounded/);
  await decide("slash_mdy", { action: "setNumericDateOrder", order: "month-day", rationale: "Verified source format" });
  await decide("slash_propose_1", { action: "propose", proposals: [proposal(1, "2025-03-08")] });
  await review(1);
  await decide("slash_restore", { action: "setNumericDateOrder", order: "unambiguous-only", rationale: "Restore strict setting" });
  const plan = await planHelixReplayFromLedger({ databaseName: workspaceId, events: await ledger.readAll(), blobStore, derivativeStore });
  expect(plan.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "edge", edgeLabel: "CITES", from: { label: "Date", stableKey: "date:as_slash_0:fact" } }),
    expect.objectContaining({ kind: "edge", edgeLabel: "CITES", from: { label: "Date", stableKey: "date:as_slash_1:fact" } })
  ]));
});

it("refuses a neighborhood response outside the selected evidence even with a current watermark", async () => {
  const { ledger, blobStore, derivativeStore, citations } = await fixture();
  const events = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const node = ($label: string, stableKey: string, properties: object) =>
    ({ $label, _db: workspaceId, stableKey, ...properties });
  const executeRead = vi.fn();
  const client = { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
    return executeRead(batch) as R;
  } };
  const start = { label: "Document", stableKey: "doc:ev_alpha" };
  const hops = [{ edge: "HAS_PASSAGE", direction: "out", toLabel: "Passage" }] as const;
  const scope = {
    client, databaseName: workspaceId, workspaceId, blobStore, derivativeStore,
    readEvents: () => ledger.readAll(), authorizeLocalRead: () => {}, evidenceIds: ["ev_alpha"]
  };
  const watermark = { nodes: [node(WATERMARK_NODE_LABEL, "watermark:fixture", {
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId
  })] };
  const marker = { marker: [node(investigativeProjectionLabel, investigativeProjectionKey, {
    sourceId: workspaceId, sourceEventId: events[0]!.id, authorityId: events[0]!.id
  })] };
  function returnPassage(evidenceId: string) {
    const cite = citations.find(cite => cite.evidenceId === evidenceId)!;
    const stableKey = `passage:${evidenceId}:${cite.extractionId}:0`;
    executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
      .mockResolvedValueOnce({ result0: [node("Passage", stableKey, { sourceId: evidenceId, evidenceId,
        contentHash: cite.sourceContentHash, authorityId: cite.provenanceEventIds[1], sourceEventId: cite.provenanceEventIds[1], extractionId: cite.extractionId,
        extractionContentHash: cite.extractionContentHash, passageIndex: 0, locator: JSON.stringify(cite.locator) })] });
    return stableKey;
  }
  const selected = returnPassage("ev_alpha");
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start, hops })).resolves.toMatchObject({
    layers: [[{ label: "Passage", stableKey: selected, properties: { passageIndex: 0 },
      citation: { evidenceId: "ev_alpha", locator: citations[0]!.locator }, quote: citations[0]!.quote }]], truncated: false
  });
  returnPassage("ev_beta");
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start, hops })).rejects.toThrow("outside the selected evidence");
});

it("returns only byte-verified selected BM25 passages and refuses stale reads", async () => {
  const { ledger, blobStore, derivativeStore, citations } = await fixture();
  const events = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = { nodes: [{ $label: WATERMARK_NODE_LABEL, _db: workspaceId, stableKey: "watermark:fixture",
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }] };
  const marker = { marker: [{ $label: investigativeProjectionLabel, _db: workspaceId,
    stableKey: investigativeProjectionKey, sourceId: workspaceId, sourceEventId: events[0]!.id, authorityId: events[0]!.id }] };
  const cite = citations[0]!;
  const row = { $label: "Passage", $score: 2, _db: workspaceId, stableKey: "passage:ev_alpha:parse_alpha:0",
    evidenceId: cite.evidenceId, sourceId: cite.evidenceId, contentHash: cite.sourceContentHash,
    extractionId: cite.extractionId, extractionContentHash: cite.extractionContentHash,
    authorityId: cite.provenanceEventIds[1], passageIndex: 0, locator: JSON.stringify(cite.locator), text: cite.quote };
  const executeRead = vi.fn();
  const scope = {
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return executeRead(batch) as R;
    } },
    databaseName: workspaceId, workspaceId, blobStore, derivativeStore,
    readEvents: () => ledger.readAll(), authorizeLocalRead: () => {}, evidenceIds: [cite.evidenceId]
  };
  const query = { text: "Roster", limit: 2 };
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [row] }).mockResolvedValueOnce(watermark);
  await expect(searchInvestigativePassages(scope, query)).resolves.toMatchObject({
    hits: [{ evidenceId: cite.evidenceId, quote: cite.quote, locator: cite.locator, contentHash: cite.sourceContentHash,
      sourceEventIds: cite.provenanceEventIds }], truncated: false
  });
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [{ ...row, text: "fabricated quote" }] });
  await expect(searchInvestigativePassages(scope, query)).rejects.toThrow("safe canonical passage");
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [{ ...row, evidenceId: "ev_beta" }] });
  await expect(searchInvestigativePassages(scope, query)).rejects.toThrow("no current selected evidence provenance");
  executeRead.mockResolvedValueOnce({ nodes: [] });
  await expect(searchInvestigativePassages(scope, query)).rejects.toThrow("HELIX_PROJECTION_LAG");
  executeRead.mockResolvedValueOnce({ nodes: [{ ...watermark.nodes[0], sourceId: "ws_foreign" }] });
  await expect(searchInvestigativePassages(scope, query)).rejects.toThrow("watermark provenance");
});

it("keeps investigative reads current across a sourced assertion proposal tail", async () => {
  const { ledger, blobStore, derivativeStore, citations } = await fixture();
  const before = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(before);
  await ledger.append({
    type: "assertion.proposed", version: 1, streamId: "assertion_as_sourced_tail", context,
    payload: { assertionId: "as_sourced_tail", evidenceId: citations[0]!.evidenceId, predicate: "stated",
      object: true, confidence: 0.5, reviewState: "proposed" }
  });
  const watermark = { nodes: [{ $label: WATERMARK_NODE_LABEL, _db: workspaceId, stableKey: "watermark:fixture",
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }] };
  const marker = { marker: [{ $label: investigativeProjectionLabel, _db: workspaceId,
    stableKey: investigativeProjectionKey, sourceId: workspaceId, sourceEventId: before[0]!.id, authorityId: before[0]!.id }] };
  const cite = citations[0]!;
  const row = { $label: "Passage", $score: 2, _db: workspaceId, stableKey: "passage:ev_alpha:parse_alpha:0",
    evidenceId: cite.evidenceId, sourceId: cite.evidenceId, contentHash: cite.sourceContentHash,
    extractionId: cite.extractionId, extractionContentHash: cite.extractionContentHash,
    authorityId: cite.provenanceEventIds[1], passageIndex: 0, locator: JSON.stringify(cite.locator), text: cite.quote };
  const executeRead = vi.fn();
  const scope = {
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return executeRead(batch) as R;
    } },
    databaseName: workspaceId, workspaceId, blobStore, derivativeStore,
    readEvents: () => ledger.readAll(), authorizeLocalRead: () => {}, evidenceIds: [cite.evidenceId],
    allowAgentLedgerTail: true
  };
  const query = { text: "Roster", limit: 2 };
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [row] }).mockResolvedValueOnce(watermark);
  await expect(searchInvestigativePassages(scope, query)).resolves.toMatchObject({
    hits: [{ evidenceId: cite.evidenceId, quote: cite.quote }]
  });
  await ledger.append({
    type: "evidence.ingested", version: 1, streamId: "ev_tail_block", context,
    payload: { evidenceId: "ev_tail_block", source: { kind: "file", label: "later.txt" },
      contentHash: cite.sourceContentHash, mediaType: "text/plain", sizeBytes: 4 }
  });
  executeRead.mockResolvedValueOnce(watermark);
  await expect(searchInvestigativePassages(scope, query)).rejects.toThrow("HELIX_PROJECTION_LAG");
});

it("fails Assertion neighborhood reads closed across an unsynced assertion tail", async () => {
  const { ledger, blobStore, derivativeStore, citations } = await fixture();
  const before = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(before);
  const context = {
    actor: { id: "agent_default", kind: "agent" as const, label: "Cestus Agent" },
    occurredAt: "2026-08-03T12:00:00.000Z", correlationId: "corr_assertion_tail",
    coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
  };
  await ledger.append({
    type: "assertion.proposed", version: 1, streamId: "assertion_as_sourced_tail", context,
    payload: { assertionId: "as_sourced_tail", evidenceId: citations[0]!.evidenceId, predicate: "stated",
      object: true, confidence: 0.5, reviewState: "proposed" }
  });
  const watermark = { nodes: [{ $label: WATERMARK_NODE_LABEL, _db: workspaceId, stableKey: "watermark:fixture",
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }] };
  const marker = { marker: [{ $label: investigativeProjectionLabel, _db: workspaceId,
    stableKey: investigativeProjectionKey, sourceId: workspaceId, sourceEventId: before[0]!.id, authorityId: before[0]!.id }] };
  const cite = citations[0]!;
  const executeRead = vi.fn();
  const scope = {
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return executeRead(batch) as R;
    } },
    databaseName: workspaceId, workspaceId, blobStore, derivativeStore,
    readEvents: () => ledger.readAll(), authorizeLocalRead: () => {}, evidenceIds: [cite.evidenceId],
    allowAgentLedgerTail: true
  };
  const passageKey = `passage:${cite.evidenceId}:${cite.extractionId}:0`;
  const assertionStart = { label: "Assertion", stableKey: "assertion:as_sourced_tail" };
  const assertionHops = [{ edge: "CITES", direction: "out" as const, toLabel: "Passage" }];
  const passageStart = { label: "Passage", stableKey: passageKey };
  const hopToAssertion = [{ edge: "CITES", direction: "in" as const, toLabel: "Assertion" }];
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start: assertionStart, hops: assertionHops }))
    .rejects.toThrow("HELIX_PROJECTION_LAG");
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start: passageStart, hops: hopToAssertion }))
    .rejects.toThrow("HELIX_PROJECTION_LAG");
  await ledger.append({
    type: "assertion.accepted", version: 1, streamId: "assertion_as_sourced_tail",
    context: { ...context, actor: { id: "operator_fixture", kind: "human", label: "Fixture operator" } },
    payload: { assertionId: "as_sourced_tail", acceptedBy: "operator_fixture", rationale: "Synthetic acceptance." }
  });
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start: assertionStart, hops: assertionHops }))
    .rejects.toThrow("HELIX_PROJECTION_LAG");
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start: passageStart, hops: hopToAssertion }))
    .rejects.toThrow("HELIX_PROJECTION_LAG");

  const documentStart = { label: "Document", stableKey: "doc:ev_alpha" };
  const documentHops = [{ edge: "HAS_PASSAGE", direction: "out" as const, toLabel: "Passage" }];
  const passageRow = { $label: "Passage", _db: workspaceId, stableKey: passageKey,
    evidenceId: cite.evidenceId, sourceId: cite.evidenceId, contentHash: cite.sourceContentHash,
    extractionId: cite.extractionId, extractionContentHash: cite.extractionContentHash,
    authorityId: cite.provenanceEventIds[1], sourceEventId: cite.provenanceEventIds[1],
    passageIndex: 0, locator: JSON.stringify(cite.locator) };
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ result0: [passageRow] }).mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start: documentStart, hops: documentHops }))
    .resolves.toMatchObject({ layers: [[{ label: "Passage", stableKey: passageKey }]], truncated: false });
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [{ ...passageRow, $score: 2, text: cite.quote }] }).mockResolvedValueOnce(watermark);
  await expect(searchInvestigativePassages(scope, { text: "Roster", limit: 2 })).resolves.toMatchObject({
    hits: [{ evidenceId: cite.evidenceId, quote: cite.quote }]
  });
  await ledger.append({
    type: "evidence.ingested", version: 1, streamId: "ev_tail_block", context,
    payload: { evidenceId: "ev_tail_block", source: { kind: "file", label: "later.txt" },
      contentHash: cite.sourceContentHash, mediaType: "text/plain", sizeBytes: 4 }
  });
  executeRead.mockResolvedValueOnce(watermark);
  await expect(readInvestigativeNeighborhood(scope, { start: documentStart, hops: documentHops }))
    .rejects.toThrow("HELIX_PROJECTION_LAG");
  executeRead.mockResolvedValueOnce(watermark);
  await expect(searchInvestigativePassages(scope, { text: "Roster", limit: 2 })).rejects.toThrow("HELIX_PROJECTION_LAG");
});

it("compares two selected tabular snapshots without changing the ledger", async () => {
  const ledger = new InMemoryEventLedger();
  const blobStore = memoryStore();
  const derivativeStore = memoryStore();
  const headers = ["id", "county"];
  const rows = [];
  for (const [phase, county] of [["before", "Orange"], ["after", "N/A"]]) {
    const evidenceId = `ev_${phase}`;
    const extractionId = `parse_${phase}`;
    const contentHash = blobStore.put(`id,county\n1,${county}`);
    const text = `id: 1\ncounty: ${county}`;
    const extractionHash = derivativeStore.put(JSON.stringify({
      schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: contentHash,
      extractor: localExtractorIdentity, format: "csv", text, passages: [{
        text, locator: { kind: "csv", sheet: "roster.csv", row: 2, headerRow: 1, columnStart: 1,
          columnEnd: 2, headers, omittedColumns: [], cells: [
            { column: 1, header: "id", value: "1" }, { column: 2, header: "county", value: county }
          ] }
      }]
    }));
    await ledger.append({ type: "evidence.ingested", version: 1, streamId: evidenceId, context,
      payload: { evidenceId, source: { kind: "file", label: "roster.csv" }, contentHash, mediaType: "text/csv", sizeBytes: 20 } });
    const completed = await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: extractionId, context,
      payload: { sourceCollectionId: "src_table", importBatchId: "imp_table", evidenceId, parseJobId: extractionId, lane: "local",
        parser: localExtractorIdentity, outputHash: extractionHash, outputMediaType: extractionMediaType, completedAt: context.occurredAt } });
    rows.push({ $label: "ExtractionRecord", _db: workspaceId, stableKey: `extraction:${evidenceId}:${extractionId}`,
      evidenceId, sourceId: evidenceId, contentHash, extractionId, extractionHash, authorityId: completed.id });
  }
  const schema = { ...investigationVocabulary, entityTypes: [...investigationVocabulary.entityTypes, "agreement"] };
  await ledger.append({ type: "knowledge.schema.recorded", version: 2, streamId: "knowledge", context, payload: schema });
  const afterRow = rows[1]!;
  const artifact = extractionArtifactSchema.parse(JSON.parse((await derivativeStore.get(afterRow.extractionHash)).toString("utf8")));
  const passage = artifact.passages[0]!;
  const original = (await ledger.readAll()).find(event => event.type === "evidence.ingested" && event.payload.evidenceId === afterRow.evidenceId)!;
  const accepted = new Map<string, string>();
  for (const entityType of ["agency", "agreement"]) {
    const assertionId = `as_${entityType}`, mentionId = `mention_${entityType}`, entityId = `ent_${entityType}`;
    const proposed = await ledger.append({ type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
      payload: { assertionId, workspaceId, schemaId: investigationVocabulary.schemaId,
        kind: "entity", predicate: "name", entityType, mentionId, value: { type: "string", value: "N/A" },
        evidence: [{ workspaceId, evidenceId: afterRow.evidenceId, sourceContentHash: afterRow.contentHash,
          extractionId: afterRow.extractionId, extractionContentHash: afterRow.extractionHash, passageIndex: 0,
          locator: passage.locator, quote: passage.text,
          provenanceEventIds: [original.id, afterRow.authorityId] }], provenance: { kind: "manual" } } });
    await ledger.append({ type: "knowledge.mention.bound", version: 2, streamId: "knowledge", context,
      payload: { assertionId, mentionId, entityId, entityType, label: "N/A", previousEntityId: null,
        rationale: "Synthetic binding", decisionId: `bind_${entityType}` } });
    const review = await ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
      payload: { assertionId, proposalEventId: proposed.id, action: "accept", rationale: "Synthetic review", decisionId: `accept_${entityType}` } });
    accepted.set(entityType, review.id);
  }
  const events = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = { nodes: [{ $label: WATERMARK_NODE_LABEL, _db: workspaceId, stableKey: "watermark:fixture",
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }] };
  const marker = { marker: [{ $label: investigativeProjectionLabel, _db: workspaceId, stableKey: investigativeProjectionKey,
    sourceId: workspaceId, authorityId: events[0]!.id, sourceEventId: events[0]!.id }] };
  const executeRead = vi.fn().mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ snapshots: rows }).mockResolvedValueOnce(watermark);
  const scope = { databaseName: workspaceId, workspaceId, readEvents: () => ledger.readAll(), authorizeLocalRead: () => {},
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return executeRead(batch) as R;
    } }, blobStore, derivativeStore, evidenceIds: ["ev_before", "ev_after"]
  };
  const query = { beforeEvidenceId: "ev_before", afterEvidenceId: "ev_after", sheet: "roster.csv", headerRow: 1, keyColumns: [1] };
  await expect(compareInvestigativeTabularSnapshots(scope, query)).resolves.toMatchObject({
    before: { evidenceId: "ev_before" }, after: { evidenceId: "ev_after" }, added: [], removed: [],
    changed: [{ cells: [{ column: 2, header: "county", before: "Orange", after: "N/A" }] }], truncated: false
  });
  expect(await ledger.readAll()).toEqual(events);
  await expect(compareInvestigativeTabularSnapshots({ ...scope, evidenceIds: ["ev_after"] }, query)).rejects.toThrow("two selected workbooks");
  expect(executeRead).toHaveBeenCalledTimes(4);
  const after = rows[1]!;
  const countyRow = { ...after, $label: "Passage", stableKey: `passage:${after.evidenceId}:${after.extractionId}:0`,
    extractionContentHash: after.extractionHash, sourceEventId: after.authorityId, passageIndex: 0, locator: JSON.stringify(passage.locator) };
  executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ documentaryGaps: [countyRow] }).mockResolvedValueOnce(watermark);
  await expect(findInvestigativeGaps(scope, { kind: "county-na-blindspots" })).resolves.toMatchObject({
    gaps: [{ evidenceId: after.evidenceId, contentHash: after.contentHash, quote: passage.text,
      locator: passage.locator, sourceEventIds: [original.id, after.authorityId] }],
    truncated: false
  });
  for (const [kind, entityType, label] of [
    ["roster-agency-without-production", "agency", "Agency"], ["agreement-without-invoice", "agreement", "Agreement"]
  ] as const) {
    const authorityId = accepted.get(entityType)!;
    executeRead.mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker).mockResolvedValueOnce({
      documentaryGaps: [{ ...after, $label: label, stableKey: `entity:ent_${entityType}`,
        entityId: `ent_${entityType}`, entityType, canonicalLabel: "N/A", reviewState: "accepted",
        authorityId, sourceEventId: authorityId }], producers: []
    }).mockResolvedValueOnce(watermark);
    await expect(findInvestigativeGaps(scope, { kind })).resolves.toMatchObject({
      gaps: [{ evidenceId: after.evidenceId, contentHash: after.contentHash, quote: passage.text,
        locator: passage.locator, sourceEventIds: expect.arrayContaining([original.id, authorityId, after.authorityId]) }]
    });
  }
  expect(await ledger.readAll()).toEqual(events);
});

it("verifies a large workbook extraction once per county gap read and still refuses tampered bytes", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<string, Buffer>();
  const reads = { blob: 0, derivative: 0 };
  const put = (bytes: string) => {
    const buffer = Buffer.from(bytes);
    const hash = sha256ContentHash(buffer);
    records.set(hash, buffer);
    return hash;
  };
  const get = async (hash: ContentHash) => {
    const bytes = records.get(hash);
    if (!bytes) throw new Error("Missing fixture bytes");
    return Buffer.from(bytes);
  };
  const blobStore = { async get(hash: ContentHash) { reads.blob += 1; return await get(hash); } };
  const derivativeStore = { async get(hash: ContentHash) { reads.derivative += 1; return await get(hash); } };
  const evidenceId = "ev_large_roster";
  const extractionId = "parse_large_roster";
  const headers = ["id", "county"];
  const rowCount = 150;
  const counties = Array.from({ length: rowCount }, (_, index) => index === rowCount - 1 ? "N/A" : `County ${index}`);
  const contentHash = put(["id,county", ...counties.map((county, index) => `${index + 1},${county}`)].join("\n"));
  const passages = counties.map((county, index) => ({
    text: `id: ${index + 1}\ncounty: ${county}`,
    locator: { kind: "csv", sheet: "roster.csv", headerRow: 1, columnStart: 1, columnEnd: 2, headers, row: index + 2,
      omittedColumns: [], cells: [{ column: 1, header: "id", value: String(index + 1) }, { column: 2, header: "county", value: county }] }
  }));
  const extractionHash = put(JSON.stringify({
    schemaVersion: "evidence-extraction.v1", extractionId, evidenceId, sourceContentHash: contentHash,
    extractor: localExtractorIdentity, format: "csv", text: passages.map(passage => passage.text).join("\n\n"), passages
  }));
  const original = await ledger.append({ type: "evidence.ingested", version: 1, streamId: evidenceId, context,
    payload: { evidenceId, source: { kind: "file", label: "roster.csv" }, contentHash, mediaType: "text/csv", sizeBytes: 20 } });
  const completed = await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: extractionId, context,
    payload: { sourceCollectionId: "src_table", importBatchId: "imp_table", evidenceId, parseJobId: extractionId, lane: "local",
      parser: localExtractorIdentity, outputHash: extractionHash, outputMediaType: extractionMediaType, completedAt: context.occurredAt } });
  const events = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = { nodes: [{ $label: WATERMARK_NODE_LABEL, _db: workspaceId, stableKey: "watermark:fixture",
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }] };
  const marker = { marker: [{ $label: investigativeProjectionLabel, _db: workspaceId, stableKey: investigativeProjectionKey,
    sourceId: workspaceId, authorityId: events[0]!.id, sourceEventId: events[0]!.id }] };
  const rows = passages.map((passage, index) => ({
    $label: "Passage", _db: workspaceId, stableKey: `passage:${evidenceId}:${extractionId}:${index}`, sourceId: evidenceId,
    evidenceId, contentHash, extractionId, extractionContentHash: extractionHash, authorityId: completed.id,
    sourceEventId: completed.id, passageIndex: index, locatorKind: "csv", locator: JSON.stringify(passage.locator)
  }));
  const graphRead = () => vi.fn().mockResolvedValueOnce(watermark).mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ documentaryGaps: rows }).mockResolvedValueOnce(watermark);
  const scopeFor = (executeRead: ReturnType<typeof graphRead>) => ({
    databaseName: workspaceId, workspaceId, readEvents: () => ledger.readAll(), authorizeLocalRead: () => {},
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return executeRead(batch) as R;
    } }, blobStore, derivativeStore, evidenceIds: [evidenceId]
  });

  const result = await findInvestigativeGaps(scopeFor(graphRead()), { kind: "county-na-blindspots" });
  expect(result.gaps).toMatchObject([{ evidenceId, contentHash, quote: passages[rowCount - 1]!.text,
    locator: passages[rowCount - 1]!.locator, sourceEventIds: [original.id, completed.id] }]);
  expect(reads).toEqual({ blob: 1, derivative: 1 });

  const derivativeBytes = records.get(extractionHash)!;
  records.set(extractionHash, Buffer.from(derivativeBytes.toString("utf8").replace("County 0", "County X")));
  await expect(findInvestigativeGaps(scopeFor(graphRead()), { kind: "county-na-blindspots" }))
    .rejects.toThrow("Neighborhood extraction hash changed.");
  records.set(extractionHash, derivativeBytes);

  const sourceBytes = records.get(contentHash)!;
  records.set(contentHash, Buffer.from(sourceBytes.toString("utf8").replace("County 0", "County X")));
  await expect(findInvestigativeGaps(scopeFor(graphRead()), { kind: "county-na-blindspots" }))
    .rejects.toThrow("Neighborhood evidence does not match the ledger.");
  records.set(contentHash, sourceBytes);

  reads.blob = 0;
  reads.derivative = 0;
  await expect(findInvestigativeGaps(scopeFor(graphRead()), { kind: "county-na-blindspots" })).resolves.toEqual(result);
  expect(reads).toEqual({ blob: 1, derivative: 1 });
});

it("batches passage searches under one watermark read with shared extraction verification caching", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<string, Buffer>();
  const reads = { blob: 0, derivative: 0, ledger: 0 };
  const put = (bytes: string) => {
    const buffer = Buffer.from(bytes);
    const hash = sha256ContentHash(buffer);
    records.set(hash, buffer);
    return hash;
  };
  const get = async (hash: ContentHash) => {
    const bytes = records.get(hash);
    if (!bytes) throw new Error("Missing fixture bytes");
    return Buffer.from(bytes);
  };
  const blobStore = { async get(hash: ContentHash) { reads.blob += 1; return await get(hash); } };
  const derivativeStore = { async get(hash: ContentHash) { reads.derivative += 1; return await get(hash); } };

  const rosterPassages = Array.from({ length: 120 }, (_, index) => ({
    text: `Agency ${index % 10}, Person ${index}, County ${index % 5}, detention roster row ${index}`,
    locator: { kind: "text" as const, block: index + 1, start: 0, end: 64 }
  }));
  const rosterHash = put(rosterPassages.map(passage => passage.text).join("\n"));
  const rosterExtractionHash = put(JSON.stringify({
    schemaVersion: "evidence-extraction.v1", extractionId: "parse_roster", evidenceId: "ev_roster",
    sourceContentHash: rosterHash, extractor: localExtractorIdentity, format: "text",
    text: rosterPassages.map(passage => passage.text).join("\n\n"), passages: rosterPassages
  }));
  const memoPassages = [
    { text: "Detention agreement IGSA-24-0117 requires quarterly invoice reconciliation.", locator: { kind: "text" as const, block: 1, start: 0, end: 72 } },
    { text: "County staffing memo notes bed minimums under agreement IGSA-24-0117.", locator: { kind: "text" as const, block: 2, start: 0, end: 69 } }
  ];
  const memoHash = put(memoPassages.map(passage => passage.text).join("\n"));
  const memoExtractionHash = put(JSON.stringify({
    schemaVersion: "evidence-extraction.v1", extractionId: "parse_memo", evidenceId: "ev_memo",
    sourceContentHash: memoHash, extractor: localExtractorIdentity, format: "text",
    text: memoPassages.map(passage => passage.text).join("\n\n"), passages: memoPassages
  }));

  const rosterIngested = await ledger.append({ type: "evidence.ingested", version: 1, streamId: "ev_roster", context,
    payload: { evidenceId: "ev_roster", source: { kind: "file", label: "roster.csv" }, contentHash: rosterHash, mediaType: "text/csv", sizeBytes: 100 } });
  const rosterParsed = await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: "parse_roster", context,
    payload: { sourceCollectionId: "src_batch", importBatchId: "imp_batch", evidenceId: "ev_roster", parseJobId: "parse_roster", lane: "local",
      parser: localExtractorIdentity, outputHash: rosterExtractionHash, outputMediaType: extractionMediaType, completedAt: context.occurredAt } });
  const memoIngested = await ledger.append({ type: "evidence.ingested", version: 1, streamId: "ev_memo", context,
    payload: { evidenceId: "ev_memo", source: { kind: "file", label: "agreement_memo.pdf" }, contentHash: memoHash, mediaType: "application/pdf", sizeBytes: 100 } });
  const memoParsed = await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: "parse_memo", context,
    payload: { sourceCollectionId: "src_batch", importBatchId: "imp_batch", evidenceId: "ev_memo", parseJobId: "parse_memo", lane: "local",
      parser: localExtractorIdentity, outputHash: memoExtractionHash, outputMediaType: extractionMediaType, completedAt: context.occurredAt } });

  const events = await ledger.readAll();
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = { nodes: [{ $label: WATERMARK_NODE_LABEL, _db: workspaceId, stableKey: "watermark:fixture",
    revision, lastAuthorityId: lastEventId, logDigest, sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId }] };
  const marker = { marker: [{ $label: investigativeProjectionLabel, _db: workspaceId, stableKey: investigativeProjectionKey,
    sourceId: workspaceId, authorityId: events[0]!.id, sourceEventId: events[0]!.id }] };
  const rosterRow = (index: number, score: number) => ({
    $label: "Passage", $score: score, _db: workspaceId, stableKey: `passage:ev_roster:parse_roster:${index}`,
    sourceId: "ev_roster", evidenceId: "ev_roster", contentHash: rosterHash, extractionId: "parse_roster",
    extractionContentHash: rosterExtractionHash, authorityId: rosterParsed.id, passageIndex: index,
    locator: JSON.stringify(rosterPassages[index]!.locator), text: rosterPassages[index]!.text
  });
  const memoRow = (index: number, score: number) => ({
    $label: "Passage", $score: score, _db: workspaceId, stableKey: `passage:ev_memo:parse_memo:${index}`,
    sourceId: "ev_memo", evidenceId: "ev_memo", contentHash: memoHash, extractionId: "parse_memo",
    extractionContentHash: memoExtractionHash, authorityId: memoParsed.id, passageIndex: index,
    locator: JSON.stringify(memoPassages[index]!.locator), text: memoPassages[index]!.text
  });

  const executeRead = vi.fn()
    .mockResolvedValueOnce(watermark)
    .mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({
      passages_0: [rosterRow(0, 4), rosterRow(1, 3), rosterRow(2, 2)],
      passages_1: [memoRow(0, 9), rosterRow(3, 5), rosterRow(4, 4)],
      passages_2: [rosterRow(0, 9), memoRow(0, 6), memoRow(1, 5)]
    })
    .mockResolvedValueOnce(watermark);
  const scope = {
    databaseName: workspaceId, workspaceId,
    readEvents: async () => { reads.ledger += 1; return await ledger.readAll(); },
    authorizeLocalRead: () => {},
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return executeRead(batch) as R;
    } },
    blobStore, derivativeStore, evidenceIds: ["ev_roster", "ev_memo"]
  };

  const results = await searchInvestigativePassagesBatch(scope, [
    { text: "detention roster", limit: 3 },
    { text: "County", evidenceId: "ev_roster", limit: 2 },
    { text: "IGSA-24-0117 invoice", evidenceId: "ev_memo", limit: 2 }
  ]);
  expect(results).toHaveLength(3);
  expect(results[0]!.hits.map(hit => hit.passageId)).toEqual([
    "passage:ev_roster:parse_roster:0", "passage:ev_roster:parse_roster:1", "passage:ev_roster:parse_roster:2"
  ]);
  expect(results[1]!.hits.map(hit => hit.passageId)).toEqual([
    "passage:ev_roster:parse_roster:3", "passage:ev_roster:parse_roster:4"
  ]);
  expect(results[2]!.hits).toMatchObject([
    { passageId: "passage:ev_memo:parse_memo:0", evidenceId: "ev_memo", sourceEventIds: [memoIngested.id, memoParsed.id] },
    { passageId: "passage:ev_memo:parse_memo:1", evidenceId: "ev_memo", sourceEventIds: [memoIngested.id, memoParsed.id] }
  ]);
  expect(results[0]!.hits[0]!.sourceEventIds).toEqual([rosterIngested.id, rosterParsed.id]);
  expect(executeRead).toHaveBeenCalledTimes(4);
  const passageBatchJson = (executeRead.mock.calls[2]![0] as Parameters<HelixClient["executeRead"]>[0]).toQueryJson();
  expect(passageBatchJson).toContain("text_search_nodes");
  expect(passageBatchJson).not.toContain("nodes_where");
  expect(passageBatchJson).not.toContain("is_in");
  expect(reads).toEqual({ blob: 2, derivative: 2, ledger: 2 });

  const tamperedScope = {
    ...scope,
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return mismatchedRead(batch) as R;
    } }
  };
  const mismatchedRead = vi.fn()
    .mockResolvedValueOnce(watermark)
    .mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [{ ...memoRow(0, 4), evidenceId: "ev_roster" }] });
  await expect(searchInvestigativePassagesBatch(tamperedScope, [
    { text: "IGSA-24-0117", evidenceId: "ev_memo", limit: 2 }
  ])).rejects.toThrow("no current selected evidence provenance");

  const derivativeBytes = records.get(rosterExtractionHash)!;
  records.set(rosterExtractionHash, Buffer.from(derivativeBytes.toString("utf8").replace("Person 0", "Person X")));
  const tamperedBytesRead = vi.fn()
    .mockResolvedValueOnce(watermark)
    .mockResolvedValueOnce(marker)
    .mockResolvedValueOnce({ passages: [rosterRow(0, 4)] });
  await expect(searchInvestigativePassagesBatch({
    ...scope,
    client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      return tamperedBytesRead(batch) as R;
    } }
  }, [{ text: "roster", limit: 2 }])).rejects.toThrow("Helix passage bytes do not match canonical hashes.");
  records.set(rosterExtractionHash, derivativeBytes);

  await expect(searchInvestigativePassagesBatch(scope, [{ text: "roster", evidenceId: "ev_unselected", limit: 2 }]))
    .rejects.toThrow("bounded selected evidence scope");
  await expect(searchInvestigativePassagesBatch(scope, Array.from({ length: 129 }, () => ({ text: "roster", limit: 1 }))))
    .rejects.toThrow("exceeds the query limit");
});

it("packs 25 BM25 queries into <= ceil(25/12) ReadBatch RPCs, post-filters superseded extractions, and recovers starved single-doc queries without k=800 retries", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<ContentHash, Buffer>();
  const store = (buf: Buffer) => {
    const hash = sha256ContentHash(buf);
    records.set(hash, buf);
    return hash;
  };
  const rosterSourceHash = store(Buffer.from("Synthetic roster row 0\nSynthetic roster row 1"));
  const memoSourceHash = store(Buffer.from("Synthetic memo paragraph for single doc query"));
  const oldExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_memo_old",
    evidenceId: "ev_memo",
    sourceContentHash: memoSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: "Synthetic memo superseded",
    passages: [{
      text: "Synthetic memo superseded",
      locator: { kind: "text", block: 1, start: 0, end: 25 }
    }]
  }))));
  const memoExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_memo_new",
    evidenceId: "ev_memo",
    sourceContentHash: memoSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: "Synthetic memo paragraph for single doc query",
    passages: [{
      text: "Synthetic memo paragraph for single doc query",
      locator: { kind: "text", block: 1, start: 0, end: 45 }
    }]
  }))));
  const rosterExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_roster",
    evidenceId: "ev_roster",
    sourceContentHash: rosterSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: "Synthetic roster row 0",
    passages: [{
      text: "Synthetic roster row 0",
      locator: { kind: "text", block: 1, start: 0, end: 22 }
    }]
  }))));

  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_roster",
    context,
    payload: {
      evidenceId: "ev_roster",
      source: { kind: "file", label: "roster.txt" },
      contentHash: rosterSourceHash,
      mediaType: "text/plain",
      sizeBytes: 45
    }
  });
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_memo",
    context,
    payload: {
      evidenceId: "ev_memo",
      source: { kind: "file", label: "memo.txt" },
      contentHash: memoSourceHash,
      mediaType: "text/plain",
      sizeBytes: 45
    }
  });
  const rosterParsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_roster",
    context,
    payload: {
      sourceCollectionId: "src_batch",
      importBatchId: "imp_batch",
      evidenceId: "ev_roster",
      parseJobId: "parse_roster",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: rosterExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });
  const memoOldParsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_memo_old",
    context,
    payload: {
      sourceCollectionId: "src_batch",
      importBatchId: "imp_batch",
      evidenceId: "ev_memo",
      parseJobId: "parse_memo_old",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: oldExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });
  const memoNewParsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_memo_new",
    context,
    payload: {
      sourceCollectionId: "src_batch",
      importBatchId: "imp_batch",
      evidenceId: "ev_memo",
      parseJobId: "parse_memo_new",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: memoExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });

  const events = await ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:fixture",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  let bm25Rpcs = 0;
  let retryRpcs = 0;

  const rosterHit = (score: number) => ({
    $id: "1",
    $label: "Passage",
    $score: score,
    _db: db,
    stableKey: "passage:ev_roster:parse_roster:0",
    sourceId: "ev_roster",
    evidenceId: "ev_roster",
    extractionId: "parse_roster",
    extractionContentHash: rosterExtractionHash,
    authorityId: rosterParsed.id,
    passageIndex: 0,
    contentHash: rosterSourceHash,
    locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: 22 }),
    text: "Synthetic roster row 0"
  });
  const supersededMemoHit = (index: number) => ({
    $id: String(100 + index),
    $label: "Passage",
    $score: 9 - index * 0.001,
    _db: db,
    stableKey: `passage:ev_memo:parse_memo_old:${index}`,
    sourceId: "ev_memo",
    evidenceId: "ev_memo",
    extractionId: "parse_memo_old",
    extractionContentHash: oldExtractionHash,
    authorityId: memoOldParsed.id,
    passageIndex: index,
    contentHash: memoSourceHash,
    locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: 25 }),
    text: "Synthetic memo superseded"
  });
  const currentMemoHit = {
    $id: "999",
    $label: "Passage",
    $score: 3.5,
    _db: db,
    stableKey: "passage:ev_memo:parse_memo_new:0",
    sourceId: "ev_memo",
    evidenceId: "ev_memo",
    extractionId: "parse_memo_new",
    extractionContentHash: memoExtractionHash,
    authorityId: memoNewParsed.id,
    passageIndex: 0,
    contentHash: memoSourceHash,
    locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: 45 }),
    text: "Synthetic memo paragraph for single doc query"
  };

  let readEventsCount = 0;
  let watermarkReads = 0;
  let derivativeReads = 0;

  const client = {
    async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes(WATERMARK_NODE_LABEL)) {
        watermarkReads += 1;
        return watermark as R;
      }
      if (json.includes(investigativeProjectionLabel)) {
        return marker as R;
      }
      expect(json).toContain("text_search_nodes");
      expect(json).not.toContain("nodes_where");
      expect(json).not.toContain("is_in");
      const parsed = JSON.parse(json) as {
        query?: {
          read?: {
            entries?: Array<{
              query?: {
                name?: string;
                root?: unknown;
              };
            }>;
          };
        };
      };
      const findTextSearch = (node: unknown): Record<string, unknown> | undefined => {
        if (!node || typeof node !== "object") return undefined;
        if (Array.isArray(node)) {
          for (const item of node) {
            const hit = findTextSearch(item);
            if (hit) return hit;
          }
          return undefined;
        }
        const rec = node as Record<string, unknown>;
        if (rec.text_search_nodes && typeof rec.text_search_nodes === "object") {
          return rec.text_search_nodes as Record<string, unknown>;
        }
        for (const value of Object.values(rec)) {
          const hit = findTextSearch(value);
          if (hit) return hit;
        }
        return undefined;
      };
      const entries = (parsed.query?.read?.entries ?? []).flatMap((entry) => {
        const search = findTextSearch(entry.query?.root);
        if (!search) return [];
        const name = entry.query?.name ?? "passages";
        const query = String((search.query_text as { value: { string: unknown } }).value.string);
        const k = Number((search.k as { literal: unknown }).literal);
        return [{ name, query, k }];
      });
      const isRetry = entries.some((entry) => entry.k === 800);
      if (isRetry) {
        retryRpcs += 1;
      } else {
        bm25Rpcs += 1;
      }
      const out: Record<string, unknown[]> = {};
      for (const entry of entries) {
        if (entry.query === "starved memo") {
          out[entry.name] = entry.k < 800
            ? Array.from({ length: entry.k }, (_, i) => supersededMemoHit(i))
            : [supersededMemoHit(0), currentMemoHit];
        } else {
          out[entry.name] = [supersededMemoHit(0), rosterHit(4.2)];
        }
      }
      return out as R;
    }
  };

  const extractionCache = createVerifiedExtractionCache();
  const baseScope = {
    client,
    databaseName: db,
    workspaceId: db,
    evidenceIds: ["ev_roster", "ev_memo"],
    readEvents: async () => {
      readEventsCount += 1;
      return ledger.readAll();
    },
    blobStore: { get: async (hash: ContentHash) => records.get(hash)! },
    derivativeStore: {
      get: async (hash: ContentHash) => {
        derivativeReads += 1;
        return records.get(hash)!;
      }
    },
    authorizeLocalRead: vi.fn(),
    extractionCache
  };

  const snapshot = await beginInvestigativeReadSnapshot(baseScope);
  const queries = [
    ...Array.from({ length: 24 }, (_, idx) => ({ text: `roster query ${idx}`, limit: 1 })),
    { text: "starved memo", evidenceId: "ev_memo", limit: 1 }
  ];
  const results = await searchInvestigativePassagesBatch({ ...baseScope, readSnapshot: snapshot }, queries);
  await verifyInvestigativeReadSnapshot(baseScope, snapshot);

  expect(bm25Rpcs).toBeLessThanOrEqual(Math.ceil(25 / 12));
  expect(bm25Rpcs).toBe(3);
  expect(retryRpcs).toBe(0);
  expect(results).toHaveLength(25);
  for (let i = 0; i < 24; i += 1) {
    expect(results[i]!.hits.map((hit) => hit.passageId)).toEqual(["passage:ev_roster:parse_roster:0"]);
  }
  expect(results[24]!.hits.map((hit) => hit.passageId)).toEqual(["passage:ev_memo:parse_memo_new:0"]);
  expect(readEventsCount).toBe(2);
  expect(watermarkReads).toBe(2);
  expect(derivativeReads).toBe(2);
});

it("memoizes bridgeVerifier extraction reads across multiple bridge rows citing the same extraction", async () => {
  const input = await fixture();
  const events = await input.ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:fixture",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  const replay = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({
    ...input,
    transport: replay,
    databaseName: db,
    events
  });
  const projectedBridges = (await replay.findNodesByLabel(db, "InvestigativeBridge"))
    .map((node) => ({
      $label: node.label,
      _db: db,
      stableKey: node.stableKey,
      ...node.properties
    }));

  const derivativeReads = new Map<string, number>();
  const extractionCache = createVerifiedExtractionCache();
  let readEventsCount = 0;
  let watermarkReads = 0;
  const baseScope = {
    client: {
      async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes(WATERMARK_NODE_LABEL)) {
          watermarkReads += 1;
          return watermark as R;
        }
        if (json.includes(investigativeProjectionLabel)) {
          return marker as R;
        }
        return {
          bridges: projectedBridges.filter(
            (row) => {
              const kind = (row as Record<string, unknown>).kind;
              return kind === "person" || kind === "facility";
            }
          )
        } as R;
      }
    },
    databaseName: db,
    workspaceId: db,
    readEvents: async () => {
      readEventsCount += 1;
      return events;
    },
    blobStore: input.blobStore,
    derivativeStore: {
      get: async (hash: ContentHash) => {
        derivativeReads.set(hash, (derivativeReads.get(hash) ?? 0) + 1);
        return input.derivativeStore.get(hash);
      }
    },
    authorizeLocalRead: vi.fn(),
    extractionCache
  };

  const snapshot = await beginInvestigativeReadSnapshot(baseScope);
  const res = await findCrossAgencyBridges(
    { ...baseScope, readSnapshot: snapshot },
    { kinds: ["person", "facility"] }
  );
  await verifyInvestigativeReadSnapshot(baseScope, snapshot);
  expect(res.hits.length).toBe(2);
  expect(readEventsCount).toBe(2);
  expect(watermarkReads).toBe(2);
  expect(derivativeReads.size).toBeGreaterThan(0);
  for (const [, count] of derivativeReads) {
    expect(count).toBe(1);
  }
});

it("recovers selected passages when 800 higher-ranked out-of-scope rows saturate the BM25 cap without a Passage label scan", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<ContentHash, Buffer>();
  const store = (buf: Buffer) => {
    const hash = sha256ContentHash(buf);
    records.set(hash, buf);
    return hash;
  };
  const memoText = "County detention renewal addendum requires quarterly reconciliation.";
  const memoSourceHash = store(Buffer.from(memoText));
  const memoExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_memo_sat",
    evidenceId: "ev_memo_sat",
    sourceContentHash: memoSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: memoText,
    passages: [{ text: memoText, locator: { kind: "text", block: 1, start: 0, end: memoText.length } }]
  }))));
  const memoIngested = await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_memo_sat",
    context,
    payload: {
      evidenceId: "ev_memo_sat",
      source: { kind: "file", label: "renewal-memo.txt" },
      contentHash: memoSourceHash,
      mediaType: "text/plain",
      sizeBytes: Buffer.byteLength(memoText)
    }
  });
  const memoParsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_memo_sat",
    context,
    payload: {
      sourceCollectionId: "src_sat",
      importBatchId: "imp_sat",
      evidenceId: "ev_memo_sat",
      parseJobId: "parse_memo_sat",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: memoExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });
  const events = await ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:sat",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  const outOfScopeRow = (idx: number) => ({
    $id: String(idx + 1),
    $label: "Passage",
    $score: 10 - idx * 0.001,
    _db: db,
    stableKey: `passage:ev_unselected_roster:parse_roster_big:${idx}`,
    sourceId: "ev_unselected_roster",
    evidenceId: "ev_unselected_roster",
    extractionId: "parse_roster_big",
    extractionContentHash: memoExtractionHash,
    authorityId: memoParsed.id,
    passageIndex: idx,
    contentHash: memoSourceHash,
    locator: JSON.stringify({ kind: "text", block: idx + 1, start: 0, end: 20 }),
    text: `Roster row ${idx} detention`
  });
  const client = {
    async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes(WATERMARK_NODE_LABEL)) return watermark as R;
      if (json.includes(investigativeProjectionLabel)) return marker as R;
      expect(json).toContain("text_search_nodes");
      expect(json).not.toContain("nodes_where");
      expect(json).not.toContain("is_in");
      const parsed = JSON.parse(json) as {
        query?: { read?: { entries?: Array<{ query?: { name?: string; root?: unknown } }> } };
      };
      const findSearch = (node: unknown): Record<string, unknown> | undefined => {
        if (!node || typeof node !== "object") return undefined;
        if (Array.isArray(node)) {
          for (const item of node) {
            const found = findSearch(item);
            if (found) return found;
          }
          return undefined;
        }
        const rec = node as Record<string, unknown>;
        if (rec.text_search_nodes && typeof rec.text_search_nodes === "object") {
          return rec.text_search_nodes as Record<string, unknown>;
        }
        for (const value of Object.values(rec)) {
          const found = findSearch(value);
          if (found) return found;
        }
        return undefined;
      };
      const out: Record<string, unknown[]> = {};
      for (const entry of parsed.query?.read?.entries ?? []) {
        const search = findSearch(entry.query?.root);
        if (!search) continue;
        const name = entry.query?.name ?? "passages";
        const k = Number((search.k as { literal: unknown }).literal);
        out[name] = Array.from({ length: k }, (_, idx) => outOfScopeRow(idx));
      }
      return out as R;
    }
  };
  const results = await searchInvestigativePassagesBatch({
    client,
    databaseName: db,
    workspaceId: db,
    evidenceIds: ["ev_memo_sat"],
    readEvents: async () => events,
    blobStore: { get: async (hash: ContentHash) => records.get(hash)! },
    derivativeStore: { get: async (hash: ContentHash) => records.get(hash)! },
    authorizeLocalRead: vi.fn(),
    extractionCache: createVerifiedExtractionCache()
  }, [
    { text: "detention renewal", evidenceId: "ev_memo_sat", limit: 2 },
    { text: "detention renewal", limit: 2 }
  ]);
  expect(results[0]!.hits).toMatchObject([{
    passageId: "passage:ev_memo_sat:parse_memo_sat:0",
    evidenceId: "ev_memo_sat",
    quote: memoText,
    sourceEventIds: [memoIngested.id, memoParsed.id]
  }]);
  expect(results[1]!.hits).toMatchObject([{
    passageId: "passage:ev_memo_sat:parse_memo_sat:0",
    evidenceId: "ev_memo_sat",
    quote: memoText,
    sourceEventIds: [memoIngested.id, memoParsed.id]
  }]);
});

it("recovers clean matches without k=800 retries when credential screening drops saturated narrow-scope BM25 hits", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<ContentHash, Buffer>();
  const store = (buf: Buffer) => {
    const hash = sha256ContentHash(buf);
    records.set(hash, buf);
    return hash;
  };
  const credPassages = Array.from({ length: 16 }, (_, idx) => ({
    text: `Vendor configuration line ${idx} GITHUB_TOKEN=synthetic-fixture-secret-${idx}`,
    locator: { kind: "text" as const, block: idx + 1, start: 0, end: 64 }
  }));
  const credSourceHash = store(Buffer.from(credPassages.map((p) => p.text).join("\n")));
  const credExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_cred_doc",
    evidenceId: "ev_cred_doc",
    sourceContentHash: credSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: credPassages.map((p) => p.text).join("\n\n"),
    passages: credPassages
  }))));
  const cleanText = "Clean vendor configuration audit memo approved for model review.";
  const cleanSourceHash = store(Buffer.from(cleanText));
  const cleanExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_clean_doc",
    evidenceId: "ev_clean_doc",
    sourceContentHash: cleanSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: cleanText,
    passages: [{ text: cleanText, locator: { kind: "text", block: 1, start: 0, end: cleanText.length } }]
  }))));

  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_cred_doc",
    context,
    payload: {
      evidenceId: "ev_cred_doc",
      source: { kind: "file", label: "cred-config.txt" },
      contentHash: credSourceHash,
      mediaType: "text/plain",
      sizeBytes: 200
    }
  });
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_clean_doc",
    context,
    payload: {
      evidenceId: "ev_clean_doc",
      source: { kind: "file", label: "clean-memo.txt" },
      contentHash: cleanSourceHash,
      mediaType: "text/plain",
      sizeBytes: Buffer.byteLength(cleanText)
    }
  });
  const credParsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_cred_doc",
    context,
    payload: {
      sourceCollectionId: "src_cred",
      importBatchId: "imp_cred",
      evidenceId: "ev_cred_doc",
      parseJobId: "parse_cred_doc",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: credExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });
  const cleanParsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_clean_doc",
    context,
    payload: {
      sourceCollectionId: "src_cred",
      importBatchId: "imp_cred",
      evidenceId: "ev_clean_doc",
      parseJobId: "parse_clean_doc",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: cleanExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });

  const events = await ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:cred",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  const credRow = (idx: number) => ({
    $id: String(idx + 1),
    $label: "Passage",
    $score: 9 - idx * 0.01,
    _db: db,
    stableKey: `passage:ev_cred_doc:parse_cred_doc:${idx}`,
    sourceId: "ev_cred_doc",
    evidenceId: "ev_cred_doc",
    extractionId: "parse_cred_doc",
    extractionContentHash: credExtractionHash,
    authorityId: credParsed.id,
    passageIndex: idx,
    contentHash: credSourceHash,
    locator: JSON.stringify(credPassages[idx]!.locator),
    text: credPassages[idx]!.text
  });
  const cleanRow = {
    $id: "500",
    $label: "Passage",
    $score: 3.1,
    _db: db,
    stableKey: "passage:ev_clean_doc:parse_clean_doc:0",
    sourceId: "ev_clean_doc",
    evidenceId: "ev_clean_doc",
    extractionId: "parse_clean_doc",
    extractionContentHash: cleanExtractionHash,
    authorityId: cleanParsed.id,
    passageIndex: 0,
    contentHash: cleanSourceHash,
    locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: cleanText.length }),
    text: cleanText
  };

  let bm25Rpcs = 0;
  const derivativeReads = new Map<string, number>();
  const client = {
    async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes(WATERMARK_NODE_LABEL)) return watermark as R;
      if (json.includes(investigativeProjectionLabel)) return marker as R;
      bm25Rpcs += 1;
      const allRanked = [...Array.from({ length: 16 }, (_, idx) => credRow(idx)), cleanRow];
      const match = json.match(/"literal":(\d+)/);
      const k = match ? Number(match[1]) : 16;
      return { passages: allRanked.slice(0, k) } as R;
    }
  };
  const results = await searchInvestigativePassagesBatch({
    client,
    databaseName: db,
    workspaceId: db,
    evidenceIds: ["ev_cred_doc", "ev_clean_doc"],
    readEvents: async () => events,
    blobStore: { get: async (hash: ContentHash) => records.get(hash)! },
    derivativeStore: {
      get: async (hash: ContentHash) => {
        derivativeReads.set(hash, (derivativeReads.get(hash) ?? 0) + 1);
        return records.get(hash)!;
      }
    },
    authorizeLocalRead: vi.fn(),
    extractionCache: createVerifiedExtractionCache(),
    skipCredentialShapedExtractions: true
  }, [{ text: "vendor configuration", limit: 2 }]);

  expect(bm25Rpcs).toBe(1);
  expect(results[0]!.hits).toMatchObject([{
    passageId: "passage:ev_clean_doc:parse_clean_doc:0",
    evidenceId: "ev_clean_doc",
    quote: cleanText
  }]);
  expect(derivativeReads.get(credExtractionHash)).toBe(1);
  expect(derivativeReads.get(cleanExtractionHash)).toBe(1);
});

it("keeps narrow 1-doc queries bounded to k<=64 with zero k=800 retries even when 1,000 out-of-scope passages outrank them, while broad multi-doc queries still retry to k=800", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<ContentHash, Buffer>();
  const store = (buf: Buffer) => {
    const hash = sha256ContentHash(buf);
    records.set(hash, buf);
    return hash;
  };
  const docs = [
    { id: "ev_doc_01", parseId: "parse_doc_01", text: "Detention renewal memorandum alpha specifying quarterly invoicing rules." },
    { id: "ev_doc_02", parseId: "parse_doc_02", text: "Detention renewal addendum beta covering facility staffing audits." },
    { id: "ev_doc_03", parseId: "parse_doc_03", text: "Detention renewal schedule gamma confirming monthly bed minimum totals." },
    { id: "ev_doc_04", parseId: "parse_doc_04", text: "Detention renewal notice delta signed by procurement counsel." }
  ] as const;
  const docMeta = new Map<string, { sourceHash: ContentHash; extractionHash: ContentHash; ingestId: string; parseId: string; parseEventId: string; text: string }>();
  for (const doc of docs) {
    const sourceHash = store(Buffer.from(doc.text));
    const extractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: doc.parseId,
      evidenceId: doc.id,
      sourceContentHash: sourceHash,
      extractor: localExtractorIdentity,
      format: "text",
      text: doc.text,
      passages: [{ text: doc.text, locator: { kind: "text", block: 1, start: 0, end: doc.text.length } }]
    }))));
    const ingested = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: doc.id,
      context,
      payload: {
        evidenceId: doc.id,
        source: { kind: "file", label: `${doc.id}.txt` },
        contentHash: sourceHash,
        mediaType: "text/plain",
        sizeBytes: Buffer.byteLength(doc.text)
      }
    });
    const parsed = await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: doc.parseId,
      context,
      payload: {
        sourceCollectionId: "src_narrow_broad",
        importBatchId: "imp_narrow_broad",
        evidenceId: doc.id,
        parseJobId: doc.parseId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: extractionHash,
        outputMediaType: extractionMediaType,
        completedAt: context.occurredAt
      }
    });
    docMeta.set(doc.id, {
      sourceHash,
      extractionHash,
      ingestId: ingested.id,
      parseId: doc.parseId,
      parseEventId: parsed.id,
      text: doc.text
    });
  }
  const quarantinedText = "Detention renewal secret quarantine dossier that must remain withheld.";
  const quarantinedSourceHash = store(Buffer.from(quarantinedText));
  const quarantinedExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_doc_quarantined",
    evidenceId: "ev_doc_quarantined",
    sourceContentHash: quarantinedSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: quarantinedText,
    passages: [{ text: quarantinedText, locator: { kind: "text", block: 1, start: 0, end: quarantinedText.length } }]
  }))));
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_doc_quarantined",
    context,
    payload: {
      evidenceId: "ev_doc_quarantined",
      source: { kind: "file", label: "quarantined.txt" },
      contentHash: quarantinedSourceHash,
      mediaType: "text/plain",
      sizeBytes: Buffer.byteLength(quarantinedText)
    }
  });
  await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_doc_quarantined",
    context,
    payload: {
      sourceCollectionId: "src_narrow_broad",
      importBatchId: "imp_narrow_broad",
      evidenceId: "ev_doc_quarantined",
      parseJobId: "parse_doc_quarantined",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: quarantinedExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });
  await ledger.append({
    type: "evidence.quarantined",
    version: 1,
    streamId: "ev_doc_quarantined",
    context,
    payload: {
      quarantineId: "quarantine_narrow_broad_01",
      evidenceId: "ev_doc_quarantined",
      quarantinedBy: context.actor.id,
      lockLevel: "all",
      reason: "Synthetic governance quarantine check."
    }
  });

  const events = await ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:narrow-broad",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };

  const doc01 = docMeta.get("ev_doc_01")!;
  const doc02 = docMeta.get("ev_doc_02")!;
  const outOfScopeRows = Array.from({ length: 1_000 }, (_, idx) => ({
    $id: String(idx + 1),
    $label: "Passage",
    $score: 100 - idx * 0.01,
    _db: db,
    stableKey: `passage:ev_unselected_giant:parse_giant:${idx}`,
    sourceId: "ev_unselected_giant",
    evidenceId: "ev_unselected_giant",
    extractionId: "parse_giant",
    extractionContentHash: doc01.extractionHash,
    authorityId: doc01.parseEventId,
    passageIndex: idx,
    contentHash: doc01.sourceHash,
    locator: JSON.stringify({ kind: "text", block: idx + 1, start: 0, end: 25 }),
    text: `Out-of-scope giant roster row ${idx} detention renewal`
  }));
  const doc02Row = {
    $id: "5001",
    $label: "Passage",
    $score: 2.5,
    _db: db,
    stableKey: "passage:ev_doc_02:parse_doc_02:0",
    sourceId: "ev_doc_02",
    evidenceId: "ev_doc_02",
    extractionId: "parse_doc_02",
    extractionContentHash: doc02.extractionHash,
    authorityId: doc02.parseEventId,
    passageIndex: 0,
    contentHash: doc02.sourceHash,
    locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: doc02.text.length }),
    text: doc02.text
  };

  const observedKByQuery = new Map<string, number[]>();
  const derivativeReads = new Map<string, number>();
  const findSearch = (node: unknown): Record<string, unknown> | undefined => {
    if (!node || typeof node !== "object") return undefined;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findSearch(item);
        if (found) return found;
      }
      return undefined;
    }
    const rec = node as Record<string, unknown>;
    if (rec.text_search_nodes && typeof rec.text_search_nodes === "object") {
      return rec.text_search_nodes as Record<string, unknown>;
    }
    for (const value of Object.values(rec)) {
      const found = findSearch(value);
      if (found) return found;
    }
    return undefined;
  };
  const client = {
    async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes(WATERMARK_NODE_LABEL)) return watermark as R;
      if (json.includes(investigativeProjectionLabel)) return marker as R;
      const parsed = JSON.parse(json) as {
        query?: { read?: { entries?: Array<{ query?: { name?: string; root?: unknown } }> } };
      };
      const out: Record<string, unknown[]> = {};
      for (const entry of parsed.query?.read?.entries ?? []) {
        const search = findSearch(entry.query?.root);
        if (!search) continue;
        const name = entry.query?.name ?? "passages";
        const queryText = String((search.query_text as { value: { string: unknown } }).value.string);
        const k = Number((search.k as { literal: unknown }).literal);
        const seen = observedKByQuery.get(queryText) ?? [];
        seen.push(k);
        observedKByQuery.set(queryText, seen);
        if (queryText === "broad retryable query") {
          out[name] = k < 800
            ? outOfScopeRows.slice(0, k)
            : [...outOfScopeRows.slice(0, 799), doc02Row];
        } else {
          out[name] = outOfScopeRows.slice(0, k);
        }
      }
      return out as R;
    }
  };

  const results = await searchInvestigativePassagesBatch({
    client,
    databaseName: db,
    workspaceId: db,
    evidenceIds: ["ev_doc_01", "ev_doc_02", "ev_doc_03", "ev_doc_04", "ev_doc_quarantined"],
    readEvents: async () => events,
    blobStore: { get: async (hash: ContentHash) => records.get(hash)! },
    derivativeStore: {
      get: async (hash: ContentHash) => {
        derivativeReads.set(hash, (derivativeReads.get(hash) ?? 0) + 1);
        return records.get(hash)!;
      }
    },
    authorizeLocalRead: vi.fn(),
    extractionCache: createVerifiedExtractionCache()
  }, [
    { text: "detention renewal", evidenceId: "ev_doc_01", limit: 2 },
    { text: "detention renewal", evidenceId: "ev_doc_quarantined", limit: 2 },
    { text: "broad retryable query", limit: 2 },
    { text: "detention renewal", limit: 2 }
  ]);

  expect(observedKByQuery.get("detention renewal")!.filter((k) => k === 800)).toHaveLength(1);
  expect(observedKByQuery.get("detention renewal")![0]).toBeLessThanOrEqual(64);
  expect(observedKByQuery.get("broad retryable query")).toEqual([expect.any(Number), 800]);
  expect(observedKByQuery.get("broad retryable query")![0]).toBeLessThan(800);

  expect(results[0]!.hits).toMatchObject([{
    passageId: "passage:ev_doc_01:parse_doc_01:0",
    evidenceId: "ev_doc_01",
    quote: doc01.text,
    locator: { kind: "text", block: 1, start: 0, end: doc01.text.length },
    sourceEventIds: [doc01.ingestId, doc01.parseEventId]
  }]);
  expect(results[0]!.truncated).toBe(false);
  expect(results[1]!.hits).toEqual([]);
  expect(derivativeReads.get(quarantinedExtractionHash) ?? 0).toBe(0);
  expect(results[2]!.hits).toMatchObject([{
    passageId: "passage:ev_doc_02:parse_doc_02:0",
    evidenceId: "ev_doc_02",
    quote: doc02.text,
    sourceEventIds: [doc02.ingestId, doc02.parseEventId]
  }]);
  expect(results[3]!.hits).toHaveLength(2);
  expect(results[3]!.hits.some((hit) => hit.evidenceId === "ev_doc_quarantined")).toBe(false);
  expect(derivativeReads.get(doc01.extractionHash)).toBe(1);
});

it("still retries broad 3-doc queries to k=800 after credential screening drops initial BM25 hits", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<ContentHash, Buffer>();
  const store = (buf: Buffer) => {
    const hash = sha256ContentHash(buf);
    records.set(hash, buf);
    return hash;
  };
  const credPassages = Array.from({ length: 16 }, (_, idx) => ({
    text: `Vendor configuration line ${idx} GITHUB_TOKEN=synthetic-broad-secret-${idx}`,
    locator: { kind: "text" as const, block: idx + 1, start: 0, end: 64 }
  }));
  const credSourceHash = store(Buffer.from(credPassages.map((p) => p.text).join("\n")));
  const credExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_broad_cred",
    evidenceId: "ev_broad_cred",
    sourceContentHash: credSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: credPassages.map((p) => p.text).join("\n\n"),
    passages: credPassages
  }))));
  const cleanText = "Broad multi-doc clean vendor configuration audit memo.";
  const cleanSourceHash = store(Buffer.from(cleanText));
  const cleanExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_broad_clean",
    evidenceId: "ev_broad_clean",
    sourceContentHash: cleanSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: cleanText,
    passages: [{ text: cleanText, locator: { kind: "text", block: 1, start: 0, end: cleanText.length } }]
  }))));
  const otherText = "Unrelated archival calendar summary.";
  const otherSourceHash = store(Buffer.from(otherText));
  const otherExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_broad_other",
    evidenceId: "ev_broad_other",
    sourceContentHash: otherSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: otherText,
    passages: [{ text: otherText, locator: { kind: "text", block: 1, start: 0, end: otherText.length } }]
  }))));

  for (const item of [
    { id: "ev_broad_cred", parseId: "parse_broad_cred", sourceHash: credSourceHash, extractionHash: credExtractionHash, sizeBytes: 200 },
    { id: "ev_broad_clean", parseId: "parse_broad_clean", sourceHash: cleanSourceHash, extractionHash: cleanExtractionHash, sizeBytes: Buffer.byteLength(cleanText) },
    { id: "ev_broad_other", parseId: "parse_broad_other", sourceHash: otherSourceHash, extractionHash: otherExtractionHash, sizeBytes: Buffer.byteLength(otherText) }
  ]) {
    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: item.id,
      context,
      payload: {
        evidenceId: item.id,
        source: { kind: "file", label: `${item.id}.txt` },
        contentHash: item.sourceHash,
        mediaType: "text/plain",
        sizeBytes: item.sizeBytes
      }
    });
    await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: item.parseId,
      context,
      payload: {
        sourceCollectionId: "src_broad_cred",
        importBatchId: "imp_broad_cred",
        evidenceId: item.id,
        parseJobId: item.parseId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: item.extractionHash,
        outputMediaType: extractionMediaType,
        completedAt: context.occurredAt
      }
    });
  }

  const events = await ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:broad-cred",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  const credParsedId = events.find((e) => e.type === "ingestion.parse.completed" && e.payload.evidenceId === "ev_broad_cred")!.id;
  const cleanParsedId = events.find((e) => e.type === "ingestion.parse.completed" && e.payload.evidenceId === "ev_broad_clean")!.id;
  const allRanked = [
    ...Array.from({ length: 16 }, (_, idx) => ({
      $id: String(idx + 1),
      $label: "Passage",
      $score: 9 - idx * 0.01,
      _db: db,
      stableKey: `passage:ev_broad_cred:parse_broad_cred:${idx}`,
      sourceId: "ev_broad_cred",
      evidenceId: "ev_broad_cred",
      extractionId: "parse_broad_cred",
      extractionContentHash: credExtractionHash,
      authorityId: credParsedId,
      passageIndex: idx,
      contentHash: credSourceHash,
      locator: JSON.stringify(credPassages[idx]!.locator),
      text: credPassages[idx]!.text
    })),
    {
      $id: "500",
      $label: "Passage",
      $score: 3.1,
      _db: db,
      stableKey: "passage:ev_broad_clean:parse_broad_clean:0",
      sourceId: "ev_broad_clean",
      evidenceId: "ev_broad_clean",
      extractionId: "parse_broad_clean",
      extractionContentHash: cleanExtractionHash,
      authorityId: cleanParsedId,
      passageIndex: 0,
      contentHash: cleanSourceHash,
      locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: cleanText.length }),
      text: cleanText
    }
  ];

  const requestedKs: number[] = [];
  const derivativeReads = new Map<string, number>();
  const client = {
    async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes(WATERMARK_NODE_LABEL)) return watermark as R;
      if (json.includes(investigativeProjectionLabel)) return marker as R;
      const match = json.match(/"literal":(\d+)/);
      const k = match ? Number(match[1]) : 16;
      requestedKs.push(k);
      return { passages: allRanked.slice(0, k) } as R;
    }
  };
  const results = await searchInvestigativePassagesBatch({
    client,
    databaseName: db,
    workspaceId: db,
    evidenceIds: ["ev_broad_cred", "ev_broad_clean", "ev_broad_other"],
    readEvents: async () => events,
    blobStore: { get: async (hash: ContentHash) => records.get(hash)! },
    derivativeStore: {
      get: async (hash: ContentHash) => {
        derivativeReads.set(hash, (derivativeReads.get(hash) ?? 0) + 1);
        return records.get(hash)!;
      }
    },
    authorizeLocalRead: vi.fn(),
    extractionCache: createVerifiedExtractionCache(),
    skipCredentialShapedExtractions: true
  }, [{ text: "vendor configuration", limit: 2 }]);

  expect(requestedKs).toEqual([3, 800]);
  expect(results[0]!.hits).toMatchObject([{
    passageId: "passage:ev_broad_clean:parse_broad_clean:0",
    evidenceId: "ev_broad_clean",
    quote: cleanText
  }]);
  expect(derivativeReads.get(credExtractionHash)).toBe(1);
  expect(derivativeReads.get(cleanExtractionHash)).toBe(1);
});

it("fails closed when narrow-scope canonical recovery encounters credential-shaped text without skipCredentialShapedExtractions", async () => {
  const ledger = new InMemoryEventLedger();
  const records = new Map<ContentHash, Buffer>();
  const store = (buf: Buffer) => {
    const hash = sha256ContentHash(buf);
    records.set(hash, buf);
    return hash;
  };
  const credText = "Detention vendor secret GITHUB_TOKEN=synthetic-fail-closed-token-01";
  const credSourceHash = store(Buffer.from(credText));
  const credExtractionHash = store(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: "parse_fail_closed",
    evidenceId: "ev_fail_closed",
    sourceContentHash: credSourceHash,
    extractor: localExtractorIdentity,
    format: "text",
    text: credText,
    passages: [{ text: credText, locator: { kind: "text", block: 1, start: 0, end: credText.length } }]
  }))));
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: "ev_fail_closed",
    context,
    payload: {
      evidenceId: "ev_fail_closed",
      source: { kind: "file", label: "fail-closed.txt" },
      contentHash: credSourceHash,
      mediaType: "text/plain",
      sizeBytes: Buffer.byteLength(credText)
    }
  });
  const parsed = await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: "parse_fail_closed",
    context,
    payload: {
      sourceCollectionId: "src_fc",
      importBatchId: "imp_fc",
      evidenceId: "ev_fail_closed",
      parseJobId: "parse_fail_closed",
      lane: "local",
      parser: localExtractorIdentity,
      outputHash: credExtractionHash,
      outputMediaType: extractionMediaType,
      completedAt: context.occurredAt
    }
  });
  const events = await ledger.readAll();
  const db = workspaceId;
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: db,
      stableKey: "watermark:fc",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: db,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: db,
      stableKey: investigativeProjectionKey,
      sourceId: db,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  const client = {
    async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes(WATERMARK_NODE_LABEL)) return watermark as R;
      if (json.includes(investigativeProjectionLabel)) return marker as R;
      const match = json.match(/"literal":(\d+)/);
      const k = match ? Number(match[1]) : 3;
      return {
        passages: Array.from({ length: k }, (_, idx) => ({
          $id: String(idx + 1),
          $label: "Passage",
          $score: 5 - idx * 0.01,
          _db: db,
          stableKey: `passage:ev_other:parse_other:${idx}`,
          sourceId: "ev_other",
          evidenceId: "ev_other",
          extractionId: "parse_other",
          extractionContentHash: credExtractionHash,
          authorityId: parsed.id,
          passageIndex: idx,
          contentHash: credSourceHash,
          locator: JSON.stringify({ kind: "text", block: idx + 1, start: 0, end: 15 }),
          text: `Other doc row ${idx} detention vendor`
        }))
      } as R;
    }
  };
  await expect(searchInvestigativePassagesBatch({
    client,
    databaseName: db,
    workspaceId: db,
    evidenceIds: ["ev_fail_closed"],
    readEvents: async () => events,
    blobStore: { get: async (hash: ContentHash) => records.get(hash)! },
    derivativeStore: { get: async (hash: ContentHash) => records.get(hash)! },
    authorizeLocalRead: vi.fn(),
    extractionCache: createVerifiedExtractionCache()
  }, [{ text: "detention vendor", evidenceId: "ev_fail_closed", limit: 2 }])).rejects.toThrow(/safe canonical passage/i);
});

describe.runIf(Boolean(url))("Milestone 3 on pinned Helix", () => {
  const databaseName = `ws_m3_queries_${Date.now()}`;
  const foreignDatabase = `${databaseName}_foreign`;
  const client = new HelixClient({ url: url ?? "http://127.0.0.1", env });
  const transport = new HttpHelixGraphTransport(client);
  let input: Awaited<ReturnType<typeof fixture>>;
  const authorizeLocalRead = vi.fn();
  const scope = () => ({ ...input, client, databaseName, workspaceId, readEvents: () => input.ledger.readAll(), authorizeLocalRead });
  const rebuild = async (fixtureInput = input, databaseNameOverride = databaseName) => {
    const databaseName = databaseNameOverride;
    const replay = new InMemoryHelixGraphTransport();
    const { fingerprint } = await rebuildHelixFromLedger({
      ...fixtureInput, transport: replay, databaseName, events: await fixtureInput.ledger.readAll()
    });
    await transport.dropDatabase(databaseName);
    await transport.ensureNodeTextIndex(CESTUS_PASSAGE_TEXT_INDEX);
    // Bulk-load the production writer's exact replay rows so the test spends its time on pinned-engine reads.
    let nodes = writeBatch();
    const labels = [...Object.keys(fingerprint.nodeCountsByLabel), WATERMARK_NODE_LABEL];
    const bindings = new Map<string, string>();
    let edges = writeBatch();
    for (const label of new Set(labels)) {
      for (const node of await replay.findNodesByLabel(databaseName, label)) {
        const name = `node${bindings.size}`;
        bindings.set(node.engineId!, name);
        nodes = nodes.varAs(name, g().addN(label, { ...node.properties }));
        edges = edges.varAs(name, g().nWithLabel(label).has("_db", databaseName).has("stableKey", node.stableKey));
      }
    }
    await client.executeWrite(nodes.returning(["node0"]));
    let index = 0;
    for (const label of Object.keys(fingerprint.edgeCountsByLabel)) {
      for (const edge of await replay.findEdgesByLabel(databaseName, label)) {
        edges = edges.varAs(`edge${index++}`, g().n(NodeRef.var(bindings.get(edge.fromEngineId!)!))
          .addE(label, NodeRef.var(bindings.get(edge.toEngineId!)!), { ...edge.properties }));
      }
    }
    if (index) await client.executeWrite(edges.returning(["node0"]));
  };
  const kinds = ["person", "facility", "date", "contract"] as const;

  beforeAll(async () => {
    input = await fixture();
    await rebuild();
    await transport.insertNode(foreignDatabase, "Person", "entity:foreign", {});
  });
  afterAll(async () => {
    await transport.dropDatabase(databaseName);
    await transport.dropDatabase(foreignDatabase);
  });

  it("returns exact, source-checkable hits for the three bridges and the contract extension", async () => {
    const result = await findCrossAgencyBridges(scope(), { kinds });
    const events = await input.ledger.readAll();
    expect(result.hits.map(hit => [hit.kind, hit.normalizedValue, hit.sources.length])).toEqual([
      ["contract", "ct-15", 2], ["date", "2025-03-14", 2], ["facility", "north gate", 2], ["person", "alex silva", 3]
    ]);
    for (const hit of result.hits) {
      expect(new Set(hit.sources.map(source => source.agency)).size).toBeGreaterThanOrEqual(2);
      for (const ref of hit.sources) {
        const citation = input.citations.find(item => item.evidenceId === ref.evidenceId)!;
        expect(ref).toMatchObject({ quote: citation.quote, locator: citation.locator, contentHash: citation.sourceContentHash });
        expect((await input.blobStore.get(ref.contentHash)).toString()).toContain(ref.quote);
      }
    }
    expect(result.reviews.map(review => review.signal)).toEqual(["same", "not-same", "unresolved", "unresolved", "unresolved"]);
    expect(result.hits.find(hit => hit.kind === "person")?.sources.find(source => source.evidenceId === "ev_gamma"))
      .toMatchObject({ reviewState: "proposed", boundEntityId: null });
    const accepted = result.hits.find(hit => hit.kind === "person")!.sources.find(source => source.evidenceId === "ev_alpha")!;
    const supports = events.filter(event =>
      (event.type === "knowledge.proposed" && event.payload.assertionId === accepted.assertionId) ||
      (event.type === "knowledge.reviewed" && event.payload.assertionId === accepted.assertionId && event.payload.action === "accept") ||
      (event.type === "ingestion.source.registered" && event.payload.sourceCollectionId === accepted.sourceCollectionId) ||
      (event.type === "ingestion.evidence.linked" && event.payload.sourceCollectionId === accepted.sourceCollectionId &&
        event.payload.evidenceId === accepted.evidenceId));
    expect(supports).toHaveLength(4);
    expect(accepted.sourceEventIds).toEqual(expect.arrayContaining(supports.map(event => event.id)));
    expect(result.reviews.filter(review => review.signal === "unresolved").flatMap(review => [review.left.boundEntityId, review.right.boundEntityId])).toContain(null);
    await expect(findCrossAgencyBridges(scope(), { kinds, value: "2025", limit: 1 })).resolves.toMatchObject({ hits: [] });
    await expect(findCrossAgencyBridges(scope(), { kinds, limit: 1 })).resolves.toMatchObject({ truncated: true });
  });

  it("limits accepted bridge hits after removing proposed sources", async () => {
    const original = input;
    input = await fixture({ proposedName: true });
    try {
      await rebuild();
      const query = { kinds: ["person"] as const, limit: 1 };
      expect((await findCrossAgencyBridges(scope(), query)).hits[0]?.normalizedValue).toBe("2025");
      const result = await findCrossAgencyBridges(scope(), { ...query, acceptedOnly: true });
      expect(result.hits[0]?.normalizedValue).toBe("alex silva");
      expect(result.hits[0]?.sources.map(source => source.reviewState)).toEqual(["accepted", "accepted"]);
      expect(result.truncated).toBe(false);
    } finally {
      input = original;
      await rebuild();
    }
  });

  it("continues bridge pages without repeating hits or reviews", async () => {
    const all = await findCrossAgencyBridges(scope(), { kinds });
    const hits: typeof all.hits = [];
    const reviews: typeof all.reviews = [];
    let cursor: string | undefined;
    let count = 0;
    do {
      const page = await findCrossAgencyBridges(scope(), { kinds, limit: 2, ...(cursor ? { cursor } : {}) });
      hits.push(...page.hits);
      reviews.push(...page.reviews);
      cursor = page.nextCursor;
      expect(page.truncated).toBe(cursor !== undefined);
      expect(++count).toBeLessThan(4);
    } while (cursor);
    expect(hits).toEqual(all.hits);
    expect(reviews).toEqual(all.reviews);
  });

  it("does a bounded multi-hop traversal and keeps payments, dates and unbound names out of employment", async () => {
    const start = { label: "Agency", stableKey: "agency:agency_alpha" };
    const hops = [
      { direction: "out", edge: "PRODUCED", toLabel: "Production" },
      { direction: "out", edge: "INCLUDES", toLabel: "Document" },
      { direction: "out", edge: "HAS_PASSAGE", toLabel: "Passage" }
    ] as const;
    await expect(readInvestigativeNeighborhood(scope(), { start, hops, limit: 1 })).resolves.toMatchObject({
      truncated: false, layers: [[{ label: "Production", stableKey: "production:src_alpha:imp_alpha" }],
        [{ label: "Document", stableKey: "doc:ev_alpha" }], [{ label: "Passage", stableKey: "passage:ev_alpha:parse_alpha:0" }]]
    });
    await expect(readInvestigativeNeighborhood(scope(), { start, hops: [...hops, hops[2]] })).rejects.toThrow("one to three hops");
    await expect(readInvestigativeNeighborhood(scope(), { start, hops: [{ edge: "hypothetical", direction: "out", toLabel: "Hypothesis" }] })).rejects.toThrow("accepted graph schema");
    await expect(findInvestigativeGaps(scope(), { kind: "missing-employment", limit: 1 })).resolves.toMatchObject({
      gaps: [{ label: "Person", stableKey: "entity:ent_person_alpha", evidenceId: "ev_alpha", contentHash: input.citations[0]!.sourceContentHash }], truncated: true
    });
    await expect(findInvestigativeGaps(scope(), { kind: "missing-employment" })).resolves.toMatchObject({
      gaps: [{ label: "Person", stableKey: "entity:ent_person_alpha" }, { label: "Person", stableKey: "entity:ent_person_beta" }], truncated: false
    });
    await expect(findInvestigativeGaps(scope(), { kind: "missing-grounded-date" })).resolves.toMatchObject({
      gaps: [{ stableKey: "doc:ev_gamma", evidenceId: "ev_gamma" }]
    });
    await expect(findInvestigativeGaps(scope(), { kind: "missing-place" })).resolves.toMatchObject({
      gaps: [{ stableKey: "occurrence:occ_meeting", evidenceId: "ev_beta" }]
    });
  });

  it("refuses a foreign watermark, a corrupt original and authority changes mid-read", async () => {
    await expect(findCrossAgencyBridges({ ...scope(), databaseName: "ws_unrelated" }, { kinds })).rejects.toThrow("projection");
    await expect(findCrossAgencyBridges({ ...scope(), blobStore: { get: async () => Buffer.from("other bytes") } }, { kinds })).rejects.toThrow("canonical hashes");
    let checks = 0;
    await expect(findCrossAgencyBridges({ ...scope(), authorizeLocalRead: () => {
      if (++checks === 2) throw new Error("Access revoked");
    } }, { kinds })).rejects.toThrow("Access revoked");
  });

  it("keeps exact substring and BM25 retrieval intact", async () => {
    const exact = await queryHelixPassages(client, { databaseName, terms: ["reviewed CT-15"] });
    expect(exact.hits.map(hit => hit.evidenceId)).toEqual(["ev_alpha"]);
    const bm25 = await queryHelixPassagesByBm25(client, { databaseName, query: "Roster", k: 3 });
    expect(bm25.hits.map(hit => hit.evidenceId).sort()).toEqual(["ev_alpha", "ev_beta", "ev_gamma"]);
  });

  it("rebuilds the same source hits without relying on server-assigned IDs", async () => {
    const before = await findCrossAgencyBridges(scope(), { kinds });
    await rebuild();
    expect(await findCrossAgencyBridges(scope(), { kinds })).toEqual(before);
  });

  it("indexes both dated sources for a shared occurrence without replacing the chosen occurrence details", async () => {
    const original = input;
    input = await fixture({ factDates: false });
    try {
      for (const [index, citation] of input.citations.slice(0, 2).entries()) {
        const assertionId = `as_shared_${index}`;
        const proposed = await input.ledger.append({
          type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
          payload: { assertionId, workspaceId, schemaId: "investigation.fixture", evidence: [citation], provenance: { kind: "manual" },
            kind: "occurrence", predicate: "meeting", value: { type: "string", value: "Shared meeting" }, occurrenceId: "occ_shared",
            occurredTime: { start: "2025-03-14", uncertain: false,
              ...(index === 1 ? { startNormalization: { method: "written-date.v1", sourceExpression: "March 14, 2025", citationIndex: 0 } } : {}) } }
        });
        await input.ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
          payload: { assertionId, proposalEventId: proposed.id, action: "accept", rationale: "Synthetic review", decisionId: `accept_${assertionId}` } });
      }
      await rebuild();
      const dates = await findCrossAgencyBridges(scope(), { kinds: ["date"], value: "2025-03-14" });
      expect(dates.hits[0]?.sources.map(source => source.evidenceId).sort()).toEqual(["ev_alpha", "ev_beta"]);
      await expect(findInvestigativeGaps(scope(), { kind: "missing-grounded-date" })).resolves.toMatchObject({ gaps: [{ evidenceId: "ev_gamma" }] });
      const datesOnOccurrence = await readInvestigativeNeighborhood(scope(), {
        start: { label: "Occurrence", stableKey: "occurrence:occ_shared" },
        hops: [{ edge: "HAS_DATE", direction: "out", toLabel: "Date" }]
      });
      expect(datesOnOccurrence.layers).toMatchObject([[{ label: "Date", stableKey: "date:as_shared_1:occurred-start" }]]);
    } finally {
      input = original;
      await rebuild();
    }
  });

  it("credits each agency that produced the same canonical evidence without repeating a producer", async () => {
    const original = input;
    input = await fixture();
    try {
      const citation = input.citations[0]!;
      for (const suffix of ["copy", "repeat"]) {
        await input.ledger.append({ type: "ingestion.evidence.linked", version: 1, streamId: `imp_${suffix}`, context,
          payload: { sourceCollectionId: "src_beta", importBatchId: `imp_${suffix}`, evidenceId: citation.evidenceId,
            producer: { agencyId: "agency_beta", name: "South Agency" },
            contentHash: citation.sourceContentHash, occurrenceIds: [`occ_${suffix}`] } });
      }
      await rebuild();
      const result = await findCrossAgencyBridges(scope(), { kinds: ["person"], value: "Quinn Doe" });
      expect(result.hits[0]?.sources.map(({ agency, evidenceId, contentHash }) => [agency, evidenceId, contentHash]).sort())
        .toEqual([["North Agency", citation.evidenceId, citation.sourceContentHash], ["South Agency", citation.evidenceId, citation.sourceContentHash]]);
      expect(result.reviews).toEqual([]);
    } finally {
      input = original;
      await rebuild();
    }
  });

  it("does not count an alias collection or an unknown legacy producer as another agency", async () => {
    const original = input;
    input = await fixture();
    try {
      const citation = input.citations[0]!;
      const known = { agencyId: "agency_alpha", name: "North Agency" };
      for (const [suffix, producer] of [["archive", known], ["legacy", undefined]] as const) {
        const sourceCollectionId = `src_${suffix}`;
        const identity = producer === undefined ? {} : { producer };
        await input.ledger.append({ type: "ingestion.source.registered", version: 1, streamId: sourceCollectionId, context,
          payload: { ...identity, sourceCollectionId, label: `North Agency ${suffix}`, mode: "read-only",
            adapter: { name: "local-filesystem", version: "1.0.0" }, rootUri: `file:///synthetic/${suffix}`, workspaceUri: "file:///synthetic" } });
        await input.ledger.append({ type: "ingestion.evidence.linked", version: 1, streamId: `imp_${suffix}`, context,
          payload: { ...identity, sourceCollectionId, importBatchId: `imp_${suffix}`, evidenceId: citation.evidenceId,
            contentHash: citation.sourceContentHash, occurrenceIds: [`occ_${suffix}`] } });
      }
      await rebuild();
      await expect(findCrossAgencyBridges(scope(), { kinds: ["person"], value: "Quinn Doe" }))
        .resolves.toMatchObject({ hits: [], reviews: [] });
      await expect(readInvestigativeNeighborhood(scope(), {
        start: { label: "Agency", stableKey: "agency:agency_alpha" },
        hops: [{ edge: "PRODUCED", direction: "out", toLabel: "Production" }]
      })).resolves.toMatchObject({ layers: [[
        { stableKey: "production:src_alpha:imp_alpha" }, { stableKey: "production:src_archive:imp_archive" }
      ]] });
    } finally {
      input = original;
      await rebuild();
    }
  });

  it("ranks each distinct mention pair once without losing corroborating citations", async () => {
    const original = input;
    input = await fixture({ duplicatePersonCitation: true });
    try {
      await rebuild();
      const result = await findCrossAgencyBridges(scope(), { kinds: ["person"], value: "Alex Silva", limit: 3 });
      expect(result.hits[0]?.sources).toHaveLength(4);
      expect(result.reviews.map(({ left, right }) => [left.mentionId, right.mentionId].sort().join("/")).sort()).toEqual([
        "mention_alpha/mention_beta", "mention_alpha/mention_gamma", "mention_beta/mention_gamma"
      ]);
      expect(result.truncated).toBe(false);
    } finally {
      input = original;
      await rebuild();
    }
  });

  it("bounds a bridge whose citation expands beyond 200 sources with explicit omission metadata instead of throwing", async () => {
    const input = await fixture();
    const budgetDatabase = `${databaseName}_budget`;
    try {
      const citation = input.citations[0]!;
      for (let index = 0; index < 200; index += 1) {
        const sourceCollectionId = `src_extra_${index}`;
        const producer = { agencyId: `agency_extra_${index}`, name: `Agency ${index}` };
        await input.ledger.append({ type: "ingestion.source.registered", version: 1, streamId: sourceCollectionId, context,
          payload: { sourceCollectionId, label: `Agency ${index}`, producer, mode: "read-only",
            adapter: { name: "local-filesystem", version: "1.0.0" }, rootUri: `file:///synthetic/extra_${index}`, workspaceUri: "file:///synthetic" } });
        await input.ledger.append({ type: "ingestion.evidence.linked", version: 1, streamId: `imp_extra_${index}`, context,
          payload: { sourceCollectionId, importBatchId: `imp_extra_${index}`, evidenceId: citation.evidenceId, producer,
            contentHash: citation.sourceContentHash, occurrenceIds: [`occ_extra_${index}`] } });
      }
      await rebuild(input, budgetDatabase);
      const bounded = await findCrossAgencyBridges({
        ...scope(), ...input, databaseName: budgetDatabase, readEvents: () => input.ledger.readAll()
      }, { kinds: ["person"], value: "Quinn Doe" });
      expect(bounded.hits).toHaveLength(1);
      expect(bounded.hits[0]!.sources).toHaveLength(200);
      expect(bounded.truncated).toBe(true);
      expect(bounded.omittedSourceCount).toBeGreaterThan(0);
    } finally {
      await transport.dropDatabase(budgetDatabase);
    }
  });

  it("filters retired name rows before applying the source budget", async () => {
    const original = input;
    input = await fixture();
    try {
      const citation = input.citations[0]!;
      for (let index = 0; index < 201; index += 1) {
        const assertionId = `as_retired_${index}`;
        const proposed = await input.ledger.append({
          type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
          payload: { assertionId, workspaceId, schemaId: "investigation.fixture", evidence: [citation], provenance: { kind: "manual" },
            kind: "entity", predicate: "name", entityType: "person", mentionId: `mention_retired_${index}`,
            value: { type: "string", value: "Alex Silva" } }
        });
        for (const action of index === 0 ? ["accept", "withdraw"] as const : ["reject"] as const) {
          await input.ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
            payload: { assertionId, proposalEventId: proposed.id, action, rationale: "Synthetic review", decisionId: `${action}_${assertionId}` } });
        }
      }
      await rebuild();
      const result = await findCrossAgencyBridges(scope(), { kinds: ["person"], value: "Alex Silva" });
      expect(result.hits[0]?.sources.map(source => source.assertionId).sort()).toEqual(["as_alpha_name", "as_beta_name", "as_gamma_name"]);
    } finally {
      input = original;
      await rebuild();
    }
  });

  it("refuses stale reads and excludes quarantined and tombstoned originals after rebuild", async () => {
    await input.ledger.append({ type: "evidence.quarantined", version: 1, streamId: "ev_beta", context,
      payload: { evidenceId: "ev_beta", quarantineId: "quarantine_beta", quarantinedBy: actor.id, reason: "Synthetic quarantine", lockLevel: "all" } });
    await input.ledger.append({ type: "evidence.tombstoned", version: 1, streamId: "ev_gamma", context,
      payload: { evidenceId: "ev_gamma", tombstoneId: "tombstone_gamma", tombstonedBy: actor.id, reason: "Synthetic tombstone" } });
    await expect(findCrossAgencyBridges(scope(), { kinds })).rejects.toThrow("HELIX_PROJECTION_LAG");
    await rebuild();
    await expect(findCrossAgencyBridges(scope(), { kinds })).resolves.toMatchObject({ hits: [], reviews: [] });
    await expect(findInvestigativeGaps(scope(), { kind: "missing-grounded-date" })).resolves.toMatchObject({ gaps: [] });
    expect((await queryHelixPassagesByBm25(client, { databaseName, query: "Roster", k: 3 })).hits.map(hit => hit.evidenceId)).toEqual(["ev_alpha"]);
  });
});
