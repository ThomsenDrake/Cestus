import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WATERMARK_NODE_LABEL,
  sha256ContentHash,
  type ContentHash,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import {
  createContextPackRegistry,
  type AgentContextPackJsonValue
} from "../../agent/src/index.js";
import { registerContextPackPayloadParserAuthority } from "../../agent/src/context-packs.js";
import {
  corpusPassagesContextPackId,
  parseCorpusPassagesPayload,
  registerCorpusPassagesContextPack
} from "../../agent/src/investigative-specialist-tools.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { investigativeProjectionKey, investigativeProjectionLabel } from "../../ontology/src/helix-bridge.js";
import { ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import {
  createMountedModelInputRestrictionCache,
  hasNewModelInputRestrictionConflict,
  mountedModelInputRestriction
} from "../src/mounted-model-input-restriction.js";
import {
  createMountedCorpusPassagesSource,
  readMountedSpecialistGraph,
  type MountedContextBuildReadSnapshot
} from "../src/specialist-graph-context.js";

const occurredAt = "2026-08-15T12:00:00.000Z";
const operator = { id: "actor_synth_op", kind: "human" as const, label: "Synthetic operator" };
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function findTextSearch(node: unknown): Record<string, unknown> | undefined {
  if (node === null || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findTextSearch(item);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  const record = node as Record<string, unknown>;
  if (record.text_search_nodes !== null && typeof record.text_search_nodes === "object") {
    return record.text_search_nodes as Record<string, unknown>;
  }
  for (const value of Object.values(record)) {
    const hit = findTextSearch(value);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

describe("C1 + C2 specialist context-build speed and security invariants", () => {
  it("runs a multi-doc context build with O(1) revalidate/ledger/watermark reads, batched direct BM25, at-most-once extraction reads, and strict post-filtering", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c1-c2-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_synth_c1_c2";
    const created = createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic C1 C2",
      createdBy: operator.id
    });
    const blobStore = new FileBlobStore(created.paths.blobRoot);
    const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);
    const ledger = new InMemoryEventLedger();

    const docCount = 16;
    const evidence: Array<{
      evidenceId: string;
      contentHash: ContentHash;
      extractionId: string;
      extractionHash: ContentHash;
      parseEventId: string;
      ingestEventId: string;
      text: string;
      label: string;
    }> = [];
    let supersededExtractionId = "";
    let supersededExtractionHash: ContentHash = sha256ContentHash("placeholder");
    let supersededParseEventId = "";

    for (let i = 0; i < docCount; i += 1) {
      const evidenceId = `ev_synth_${String(i).padStart(2, "0")}`;
      const label = `county-memo-${String(i).padStart(2, "0")}.txt`;
      const text = i < 6
        ? `Synthetic county agreement memo ${i} covering invoice reconciliation and bed count audit.`
        : i === 14
          ? "Synthetic updated addendum 14 confirming quarterly invoice reconciliation."
          : i === 15
            ? "Synthetic quarantined facility dossier 15 that must stay withheld from model input."
            : `Synthetic unhit archival correspondence ${i} with unrelated office scheduling details.`;
      const storedSource = await blobStore.put(Buffer.from(text));
      const ingestEvent = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context: {
          actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
          occurredAt,
          correlationId: `corr_ing_${evidenceId}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId,
          source: { kind: "file", label },
          contentHash: storedSource.contentHash,
          mediaType: "text/plain",
          sizeBytes: Buffer.byteLength(text)
        }
      });

      if (i === 14) {
        const oldText = "Synthetic superseded addendum 14 invoice reconciliation draft.";
        const oldExtraction = await derivativeStore.put(Buffer.from(JSON.stringify({
          schemaVersion: "evidence-extraction.v1",
          extractionId: "parse_synth_14_old",
          evidenceId,
          sourceContentHash: storedSource.contentHash,
          extractor: localExtractorIdentity,
          format: "text",
          text: oldText,
          passages: [{ locator: { kind: "text", block: 1, start: 0, end: oldText.length }, text: oldText }]
        })));
        const oldParse = await ledger.append({
          type: "ingestion.parse.completed",
          version: 1,
          streamId: "parse_synth_14_old",
          context: {
            actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
            occurredAt,
            correlationId: "corr_parse_14_old",
            coreVersion: "0.1.0",
            packVersions: { core: "0.1.0" }
          },
          payload: {
            sourceCollectionId: "src_synth",
            importBatchId: "imp_synth",
            evidenceId,
            parseJobId: "parse_synth_14_old",
            lane: "local",
            parser: localExtractorIdentity,
            outputHash: oldExtraction.contentHash,
            outputMediaType: extractionMediaType,
            completedAt: occurredAt
          }
        });
        supersededExtractionId = "parse_synth_14_old";
        supersededExtractionHash = oldExtraction.contentHash;
        supersededParseEventId = oldParse.id;
      }

      const extractionId = `parse_synth_${String(i).padStart(2, "0")}`;
      const storedExtraction = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: storedSource.contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text,
        passages: [{ locator: { kind: "text", block: 1, start: 0, end: text.length }, text }]
      })));
      const parseEvent = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context: {
          actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
          occurredAt,
          correlationId: `corr_parse_${evidenceId}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          sourceCollectionId: "src_synth",
          importBatchId: "imp_synth",
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: storedExtraction.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: occurredAt
        }
      });

      evidence.push({
        evidenceId,
        contentHash: storedSource.contentHash,
        extractionId,
        extractionHash: storedExtraction.contentHash,
        parseEventId: parseEvent.id,
        ingestEventId: ingestEvent.id,
        text,
        label
      });
    }

    const governance = new GovernanceService({ ledger, actor: operator });
    await governance.quarantineEvidence({
      evidenceId: "ev_synth_15",
      quarantineId: "quarantine_synth_15",
      quarantinedBy: operator.id,
      lockLevel: "all",
      reason: "Synthetic quarantined dossier"
    });

    const events = await ledger.readAll();
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
    const watermarkResponse = {
      nodes: [{
        $label: WATERMARK_NODE_LABEL,
        _db: workspaceId,
        stableKey: "watermark:synth",
        revision,
        lastAuthorityId: lastEventId,
        logDigest,
        sourceId: workspaceId,
        sourceEventId: lastEventId,
        authorityId: lastEventId
      }]
    };
    const markerResponse = {
      marker: [{
        $label: investigativeProjectionLabel,
        _db: workspaceId,
        stableKey: investigativeProjectionKey,
        sourceId: workspaceId,
        sourceEventId: events[0]!.id,
        authorityId: events[0]!.id
      }]
    };

    const hitDocs = new Set([0, 1, 2, 3, 4, 5, 14]);
    const passageRowFor = (doc: (typeof evidence)[number], score: number) => ({
      $id: String(doc.evidenceId.slice(-2)),
      $label: "Passage",
      $score: score,
      _db: workspaceId,
      stableKey: `passage:${doc.evidenceId}:${doc.extractionId}:0`,
      sourceId: doc.evidenceId,
      evidenceId: doc.evidenceId,
      extractionId: doc.extractionId,
      extractionContentHash: doc.extractionHash,
      authorityId: doc.parseEventId,
      passageIndex: 0,
      contentHash: doc.contentHash,
      locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: doc.text.length }),
      text: doc.text
    });
    const supersededRow = {
      $id: "914",
      $label: "Passage",
      $score: 9.5,
      _db: workspaceId,
      stableKey: `passage:ev_synth_14:${supersededExtractionId}:0`,
      sourceId: "ev_synth_14",
      evidenceId: "ev_synth_14",
      extractionId: supersededExtractionId,
      extractionContentHash: supersededExtractionHash,
      authorityId: supersededParseEventId,
      passageIndex: 0,
      contentHash: evidence[14]!.contentHash,
      locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: 60 }),
      text: "Synthetic superseded addendum 14 invoice reconciliation draft."
    };
    const quarantinedRow = passageRowFor(evidence[15]!, 9.9);

    let watermarkReads = 0;
    let bm25Rpcs = 0;
    let totalBm25Entries = 0;

    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes(WATERMARK_NODE_LABEL)) {
          watermarkReads += 1;
          return watermarkResponse as R;
        }
        if (json.includes(investigativeProjectionLabel)) {
          return markerResponse as R;
        }
        if (json.includes("text_search_nodes")) {
          expect(json).not.toContain("nodes_where");
          expect(json).not.toContain("is_in");
          bm25Rpcs += 1;
          const parsed = JSON.parse(json) as {
            query?: { read?: { entries?: Array<{ query?: { name?: string; root?: unknown } }> } };
          };
          const out: Record<string, unknown[]> = {};
          for (const entry of parsed.query?.read?.entries ?? []) {
            const search = findTextSearch(entry.query?.root);
            if (!search) continue;
            totalBm25Entries += 1;
            const binding = entry.query?.name ?? "passages";
            out[binding] = [
              quarantinedRow,
              supersededRow,
              ...Array.from(hitDocs).map((idx, rank) => passageRowFor(evidence[idx]!, 5 - rank * 0.1))
            ];
          }
          return out as R;
        }
        const parsed = JSON.parse(json) as {
          query?: { read?: { entries?: Array<{ query?: { name?: string } }> } };
        };
        const empty: Record<string, unknown[]> = {};
        for (const entry of parsed.query?.read?.entries ?? []) {
          if (typeof entry.query?.name === "string" && entry.query.name.length > 0) {
            empty[entry.query.name] = [];
          }
        }
        return empty as R;
      }
    };

    const derivativeGetSpy = vi.spyOn(FileBlobStore.prototype, "get");
    let ledgerReadAllCalls = 0;
    let revalidateCalls = 0;
    const spiedLedger = {
      append: ledger.append.bind(ledger),
      readStream: ledger.readStream.bind(ledger),
      readAll: async () => {
        ledgerReadAllCalls += 1;
        return ledger.readAll();
      }
    };
    const revalidate = async () => {
      revalidateCalls += 1;
    };

    const restrictionCache = createMountedModelInputRestrictionCache();
    const snapshotEvents = await spiedLedger.readAll();
    const contextBuildSnapshot: MountedContextBuildReadSnapshot = {
      events: snapshotEvents,
      governance: buildGovernanceProjection(snapshotEvents),
      restrictionCache,
      readSourceArtifact: async (hash) => blobStore.get(hash)
    };
    const handle = {
      ledger: spiedLedger,
      mountedWorkspace: {
        workspaceId,
        paths: { derivativeRoot: created.paths.derivativeRoot }
      }
    };

    const graphContext = await readMountedSpecialistGraph({
      graph: { client, databaseName: workspaceId },
      handle,
      evidence: evidence.map((doc) => ({ evidenceId: doc.evidenceId, contentHash: doc.contentHash })),
      revalidate,
      readSourceArtifact: contextBuildSnapshot.readSourceArtifact,
      exportableOnly: false,
      planner: true,
      modelInput: true,
      searchText: "invoice reconciliation",
      runType: "investigation-planner",
      contextBuildSnapshot
    });
    expect(graphContext.passageHitCount).toBeGreaterThan(0);

    const corpusSource = createMountedCorpusPassagesSource({
      graph: { client, databaseName: workspaceId },
      handle,
      evidence: evidence.map((doc) => ({ evidenceId: doc.evidenceId, contentHash: doc.contentHash })),
      revalidate,
      readSourceArtifact: contextBuildSnapshot.readSourceArtifact,
      contextBuildSnapshot
    });
    const registry = createContextPackRegistry();
    for (const [contextPackId, payload] of [
      [
        "evidence-summary.v1",
        {
          items: evidence.map((doc) => ({
            evidenceId: doc.evidenceId,
            ingestionEventId: doc.ingestEventId,
            sourceLabel: doc.label,
            contentHash: doc.contentHash,
            safeNarrative: `Safe summary for ${doc.evidenceId}`
          }))
        } as unknown as AgentContextPackJsonValue
      ],
      [
        "accepted-graph-projection.v1",
        { entities: [], relationships: [], facts: [], occurrences: [] } as unknown as AgentContextPackJsonValue
      ]
    ] as const) {
      const parser = (value: AgentContextPackJsonValue) => value;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: {
          contextPackId,
          version: 1,
          label: contextPackId,
          maxBytes: 262_144,
          requiredProvenanceKinds: ["event"],
          redactionPolicy: "safe-summary-only",
          sourceProjection: "synthetic-c1-c2"
        },
        parsePayload: parser,
        build: () => ({
          contextPackId,
          version: 1,
          generatedAt: occurredAt,
          payload,
          safeSummary: contextPackId,
          provenanceRefs: evidence.map((doc) => `event:${doc.ingestEventId}`),
          sourceEventIds: evidence.map((doc) => doc.ingestEventId),
          sizeBudgetBytes: 262_144
        })
      });
    }
    registerCorpusPassagesContextPack(registry, {
      generatedAt: occurredAt,
      source: corpusSource
    });

    const resolved = await registry.buildResolved(corpusPassagesContextPackId);
    const payload = parseCorpusPassagesPayload(resolved.payload);

    expect(payload.status).toBe("bound");
    expect(payload.passages.length).toBeGreaterThan(0);
    expect(payload.passages.every((p) => p.evidenceId !== "ev_synth_15")).toBe(true);
    expect(payload.passages.every((p) => !p.passageId.includes(supersededExtractionId))).toBe(true);
    expect(payload.passages.some((p) => p.evidenceId === "ev_synth_14")).toBe(true);

    expect(revalidateCalls).toBeLessThanOrEqual(4);
    expect(ledgerReadAllCalls).toBeLessThanOrEqual(4);
    expect(watermarkReads).toBeLessThanOrEqual(4);
    expect(totalBm25Entries).toBeGreaterThan(10);
    expect(bm25Rpcs).toBeLessThanOrEqual(Math.ceil(totalBm25Entries / 12) + 2);

    const derivativeReadsByHash = new Map<string, number>();
    for (const [hash] of derivativeGetSpy.mock.calls) {
      derivativeReadsByHash.set(hash, (derivativeReadsByHash.get(hash) ?? 0) + 1);
    }
    for (const doc of evidence) {
      expect(derivativeReadsByHash.get(doc.extractionHash) ?? 0).toBeLessThanOrEqual(1);
    }
    expect(derivativeReadsByHash.get(supersededExtractionHash) ?? 0).toBeLessThanOrEqual(1);
  });

  it("reads unhit extractions zero times when no restricted evidence requires cross-doc content withholding", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c2-lazy-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_synth_c2_lazy";
    const created = createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic C2 Lazy",
      createdBy: operator.id
    });
    const blobStore = new FileBlobStore(created.paths.blobRoot);
    const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);
    const ledger = new InMemoryEventLedger();

    const evidence: Array<{
      evidenceId: string;
      contentHash: ContentHash;
      extractionId: string;
      extractionHash: ContentHash;
      parseEventId: string;
      ingestEventId: string;
      text: string;
    }> = [];
    for (let i = 0; i < 8; i += 1) {
      const evidenceId = `ev_lazy_${i}`;
      const text = i < 2
        ? `Synthetic invoice memo ${i} for lazy verification check.`
        : `Synthetic unhit archival correspondence ${i} never returned by BM25.`;
      const storedSource = await blobStore.put(Buffer.from(text));
      const ingestEvent = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context: {
          actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
          occurredAt,
          correlationId: `corr_lazy_ing_${i}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId,
          source: { kind: "file", label: `lazy-${i}.txt` },
          contentHash: storedSource.contentHash,
          mediaType: "text/plain",
          sizeBytes: Buffer.byteLength(text)
        }
      });
      const extractionId = `parse_lazy_${i}`;
      const storedExtraction = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: storedSource.contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text,
        passages: [{ locator: { kind: "text", block: 1, start: 0, end: text.length }, text }]
      })));
      const parseEvent = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context: {
          actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
          occurredAt,
          correlationId: `corr_lazy_parse_${i}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          sourceCollectionId: "src_lazy",
          importBatchId: "imp_lazy",
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: storedExtraction.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: occurredAt
        }
      });
      evidence.push({
        evidenceId,
        contentHash: storedSource.contentHash,
        extractionId,
        extractionHash: storedExtraction.contentHash,
        parseEventId: parseEvent.id,
        ingestEventId: ingestEvent.id,
        text
      });
    }

    const events = await ledger.readAll();
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
    const watermarkResponse = {
      nodes: [{
        $label: WATERMARK_NODE_LABEL,
        _db: workspaceId,
        stableKey: "watermark:lazy",
        revision,
        lastAuthorityId: lastEventId,
        logDigest,
        sourceId: workspaceId,
        sourceEventId: lastEventId,
        authorityId: lastEventId
      }]
    };
    const markerResponse = {
      marker: [{
        $label: investigativeProjectionLabel,
        _db: workspaceId,
        stableKey: investigativeProjectionKey,
        sourceId: workspaceId,
        sourceEventId: events[0]!.id,
        authorityId: events[0]!.id
      }]
    };
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes(WATERMARK_NODE_LABEL)) return watermarkResponse as R;
        if (json.includes(investigativeProjectionLabel)) return markerResponse as R;
        const parsed = JSON.parse(json) as {
          query?: { read?: { entries?: Array<{ query?: { name?: string; root?: unknown } }> } };
        };
        const out: Record<string, unknown[]> = {};
        for (const entry of parsed.query?.read?.entries ?? []) {
          const name = entry.query?.name ?? "passages";
          if (findTextSearch(entry.query?.root)) {
            out[name] = [0, 1].map((idx) => {
              const doc = evidence[idx]!;
              return {
                $id: String(idx + 1),
                $label: "Passage",
                $score: 5 - idx,
                _db: workspaceId,
                stableKey: `passage:${doc.evidenceId}:${doc.extractionId}:0`,
                sourceId: doc.evidenceId,
                evidenceId: doc.evidenceId,
                extractionId: doc.extractionId,
                extractionContentHash: doc.extractionHash,
                authorityId: doc.parseEventId,
                passageIndex: 0,
                contentHash: doc.contentHash,
                locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: doc.text.length }),
                text: doc.text
              };
            });
          } else {
            out[name] = [];
          }
        }
        return out as R;
      }
    };

    const derivativeGetSpy = vi.spyOn(FileBlobStore.prototype, "get");
    const contextBuildSnapshot: MountedContextBuildReadSnapshot = {
      events,
      governance: buildGovernanceProjection(events),
      restrictionCache: createMountedModelInputRestrictionCache(),
      readSourceArtifact: async (hash) => blobStore.get(hash)
    };
    await readMountedSpecialistGraph({
      graph: { client, databaseName: workspaceId },
      handle: { ledger, mountedWorkspace: { workspaceId, paths: { derivativeRoot: created.paths.derivativeRoot } } },
      evidence: evidence.map((doc) => ({ evidenceId: doc.evidenceId, contentHash: doc.contentHash })),
      revalidate: async () => undefined,
      readSourceArtifact: contextBuildSnapshot.readSourceArtifact,
      exportableOnly: false,
      planner: true,
      modelInput: true,
      searchText: "invoice memo",
      runType: "investigation-planner",
      contextBuildSnapshot
    });

    const readsByHash = new Map<string, number>();
    for (const [hash] of derivativeGetSpy.mock.calls) {
      readsByHash.set(hash, (readsByHash.get(hash) ?? 0) + 1);
    }
    expect(readsByHash.get(evidence[0]!.extractionHash)).toBe(1);
    expect(readsByHash.get(evidence[1]!.extractionHash)).toBe(1);
    for (let idx = 2; idx < evidence.length; idx += 1) {
      expect(readsByHash.get(evidence[idx]!.extractionHash) ?? 0).toBe(0);
    }
  });

  it("detects a concurrent quarantine after context-build completes even when reusing the run restriction cache", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c2-fence-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_synth_c2_fence";
    const created = createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic C2 Fence",
      createdBy: operator.id
    });
    const blobStore = new FileBlobStore(created.paths.blobRoot);
    const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);
    const ledger = new InMemoryEventLedger();

    const sourceText = "Synthetic pre-send fence note marker ECHO-42 for planner.";
    const stored = await blobStore.put(Buffer.from(sourceText));
    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_fence_01",
      context: {
        actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
        occurredAt,
        correlationId: "corr_fence_01",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_fence_01",
        source: { kind: "file", label: "fence-note.txt" },
        contentHash: stored.contentHash,
        mediaType: "text/plain",
        sizeBytes: Buffer.byteLength(sourceText)
      }
    });
    const storedExtraction = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_fence_01",
      evidenceId: "ev_fence_01",
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format: "text",
      text: sourceText,
      passages: [{ locator: { kind: "text", block: 1, start: 0, end: sourceText.length }, text: sourceText }]
    })));
    await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: "parse_fence_01",
      context: {
        actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
        occurredAt,
        correlationId: "corr_parse_fence_01",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        sourceCollectionId: "src_fence",
        importBatchId: "imp_fence",
        evidenceId: "ev_fence_01",
        parseJobId: "parse_fence_01",
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: storedExtraction.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: occurredAt
      }
    });

    const restrictionCache = createMountedModelInputRestrictionCache();
    let revalidateCalls = 0;
    const revalidate = async () => {
      revalidateCalls += 1;
    };
    const beforeEvents = await ledger.readAll();
    const beforeRestriction = await mountedModelInputRestriction({
      events: beforeEvents,
      evidenceIds: ["ev_fence_01"],
      derivativeRoot: created.paths.derivativeRoot,
      revalidate,
      cache: restrictionCache
    });
    expect(beforeRestriction.withheldEvidenceIds.size).toBe(0);

    await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
      evidenceId: "ev_fence_01",
      quarantineId: "quarantine_fence_01",
      quarantinedBy: operator.id,
      lockLevel: "all",
      reason: "Concurrent synthetic quarantine right before model send"
    });

    const afterEvents = await ledger.readAll();
    const afterRestriction = await mountedModelInputRestriction({
      events: afterEvents,
      evidenceIds: ["ev_fence_01"],
      derivativeRoot: created.paths.derivativeRoot,
      revalidate,
      cache: restrictionCache
    });
    expect(afterRestriction.withheldEvidenceIds.has("ev_fence_01")).toBe(true);
    expect(hasNewModelInputRestrictionConflict(beforeRestriction, afterRestriction, ["ev_fence_01"])).toBe(true);
    expect(revalidateCalls).toBeLessThanOrEqual(4);
  });

  it("keeps live-anchored corpus search passing during approval resume while a historical prefix snapshot fails closed", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c2-resume-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_synth_c2_resume";
    const created = createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic C2 Resume",
      createdBy: operator.id
    });
    const blobStore = new FileBlobStore(created.paths.blobRoot);
    const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);
    const ledger = new InMemoryEventLedger();

    const memoText = "Synthetic planner resume memo covering county contract reconciliation.";
    const storedSource = await blobStore.put(Buffer.from(memoText));
    const ingestEvent = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_resume_01",
      context: {
        actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
        occurredAt,
        correlationId: "corr_resume_ing",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_resume_01",
        source: { kind: "file", label: "resume-memo.txt" },
        contentHash: storedSource.contentHash,
        mediaType: "text/plain",
        sizeBytes: Buffer.byteLength(memoText)
      }
    });
    const storedExtraction = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_resume_01",
      evidenceId: "ev_resume_01",
      sourceContentHash: storedSource.contentHash,
      extractor: localExtractorIdentity,
      format: "text",
      text: memoText,
      passages: [{ locator: { kind: "text", block: 1, start: 0, end: memoText.length }, text: memoText }]
    })));
    const parseEvent = await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: "parse_resume_01",
      context: {
        actor: { id: "actor_ingest", kind: "system", label: "Ingestion" },
        occurredAt,
        correlationId: "corr_resume_parse",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        sourceCollectionId: "src_resume",
        importBatchId: "imp_resume",
        evidenceId: "ev_resume_01",
        parseJobId: "parse_resume_01",
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: storedExtraction.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: occurredAt
      }
    });

    const historicalPrefix = await ledger.readAll();
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(historicalPrefix);

    await ledger.append({
      type: "agent.tool.requested",
      version: 1,
      streamId: "agent_tool_request_toolreq_advisory_transfer_run_resume_01",
      context: {
        actor: { id: "agent_default", kind: "agent", label: "Cestus Agent" },
        occurredAt,
        correlationId: "corr_resume_req",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        runId: "run_resume_01",
        toolRequestId: "toolreq_advisory_transfer_run_resume_01",
        toolId: "cestus.provider.byte-transfer",
        toolVersion: "1.0.0",
        requestedBy: "agent_default",
        sideEffectClass: "external-byte-transfer",
        requiredApprovalClass: "provider-byte-transfer",
        previewHash: storedSource.contentHash,
        scope: "ev_resume_01",
        estimatedEffect: "Synthetic pending transfer approval"
      }
    });

    const liveEvents = await ledger.readAll();
    const watermarkResponse = {
      nodes: [{
        $label: WATERMARK_NODE_LABEL,
        _db: workspaceId,
        stableKey: "watermark:resume",
        revision,
        lastAuthorityId: lastEventId,
        logDigest,
        sourceId: workspaceId,
        sourceEventId: lastEventId,
        authorityId: lastEventId
      }]
    };
    const markerResponse = {
      marker: [{
        $label: investigativeProjectionLabel,
        _db: workspaceId,
        stableKey: investigativeProjectionKey,
        sourceId: workspaceId,
        sourceEventId: historicalPrefix[0]!.id,
        authorityId: historicalPrefix[0]!.id
      }]
    };
    const passageRow = {
      $id: "1",
      $label: "Passage",
      $score: 4.5,
      _db: workspaceId,
      stableKey: "passage:ev_resume_01:parse_resume_01:0",
      sourceId: "ev_resume_01",
      evidenceId: "ev_resume_01",
      extractionId: "parse_resume_01",
      extractionContentHash: storedExtraction.contentHash,
      authorityId: parseEvent.id,
      passageIndex: 0,
      contentHash: storedSource.contentHash,
      locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: memoText.length }),
      text: memoText
    };
    const client: HelixReadClient = {
      async executeRead<R>(batch: ReadBatch): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes(WATERMARK_NODE_LABEL)) return watermarkResponse as R;
        if (json.includes(investigativeProjectionLabel)) return markerResponse as R;
        const parsed = JSON.parse(json) as {
          query?: { read?: { entries?: Array<{ query?: { name?: string; root?: unknown } }> } };
        };
        const out: Record<string, unknown[]> = {};
        for (const entry of parsed.query?.read?.entries ?? []) {
          const name = entry.query?.name ?? "passages";
          out[name] = findTextSearch(entry.query?.root) ? [passageRow] : [];
        }
        return out as R;
      }
    };

    const runWithSnapshot = async (snapshotEvents: readonly KnowledgeEvent[]) => {
      const snapshot: MountedContextBuildReadSnapshot = {
        events: snapshotEvents,
        governance: buildGovernanceProjection(snapshotEvents),
        restrictionCache: createMountedModelInputRestrictionCache(),
        readSourceArtifact: async (hash) => blobStore.get(hash)
      };
      const source = createMountedCorpusPassagesSource({
        graph: { client, databaseName: workspaceId },
        handle: {
          ledger,
          mountedWorkspace: { workspaceId, paths: { derivativeRoot: created.paths.derivativeRoot } }
        },
        evidence: [{ evidenceId: "ev_resume_01", contentHash: storedSource.contentHash }],
        revalidate: async () => undefined,
        readSourceArtifact: snapshot.readSourceArtifact,
        contextBuildSnapshot: snapshot
      });
      await source.readEvents();
      if (!("searchPassagesBatch" in source)) throw new Error("expected searchPassagesBatch");
      return await source.searchPassagesBatch([{ text: "contract reconciliation", evidenceId: "ev_resume_01", limit: 2 }]);
    };

    await expect(runWithSnapshot(historicalPrefix)).rejects.toThrow("Specialist graph source revision changed.");
    const resumedHits = await runWithSnapshot(liveEvents);
    expect(resumedHits[0]).toMatchObject([{
      passageId: "passage:ev_resume_01:parse_resume_01:0",
      evidenceId: "ev_resume_01",
      text: memoText
    }]);
    expect(ingestEvent.id).toBeTruthy();
  });
});
