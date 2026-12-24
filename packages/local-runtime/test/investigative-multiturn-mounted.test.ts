import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryHelixGraphTransport,
  type HelixReadClient
} from "../../helix-contrib/src/index.js";
import { extractDocument } from "../../ingestion/src/extraction.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { activeGovernancePolicyRef } from "../../ontology/src/governance-read-model.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { createAgentRuntime } from "../../agent/src/runtime.js";
import { handleAgentHttpRoute } from "../src/agent-http-routes.js";
import {
  bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory,
  bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory
} from "../src/agent-runtime-factory.js";
import { createMountedSourcedInvestigationExecutionPort } from "../src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { createMountedInvestigativeMultiTurnExecutor } from "../src/mounted-investigative-multiturn-executor.js";
import { createMountedModelInputRestrictionCache } from "../src/mounted-model-input-restriction.js";
import { createSqlitePrrRuntime, type LocalRuntimeHandle } from "../src/runtime-factory.js";
import type { MountedSpecialistGraph } from "../src/specialist-graph-context.js";
import {
  createResidentSupervisionRuntime,
  type ResidentSupervisionRuntime
} from "../src/wake-supervisor-runtime.js";

const tempDirs: string[] = [];
const handles: LocalRuntimeHandle[] = [];
const supervisions: ResidentSupervisionRuntime[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (supervisions.length > 0) {
    await supervisions.pop()!.stop();
  }
  while (handles.length > 0) {
    handles.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const sha256Hex = (bytes: Buffer | string): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function readManifestArtifact(
  handle: LocalRuntimeHandle,
  contentHash: `sha256:${string}`
): Promise<unknown> {
  const manifestStore = new FileBlobStore(join(handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-manifest"));
  const bytes = await manifestStore.get(contentHash);
  return JSON.parse(bytes.toString("utf8"));
}

async function createMountedMultiTurnFixture(options?: {
  readonly enableEmbeddings?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), "cestus-mt-mounted-"));
  tempDirs.push(root);
  let clockMs = Date.parse("2026-08-15T12:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();
  const advanceClock = (ms: number) => {
    clockMs += ms;
  };
  const workspaceId = "ws_mt_mounted_001";
  createPortableWorkspace({
    rootDir: root,
    workspaceId,
    label: "Mounted Multi-Turn Investigative Corpus",
    createdAt: now(),
    createdBy: "agent_default"
  });
  const config = resolveLocalRuntimeConfig({
    cwd: root,
    env: {
      CESTUS_LOCAL_STORAGE: "portable-workspace",
      CESTUS_WORKSPACE_ROOT: root
    }
  });
  const actor = { id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const };
  const operator = { id: "actor_mt_operator", kind: "human" as const, label: "Multi-Turn Operator" };
  const handle = createSqlitePrrRuntime({
    config,
    actor: { id: "actor_mt_test", kind: "system", label: "Multi-Turn Test" },
    now
  });
  handles.push(handle);
  const setupRuntime = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
  await setupRuntime.initializeDefaultIdentity({
    workspaceId,
    allowedRunTypes: ["contradiction-finder", "investigation-planner", "timeline-builder", "report-builder"]
  });

  const mount = handle.mountedWorkspace!;
  const blobStore = new FileBlobStore(mount.paths.blobRoot);
  const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
  const sourceEventIds: string[] = [];
  const inputArtifactHashes: `sha256:${string}`[] = [];
  const evidenceHashes = new Map<string, `sha256:${string}`>();

  const registerSource = async (sourceCollectionId: string, agencyId: string, agencyName: string) => {
    await handle.ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: `ingestion_source_${sourceCollectionId}`,
      context: {
        actor: operator,
        occurredAt: now(),
        correlationId: `corr_${sourceCollectionId}`,
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      },
      payload: {
        sourceCollectionId,
        label: agencyName,
        producer: { agencyId, name: agencyName },
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: `file:///synthetic/${sourceCollectionId}`,
        workspaceUri: "file:///synthetic/workspace"
      }
    });
  };

  await registerSource("src_procurement", "agency_county_procurement", "County Procurement Office");
  await registerSource("src_finance", "agency_county_finance", "County Finance Department");

  const ingestTextDoc = async (doc: {
    readonly evidenceId: string;
    readonly sourceCollectionId: string;
    readonly label: string;
    readonly passages: readonly string[];
    readonly includeInTask?: boolean;
  }) => {
    const context = {
      actor: operator,
      occurredAt: now(),
      correlationId: `corr_${doc.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const sourceBytes = Buffer.from(doc.passages.join("\n\n"), "utf8");
    const stored = await blobStore.put(sourceBytes);
    evidenceHashes.set(doc.evidenceId, stored.contentHash);
    const occurrenceId = `occ_${doc.evidenceId}`;
    const observed = await handle.ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: `ingestion_occurrence_${occurrenceId}`,
      context,
      payload: {
        occurrenceId,
        scanBatchId: "scan_mt_01",
        sourceCollectionId: doc.sourceCollectionId,
        contentHash: stored.contentHash,
        sourcePath: `county_records/2026/${doc.label}`,
        sizeBytes: stored.sizeBytes,
        observedAt: now(),
        status: "new"
      }
    });
    const ingested = await handle.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: `evidence_${doc.evidenceId}`,
      context: { ...context, causationId: observed.id },
      payload: {
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        mediaType: "text/plain",
        sizeBytes: stored.sizeBytes,
        source: { kind: "dataset", label: doc.label }
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: `ingestion_evidence_link_${doc.evidenceId}`,
      context: { ...context, causationId: ingested.id },
      payload: {
        sourceCollectionId: doc.sourceCollectionId,
        importBatchId: "imp_mt_01",
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        occurrenceIds: [occurrenceId]
      }
    });
    const extractionId = `parse_${doc.evidenceId}`;
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId: doc.evidenceId,
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format: "text",
      text: doc.passages.join("\n\n"),
      passages: doc.passages.map((text, index) => ({
        locator: { kind: "text", block: index + 1, start: 0, end: text.length },
        text
      }))
    })));
    await handle.ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context: { ...context, causationId: linked.id },
      payload: {
        sourceCollectionId: doc.sourceCollectionId,
        importBatchId: "imp_mt_01",
        evidenceId: doc.evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: now()
      }
    });
    if (doc.includeInTask !== false) {
      sourceEventIds.push(ingested.id, linked.id);
      inputArtifactHashes.push(stored.contentHash);
    }
  };

  const ingestCsvDoc = async (doc: {
    readonly evidenceId: string;
    readonly sourceCollectionId: string;
    readonly label: string;
    readonly csvText: string;
    readonly includeInTask?: boolean;
  }) => {
    const context = {
      actor: operator,
      occurredAt: now(),
      correlationId: `corr_${doc.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const sourceBytes = Buffer.from(doc.csvText, "utf8");
    const stored = await blobStore.put(sourceBytes);
    evidenceHashes.set(doc.evidenceId, stored.contentHash);
    const occurrenceId = `occ_${doc.evidenceId}`;
    const observed = await handle.ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: `ingestion_occurrence_${occurrenceId}`,
      context,
      payload: {
        occurrenceId,
        scanBatchId: "scan_mt_01",
        sourceCollectionId: doc.sourceCollectionId,
        contentHash: stored.contentHash,
        sourcePath: `county_records/2026/${doc.label}`,
        sizeBytes: stored.sizeBytes,
        observedAt: now(),
        status: "new"
      }
    });
    const ingested = await handle.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: `evidence_${doc.evidenceId}`,
      context: { ...context, causationId: observed.id },
      payload: {
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        mediaType: "text/csv",
        sizeBytes: stored.sizeBytes,
        source: { kind: "dataset", label: doc.label }
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: `ingestion_evidence_link_${doc.evidenceId}`,
      context: { ...context, causationId: ingested.id },
      payload: {
        sourceCollectionId: doc.sourceCollectionId,
        importBatchId: "imp_mt_01",
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        occurrenceIds: [occurrenceId]
      }
    });
    const extractionId = `parse_${doc.evidenceId}`;
    const extracted = await extractDocument({
      evidenceId: doc.evidenceId,
      extractionId,
      sourceContentHash: stored.contentHash,
      mediaType: "text/csv",
      content: sourceBytes,
      sheetLabel: doc.label
    });
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extracted)));
    await handle.ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context: { ...context, causationId: linked.id },
      payload: {
        sourceCollectionId: doc.sourceCollectionId,
        importBatchId: "imp_mt_01",
        evidenceId: doc.evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: now()
      }
    });
    if (doc.includeInTask !== false) {
      sourceEventIds.push(ingested.id, linked.id);
      inputArtifactHashes.push(stored.contentHash);
    }
  };

  await ingestTextDoc({
    evidenceId: "ev_contract_01",
    sourceCollectionId: "src_procurement",
    label: "IGSA-24-0991_Contract.txt",
    passages: [
      "Contract Number IGSA-24-0991 awarded to Vendor ID VID-HARBOR-9 establishes a daily base rate of $82.50 per bed starting 2025-03-01 at Facility FAC-NORTH-01."
    ]
  });
  await ingestTextDoc({
    evidenceId: "ev_audit_02",
    sourceCollectionId: "src_finance",
    label: "Finance_Audit_Memo_2025.txt",
    passages: [
      "Finance Audit Memo references Vendor ID VID-HARBOR-9 and Facility FAC-NORTH-01, noting unamended surcharge invoices billed $114.00 per bed effective 2025-03-01.",
      "Supplemental telemetry appendix mentions quarterly reconciliation item OMEGA-44110 for Harbor Transit."
    ]
  });
  await ingestCsvDoc({
    evidenceId: "ev_rates_before",
    sourceCollectionId: "src_procurement",
    label: "rates_q1.csv",
    csvText: [
      "ContractId,VendorId,FacilityCode,DailyRate",
      "IGSA-24-0991,VID-HARBOR-9,FAC-NORTH-01,$82.50",
      "IGSA-24-1002,VID-OTHER-2,FAC-SOUTH-02,$71.00"
    ].join("\n")
  });
  await ingestTextDoc({
    evidenceId: "ev_appendix_03",
    sourceCollectionId: "src_finance",
    label: "Supplemental_Log_03.txt",
    passages: [
      "Administrative cover page section 01.",
      "Administrative cover page section 02.",
      "Administrative cover page section 03.",
      "Administrative cover page section 04.",
      "Administrative cover page section 05.",
      "Transit item ZETA-77663 confirms surcharge disbursement of $117.33.",
      "Administrative cover page section 07.",
      "Administrative cover page section 08.",
      "Administrative cover page section 09.",
      "Administrative cover page section 10.",
      "Administrative cover page section 11."
    ]
  });
  await ingestCsvDoc({
    evidenceId: "ev_rates_after",
    sourceCollectionId: "src_finance",
    label: "rates_q2.csv",
    csvText: [
      "ContractId,VendorId,FacilityCode,DailyRate",
      "IGSA-24-0991,VID-HARBOR-9,FAC-NORTH-01,$114.00",
      "IGSA-24-1002,VID-OTHER-2,FAC-SOUTH-02,$71.00"
    ].join("\n")
  });

  const leakedSentinels: string[] = [];
  const governance = new GovernanceService({ ledger: handle.ledger, actor: operator });

  leakedSentinels.push("QUARANTINE_MT_SENTINEL_ALPHA");
  await ingestTextDoc({
    evidenceId: "ev_quarantined_04",
    sourceCollectionId: "src_finance",
    label: "Quarantined_Notes.txt",
    passages: ["QUARANTINE_MT_SENTINEL_ALPHA confidential whistleblower remarks on IGSA-24-0991 daily bed rate."]
  });
  await governance.quarantineEvidence({
    evidenceId: "ev_quarantined_04",
    quarantineId: "quarantine_mt_04",
    quarantinedBy: operator.id,
    reason: "Restricted draft.",
    lockLevel: "workflow"
  });

  leakedSentinels.push("TOMBSTONE_MT_SENTINEL_BRAVO");
  await ingestTextDoc({
    evidenceId: "ev_tombstoned_05",
    sourceCollectionId: "src_finance",
    label: "Tombstoned_Draft.txt",
    passages: ["TOMBSTONE_MT_SENTINEL_BRAVO withdrawn billing draft for IGSA-24-0991."]
  });
  await governance.tombstoneEvidence({
    evidenceId: "ev_tombstoned_05",
    tombstoneId: "tombstone_mt_05",
    tombstonedBy: operator.id,
    reason: "Withdrawn."
  });

  leakedSentinels.push("TAGGED_RISK_MT_SENTINEL_CHARLIE");
  await ingestTextDoc({
    evidenceId: "ev_cred_06",
    sourceCollectionId: "src_finance",
    label: "Credential_Risk.txt",
    passages: ["TAGGED_RISK_MT_SENTINEL_CHARLIE portal access risk note for IGSA-24-0991."]
  });
  await governance.classifyEvidence({
    evidenceId: "ev_cred_06",
    policy: activeGovernancePolicyRef(await handle.ledger.readAll()),
    classifier: { actorId: operator.id, kind: "human", label: operator.label },
    tags: [{ tag: "credential_risk", confidence: 1, rationale: "Flagged for governance review." }]
  });

  const restrictedSegment40 = "RESTRICTED_40CHAR_SEGMENT_DELTA internal confidential procurement ledger audit memorandum spanning quarterly invoice verification";
  leakedSentinels.push("RESTRICTED_40CHAR_SEGMENT_DELTA");
  await ingestTextDoc({
    evidenceId: "ev_restricted_origin_07",
    sourceCollectionId: "src_procurement",
    label: "Restricted_Origin.txt",
    passages: [restrictedSegment40],
    includeInTask: false
  });
  await governance.quarantineEvidence({
    evidenceId: "ev_restricted_origin_07",
    quarantineId: "quarantine_mt_origin_07",
    quarantinedBy: operator.id,
    reason: "Sealed origin.",
    lockLevel: "workflow"
  });
  await ingestTextDoc({
    evidenceId: "ev_embedded_restricted_08",
    sourceCollectionId: "src_procurement",
    label: "Embedded_Restricted_Copy.txt",
    passages: [
      "Public cover note on IGSA-24-0991 procurement tracking.",
      restrictedSegment40
    ]
  });

  leakedSentinels.push("OUT_OF_SCOPE_MT_SENTINEL_ECHO");
  await ingestTextDoc({
    evidenceId: "ev_out_of_scope_99",
    sourceCollectionId: "src_finance",
    label: "Out_Of_Scope_Secret.txt",
    passages: ["OUT_OF_SCOPE_MT_SENTINEL_ECHO unrelated case notes mentioning IGSA-24-0991."],
    includeInTask: false
  });

  const selectedEvidenceIds = [
    "ev_contract_01",
    "ev_audit_02",
    "ev_appendix_03",
    "ev_rates_before",
    "ev_rates_after",
    "ev_quarantined_04",
    "ev_tombstoned_05",
    "ev_cred_06",
    "ev_embedded_restricted_08"
  ];

  const embeddingProvider = options?.enableEmbeddings === true
    ? {
        modelId: "test-embed-v1",
        dimensions: 4,
        maxInputChars: 2000,
        embedBatch: async (texts: readonly string[]): Promise<readonly Float32Array[]> =>
          texts.map((text) => {
            const lower = text.toLowerCase();
            return new Float32Array([
              lower.includes("zeta") || lower.includes("harbor") ? 1 : 0.1,
              lower.includes("disbursement") || lower.includes("surcharge") ? 1 : 0.1,
              lower.includes("117") || lower.includes("114") ? 1 : 0.1,
              0.5
            ]);
          })
      }
    : undefined;

  const transport = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({
    databaseName: workspaceId,
    transport,
    events: await handle.ledger.readAll(),
    blobStore,
    derivativeStore,
    ...(embeddingProvider === undefined ? {} : { embeddingProvider })
  });

  const client: HelixReadClient & { executeRawRead: typeof transport.executeRawRead } = {
    executeRawRead: (req) => transport.executeRawRead(req),
    executeRead: async <R>(batch: Parameters<HelixReadClient["executeRead"]>[0]): Promise<R> => {
      const json = batch.toQueryJson();
      const { query } = JSON.parse(json) as {
        readonly query: {
          readonly read: {
            readonly returns: readonly string[];
            readonly entries?: readonly { readonly query?: { readonly name?: string; readonly root?: unknown } }[];
          };
        };
      };
      if (query.read.returns.includes("result0") || query.read.returns.includes("result1")) {
        const passageNodes = await transport.findNodesByLabel(workspaceId, "Passage");
        const out: Record<string, unknown> = {};
        for (const binding of query.read.returns) {
          if (binding === "result0") {
            out[binding] = passageNodes
              .filter((node) => json.includes(`doc:${String(node.properties.evidenceId)}`))
              .slice(0, 9)
              .map((node) => ({ $label: node.label, stableKey: node.stableKey, ...node.properties }));
          } else {
            out[binding] = [];
          }
        }
        return out as R;
      }
      if (!json.includes("text_search_nodes")) {
        try {
          return await transport.executeRead<R>(batch);
        } catch (error) {
          if (
            !json.includes("IdentifierHub") &&
            error instanceof Error &&
            (error.message.includes("In-memory read root is not a value_map") ||
              error.message.includes("Unsupported in-memory read step"))
          ) {
            return Object.fromEntries(query.read.returns.map((binding) => [binding, []])) as R;
          }
          throw error;
        }
      }
      const entryByName = new Map(
        (query.read.entries ?? []).flatMap((entry) =>
          typeof entry.query?.name === "string" ? [[entry.query.name, entry.query.root] as const] : []
        )
      );
      const passageNodes = await transport.findNodesByLabel(workspaceId, "Passage");
      const out: Record<string, unknown> = {};
      for (const binding of query.read.returns) {
        const entryJson = JSON.stringify(entryByName.get(binding) ?? {});
        const queryText = JSON.parse(
          `"${/"query_text":\{"value":\{"string":"((?:[^"\\]|\\.)*)"\}\}/.exec(entryJson)?.[1] ?? ""}"`
        ) as string;
        const kMatch = /"k":\{"literal":(\d+)\}/.exec(entryJson);
        const k = kMatch === null ? 20 : Number(kMatch[1]);
        const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
        const allowedMatch = /"string_array":(\[[^\]]*\])/.exec(entryJson);
        const allowedExtractions = allowedMatch === null ? undefined : JSON.parse(allowedMatch[1]!) as string[];
        out[binding] = passageNodes
          .filter((node) => allowedExtractions === undefined || allowedExtractions.includes(String(node.properties.extractionId)))
          .map((node) => ({
            node,
            score: terms.filter((term) => String(node.properties.text).toLowerCase().includes(term)).length
          }))
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score || a.node.stableKey.localeCompare(b.node.stableKey))
          .slice(0, k)
          .map(({ node, score }) => ({
            $id: node.stableKey,
            $label: node.label,
            $score: score,
            stableKey: node.stableKey,
            ...node.properties
          }));
      }
      return out as R;
    }
  };
  const graph: MountedSpecialistGraph = {
    databaseName: workspaceId,
    client,
    ...(embeddingProvider === undefined ? {} : { embeddingProvider })
  };

  const supervision = createResidentSupervisionRuntime({
    runtimeHandle: handle,
    actor,
    now,
    issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
      if (task.runType === "investigation-planner") {
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: "investigation-planner",
          investigationId: task.investigationId!
        });
      }
      if (task.runType === "prr-negotiation") {
        throw new Error(`unexpected run type ${task.runType}`);
      }
      return await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
        wakeRuntime,
        taskId: task.taskId,
        runId: task.runId,
        runType: task.runType,
        ...(task.investigationId === undefined ? {} : { investigationId: task.investigationId })
      });
    },
    sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
      handle,
      now,
      operator,
      specialistGraph: graph
    })
  });
  supervisions.push(supervision);

  const createTask = async (taskId: string, title: string) => {
    const created = await setupRuntime.createTask({
      taskId,
      title,
      requestedBy: operator.id,
      priority: "normal",
      sourceEventIds,
      inputArtifactHashes
    });
    expect(created.ok).toBe(true);
  };

  const passageNodes = await transport.findNodesByLabel(workspaceId, "Passage");
  const passageIdByEvidence = new Map<string, string>();
  for (const node of passageNodes) {
    const evId = typeof node.properties.evidenceId === "string" ? node.properties.evidenceId : undefined;
    if (evId !== undefined && !passageIdByEvidence.has(evId)) {
      passageIdByEvidence.set(evId, node.stableKey);
    }
  }

  return {
    handle,
    actor,
    operator,
    supervision,
    governance,
    createTask,
    selectedEvidenceIds,
    evidenceHashes,
    passageIdByEvidence,
    leakedSentinels,
    now,
    advanceClock
  };
}

describe("mounted HTTP multi-turn investigative loops", () => {
  it("validates maxFollowUpTurns bounds and rejects unsupported run types with HTTP 400", async () => {
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_val_01", "Validation task");

    for (const invalidBody of [
      { runId: "run_mt_val_1", runType: "investigation-planner", investigationId: "inv_mt_01", maxFollowUpTurns: 4 },
      { runId: "run_mt_val_2", runType: "investigation-planner", investigationId: "inv_mt_01", maxFollowUpTurns: -1 },
      { runId: "run_mt_val_3", runType: "contradiction-finder", evidenceIds: ["ev_contract_01"], maxFollowUpTurns: 1.5 },
      { runId: "run_mt_val_4", runType: "timeline-builder", evidenceIds: ["ev_contract_01"], maxFollowUpTurns: 1 },
      { runId: "run_mt_val_5", runType: "report-builder", evidenceIds: ["ev_contract_01"], maxFollowUpTurns: 1 }
    ]) {
      const response = await handleAgentHttpRoute({
        request: {
          method: "POST",
          url: "/api/agent/tasks/task_mt_val_01/sourced-investigation",
          body: JSON.stringify(invalidBody)
        },
        handle: fixture.handle,
        actor: fixture.operator,
        now: fixture.now,
        supervision: fixture.supervision
      });
      expect(response?.status).toBe(400);
    }
  });

  it("runs multi-turn contradiction-finder over HTTP with search_passages, connection_paths, tabular_lookup, full withholding, and pre-send requestBodyHash on every turn", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-cf-key");
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_cf_01", "Investigate IGSA-24-0991 daily bed-rate discrepancies across procurement and finance records");
    const runId = "run_mt_cf_01";

    const wireAudits: Array<{
      readonly turn: number;
      readonly bodyHash: `sha256:${string}`;
      readonly bodyBytes: number;
      readonly reqBeforeWireSend: boolean;
      readonly rawBody: string;
    }> = [];

    let fetchTurn = 0;
    const modelFetch = vi.fn(async (_url: unknown, init?: { readonly body?: unknown }) => {
      fetchTurn += 1;
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const bodyHash = sha256Hex(rawBody);
      const bodyBytes = Buffer.byteLength(rawBody, "utf8");
      const eventsNow = await fixture.handle.ledger.readAll();
      const matchingReq = eventsNow.find(
        (event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
          event.type === "agent.model-invocation.requested" &&
          event.payload.runId === runId &&
          event.payload.requestBodyHash === bodyHash &&
          event.payload.requestBodySizeBytes === bodyBytes &&
          event.payload.safetyClass === "policy-authorized"
      );
      wireAudits.push({
        turn: fetchTurn,
        bodyHash,
        bodyBytes,
        reqBeforeWireSend: matchingReq !== undefined,
        rawBody
      });
      fixture.advanceClock(2_500);

      if (fetchTurn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                action: "investigate",
                rationale: "Pull telemetry appendix via search_passages, check C8 contract-to-vendor hub paths, diff Q1 vs Q2 rate tables, and attempt withheld/out-of-scope lookups.",
                queries: [
                  {
                    kind: "search_passages",
                    query: "ZETA-77663 surcharge disbursement",
                    agency: "County Finance",
                    limit: 5
                  },
                  {
                    kind: "connection_paths",
                    sourceHubKey: "hub:contract:igsa-24-0991",
                    targetHubKeys: ["hub:vendor:vid-harbor-9"],
                    maxHops: 4,
                    maxPaths: 5
                  },
                  {
                    kind: "tabular_lookup",
                    compareEvidenceIds: ["ev_rates_before", "ev_rates_after"],
                    columnQuery: "DailyRate",
                    limit: 8
                  },
                  {
                    kind: "search_passages",
                    query: "IGSA-24-0991 confidential billing whistleblower",
                    evidenceIds: ["ev_quarantined_04", "ev_tombstoned_05", "ev_cred_06", "ev_embedded_restricted_08", "ev_out_of_scope_99"],
                    limit: 10
                  }
                ]
              })
            }
          }],
          usage: { prompt_tokens: 400, completion_tokens: 180 }
        }), { status: 200 });
      }

      const contractPassageId = "passage:ev_contract_01:parse_ev_contract_01:0";
      const appendixPassageId = "passage:ev_appendix_03:parse_ev_appendix_03:5";

      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              candidates: [{
                candidateId: "contradiction_rate_jump_01",
                comparedSourceRefs: ["ev_appendix_03", "ev_contract_01"],
                evidenceIds: ["ev_appendix_03", "ev_contract_01"],
                evidenceContentHashes: [
                  fixture.evidenceHashes.get("ev_contract_01")!,
                  fixture.evidenceHashes.get("ev_appendix_03")!
                ].sort(),
                assertionIds: [],
                timelineItemIds: [],
                prrEventRefs: [],
                category: "quantitative-conflict",
                confidence: 0.93,
                confidenceCaveat: "An unproduced amendment could explain the Q2 surcharge voucher.",
                rationale: "Contract IGSA-24-0991 sets an $82.50 daily base rate while transit item ZETA-77663 confirms a $117.33 surcharge disbursement.",
                uncertaintyRefs: ["ev_appendix_03", "ev_contract_01"],
                alternativeExplanations: ["A separate Q2 contract amendment may have adjusted the daily rate."],
                requestedFollowupEvidence: ["Executed Q2 rate amendment for IGSA-24-0991."],
                requiredReviewerAction: "review",
                passageCitations: [
                  {
                    passageId: contractPassageId,
                    quote: "daily base rate of $82.50 per bed"
                  },
                  {
                    passageId: appendixPassageId,
                    quote: "ZETA-77663 confirms surcharge disbursement of $117.33"
                  }
                ]
              }]
            })
          }
        }],
        usage: { prompt_tokens: 680, completion_tokens: 240 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_cf_01/sourced-investigation",
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          investigationId: "inv_mt_cf_01",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    expect(wireAudits).toHaveLength(2);
    expect(wireAudits[0]!.rawBody).not.toContain("ZETA-77663");
    expect(wireAudits[1]!.rawBody).toContain("ZETA-77663");
    expect(wireAudits[1]!.rawBody).toContain("passage:ev_appendix_03:parse_ev_appendix_03:5");
    expect(wireAudits[1]!.rawBody).toContain("passage:ev_rates_before:parse_ev_rates_before:0");
    expect(wireAudits[1]!.rawBody).toContain("passage:ev_rates_after:parse_ev_rates_after:0");
    expect(wireAudits[1]!.rawBody).toContain("hub:vendor:vid-harbor-9");
    for (const audit of wireAudits) {
      expect(audit.reqBeforeWireSend).toBe(true);
      for (const sentinel of fixture.leakedSentinels) {
        expect(audit.rawBody).not.toContain(sentinel);
      }
    }

    const body = JSON.parse(response!.body) as {
      recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
      multiTurn: {
        enabled: boolean;
        maxFollowUpTurns: number;
        turnsUsed: number;
        followUpTurnsUsed: number;
        queriesExecuted: readonly { turn: number; kind: string; returnedCount: number }[];
        newPassagesOffered: number;
        newEvidenceIdsDiscovered: readonly string[];
        perTurnLatencyMs: readonly number[];
        stoppedReason: string;
      };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    expect(body.multiTurn.enabled).toBe(true);
    expect(body.multiTurn.maxFollowUpTurns).toBe(2);
    expect(body.multiTurn.turnsUsed).toBe(2);
    expect(body.multiTurn.followUpTurnsUsed).toBe(1);
    expect(body.multiTurn.queriesExecuted.map((q) => q.kind)).toEqual([
      "search_passages",
      "connection_paths",
      "tabular_lookup",
      "search_passages"
    ]);
    expect(body.multiTurn.queriesExecuted[3]!.returnedCount).toBe(0);
    expect(body.multiTurn.newPassagesOffered).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(body.multiTurn.newEvidenceIdsDiscovered)).toBe(true);
    expect(body.multiTurn.stoppedReason).toBe("final-output");

    const dossierRef = body.recorded.handoff.outputArtifacts.find((a) => a.artifactKind === "contradiction-candidate-dossier")!;
    const dossier = await readManifestArtifact(fixture.handle, dossierRef.artifactHash) as {
      candidates: readonly { passageCitations: readonly { passageId: string; quote: string }[] }[];
      multiTurn: { turnsUsed: number };
    };
    expect(dossier.candidates).toHaveLength(1);
    expect(dossier.candidates[0]!.passageCitations).toHaveLength(2);
    expect(dossier.multiTurn.turnsUsed).toBe(2);
  });

  it("runs multi-turn investigation-planner over HTTP with pre-send requestBodyHash on every turn and zero restricted leaks", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-ip-key");
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_ip_01", "Plan follow-up review of IGSA-24-0991 bed rates");
    const runId = "run_mt_ip_01";

    const reqBeforeSendFlags: boolean[] = [];
    const wireBodies: string[] = [];
    let fetchTurn = 0;

    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { readonly body?: unknown }) => {
      fetchTurn += 1;
      const rawBody = typeof init?.body === "string" ? init.body : "";
      wireBodies.push(rawBody);
      const bodyHash = sha256Hex(rawBody);
      const eventsNow = await fixture.handle.ledger.readAll();
      reqBeforeSendFlags.push(eventsNow.some(
        (event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
          event.type === "agent.model-invocation.requested" &&
          event.payload.runId === runId &&
          event.payload.requestBodyHash === bodyHash &&
          event.payload.safetyClass === "policy-authorized"
      ));
      fixture.advanceClock(2_000);

      if (fetchTurn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                action: "investigate",
                rationale: "Inspect Q2 CSV rows and Finance telemetry passage before finalizing the plan.",
                queries: [
                  { kind: "tabular_lookup", evidenceIds: ["ev_rates_after"], columnQuery: "DailyRate", valueQuery: "114", limit: 6 },
                  { kind: "search_passages", query: "ZETA-77663", limit: 4 }
                ]
              })
            }
          }],
          usage: { prompt_tokens: 390, completion_tokens: 130 }
        }), { status: 200 });
      }

      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              planSummary: "Review the Q2 daily rate increase for IGSA-24-0991 and the ZETA-77663 reconciliation appendix.",
              objectiveRefs: ["inv_mt_ip_01"],
              gapIds: ["gap_q2_rate_01"],
              prioritizedGaps: [{
                gapId: "gap_q2_rate_01",
                priority: "high",
                linkedEvidenceRefs: ["ev_contract_01", "ev_rates_after"],
                timelineRefs: [],
                contradictionRefs: [],
                rationale: "Q2 schedule lists $114.00 per bed versus the $82.50 contract rate.",
                hypothesis: "An unproduced amendment may explain the Q2 rate schedule change.",
                dependencyRefs: ["inv_mt_ip_01"]
              }],
              taskCandidates: [{
                taskId: "task_request_amendment_01",
                summary: "Inspect Q2 rate amendment records for IGSA-24-0991.",
                priorityRationale: "Direct numeric difference found in follow-up CSV lookup.",
                linkedRefs: ["gap_q2_rate_01", "ev_rates_after"],
                approvalRequirements: ["human-review"]
              }],
              prrDrafts: [],
              safeNextSteps: ["Review County Finance rate table changes for IGSA-24-0991."],
              claims: [{
                claimId: "claim_q2_rate_01",
                statement: "Q2 rate table lists $114.00 for IGSA-24-0991.",
                passageId: "passage:ev_rates_after:parse_ev_rates_after:0",
                quote: "$114.00"
              }]
            })
          }
        }],
        usage: { prompt_tokens: 620, completion_tokens: 210 }
      }), { status: 200 });
    }));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_ip_01/sourced-investigation",
        body: JSON.stringify({
          runId,
          runType: "investigation-planner",
          investigationId: "inv_mt_ip_01",
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    expect(reqBeforeSendFlags).toEqual([true, true]);
    for (const rawBody of wireBodies) {
      for (const sentinel of fixture.leakedSentinels) {
        expect(rawBody).not.toContain(sentinel);
      }
    }
    const body = JSON.parse(response!.body) as {
      recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
      multiTurn: { turnsUsed: number; followUpTurnsUsed: number; newPassagesOffered: number; stoppedReason: string };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    expect(body.multiTurn.turnsUsed).toBe(2);
    expect(body.multiTurn.followUpTurnsUsed).toBe(1);
    expect(body.multiTurn.stoppedReason).toBe("final-output");

    const planRef = body.recorded.handoff.outputArtifacts.find((a) => a.artifactKind === "investigation-plan-artifact")!;
    const planPayload = await readManifestArtifact(fixture.handle, planRef.artifactHash) as {
      claims: readonly { claimId: string; passageId: string; quote: string }[];
      multiTurn: { turnsUsed: number };
    };
    expect(planPayload.claims).toHaveLength(1);
    expect(planPayload.claims[0]!.passageId).toBe("passage:ev_rates_after:parse_ev_rates_after:0");
    expect(planPayload.multiTurn.turnsUsed).toBe(2);
  });

  it("halts cleanly mid-loop when task is canceled between Turn 1 and Turn 2", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-cancel-key");
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_cancel_01", "Cancel mid-loop test");
    const runId = "run_mt_cancel_01";

    let fetchCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      fetchCalls += 1;
      const taskStream = await fixture.handle.ledger.readStream("agent_task_task_mt_cancel_01");
      await fixture.handle.ledger.append({
        type: "agent.task.status.changed",
        version: 1,
        streamId: "agent_task_task_mt_cancel_01",
        context: {
          actor: fixture.operator,
          occurredAt: fixture.now(),
          correlationId: "corr_cancel_mt",
          causationId: taskStream.at(-1)!.id,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0", agent: "0.1.0" }
        },
        payload: {
          taskId: "task_mt_cancel_01",
          status: "canceled",
          changedBy: fixture.operator.id,
          reason: "Operator canceled run mid-loop.",
          runId
        }
      }, { expectedNextSequence: taskStream.length + 1 });

      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              action: "investigate",
              rationale: "Pull additional rows.",
              queries: [{ kind: "search_passages", query: "ZETA-77663" }]
            })
          }
        }],
        usage: { prompt_tokens: 200, completion_tokens: 80 }
      }), { status: 200 });
    }));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_cancel_01/sourced-investigation",
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          investigationId: "inv_mt_cancel_01",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status).toBe(409);
    expect(fetchCalls).toBe(1);
  });

  it("fails closed when model exceeds maxFollowUpTurns over HTTP", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-budget-key");
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_budget_01", "Budget exceeded fail-closed test");
    const runId = "run_mt_budget_01";

    let fetchCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      fetchCalls += 1;
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              action: "investigate",
              rationale: "Keep searching past turn budget.",
              queries: [{ kind: "search_passages", query: "ZETA-77663" }]
            })
          }
        }],
        usage: { prompt_tokens: 200, completion_tokens: 80 }
      }), { status: 200 });
    }));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_budget_01/sourced-investigation",
        body: JSON.stringify({
          runId,
          runType: "contradiction-finder",
          investigationId: "inv_mt_budget_01",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 1
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status).toBe(409);
    expect(fetchCalls).toBe(2);
    const body = JSON.parse(response!.body) as { diagnostic?: { category?: string } };
    expect(body.diagnostic?.category).toBe("model-output-invalid");
  });

  it("keeps single-shot default unchanged when maxFollowUpTurns is omitted or 0 over HTTP", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-ss-key");
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_ss_01", "Single-shot backward compatibility test");

    const wireBodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { readonly body?: unknown }) => {
      wireBodies.push(typeof init?.body === "string" ? init.body : "");
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({ candidates: [] })
          }
        }],
        usage: { prompt_tokens: 300, completion_tokens: 40 }
      }), { status: 200 });
    }));

    const omittedResp = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_ss_01/sourced-investigation",
        body: JSON.stringify({
          runId: "run_mt_ss_01",
          runType: "contradiction-finder",
          investigationId: "inv_mt_ss_01",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(omittedResp?.status, omittedResp?.body).toBe(200);
    expect(wireBodies).toHaveLength(1);
    expect(wireBodies[0]).not.toContain("investigative-multiturn.v1");
    const omittedBody = JSON.parse(omittedResp!.body) as { multiTurn?: unknown };
    expect(omittedBody.multiTurn).toBeUndefined();

    fixture.advanceClock(6 * 60 * 1000);
    await fixture.createTask("task_mt_ss_02", "Single-shot explicit zero test");
    const zeroResp = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_ss_02/sourced-investigation",
        body: JSON.stringify({
          runId: "run_mt_ss_02",
          runType: "contradiction-finder",
          investigationId: "inv_mt_ss_02",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 0
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(zeroResp?.status, zeroResp?.body).toBe(200);
    expect(wireBodies).toHaveLength(2);
    expect(wireBodies[1]).not.toContain("investigative-multiturn.v1");
    const zeroBody = JSON.parse(zeroResp!.body) as { multiTurn?: unknown };
    expect(zeroBody.multiTurn).toBeUndefined();
  });

  it("uses Hybrid RRF when embeddingProvider is configured and fails closed on withheld tabular_lookup compareEvidenceIds", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-rrf-key");
    const fixture = await createMountedMultiTurnFixture({ enableEmbeddings: true });
    await fixture.createTask("task_mt_rrf_01", "Hybrid RRF and tabular withholding test");

    const wireBodies: string[] = [];
    let fetchTurn = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { readonly body?: unknown }) => {
      fetchTurn += 1;
      wireBodies.push(typeof init?.body === "string" ? init.body : "");
      fixture.advanceClock(1_500);
      if (fetchTurn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                action: "investigate",
                rationale: "Run Hybrid RRF search for voucher and attempt withheld tabular compare.",
                queries: [
                  { kind: "search_passages", query: "ZETA-77663 Harbor voucher", limit: 4 },
                  { kind: "tabular_lookup", compareEvidenceIds: ["ev_rates_before", "ev_out_of_scope_99"], limit: 6 },
                  { kind: "tabular_lookup", compareEvidenceIds: ["ev_rates_before", "ev_quarantined_04"], limit: 6 }
                ]
              })
            }
          }],
          usage: { prompt_tokens: 350, completion_tokens: 120 }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({ candidates: [] })
          }
        }],
        usage: { prompt_tokens: 500, completion_tokens: 50 }
      }), { status: 200 });
    }));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_rrf_01/sourced-investigation",
        body: JSON.stringify({
          runId: "run_mt_rrf_01",
          runType: "contradiction-finder",
          investigationId: "inv_mt_rrf_01",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    expect(wireBodies).toHaveLength(2);
    const turn2Content = (JSON.parse(wireBodies[1]!) as { messages: readonly { content: string }[] }).messages[0]!.content;
    expect(turn2Content).toContain('"retrievalMode":"hybrid-rrf"');
    expect(turn2Content).toContain("ZETA-77663");
    for (const rawBody of wireBodies) {
      for (const sentinel of fixture.leakedSentinels) {
        expect(rawBody).not.toContain(sentinel);
      }
    }
    const body = JSON.parse(response!.body) as {
      multiTurn: { queriesExecuted: readonly { kind: string; returnedCount: number }[] };
    };
    expect(body.multiTurn.queriesExecuted[0]!.returnedCount).toBeGreaterThanOrEqual(1);
    expect(body.multiTurn.queriesExecuted[1]!.returnedCount).toBe(0);
    expect(body.multiTurn.queriesExecuted[2]!.returnedCount).toBe(0);
  });

  it("fails closed mid-loop when governance quarantines newly targeted evidence between Turn 1 and Turn 2", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-gov-key");
    const fixture = await createMountedMultiTurnFixture();
    await fixture.createTask("task_mt_gov_01", "Mid-loop governance restriction test");

    const wireBodies: string[] = [];
    let fetchTurn = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { readonly body?: unknown }) => {
      fetchTurn += 1;
      wireBodies.push(typeof init?.body === "string" ? init.body : "");
      fixture.advanceClock(1_000);
      await fixture.governance.quarantineEvidence({
        evidenceId: "ev_appendix_03",
        quarantineId: "quarantine_mt_midloop_03",
        quarantinedBy: fixture.operator.id,
        reason: "Quarantined mid-loop after Turn 1.",
        lockLevel: "workflow"
      });
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              action: "investigate",
              rationale: "Search for ZETA-77663 after mid-loop quarantine.",
              queries: [{ kind: "search_passages", query: "ZETA-77663", limit: 4 }]
            })
          }
        }],
        usage: { prompt_tokens: 300, completion_tokens: 90 }
      }), { status: 200 });
    }));

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_gov_01/sourced-investigation",
        body: JSON.stringify({
          runId: "run_mt_gov_01",
          runType: "contradiction-finder",
          investigationId: "inv_mt_gov_01",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status).toBe(409);
    expect(wireBodies).toHaveLength(1);
    expect(wireBodies[0]).not.toContain("ZETA-77663");
  });

  it("completes mounted repair turns after a follow-up turn for both investigation-planner and contradiction-finder", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-mt-repair-key");
    const fixture = await createMountedMultiTurnFixture();

    await fixture.createTask("task_mt_ip_repair_01", "Plan follow-up review with repair after Turn 2");
    const plannerRunId = "run_mt_ip_repair_01";
    let plannerTurn = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      plannerTurn += 1;
      fixture.advanceClock(1_500);
      if (plannerTurn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                action: "investigate",
                rationale: "Pull deep appendix passage before drafting plan.",
                queries: [{ kind: "search_passages", query: "ZETA-77663 surcharge disbursement", limit: 4 }]
              })
            }
          }],
          usage: { prompt_tokens: 300, completion_tokens: 80 }
        }), { status: 200 });
      }
      if (plannerTurn === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                planSummary: "Review transit item ZETA-77663 surcharge disbursement.",
                objectiveRefs: ["inv_mt_ip_repair_01"],
                gapIds: ["gap_repair_01"],
                prioritizedGaps: [{
                  gapId: "gap_repair_01",
                  priority: "high",
                  linkedEvidenceRefs: ["ev_contract_01", "ev_appendix_03"],
                  timelineRefs: [],
                  contradictionRefs: [],
                  rationale: "Transit item ZETA-77663 shows $117.33 surcharge disbursement.",
                  hypothesis: "Unproduced amendment may explain the surcharge.",
                  dependencyRefs: ["inv_mt_ip_repair_01"]
                }],
                taskCandidates: [{
                  taskId: "task_repair_followup_01",
                  summary: "Inspect surcharge disbursement records.",
                  priorityRationale: "Direct amount difference.",
                  linkedRefs: ["gap_repair_01", "ev_appendix_03"],
                  approvalRequirements: ["human-review"]
                }],
                prrDrafts: [],
                safeNextSteps: ["Review County Finance surcharge records."],
                claims: []
              })
            }
          }],
          usage: { prompt_tokens: 450, completion_tokens: 180 }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              claims: [{
                claimId: "claim_repair_01",
                statement: "Transit item ZETA-77663 confirms surcharge disbursement of $117.33.",
                passageId: "passage:ev_appendix_03:parse_ev_appendix_03:5",
                quote: "ZETA-77663 confirms surcharge disbursement of $117.33"
              }]
            })
          }
        }],
        usage: { prompt_tokens: 500, completion_tokens: 90 }
      }), { status: 200 });
    }));

    const plannerResp = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_ip_repair_01/sourced-investigation",
        body: JSON.stringify({
          runId: plannerRunId,
          runType: "investigation-planner",
          investigationId: "inv_mt_ip_repair_01",
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(plannerResp?.status, plannerResp?.body).toBe(200);
    expect(plannerTurn).toBe(3);
    const plannerEvents = await fixture.handle.ledger.readAll();
    const plannerInvocations = plannerEvents
      .filter((e): e is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        e.type === "agent.model-invocation.requested" && e.payload.runId === plannerRunId)
      .map((e) => e.payload.invocationId);
    expect(plannerInvocations).toHaveLength(3);
    expect(plannerInvocations[1]).toBe(`${plannerInvocations[0]}_turn_2`);
    expect(plannerInvocations[2]).toBe(`${plannerInvocations[0]}_turn_2_repair`);

    fixture.advanceClock(6 * 60 * 1000);
    await fixture.createTask("task_mt_cf_repair_01", "Contradiction follow-up review with repair after Turn 2");
    const cfRunId = "run_mt_cf_repair_01";
    let cfTurn = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      cfTurn += 1;
      fixture.advanceClock(1_500);
      if (cfTurn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                action: "investigate",
                rationale: "Pull deep appendix passage before drafting contradiction.",
                queries: [{ kind: "search_passages", query: "ZETA-77663 surcharge disbursement", limit: 4 }]
              })
            }
          }],
          usage: { prompt_tokens: 300, completion_tokens: 80 }
        }), { status: 200 });
      }
      if (cfTurn === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: JSON.stringify({
                candidates: [{
                  candidateId: "contradiction_repair_01",
                  comparedSourceRefs: ["ev_appendix_03", "ev_contract_01"],
                  evidenceIds: ["ev_appendix_03", "ev_contract_01"],
                  evidenceContentHashes: [
                    fixture.evidenceHashes.get("ev_contract_01")!,
                    fixture.evidenceHashes.get("ev_appendix_03")!
                  ].sort(),
                  assertionIds: [],
                  timelineItemIds: [],
                  prrEventRefs: [],
                  category: "quantitative-conflict",
                  confidence: 0.9,
                  confidenceCaveat: "An unproduced amendment could explain the surcharge.",
                  rationale: "Contract rate was accepted as $82.50 while transit item ZETA-77663 shows $117.33.",
                  uncertaintyRefs: ["ev_appendix_03", "ev_contract_01"],
                  alternativeExplanations: ["A later amendment may have changed the rate."],
                  requestedFollowupEvidence: ["Executed rate amendment."],
                  requiredReviewerAction: "review",
                  passageCitations: [
                    { passageId: "passage:ev_contract_01:parse_ev_contract_01:0", quote: "daily base rate of $82.50 per bed" },
                    { passageId: "passage:ev_appendix_03:parse_ev_appendix_03:5", quote: "ZETA-77663 confirms surcharge disbursement of $117.33" }
                  ]
                }]
              })
            }
          }],
          usage: { prompt_tokens: 500, completion_tokens: 200 }
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              repairs: [{
                path: "candidates.0.rationale",
                text: "Contract lists $82.50 per bed while transit item ZETA-77663 states $117.33 surcharge disbursement."
              }]
            })
          }
        }],
        usage: { prompt_tokens: 520, completion_tokens: 90 }
      }), { status: 200 });
    }));

    const cfResp = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_mt_cf_repair_01/sourced-investigation",
        body: JSON.stringify({
          runId: cfRunId,
          runType: "contradiction-finder",
          investigationId: "inv_mt_cf_repair_01",
          evidenceIds: fixture.selectedEvidenceIds,
          maxFollowUpTurns: 2
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(cfResp?.status, cfResp?.body).toBe(200);
    expect(cfTurn).toBe(3);
    const cfEvents = await fixture.handle.ledger.readAll();
    const cfInvocations = cfEvents
      .filter((e): e is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        e.type === "agent.model-invocation.requested" && e.payload.runId === cfRunId)
      .map((e) => e.payload.invocationId);
    expect(cfInvocations).toHaveLength(3);
    expect(cfInvocations[1]).toBe(`${cfInvocations[0]}_turn_2`);
    expect(cfInvocations[2]).toBe(`${cfInvocations[0]}_turn_2_repair`);
  });

  it("handles filtered table diffs, split workbook row chunk citations, sheet-scoped key columns, and scoped hub resolution", async () => {
    const root = mkdtempSync(join(tmpdir(), "cestus-mt-exec-reg-"));
    tempDirs.push(root);
    const now = () => "2026-08-16T12:00:00.000Z";
    const workspaceId = "ws_mt_exec_reg_01";
    createPortableWorkspace({
      rootDir: root,
      workspaceId,
      label: "Executor Regression Corpus",
      createdAt: now(),
      createdBy: "agent_default"
    });
    const config = resolveLocalRuntimeConfig({
      cwd: root,
      env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: root }
    });
    const operator = { id: "actor_reg_op", kind: "human" as const, label: "Regression Operator" };
    const handle = createSqlitePrrRuntime({
      config,
      actor: { id: "actor_reg_test", kind: "system", label: "Regression Test" },
      now
    });
    handles.push(handle);

    const mount = handle.mountedWorkspace!;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const ctx = (corr: string) => ({
      actor: operator,
      occurredAt: now(),
      correlationId: corr,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
    });

    await handle.ledger.append({
      type: "ingestion.source.registered",
      version: 1,
      streamId: "ingestion_source_src_reg",
      context: ctx("corr_src_reg"),
      payload: {
        sourceCollectionId: "src_reg",
        label: "County Records",
        producer: { agencyId: "agency_reg", name: "County Records" },
        mode: "read-only",
        adapter: { name: "local-filesystem", version: "1.0.0" },
        rootUri: "file:///synthetic/src_reg",
        workspaceUri: "file:///synthetic/workspace"
      }
    });

    const evidenceBindings: Array<{ evidenceId: string; contentHash: `sha256:${string}`; ingestionEventId: string }> = [];
    const ingestWithArtifact = async (
      evidenceId: string,
      label: string,
      mediaType: string,
      sourceBytes: Buffer,
      artifact: Record<string, unknown>,
      includeInScope = true
    ) => {
      const stored = await blobStore.put(sourceBytes);
      const occ = await handle.ledger.append({
        type: "ingestion.occurrence.observed",
        version: 1,
        streamId: `ingestion_occurrence_occ_${evidenceId}`,
        context: ctx(`corr_${evidenceId}`),
        payload: {
          occurrenceId: `occ_${evidenceId}`,
          scanBatchId: "scan_reg_1",
          sourceCollectionId: "src_reg",
          contentHash: stored.contentHash,
          sourcePath: `reg/${label}`,
          sizeBytes: stored.sizeBytes,
          observedAt: now(),
          status: "new"
        }
      });
      const ing = await handle.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${evidenceId}`,
        context: { ...ctx(`corr_${evidenceId}`), causationId: occ.id },
        payload: {
          evidenceId,
          contentHash: stored.contentHash,
          mediaType,
          sizeBytes: stored.sizeBytes,
          source: { kind: "dataset", label }
        }
      });
      const linked = await handle.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_evidence_link_${evidenceId}`,
        context: { ...ctx(`corr_${evidenceId}`), causationId: ing.id },
        payload: {
          sourceCollectionId: "src_reg",
          importBatchId: "imp_reg_1",
          evidenceId,
          contentHash: stored.contentHash,
          occurrenceIds: [`occ_${evidenceId}`]
        }
      });
      const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
        ...artifact,
        sourceContentHash: stored.contentHash
      })));
      await handle.ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: `parse_${evidenceId}`,
        context: { ...ctx(`corr_${evidenceId}`), causationId: linked.id },
        payload: {
          sourceCollectionId: "src_reg",
          importBatchId: "imp_reg_1",
          evidenceId,
          parseJobId: `parse_${evidenceId}`,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: derivative.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: now()
        }
      });
      if (includeInScope) {
        evidenceBindings.push({ evidenceId, contentHash: stored.contentHash, ingestionEventId: ing.id });
      }
      return { sourceContentHash: stored.contentHash, extractionContentHash: derivative.contentHash, provenanceEventId: ing.id };
    };

    const csvBefore = Buffer.from([
      "ContractId,DailyRate",
      "IGSA-24-0001,$80.00",
      "IGSA-24-0002,$82.00",
      "IGSA-24-0003,$85.00"
    ].join("\n"), "utf8");
    const csvAfter = Buffer.from([
      "ContractId,DailyRate",
      "IGSA-24-0001,$90.00",
      "IGSA-24-0002,$95.00",
      "IGSA-24-0003,$114.00"
    ].join("\n"), "utf8");
    const exBefore = await extractDocument({
      evidenceId: "ev_filt_before",
      extractionId: "parse_ev_filt_before",
      sourceContentHash: sha256Hex(csvBefore),
      mediaType: "text/csv",
      content: csvBefore,
      sheetLabel: "rates.csv"
    });
    const exAfter = await extractDocument({
      evidenceId: "ev_filt_after",
      extractionId: "parse_ev_filt_after",
      sourceContentHash: sha256Hex(csvAfter),
      mediaType: "text/csv",
      content: csvAfter,
      sheetLabel: "rates.csv"
    });
    await ingestWithArtifact("ev_filt_before", "rates_before.csv", "text/csv", csvBefore, exBefore as unknown as Record<string, unknown>);
    await ingestWithArtifact("ev_filt_after", "rates_after.csv", "text/csv", csvAfter, exAfter as unknown as Record<string, unknown>);

    const splitChunk0Text = "VendorId: VID-WIDE-1\nFacilityCode: FAC-WIDE-1";
    const splitChunk1Text = "ContractId: IGSA-24-7777\nDailyRate: $114.00";
    await ingestWithArtifact("ev_wide_split", "wide.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", Buffer.from("wide-workbook-bytes"), {
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_ev_wide_split",
      evidenceId: "ev_wide_split",
      extractor: localExtractorIdentity,
      format: "xlsx",
      text: `${splitChunk0Text}\n\n${splitChunk1Text}`,
      tableHeaders: [{
        sheet: "WideSheet",
        headerRow: 1,
        columnStart: 1,
        columnEnd: 4,
        headers: ["VendorId", "FacilityCode", "ContractId", "DailyRate"],
        incompleteRows: false
      }],
      passages: [
        {
          locator: {
            kind: "xlsx",
            sheet: "WideSheet",
            headerRow: 1,
            row: 2,
            columnStart: 1,
            columnEnd: 4,
            headers: ["VendorId", "FacilityCode", "ContractId", "DailyRate"],
            omittedColumns: [],
            chunkIndex: 1,
            chunkCount: 2,
            cells: [
              { column: 1, header: "VendorId", value: "VID-WIDE-1" },
              { column: 2, header: "FacilityCode", value: "FAC-WIDE-1" }
            ]
          },
          text: splitChunk0Text
        },
        {
          locator: {
            kind: "xlsx",
            sheet: "WideSheet",
            headerRow: 1,
            row: 2,
            columnStart: 1,
            columnEnd: 4,
            headers: ["VendorId", "FacilityCode", "ContractId", "DailyRate"],
            omittedColumns: [],
            chunkIndex: 2,
            chunkCount: 2,
            cells: [
              { column: 3, header: "ContractId", value: "IGSA-24-7777" },
              { column: 4, header: "DailyRate", value: "$114.00" }
            ]
          },
          text: splitChunk1Text
        }
      ]
    });

    const wbBeforeHash = await ingestWithArtifact("ev_wb_before", "wb_q1.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", Buffer.from("wb-before"), {
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_ev_wb_before",
      evidenceId: "ev_wb_before",
      extractor: localExtractorIdentity,
      format: "xlsx",
      text: "Invoices and Rates Q1",
      tableHeaders: [
        { sheet: "Invoices", headerRow: 1, columnStart: 1, columnEnd: 2, headers: ["InvoiceId", "Amount"], incompleteRows: false },
        { sheet: "Rates", headerRow: 1, columnStart: 1, columnEnd: 3, headers: ["VendorName", "RateCode", "DailyRate"], incompleteRows: false }
      ],
      passages: [
        {
          locator: { kind: "xlsx", sheet: "Invoices", headerRow: 1, row: 2, columnStart: 1, columnEnd: 2, headers: ["InvoiceId", "Amount"], omittedColumns: [], cells: [{ column: 1, header: "InvoiceId", value: "INV-1" }, { column: 2, header: "Amount", value: "$100" }] },
          text: "InvoiceId: INV-1\nAmount: $100"
        },
        {
          locator: { kind: "xlsx", sheet: "Rates", headerRow: 1, row: 2, columnStart: 1, columnEnd: 3, headers: ["VendorName", "RateCode", "DailyRate"], omittedColumns: [], cells: [{ column: 1, header: "VendorName", value: "Harbor" }, { column: 2, header: "RateCode", value: "RC-A" }, { column: 3, header: "DailyRate", value: "$80.00" }] },
          text: "VendorName: Harbor\nRateCode: RC-A\nDailyRate: $80.00"
        },
        {
          locator: { kind: "xlsx", sheet: "Rates", headerRow: 1, row: 3, columnStart: 1, columnEnd: 3, headers: ["VendorName", "RateCode", "DailyRate"], omittedColumns: [], cells: [{ column: 1, header: "VendorName", value: "Harbor" }, { column: 2, header: "RateCode", value: "RC-B" }, { column: 3, header: "DailyRate", value: "$85.00" }] },
          text: "VendorName: Harbor\nRateCode: RC-B\nDailyRate: $85.00"
        }
      ]
    });
    const wbAfterHash = await ingestWithArtifact("ev_wb_after", "wb_q2.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", Buffer.from("wb-after"), {
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_ev_wb_after",
      evidenceId: "ev_wb_after",
      extractor: localExtractorIdentity,
      format: "xlsx",
      text: "Invoices and Rates Q2",
      tableHeaders: [
        { sheet: "Invoices", headerRow: 1, columnStart: 1, columnEnd: 2, headers: ["InvoiceId", "Amount"], incompleteRows: false },
        { sheet: "Rates", headerRow: 1, columnStart: 1, columnEnd: 3, headers: ["VendorName", "RateCode", "DailyRate"], incompleteRows: false }
      ],
      passages: [
        {
          locator: { kind: "xlsx", sheet: "Invoices", headerRow: 1, row: 2, columnStart: 1, columnEnd: 2, headers: ["InvoiceId", "Amount"], omittedColumns: [], cells: [{ column: 1, header: "InvoiceId", value: "INV-1" }, { column: 2, header: "Amount", value: "$120" }] },
          text: "InvoiceId: INV-1\nAmount: $120"
        },
        {
          locator: { kind: "xlsx", sheet: "Rates", headerRow: 1, row: 2, columnStart: 1, columnEnd: 3, headers: ["VendorName", "RateCode", "DailyRate"], omittedColumns: [], cells: [{ column: 1, header: "VendorName", value: "Harbor" }, { column: 2, header: "RateCode", value: "RC-A" }, { column: 3, header: "DailyRate", value: "$80.00" }] },
          text: "VendorName: Harbor\nRateCode: RC-A\nDailyRate: $80.00"
        },
        {
          locator: { kind: "xlsx", sheet: "Rates", headerRow: 1, row: 3, columnStart: 1, columnEnd: 3, headers: ["VendorName", "RateCode", "DailyRate"], omittedColumns: [], cells: [{ column: 1, header: "VendorName", value: "Harbor" }, { column: 2, header: "RateCode", value: "RC-B" }, { column: 3, header: "DailyRate", value: "$119.00" }] },
          text: "VendorName: Harbor\nRateCode: RC-B\nDailyRate: $119.00"
        }
      ]
    });
    await handle.ledger.append({
      type: "knowledge.table.source_changed",
      version: 2,
      streamId: "knowledge_table_change_invoices_1",
      context: ctx("corr_wb_change_inv"),
      payload: {
        kind: "row-removed",
        decisionId: "dec_inv_1",
        workspaceId,
        prior: {
          evidenceId: "ev_wb_before",
          extractionId: "parse_ev_wb_before",
          sourceContentHash: wbBeforeHash.sourceContentHash,
          extractionContentHash: wbBeforeHash.extractionContentHash,
          provenanceEventIds: [wbBeforeHash.provenanceEventId],
          sheet: "Invoices",
          headerRow: 1,
          passageIndex: 0
        },
        priorRow: 2,
        current: {
          evidenceId: "ev_wb_after",
          extractionId: "parse_ev_wb_after",
          sourceContentHash: wbAfterHash.sourceContentHash,
          extractionContentHash: wbAfterHash.extractionContentHash,
          provenanceEventIds: [wbAfterHash.provenanceEventId],
          sheet: "Invoices",
          headerRow: 1
        },
        keyColumns: [1]
      }
    });

    await ingestWithArtifact("ev_hub_unselected", "unselected_harbor.txt", "text/plain", Buffer.from("Vendor ID VID-HARBOR-1 unrelated unselected doc."), {
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_ev_hub_unselected",
      evidenceId: "ev_hub_unselected",
      extractor: localExtractorIdentity,
      format: "text",
      text: "Vendor ID VID-HARBOR-1 unrelated unselected doc.",
      passages: [{ locator: { kind: "text", block: 1, start: 0, end: 48 }, text: "Vendor ID VID-HARBOR-1 unrelated unselected doc." }]
    }, false);
    await ingestWithArtifact("ev_hub_selected", "selected_harbor_logistics.txt", "text/plain", Buffer.from("Contract Number IGSA-24-8888 awarded to Vendor ID VID-HARBOR-19."), {
      schemaVersion: "evidence-extraction.v1",
      extractionId: "parse_ev_hub_selected",
      evidenceId: "ev_hub_selected",
      extractor: localExtractorIdentity,
      format: "text",
      text: "Contract Number IGSA-24-8888 awarded to Vendor ID VID-HARBOR-19.",
      passages: [{ locator: { kind: "text", block: 1, start: 0, end: 64 }, text: "Contract Number IGSA-24-8888 awarded to Vendor ID VID-HARBOR-19." }]
    }, true);

    const transport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      databaseName: workspaceId,
      transport,
      events: await handle.ledger.readAll(),
      blobStore,
      derivativeStore
    });

    const eventsNow = await handle.ledger.readAll();
    const executor = createMountedInvestigativeMultiTurnExecutor({
      handle,
      graph: { databaseName: workspaceId, client: transport },
      evidence: evidenceBindings,
      preparedEvents: eventsNow,
      restrictionCache: createMountedModelInputRestrictionCache(),
      revalidateAuthority: async () => undefined,
      readSourceArtifact: (hash) => blobStore.get(hash),
      assertTaskRunning: async () => await handle.ledger.readAll()
    });
    const baseCtx = {
      turnNumber: 1,
      alreadyOfferedPassageIds: new Set<string>(),
      remainingPassageBudget: 24,
      remainingByteBudget: 48 * 1024
    };

    const filteredDiff = await executor.tabularLookup({
      kind: "tabular_lookup",
      compareEvidenceIds: ["ev_filt_before", "ev_filt_after"],
      columnQuery: "DailyRate",
      valueQuery: "114",
      limit: 1
    }, baseCtx);
    expect(filteredDiff.diff?.changedRows).toHaveLength(1);
    expect(filteredDiff.diff?.changedRows[0]!.key).toBe("IGSA-24-0003");
    expect(filteredDiff.diff?.totalChanged).toBe(1);
    expect(filteredDiff.diff?.truncated).toBe(false);

    const splitLookup = await executor.tabularLookup({
      kind: "tabular_lookup",
      evidenceIds: ["ev_wide_split"],
      columnQuery: "DailyRate",
      valueQuery: "114",
      limit: 4
    }, baseCtx);
    expect(splitLookup.rows).toHaveLength(1);
    expect(splitLookup.rows[0]!.passageId).toBe("passage:ev_wide_split:parse_ev_wide_split:1");
    expect(splitLookup.rows[0]!.cells.map((c) => c.header)).toEqual(["ContractId", "DailyRate"]);
    expect(splitLookup.passages).toHaveLength(1);
    expect(splitLookup.passages[0]!.passageId).toBe("passage:ev_wide_split:parse_ev_wide_split:1");
    expect(splitLookup.passages[0]!.text).toContain("$114.00");

    const ratesDiff = await executor.tabularLookup({
      kind: "tabular_lookup",
      compareEvidenceIds: ["ev_wb_before", "ev_wb_after"],
      sheet: "Rates",
      limit: 4
    }, baseCtx);
    expect(ratesDiff.diff?.changedRows).toHaveLength(1);
    expect(ratesDiff.diff?.changedRows[0]!.key).toBe("RC-B");
    expect(ratesDiff.diff?.changedRows[0]!.changes[0]).toMatchObject({
      header: "DailyRate",
      before: "$85.00",
      after: "$119.00"
    });

    const scopedPaths = await executor.connectionPaths({
      kind: "connection_paths",
      sourceQuery: "VID-HARBOR-1",
      targetHubKeys: ["hub:contract:igsa-24-8888"],
      maxHops: 3,
      maxPaths: 5
    }, baseCtx);
    expect(scopedPaths.paths.length).toBeGreaterThanOrEqual(1);
    expect(scopedPaths.paths[0]!.hubKeys).toContain("hub:vendor:vid-harbor-19");
    expect(scopedPaths.paths[0]!.hubKeys).not.toContain("hub:vendor:vid-harbor-1");
    expect(scopedPaths.paths[0]!.evidenceIds).toEqual(["ev_hub_selected"]);
  });
});
