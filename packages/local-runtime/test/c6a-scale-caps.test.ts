import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ReadBatch } from "@helix-db/helix-db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HELIX_MAX_FILTER_POINT_READS,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL,
  sha256ContentHash,
  type ContentHash,
  type HelixGraphTransport,
  type HelixReadClient,
  type StoredHelixEdge,
  type StoredHelixNode
} from "../../helix-contrib/src/index.js";
import { createAgentRuntime } from "../../agent/src/index.js";
import { createPortableIngestionMountResolver } from "../../ingestion/src/portable-mount.js";
import { createIngestionRuntime } from "../../ingestion/src/runtime.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { extractionArtifactSchema, extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { defaultGovernancePolicy } from "../../ontology/src/governance-policy.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { HELIX_IDENTIFIER_HUBS_VERSION, investigativeProjectionKey, investigativeProjectionLabel } from "../../ontology/src/helix-bridge.js";
import { ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import { investigationVocabulary } from "../../ontology/src/knowledge-contracts.js";
import { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import { createPortableWorkspace, mountPortableWorkspace } from "../../workspace/src/index.js";
import {
  bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory,
  bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory
} from "../src/agent-runtime-factory.js";
import { createMountedSourcedInvestigationExecutionPort } from "../src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { createWorkspaceKnowledgeService } from "../src/knowledge-http-routes.js";
import { createKnowledgeGraphGateway } from "../src/knowledge-graph-gateway.js";
import { createResidentSupervisionRuntime } from "../src/wake-supervisor-runtime.js";
import { createSqlitePrrRuntime, type LocalRuntimeHandle } from "../src/runtime-factory.js";
import {
  readMountedSpecialistGraph,
  type MountedSpecialistGraph
} from "../src/specialist-graph-context.js";

const nowIso = "2026-08-20T12:00:00.000Z";
const operator = Object.freeze({ id: "actor_c6a_op", kind: "human" as const, label: "Synthetic Operator" });
const residentActor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });

const tempDirs: string[] = [];
const openHandles: LocalRuntimeHandle[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (openHandles.length > 0) {
    openHandles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function readStoredJsonArtifact(handle: LocalRuntimeHandle, contentHash: ContentHash): Promise<unknown> {
  const bytes = await new FileBlobStore(
    join(handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-material")
  ).get(contentHash);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

describe("Phase 1 C6a local-runtime scale caps & accepted graph projection", () => {
  it("handles 150 evidence IDs in readMountedSpecialistGraph without throwing and reports exact omission metadata", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c6a-150-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_c6a_150";
    const created = createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic 150 docs",
      createdBy: operator.id
    });
    const blobStore = new FileBlobStore(created.paths.blobRoot);
    const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);
    const ledger = new InMemoryEventLedger();
    const context = {
      actor: operator,
      occurredAt: nowIso,
      correlationId: "corr_c6a_150",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    };

    const evidence: Array<{ evidenceId: string; contentHash: ContentHash }> = [];
    const docGapRows: Array<Record<string, unknown>> = [];
    for (let index = 0; index < 150; index += 1) {
      const evidenceId = `ev_scale_${String(index).padStart(3, "0")}`;
      const text = `Synthetic report ${index} about regional audit.`;
      const stored = await blobStore.put(Buffer.from(text, "utf8"));
      const extractionId = `parse_${evidenceId}`;
      const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: stored.contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text,
        passages: [{ text, locator: { kind: "text", block: 1, start: 0, end: text.length } }]
      }))));
      const ingested = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: evidenceId,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `${evidenceId}.txt` },
          contentHash: stored.contentHash,
          mediaType: "text/plain",
          sizeBytes: stored.sizeBytes
        }
      });
      await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context,
        payload: {
          sourceCollectionId: "src_scale",
          importBatchId: "imp_scale",
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: derivative.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: nowIso
        }
      });
      evidence.push({ evidenceId, contentHash: stored.contentHash });
      docGapRows.push({
        $label: "Document",
        _db: workspaceId,
        stableKey: `doc:${evidenceId}`,
        evidenceId,
        sourceId: evidenceId,
        contentHash: stored.contentHash,
        authorityId: ingested.id
      });
    }

    const events = await ledger.readAll();
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
    const watermark = {
      nodes: [{
        $label: WATERMARK_NODE_LABEL,
        _db: workspaceId,
        stableKey: "watermark:c6a_150",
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

    const client: HelixReadClient = {
      executeRead: vi.fn().mockImplementation(async (batch: ReadBatch) => {
        const { query } = JSON.parse(batch.toQueryJson()) as { query: { read: { returns: string[] } } };
        const returns = query.read.returns;
        if (returns.includes("nodes")) return watermark;
        if (returns.includes("marker")) return marker;
        if (returns.includes("gaps")) return { gaps: docGapRows };
        if (returns.includes("bridges")) return { bridges: [] };
        if (returns.includes("passages")) return { passages: [] };
        if (returns.includes("documentaryGaps")) return { documentaryGaps: [], producers: [] };
        return {};
      }) as HelixReadClient["executeRead"]
    };

    const result = await readMountedSpecialistGraph({
      graph: { client, databaseName: workspaceId },
      handle: { ledger, mountedWorkspace: { workspaceId, paths: { derivativeRoot: created.paths.derivativeRoot } } },
      evidence,
      revalidate: async () => {},
      readSourceArtifact: (hash) => blobStore.get(hash),
      exportableOnly: false,
      planner: true,
      modelInput: true,
      searchText: "regional audit",
      runType: "investigation-planner",
      maxPromptFindings: 5
    });

    expect(result.totalEvidenceCount).toBe(150);
    expect(result.omittedEvidenceCount).toBe(145);
    expect(result.totalFindingCount).toBe(8);
    expect(result.omittedFindingCount).toBe(3);
    expect(result.findings.size).toBe(5);
  });

  it("ranks neighborhood candidates by relevance (task-seed overlap & accepted entity connectivity) instead of arbitrary first-8 slicing", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c6a-neighborhood-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_c6a_neighborhood";
    const created = createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic neighborhood ranking",
      createdBy: operator.id
    });
    const blobStore = new FileBlobStore(created.paths.blobRoot);
    const derivativeStore = new FileBlobStore(created.paths.derivativeRoot);
    const ledger = new InMemoryEventLedger();
    const context = {
      actor: operator,
      occurredAt: nowIso,
      correlationId: "corr_c6a_neighborhood",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    };

    await ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    const evidence: Array<{ evidenceId: string; contentHash: ContentHash }> = [];
    for (let index = 0; index < 16; index += 1) {
      const evidenceId = `ev_rank_${String(index).padStart(2, "0")}`;
      const isHighSignal = index === 12 || index === 15;
      const label = isHighSignal ? `Harbor_Detention_Contract_${index}.txt` : `generic_note_${index}.txt`;
      const text = isHighSignal
        ? `Harbor Detention Contract ${index} executed on 2025-05-01.`
        : `Routine administrative notice ${index}.`;
      const stored = await blobStore.put(Buffer.from(text, "utf8"));
      const extractionId = `parse_${evidenceId}`;
      const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId,
        sourceContentHash: stored.contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text,
        passages: [{ text, locator: { kind: "text", block: 1, start: 0, end: text.length } }]
      }))));
      const ingested = await ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: evidenceId,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label },
          contentHash: stored.contentHash,
          mediaType: "text/plain",
          sizeBytes: stored.sizeBytes
        }
      });
      const parsed = await ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context,
        payload: {
          sourceCollectionId: "src_rank",
          importBatchId: "imp_rank",
          evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: derivative.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: nowIso
        }
      });
      evidence.push({ evidenceId, contentHash: stored.contentHash });
      if (isHighSignal) {
        const assertionId = `as_rank_${index}`;
        const mentionId = `mention_rank_${index}`;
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
            value: { type: "string", value: "Harbor Detention" },
            evidence: [{
              workspaceId,
              evidenceId,
              extractionId,
              sourceContentHash: stored.contentHash,
              extractionContentHash: derivative.contentHash,
              passageIndex: 0,
              locator: { kind: "text", block: 1, start: 0, end: text.length },
              quote: text,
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
            entityId: "ent_harbor_detention",
            entityType: "organization",
            label: "Harbor Detention",
            previousEntityId: null,
            decisionId: `bind_${assertionId}`,
            rationale: "Verified entity"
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
            rationale: "Verified entity",
            decisionId: `accept_${assertionId}`
          }
        });
      }
    }

    const events = await ledger.readAll();
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents(events);
    const watermark = {
      nodes: [{
        $label: WATERMARK_NODE_LABEL,
        _db: workspaceId,
        stableKey: "watermark:c6a_rank",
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
        sourceEventId: events[0]!.id,
        identifierHubsVersion: HELIX_IDENTIFIER_HUBS_VERSION
      }]
    };

    const traversedDocs: string[] = [];
    const client: HelixReadClient = {
      executeRead: vi.fn().mockImplementation(async (batch: ReadBatch) => {
        const json = batch.toQueryJson();
        const { query } = JSON.parse(json) as { query: { read: { returns: string[] } } };
        const returns = query.read.returns;
        if (returns.includes("nodes")) return watermark;
        if (returns.includes("marker")) return marker;
        if (returns.includes("bridges")) return { bridges: [] };
        if (returns.includes("passages")) return { passages: [] };
        if (returns.includes("result0")) {
          const match = /"doc:(ev_rank_\d+)"/.exec(json);
          if (match) traversedDocs.push(match[1]!);
          return { result0: [], result1: [] };
        }
        return {};
      }) as HelixReadClient["executeRead"]
    };

    const result = await readMountedSpecialistGraph({
      graph: { client, databaseName: workspaceId },
      handle: { ledger, mountedWorkspace: { workspaceId, paths: { derivativeRoot: created.paths.derivativeRoot } } },
      evidence,
      revalidate: async () => {},
      readSourceArtifact: (hash) => blobStore.get(hash),
      exportableOnly: false,
      planner: false,
      modelInput: true,
      searchText: "Harbor Detention Contract",
      runType: "timeline-builder",
      neighborhoodEvidenceLimit: 8
    });

    expect(result.neighborhoodSelection).toEqual({
      selectedCount: 8,
      totalCandidateCount: 16,
      omittedCount: 8
    });
    expect(traversedDocs).toHaveLength(8);
    expect(traversedDocs.slice(0, 2)).toEqual(["ev_rank_12", "ev_rank_15"]);
    expect(result.boundedDateEvidenceIds.has("ev_rank_12")).toBe(false);
    expect(result.boundedDateEvidenceIds.has("ev_rank_15")).toBe(false);
    expect(result.boundedDateEvidenceIds.size).toBe(8);
  });

  it("populates real governance-filtered accepted entities & relationships in accepted-graph-projection.v1, seeds specialist queries & prompts, and stays empty on cold start", async () => {
    const runPlannerScenario = async (withAcceptedGraph: boolean) => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-c6a-graph-pack-"));
      tempDirs.push(workspaceRoot);
      const workspaceId = withAcceptedGraph ? "ws_c6a_populated" : "ws_c6a_cold_start";
      createPortableWorkspace({
        rootDir: workspaceRoot,
        workspaceId,
        label: "Synthetic C6a accepted graph test",
        createdAt: nowIso,
        createdBy: residentActor.id
      });
      const handle = createSqlitePrrRuntime({
        config: resolveLocalRuntimeConfig({
          cwd: workspaceRoot,
          env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
        }),
        actor: { id: "actor_c6a_runtime", kind: "system", label: "C6a Runtime" },
        now: () => nowIso
      });
      openHandles.push(handle);
      const setup = createAgentRuntime({ ledger: handle.ledger, actor: residentActor, now: () => nowIso, providers: [] });
      await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["investigation-planner"] });
      const mount = handle.mountedWorkspace!;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const context = {
        actor: operator,
        occurredAt: nowIso,
        correlationId: `corr_${workspaceId}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
      };

      const sourceEventIds: string[] = [];
      const inputArtifactHashes: `sha256:${string}`[] = [];
      const ingestTextDoc = async (evidenceId: string, label: string, text: string) => {
        const stored = await blobStore.put(Buffer.from(text, "utf8"));
        const occurrenceId = `occ_${evidenceId}`;
        await handle.ledger.append({
          type: "ingestion.occurrence.observed",
          version: 1,
          streamId: `ingestion_occurrence_${occurrenceId}`,
          context,
          payload: {
            occurrenceId,
            scanBatchId: "scan_c6a",
            sourceCollectionId: "src_c6a",
            contentHash: stored.contentHash,
            sourcePath: `records/${label}`,
            sizeBytes: stored.sizeBytes,
            observedAt: nowIso,
            status: "new"
          }
        });
        const ingested = await handle.ledger.append({
          type: "evidence.ingested",
          version: 1,
          streamId: `evidence_${evidenceId}`,
          context,
          payload: {
            evidenceId,
            source: { kind: "file", label },
            contentHash: stored.contentHash,
            mediaType: "text/plain",
            sizeBytes: stored.sizeBytes
          }
        });
        const linked = await handle.ledger.append({
          type: "ingestion.evidence.linked",
          version: 1,
          streamId: `ingestion_evidence_link_${evidenceId}`,
          context: { ...context, causationId: ingested.id },
          payload: {
            evidenceId,
            sourceCollectionId: "src_c6a",
            importBatchId: "imp_c6a",
            contentHash: stored.contentHash,
            occurrenceIds: [occurrenceId]
          }
        });
        const extractionId = `parse_${evidenceId}`;
        const locator = { kind: "text" as const, block: 1, start: 0, end: text.length };
        const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
          schemaVersion: "evidence-extraction.v1",
          extractionId,
          evidenceId,
          sourceContentHash: stored.contentHash,
          extractor: localExtractorIdentity,
          format: "text",
          text,
          passages: [{ text, locator }]
        }))));
        const parsed = await handle.ledger.append({
          type: "ingestion.parse.completed",
          version: 1,
          streamId: extractionId,
          context: { ...context, causationId: linked.id },
          payload: {
            sourceCollectionId: "src_c6a",
            importBatchId: "imp_c6a",
            evidenceId,
            parseJobId: extractionId,
            lane: "local",
            parser: localExtractorIdentity,
            outputHash: derivative.contentHash,
            outputMediaType: extractionMediaType,
            completedAt: nowIso
          }
        });
        sourceEventIds.push(ingested.id, linked.id);
        inputArtifactHashes.push(stored.contentHash);
        return {
          evidenceId,
          contentHash: stored.contentHash,
          extractionId,
          extractionHash: derivative.contentHash,
          ingestedId: ingested.id,
          parsedId: parsed.id,
          locator,
          text
        };
      };

      const cleanDoc = await ingestTextDoc(
        "ev_clean_01",
        "procurement_award.txt",
        "Northgate Annex awarded a detention logistics contract to Meridian Logistics for fiscal review."
      );
      const quarantinedSegment = "Confidential informant ledger naming Shadowfront Holdings and secret payout schedule for restricted audit.";
      const quarantinedDoc = await ingestTextDoc(
        "ev_quarantined_02",
        "quarantined_memo.txt",
        quarantinedSegment
      );
      const segmentTwinDoc = await ingestTextDoc(
        "ev_segment_twin_03",
        "segment_twin.txt",
        `${quarantinedSegment}\n\nUnrelated addendum mentioning Twinfront Vendors.`
      );
      const tombstonedDoc = await ingestTextDoc(
        "ev_tombstoned_04",
        "tombstoned_memo.txt",
        "Deleted draft referencing Tombstone Shell LLC."
      );
      const credRiskDoc = await ingestTextDoc(
        "ev_credrisk_05",
        "credential_memo.txt",
        "Service memo referencing CredRisk Agency Portal."
      );

      if (withAcceptedGraph) {
        await handle.ledger.append({
          type: "knowledge.schema.recorded",
          version: 2,
          streamId: "knowledge",
          context,
          payload: investigationVocabulary
        });

        const acceptEntity = async (
          doc: typeof cleanDoc,
          assertionId: string,
          mentionId: string,
          entityId: string,
          entityType: string,
          label: string
        ) => {
          const proposed = await handle.ledger.append({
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
              entityType,
              mentionId,
              value: { type: "string", value: label },
              evidence: [{
                workspaceId,
                evidenceId: doc.evidenceId,
                extractionId: doc.extractionId,
                sourceContentHash: doc.contentHash,
                extractionContentHash: doc.extractionHash,
                passageIndex: 0,
                locator: doc.locator,
                quote: doc.text,
                provenanceEventIds: [doc.ingestedId, doc.parsedId]
              }],
              provenance: { kind: "manual" }
            }
          });
          await handle.ledger.append({
            type: "knowledge.mention.bound",
            version: 2,
            streamId: "knowledge",
            context,
            payload: {
              mentionId,
              assertionId,
              entityId,
              entityType,
              label,
              previousEntityId: null,
              decisionId: `bind_${assertionId}`,
              rationale: "Verified entity binding"
            }
          });
          await handle.ledger.append({
            type: "knowledge.reviewed",
            version: 2,
            streamId: "knowledge",
            context,
            payload: {
              assertionId,
              proposalEventId: proposed.id,
              action: "accept",
              rationale: "Accepted entity",
              decisionId: `accept_${assertionId}`
            }
          });
        };

        const acceptRelationship = async (
          doc: typeof cleanDoc,
          assertionId: string,
          subjectMentionId: string,
          objectMentionId: string,
          predicate: "awarded" | "paid"
        ) => {
          const proposed = await handle.ledger.append({
            type: "knowledge.proposed",
            version: 2,
            streamId: "knowledge",
            context,
            payload: {
              assertionId,
              workspaceId,
              schemaId: investigationVocabulary.schemaId,
              kind: "relationship",
              predicate,
              subjectMentionId,
              value: { type: "entity", mentionId: objectMentionId },
              evidence: [{
                workspaceId,
                evidenceId: doc.evidenceId,
                extractionId: doc.extractionId,
                sourceContentHash: doc.contentHash,
                extractionContentHash: doc.extractionHash,
                passageIndex: 0,
                locator: doc.locator,
                quote: doc.text,
                provenanceEventIds: [doc.ingestedId, doc.parsedId]
              }],
              provenance: { kind: "manual" }
            }
          });
          await handle.ledger.append({
            type: "knowledge.reviewed",
            version: 2,
            streamId: "knowledge",
            context,
            payload: {
              assertionId,
              proposalEventId: proposed.id,
              action: "accept",
              rationale: "Accepted relationship",
              decisionId: `accept_${assertionId}`
            }
          });
        };

        await acceptEntity(cleanDoc, "as_ent_northgate", "m_northgate", "ent_northgate", "agency", "Northgate Annex");
        await acceptEntity(cleanDoc, "as_ent_meridian", "m_meridian", "ent_meridian", "organization", "Meridian Logistics");
        await acceptRelationship(cleanDoc, "as_rel_award", "m_northgate", "m_meridian", "awarded");

        await acceptEntity(quarantinedDoc, "as_ent_shadow", "m_shadow", "ent_shadowfront", "organization", "Shadowfront Holdings");
        await acceptRelationship(quarantinedDoc, "as_rel_shadow", "m_northgate", "m_shadow", "paid");
        await acceptEntity(segmentTwinDoc, "as_ent_twin", "m_twin", "ent_twinfront", "organization", "Twinfront Vendors");
        await acceptEntity(tombstonedDoc, "as_ent_tomb", "m_tomb", "ent_tombstone", "organization", "Tombstone Shell LLC");
        await acceptEntity(credRiskDoc, "as_ent_cred", "m_cred", "ent_credrisk", "agency", "CredRisk Agency Portal");
      }

      const governance = new GovernanceService({ ledger: handle.ledger, actor: operator });
      await governance.quarantineEvidence({
        evidenceId: "ev_quarantined_02",
        quarantineId: "quarantine_c6a_02",
        quarantinedBy: operator.id,
        reason: "Restricted draft",
        lockLevel: "workflow"
      });
      await governance.tombstoneEvidence({
        evidenceId: "ev_tombstoned_04",
        tombstoneId: "tombstone_c6a_04",
        tombstonedBy: operator.id,
        reason: "Removed source"
      });
      await governance.classifyEvidence({
        evidenceId: "ev_credrisk_05",
        policy: { policyId: defaultGovernancePolicy.policyId, version: defaultGovernancePolicy.version },
        classifier: { actorId: operator.id, kind: "human", label: operator.label },
        tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
      });

      const transport = new InMemoryHelixGraphTransport();
      await rebuildHelixFromLedger({
        databaseName: workspaceId,
        transport,
        events: await handle.ledger.readAll(),
        blobStore,
        derivativeStore
      });

      const graph: MountedSpecialistGraph = {
        databaseName: workspaceId,
        client: {
          executeRead: async <R>(batch: ReadBatch): Promise<R> => {
            const json = batch.toQueryJson();
            const { query } = JSON.parse(json) as { query: { read: { returns: string[]; entries?: Array<{ query?: { name?: string; root?: unknown } }> } } };
            const returns = query.read.returns;
            const binding = returns[0]!;
            if (binding === "bridges") return { bridges: [] } as R;
            if (binding === "documentaryGaps") return { documentaryGaps: [], producers: [] } as R;
            if (returns.every((name) => name === "passages" || name.startsWith("passages_")) && json.includes("text_search_nodes")) {
              const nodes = await transport.findNodesByLabel(workspaceId, "Passage");
              const entryByName = new Map(
                (query.read.entries ?? []).flatMap((entry) =>
                  typeof entry.query?.name === "string" ? [[entry.query.name, entry.query.root] as const] : []
                )
              );
              const output: Record<string, unknown> = {};
              for (const name of returns) {
                const entryJson = JSON.stringify(entryByName.get(name) ?? {});
                const queryText = JSON.parse(`"${/"query_text":\{"value":\{"string":"((?:[^"\\]|\\.)*)"\}\}/.exec(entryJson)?.[1] ?? ""}"`) as string;
                const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
                output[name] = nodes
                  .map((node) => ({
                    node,
                    score: terms.filter((term) => String(node.properties.text).toLowerCase().includes(term)).length
                  }))
                  .filter((entry) => entry.score > 0)
                  .sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey))
                  .slice(0, 10)
                  .map(({ node, score }) => ({
                    $id: node.stableKey,
                    $label: node.label,
                    $score: score,
                    stableKey: node.stableKey,
                    ...node.properties
                  }));
              }
              return output as R;
            }
            const labels: Record<string, string> = {
              nodes: WATERMARK_NODE_LABEL,
              marker: investigativeProjectionLabel,
              gaps: "Document"
            };
            const label = labels[binding];
            if (!label) throw new Error(`Unexpected binding ${binding}`);
            const nodes = await transport.findNodesByLabel(workspaceId, label);
            const filtered = binding === "gaps"
              ? nodes.filter((node) => node.properties.evidenceId === "ev_clean_01")
              : nodes;
            return { [binding]: filtered.map((node) => ({ $label: node.label, ...node.properties })) } as R;
          }
        }
      };

      const taskId = `task_${workspaceId}`;
      const runId = `run_${workspaceId}`;
      const createdTask = await setup.createTask({
        taskId,
        title: "Review procurement awards and logistics vendors",
        requestedBy: residentActor.id,
        priority: "normal",
        sourceEventIds,
        inputArtifactHashes
      });
      expect(createdTask.ok).toBe(true);

      const supervision = createResidentSupervisionRuntime({
        runtimeHandle: handle,
        actor: residentActor,
        now: () => nowIso,
        issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
          const advisory = task as unknown as { readonly taskId: string; readonly runId: string };
          return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
            wakeRuntime,
            taskId: advisory.taskId,
            runId: advisory.runId,
            runType: "investigation-planner",
            investigationId: `inv_${workspaceId}`
          });
        },
        sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
          handle,
          now: () => nowIso,
          operator,
          specialistGraph: graph
        })
      });

      const execution = await supervision.executeSourcedInvestigation({
        taskId,
        runId,
        runType: "investigation-planner",
        investigationId: `inv_${workspaceId}`
      }) as { recorded: { handoff: { outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[] } } };
      await supervision.stop();

      const planRef = execution.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "investigation-plan-artifact")!;
      const plan = await readStoredJsonArtifact(handle, planRef.artifactHash) as {
        contextPackRefs: readonly { contextPackId: string; contentHash: ContentHash }[];
        promptArtifactHash: ContentHash;
      };
      const graphPackRef = plan.contextPackRefs.find((ref) => ref.contextPackId === "accepted-graph-projection.v1")!;
      const corpusPackRef = plan.contextPackRefs.find((ref) => ref.contextPackId === "corpus-passages.v1")!;
      const graphPack = await readStoredJsonArtifact(handle, graphPackRef.contentHash) as {
        items: {
          assertions: readonly { assertionId: string }[];
          entities: readonly { entityId: string; safeLabel: string }[];
          relationships: readonly { relationshipId: string; sourceEntityId: string; targetEntityId: string; relationshipType: string }[];
        };
      };
      const corpusPack = await readStoredJsonArtifact(handle, corpusPackRef.contentHash) as {
        queryPlan: { exact: readonly string[]; bm25: readonly string[] };
      };
      const prompt = await readStoredJsonArtifact(handle, plan.promptArtifactHash) as { text: string };
      return { graphPack, corpusPack, prompt };
    };

    const coldStart = await runPlannerScenario(false);
    expect(coldStart.graphPack.items.entities).toEqual([]);
    expect(coldStart.graphPack.items.relationships).toEqual([]);

    const populated = await runPlannerScenario(true);
    expect(populated.graphPack.items.entities).toEqual([
      expect.objectContaining({ entityId: "ent_meridian", safeLabel: "Meridian Logistics" }),
      expect.objectContaining({ entityId: "ent_northgate", safeLabel: "Northgate Annex" })
    ]);
    expect(populated.graphPack.items.relationships).toEqual([
      expect.objectContaining({
        relationshipId: "rel_rel_award",
        sourceEntityId: "ent_northgate",
        targetEntityId: "ent_meridian",
        relationshipType: "awarded"
      })
    ]);
    expect(populated.corpusPack.queryPlan.exact).toEqual(
      expect.arrayContaining(["Northgate Annex", "Meridian Logistics"])
    );
    expect(populated.corpusPack.queryPlan.bm25).toEqual(
      expect.arrayContaining(["Northgate Annex", "Meridian Logistics"])
    );
    expect(populated.prompt.text).toContain("Northgate Annex");
    expect(populated.prompt.text).toContain("Meridian Logistics");
    expect(populated.prompt.text).toContain("awarded");

    const serializedPack = JSON.stringify(populated.graphPack);
    const serializedPlan = JSON.stringify(populated.corpusPack);
    for (const forbidden of [
      "Shadowfront Holdings",
      "Twinfront Vendors",
      "Tombstone Shell LLC",
      "CredRisk Agency Portal",
      "ent_shadowfront",
      "ent_twinfront",
      "ent_tombstone",
      "ent_credrisk"
    ]) {
      expect(serializedPack).not.toContain(forbidden);
      expect(serializedPlan).not.toContain(forbidden);
      expect(populated.prompt.text).not.toContain(forbidden);
    }
  }, 20_000);

  it("paginates knowledge-graph-gateway reads and skips empty labels without unbounded all-label dumps", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "cestus-c6a-gateway-"));
    tempDirs.push(rootDir);
    const workspaceId = "ws_c6a_gateway";
    createPortableWorkspace({
      rootDir,
      workspaceId,
      label: "Synthetic gateway pagination",
      createdBy: operator.id
    });
    const mounted = await createPortableIngestionMountResolver().resolve({ workspaceRoot: rootDir });
    if (!mounted.ok) throw new Error("Expected portable workspace to mount.");
    const workspace = mounted.workspace;
    try {
      const context = {
        actor: operator,
        occurredAt: nowIso,
        correlationId: "corr_c6a_gateway",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
      };

      const sourceRoot = join(rootDir, "source");
      mkdirSync(sourceRoot, { recursive: true });
      const text = "Synthetic agency dossier mentioning Apex Corp.";
      writeFileSync(join(sourceRoot, "dossier.txt"), text, "utf8");
      const ingestion = createIngestionRuntime({ mountedWorkspace: workspace, actor: operator });
      await ingestion.registerSource({
        sourceCollectionId: "src_gw",
        label: "Synthetic Gateway Dossier",
        rootUri: pathToFileURL(sourceRoot).href,
        sourceRoot
      });
      const batch = { sourceCollectionId: "src_gw", scanBatchId: "scan_gw", importBatchId: "imp_gw" };
      await ingestion.dryRunScan(batch);
      await ingestion.approveRawImport({ ...batch, approvedBy: operator.id });
      await ingestion.importApproved(batch);
      await ingestion.runParseJobs({});

      const ingestedEvents = await workspace.ledger.readAll();
      const ingested = ingestedEvents.find((event) => event.type === "evidence.ingested")!;
      const parsed = ingestedEvents.find((event) => event.type === "ingestion.parse.completed")!;
      if (ingested.type !== "evidence.ingested" || parsed.type !== "ingestion.parse.completed") {
        throw new Error("Expected ingested and parsed events.");
      }
      const evidenceId = ingested.payload.evidenceId;
      const extractionId = parsed.payload.parseJobId;
      const locator = { kind: "text" as const, block: 1, start: 0, end: text.length };
      await workspace.ledger.append({
        type: "knowledge.schema.recorded",
        version: 2,
        streamId: "knowledge",
        context,
        payload: investigationVocabulary
      });
      const proposed = await workspace.ledger.append({
        type: "knowledge.proposed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId: "as_gw_apex",
          workspaceId,
          schemaId: investigationVocabulary.schemaId,
          kind: "entity",
          predicate: "name",
          entityType: "organization",
          mentionId: "m_gw_apex",
          value: { type: "string", value: "Apex Corp" },
          evidence: [{
            workspaceId,
            evidenceId,
            extractionId,
            sourceContentHash: ingested.payload.contentHash,
            extractionContentHash: parsed.payload.outputHash,
            passageIndex: 0,
            locator,
            quote: text,
            provenanceEventIds: [ingested.id, parsed.id]
          }],
          provenance: { kind: "manual" }
        }
      });
      await workspace.ledger.append({
        type: "knowledge.mention.bound",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          mentionId: "m_gw_apex",
          assertionId: "as_gw_apex",
          entityId: "ent_gw_apex",
          entityType: "organization",
          label: "Apex Corp",
          previousEntityId: null,
          decisionId: "bind_gw_apex",
          rationale: "Verified entity"
        }
      });
      await workspace.ledger.append({
        type: "knowledge.reviewed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId: "as_gw_apex",
          proposalEventId: proposed.id,
          action: "accept",
          rationale: "Verified entity",
          decisionId: "accept_gw_apex"
        }
      });

      const baseTransport = new InMemoryHelixGraphTransport();
      await rebuildHelixFromLedger({
        databaseName: workspaceId,
        transport: baseTransport,
        events: await workspace.ledger.readAll(),
        blobStore: workspace.blobStore,
        derivativeStore: workspace.derivativeStore
      });

      const pagedNodeLabels: string[] = [];
      const pagedEdgeLabels: string[] = [];
      const groupSelectorLabels: string[] = [];
      const unboundedNodeLabels: string[] = [];
      const unboundedEdgeLabels: string[] = [];

      const instrumented: HelixGraphTransport = {
        endpoint: baseTransport.endpoint,
        healthCheck: () => baseTransport.healthCheck(),
        diagnostics: () => baseTransport.diagnostics(),
        assertWritePreconditions: () => baseTransport.assertWritePreconditions(),
        findNode: (db, label, key) => baseTransport.findNode(db, label, key),
        findNodesByLabel: async (db, label): Promise<readonly StoredHelixNode[]> => {
          unboundedNodeLabels.push(label);
          return await baseTransport.findNodesByLabel(db, label);
        },
        findNodesByLabelPage: async (db, label, options): Promise<readonly StoredHelixNode[]> => {
          expect(options.limit).toBeLessThanOrEqual(HELIX_MAX_FILTER_POINT_READS);
          pagedNodeLabels.push(label);
          return await baseTransport.findNodesByLabelPage(db, label, options);
        },
        findNodeGroups: async (db, selectors) => {
          for (const s of selectors) groupSelectorLabels.push(s.label);
          return await baseTransport.findNodeGroups(db, selectors);
        },
        insertNode: (db, label, key, props) => baseTransport.insertNode(db, label, key, props),
        supersedeNode: (db, label, key, props, rem) => baseTransport.supersedeNode(db, label, key, props, rem),
        findEdge: (db, label, key) => baseTransport.findEdge(db, label, key),
        findEdgesByLabel: async (db, label): Promise<readonly StoredHelixEdge[]> => {
          unboundedEdgeLabels.push(label);
          return await baseTransport.findEdgesByLabel(db, label);
        },
        findEdgesByLabelPage: async (db, label, options): Promise<readonly StoredHelixEdge[]> => {
          expect(options.limit).toBeLessThanOrEqual(HELIX_MAX_FILTER_POINT_READS);
          pagedEdgeLabels.push(label);
          return await baseTransport.findEdgesByLabelPage(db, label, options);
        },
        insertEdge: (input) => baseTransport.insertEdge(input),
        dropDatabase: (db) => baseTransport.dropDatabase(db),
        dropSyntheticNode: (db, label, key) => baseTransport.dropSyntheticNode(db, label, key),
        ensureNodeTextIndex: (spec) => baseTransport.ensureNodeTextIndex(spec),
        dropNodeTextIndex: (spec) => baseTransport.dropNodeTextIndex(spec),
        recreateNodeTextIndex: (spec) => baseTransport.recreateNodeTextIndex(spec),
        ensureStableKeyEqualityIndex: (spec) => baseTransport.ensureStableKeyEqualityIndex(spec),
        dropStableKeyEqualityIndex: (spec) => baseTransport.dropStableKeyEqualityIndex(spec),
        recreateStableKeyEqualityIndex: (spec) => baseTransport.recreateStableKeyEqualityIndex(spec)
      };

      const knowledge = createWorkspaceKnowledgeService(workspace);
      const dto = await createKnowledgeGraphGateway(instrumented, () => workspaceId)(workspace, operator, knowledge);

      expect(dto.entities).toEqual([expect.objectContaining({ entityId: "ent_gw_apex", canonicalLabel: "Apex Corp" })]);
      expect(pagedNodeLabels).toEqual(["Assertion"]);
      expect(pagedEdgeLabels.sort()).toEqual(["BOUND_TO", "CITES"]);
      expect(groupSelectorLabels).toEqual(["Organization"]);
      expect(unboundedNodeLabels.filter((label) => label !== WATERMARK_NODE_LABEL && label !== "HelixProjectionVersion")).toEqual([]);
      expect(unboundedEdgeLabels).toEqual([]);
    } finally {
      (mounted.workspace as { close?: () => void }).close?.();
    }
  });

  it("caps accepted-graph-projection.v1 to the run-type 32 KiB rendered section limit on timeline-builder and keeps relationship endpoints together", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-c6a-16k-timeline-"));
    tempDirs.push(workspaceRoot);
    const workspaceId = "ws_c6a_16k_timeline";
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId,
      label: "Synthetic 16 KiB rendered section test",
      createdAt: nowIso,
      createdBy: residentActor.id
    });
    const handle = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: workspaceRoot,
        env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
      }),
      actor: { id: "actor_c6a_16k", kind: "system", label: "C6a 16k Runtime" },
      now: () => nowIso
    });
    openHandles.push(handle);
    const setup = createAgentRuntime({ ledger: handle.ledger, actor: residentActor, now: () => nowIso, providers: [] });
    await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["timeline-builder"] });
    const mount = handle.mountedWorkspace!;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const context = {
      actor: operator,
      occurredAt: nowIso,
      correlationId: `corr_${workspaceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    };

    const text = "Synthetic procurement dossier dated 2026-03-14 listing 16 contracted entities and two award relationships.";
    const stored = await blobStore.put(Buffer.from(text, "utf8"));
    const occurrenceId = "occ_16k_01";
    await handle.ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: `ingestion_occurrence_${occurrenceId}`,
      context,
      payload: {
        occurrenceId,
        scanBatchId: "scan_16k",
        sourceCollectionId: "src_16k",
        contentHash: stored.contentHash,
        sourcePath: "records/dossier_16k.txt",
        sizeBytes: stored.sizeBytes,
        observedAt: nowIso,
        status: "new"
      }
    });
    const ingested = await handle.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_16k_01",
      context,
      payload: {
        evidenceId: "ev_16k_01",
        source: { kind: "file", label: "dossier_16k.txt" },
        contentHash: stored.contentHash,
        mediaType: "text/plain",
        sizeBytes: stored.sizeBytes
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_evidence_link_ev_16k_01",
      context: { ...context, causationId: ingested.id },
      payload: {
        evidenceId: "ev_16k_01",
        sourceCollectionId: "src_16k",
        importBatchId: "imp_16k",
        contentHash: stored.contentHash,
        occurrenceIds: [occurrenceId]
      }
    });
    const extractionId = "parse_ev_16k_01";
    const locator = { kind: "text" as const, block: 1, start: 0, end: text.length };
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId: "ev_16k_01",
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format: "text",
      text,
      passages: [{ text, locator }]
    }))));
    const parsed = await handle.ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context: { ...context, causationId: linked.id },
      payload: {
        sourceCollectionId: "src_16k",
        importBatchId: "imp_16k",
        evidenceId: "ev_16k_01",
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: nowIso
      }
    });
    await handle.ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    for (let i = 0; i < 36; i += 1) {
      const idx = String(i).padStart(2, "0");
      const assertionId = `as_16k_entity_${idx}`;
      const mentionId = `m_16k_entity_${idx}`;
      const label = `Synthetic Regional Contractor Organization ${idx} Operating Detention Transport Services`;
      const proposed = await handle.ledger.append({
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
          value: { type: "string", value: label },
          evidence: [{
            workspaceId,
            evidenceId: "ev_16k_01",
            extractionId,
            sourceContentHash: stored.contentHash,
            extractionContentHash: derivative.contentHash,
            passageIndex: 0,
            locator,
            quote: text,
            provenanceEventIds: [ingested.id, parsed.id]
          }],
          provenance: { kind: "manual" }
        }
      });
      await handle.ledger.append({
        type: "knowledge.mention.bound",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          mentionId,
          assertionId,
          entityId: `ent_16k_${idx}`,
          entityType: "organization",
          label,
          previousEntityId: null,
          decisionId: `bind_16k_${idx}`,
          rationale: "Verified entity"
        }
      });
      await handle.ledger.append({
        type: "knowledge.reviewed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId,
          proposalEventId: proposed.id,
          action: "accept",
          rationale: "Accepted entity",
          decisionId: `acc_16k_${idx}`
        }
      });
    }
    const relProposed = await handle.ledger.append({
      type: "knowledge.proposed",
      version: 2,
      streamId: "knowledge",
      context,
      payload: {
        assertionId: "as_16k_rel_00",
        workspaceId,
        schemaId: investigationVocabulary.schemaId,
        kind: "relationship",
        predicate: "awarded",
        subjectMentionId: "m_16k_entity_00",
        value: { type: "entity", mentionId: "m_16k_entity_01" },
        evidence: [{
          workspaceId,
          evidenceId: "ev_16k_01",
          extractionId,
          sourceContentHash: stored.contentHash,
          extractionContentHash: derivative.contentHash,
          passageIndex: 0,
          locator,
          quote: text,
          provenanceEventIds: [ingested.id, parsed.id]
        }],
        provenance: { kind: "manual" }
      }
    });
    await handle.ledger.append({
      type: "knowledge.reviewed",
      version: 2,
      streamId: "knowledge",
      context,
      payload: {
        assertionId: "as_16k_rel_00",
        proposalEventId: relProposed.id,
        action: "accept",
        rationale: "Accepted relationship",
        decisionId: "acc_16k_rel_00"
      }
    });

    const taskId = "task_c6a_16k_timeline";
    const runId = "run_c6a_16k_timeline";
    const createdTask = await setup.createTask({
      taskId,
      title: "Build timeline for 16-entity procurement dossier",
      requestedBy: residentActor.id,
      priority: "normal",
      sourceEventIds: [ingested.id, linked.id],
      inputArtifactHashes: [stored.contentHash]
    });
    expect(createdTask.ok).toBe(true);

    const supervision = createResidentSupervisionRuntime({
      runtimeHandle: handle,
      actor: residentActor,
      now: () => nowIso,
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        const sourced = task as unknown as { readonly taskId: string; readonly runId: string };
        return await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: sourced.taskId,
          runId: sourced.runId,
          runType: "timeline-builder"
        });
      },
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
        handle,
        now: () => nowIso,
        operator
      })
    });
    const execution = await supervision.executeSourcedInvestigation({
      taskId,
      runId,
      runType: "timeline-builder",
      evidenceIds: ["ev_16k_01"]
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[] } } };
    await supervision.stop();

    expect(execution.recorded.handoff.status).toBe("ready-for-review");
    const artifactRef = execution.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "timeline-artifact")!;
    const timelineArtifact = await readStoredJsonArtifact(handle, artifactRef.artifactHash) as {
      contextPackRefs: readonly { contextPackId: string; contentHash: ContentHash }[];
    };
    const graphPackRef = timelineArtifact.contextPackRefs.find((ref) => ref.contextPackId === "accepted-graph-projection.v1")!;
    const graphPack = await readStoredJsonArtifact(handle, graphPackRef.contentHash) as {
      items: {
        assertions: readonly { assertionId: string }[];
        entities: readonly { entityId: string }[];
        relationships: readonly { relationshipId: string; sourceEntityId: string; targetEntityId: string }[];
      };
      omissions: readonly { reasonCode: string; refKind: string; count: number }[];
    };
    expect(graphPack.omissions.some((omission) => omission.reasonCode === "context-budget-omitted")).toBe(true);
    const entityIds = new Set(graphPack.items.entities.map((entity) => entity.entityId));
    for (const rel of graphPack.items.relationships) {
      expect(entityIds.has(rel.sourceEntityId)).toBe(true);
      expect(entityIds.has(rel.targetEntityId)).toBe(true);
    }
  }, 20_000);

  it("resolves all mounted planner context packs (including 32 KiB governance-locks.v1) for 110 production-shaped 71-char evidence IDs", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-c6a-110-prod-ids-"));
    tempDirs.push(workspaceRoot);
    const workspaceId = "ws_c6a_110_prod_ids";
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId,
      label: "Synthetic 110 production-shaped evidence IDs",
      createdAt: nowIso,
      createdBy: residentActor.id
    });
    const handle = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: workspaceRoot,
        env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
      }),
      actor: { id: "actor_c6a_110", kind: "system", label: "C6a 110 Runtime" },
      now: () => nowIso
    });
    openHandles.push(handle);
    const setup = createAgentRuntime({ ledger: handle.ledger, actor: residentActor, now: () => nowIso, providers: [] });
    await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["investigation-planner"] });
    const mount = handle.mountedWorkspace!;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const context = {
      actor: operator,
      occurredAt: nowIso,
      correlationId: `corr_${workspaceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    };

    const sourceEventIds: string[] = [];
    const inputArtifactHashes: `sha256:${string}`[] = [];
    for (let i = 0; i < 110; i += 1) {
      const text = `Synthetic production record ${i} for fiscal audit.`;
      const stored = await blobStore.put(Buffer.from(text, "utf8"));
      const evidenceId = `ev_${stored.contentHash.slice("sha256:".length)}`;
      expect(evidenceId.length).toBe(67);
      const occurrenceId = `occ_${String(i).padStart(4, "0")}`;
      await handle.ledger.append({
        type: "ingestion.occurrence.observed",
        version: 1,
        streamId: `ingestion_occurrence_${occurrenceId}`,
        context,
        payload: {
          occurrenceId,
          scanBatchId: "scan_110",
          sourceCollectionId: "src_110",
          contentHash: stored.contentHash,
          sourcePath: `records/record_${String(i).padStart(4, "0")}.txt`,
          sizeBytes: stored.sizeBytes,
          observedAt: nowIso,
          status: "new"
        }
      });
      const ingested = await handle.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context,
        payload: {
          evidenceId,
          source: { kind: "file", label: `record_${String(i).padStart(4, "0")}.txt` },
          contentHash: stored.contentHash,
          mediaType: "text/plain",
          sizeBytes: stored.sizeBytes
        }
      });
      const linked = await handle.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_evidence_link_${evidenceId}`,
        context: { ...context, causationId: ingested.id },
        payload: {
          evidenceId,
          sourceCollectionId: "src_110",
          importBatchId: "imp_110",
          contentHash: stored.contentHash,
          occurrenceIds: [occurrenceId]
        }
      });
      sourceEventIds.push(ingested.id, linked.id);
      inputArtifactHashes.push(stored.contentHash);
    }

    const taskId = "task_c6a_110_prod";
    const runId = "run_c6a_110_prod";
    const createdTask = await setup.createTask({
      taskId,
      title: "Plan investigation across 110 production-shaped documents",
      requestedBy: residentActor.id,
      priority: "normal",
      sourceEventIds,
      inputArtifactHashes
    });
    expect(createdTask.ok).toBe(true);

    const supervision = createResidentSupervisionRuntime({
      runtimeHandle: handle,
      actor: residentActor,
      now: () => nowIso,
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        const advisory = task as unknown as { readonly taskId: string; readonly runId: string };
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: advisory.taskId,
          runId: advisory.runId,
          runType: "investigation-planner",
          investigationId: "inv_c6a_110_prod"
        });
      },
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
        handle,
        now: () => nowIso,
        operator
      })
    });
    const execution = await supervision.executeSourcedInvestigation({
      taskId,
      runId,
      runType: "investigation-planner",
      investigationId: "inv_c6a_110_prod"
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[] } } };
    await supervision.stop();

    expect(execution.recorded.handoff.status).toBe("ready-for-review");
    const planRef = execution.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "investigation-plan-artifact")!;
    const plan = await readStoredJsonArtifact(handle, planRef.artifactHash) as {
      contextPackRefs: readonly { contextPackId: string; contentHash: ContentHash; sizeBytes: number }[];
    };
    const govRef = plan.contextPackRefs.find((ref) => ref.contextPackId === "governance-locks.v1")!;
    const evRef = plan.contextPackRefs.find((ref) => ref.contextPackId === "evidence-summary.v1")!;
    expect(govRef.sizeBytes).toBeLessThanOrEqual(32_768);
    expect(evRef.sizeBytes).toBeLessThanOrEqual(65_536);
    const govPack = await readStoredJsonArtifact(handle, govRef.contentHash) as {
      omissions: readonly { refKind: string; count: number }[];
    };
    expect(govPack.omissions.some((omission) => omission.refKind === "evidence" && omission.count > 0)).toBe(true);
  }, 30_000);

  it("uses only the latest binding per mention when an identity repair moves a mention to a new entity while the old entity survives", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-c6a-repair-mention-"));
    tempDirs.push(workspaceRoot);
    const workspaceId = "ws_c6a_repair_mention";
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId,
      label: "Synthetic mention repair test",
      createdAt: nowIso,
      createdBy: residentActor.id
    });
    const handle = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: workspaceRoot,
        env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
      }),
      actor: { id: "actor_c6a_repair", kind: "system", label: "C6a Repair Runtime" },
      now: () => nowIso
    });
    openHandles.push(handle);
    const setup = createAgentRuntime({ ledger: handle.ledger, actor: residentActor, now: () => nowIso, providers: [] });
    await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["investigation-planner"] });
    const mount = handle.mountedWorkspace!;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const context = {
      actor: operator,
      occurredAt: nowIso,
      correlationId: `corr_${workspaceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    };

    const text = "Synthetic contract naming Original Surviving Org and Moved Target Org.";
    const stored = await blobStore.put(Buffer.from(text, "utf8"));
    await handle.ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: "ingestion_occurrence_occ_rep_01",
      context,
      payload: {
        occurrenceId: "occ_rep_01",
        scanBatchId: "scan_rep",
        sourceCollectionId: "src_rep",
        contentHash: stored.contentHash,
        sourcePath: "records/repair.txt",
        sizeBytes: stored.sizeBytes,
        observedAt: nowIso,
        status: "new"
      }
    });
    const ingested = await handle.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: "evidence_ev_rep_01",
      context,
      payload: {
        evidenceId: "ev_rep_01",
        source: { kind: "file", label: "repair.txt" },
        contentHash: stored.contentHash,
        mediaType: "text/plain",
        sizeBytes: stored.sizeBytes
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_evidence_link_ev_rep_01",
      context: { ...context, causationId: ingested.id },
      payload: {
        evidenceId: "ev_rep_01",
        sourceCollectionId: "src_rep",
        importBatchId: "imp_rep",
        contentHash: stored.contentHash,
        occurrenceIds: ["occ_rep_01"]
      }
    });
    const extractionId = "parse_ev_rep_01";
    const locator = { kind: "text" as const, block: 1, start: 0, end: text.length };
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionArtifactSchema.parse({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId: "ev_rep_01",
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format: "text",
      text,
      passages: [{ text, locator }]
    }))));
    const parsed = await handle.ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context: { ...context, causationId: linked.id },
      payload: {
        sourceCollectionId: "src_rep",
        importBatchId: "imp_rep",
        evidenceId: "ev_rep_01",
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: nowIso
      }
    });
    await handle.ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    const proposeAndAccept = async (assertionId: string, mentionId: string, value: string) => {
      const proposed = await handle.ledger.append({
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
          value: { type: "string", value },
          evidence: [{
            workspaceId,
            evidenceId: "ev_rep_01",
            extractionId,
            sourceContentHash: stored.contentHash,
            extractionContentHash: derivative.contentHash,
            passageIndex: 0,
            locator,
            quote: text,
            provenanceEventIds: [ingested.id, parsed.id]
          }],
          provenance: { kind: "manual" }
        }
      });
      await handle.ledger.append({
        type: "knowledge.reviewed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId,
          proposalEventId: proposed.id,
          action: "accept",
          rationale: "Accepted entity",
          decisionId: `acc_${assertionId}`
        }
      });
    };

    await proposeAndAccept("as_rep_survive", "m_rep_survive", "Original Surviving Org");
    await proposeAndAccept("as_rep_moved", "m_rep_moved", "Moved Target Org");

    await handle.ledger.append({
      type: "knowledge.mention.bound",
      version: 2,
      streamId: "knowledge",
      context,
      payload: {
        mentionId: "m_rep_survive",
        assertionId: "as_rep_survive",
        entityId: "ent_surviving",
        entityType: "organization",
        label: "Original Surviving Org",
        previousEntityId: null,
        decisionId: "bind_survive",
        rationale: "Initial binding"
      }
    });
    const staleBind = await handle.ledger.append({
      type: "knowledge.mention.bound",
      version: 2,
      streamId: "knowledge",
      context,
      payload: {
        mentionId: "m_rep_moved",
        assertionId: "as_rep_moved",
        entityId: "ent_surviving",
        entityType: "organization",
        label: "Wrong Stale Alias",
        previousEntityId: null,
        decisionId: "bind_moved_initial",
        rationale: "Mistakenly bound to surviving entity"
      }
    });
    const repairedBind = await handle.ledger.append({
      type: "knowledge.mention.bound",
      version: 2,
      streamId: "knowledge",
      context,
      payload: {
        mentionId: "m_rep_moved",
        assertionId: "as_rep_moved",
        entityId: "ent_target",
        entityType: "organization",
        label: "Moved Target Org",
        previousEntityId: "ent_surviving",
        decisionId: "bind_moved_repaired",
        rationale: "Moved mention to distinct target entity"
      }
    });

    const taskId = "task_c6a_repair_mention";
    const runId = "run_c6a_repair_mention";
    const createdTask = await setup.createTask({
      taskId,
      title: "Plan investigation after mention identity repair",
      requestedBy: residentActor.id,
      priority: "normal",
      sourceEventIds: [ingested.id, linked.id],
      inputArtifactHashes: [stored.contentHash]
    });
    expect(createdTask.ok).toBe(true);

    const supervision = createResidentSupervisionRuntime({
      runtimeHandle: handle,
      actor: residentActor,
      now: () => nowIso,
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        const advisory = task as unknown as { readonly taskId: string; readonly runId: string };
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: advisory.taskId,
          runId: advisory.runId,
          runType: "investigation-planner",
          investigationId: "inv_c6a_repair"
        });
      },
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
        handle,
        now: () => nowIso,
        operator
      })
    });
    const execution = await supervision.executeSourcedInvestigation({
      taskId,
      runId,
      runType: "investigation-planner",
      investigationId: "inv_c6a_repair"
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[] } } };
    await supervision.stop();

    expect(execution.recorded.handoff.status).toBe("ready-for-review");
    const planRef = execution.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "investigation-plan-artifact")!;
    const plan = await readStoredJsonArtifact(handle, planRef.artifactHash) as {
      contextPackRefs: readonly { contextPackId: string; contentHash: ContentHash }[];
    };
    const graphPackRef = plan.contextPackRefs.find((ref) => ref.contextPackId === "accepted-graph-projection.v1")!;
    const graphPack = await readStoredJsonArtifact(handle, graphPackRef.contentHash) as {
      items: {
        entities: readonly { entityId: string; safeLabel: string; sourceEventIds: readonly string[] }[];
      };
    };
    const surviving = graphPack.items.entities.find((entity) => entity.entityId === "ent_surviving");
    const target = graphPack.items.entities.find((entity) => entity.entityId === "ent_target");
    expect(surviving).toBeDefined();
    expect(surviving!.safeLabel).toBe("Original Surviving Org");
    expect(surviving!.sourceEventIds).not.toContain(staleBind.id);
    expect(surviving!.sourceEventIds).not.toContain(repairedBind.id);
    expect(target).toBeDefined();
    expect(target!.safeLabel).toBe("Moved Target Org");
    expect(target!.sourceEventIds).toContain(repairedBind.id);
    expect(target!.sourceEventIds).not.toContain(staleBind.id);
  }, 20_000);
});
