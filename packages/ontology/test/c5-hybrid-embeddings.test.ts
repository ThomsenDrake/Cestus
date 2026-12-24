import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  HelixVectorIndexError,
  InMemoryHelixGraphTransport,
  sha256ContentHash,
  type ContentHash
} from "../../helix-contrib/src/index.js";
import { createHelixProjectionBuilder } from "../../workspace-ops/src/projection-rebuild.js";
import type { KnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger, type EventLedger } from "../src/event-ledger.js";
import { SQLiteEventLedger } from "../src/sqlite-event-ledger.js";
import {
  extractionArtifactSchema,
  extractionMediaType,
  localExtractorIdentity
} from "../src/extraction-contracts.js";
import {
  rebuildHelixFromLedger,
  syncLedgerToHelix,
  type ReadOnlyBlobStore
} from "../src/helix-adapter.js";
import {
  ContentAddressedEmbeddingCache,
  DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_CHARS,
  HelixEmbeddingError,
  assertLoopbackEmbeddingUrl,
  computePassageEmbeddingCacheKey,
  createLoopbackEmbeddingProvider,
  embedBatchValidated,
  resolveLocalEmbeddingProviderFromEnv,
  truncateEmbeddingInputText,
  validateEmbeddingVector,
  type LocalEmbeddingProvider
} from "../src/helix-embeddings.js";
import {
  searchInvestigativePassagesBatch,
  type InvestigativeReadScope
} from "../src/helix-investigation.js";
import { CESTUS_PASSAGE_VECTOR_PROPERTY } from "../src/helix-schema.js";

const helixEnv = { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" };
const workspaceId = "ws_c5_hybrid_test";
const repoRoot = path.resolve(import.meta.dirname, "../../..");

const baseContext = {
  actor: { id: "actor_test", kind: "human" as const, label: "Test Analyst" },
  occurredAt: "2026-08-05T12:00:00.000Z",
  correlationId: "corr_c5_test",
  coreVersion: "0.1.0",
  packVersions: { core: "0.1.0" }
};

class MemoryBlobStore implements ReadOnlyBlobStore {
  readonly blobs = new Map<ContentHash, Buffer>();

  put(raw: string | Buffer): ContentHash {
    const buffer = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    const hash = sha256ContentHash(buffer);
    this.blobs.set(hash, buffer);
    return hash;
  }

  async get(contentHash: ContentHash): Promise<Buffer> {
    const found = this.blobs.get(contentHash);
    if (found === undefined) {
      throw new Error(`Missing blob ${contentHash}`);
    }
    return found;
  }
}

async function appendParsedDocument(input: {
  readonly ledger: EventLedger;
  readonly blobStore: MemoryBlobStore;
  readonly derivativeStore: MemoryBlobStore;
  readonly evidenceId: string;
  readonly label: string;
  readonly parseJobId: string;
  readonly passages: readonly string[];
}): Promise<{
  readonly contentHash: ContentHash;
  readonly extractionHash: ContentHash;
  readonly ingestedEventId: string;
}> {
  const fullText = input.passages.join("\n\n");
  const contentHash = input.blobStore.put(fullText);
  let cursor = 0;
  const passages = input.passages.map((text, index) => {
    const start = cursor;
    const end = start + text.length;
    cursor = end + 2;
    return {
      text,
      locator: { kind: "text" as const, block: index + 1, start, end }
    };
  });
  const artifact = extractionArtifactSchema.parse({
    schemaVersion: "evidence-extraction.v1",
    extractionId: input.parseJobId,
    evidenceId: input.evidenceId,
    sourceContentHash: contentHash,
    format: "text",
    extractor: localExtractorIdentity,
    text: fullText,
    passages
  });
  const extractionHash = input.derivativeStore.put(JSON.stringify(artifact));

  const ingested = await input.ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${input.evidenceId}`,
    context: baseContext,
    payload: {
      evidenceId: input.evidenceId,
      source: { kind: "file", label: input.label },
      contentHash,
      mediaType: "text/plain",
      sizeBytes: Buffer.byteLength(fullText, "utf8")
    }
  });
  await input.ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `parse_${input.parseJobId}`,
    context: baseContext,
    payload: {
      parseJobId: input.parseJobId,
      sourceCollectionId: "src_synthetic_c5",
      importBatchId: "imp_synthetic_c5",
      evidenceId: input.evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: extractionHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-08-05T12:01:00.000Z"
    }
  });

  return { contentHash, extractionHash, ingestedEventId: ingested.id };
}

function createSemanticConceptProvider(options?: {
  readonly modelId?: string;
  readonly dimensions?: number;
}): {
  readonly provider: LocalEmbeddingProvider;
  readonly embeddedTexts: string[];
  readonly batchCallCount: () => number;
} {
  const modelId = options?.modelId ?? "local/bge-small-synthetic";
  const dimensions = options?.dimensions ?? 4;
  const embeddedTexts: string[] = [];
  let calls = 0;

  const vectorForText = (text: string): Float32Array => {
    const lower = text.toLowerCase();
    const vec = new Float32Array(dimensions);
    if (
      lower.includes("sole source") ||
      lower.includes("no-bid") ||
      lower.includes("uncompeted vendor arrangement") ||
      lower.includes("single-provider direct award")
    ) {
      vec[0] = 0.99;
      vec[1] = 0.1;
    } else if (
      lower.includes("detention transfer") ||
      lower.includes("inter-facility custody movement") ||
      lower.includes("custodial transport")
    ) {
      vec[1] = 0.99;
      vec[2] = 0.1;
    } else if (lower.includes("contract") || lower.includes("igsa-25-9901") || lower.includes("$425,000")) {
      vec[2] = 0.99;
      vec[0] = 0.1;
    } else {
      vec[dimensions - 1] = 1;
    }
    return vec;
  };

  const provider: LocalEmbeddingProvider = {
    modelId,
    dimensions,
    async embedBatch(texts: readonly string[]): Promise<readonly Float32Array[]> {
      calls += 1;
      embeddedTexts.push(...texts);
      return texts.map(vectorForText);
    }
  };

  return { provider, embeddedTexts, batchCallCount: () => calls };
}

describe("LocalEmbeddingProvider loopback-only enforcement and vector validation", () => {
  it("accepts strictly loopback URLs and rejects all non-loopback or credentialed endpoints fail-closed", () => {
    expect(assertLoopbackEmbeddingUrl("http://127.0.0.1:8082").hostname).toBe("127.0.0.1");
    expect(assertLoopbackEmbeddingUrl("http://localhost:8082").hostname).toBe("localhost");
    expect(assertLoopbackEmbeddingUrl("http://[::1]:8082").hostname).toBe("[::1]");

    const forbidden = [
      "https://api.openai.com/v1",
      "https://api.mistral.ai/v1",
      "http://100.64.12.5:8082",
      "http://0.0.0.0:8082",
      "http://[::]:8082",
      "http://127.0.0.2:8082",
      "http://localhost.evil.example:8082",
      "http://127.0.0.1.evil.example:8082",
      ["http://", "acct", "@127.0.0.1:8082"].join(""),
      "file:///tmp/model",
      ""
    ];
    for (const url of forbidden) {
      expect(() => assertLoopbackEmbeddingUrl(url)).toThrow(HelixEmbeddingError);
      expect(() =>
        createLoopbackEmbeddingProvider({ baseUrl: url, modelId: "local/bge", dimensions: 4 })
      ).toThrow(/loopback|malformed|credentials|http or https/i);
    }
  });

  it("batches OpenAI-compatible /v1/embeddings calls with redirect:error and rejects NaN, Infinity, zero-norm, and dimension mismatches", async () => {
    const requests: Array<{ url: string; body: unknown; redirect?: RequestRedirect | undefined }> = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      requests.push({ url: String(input), body: parsed, redirect: init?.redirect });
      return new Response(
        JSON.stringify({
          data: parsed.input.map((_text, index) => ({
            index,
            embedding: [index + 1, 0.5, -0.25]
          }))
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const provider = createLoopbackEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8082",
      modelId: "BAAI/bge-small-en-v1.5",
      dimensions: 3,
      maxBatchSize: 2,
      fetchImpl: fetchMock
    });

    const vectors = await provider.embedBatch(["alpha", "beta", "gamma"]);
    expect(vectors).toHaveLength(3);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe("http://127.0.0.1:8082/v1/embeddings");
    expect(requests[0]?.redirect).toBe("error");
    expect(vectors[0]).toBeInstanceOf(Float32Array);

    expect(() => validateEmbeddingVector([Number.NaN, 1, 0], 3)).toThrow(HelixEmbeddingError);
    expect(() => validateEmbeddingVector([Number.POSITIVE_INFINITY, 1, 0], 3)).toThrow(HelixEmbeddingError);
    expect(() => validateEmbeddingVector([1e308, 0, 0], 3)).toThrow(HelixEmbeddingError);
    expect(() => validateEmbeddingVector([0, 0, 0], 3)).toThrow(HelixEmbeddingError);
    expect(() => validateEmbeddingVector([1, 2], 3)).toThrow(/dimension mismatch/i);

    const badProvider: LocalEmbeddingProvider = {
      modelId: "bad/model",
      dimensions: 3,
      async embedBatch() {
        return [new Float32Array([Number.NaN, 1, 0])];
      }
    };
    await expect(embedBatchValidated(badProvider, ["hello"])).rejects.toMatchObject({
      code: "invalid_embedding_vector"
    });

    const slowFetch = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })
    );
    const timeoutProvider = createLoopbackEmbeddingProvider({
      baseUrl: "http://localhost:8082",
      modelId: "local/timeout",
      dimensions: 3,
      timeoutMs: 15,
      fetchImpl: slowFetch
    });
    await expect(timeoutProvider.embedBatch(["hello"])).rejects.toMatchObject({
      code: "embedding_timeout"
    });
  });
});

describe("ContentAddressedEmbeddingCache hit/miss and rebuildability", () => {
  it("reuses cached vectors across Helix rebuilds, misses on model/dimension/text change, and recovers from corruption", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cestus-c5-cache-"));
    try {
      const cache = new ContentAddressedEmbeddingCache(tmpDir);
      const ledger = new InMemoryEventLedger();
      const blobStore = new MemoryBlobStore();
      const derivativeStore = new MemoryBlobStore();

      await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_cache_doc",
        label: "procurement-memo.txt",
        parseJobId: "parse_cache_1",
        passages: [
          "County issued an uncompeted vendor arrangement for commissary hardware.",
          "Contract IGSA-25-9901 totaled $425,000 across fiscal quarter two."
        ]
      });

      const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
      const { provider, batchCallCount } = createSemanticConceptProvider();
      const events = await ledger.readAll();

      await rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events,
        blobStore,
        derivativeStore,
        embeddingProvider: provider,
        embeddingCache: cache
      });
      expect(batchCallCount()).toBe(1);
      expect(cache.stats().misses).toBe(2);
      expect(cache.stats().writes).toBe(2);

      const dropVecSpy = vi.spyOn(transport, "dropNodeVectorIndex");
      await rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events,
        blobStore,
        derivativeStore,
        embeddingProvider: provider,
        embeddingCache: cache
      });
      expect(batchCallCount()).toBe(1);
      expect(cache.stats().hits).toBe(2);
      expect(dropVecSpy).not.toHaveBeenCalled();

      const key1 = computePassageEmbeddingCacheKey({
        modelId: provider.modelId,
        dimensions: provider.dimensions,
        extractionContentHash: "sha256:aaa",
        passageIndex: 0,
        text: "Hello   world"
      });
      const key2 = computePassageEmbeddingCacheKey({
        modelId: provider.modelId,
        dimensions: provider.dimensions,
        extractionContentHash: "sha256:aaa",
        passageIndex: 0,
        text: "  Hello world  "
      });
      const keyDifferentModel = computePassageEmbeddingCacheKey({
        modelId: "local/other-model",
        dimensions: provider.dimensions,
        extractionContentHash: "sha256:aaa",
        passageIndex: 0,
        text: "Hello world"
      });
      expect(key1).toBe(key2);
      expect(key1).not.toBe(keyDifferentModel);

      await cache.set(key1, new Float32Array([1, 2, 3, 4]));
      const corruptPath = path.join(tmpDir, key1.slice(0, 2), `${key1}.f32`);
      await writeFile(corruptPath, Buffer.from("CORRUPT"));
      expect(await cache.get(key1, 4)).toBeUndefined();

      await cache.clear();
      await rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events,
        blobStore,
        derivativeStore,
        embeddingProvider: provider,
        embeddingCache: cache
      });
      expect(batchCallCount()).toBe(2);

      const upgraded = createSemanticConceptProvider({ modelId: "local/bge-base-synthetic", dimensions: 6 });
      await expect(
        syncLedgerToHelix({
          transport,
          databaseName: workspaceId,
          ledger,
          blobStore,
          derivativeStore,
          embeddingProvider: upgraded.provider
        })
      ).rejects.toThrow(/explicit ledger rebuild/i);

      await rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events,
        blobStore,
        derivativeStore,
        embeddingProvider: upgraded.provider,
        embeddingCache: cache
      });
      expect(dropVecSpy).toHaveBeenCalledTimes(1);
      expect(transport.installedVectorIndexes()).toEqual([
        {
          label: "Passage",
          property: CESTUS_PASSAGE_VECTOR_PROPERTY,
          dimension: 6,
          metric: "cosine",
          tenantProperty: "_db"
        }
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("SECURITY.md withholding exclusion for embeddings", () => {
  it("never passes quarantined, tombstoned, credential_risk, credential-shaped, or content-matched restricted passages to embedBatch", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();

    const restrictedSegment =
      "Confidential internal routing protocol alpha-seven-nine reserved strictly for sealed review.";

    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_clean",
      label: "clean-memo.txt",
      parseJobId: "parse_clean",
      passages: [
        "Clean interagency memorandum discussing uncompeted vendor arrangement for facility food services.",
        "Follow-up budget schedule confirming quarterly audit compliance for district detention facilities.",
        restrictedSegment
      ]
    });
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_cred_shaped",
      label: "cred-shaped.txt",
      parseJobId: "parse_cred_shaped",
      passages: [
        ["Synthetic leaked line: authorization: ", "bearer ", "Tok3n", "_Synth_99887766"].join("")
      ]
    });
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_quarantined",
      label: "quarantined.txt",
      parseJobId: "parse_quarantined",
      passages: [restrictedSegment]
    });
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_tombstoned",
      label: "tombstoned.txt",
      parseJobId: "parse_tombstoned",
      passages: ["Tombstoned record text that must never be embedded."]
    });
    const credRiskDoc = await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_cred_risk",
      label: "cred-risk.txt",
      parseJobId: "parse_cred_risk",
      passages: ["Document tagged credential_risk must never be embedded even though its prose looks ordinary."]
    });

    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "governance_ev_quarantined",
      context: baseContext,
      payload: {
        evidenceId: "ev_quarantined",
        quarantineId: "quarantine_c5_1",
        quarantinedBy: baseContext.actor.id,
        reason: "restricted material",
        lockLevel: "all"
      }
    });
    await ledger.append({
      type: "evidence.tombstoned",
      version: 1,
      streamId: "governance_ev_tombstoned",
      context: baseContext,
      payload: {
        evidenceId: "ev_tombstoned",
        tombstoneId: "tombstone_c5_1",
        tombstonedBy: baseContext.actor.id,
        reason: "withdrawn production"
      }
    });
    await ledger.append({
      type: "evidence.governance.classified",
      version: 1,
      streamId: "evidence_ev_cred_risk",
      context: { ...baseContext, causationId: credRiskDoc.ingestedEventId },
      payload: {
        evidenceId: "ev_cred_risk",
        evidenceEventId: credRiskDoc.ingestedEventId,
        contentHash: credRiskDoc.contentHash,
        policy: { policyId: "gov_policy_default", version: "1.0.0" },
        classifier: { kind: "human", actorId: baseContext.actor.id, label: baseContext.actor.label },
        tags: [{ tag: "credential_risk", confidence: 0.99, rationale: "contains access secrets" }]
      }
    });

    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider, embeddedTexts } = createSemanticConceptProvider();

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore,
      embeddingProvider: provider
    });

    expect(embeddedTexts).toEqual([
      "Clean interagency memorandum discussing uncompeted vendor arrangement for facility food services.",
      "Follow-up budget schedule confirming quarterly audit compliance for district detention facilities."
    ]);

    const passages = await transport.findNodesByLabel(workspaceId, "Passage");
    const cleanP0 = passages.find((n) => n.stableKey === "passage:ev_clean:parse_clean:0");
    const cleanP1 = passages.find((n) => n.stableKey === "passage:ev_clean:parse_clean:1");
    const cleanP2RestrictedOverlap = passages.find((n) => n.stableKey === "passage:ev_clean:parse_clean:2");
    const credShapedP0 = passages.find((n) => n.stableKey === "passage:ev_cred_shaped:parse_cred_shaped:0");
    const credRiskP0 = passages.find((n) => n.stableKey === "passage:ev_cred_risk:parse_cred_risk:0");

    expect(cleanP0?.vectors?.[CESTUS_PASSAGE_VECTOR_PROPERTY]).toBeDefined();
    expect(cleanP1?.vectors?.[CESTUS_PASSAGE_VECTOR_PROPERTY]).toBeDefined();
    expect(cleanP2RestrictedOverlap?.vectors).toBeUndefined();
    expect(credShapedP0?.vectors).toBeUndefined();
    expect(credRiskP0?.vectors).toBeUndefined();
    expect(passages.some((n) => n.properties.evidenceId === "ev_quarantined")).toBe(false);
    expect(passages.some((n) => n.properties.evidenceId === "ev_tombstoned")).toBe(false);
  });

  it("fails closed when a restricted extraction artifact is unreadable during embedding", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();

    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_clean",
      label: "clean.txt",
      parseJobId: "parse_clean",
      passages: ["Clean procurement summary."]
    });
    const { extractionHash } = await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_restricted",
      label: "restricted.txt",
      parseJobId: "parse_restricted",
      passages: ["Restricted text."]
    });
    await ledger.append({
      type: "evidence.quarantined",
      version: 1,
      streamId: "governance_ev_restricted",
      context: baseContext,
      payload: {
        evidenceId: "ev_restricted",
        quarantineId: "quarantine_c5_2",
        quarantinedBy: baseContext.actor.id,
        reason: "sealed",
        lockLevel: "all"
      }
    });
    derivativeStore.blobs.delete(extractionHash);

    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider, embeddedTexts } = createSemanticConceptProvider();

    await expect(
      rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events: await ledger.readAll(),
        blobStore,
        derivativeStore,
        embeddingProvider: provider
      })
    ).rejects.toThrow(/Restricted evidence extraction.*failing closed/i);
    expect(embeddedTexts).toHaveLength(0);
  });
});

describe("Native v0.0.23 RRF hybrid search, BM25 fallback, and C4 quarantine drop cleanup", () => {
  it("finds paraphrased passages with zero lexical overlap alongside exact BM25 matches and exposes hybrid stats", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();

    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_memo",
      label: "euphemistic-memo.txt",
      parseJobId: "parse_memo",
      passages: [
        "Director approved an uncompeted vendor arrangement for auxiliary detention lodging.",
        "Quarterly fleet maintenance log showed routine brake inspections."
      ]
    });
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_contract",
      label: "contract-ledger.txt",
      parseJobId: "parse_contract",
      passages: [
        "Contract IGSA-25-9901 invoice totaled $425,000 for detention bed capacity.",
        "Sole source justification signed by county procurement office."
      ]
    });

    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider } = createSemanticConceptProvider();

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore,
      embeddingProvider: provider
    });

    const scope: InvestigativeReadScope = {
      client: transport,
      databaseName: workspaceId,
      workspaceId,
      readEvents: () => ledger.readAll(),
      blobStore,
      derivativeStore,
      evidenceIds: ["ev_memo", "ev_contract"],
      authorizeLocalRead: () => {},
      embeddingProvider: provider
    };

    const results = await searchInvestigativePassagesBatch(scope, [
      { text: "sole source", limit: 4 },
      { text: "IGSA-25-9901 $425,000", limit: 2 }
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]?.retrievalMode).toBe("hybrid");
    expect(results[0]?.stats?.hybrid.queries).toBe(1);
    expect(results[0]?.stats?.hybrid.hits).toBeGreaterThanOrEqual(2);
    expect(results[0]?.stats?.bm25.queries).toBe(0);

    const soleSourceIds = results[0]!.hits.map((hit) => hit.passageId);
    expect(soleSourceIds).toContain("passage:ev_contract:parse_contract:1");
    expect(soleSourceIds).toContain("passage:ev_memo:parse_memo:0");

    const semanticOnlyHit = results[0]!.hits.find(
      (hit) => hit.passageId === "passage:ev_memo:parse_memo:0"
    );
    expect(semanticOnlyHit?.retrieval).toBe("hybrid");
    expect(semanticOnlyHit?.rrfScore).toBeGreaterThan(0);
    expect(semanticOnlyHit?.vectorDistance).toBeDefined();
    expect(semanticOnlyHit?.bm25Score).toBeUndefined();

    expect(results[1]?.retrievalMode).toBe("hybrid");
    expect(results[1]!.hits[0]?.passageId).toBe("passage:ev_contract:parse_contract:0");

    const memoDoc = (await ledger.readAll()).find(
      (event): event is Extract<KnowledgeEvent, { type: "evidence.ingested" }> =>
        event.type === "evidence.ingested" && event.payload.evidenceId === "ev_memo"
    )!;
    const savedBytes = blobStore.blobs.get(memoDoc.payload.contentHash as ContentHash)!;
    blobStore.blobs.set(memoDoc.payload.contentHash as ContentHash, Buffer.from("TAMPERED BYTES"));
    await expect(
      searchInvestigativePassagesBatch(scope, [{ text: "sole source", limit: 2 }])
    ).rejects.toThrow("Helix passage bytes do not match canonical hashes.");
    blobStore.blobs.set(memoDoc.payload.contentHash as ContentHash, savedBytes);
  });

  it("falls back gracefully to BM25 when embeddingProvider is absent or Passage.embedding index is inactive", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();

    const { contentHash, extractionHash } = await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_fallback",
      label: "fallback.txt",
      parseJobId: "parse_fallback",
      passages: ["IGSA-25-9901 detention agreement renewal notice."]
    });
    const events = await ledger.readAll();
    const parseEvent = events.find((e) => e.type === "ingestion.parse.completed")!;

    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events,
      blobStore,
      derivativeStore
    });
    expect(transport.installedVectorIndexes()).toHaveLength(0);

    const bm25StubClient = {
      async executeRead<R>(batch: Parameters<InMemoryHelixGraphTransport["executeRead"]>[0]): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes("text_search_nodes")) {
          return {
            passages: [
              {
                $id: 99,
                $label: "Passage",
                $score: 3.2,
                _db: workspaceId,
                stableKey: "passage:ev_fallback:parse_fallback:0",
                evidenceId: "ev_fallback",
                sourceId: "ev_fallback",
                contentHash,
                extractionId: "parse_fallback",
                extractionContentHash: extractionHash,
                authorityId: parseEvent.id,
                passageIndex: 0,
                locator: JSON.stringify({
                  kind: "text",
                  block: 1,
                  start: 0,
                  end: "IGSA-25-9901 detention agreement renewal notice.".length
                }),
                text: "IGSA-25-9901 detention agreement renewal notice."
              }
            ]
          } as R;
        }
        return transport.executeRead<R>(batch);
      },
      executeRawRead: transport.executeRawRead.bind(transport)
    };

    const bm25OnlyResults = await searchInvestigativePassagesBatch(
      {
        client: bm25StubClient,
        databaseName: workspaceId,
        workspaceId,
        readEvents: () => ledger.readAll(),
        blobStore,
        derivativeStore,
        evidenceIds: ["ev_fallback"],
        authorizeLocalRead: () => {}
      },
      [{ text: "IGSA-25-9901", limit: 2 }]
    );
    expect(bm25OnlyResults[0]?.retrievalMode).toBe("bm25");
    expect(bm25OnlyResults[0]?.stats?.bm25).toEqual({ queries: 1, hits: 1 });
    expect(bm25OnlyResults[0]?.stats?.hybrid).toEqual({ queries: 0, hits: 0 });

    const { provider } = createSemanticConceptProvider();
    const indexMissingFallbackResults = await searchInvestigativePassagesBatch(
      {
        client: bm25StubClient,
        databaseName: workspaceId,
        workspaceId,
        readEvents: () => ledger.readAll(),
        blobStore,
        derivativeStore,
        evidenceIds: ["ev_fallback"],
        authorizeLocalRead: () => {},
        embeddingProvider: provider
      },
      [{ text: "IGSA-25-9901", limit: 2 }]
    );
    expect(indexMissingFallbackResults[0]?.retrievalMode).toBe("bm25");
    expect(indexMissingFallbackResults[0]?.hits).toHaveLength(1);
    expect(indexMissingFallbackResults[0]?.stats?.bm25).toEqual({ queries: 1, hits: 1 });
    expect(indexMissingFallbackResults[0]?.stats?.hybrid).toEqual({ queries: 0, hits: 0 });
  });

  it("deletes quarantined document passages and vectors via C4 targeted drop and evicts cached embeddings", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cestus-c5-quarantine-"));
    try {
      const cache = new ContentAddressedEmbeddingCache(tmpDir);
      const ledger = new InMemoryEventLedger();
      const blobStore = new MemoryBlobStore();
      const derivativeStore = new MemoryBlobStore();

      const docA = await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_alpha",
        label: "alpha.txt",
        parseJobId: "parse_alpha",
        passages: ["Uncompeted vendor arrangement in district alpha."]
      });
      await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_beta",
        label: "beta.txt",
        parseJobId: "parse_beta",
        passages: ["Single-provider direct award in district beta."]
      });

      const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
      const { provider } = createSemanticConceptProvider();

      await syncLedgerToHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        blobStore,
        derivativeStore,
        embeddingProvider: provider,
        embeddingCache: cache
      });

      const alphaCacheKey = computePassageEmbeddingCacheKey({
        modelId: provider.modelId,
        dimensions: provider.dimensions,
        extractionContentHash: docA.extractionHash,
        passageIndex: 0,
        text: "Uncompeted vendor arrangement in district alpha."
      });
      expect(await cache.get(alphaCacheKey, provider.dimensions)).toBeDefined();

      await ledger.append({
        type: "evidence.quarantined",
        version: 1,
        streamId: "governance_ev_alpha",
        context: baseContext,
        payload: {
          evidenceId: "ev_alpha",
          quarantineId: "quarantine_c5_3",
          quarantinedBy: baseContext.actor.id,
          reason: "restricted after intake",
          lockLevel: "all"
        }
      });

      const dropDbSpy = vi.spyOn(transport, "dropDatabase");
      await syncLedgerToHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        blobStore,
        derivativeStore,
        embeddingProvider: provider,
        embeddingCache: cache
      });
      expect(dropDbSpy).not.toHaveBeenCalled();

      const remainingPassages = await transport.findNodesByLabel(workspaceId, "Passage");
      expect(remainingPassages.some((n) => n.properties.evidenceId === "ev_alpha")).toBe(false);
      expect(remainingPassages.some((n) => n.properties.evidenceId === "ev_beta")).toBe(true);
      expect(await cache.get(alphaCacheKey, provider.dimensions)).toBeUndefined();

      const results = await searchInvestigativePassagesBatch(
        {
          client: transport,
          databaseName: workspaceId,
          workspaceId,
          readEvents: () => ledger.readAll(),
          blobStore,
          derivativeStore,
          evidenceIds: ["ev_alpha", "ev_beta"],
          authorizeLocalRead: () => {},
          embeddingProvider: provider
        },
        [{ text: "sole source", limit: 4 }]
      );
      expect(results[0]!.hits.map((hit) => hit.evidenceId)).toEqual(["ev_beta"]);

      const betaIngested = (await ledger.readAll()).find(
        (event): event is Extract<KnowledgeEvent, { type: "evidence.ingested" }> =>
          event.type === "evidence.ingested" && event.payload.evidenceId === "ev_beta"
      )!;
      await ledger.append({
        type: "evidence.governance.classified",
        version: 1,
        streamId: "evidence_ev_beta",
        context: { ...baseContext, causationId: betaIngested.id },
        payload: {
          evidenceId: "ev_beta",
          evidenceEventId: betaIngested.id,
          contentHash: betaIngested.payload.contentHash,
          policy: { policyId: "gov_policy_default", version: "1.0.0" },
          classifier: { kind: "human", actorId: baseContext.actor.id, label: baseContext.actor.label },
          tags: [{ tag: "credential_risk", confidence: 0.99, rationale: "flagged after intake" }]
        }
      });
      await syncLedgerToHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        blobStore,
        derivativeStore,
        embeddingProvider: provider,
        embeddingCache: cache
      });
      const passagesAfterCredRisk = await transport.findNodesByLabel(workspaceId, "Passage");
      const betaPassage = passagesAfterCredRisk.find((n) => n.properties.evidenceId === "ev_beta");
      expect(betaPassage?.vectors).toBeUndefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("documents optional loopback zero-egress T5600 embeddings profile without breaking default compose", async () => {
    const compose = await readFile(path.join(repoRoot, "ops/helix/docker-compose.yml"), "utf8");
    expect(compose).toContain("profiles:");
    expect(compose).toContain("- embeddings");
    expect(compose).toContain("127.0.0.1:${HELIX_EMBEDDINGS_HOST_PORT:-8082}:8080");
    expect(compose).toContain("BAAI/bge-small-en-v1.5");
    expect(compose).toContain('HF_HUB_OFFLINE: "${HF_HUB_OFFLINE:-1}"');
    expect(compose).toContain('DO_NOT_TRACK: "1"');
    expect(compose).toContain('HF_HUB_DISABLE_TELEMETRY: "1"');
    expect(compose).toContain('"--auto-truncate"');

    const runbook = await readFile(path.join(repoRoot, "docs/ops/helix-t5600.md"), "utf8");
    expect(runbook).toContain("--profile embeddings");
    expect(runbook).toContain("--auto-truncate");
    expect(runbook).toContain("BAAI/bge-small-en-v1.5");
    expect(runbook).toContain("HF_HUB_OFFLINE=1");
    expect(runbook).toContain("127.0.0.1:8082");
    expect(runbook).toContain("CESTUS_EMBEDDINGS_BASE_URL");
    expect(runbook).toContain("CESTUS_EMBEDDINGS_MAX_INPUT_CHARS");
  });

  it("enforces timeout deadline across stalled response body consumption", async () => {
    const stalledFetch: typeof fetch = async (_input, init) => {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        body: { cancel: async () => {} },
        json: () =>
          new Promise((resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
            setTimeout(() => {
              resolve({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
            }, 500);
          })
      } as unknown as Response;
    };

    const provider = createLoopbackEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8082",
      modelId: "local-stall-test",
      dimensions: 4,
      timeoutMs: 40,
      fetchImpl: stalledFetch
    });

    await expect(provider.embedBatch(["slow response body"])).rejects.toMatchObject({
      name: "HelixEmbeddingError",
      code: "embedding_timeout"
    });
  });

  it("resolves opt-in loopback embedding provider from env and wires it into workspace-ops rebuild", async () => {
    expect(resolveLocalEmbeddingProviderFromEnv({})).toBeUndefined();
    expect(() =>
      resolveLocalEmbeddingProviderFromEnv({
        CESTUS_EMBEDDINGS_BASE_URL: "https://api.openai.com"
      })
    ).toThrow(HelixEmbeddingError);
    expect(() =>
      resolveLocalEmbeddingProviderFromEnv({
        CESTUS_EMBEDDINGS_BASE_URL: "http://127.0.0.1:8082",
        CESTUS_EMBEDDINGS_DIMENSIONS: "not-a-number"
      })
    ).toThrow(HelixEmbeddingError);

    const resolved = resolveLocalEmbeddingProviderFromEnv({
      CESTUS_EMBEDDINGS_BASE_URL: "http://127.0.0.1:8082",
      CESTUS_EMBEDDINGS_MODEL: "BAAI/bge-small-en-v1.5",
      CESTUS_EMBEDDINGS_DIMENSIONS: "384"
    });
    expect(resolved?.modelId).toBe("BAAI/bge-small-en-v1.5");
    expect(resolved?.dimensions).toBe(384);

    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_ops_rebuild",
      label: "ops.txt",
      parseJobId: "parse_ops",
      passages: ["Uncompeted vendor arrangement for county fleet support."]
    });
    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider } = createSemanticConceptProvider();
    const builder = createHelixProjectionBuilder({
      projectionName: "helix-graph",
      databaseName: workspaceId,
      transport,
      blobStore,
      derivativeStore,
      embeddingProvider: provider
    });
    const artifacts = await builder.build(await ledger.readAll());
    const manifest = JSON.parse(artifacts["projection.json"]!) as {
      embeddingModelId?: string;
      embeddingDimensions?: number;
    };
    expect(manifest.embeddingModelId).toBe(provider.modelId);
    expect(manifest.embeddingDimensions).toBe(provider.dimensions);
    expect(transport.installedVectorIndexes()).toHaveLength(1);
  });

  it("handles 384d -> BM25-only -> 768d reactivation on single tenant and fails closed pre-drop on shared tenant conflict", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_reactivate",
      label: "reactivate.txt",
      parseJobId: "parse_reactivate",
      passages: ["Detention contract amendment and vendor notice."]
    });
    const events = await ledger.readAll();

    const makeProvider = (modelId: string, dimensions: number): LocalEmbeddingProvider => ({
      modelId,
      dimensions,
      async embedBatch(texts) {
        return texts.map(() => {
          const vec = new Float32Array(dimensions);
          vec[0] = 1;
          return vec;
        });
      }
    });

    const singleTransport = new InMemoryHelixGraphTransport({ env: helixEnv });
    await rebuildHelixFromLedger({
      transport: singleTransport,
      databaseName: workspaceId,
      events,
      blobStore,
      derivativeStore,
      embeddingProvider: makeProvider("local-model-4d", 4)
    });
    expect(singleTransport.installedVectorIndexes()[0]?.dimension).toBe(4);

    await rebuildHelixFromLedger({
      transport: singleTransport,
      databaseName: workspaceId,
      events,
      blobStore,
      derivativeStore
    });
    expect(singleTransport.installedVectorIndexes()).toHaveLength(0);

    await rebuildHelixFromLedger({
      transport: singleTransport,
      databaseName: workspaceId,
      events,
      blobStore,
      derivativeStore,
      embeddingProvider: makeProvider("local-model-8d", 8)
    });
    expect(singleTransport.installedVectorIndexes()[0]?.dimension).toBe(8);
    const passages8d = await singleTransport.findNodesByLabel(workspaceId, "Passage");
    expect(passages8d[0]?.vectors?.[CESTUS_PASSAGE_VECTOR_PROPERTY]).toHaveLength(8);

    const sharedTransport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const tenantA = "ws_tenant_a";
    const tenantB = "ws_tenant_b";
    await rebuildHelixFromLedger({
      transport: sharedTransport,
      databaseName: tenantA,
      events,
      blobStore,
      derivativeStore,
      embeddingProvider: makeProvider("local-model-4d", 4)
    });
    await rebuildHelixFromLedger({
      transport: sharedTransport,
      databaseName: tenantB,
      events,
      blobStore,
      derivativeStore,
      embeddingProvider: makeProvider("local-model-4d", 4)
    });
    await rebuildHelixFromLedger({
      transport: sharedTransport,
      databaseName: tenantB,
      events,
      blobStore,
      derivativeStore
    });
    expect(sharedTransport.installedVectorIndexes()[0]?.dimension).toBe(4);

    await expect(
      rebuildHelixFromLedger({
        transport: sharedTransport,
        databaseName: tenantB,
        events,
        blobStore,
        derivativeStore,
        embeddingProvider: makeProvider("local-model-8d", 8)
      })
    ).rejects.toThrow(HelixVectorIndexError);

    expect(sharedTransport.installedVectorIndexes()[0]?.dimension).toBe(4);
    expect((await sharedTransport.findNodesByLabel(tenantB, "_AppendOnlyWatermark")).length).toBeGreaterThan(0);
    expect((await sharedTransport.findNodesByLabel(tenantA, "Passage"))[0]?.vectors?.[CESTUS_PASSAGE_VECTOR_PROPERTY]).toHaveLength(4);
  });

  it("requires explicit ledger rebuild when activating embeddings on an existing BM25-only projection", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_bm25_existing",
      label: "existing.txt",
      parseJobId: "parse_existing",
      passages: ["Uncompeted vendor arrangement for county transport."]
    });
    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    await syncLedgerToHelix({
      transport,
      databaseName: workspaceId,
      ledger,
      blobStore,
      derivativeStore
    });
    expect(transport.installedVectorIndexes()).toHaveLength(0);

    const { provider } = createSemanticConceptProvider();
    await expect(
      syncLedgerToHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        blobStore,
        derivativeStore,
        embeddingProvider: provider
      })
    ).rejects.toThrow("Helix embedding activation on an existing projection requires an explicit ledger rebuild.");
    expect(transport.installedVectorIndexes()).toHaveLength(0);
  });

  it("falls back to BM25 instead of mixing vectors when query model differs from projection model at same dimension", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();
    const { contentHash, extractionHash } = await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_model_mismatch",
      label: "mismatch.txt",
      parseJobId: "parse_mismatch",
      passages: ["IGSA-25-9901 detention agreement renewal notice."]
    });
    const events = await ledger.readAll();
    const parseEvent = events.find((e) => e.type === "ingestion.parse.completed")!;
    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider: corpusProvider } = createSemanticConceptProvider();

    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events,
      blobStore,
      derivativeStore,
      embeddingProvider: corpusProvider
    });

    const mismatchedCalls: string[][] = [];
    const mismatchedProvider: LocalEmbeddingProvider = {
      modelId: "different-local-model-same-dim",
      dimensions: corpusProvider.dimensions,
      async embedBatch(texts) {
        mismatchedCalls.push([...texts]);
        return texts.map(() => new Float32Array([0, 0, 0, 1]));
      }
    };

    const bm25AwareClient = {
      async executeRead<R>(batch: Parameters<InMemoryHelixGraphTransport["executeRead"]>[0]): Promise<R> {
        const json = batch.toQueryJson();
        if (json.includes("text_search_nodes")) {
          return {
            passages: [
              {
                $id: 77,
                $label: "Passage",
                $score: 2.5,
                _db: workspaceId,
                stableKey: "passage:ev_model_mismatch:parse_mismatch:0",
                evidenceId: "ev_model_mismatch",
                sourceId: "ev_model_mismatch",
                contentHash,
                extractionId: "parse_mismatch",
                extractionContentHash: extractionHash,
                authorityId: parseEvent.id,
                passageIndex: 0,
                locator: JSON.stringify({
                  kind: "text",
                  block: 1,
                  start: 0,
                  end: "IGSA-25-9901 detention agreement renewal notice.".length
                }),
                text: "IGSA-25-9901 detention agreement renewal notice."
              }
            ]
          } as R;
        }
        return transport.executeRead<R>(batch);
      },
      executeRawRead: transport.executeRawRead.bind(transport)
    };

    const results = await searchInvestigativePassagesBatch(
      {
        client: bm25AwareClient,
        databaseName: workspaceId,
        workspaceId,
        readEvents: () => ledger.readAll(),
        blobStore,
        derivativeStore,
        evidenceIds: ["ev_model_mismatch"],
        authorizeLocalRead: () => {},
        embeddingProvider: mismatchedProvider
      },
      [{ text: "IGSA-25-9901", limit: 2 }]
    );

    expect(mismatchedCalls).toHaveLength(0);
    expect(results[0]?.retrievalMode).toBe("bm25");
    expect(results[0]?.stats?.hybrid.queries).toBe(0);
    expect(results[0]?.stats?.bm25.queries).toBe(1);
    expect(results[0]?.hits).toHaveLength(1);
  });

  it("keeps truncated=true when capped hybrid search filters to a selected document and runs lexical recovery", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();

    const fillerPassages: string[] = [];
    for (let i = 0; i < 70; i += 1) {
      fillerPassages.push(`Sole source procurement dossier entry number ${i}.`);
    }
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_other_docs",
      label: "other.txt",
      parseJobId: "parse_other",
      passages: fillerPassages
    });
    await appendParsedDocument({
      ledger,
      blobStore,
      derivativeStore,
      evidenceId: "ev_target_doc",
      label: "target.txt",
      parseJobId: "parse_target",
      passages: ["Uncompeted vendor arrangement for county lodging with no exact terms."]
    });

    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider } = createSemanticConceptProvider();
    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore,
      embeddingProvider: provider
    });

    const results = await searchInvestigativePassagesBatch(
      {
        client: transport,
        databaseName: workspaceId,
        workspaceId,
        readEvents: () => ledger.readAll(),
        blobStore,
        derivativeStore,
        evidenceIds: ["ev_target_doc"],
        authorizeLocalRead: () => {},
        embeddingProvider: provider
      },
      [{ text: "sole source", evidenceId: "ev_target_doc", limit: 2 }]
    );

    expect(results[0]?.retrievalMode).toBe("hybrid");
    expect(results[0]?.truncated).toBe(true);
  });

  it("blocks newly ingested copies of previously quarantined text during scoped incremental sync without readAll", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cestus-c5-scoped-sync-"));
    const ledger = new SQLiteEventLedger(path.join(tmpDir, "ledger.sqlite"));
    try {
      const blobStore = new MemoryBlobStore();
      const derivativeStore = new MemoryBlobStore();
      const quarantinedSentence =
        "Confidential informant operational roster for special district review board.";

      await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_orig_quarantined",
        label: "orig.txt",
        parseJobId: "parse_orig",
        passages: [quarantinedSentence]
      });
      await ledger.append({
        type: "evidence.quarantined",
        version: 1,
        streamId: "governance_ev_orig_quarantined",
        context: baseContext,
        payload: {
          evidenceId: "ev_orig_quarantined",
          quarantineId: "quarantine_prior_scoped",
          quarantinedBy: baseContext.actor.id,
          reason: "withheld source",
          lockLevel: "all"
        }
      });

      const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
      const { provider, embeddedTexts } = createSemanticConceptProvider();
      await syncLedgerToHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        blobStore,
        derivativeStore,
        embeddingProvider: provider
      });
      embeddedTexts.length = 0;

      await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_new_copy",
        label: "new-copy.txt",
        parseJobId: "parse_new_copy",
        passages: [quarantinedSentence]
      });
      await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_new_clean",
        label: "new-clean.txt",
        parseJobId: "parse_new_clean",
        passages: ["Routine public county board agenda for August procurement hearing."]
      });

      const readAllSpy = vi
        .spyOn(ledger, "readAll")
        .mockRejectedValue(new Error("Scoped sync must not read full ledger history."));
      await syncLedgerToHelix({
        transport,
        databaseName: workspaceId,
        ledger,
        blobStore,
        derivativeStore,
        embeddingProvider: provider
      }).finally(() => readAllSpy.mockRestore());

      expect(embeddedTexts).toEqual([
        "Routine public county board agenda for August procurement hearing."
      ]);
      expect(embeddedTexts.some((t: string) => t.includes("Confidential informant"))).toBe(false);

      const passages = await transport.findNodesByLabel(workspaceId, "Passage");
      const copiedNode = passages.find((n) => n.stableKey === "passage:ev_new_copy:parse_new_copy:0");
      const cleanNode = passages.find((n) => n.stableKey === "passage:ev_new_clean:parse_new_clean:0");
      expect(copiedNode?.vectors).toBeUndefined();
      expect(cleanNode?.vectors?.[CESTUS_PASSAGE_VECTOR_PROPERTY]).toHaveLength(4);
    } finally {
      ledger.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("proactively bounds >512-token embedding inputs and recovers from HTTP 413 via batch split and bounded per-item truncation", async () => {
    expect(truncateEmbeddingInputText("short text", 100)).toBe("short text");
    const wordCut = truncateEmbeddingInputText("alpha beta gamma delta epsilon", 20);
    expect(wordCut.length).toBeLessThanOrEqual(20);
    expect(wordCut).toBe("alpha beta gamma");

    const emojiText = "a".repeat(19) + "\u{1F600}" + "b".repeat(10);
    const emojiCut = truncateEmbeddingInputText(emojiText, 20);
    expect(emojiCut).toBe("a".repeat(19));
    expect(() => truncateEmbeddingInputText("abc", 0)).toThrow(HelixEmbeddingError);

    const hugePassage = Array.from({ length: 650 }, (_, index) => `token${index} detention`).join(" ");
    expect(hugePassage.length).toBeGreaterThan(6_800);

    const wireInputs: string[][] = [];
    const redirects: Array<RequestRedirect | undefined> = [];
    const proactiveFetch = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      redirects.push(init?.redirect);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      wireInputs.push(parsed.input);
      return new Response(
        JSON.stringify({
          data: parsed.input.map((text, index) => ({
            index,
            embedding: [text.length, 1, 0, 0]
          }))
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const proactiveProvider = createLoopbackEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8082",
      modelId: "BAAI/bge-small-en-v1.5",
      dimensions: 4,
      fetchImpl: proactiveFetch
    });
    const proactiveVectors = await proactiveProvider.embedBatch(["brief memo", hugePassage]);
    expect(proactiveVectors).toHaveLength(2);
    expect(wireInputs).toHaveLength(1);
    expect(wireInputs[0]![0]).toBe("brief memo");
    expect(wireInputs[0]![1]!.length).toBeLessThanOrEqual(DEFAULT_LOCAL_EMBEDDING_MAX_INPUT_CHARS);
    expect(redirects.every((redirect) => redirect === "error")).toBe(true);

    const denseInput = Array.from({ length: 450 }, (_, i) => `x${i}`).join(",");
    const fallbackCalls: string[][] = [];
    const fallbackFetch = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      expect(init?.redirect).toBe("error");
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
      fallbackCalls.push(parsed.input);
      if (parsed.input.some((text) => text.length > 350)) {
        return new Response("Input validation error: inputs must have less than 512 tokens", { status: 413 });
      }
      return new Response(
        JSON.stringify({
          data: parsed.input.map((text, index) => ({
            index,
            embedding: [text.length, 0.5, 0.25, 0]
          }))
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const fallbackProvider = createLoopbackEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8082",
      modelId: "BAAI/bge-small-en-v1.5",
      dimensions: 4,
      maxBatchSize: 4,
      maxInputChars: 1_200,
      fetchImpl: fallbackFetch
    });

    const recovered = await fallbackProvider.embedBatch(["ok-one", denseInput, "ok-two"]);
    expect(recovered).toHaveLength(3);
    expect(recovered[0]![0]).toBe("ok-one".length);
    expect(recovered[1]![0]).toBeLessThanOrEqual(350);
    expect(recovered[1]![0]).toBeGreaterThan(0);
    expect(recovered[2]![0]).toBe("ok-two".length);
    expect(fallbackCalls.some((batch) => batch.length === 1 && batch[0]!.length <= 350)).toBe(true);

    const always413Fetch = vi.fn<typeof fetch>().mockImplementation(
      async () => new Response("Payload Too Large", { status: 413 })
    );
    const boundedFailProvider = createLoopbackEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8082",
      modelId: "BAAI/bge-small-en-v1.5",
      dimensions: 4,
      maxInputChars: 500,
      fetchImpl: always413Fetch
    });
    await expect(boundedFailProvider.embedBatch(["a".repeat(500)])).rejects.toMatchObject({
      name: "HelixEmbeddingError",
      code: "embedding_endpoint_error"
    });
    expect(always413Fetch).toHaveBeenCalledTimes(7);

    const failFast400Fetch = vi.fn<typeof fetch>().mockImplementation(
      async () => new Response("Bad Request", { status: 400 })
    );
    const failFastProvider = createLoopbackEmbeddingProvider({
      baseUrl: "http://127.0.0.1:8082",
      modelId: "BAAI/bge-small-en-v1.5",
      dimensions: 4,
      fetchImpl: failFast400Fetch
    });
    await expect(failFastProvider.embedBatch(["ok", "still-ok"])).rejects.toMatchObject({
      code: "embedding_endpoint_error"
    });
    expect(failFast400Fetch).toHaveBeenCalledTimes(1);

    const fromEnv = resolveLocalEmbeddingProviderFromEnv({
      CESTUS_EMBEDDINGS_BASE_URL: "http://127.0.0.1:8082",
      CESTUS_EMBEDDINGS_MAX_INPUT_CHARS: "900"
    });
    expect(fromEnv?.maxInputChars).toBe(900);
    expect(() =>
      resolveLocalEmbeddingProviderFromEnv({
        CESTUS_EMBEDDINGS_BASE_URL: "http://127.0.0.1:8082",
        CESTUS_EMBEDDINGS_MAX_INPUT_CHARS: "0"
      })
    ).toThrow(HelixEmbeddingError);
  });

  it("embeds only the latest completed extraction when a legacy cell-level XLSX extraction has been superseded", async () => {
    const ledger = new InMemoryEventLedger();
    const blobStore = new MemoryBlobStore();
    const derivativeStore = new MemoryBlobStore();

    const contentHash = blobStore.put("synthetic-xlsx-bytes");
    const legacyArtifact = extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_xlsx_legacy",
      evidenceId: "ev_xlsx_upgrade",
      sourceContentHash: contentHash,
      extractor: { name: "cestus-local-extraction", version: "1.1.0" },
      format: "xlsx",
      text: "Orange County\n\n45721",
      passages: [
        { locator: { kind: "xlsx", sheet: 1, row: 2, column: 1, valueView: "cached" }, text: "Orange County" },
        { locator: { kind: "xlsx", sheet: 1, row: 2, column: 2, valueView: "cached" }, text: "45721" }
      ]
    });
    const upgradedArtifact = extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_xlsx_row_v14",
      evidenceId: "ev_xlsx_upgrade",
      sourceContentHash: contentHash,
      extractor: localExtractorIdentity,
      format: "xlsx",
      text: "Agency: Orange County\nSigned Date: 2025-03-05",
      passages: [
        {
          locator: {
            kind: "xlsx",
            sheet: "Sheet1",
            headerRow: 1,
            row: 2,
            columnStart: 1,
            columnEnd: 2,
            headers: ["Agency", "Signed Date"],
            omittedColumns: [],
            cells: [
              { column: 1, header: "Agency", value: "Orange County" },
              { column: 2, header: "Signed Date", value: "2025-03-05" }
            ]
          },
          text: "Agency: Orange County\nSigned Date: 2025-03-05"
        }
      ]
    });
    const legacyHash = derivativeStore.put(JSON.stringify(legacyArtifact));
    const upgradedHash = derivativeStore.put(JSON.stringify(upgradedArtifact));

    await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_xlsx_upgrade",
      context: baseContext,
      payload: {
        evidenceId: "ev_xlsx_upgrade",
        source: { kind: "file", label: "agreements.xlsx" },
        contentHash,
        mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sizeBytes: 20
      }
    });
    await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: "parse_parse_xlsx_legacy",
      context: baseContext,
      payload: {
        parseJobId: "parse_xlsx_legacy",
        sourceCollectionId: "src_xlsx",
        importBatchId: "imp_xlsx",
        evidenceId: "ev_xlsx_upgrade",
        lane: "local",
        parser: { name: "cestus-local-extraction", version: "1.1.0" },
        outputHash: legacyHash,
        outputMediaType: extractionMediaType,
        completedAt: "2026-08-05T12:00:01.000Z"
      }
    });
    await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: "parse_parse_xlsx_row_v14",
      context: baseContext,
      payload: {
        parseJobId: "parse_xlsx_row_v14",
        sourceCollectionId: "src_xlsx",
        importBatchId: "imp_xlsx",
        evidenceId: "ev_xlsx_upgrade",
        lane: "local",
        parser: { ...localExtractorIdentity },
        outputHash: upgradedHash,
        outputMediaType: extractionMediaType,
        completedAt: "2026-08-05T12:05:00.000Z"
      }
    });

    const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
    const { provider, embeddedTexts } = createSemanticConceptProvider();
    await rebuildHelixFromLedger({
      transport,
      databaseName: workspaceId,
      events: await ledger.readAll(),
      blobStore,
      derivativeStore,
      embeddingProvider: provider
    });

    expect(embeddedTexts).toEqual(["Agency: Orange County\nSigned Date: 2025-03-05"]);
    const passages = await transport.findNodesByLabel(workspaceId, "Passage");
    expect(passages.find((node) => node.stableKey === "passage:ev_xlsx_upgrade:parse_xlsx_legacy:0")?.vectors).toBeUndefined();
    expect(
      passages.find((node) => node.stableKey === "passage:ev_xlsx_upgrade:parse_xlsx_row_v14:0")?.vectors?.[
        CESTUS_PASSAGE_VECTOR_PROPERTY
      ]
    ).toHaveLength(4);
  });

  it("namespaces embedding cache keys and projection identity by maxInputChars across rebuilds, syncs, and hybrid queries", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cestus-c5-maxchars-"));
    try {
      const cache = new ContentAddressedEmbeddingCache(tmpDir);
      const ledger = new InMemoryEventLedger();
      const blobStore = new MemoryBlobStore();
      const derivativeStore = new MemoryBlobStore();
      const longPassage = Array.from({ length: 160 }, (_, i) => `clause${i} detention`).join(" ");
      expect(longPassage.length).toBeGreaterThan(1_200);

      const doc = await appendParsedDocument({
        ledger,
        blobStore,
        derivativeStore,
        evidenceId: "ev_limit_doc",
        label: "limit.txt",
        parseJobId: "parse_limit_1",
        passages: [longPassage]
      });
      const parseEvent = (await ledger.readAll()).find(
        (event) => event.type === "ingestion.parse.completed" && event.payload.evidenceId === "ev_limit_doc"
      )!;

      const key1200 = computePassageEmbeddingCacheKey({
        modelId: "BAAI/bge-small-en-v1.5",
        dimensions: 4,
        extractionContentHash: "sha256:" + "1".repeat(64),
        passageIndex: 0,
        text: longPassage,
        maxInputChars: 1_200
      });
      const key900 = computePassageEmbeddingCacheKey({
        modelId: "BAAI/bge-small-en-v1.5",
        dimensions: 4,
        extractionContentHash: "sha256:" + "1".repeat(64),
        passageIndex: 0,
        text: longPassage,
        maxInputChars: 900
      });
      expect(key900).not.toBe(key1200);

      const seenLengths: number[] = [];
      const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
        for (const text of parsed.input) seenLengths.push(text.length);
        return new Response(
          JSON.stringify({
            data: parsed.input.map((text, index) => ({
              index,
              embedding: [text.length, 1, 0, 0]
            }))
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      });

      const provider1200 = createLoopbackEmbeddingProvider({
        baseUrl: "http://127.0.0.1:8082",
        modelId: "BAAI/bge-small-en-v1.5",
        dimensions: 4,
        maxInputChars: 1_200,
        fetchImpl: mockFetch
      });
      const provider900 = createLoopbackEmbeddingProvider({
        baseUrl: "http://127.0.0.1:8082",
        modelId: "BAAI/bge-small-en-v1.5",
        dimensions: 4,
        maxInputChars: 900,
        fetchImpl: mockFetch
      });

      const transport = new InMemoryHelixGraphTransport({ env: helixEnv });
      const rebuilt1200 = await rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events: await ledger.readAll(),
        blobStore,
        derivativeStore,
        embeddingProvider: provider1200,
        embeddingCache: cache
      });
      expect(rebuilt1200.embeddingMaxInputChars).toBe(1_200);
      expect(seenLengths).toHaveLength(1);
      expect(seenLengths[0]).toBeLessThanOrEqual(1_200);
      expect(seenLengths[0]).toBeGreaterThan(900);

      await expect(
        syncLedgerToHelix({
          transport,
          databaseName: workspaceId,
          ledger,
          blobStore,
          derivativeStore,
          embeddingProvider: provider900,
          embeddingCache: cache
        })
      ).rejects.toThrow(/rebuild/i);

      const bm25Client = {
        async executeRead<R>(batch: Parameters<InMemoryHelixGraphTransport["executeRead"]>[0]): Promise<R> {
          if (batch.toQueryJson().includes("text_search_nodes")) {
            return {
              passages: [
                {
                  $id: 91,
                  $label: "Passage",
                  $score: 2.0,
                  _db: workspaceId,
                  stableKey: "passage:ev_limit_doc:parse_limit_1:0",
                  evidenceId: "ev_limit_doc",
                  sourceId: "ev_limit_doc",
                  contentHash: doc.contentHash,
                  extractionId: "parse_limit_1",
                  extractionContentHash: doc.extractionHash,
                  authorityId: parseEvent.id,
                  passageIndex: 0,
                  locator: JSON.stringify({ kind: "text", block: 1, start: 0, end: longPassage.length }),
                  text: longPassage
                }
              ]
            } as R;
          }
          return transport.executeRead<R>(batch);
        },
        executeRawRead: transport.executeRawRead.bind(transport)
      };

      const queryResults = await searchInvestigativePassagesBatch(
        {
          client: bm25Client,
          databaseName: workspaceId,
          workspaceId,
          readEvents: () => ledger.readAll(),
          blobStore,
          derivativeStore,
          evidenceIds: ["ev_limit_doc"],
          authorizeLocalRead: () => {},
          embeddingProvider: provider900
        },
        [{ text: "detention", limit: 2 }]
      );
      expect(queryResults[0]?.retrievalMode).toBe("bm25");
      expect(seenLengths).toHaveLength(1);

      const rebuilt900 = await rebuildHelixFromLedger({
        transport,
        databaseName: workspaceId,
        events: await ledger.readAll(),
        blobStore,
        derivativeStore,
        embeddingProvider: provider900,
        embeddingCache: cache
      });
      expect(rebuilt900.embeddingMaxInputChars).toBe(900);
      expect(seenLengths).toHaveLength(2);
      expect(seenLengths[1]).toBeLessThanOrEqual(900);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
