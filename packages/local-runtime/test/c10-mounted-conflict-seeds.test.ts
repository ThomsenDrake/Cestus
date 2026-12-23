import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it } from "vitest";
import {
  createContextPackRegistry,
  registerContextPackPayloadParserAuthority,
  type AgentContextPackJsonValue
} from "../../agent/src/context-packs.js";
import {
  corpusPassagesContextPackId,
  parseCorpusPassagesPayload,
  registerCorpusPassagesContextPack
} from "../../agent/src/investigative-specialist-tools.js";
import {
  InMemoryHelixGraphTransport,
  sha256ContentHash,
  type ContentHash,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import {
  extractionArtifactSchema,
  extractionMediaType,
  localExtractorIdentity,
  type ExtractionArtifact
} from "../../ontology/src/extraction-contracts.js";
import { syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import { identifierHubLabel } from "../../ontology/src/helix-bridge.js";
import { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { createMountedModelInputRestrictionCache } from "../src/mounted-model-input-restriction.js";
import {
  createMountedCorpusPassagesSource,
  readMountedSpecialistGraph,
  type MountedContextBuildReadSnapshot
} from "../src/specialist-graph-context.js";

const actor = { id: "actor_c10_mounted", kind: "human" as const, label: "C10 Mounted Operator" };
const occurredAt = "2026-07-15T12:00:00.000Z";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function setupMountedConflictFixture(withConflictSeeds: boolean) {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-c10-mounted-"));
  tempDirs.push(workspaceRoot);
  const workspaceId = withConflictSeeds ? "ws_c10_seeds" : "ws_c10_empty";
  const created = createPortableWorkspace({
    rootDir: workspaceRoot,
    workspaceId,
    label: "Synthetic C10 Mounted Conflict Seeds",
    createdAt: occurredAt,
    createdBy: actor.id
  });
  const ledger = new SQLiteEventLedger(created.paths.ledgerPath);
  const blobStore = new FileBlobStore(created.paths.blobRoot);
  const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);

  const docs = [
    {
      evidenceId: "ev_c10_doc1",
      label: "contract-agency-a.txt",
      text: "Under Contract CTR-C10-900 the total amount is $150,000 on 2025-01-15."
    },
    {
      evidenceId: "ev_c10_doc2",
      label: "contract-agency-b.txt",
      text: "Under Contract CTR-C10-900 the total amount is $225,000 on 2025-04-20."
    }
  ];

  const ingested: {
    readonly evidenceId: string;
    readonly contentHash: ContentHash;
    readonly ingestEventId: string;
    readonly parseEventId: string;
    readonly parseJobId: string;
    readonly outputHash: ContentHash;
    readonly label: string;
    readonly text: string;
  }[] = [];

  for (let idx = 0; idx < docs.length; idx += 1) {
    const doc = docs[idx]!;
    const rawBytes = Buffer.from(doc.text, "utf8");
    const contentHash = sha256ContentHash(rawBytes);
    await blobStore.put(rawBytes);
    const ingestEvent = await ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: doc.evidenceId,
      context: {
        occurredAt,
        actor,
        correlationId: `corr_ingest_${idx}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: doc.evidenceId,
        source: { kind: "file", label: doc.label },
        contentHash,
        mediaType: "text/plain",
        sizeBytes: rawBytes.byteLength
      }
    });
    const locator = { kind: "text" as const, block: 1, start: 0, end: doc.text.length };
    const artifact: ExtractionArtifact = extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId: `parse_${doc.evidenceId}`,
      evidenceId: doc.evidenceId,
      sourceContentHash: contentHash,
      format: "text",
      extractor: localExtractorIdentity,
      text: doc.text,
      passages: [{ locator, text: doc.text }]
    });
    const artifactBytes = Buffer.from(JSON.stringify(artifact), "utf8");
    const outputHash = sha256ContentHash(artifactBytes);
    await derivativeStore.put(artifactBytes);
    const parseJobId = `parse_${doc.evidenceId}`;
    const parseEvent = await ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: doc.evidenceId,
      context: {
        occurredAt,
        actor,
        correlationId: `corr_parse_${idx}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        parseJobId,
        sourceCollectionId: "src_c10",
        importBatchId: "imp_c10",
        evidenceId: doc.evidenceId,
        lane: "local",
        parser: localExtractorIdentity,
        outputMediaType: extractionMediaType,
        outputHash,
        completedAt: occurredAt
      }
    });
    ingested.push({
      evidenceId: doc.evidenceId,
      contentHash,
      ingestEventId: ingestEvent.id,
      parseEventId: parseEvent.id,
      parseJobId,
      outputHash,
      label: doc.label,
      text: doc.text
    });
  }

  if (withConflictSeeds) {
    const knowledgeService = new KnowledgeService({
      ledger,
      workspaceId,
      authorizeEvidence: async () => {},
      resolveCitation: async () => {}
    });
    const citationFor = (doc: typeof ingested[number], quote = doc.text) => ({
      workspaceId,
      evidenceId: doc.evidenceId,
      sourceContentHash: doc.contentHash,
      extractionId: doc.parseJobId,
      extractionContentHash: doc.outputHash,
      locator: { kind: "text" as const, block: 1, start: 0, end: doc.text.length },
      provenanceEventIds: [doc.ingestEventId, doc.parseEventId],
      quote,
      passageIndex: 0
    });
    await knowledgeService.execute(
      {
        decisionId: "dec_c10_propose",
        expectedRevision: (await knowledgeService.read()).revision,
        action: "propose",
        proposals: [
          {
            assertionId: "as_c10_name",
            workspaceId,
            kind: "entity",
            predicate: "name",
            mentionId: "m_c10_900",
            entityType: "contract",
            value: { type: "string", value: "CTR-C10-900" },
            evidence: [citationFor(ingested[0]!)],
            schemaId: "investigation.v1",
            provenance: { kind: "manual" }
          },
          {
            assertionId: "as_c10_amt_1",
            workspaceId,
            kind: "fact",
            predicate: "amount",
            subjectMentionId: "m_c10_900",
            value: { type: "number", value: 150000, unit: "USD" },
            evidence: [citationFor(ingested[0]!)],
            schemaId: "investigation.v1",
            provenance: { kind: "manual" }
          },
          {
            assertionId: "as_c10_amt_2",
            workspaceId,
            kind: "fact",
            predicate: "amount",
            subjectMentionId: "m_c10_900",
            value: { type: "number", value: 225000, unit: "USD" },
            evidence: [citationFor(ingested[1]!)],
            schemaId: "investigation.v1",
            provenance: { kind: "manual" }
          },
          {
            assertionId: "as_c10_date_1",
            workspaceId,
            kind: "fact",
            predicate: "date",
            subjectMentionId: "m_c10_900",
            value: { type: "date", value: "2025-01-15" },
            evidence: [citationFor(ingested[0]!)],
            schemaId: "investigation.v1",
            provenance: { kind: "manual" }
          },
          {
            assertionId: "as_c10_date_2",
            workspaceId,
            kind: "fact",
            predicate: "date",
            subjectMentionId: "m_c10_900",
            value: { type: "date", value: "2025-04-20" },
            evidence: [citationFor(ingested[1]!)],
            schemaId: "investigation.v1",
            provenance: { kind: "manual" }
          }
        ]
      },
      actor
    );
    const current = await knowledgeService.read();
    await knowledgeService.execute(
      {
        decisionId: "dec_c10_review",
        expectedRevision: current.revision,
        action: "review",
        reviews: ["as_c10_name", "as_c10_amt_1", "as_c10_amt_2", "as_c10_date_1", "as_c10_date_2"].map((assertionId) => {
          const proposal = current.proposals.find((item) => item.assertionId === assertionId)!;
          return {
            assertionId,
            proposalEventId: proposal.proposalEventId,
            action: "accept",
            rationale: "Verified for C10 test."
          };
        })
      },
      actor
    );
  }

  const transport = new InMemoryHelixGraphTransport();
  await syncLedgerToHelix({ transport, databaseName: workspaceId, ledger, blobStore, derivativeStore });
  const executeWithTextSearch = async <R>(batch: ReadBatch): Promise<R> => {
    const json = batch.toQueryJson();
    const parsed = JSON.parse(json) as { query?: { read?: { returns?: string[] } } };
    const returns = parsed.query?.read?.returns ?? [];
    if (json.includes("text_search_nodes") || returns.some((binding) => binding === "passages" || binding.startsWith("passages_"))) {
      const passages = (await transport.findNodesByLabel(workspaceId, "Passage")).map((node) => ({
        $label: node.label,
        $id: node.engineId,
        $score: 2.5,
        ...node.properties
      }));
      return Object.fromEntries(returns.map((binding) => [binding, passages])) as R;
    }
    if (returns.includes("result0")) {
      return { result0: [], result1: [] } as R;
    }
    try {
      return await transport.executeRead<R>(batch);
    } catch (error) {
      if (!json.includes(identifierHubLabel) && error instanceof Error &&
        (error.message.includes("In-memory read root is not a value_map") || error.message.includes("Unsupported in-memory read step"))) {
        return Object.fromEntries(returns.map((binding) => [binding, []])) as R;
      }
      throw error;
    }
  };
  return { workspaceId, created, ledger, blobStore, transport, executeWithTextSearch, ingested };
}

function registerMountedSeedPacks(
  registry: ReturnType<typeof createContextPackRegistry>,
  ingested: readonly {
    readonly evidenceId: string;
    readonly contentHash: ContentHash;
    readonly ingestEventId: string;
    readonly label: string;
  }[]
) {
  for (const [contextPackId, payload] of [
    [
      "evidence-summary.v1",
      {
        items: ingested.map((doc) => ({
          evidenceId: doc.evidenceId,
          ingestionEventId: doc.ingestEventId,
          sourceLabel: doc.label,
          contentHash: doc.contentHash,
          safeNarrative: `Summary for ${doc.evidenceId}`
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
        sourceProjection: "synthetic-c10-mounted"
      },
      parsePayload: parser,
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: occurredAt,
        payload,
        safeSummary: contextPackId,
        provenanceRefs: ingested.map((doc) => `event:${doc.ingestEventId}`),
        sourceEventIds: ingested.map((doc) => doc.ingestEventId),
        sizeBudgetBytes: 262_144
      })
    });
  }
}

describe("Phase 3 C10 mounted C8 conflict-seed query threading", () => {
  it("threads bounded C8 conflict-seed queries into contradiction-finder and timeline-builder via frozen contextBuildSnapshot with zero extra Passage scans", async () => {
    const fixture = await setupMountedConflictFixture(true);
    const events = await fixture.ledger.readAll();
    const evidence = fixture.ingested.map((doc) => ({ evidenceId: doc.evidenceId, contentHash: doc.contentHash }));
    const handle = {
      ledger: fixture.ledger,
      mountedWorkspace: {
        workspaceId: fixture.workspaceId,
        paths: { derivativeRoot: fixture.created.paths.derivativeRoot }
      }
    };

    const runScenario = async (runType: "contradiction-finder" | "timeline-builder" | "investigation-planner") => {
      const graphQueries: string[] = [];
      const corpusQueries: string[] = [];
      let phase: "graph" | "corpus" = "graph";
      const client: HelixReadClient = {
        async executeRead<R>(batch: ReadBatch): Promise<R> {
          const json = batch.toQueryJson();
          if (phase === "graph") graphQueries.push(json);
          else corpusQueries.push(json);
          return await fixture.executeWithTextSearch<R>(batch);
        }
      };
      const preRunSnapshot: MountedContextBuildReadSnapshot = Object.freeze({
        events,
        governance: buildGovernanceProjection(events),
        restrictionCache: createMountedModelInputRestrictionCache(),
        readSourceArtifact: (hash: ContentHash) => fixture.blobStore.get(hash)
      });

      const graphContext = await readMountedSpecialistGraph({
        graph: { client, databaseName: fixture.workspaceId },
        handle,
        evidence,
        revalidate: async () => {},
        readSourceArtifact: preRunSnapshot.readSourceArtifact,
        exportableOnly: false,
        planner: runType === "investigation-planner",
        modelInput: true,
        searchText: "contract reimbursement audit",
        runType,
        contextBuildSnapshot: preRunSnapshot
      });

      phase = "corpus";
      const corpusSnapshot: MountedContextBuildReadSnapshot = Object.freeze({
        events,
        governance: buildGovernanceProjection(events),
        restrictionCache: createMountedModelInputRestrictionCache(),
        readSourceArtifact: (hash: ContentHash) => fixture.blobStore.get(hash)
      });
      const corpusSource = createMountedCorpusPassagesSource({
        graph: { client, databaseName: fixture.workspaceId },
        handle,
        evidence,
        revalidate: async () => {},
        readSourceArtifact: corpusSnapshot.readSourceArtifact,
        contextBuildSnapshot: corpusSnapshot
      });
      const registry = createContextPackRegistry();
      registerMountedSeedPacks(registry, fixture.ingested);
      registerCorpusPassagesContextPack(registry, {
        generatedAt: occurredAt,
        source: corpusSource,
        querySeeds: { taskTitle: "Review contract CTR-C10-900 discrepancies" }
      });
      const resolved = await registry.buildResolved(corpusPassagesContextPackId);
      const payload = parseCorpusPassagesPayload(resolved.payload);
      return { graphContext, payload, graphQueries, corpusQueries };
    };

    const contradiction = await runScenario("contradiction-finder");
    expect(contradiction.graphContext.conflictSeedQueries?.length).toBeGreaterThanOrEqual(2);
    expect(contradiction.graphContext.conflictSeedQueries?.some((q) => q.includes("CTR-C10-900") && q.includes("150000"))).toBe(true);
    expect(contradiction.graphContext.conflictSeedQueries?.some((q) => q.includes("CTR-C10-900") && q.includes("2025-01-15"))).toBe(true);
    expect(contradiction.payload.queryPlan.bm25).toEqual(expect.arrayContaining([...contradiction.graphContext.conflictSeedQueries!]));
    expect(contradiction.corpusQueries.some((q) => q.includes(identifierHubLabel))).toBe(false);
    expect(contradiction.graphQueries.filter((q) => q.includes(identifierHubLabel)).length).toBeGreaterThanOrEqual(1);
    expect(contradiction.graphQueries.some((q) => q.includes(identifierHubLabel) && q.includes('"Passage"'))).toBe(false);

    const timeline = await runScenario("timeline-builder");
    expect(timeline.graphContext.conflictSeedQueries?.length).toBeGreaterThanOrEqual(1);
    expect(timeline.graphContext.conflictSeedQueries?.every((q) => q.includes("2025-01-15") || q.includes("2025-04-20"))).toBe(true);
    expect(timeline.graphContext.conflictSeedQueries?.some((q) => q.includes("150000"))).toBe(false);
    expect(timeline.payload.queryPlan.bm25).toEqual(expect.arrayContaining([...timeline.graphContext.conflictSeedQueries!]));
    expect(timeline.corpusQueries.some((q) => q.includes(identifierHubLabel))).toBe(false);

    const planner = await runScenario("investigation-planner");
    expect(planner.graphContext.conflictSeedQueries).toEqual([]);
    expect(planner.graphQueries.some((q) => q.includes(identifierHubLabel))).toBe(false);
    expect(planner.payload.queryPlan.bm25.some((q) => q.includes("150000"))).toBe(false);
  });

  it("invalidates cached conflict-seed queries fail-closed when a non-tail ledger event lands before corpus assembly", async () => {
    const fixture = await setupMountedConflictFixture(true);
    const eventsBefore = await fixture.ledger.readAll();
    const evidence = fixture.ingested.map((doc) => ({ evidenceId: doc.evidenceId, contentHash: doc.contentHash }));
    const handle = {
      ledger: fixture.ledger,
      mountedWorkspace: {
        workspaceId: fixture.workspaceId,
        paths: { derivativeRoot: fixture.created.paths.derivativeRoot }
      }
    };
    const client: HelixReadClient = { executeRead: fixture.executeWithTextSearch };
    const preRunSnapshot: MountedContextBuildReadSnapshot = Object.freeze({
      events: eventsBefore,
      governance: buildGovernanceProjection(eventsBefore),
      restrictionCache: createMountedModelInputRestrictionCache(),
      readSourceArtifact: (hash: ContentHash) => fixture.blobStore.get(hash)
    });
    const graphContext = await readMountedSpecialistGraph({
      graph: { client, databaseName: fixture.workspaceId },
      handle,
      evidence,
      revalidate: async () => {},
      readSourceArtifact: preRunSnapshot.readSourceArtifact,
      exportableOnly: false,
      planner: false,
      modelInput: true,
      searchText: "contract reimbursement audit",
      runType: "contradiction-finder",
      contextBuildSnapshot: preRunSnapshot
    });
    expect(graphContext.conflictSeedQueries!.length).toBeGreaterThanOrEqual(2);

    const extraBytes = Buffer.from("Unrelated third document.", "utf8");
    const extraHash = sha256ContentHash(extraBytes);
    await fixture.blobStore.put(extraBytes);
    await fixture.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "ev_c10_doc3",
      context: {
        occurredAt,
        actor,
        correlationId: "corr_c10_mut",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        evidenceId: "ev_c10_doc3",
        source: { kind: "file", label: "extra.txt" },
        contentHash: extraHash,
        mediaType: "text/plain",
        sizeBytes: extraBytes.byteLength
      }
    });
    const eventsAfter = await fixture.ledger.readAll();
    const corpusSnapshot: MountedContextBuildReadSnapshot = Object.freeze({
      events: eventsAfter,
      governance: buildGovernanceProjection(eventsAfter),
      restrictionCache: createMountedModelInputRestrictionCache(),
      readSourceArtifact: (hash: ContentHash) => fixture.blobStore.get(hash)
    });
    const corpusSource = createMountedCorpusPassagesSource({
      graph: { client, databaseName: fixture.workspaceId },
      handle,
      evidence,
      revalidate: async () => {},
      readSourceArtifact: corpusSnapshot.readSourceArtifact,
      contextBuildSnapshot: corpusSnapshot
    });
    const queriesAfterMutation = await corpusSource.readConflictSeedQueries!(eventsAfter, evidence.map((e) => e.evidenceId));
    expect(queriesAfterMutation).toEqual([]);
  });

  it("gracefully produces empty conflict-seed queries when 0 advisory conflict seeds exist", async () => {
    const fixture = await setupMountedConflictFixture(false);
    const events = await fixture.ledger.readAll();
    const evidence = fixture.ingested.map((doc) => ({ evidenceId: doc.evidenceId, contentHash: doc.contentHash }));
    const snapshot: MountedContextBuildReadSnapshot = Object.freeze({
      events,
      governance: buildGovernanceProjection(events),
      restrictionCache: createMountedModelInputRestrictionCache(),
      readSourceArtifact: (hash: ContentHash) => fixture.blobStore.get(hash)
    });
    const graphContext = await readMountedSpecialistGraph({
      graph: { client: { executeRead: fixture.executeWithTextSearch }, databaseName: fixture.workspaceId },
      handle: {
        ledger: fixture.ledger,
        mountedWorkspace: {
          workspaceId: fixture.workspaceId,
          paths: { derivativeRoot: fixture.created.paths.derivativeRoot }
        }
      },
      evidence,
      revalidate: async () => {},
      readSourceArtifact: snapshot.readSourceArtifact,
      exportableOnly: false,
      planner: false,
      modelInput: true,
      searchText: "contract reimbursement audit",
      runType: "contradiction-finder",
      contextBuildSnapshot: snapshot
    });
    expect(graphContext.conflictSeedQueries).toEqual([]);
  });
});
