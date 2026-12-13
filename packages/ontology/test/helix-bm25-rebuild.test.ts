import type { ReadBatch } from "@helix-db/helix-db";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixTextIndexError,
  InMemoryHelixGraphTransport,
  helixTextQueryTokens,
  helixTextTokens,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../src/blob-store.js";
import type { AppendableKnowledgeEvent } from "../src/contracts.js";
import { InMemoryEventLedger } from "../src/event-ledger.js";
import { extractionMediaType, localExtractorIdentity } from "../src/extraction-contracts.js";
import { rebuildHelixFromLedger, syncLedgerToHelix } from "../src/helix-adapter.js";
import { queryHelixPassages, queryHelixPassagesByBm25 } from "../src/helix-text-query.js";

const actor = { id: "actor_test", kind: "human" as const, label: "Test Investigator" };
const databaseName = "ws_bm25";
const producer = { agencyId: "agency_seminole", name: "Seminole County Sheriff" };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("passage retrieval across projection rebuild", () => {
  it("finds a known production added after a legacy link without rebuilding", async () => {
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-bm25-reimport-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    const transport = new InMemoryHelixGraphTransport();
    const client = stubbedBm25Client(transport);
    const evidenceId = "ev_reimport";
    const contentHash = await ingestPassage(ledger, blobStore, derivativeStore, evidenceId, "The task force agreement.", "src_legacy");
    const projection = { databaseName, blobStore, derivativeStore, transport, incrementalOnly: true };
    await syncLedgerToHelix({ ...projection, events: await ledger.readAll() });
    expect((await queryHelixPassages(client, { databaseName, terms: ["task force"] })).hits[0]?.agencyName).toBeNull();

    await ledger.append({ type: "ingestion.source.registered", version: 1, streamId: "src_seminole", context: ctx("corr_reimport_registration"),
      payload: { sourceCollectionId: "src_seminole", label: "Known production", producer, mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" }, rootUri: "file:///synthetic/known", workspaceUri: "file:///synthetic" } });
    await ledger.append({ type: "ingestion.evidence.linked", version: 1, streamId: "imp_reimport", context: ctx("corr_reimport"),
      payload: { sourceCollectionId: "src_seminole", importBatchId: "imp_reimport", evidenceId, contentHash, producer,
        occurrenceIds: ["occ_reimport"] } });
    const events = await ledger.readAll();
    await syncLedgerToHelix({ ...projection, events });
    const contains = () => queryHelixPassages(client, { databaseName, terms: ["task force"], agency: producer.name });
    const bm25 = () => queryHelixPassagesByBm25(client, { databaseName, query: "task force", agency: producer.name });
    const expected = { evidenceId, sourceCollectionId: "src_seminole", agencyName: producer.name, producerAgencyId: producer.agencyId };
    expect((await contains()).hits).toMatchObject([expected]);
    expect((await bm25()).hits).toMatchObject([expected]);
    await rebuildHelixFromLedger({ ...projection, events });
    expect((await contains()).hits).toMatchObject([expected]);
    expect((await bm25()).hits).toMatchObject([expected]);
  });

  it("returns the same contains and BM25 stable keys after a drop and rebuild", async () => {
    const ledger = new InMemoryEventLedger();
    const dir = mkdtempSync(join(tmpdir(), "cestus-bm25-"));
    tempDirs.push(dir);
    const blobStore = new FileBlobStore(join(dir, "blobs"));
    const derivativeStore = new FileBlobStore(join(dir, "derivatives"));
    const transport = new InMemoryHelixGraphTransport();

    await ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_seminole",
      context: ctx("corr_reg"),
      payload: {
        sourceCollectionId: "src_seminole",
        label: "Seminole County Sheriff",
        producer,
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/seminole",
        workspaceUri: "file:///synthetic/workspace"
      }
    } as AppendableKnowledgeEvent<"ingestion.source.registered">);

    const hashes = new Map<string, string>();
    const passages = [
      ["ev_statute", "The 287(g) task force agreement covers detention."],
      ["ev_split", "Section 287 g applies to the roster."],
      ["ev_apart", "The task for the county force remains."],
      ["ev_other", "Housing per diem schedule only."]
    ] as const;
    for (const [evidenceId, text] of passages) {
      hashes.set(evidenceId, await ingestPassage(ledger, blobStore, derivativeStore, evidenceId, text));
    }

    const events = await ledger.readAll();
    const input = { transport, databaseName, events, blobStore, derivativeStore };
    const client = stubbedBm25Client(transport);

    const containsBeforeIndex = await queryHelixPassages(client, {
      databaseName,
      terms: ["287(g)"]
    });
    expect(containsBeforeIndex.hits).toEqual([]);
    await expect(
      queryHelixPassagesByBm25(client, { databaseName, query: "task force" })
    ).rejects.toMatchObject({ name: "HelixTextIndexError", code: "index_not_found" });

    const recreateIndex = vi.spyOn(transport, "recreateNodeTextIndex");
    const insertNode = vi.spyOn(transport, "insertNode");
    recreateIndex.mockRejectedValueOnce(new Error("Index activation failed"));
    await expect(rebuildHelixFromLedger(input)).rejects.toThrow("Index activation failed");
    expect(insertNode).not.toHaveBeenCalled();
    const rebuild1 = await rebuildHelixFromLedger(input);
    expect(recreateIndex.mock.invocationCallOrder[1]).toBeLessThan(insertNode.mock.invocationCallOrder[0]!);
    const contains1 = await queryHelixPassages(client, { databaseName, terms: ["287(g)"] });
    const bm251 = await queryHelixPassagesByBm25(client, { databaseName, query: "task force" });
    expect(contains1.hits.map((hit) => hit.passageId)).toEqual(["passage:ev_statute:parse_ev_statute:0"]);
    expect(contains1.retrieval).toBeUndefined();
    expect(contains1.hits[0]?.score).toBeUndefined();
    expect(bm251.retrieval).toBe("bm25");
    expect(bm251.hits.map((hit) => hit.passageId).sort((left, right) => left.localeCompare(right))).toEqual([
      "passage:ev_apart:parse_ev_apart:0",
      "passage:ev_statute:parse_ev_statute:0"
    ]);
    expect(bm251.hits.map((hit) => hit.passageId)).not.toContain("passage:ev_split:parse_ev_split:0");
    expect(bm251.hits.map((hit) => hit.passageId)).not.toContain("passage:ev_other:parse_ev_other:0");
    for (const hit of bm251.hits) {
      expect(hit.score).toEqual(expect.any(Number));
      expect(hit.documentId).toBe(`doc:${hit.evidenceId}`);
      expect(hit.contentHash).toBe(hashes.get(hit.evidenceId ?? ""));
      expect(hit.sourceCollectionId).toBe("src_seminole");
      expect(hit.agencyName).toBe("Seminole County Sheriff");
      expect(hit.locator).toContain('"kind":"text"');
      expect(hit.snippet.length).toBeGreaterThan(0);
    }
    const statute = contains1.hits[0];
    expect(statute).toMatchObject({
      passageId: "passage:ev_statute:parse_ev_statute:0",
      documentId: "doc:ev_statute",
      evidenceId: "ev_statute",
      contentHash: hashes.get("ev_statute"),
      sourceCollectionId: "src_seminole",
      agencyName: "Seminole County Sheriff"
    });
    expect(statute?.snippet).toContain("287(g)");

    const rebuild2 = await rebuildHelixFromLedger(input);
    const contains2 = await queryHelixPassages(client, { databaseName, terms: ["287(g)"] });
    const bm252 = await queryHelixPassagesByBm25(client, { databaseName, query: "task force" });
    expect(rebuild2.fingerprint).toEqual(rebuild1.fingerprint);
    expect(JSON.stringify(rebuild2.fingerprint)).not.toContain("score");
    expect(contains2.hits.map((hit) => hit.passageId)).toEqual(contains1.hits.map((hit) => hit.passageId));
    expect(bm252.hits.map((hit) => hit.passageId)).toEqual(bm251.hits.map((hit) => hit.passageId));
    expect((await ledger.readAll()).length).toBe(events.length);
    expect(rebuild2.ledgerEventCount).toBe(events.length);
  });
});

async function ingestPassage(
  ledger: InMemoryEventLedger,
  blobStore: FileBlobStore,
  derivativeStore: FileBlobStore,
  evidenceId: string,
  text: string,
  sourceCollectionId = "src_seminole"
): Promise<string> {
  const storedBlob = await blobStore.put(Buffer.from(text, "utf8"));
  const parseJobId = `parse_${evidenceId}`;
  const artifact = {
    schemaVersion: "evidence-extraction.v1" as const,
    extractionId: parseJobId,
    evidenceId,
    sourceContentHash: storedBlob.contentHash,
    extractor: { ...localExtractorIdentity },
    format: "text" as const,
    text,
    passages: [{ locator: { kind: "text" as const, block: 1, start: 0, end: text.length }, text }]
  };
  const storedDerivative = await derivativeStore.put(Buffer.from(JSON.stringify(artifact), "utf8"));
  await ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${evidenceId}`,
    context: ctx(`corr_${evidenceId}`),
    payload: {
      evidenceId,
      source: { kind: "file", label: `${evidenceId}.txt`, uri: `file:///synthetic/${evidenceId}.txt` },
      contentHash: storedBlob.contentHash,
      mediaType: "text/plain",
      sizeBytes: storedBlob.sizeBytes
    }
  } as AppendableKnowledgeEvent<"evidence.ingested">);
  await ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: `ingestion_import_src_seminole_${evidenceId}`,
    context: ctx(`corr_link_${evidenceId}`),
    payload: {
      sourceCollectionId,
      importBatchId: "imp_001",
      evidenceId,
      contentHash: storedBlob.contentHash,
      ...(sourceCollectionId === "src_seminole" ? { producer } : {}),
      occurrenceIds: [`occ_${evidenceId}`]
    }
  } as AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  await ledger.append({
    type: "ingestion.parse.completed",
    version: 1,
    streamId: `ingestion_parse_${parseJobId}`,
    context: ctx(`corr_parse_${evidenceId}`),
    payload: {
      parseJobId,
      sourceCollectionId,
      importBatchId: "imp_001",
      evidenceId,
      lane: "local",
      parser: { ...localExtractorIdentity },
      outputHash: storedDerivative.contentHash,
      outputMediaType: extractionMediaType,
      completedAt: "2026-11-28T00:01:00.000Z"
    }
  } as AppendableKnowledgeEvent<"ingestion.parse.completed">);
  return storedBlob.contentHash;
}

function stubbedBm25Client(transport: InMemoryHelixGraphTransport): HelixReadClient {
  return {
    async executeRead<R>(batch: ReadBatch): Promise<R> {
      const json = batch.toQueryJson();
      if (json.includes("text_search_nodes")) {
        if (!transport.hasActiveNodeTextIndex("Passage", "text")) {
          throw new HelixTextIndexError(
            "index_not_found",
            "Helix text index Passage.text is not active (index_not_found)."
          );
        }
        const queryText = /"query_text":\{"value":\{"string":"((?:\\.|[^"\\])*)"\}/.exec(json)?.[1] ?? "";
        const tokens = new Set(helixTextQueryTokens(queryText));
        const nodes = await transport.findNodesByLabel(databaseName, "Passage");
        const passages = nodes
          .filter((node) => node.databaseName === databaseName)
          .filter((node) => helixTextTokens(String(node.properties.text ?? "")).some((token) => tokens.has(token)))
          .sort((left, right) => left.stableKey.localeCompare(right.stableKey))
          .map((node) => ({
            $id: node.engineId,
            $label: node.label,
            $score: 1,
            ...node.properties
          }));
        return { passages } as R;
      }
      return transport.executeRead(batch);
    }
  };
}

function ctx(correlationId: string) {
  return {
    actor,
    occurredAt: "2026-11-28T00:00:00.000Z",
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0" }
  };
}
