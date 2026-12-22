import { describe, expect, it, vi } from "vitest";
import {
  HELIX_MAX_FILTER_POINT_READS,
  sha256ContentHash,
  WATERMARK_NODE_LABEL,
  type ContentHash,
  type HelixClient
} from "../../helix-contrib/src/index.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionArtifactSchema, extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import { investigativeBridgeLabel, investigativeProjectionKey, investigativeProjectionLabel, normalizeBridgeValue } from "../src/helix-bridge.js";
import {
  compareInvestigativeTabularSnapshots,
  findCrossAgencyBridges,
  findInvestigativeGaps,
  readInvestigativeNeighborhood,
  searchInvestigativePassagesBatch
} from "../src/helix-investigation.js";
import { ledgerWatermarkFromEvents } from "../src/helix-watermark.js";
import { investigationVocabulary } from "../src/knowledge-contracts.js";

const actor = { id: "actor_c6a_test", kind: "human" as const, label: "Synthetic Reviewer" };
const context = {
  actor,
  occurredAt: "2026-04-01T12:00:00.000Z",
  correlationId: "corr_c6a_scale_caps",
  coreVersion: "0.1.0",
  packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
};

function makeBlobStores() {
  const records = new Map<ContentHash, Buffer>();
  const put = (content: string | Buffer): ContentHash => {
    const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const hash = sha256ContentHash(buffer);
    records.set(hash, buffer);
    return hash;
  };
  const get = async (hash: ContentHash): Promise<Buffer> => {
    const bytes = records.get(hash);
    if (!bytes) throw new Error(`Missing blob ${hash}`);
    return Buffer.from(bytes);
  };
  return { put, blobStore: { get }, derivativeStore: { get }, records };
}

function makeWatermarkAndMarker(workspaceId: string, events: Awaited<ReturnType<InMemoryEventLedger["readAll"]>>) {
  const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
  const watermark = {
    nodes: [{
      $label: WATERMARK_NODE_LABEL,
      _db: workspaceId,
      stableKey: "watermark:c6a",
      revision,
      lastAuthorityId: lastEventId,
      logDigest,
      sourceId: workspaceId,
      sourceEventId: lastEventId,
      authorityId: lastEventId
    }]
  };
  const marker = {
    marker: [{
      $label: investigativeProjectionLabel,
      _db: workspaceId,
      stableKey: investigativeProjectionKey,
      sourceId: workspaceId,
      authorityId: events[0]!.id,
      sourceEventId: events[0]!.id
    }]
  };
  return { watermark, marker };
}

function maxIsInSize(queryJson: string): number {
  const parsed = JSON.parse(queryJson) as unknown;
  let maxLen = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node !== null && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      if (rec.is_in !== null && typeof rec.is_in === "object") {
        const isIn = rec.is_in as { values?: { constant?: { string_array?: unknown[] } } };
        const arr = isIn.values?.constant?.string_array;
        if (Array.isArray(arr)) maxLen = Math.max(maxLen, arr.length);
      }
      for (const value of Object.values(rec)) walk(value);
    }
  };
  walk(parsed);
  return maxLen;
}

describe("Phase 1 C6a ontology scale caps", () => {
  it("handles 300 evidence IDs without throwing and chunks Predicate.isIn batches <= HELIX_MAX_FILTER_POINT_READS", async () => {
    const workspaceId = "ws_c6a_300_docs";
    const ledger = new InMemoryEventLedger();
    const { put, blobStore, derivativeStore } = makeBlobStores();
    const evidenceIds: string[] = [];
    const docMetadata = new Map<string, {
      contentHash: ContentHash;
      extractionId: string;
      extractionHash: ContentHash;
      ingestedEventId: string;
      parseEventId: string;
    }>();

    for (let index = 0; index < 300; index += 1) {
      const evidenceId = `ev_doc_${String(index).padStart(3, "0")}`;
      const extractionId = `parse_doc_${String(index).padStart(3, "0")}`;
      const text = `Synthetic memo ${index} referencing contract CT-9000.`;
      const contentHash = put(text);
      const extractionHash = put(JSON.stringify(extractionArtifactSchema.parse({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text,
        passages: [{
          text,
          locator: { kind: "text", block: 1, start: 0, end: text.length }
        }]
      })));
      const ingested = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: evidenceId,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.txt` },
          contentHash,
          mediaType: "text/plain",
          sizeBytes: Buffer.byteLength(text, "utf8")
        }
      });
      const parsed = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context,
        payload: {
          sourceCollectionId: "src_bulk",
          importBatchId: "imp_bulk",
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: extractionHash,
          outputMediaType: extractionMediaType,
          completedAt: context.occurredAt
        }
      });
      evidenceIds.push(evidenceId);
      docMetadata.set(evidenceId, {
        contentHash,
        extractionId,
        extractionHash,
        ingestedEventId: ingested.id,
        parseEventId: parsed.id
      });
    }

    const events = await ledger.readAll();
    const { watermark, marker } = makeWatermarkAndMarker(workspaceId, events);
    const observedMaxIsIn: number[] = [];

    const targetMeta = docMetadata.get("ev_doc_299")!;
    const executePassageRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const json = batch.toQueryJson();
      observedMaxIsIn.push(maxIsInSize(json));
      const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      return {
        passages: [{
          $label: "Passage",
          _db: workspaceId,
          stableKey: `passage:ev_doc_299:${targetMeta.extractionId}:0`,
          evidenceId: "ev_doc_299",
          sourceId: "ev_doc_299",
          contentHash: targetMeta.contentHash,
          extractionId: targetMeta.extractionId,
          extractionContentHash: targetMeta.extractionHash,
          authorityId: targetMeta.parseEventId,
          passageIndex: 0,
          locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: "Synthetic memo 299 referencing contract CT-9000.".length }),
          text: "Synthetic memo 299 referencing contract CT-9000.",
          $score: 9.5
        }]
      };
    });

    const passageScope = {
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      authorizeLocalRead: () => {},
      client: { executeRead: executePassageRead as HelixClient["executeRead"] },
      blobStore,
      derivativeStore,
      evidenceIds
    };

    const passageResults = await searchInvestigativePassagesBatch(passageScope, [
      { text: "CT-9000", limit: 5 }
    ]);
    expect(passageResults[0]!.hits).toHaveLength(1);
    expect(passageResults[0]!.hits[0]!.evidenceId).toBe("ev_doc_299");

    const gapChunkCalls: number[] = [];
    let gapChunkIndex = 0;
    const executeGapRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const json = batch.toQueryJson();
      const isInLen = maxIsInSize(json);
      observedMaxIsIn.push(isInLen);
      const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      gapChunkCalls.push(isInLen);
      const chunkStart = gapChunkIndex === 0 ? 0 : 256;
      const chunkEnd = gapChunkIndex === 0 ? 150 : 265;
      gapChunkIndex += 1;
      const rows = evidenceIds.slice(chunkStart, chunkEnd).map((evidenceId) => {
        const meta = docMetadata.get(evidenceId)!;
        return {
          $label: "Document",
          _db: workspaceId,
          stableKey: `doc:${evidenceId}`,
          evidenceId,
          sourceId: evidenceId,
          contentHash: meta.contentHash,
          authorityId: meta.ingestedEventId
        };
      });
      return { gaps: rows };
    });

    const gapResult = await findInvestigativeGaps({
      ...passageScope,
      client: { executeRead: executeGapRead as HelixClient["executeRead"] }
    }, { kind: "missing-grounded-date", limit: 10 });

    expect(gapChunkCalls).toEqual([256, 44]);
    expect(gapResult.gaps).toHaveLength(10);
    expect(gapResult.totalCount).toBe(159);
    expect(gapResult.omittedCount).toBe(149);
    expect(gapResult.truncated).toBe(true);
    expect(gapResult.nextCursor).toBeDefined();

    const neighborhoodCalls: number[] = [];
    const executeNeighborhoodRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const json = batch.toQueryJson();
      const isInLen = maxIsInSize(json);
      observedMaxIsIn.push(isInLen);
      const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      if (returns.includes("seed")) {
        return {
          seed: [{
            $label: "Document",
            _db: workspaceId,
            stableKey: "doc:ev_doc_299",
            sourceId: "ev_doc_299",
            evidenceId: "ev_doc_299",
            contentHash: targetMeta.contentHash,
            authorityId: targetMeta.ingestedEventId
          }]
        };
      }
      neighborhoodCalls.push(isInLen);
      if (isInLen === 44) {
        return {
          hop: [{
            $label: "Passage",
            _db: workspaceId,
            stableKey: `passage:ev_doc_299:${targetMeta.extractionId}:0`,
            sourceId: "ev_doc_299",
            evidenceId: "ev_doc_299",
            contentHash: targetMeta.contentHash,
            extractionId: targetMeta.extractionId,
            extractionContentHash: targetMeta.extractionHash,
            authorityId: targetMeta.parseEventId,
            sourceEventId: targetMeta.parseEventId,
            passageIndex: 0,
            locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: "Synthetic memo 299 referencing contract CT-9000.".length })
          }]
        };
      }
      return { hop: [] };
    });

    const neighborhood = await readInvestigativeNeighborhood({
      ...passageScope,
      client: { executeRead: executeNeighborhoodRead as HelixClient["executeRead"] }
    }, {
      start: { label: "Document", stableKey: "doc:ev_doc_299" },
      hops: [{ direction: "out", edge: "HAS_PASSAGE", toLabel: "Passage" }],
      limit: 5
    });

    expect(neighborhoodCalls).toEqual([256, 44]);
    expect(neighborhood.layers[0]).toHaveLength(1);
    expect(neighborhood.layers[0]![0]!.citation.evidenceId).toBe("ev_doc_299");
    expect(Math.max(...observedMaxIsIn)).toBeLessThanOrEqual(HELIX_MAX_FILTER_POINT_READS);
  });

  it("paginates >200 cross-agency bridge rows with exact totalCount and omittedCount instead of throwing", async () => {
    const workspaceId = "ws_c6a_bridges_gt200";
    const ledger = new InMemoryEventLedger();
    const { put, blobStore, derivativeStore } = makeBlobStores();

    await ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    const bridgeCount = 220;
    const names = Array.from({ length: bridgeCount }, (_, i) => `Person_${String(i).padStart(3, "0")} Doe`);
    const makeDoc = async (evidenceId: string, agencyId: string, agencyName: string) => {
      const passages = names.map((name, i) => ({
        text: `Entry ${i}: ${name} appears on roster.`,
        locator: { kind: "text" as const, block: i + 1, start: 0, end: `Entry ${i}: ${name} appears on roster.`.length }
      }));
      const fullText = passages.map((p) => p.text).join("\n");
      const contentHash = put(fullText);
      const extractionId = `parse_${evidenceId}`;
      const extractionHash = put(JSON.stringify(extractionArtifactSchema.parse({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text: fullText,
        passages
      })));
      const ingested = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: evidenceId,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.txt` },
          contentHash,
          mediaType: "text/plain",
          sizeBytes: Buffer.byteLength(fullText, "utf8")
        }
      });
      const sourceCollectionId = `src_${agencyId}`;
      const producer = { agencyId, name: agencyName };
      await ledger.append({
        type: "ingestion.source.registered",
        version: 1,
        streamId: sourceCollectionId,
        context,
        payload: {
          sourceCollectionId,
          label: agencyName,
          producer,
          mode: "read-only",
          adapter: { name: "local-filesystem", version: "1.0.0" },
          rootUri: `file:///synthetic/${agencyId}`,
          workspaceUri: "file:///synthetic"
        }
      });
      await ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `imp_${agencyId}`,
        context,
        payload: {
          sourceCollectionId,
          importBatchId: `imp_${agencyId}`,
          evidenceId,
          producer,
          contentHash,
          occurrenceIds: [`occ_${agencyId}`]
        }
      });
      const parsed = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context,
        payload: {
          sourceCollectionId,
          importBatchId: `imp_${agencyId}`,
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: extractionHash,
          outputMediaType: extractionMediaType,
          completedAt: context.occurredAt
        }
      });
      return { evidenceId, contentHash, extractionId, extractionHash, ingestedId: ingested.id, parsedId: parsed.id, passages };
    };

    const docA = await makeDoc("ev_agency_a", "agency_a", "North Agency");
    const docB = await makeDoc("ev_agency_b", "agency_b", "South Agency");

    const allBridgeNodes: Array<Record<string, unknown>> = [];
    for (let i = 0; i < bridgeCount; i += 1) {
      const name = names[i]!;
      for (const [tag, doc] of [["a", docA], ["b", docB]] as const) {
        const assertionId = `as_${tag}_${String(i).padStart(3, "0")}`;
        const citation = {
          workspaceId,
          evidenceId: doc.evidenceId,
          extractionId: doc.extractionId,
          sourceContentHash: doc.contentHash,
          extractionContentHash: doc.extractionHash,
          passageIndex: i,
          locator: doc.passages[i]!.locator,
          quote: doc.passages[i]!.text,
          provenanceEventIds: [doc.ingestedId, doc.parsedId]
        };
        const proposed = await ledger.append({
          type: "knowledge.proposed",
          version: 2,
          streamId: "knowledge",
          context,
          payload: {
            assertionId,
            workspaceId,
            schemaId: investigationVocabulary.schemaId,
            kind: "entity",
            predicate: "name",
            entityType: "person",
            mentionId: `mention_${tag}_${i}`,
            value: { type: "string", value: name },
            evidence: [citation],
            provenance: { kind: "manual" }
          }
        });
        await ledger.append({
          type: "knowledge.reviewed",
          version: 2,
          streamId: "knowledge",
          context,
          payload: {
            assertionId,
            proposalEventId: proposed.id,
            action: "accept",
            rationale: "Verified synthetic name",
            decisionId: `dec_${assertionId}`
          }
        });
        allBridgeNodes.push({
          $label: investigativeBridgeLabel,
          _db: workspaceId,
          stableKey: `bridge:${proposed.id}:name:0`,
          authorityId: proposed.id,
          assertionId,
          role: "name",
          citationIndex: 0,
          kind: "person",
          normalizedValue: normalizeBridgeValue("person", name),
          evidenceId: doc.evidenceId,
          sourceId: doc.evidenceId,
          contentHash: doc.contentHash,
          quoteHash: sha256ContentHash(citation.quote),
          locator: JSON.stringify(citation.locator)
        });
      }
    }

    allBridgeNodes.sort((left, right) => String(left.stableKey).localeCompare(String(right.stableKey)));
    const events = await ledger.readAll();
    const { watermark, marker } = makeWatermarkAndMarker(workspaceId, events);

    const extractIsInAuthorities = (queryJson: string): Set<string> => {
      const parsed = JSON.parse(queryJson) as unknown;
      const values = new Set<string>();
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (node !== null && typeof node === "object") {
          const rec = node as Record<string, unknown>;
          if (rec.is_in !== null && typeof rec.is_in === "object") {
            const isIn = rec.is_in as { value?: { property?: string }; values?: { constant?: { string_array?: unknown[] } } };
            if (isIn.value?.property === "authorityId" && Array.isArray(isIn.values?.constant?.string_array)) {
              for (const v of isIn.values.constant.string_array) if (typeof v === "string") values.add(v);
            }
          }
          for (const v of Object.values(rec)) walk(v);
        }
      };
      walk(parsed);
      return values;
    };
    const extractAfterStableKey = (queryJson: string): string | undefined => {
      const parsed = JSON.parse(queryJson) as unknown;
      let found: string | undefined;
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (node !== null && typeof node === "object") {
          const rec = node as Record<string, unknown>;
          if (rec.gt !== null && typeof rec.gt === "object") {
            const gt = rec.gt as { left?: { property?: string }; right?: { constant?: { string?: string } } };
            if (gt.left?.property === "stableKey" && typeof gt.right?.constant?.string === "string") {
              found = gt.right.constant.string;
            }
          }
          for (const v of Object.values(rec)) walk(v);
        }
      };
      walk(parsed);
      return found;
    };

    let maxAuthorityChunk = 0;
    const executeRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const json = batch.toQueryJson();
      const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      const auths = extractIsInAuthorities(json);
      maxAuthorityChunk = Math.max(maxAuthorityChunk, auths.size);
      const after = extractAfterStableKey(json);
      const matching = allBridgeNodes
        .filter((row) => auths.has(String(row.authorityId)) && (after === undefined || String(row.stableKey) > after))
        .slice(0, HELIX_MAX_FILTER_POINT_READS);
      return { bridges: matching };
    });

    const scope = {
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      authorizeLocalRead: () => {},
      client: { executeRead: executeRead as HelixClient["executeRead"] },
      blobStore,
      derivativeStore,
      evidenceIds: [docA.evidenceId, docB.evidenceId]
    };

    const page1 = await findCrossAgencyBridges(scope, { kinds: ["person"], limit: 15, acceptedOnly: true });
    expect(maxAuthorityChunk).toBeLessThanOrEqual(HELIX_MAX_FILTER_POINT_READS);
    expect(page1.hits).toHaveLength(15);
    expect(page1.totalCount).toBe(bridgeCount);
    expect(page1.omittedCount).toBe(bridgeCount - 15);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await findCrossAgencyBridges(scope, {
      kinds: ["person"],
      limit: 15,
      acceptedOnly: true,
      ...(page1.nextCursor === undefined ? {} : { cursor: page1.nextCursor })
    });
    expect(page2.hits).toHaveLength(15);
    expect(page2.hits[0]!.normalizedValue).not.toBe(page1.hits[0]!.normalizedValue);
    expect(page2.totalCount).toBe(bridgeCount);
  });

  it("paginates >200 county-na-blindspots rows without silent 200-row truncation and reports exact omission counts", async () => {
    const workspaceId = "ws_c6a_county_blindspots";
    const ledger = new InMemoryEventLedger();
    const { put, blobStore, derivativeStore } = makeBlobStores();
    const evidenceId = "ev_county_large";
    const extractionId = "parse_county_large";
    const headers = ["id", "county"];
    const totalRows = 300;
    const passages = Array.from({ length: totalRows }, (_, index) => {
      const county = index >= 210 && index < 270 ? "N/A" : `County_${index}`;
      return {
        text: `id: ${index + 1}\ncounty: ${county}`,
        locator: {
          kind: "csv" as const,
          sheet: "roster.csv",
          headerRow: 1,
          columnStart: 1,
          columnEnd: 2,
          headers,
          row: index + 2,
          omittedColumns: [],
          cells: [
            { column: 1, header: "id", value: String(index + 1) },
            { column: 2, header: "county", value: county }
          ]
        }
      };
    });
    const csvBytes = ["id,county", ...passages.map((p, i) => `${i + 1},${p.locator.cells[1]!.value}`)].join("\n");
    const contentHash = put(csvBytes);
    const extractionHash = put(JSON.stringify(extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId,
      sourceContentHash: contentHash,
      extractor: localExtractorIdentity,
      format: "csv",
      text: passages.map((p) => p.text).join("\n\n"),
      passages
    })));
    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: evidenceId,
      context,
      payload: {
        evidenceId,
        source: { kind: "file", label: "roster.csv" },
        contentHash,
        mediaType: "text/csv",
        sizeBytes: Buffer.byteLength(csvBytes, "utf8")
      }
    });
    const completed = await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context,
      payload: {
        sourceCollectionId: "src_county",
        importBatchId: "imp_county",
        evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: extractionHash,
        outputMediaType: extractionMediaType,
        completedAt: context.occurredAt
      }
    });
    const events = await ledger.readAll();
    const { watermark, marker } = makeWatermarkAndMarker(workspaceId, events);

    const allPassageRows = passages.map((passage, index) => ({
      $label: "Passage",
      _db: workspaceId,
      stableKey: `passage:${evidenceId}:${extractionId}:${index}`,
      sourceId: evidenceId,
      evidenceId,
      contentHash,
      extractionId,
      extractionContentHash: extractionHash,
      authorityId: completed.id,
      sourceEventId: completed.id,
      passageIndex: index,
      locatorKind: "csv",
      locator: JSON.stringify(passage.locator)
    })).sort((left, right) => left.stableKey < right.stableKey ? -1 : left.stableKey > right.stableKey ? 1 : 0);

    let pageReads = 0;
    const executeRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const json = batch.toQueryJson();
      const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      pageReads += 1;
      const start = (pageReads - 1) * HELIX_MAX_FILTER_POINT_READS;
      return { documentaryGaps: allPassageRows.slice(start, start + HELIX_MAX_FILTER_POINT_READS) };
    });

    const result = await findInvestigativeGaps({
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      authorizeLocalRead: () => {},
      client: { executeRead: executeRead as HelixClient["executeRead"] },
      blobStore,
      derivativeStore,
      evidenceIds: [evidenceId]
    }, { kind: "county-na-blindspots", limit: 10 });

    expect(pageReads).toBe(2);
    expect(result.gaps).toHaveLength(10);
    expect(result.totalCount).toBe(60);
    expect(result.omittedCount).toBe(50);
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBeDefined();
  });

  it("paginates >200 producers in roster-agency-without-production without throwing", async () => {
    const workspaceId = "ws_c6a_roster_producers";
    const ledger = new InMemoryEventLedger();
    const { put, blobStore, derivativeStore } = makeBlobStores();

    await ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    const producerNodes: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 270; i += 1) {
      const agencyId = `agency_prod_${String(i).padStart(3, "0")}`;
      const name = `Produced Agency ${i}`;
      const reg = await ledger.append({
        type: "ingestion.source.registered",
        version: 1,
        streamId: `src_${agencyId}`,
        context,
        payload: {
          sourceCollectionId: `src_${agencyId}`,
          label: name,
          producer: { agencyId, name },
          mode: "read-only",
          adapter: { name: "local-filesystem", version: "1.0.0" },
          rootUri: `file:///synthetic/${agencyId}`,
          workspaceUri: "file:///synthetic"
        }
      });
      producerNodes.push({
        $label: "Agency",
        _db: workspaceId,
        stableKey: `agency:${agencyId}`,
        sourceId: agencyId,
        authorityId: reg.id,
        sourceEventId: reg.id,
        producerAgencyId: agencyId,
        name,
        role: "producer"
      });
    }
    producerNodes.sort((left, right) => String(left.stableKey) < String(right.stableKey) ? -1 : 1);

    const evidenceId = "ev_roster_agencies";
    const extractionId = "parse_roster_agencies";
    const headers = ["id", "agency"];
    const rosterPassages = [0, 1].map((index) => {
      const agencyName = index === 0 ? "Produced Agency 0" : "Missing Agency 999";
      return {
        text: `id: ${index + 1}\nagency: ${agencyName}`,
        locator: {
          kind: "csv" as const,
          sheet: "agencies.csv",
          headerRow: 1,
          columnStart: 1,
          columnEnd: 2,
          headers,
          row: index + 2,
          omittedColumns: [],
          cells: [
            { column: 1, header: "id", value: String(index + 1) },
            { column: 2, header: "agency", value: agencyName }
          ]
        }
      };
    });
    const csvBytes = "id,agency\n1,Produced Agency 0\n2,Missing Agency 999";
    const contentHash = put(csvBytes);
    const extractionHash = put(JSON.stringify(extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId,
      sourceContentHash: contentHash,
      extractor: localExtractorIdentity,
      format: "csv",
      text: rosterPassages.map((p) => p.text).join("\n"),
      passages: rosterPassages
    })));
    const ingested = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: evidenceId,
      context,
      payload: {
        evidenceId,
        source: { kind: "file", label: "agencies.csv" },
        contentHash,
        mediaType: "text/csv",
        sizeBytes: Buffer.byteLength(csvBytes, "utf8")
      }
    });
    const parsed = await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context,
      payload: {
        sourceCollectionId: "src_agency_prod_000",
        importBatchId: "imp_roster",
        evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: extractionHash,
        outputMediaType: extractionMediaType,
        completedAt: context.occurredAt
      }
    });

    const candidateNodes: Array<Record<string, unknown>> = [];
    for (const [idx, [entityId, name]] of ([
      ["ent_produced_0", "Produced Agency 0"],
      ["ent_missing_999", "Missing Agency 999"]
    ] as const).entries()) {
      const assertionId = `as_roster_agency_${idx}`;
      const mentionId = `mention_roster_agency_${idx}`;
      const proposed = await ledger.append({
        type: "knowledge.proposed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId,
          workspaceId,
          schemaId: investigationVocabulary.schemaId,
          kind: "entity",
          predicate: "name",
          entityType: "agency",
          mentionId,
          value: { type: "string", value: name },
          evidence: [{
            workspaceId,
            evidenceId,
            extractionId,
            sourceContentHash: contentHash,
            extractionContentHash: extractionHash,
            passageIndex: idx,
            locator: rosterPassages[idx]!.locator,
            quote: rosterPassages[idx]!.text,
            provenanceEventIds: [ingested.id, parsed.id]
          }],
          provenance: { kind: "manual" }
        }
      });
      await ledger.append({
        type: "knowledge.mention.bound",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          mentionId,
          assertionId,
          entityId,
          entityType: "agency",
          label: name,
          previousEntityId: null,
          decisionId: `bind_${assertionId}`,
          rationale: "Verified roster agency"
        }
      });
      const accepted = await ledger.append({
        type: "knowledge.reviewed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId,
          proposalEventId: proposed.id,
          action: "accept",
          rationale: "Verified roster agency",
          decisionId: `dec_${assertionId}`
        }
      });
      candidateNodes.push({
        $label: "Agency",
        _db: workspaceId,
        stableKey: `entity:${entityId}`,
        entityId,
        entityType: "agency",
        canonicalLabel: name,
        reviewState: "accepted",
        sourceId: evidenceId,
        evidenceId,
        contentHash,
        authorityId: accepted.id,
        sourceEventId: accepted.id
      });
    }

    const events = await ledger.readAll();
    const { watermark, marker } = makeWatermarkAndMarker(workspaceId, events);
    let producerPage = 0;
    const executeRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const { query } = JSON.parse(batch.toQueryJson()) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      if (returns.includes("documentaryGaps") && returns.includes("producers")) {
        producerPage = 1;
        return {
          documentaryGaps: candidateNodes,
          producers: producerNodes.slice(0, HELIX_MAX_FILTER_POINT_READS)
        };
      }
      if (returns.includes("producers")) {
        const start = producerPage * HELIX_MAX_FILTER_POINT_READS;
        producerPage += 1;
        return { producers: producerNodes.slice(start, start + HELIX_MAX_FILTER_POINT_READS) };
      }
      return { documentaryGaps: [] };
    });

    const result = await findInvestigativeGaps({
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      authorizeLocalRead: () => {},
      client: { executeRead: executeRead as HelixClient["executeRead"] },
      blobStore,
      derivativeStore,
      evidenceIds: [evidenceId]
    }, { kind: "roster-agency-without-production", limit: 10 });

    expect(producerPage).toBe(2);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]!.stableKey).toBe("entity:ent_missing_999");
    expect(result.totalCount).toBe(1);
    expect(result.omittedCount).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("compares >10,000-row workbooks via streaming key-indexed diff without skipping and supports bounded sampling above ceiling", async () => {
    const workspaceId = "ws_c6a_workbook_gt10k";
    const ledger = new InMemoryEventLedger();
    const { put, blobStore, derivativeStore } = makeBlobStores();
    const headers = ["id", "county"];

    const buildWorkbook = async (evidenceId: string, extractionId: string, rowCount: number, mutateRow?: number, extraRows = 0) => {
      const passages = Array.from({ length: rowCount + extraRows }, (_, index) => {
        const id = String(index + 1);
        const county = mutateRow === index ? "N/A" : `County_${index % 20}`;
        return {
          text: `id: ${id}\ncounty: ${county}`,
          locator: {
            kind: "csv" as const,
            sheet: "roster.csv",
            headerRow: 1,
            columnStart: 1,
            columnEnd: 2,
            headers,
            row: index + 2,
            omittedColumns: [],
            cells: [
              { column: 1, header: "id", value: id },
              { column: 2, header: "county", value: county }
            ]
          }
        };
      });
      const contentHash = put(`synthetic-csv-${evidenceId}-${rowCount + extraRows}`);
      const extractionHash = put(JSON.stringify({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: contentHash,
        extractor: localExtractorIdentity,
        format: "csv",
        text: "synthetic workbook",
        passages
      }));
      await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: evidenceId,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.csv` },
          contentHash,
          mediaType: "text/csv",
          sizeBytes: 64
        }
      });
      const parsed = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context,
        payload: {
          sourceCollectionId: "src_wb",
          importBatchId: "imp_wb",
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: extractionHash,
          outputMediaType: extractionMediaType,
          completedAt: context.occurredAt
        }
      });
      return {
        $label: "ExtractionRecord",
        _db: workspaceId,
        stableKey: `extraction:${evidenceId}:${extractionId}`,
        sourceId: evidenceId,
        evidenceId,
        authorityId: parsed.id,
        extractionId,
        contentHash,
        extractionHash
      };
    };

    const beforeRow = await buildWorkbook("ev_wb_before", "parse_wb_before", 10_500);
    const afterRow = await buildWorkbook("ev_wb_after", "parse_wb_after", 10_500, 10_250, 15);
    const events = await ledger.readAll();
    const { watermark, marker } = makeWatermarkAndMarker(workspaceId, events);

    const makeScope = () => ({
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      authorizeLocalRead: () => {},
      client: {
        executeRead: vi.fn()
          .mockResolvedValueOnce(watermark)
          .mockResolvedValueOnce(marker)
          .mockResolvedValueOnce({ snapshots: [beforeRow, afterRow] })
          .mockResolvedValueOnce(watermark) as HelixClient["executeRead"]
      },
      blobStore,
      derivativeStore,
      evidenceIds: ["ev_wb_before", "ev_wb_after"]
    });

    const fullStreaming = await compareInvestigativeTabularSnapshots(makeScope(), {
      beforeEvidenceId: "ev_wb_before",
      afterEvidenceId: "ev_wb_after",
      sheet: "roster.csv",
      headerRow: 1,
      keyColumns: [1],
      limit: 5
    });

    expect(fullStreaming.skippedReason).toBeUndefined();
    expect(fullStreaming.sampled).toBe(false);
    expect(fullStreaming.beforeRowCount).toBe(10_500);
    expect(fullStreaming.afterRowCount).toBe(10_515);
    expect(fullStreaming.comparedBeforeRowCount).toBe(10_500);
    expect(fullStreaming.comparedAfterRowCount).toBe(10_515);
    expect(fullStreaming.totalAdded).toBe(15);
    expect(fullStreaming.added).toHaveLength(5);
    expect(fullStreaming.totalRemoved).toBe(0);
    expect(fullStreaming.totalChanged).toBe(1);
    expect(fullStreaming.changed).toHaveLength(1);
    expect(fullStreaming.changed[0]!.key).toBe("10251");
    expect(fullStreaming.truncated).toBe(true);

    const sampledResult = await compareInvestigativeTabularSnapshots(makeScope(), {
      beforeEvidenceId: "ev_wb_before",
      afterEvidenceId: "ev_wb_after",
      sheet: "roster.csv",
      headerRow: 1,
      keyColumns: [1],
      limit: 5,
      maxStreamingRows: 2_000
    });

    expect(sampledResult.skippedReason).toBeUndefined();
    expect(sampledResult.sampled).toBe(true);
    expect(sampledResult.truncated).toBe(true);
    expect(sampledResult.beforeRowCount).toBe(10_500);
    expect(sampledResult.afterRowCount).toBe(10_515);
    expect(sampledResult.comparedBeforeRowCount).toBeLessThan(4_000);
    expect(sampledResult.comparedAfterRowCount).toBeLessThan(4_000);
    expect(sampledResult.totalRemoved).toBe(0);
  });

  it("preserves cross-agency bridges when one agency fills the 200-citation source cap before a second agency appears", async () => {
    const workspaceId = "ws_c6a_agency_rep";
    const ledger = new InMemoryEventLedger();
    const { put, blobStore, derivativeStore } = makeBlobStores();
    await ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    const registerProducer = async (agencyId: string, label: string, evidenceId: string, text: string) => {
      const sourceCollectionId = `src_${agencyId}`;
      const importBatchId = `imp_${agencyId}`;
      const extractionId = `parse_${evidenceId}`;
      const contentHash = put(text);
      const passage = { text, locator: { kind: "text" as const, block: 1, start: 0, end: text.length } };
      const extractionHash = put(JSON.stringify({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text,
        passages: [passage]
      }));
      const producer = { agencyId, name: label };
      await ledger.append({
        type: "ingestion.source.registered",
        version: 1,
        streamId: sourceCollectionId,
        context,
        payload: {
          sourceCollectionId,
          label,
          producer,
          mode: "read-only",
          adapter: { name: "local-filesystem", version: "1.0.0" },
          rootUri: `file:///synthetic/${agencyId}`,
          workspaceUri: "file:///synthetic"
        }
      });
      const ingested = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: evidenceId,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.txt` },
          contentHash,
          mediaType: "text/plain",
          sizeBytes: text.length
        }
      });
      await ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: importBatchId,
        context,
        payload: {
          sourceCollectionId,
          importBatchId,
          evidenceId,
          producer,
          contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      });
      const parsed = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context,
        payload: {
          sourceCollectionId,
          importBatchId,
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: extractionHash,
          outputMediaType: extractionMediaType,
          completedAt: context.occurredAt
        }
      });
      return { evidenceId, extractionId, contentHash, extractionHash, ingestedId: ingested.id, parsedId: parsed.id, passage };
    };

    const docA = await registerProducer("agency_alpha", "Alpha Sheriff", "ev_alpha_many", "Harbor Annex operations dossier.");
    const docB = await registerProducer("agency_beta", "Beta Corrections", "ev_beta_late", "Harbor Annex transfer ledger.");

    const bridgeNodes: Record<string, unknown>[] = [];
    const addCitation = async (doc: typeof docA, assertionId: string, mentionId: string) => {
      const proposed = await ledger.append({
        type: "knowledge.proposed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId,
          workspaceId,
          schemaId: investigationVocabulary.schemaId,
          kind: "entity",
          predicate: "name",
          entityType: "organization",
          mentionId,
          value: { type: "string", value: "Harbor Annex" },
          evidence: [{
            workspaceId,
            evidenceId: doc.evidenceId,
            extractionId: doc.extractionId,
            sourceContentHash: doc.contentHash,
            extractionContentHash: doc.extractionHash,
            passageIndex: 0,
            locator: doc.passage.locator,
            quote: doc.passage.text,
            provenanceEventIds: [doc.ingestedId, doc.parsedId]
          }],
          provenance: { kind: "manual" }
        }
      });
      await ledger.append({
        type: "knowledge.reviewed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId,
          proposalEventId: proposed.id,
          action: "accept",
          rationale: "Verified facility",
          decisionId: `acc_${assertionId}`
        }
      });
      bridgeNodes.push({
        $label: investigativeBridgeLabel,
        _db: workspaceId,
        stableKey: `bridge:${proposed.id}:name:0`,
        authorityId: proposed.id,
        assertionId,
        role: "name",
        citationIndex: 0,
        kind: "organization",
        normalizedValue: "harbor annex",
        evidenceId: doc.evidenceId,
        sourceId: doc.evidenceId,
        contentHash: doc.contentHash,
        quoteHash: sha256ContentHash(doc.passage.text),
        locator: JSON.stringify(doc.passage.locator)
      });
    };

    for (let i = 0; i < 210; i += 1) {
      await addCitation(docA, `as_alpha_${String(i).padStart(4, "0")}`, `m_alpha_${String(i).padStart(4, "0")}`);
    }
    await addCitation(docB, "as_beta_0001", "m_beta_0001");

    const idMap = new Map<string, string>();
    let agencyACount = 0;
    const rawEvents = await ledger.readAll();
    const events = rawEvents.map((event) => {
      if (event.type === "knowledge.proposed") {
        const isAlpha = event.payload.assertionId.startsWith("as_alpha_");
        const deterministicId = isAlpha
          ? `evt_0000_alpha_${String(agencyACount++).padStart(4, "0")}`
          : "evt_ffff_beta_0001";
        idMap.set(event.id, deterministicId);
        return { ...event, id: deterministicId };
      }
      if (event.type === "knowledge.reviewed") {
        const mapped = idMap.get(event.payload.proposalEventId);
        if (mapped !== undefined) {
          return { ...event, payload: { ...event.payload, proposalEventId: mapped } };
        }
      }
      return event;
    });
    const remappedBridgeNodes: Record<string, unknown>[] = bridgeNodes
      .map((node) => {
        const mappedAuth = idMap.get(String(node.authorityId)) ?? String(node.authorityId);
        return {
          ...node,
          authorityId: mappedAuth,
          stableKey: `bridge:${mappedAuth}:name:0`
        };
      })
      .sort((a, b) => String(a.stableKey).localeCompare(String(b.stableKey)));
    expect(remappedBridgeNodes.findIndex((node) => node["evidenceId"] === docB.evidenceId)).toBe(210);
    const { watermark, marker } = makeWatermarkAndMarker(workspaceId, events);

    const extractIsInAuthorities = (queryJson: string): Set<string> => {
      const parsed = JSON.parse(queryJson) as unknown;
      const values = new Set<string>();
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (node !== null && typeof node === "object") {
          const rec = node as Record<string, unknown>;
          if (rec.is_in !== null && typeof rec.is_in === "object") {
            const isIn = rec.is_in as { value?: { property?: string }; values?: { constant?: { string_array?: unknown[] } } };
            if (isIn.value?.property === "authorityId" && Array.isArray(isIn.values?.constant?.string_array)) {
              for (const v of isIn.values.constant.string_array) if (typeof v === "string") values.add(v);
            }
          }
          for (const v of Object.values(rec)) walk(v);
        }
      };
      walk(parsed);
      return values;
    };
    const extractAfterStableKey = (queryJson: string): string | undefined => {
      const parsed = JSON.parse(queryJson) as unknown;
      let found: string | undefined;
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (node !== null && typeof node === "object") {
          const rec = node as Record<string, unknown>;
          if (rec.gt !== null && typeof rec.gt === "object") {
            const gt = rec.gt as { left?: { property?: string }; right?: { constant?: { string?: string } } };
            if (gt.left?.property === "stableKey" && typeof gt.right?.constant?.string === "string") {
              found = gt.right.constant.string;
            }
          }
          for (const v of Object.values(rec)) walk(v);
        }
      };
      walk(parsed);
      return found;
    };

    const executeRead = vi.fn().mockImplementation(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const json = batch.toQueryJson();
      const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
      const returns = query.read.returns;
      if (returns.includes("nodes")) return watermark;
      if (returns.includes("marker")) return marker;
      const auths = extractIsInAuthorities(json);
      const after = extractAfterStableKey(json);
      const matching = remappedBridgeNodes
        .filter((row) => auths.has(String(row.authorityId)) && (after === undefined || String(row.stableKey) > after))
        .slice(0, HELIX_MAX_FILTER_POINT_READS);
      return { bridges: matching };
    });

    const result = await findCrossAgencyBridges(
      {
        databaseName: workspaceId,
        workspaceId,
        readEvents: async () => events,
        authorizeLocalRead: () => {},
        client: { executeRead: executeRead as HelixClient["executeRead"] },
        blobStore,
        derivativeStore,
        evidenceIds: [docA.evidenceId, docB.evidenceId]
      },
      { kinds: ["organization"], limit: 10, acceptedOnly: true }
    );

    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.normalizedValue).toBe("harbor annex");
    expect(result.hits[0]!.sources).toHaveLength(200);
    expect(new Set(result.hits[0]!.sources.map((source) => source.agencyId))).toEqual(new Set(["agency_alpha", "agency_beta"]));
    expect(result.omittedSourceCount).toBe(11);
    expect(result.truncated).toBe(true);
  });
});
