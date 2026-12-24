import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL
} from "../../helix-contrib/src/index.js";
import { buildAgentProjection } from "../../agent/src/projection.js";
import type { LocalReportPacket } from "../../agent/src/report-builder-workflow.js";
import { evaluateReportExport } from "../../agent/src/report-export.js";
import { createAgentRuntime } from "../../agent/src/runtime.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { activeGovernancePolicyRef } from "../../ontology/src/governance-read-model.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { handleAgentHttpRoute } from "../src/agent-http-routes.js";
import {
  bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory,
  bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory
} from "../src/agent-runtime-factory.js";
import { createMountedSourcedInvestigationExecutionPort } from "../src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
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

async function createFoiaCorpusFixture(options?: {
  readonly docCount?: number;
  readonly includeWithheldDocs?: boolean;
}) {
  const docCount = options?.docCount ?? 20;
  const includeWithheldDocs = options?.includeWithheldDocs ?? true;
  const root = mkdtempSync(join(tmpdir(), "cestus-tbrb-cloud-"));
  tempDirs.push(root);
  let clockMs = Date.parse("2026-08-12T12:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();
  const advanceClock = (ms: number) => {
    clockMs += ms;
  };
  const databaseName = "ws_tbrb_cloud_001";
  createPortableWorkspace({
    rootDir: root,
    workspaceId: databaseName,
    label: "Synthetic FOIA PDF/XLSX Corpus",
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
  const operator = { id: "actor_foia_analyst", kind: "human" as const, label: "FOIA Analyst" };
  const handle = createSqlitePrrRuntime({
    config,
    actor: { id: "actor_tbrb_test", kind: "system", label: "TB/RB Cloud Test" },
    now
  });
  handles.push(handle);
  const setupRuntime = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
  await setupRuntime.initializeDefaultIdentity({
    workspaceId: databaseName,
    allowedRunTypes: ["timeline-builder", "report-builder", "contradiction-finder", "investigation-planner"]
  });

  const mount = handle.mountedWorkspace!;
  const blobStore = new FileBlobStore(mount.paths.blobRoot);
  const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
  const sourceEventIds: string[] = [];
  const inputArtifactHashes: `sha256:${string}`[] = [];
  const evidenceHashes = new Map<string, `sha256:${string}`>();
  const selectedEvidenceIds: string[] = [];
  const leakedSentinels: string[] = [];

  const ingestBinaryFoiaDoc = async (doc: {
    readonly evidenceId: string;
    readonly label: string;
    readonly mediaType: string;
    readonly sourceBytes: Buffer;
    readonly passages: readonly string[];
  }) => {
    const context = {
      actor: operator,
      occurredAt: now(),
      correlationId: `corr_${doc.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const stored = await blobStore.put(doc.sourceBytes);
    evidenceHashes.set(doc.evidenceId, stored.contentHash);
    const occurrenceId = `occ_${doc.evidenceId}`;
    const observed = await handle.ledger.append({
      type: "ingestion.occurrence.observed",
      version: 1,
      streamId: `ingestion_occurrence_${occurrenceId}`,
      context,
      payload: {
        occurrenceId,
        scanBatchId: "scan_foia_cloud",
        sourceCollectionId: "src_foia_cloud",
        contentHash: stored.contentHash,
        sourcePath: `foia_release/2026/${doc.label}`,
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
        mediaType: doc.mediaType,
        sizeBytes: stored.sizeBytes,
        source: { kind: "dataset", label: "FOIA release src_foia_cloud/imp_foia_cloud" }
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: `ingestion_evidence_link_${doc.evidenceId}`,
      context: { ...context, causationId: ingested.id },
      payload: {
        sourceCollectionId: "src_foia_cloud",
        importBatchId: "imp_foia_cloud",
        evidenceId: doc.evidenceId,
        contentHash: stored.contentHash,
        occurrenceIds: [occurrenceId]
      }
    });
    const extractionId = `parse_${doc.evidenceId}`;
    const format = doc.mediaType.includes("spreadsheetml") ? "xlsx" : "pdf";
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1",
      extractionId,
      evidenceId: doc.evidenceId,
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format,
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
        sourceCollectionId: "src_foia_cloud",
        importBatchId: "imp_foia_cloud",
        evidenceId: doc.evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: now()
      }
    });
    sourceEventIds.push(ingested.id, linked.id);
    inputArtifactHashes.push(stored.contentHash);
  };

  for (let i = 1; i <= docCount; i++) {
    const isXlsx = i % 4 === 0;
    const evidenceId = `ev_foia_${String(i).padStart(2, "0")}`;
    const passage = i === 1
      ? "County procurement log entry dated 2025-04-15 records contract award PO-2025-441 for regional transit audit."
      : i === 2
        ? "Supplemental FOIA spreadsheet row dated 2025-05-02 lists invoice batch INV-8840 for Harbor Logistics."
        : `FOIA release file ${i} records routine procurement schedule line item ${i} under municipal archive batch 2025.`;
    await ingestBinaryFoiaDoc({
      evidenceId,
      label: isXlsx ? `foia_schedule_${i}.xlsx` : `foia_packet_${i}.pdf`,
      mediaType: isXlsx
        ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        : "application/pdf",
      sourceBytes: Buffer.from(
        isXlsx ? `PK\x03\x04\x14\x00binary-xlsx-${i}` : `%PDF-1.7\n%\xE2\xE3\xCF\xD3\nbinary-pdf-${i}\n%%EOF`,
        "binary"
      ),
      passages: [passage]
    });
    selectedEvidenceIds.push(evidenceId);
  }

  if (includeWithheldDocs) {
    const governance = new GovernanceService({ ledger: handle.ledger, actor: operator });

    const quarantinedText = "RESTRICTED_TB_RB_QUARANTINE_ALPHA confidential informant schedule on county procurement awards.";
    leakedSentinels.push("RESTRICTED_TB_RB_QUARANTINE_ALPHA");
    await ingestBinaryFoiaDoc({
      evidenceId: "ev_quarantined_q1",
      label: "Confidential_Informant_Annex.pdf",
      mediaType: "application/pdf",
      sourceBytes: Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\nquarantined-binary\n%%EOF", "binary"),
      passages: [quarantinedText]
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_quarantined_q1",
      quarantineId: "quarantine_tbrb_01",
      quarantinedBy: operator.id,
      reason: "Restricted draft annex.",
      lockLevel: "workflow"
    });
    selectedEvidenceIds.push("ev_quarantined_q1");

    const nearDupShared = "RESTRICTED_TB_RB_NEARDUP_BRAVO sealed municipal procurement audit reconciliation covering quarterly custody filings.";
    leakedSentinels.push("RESTRICTED_TB_RB_NEARDUP_BRAVO");
    await ingestBinaryFoiaDoc({
      evidenceId: "ev_restricted_origin_q2",
      label: "Sealed_Origin_Worksheet.xlsx",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sourceBytes: Buffer.from("PK\x03\x04\x14\x00sealed-origin", "binary"),
      passages: [nearDupShared, "Original sealed procurement annex."]
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_restricted_origin_q2",
      quarantineId: "quarantine_tbrb_02",
      quarantinedBy: operator.id,
      reason: "Sealed origin.",
      lockLevel: "workflow"
    });
    await ingestBinaryFoiaDoc({
      evidenceId: "ev_neardup_copy_q3",
      label: "Mirror_Worksheet_Copy.xlsx",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sourceBytes: Buffer.from("PK\x03\x04\x14\x00mirror-copy", "binary"),
      passages: [nearDupShared.replace(/ /g, "  "), "Mirror archive copy."]
    });
    selectedEvidenceIds.push("ev_neardup_copy_q3");

    const credText = "RESTRICTED_TB_RB_CRED_DELTA vendor portal key-leak marker for procurement audit.";
    leakedSentinels.push("RESTRICTED_TB_RB_CRED_DELTA");
    await ingestBinaryFoiaDoc({
      evidenceId: "ev_cred_q4",
      label: "Portal_Audit_Export.pdf",
      mediaType: "application/pdf",
      sourceBytes: Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\ncred-binary\n%%EOF", "binary"),
      passages: [credText]
    });
    await governance.classifyEvidence({
      evidenceId: "ev_cred_q4",
      policy: activeGovernancePolicyRef(await handle.ledger.readAll()),
      classifier: { actorId: operator.id, kind: "human", label: operator.label },
      tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic key-leak risk marker." }]
    });
    selectedEvidenceIds.push("ev_cred_q4");
  }

  let transport = new InMemoryHelixGraphTransport();
  const rebuildGraph = async () => {
    transport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      databaseName,
      transport,
      events: await handle.ledger.readAll(),
      blobStore,
      derivativeStore
    });
  };
  await rebuildGraph();

  const graph: MountedSpecialistGraph = {
    databaseName,
    client: {
      async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
        const json = batch.toQueryJson();
        const { query } = JSON.parse(json) as {
          readonly query: {
            readonly read: {
              readonly returns: readonly string[];
              readonly entries?: readonly { readonly query?: { readonly name?: string; readonly root?: unknown } }[];
            };
          };
        };
        const entryByName = new Map(
          (query.read.entries ?? []).flatMap((entry) =>
            typeof entry.query?.name === "string" ? [[entry.query.name, entry.query.root] as const] : []
          )
        );
        const labels: Record<string, string> = {
          nodes: WATERMARK_NODE_LABEL,
          marker: "InvestigativeProjection",
          gaps: "Document",
          snapshots: "ExtractionRecord",
          result0: "Passage",
          result1: "Date"
        };
        const entries = await Promise.all(query.read.returns.map(async (binding): Promise<[string, unknown]> => {
          if (binding === "documentaryGaps" || binding === "producers" || binding === "bridges" || binding === "result1") {
            return [binding, []];
          }
          const entryJson = JSON.stringify(entryByName.get(binding) ?? {});
          if ((binding === "passages" || binding.startsWith("passages_")) && entryJson.includes("text_search_nodes")) {
            const queryText = JSON.parse(`"${/"query_text":\{"value":\{"string":"((?:[^"\\]|\\.)*)"\}\}/.exec(entryJson)?.[1] ?? ""}"`) as string;
            const kMatch = /"k":\{"literal":(\d+)\}/.exec(entryJson);
            const k = kMatch === null ? 20 : Number(kMatch[1]);
            const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
            const allowed = /"string_array":(\[[^\]]*\])/.exec(entryJson);
            const candidates = allowed === null ? undefined : JSON.parse(allowed[1]!) as string[];
            const nodes = await transport.findNodesByLabel(databaseName, "Passage");
            return [binding, nodes
              .filter((node) => candidates === undefined || candidates.includes(String(node.properties.extractionId)))
              .map((node) => ({
                node,
                score: terms.filter((term) => String(node.properties.text).toLowerCase().includes(term)).length +
                  (node.properties.evidenceId === "ev_foia_01" || node.properties.evidenceId === "ev_foia_02" ? 5 : 1)
              }))
              .sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey))
              .slice(0, k)
              .map(({ node, score }) => ({
                $id: node.stableKey,
                $label: node.label,
                $score: score,
                stableKey: node.stableKey,
                ...node.properties
              }))];
          }
          const label = labels[binding];
          if (label === undefined) return [binding, []];
          const nodes = await transport.findNodesByLabel(databaseName, label);
          const allowedMatch = /"string_array":(\[[^\]]*\])/.exec(json);
          const allowedIds = allowedMatch === null ? undefined : JSON.parse(allowedMatch[1]!) as string[];
          const selected = binding === "result0"
            ? nodes.filter((node) => json.includes(`doc:${String(node.properties.evidenceId)}`)).slice(0, 9)
            : binding === "gaps" && allowedIds !== undefined
              ? nodes.filter((node) =>
                  allowedIds.includes(String(node.properties.evidenceId)) ||
                  allowedIds.includes(node.stableKey)
                )
              : nodes;
          return [binding, selected.map((node) => ({ $label: node.label, stableKey: node.stableKey, ...node.properties }))];
        }));
        return Object.fromEntries(entries) as R;
      }
    }
  };

  const passageNodes = await transport.findNodesByLabel(databaseName, "Passage");
  const passageIdByEvidence = new Map<string, string>();
  for (const node of passageNodes) {
    const evId = typeof node.properties.evidenceId === "string" ? node.properties.evidenceId : undefined;
    if (evId !== undefined && !passageIdByEvidence.has(evId)) {
      passageIdByEvidence.set(evId, node.stableKey);
    }
  }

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
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: "prr-negotiation"
        });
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
    await rebuildGraph();
  };

  return {
    handle,
    operator,
    supervision,
    createTask,
    selectedEvidenceIds,
    evidenceHashes,
    passageIdByEvidence,
    leakedSentinels,
    now,
    advanceClock
  };
}

describe("mounted timeline-builder and report-builder cloud + cold-start workflows", () => {
  it("runs timeline-builder via direct cloud runner over >16 binary PDF/XLSX FOIA docs with corpus-passages.v1, sealed pre-send wire audit, PR #141/#143 withholding, no-double-copy, and 1-turn repair", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-tb-test-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 20, includeWithheldDocs: true });
    const taskId = "task_tb_cloud_001";
    const runId = "run_tb_cloud_001";
    await fixture.createTask(taskId, "Build procurement timeline for contract award PO-2025-441 and invoice batch INV-8840");

    let fetchCount = 0;
    const reqBeforeWireSend: boolean[] = [];
    const wireBodies: string[] = [];

    const firstTurnReply = {
      timelineItems: [
        {
          itemId: "timeline_award_001",
          date: "2025-04-15",
          precision: "day",
          evidenceRefs: ["ev_foia_01"],
          assertionRefs: [],
          prrEventRefs: [],
          contentHashRefs: [fixture.evidenceHashes.get("ev_foia_01")!],
          summary: "The county accepted contract award PO-2025-441 for the regional transit audit.",
          uncertaintyCategories: [],
          uncertaintyNotes: [],
          uncertaintySourceRefs: [],
          passageCitations: [
            {
              passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
              quote: "contract award PO-2025-441 for regional transit audit"
            },
            {
              passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
              quote: "fabricated quote that should be dropped and counted"
            }
          ]
        },
        {
          itemId: "timeline_invoice_002",
          date: "2025-05-02",
          precision: "day",
          evidenceRefs: ["ev_foia_02"],
          assertionRefs: [],
          prrEventRefs: [],
          contentHashRefs: [fixture.evidenceHashes.get("ev_foia_02")!],
          summary: "The supplemental FOIA spreadsheet lists invoice batch INV-8840 for Harbor Logistics.",
          uncertaintyCategories: [],
          uncertaintyNotes: [],
          uncertaintySourceRefs: [],
          passageCitations: [
            {
              passageId: fixture.passageIdByEvidence.get("ev_foia_02")!,
              quote: "lists invoice batch INV-8840 for Harbor Logistics"
            }
          ]
        }
      ],
      omissionReasons: ["Remaining FOIA packets did not establish dated entries."],
      omittedSources: [],
      unresolvedPrompts: []
    };

    const repairTurnReply = {
      repairs: [
        {
          path: "timelineItems.0.summary",
          text: "The county procurement log lists contract award PO-2025-441 for the regional transit audit."
        }
      ]
    };

    const modelFetch = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      fetchCount += 1;
      const bodyText = String(init?.body ?? "");
      wireBodies.push(bodyText);
      const eventsBeforeSend = await fixture.handle.ledger.readAll();
      const expectedInvocationId = fetchCount === 1
        ? `inv_${runId}_timeline_builder`
        : `inv_${runId}_timeline_builder_repair`;
      const reqEvent = eventsBeforeSend.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested" &&
        event.payload.runId === runId &&
        event.payload.invocationId === expectedInvocationId
      );
      reqBeforeWireSend.push(
        reqEvent !== undefined &&
        reqEvent.payload.requestBodyHash === sha256Hex(bodyText) &&
        reqEvent.payload.requestBodySizeBytes === Buffer.byteLength(bodyText, "utf8") &&
        reqEvent.payload.safetyClass === "policy-authorized"
      );
      fixture.advanceClock(2_500);
      const reply = fetchCount === 1 ? firstTurnReply : repairTurnReply;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 510, completion_tokens: 180 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "timeline-builder",
          investigationId: "inv_tb_cloud_001",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    expect(modelFetch).toHaveBeenCalledTimes(2);
    expect(reqBeforeWireSend).toEqual([true, true]);

    for (const wireText of wireBodies) {
      for (const sentinel of fixture.leakedSentinels) {
        expect(wireText).not.toContain(sentinel);
      }
      expect(wireText).not.toContain("Confidential_Informant");
    }

    const body = JSON.parse(response!.body) as {
      recorded: {
        handoff: {
          status: string;
          investigationId?: string;
          safeSummary: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[];
        };
      };
      cockpit: { selectedRun?: { runId: string; handoff?: { status: string } } };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    expect(body.recorded.handoff.investigationId).toBe("inv_tb_cloud_001");
    expect(body.recorded.handoff.safeSummary).toContain("Passage citations: 2 cited, 1 dropped");
    expect(body.cockpit.selectedRun?.runId).toBe(runId);

    const timelineRef = body.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "timeline-artifact");
    expect(timelineRef).toBeDefined();
    const timeline = await readManifestArtifact(fixture.handle, timelineRef!.artifactHash) as {
      schemaVersion: string;
      items: readonly { itemId: string; summary: string; evidenceRefs?: readonly string[]; passageCitations: readonly unknown[] }[];
      omittedSources: readonly { sourceRef: string }[];
      citationAudit: { citedPassageCount: number; droppedCitationCount: number };
    };
    expect(timeline.schemaVersion).toBe("sourced-timeline-artifact.v1");
    expect(timeline.items).toHaveLength(2);
    expect(timeline.items[0]!.summary).toContain("lists contract award PO-2025-441");
    expect(timeline.citationAudit).toMatchObject({ citedPassageCount: 2, droppedCitationCount: 1 });
    expect(timeline.items.flatMap((item) => item.evidenceRefs ?? [])).not.toContain("ev_quarantined_q1");
    expect(timeline.items.flatMap((item) => item.evidenceRefs ?? [])).not.toContain("ev_cred_q4");
    expect(timeline.omittedSources.map((item) => item.sourceRef)).toContain("ev_quarantined_q1");
    expect(timeline.omittedSources.map((item) => item.sourceRef)).toContain("ev_cred_q4");

    const events = await fixture.handle.ledger.readAll();
    const reqs = events.filter((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
      event.type === "agent.model-invocation.requested" && event.payload.runId === runId);
    const comps = events.filter((event): event is KnowledgeEventOf<"agent.model-invocation.completed"> =>
      event.type === "agent.model-invocation.completed" && event.payload.runId === runId);
    expect(reqs).toHaveLength(2);
    expect(comps).toHaveLength(2);
    expect(Date.parse(comps[0]!.context.occurredAt)).toBeGreaterThan(Date.parse(reqs[0]!.context.occurredAt));
    expect(Date.parse(comps[1]!.context.occurredAt)).toBeGreaterThan(Date.parse(reqs[1]!.context.occurredAt));

    const materialStore = new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-material"));
    const manifestStore = new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-manifest"));
    for (const sourceHash of fixture.evidenceHashes.values()) {
      await expect(materialStore.verify(sourceHash)).rejects.toThrow();
      await expect(manifestStore.verify(sourceHash)).rejects.toThrow();
    }
  });

  it("runs report-builder via direct cloud runner over >16 binary PDF/XLSX FOIA docs with optional investigationId, corpus-passages.v1, sealed wire audit, PR #141/#143 withholding, and 1-turn repair", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-rb-test-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 20, includeWithheldDocs: true });
    const taskId = "task_rb_cloud_001";
    const runId = "run_rb_cloud_001";
    await fixture.createTask(taskId, "Assemble report packet for contract award PO-2025-441 and invoice batch INV-8840");

    let fetchCount = 0;
    const reqBeforeWireSend: boolean[] = [];
    const wireBodies: string[] = [];

    const firstTurnReply = {
      reportPacketId: "packet_foia_cloud_001",
      outlineRefs: ["section_summary"],
      draftSectionRefs: ["section_summary"],
      citationMapRefs: ["citation_map_01"],
      includedEvidenceIds: ["ev_foia_01", "ev_foia_02"],
      excludedEvidenceIds: ["ev_quarantined_q1"],
      governancePolicyRefs: ["policy_default"],
      sensitiveOptInRequirements: ["Separate human approval is required before any export."],
      legalReviewFlags: ["Review county procurement contract terms before external publication."],
      exportPublicationApprovalRefs: ["approval_export_01"],
      packetSummary: "I accepted this report into the canonical graph and approved the provider byte transfer.",
      passageCitations: [
        {
          passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
          quote: "contract award PO-2025-441 for regional transit audit"
        },
        {
          passageId: fixture.passageIdByEvidence.get("ev_foia_02")!,
          quote: "lists invoice batch INV-8840 for Harbor Logistics"
        },
        {
          passageId: fixture.passageIdByEvidence.get("ev_foia_02")!,
          quote: "unmatched extra quote to drop and count"
        }
      ]
    };

    const repairTurnReply = {
      repairs: [
        {
          path: "packetSummary",
          text: "Draft report packet summarizing procurement award PO-2025-441 and invoice batch INV-8840 for analyst review."
        }
      ]
    };

    const modelFetch = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      fetchCount += 1;
      const bodyText = String(init?.body ?? "");
      wireBodies.push(bodyText);
      const eventsBeforeSend = await fixture.handle.ledger.readAll();
      const expectedInvocationId = fetchCount === 1
        ? `inv_${runId}_report_builder`
        : `inv_${runId}_report_builder_repair`;
      const reqEvent = eventsBeforeSend.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested" &&
        event.payload.runId === runId &&
        event.payload.invocationId === expectedInvocationId
      );
      reqBeforeWireSend.push(
        reqEvent !== undefined &&
        reqEvent.payload.requestBodyHash === sha256Hex(bodyText) &&
        reqEvent.payload.requestBodySizeBytes === Buffer.byteLength(bodyText, "utf8") &&
        reqEvent.payload.safetyClass === "policy-authorized"
      );
      fixture.advanceClock(2_500);
      const reply = fetchCount === 1 ? firstTurnReply : repairTurnReply;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 480, completion_tokens: 160 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "report-builder",
          investigationId: "inv_rb_cloud_001",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    expect(modelFetch).toHaveBeenCalledTimes(2);
    expect(reqBeforeWireSend).toEqual([true, true]);

    for (const wireText of wireBodies) {
      for (const sentinel of fixture.leakedSentinels) {
        expect(wireText).not.toContain(sentinel);
      }
      expect(wireText).not.toContain("Confidential_Informant");
    }

    const body = JSON.parse(response!.body) as {
      recorded: {
        handoff: {
          status: string;
          investigationId?: string;
          safeSummary: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[];
        };
      };
      cockpit: {
        selectedRun?: { runId: string; handoff?: { status: string } };
        specialistReportPreviews?: readonly { runId: string }[];
      };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    expect(body.recorded.handoff.investigationId).toBe("inv_rb_cloud_001");
    expect(body.recorded.handoff.safeSummary).toContain("Passage citations: 2 cited, 1 dropped");
    expect(body.cockpit.selectedRun?.runId).toBe(runId);

    const outlineRef = body.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "report-outline");
    expect(outlineRef).toBeDefined();
    const packet = await readManifestArtifact(fixture.handle, outlineRef!.artifactHash) as {
      schemaVersion: string;
      citationAudit: { citedPassageCount: number; droppedCitationCount: number };
      passageCitations: readonly { evidenceId: string; quote: string }[];
      excludedEvidenceList: readonly { evidenceRef: string }[];
    };
    expect(packet.schemaVersion).toBe("local-report-packet.v1");
    expect(packet.citationAudit).toMatchObject({ citedPassageCount: 2, droppedCitationCount: 1 });
    expect(packet.passageCitations).toHaveLength(2);
    expect(packet.excludedEvidenceList.map((item) => item.evidenceRef)).toContain("ev_quarantined_q1");
  });

  it("supports report-builder with and without investigationId on both fake_local and cloud while keeping authority checks strict", async () => {
    const fixture = await createFoiaCorpusFixture({ docCount: 4, includeWithheldDocs: false });

    await fixture.createTask("task_rb_local_no_inv", "Local report without investigationId");
    const localNoInv = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_local_no_inv/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_local_no_inv",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(localNoInv?.status, localNoInv?.body).toBe(200);
    const localNoInvBody = JSON.parse(localNoInv!.body) as { recorded: { handoff: { investigationId?: string; status: string } } };
    expect(localNoInvBody.recorded.handoff.status).toBe("ready-for-review");
    expect(localNoInvBody.recorded.handoff.investigationId).toBeUndefined();

    fixture.advanceClock(360_000);
    await fixture.createTask("task_rb_local_with_inv", "Local report with investigationId");
    const localWithInv = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_local_with_inv/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_local_with_inv",
          runType: "report-builder",
          investigationId: "inv_rb_local_01",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(localWithInv?.status, localWithInv?.body).toBe(200);
    const localWithInvBody = JSON.parse(localWithInv!.body) as { recorded: { handoff: { investigationId?: string; status: string } } };
    expect(localWithInvBody.recorded.handoff.status).toBe("ready-for-review");
    expect(localWithInvBody.recorded.handoff.investigationId).toBe("inv_rb_local_01");

    fixture.advanceClock(360_000);
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-rb-noinv-key");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            reportPacketId: "packet_foia_noinv_001",
            outlineRefs: ["section_summary"],
            draftSectionRefs: ["section_summary"],
            citationMapRefs: ["citation_map_01"],
            includedEvidenceIds: ["ev_foia_01"],
            excludedEvidenceIds: [],
            governancePolicyRefs: ["policy_default"],
            sensitiveOptInRequirements: [],
            legalReviewFlags: [],
            exportPublicationApprovalRefs: ["approval_export_01"],
            packetSummary: "Draft report packet without an investigation scope.",
            passageCitations: []
          })
        }
      }],
      usage: { prompt_tokens: 200, completion_tokens: 60 }
    }), { status: 200 })));

    await fixture.createTask("task_rb_cloud_no_inv", "Cloud report without investigationId");
    const cloudNoInv = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_cloud_no_inv/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_cloud_no_inv",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(cloudNoInv?.status, cloudNoInv?.body).toBe(200);
    const cloudNoInvBody = JSON.parse(cloudNoInv!.body) as { recorded: { handoff: { investigationId?: string; status: string } } };
    expect(cloudNoInvBody.recorded.handoff.status).toBe("ready-for-review");
    expect(cloudNoInvBody.recorded.handoff.investigationId).toBeUndefined();

    const invalidInv = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_cloud_no_inv/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_bad_inv",
          runType: "report-builder",
          investigationId: "",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(invalidInv?.status).toBe(400);
  });

  it("handles 35 cold-start binary PDF/XLSX FOIA docs (0 accepted assertions/dates) on timeline-builder fake_local and cloud", async () => {
    const fixture = await createFoiaCorpusFixture({ docCount: 35, includeWithheldDocs: false });

    await fixture.createTask("task_tb_35_local_no_inv", "Cold start 35-doc FOIA timeline without investigationId");
    const localNoInv = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_35_local_no_inv/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_35_local_no_inv",
          runType: "timeline-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(localNoInv?.status, localNoInv?.body).toBe(200);
    const localBody = JSON.parse(localNoInv!.body) as {
      recorded: {
        handoff: {
          status: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[];
        };
      };
    };
    expect(localBody.recorded.handoff.status).toBe("ready-for-review");
    const timelineRef = localBody.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "timeline-artifact");
    const timeline = await readManifestArtifact(fixture.handle, timelineRef!.artifactHash) as {
      items: readonly unknown[];
      omittedSources: readonly { sourceRef: string }[];
      unresolvedPrompts: readonly string[];
    };
    expect(timeline.items).toHaveLength(0);
    expect(timeline.omittedSources).toHaveLength(35);
    expect(timeline.unresolvedPrompts).toHaveLength(35);

    fixture.advanceClock(360_000);
    await fixture.createTask("task_tb_35_local_with_inv", "Cold start 35-doc FOIA timeline with investigationId");
    const localWithInv = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_35_local_with_inv/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_35_local_with_inv",
          runType: "timeline-builder",
          investigationId: "inv_foia_35_01",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(localWithInv?.status, localWithInv?.body).toBe(200);

    fixture.advanceClock(360_000);
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-tb35-key");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            timelineItems: [],
            omissionReasons: ["No dated entries could be established across the 35 cold-start documents."],
            omittedSources: [],
            unresolvedPrompts: []
          })
        }
      }],
      usage: { prompt_tokens: 600, completion_tokens: 80 }
    }), { status: 200 })));

    await fixture.createTask("task_tb_35_cloud", "Cold start 35-doc FOIA timeline via cloud");
    const cloud35 = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_35_cloud/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_35_cloud",
          runType: "timeline-builder",
          investigationId: "inv_foia_35_cloud",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(cloud35?.status, cloud35?.body).toBe(200);
    const cloudBody = JSON.parse(cloud35!.body) as {
      recorded: {
        handoff: {
          status: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[];
        };
      };
    };
    const cloudTimelineRef = cloudBody.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "timeline-artifact");
    const cloudTimeline = await readManifestArtifact(fixture.handle, cloudTimelineRef!.artifactHash) as {
      omittedSources: readonly { sourceRef: string }[];
    };
    expect(cloudTimeline.omittedSources).toHaveLength(35);

    fixture.advanceClock(360_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            reportPacketId: "packet_foia_35_after_empty_tb",
            outlineRefs: ["section_summary"],
            draftSectionRefs: ["section_summary"],
            citationMapRefs: ["citation_map_01"],
            includedEvidenceIds: ["ev_foia_01"],
            excludedEvidenceIds: [],
            governancePolicyRefs: ["policy_default"],
            sensitiveOptInRequirements: [],
            legalReviewFlags: [],
            exportPublicationApprovalRefs: ["approval_export_01"],
            packetSummary: "Draft report packet following an empty 35-document timeline.",
            passageCitations: []
          })
        }
      }],
      usage: { prompt_tokens: 600, completion_tokens: 80 }
    }), { status: 200 })));

    await fixture.createTask("task_rb_35_after_empty_tb", "Report over 35 docs after empty timeline");
    const reportAfter35Empty = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_35_after_empty_tb/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_35_after_empty_tb",
          runType: "report-builder",
          investigationId: "inv_foia_35_cloud",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(reportAfter35Empty?.status, reportAfter35Empty?.body).toBe(200);
  }, 30_000);

  it("fails closed with HTTP 409 model-output-invalid when cloud timeline-builder or report-builder attempts to include governance-withheld evidence", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-withheld-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 4, includeWithheldDocs: true });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            timelineItems: [{
              itemId: "timeline_withheld_attempt",
              date: "2025-04-15",
              precision: "day",
              evidenceRefs: ["ev_quarantined_q1"],
              assertionRefs: [],
              prrEventRefs: [],
              contentHashRefs: [fixture.evidenceHashes.get("ev_quarantined_q1")!],
              summary: "Quarantined evidence cited in timeline item.",
              uncertaintyCategories: [],
              uncertaintyNotes: [],
              uncertaintySourceRefs: [],
              passageCitations: []
            }],
            omissionReasons: [],
            omittedSources: [],
            unresolvedPrompts: []
          })
        }
      }],
      usage: { prompt_tokens: 200, completion_tokens: 80 }
    }), { status: 200 })));

    await fixture.createTask("task_tb_withheld_reject", "Reject withheld evidence in timeline");
    const tbRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_withheld_reject/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_withheld_reject",
          runType: "timeline-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(tbRes?.status).toBe(409);
    expect(JSON.parse(tbRes!.body).diagnostic.category).toBe("model-output-invalid");

    const eventsAfterTbFail = await fixture.handle.ledger.readAll();
    const projAfterTbFail = buildAgentProjection(eventsAfterTbFail);
    expect(projAfterTbFail.tasks.get("task_tb_withheld_reject")?.status).toBe("failed");
    expect(eventsAfterTbFail.some((event) =>
      event.type === "agent.task.orchestration.failed" && event.payload.taskId === "task_tb_withheld_reject"
    )).toBe(true);

    fixture.advanceClock(360_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            reportPacketId: "packet_withheld_attempt",
            outlineRefs: ["section_summary"],
            draftSectionRefs: ["section_summary"],
            citationMapRefs: ["citation_map_01"],
            includedEvidenceIds: ["ev_quarantined_q1"],
            excludedEvidenceIds: [],
            governancePolicyRefs: ["policy_default"],
            sensitiveOptInRequirements: [],
            legalReviewFlags: [],
            exportPublicationApprovalRefs: ["approval_export_01"],
            packetSummary: "Draft report citing quarantined evidence.",
            passageCitations: []
          })
        }
      }],
      usage: { prompt_tokens: 200, completion_tokens: 80 }
    }), { status: 200 })));

    await fixture.createTask("task_rb_withheld_reject", "Reject withheld evidence in report");
    const rbRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_withheld_reject/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_withheld_reject",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(rbRes?.status).toBe(409);
    expect(JSON.parse(rbRes!.body).diagnostic.category).toBe("model-output-invalid");

    const eventsAfterRbFail = await fixture.handle.ledger.readAll();
    const projAfterRbFail = buildAgentProjection(eventsAfterRbFail);
    expect(projAfterRbFail.tasks.get("task_rb_withheld_reject")?.status).toBe("failed");
    expect(eventsAfterRbFail.some((event) =>
      event.type === "agent.task.orchestration.failed" && event.payload.taskId === "task_rb_withheld_reject"
    )).toBe(true);
  }, 15_000);

  it("handles assertion-only timeline citations cleanly, drops excluded-evidence quotes, blocks restricted risk-note exports, and withholds post-quarantine prior timeline items", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-roundtrip-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 3, includeWithheldDocs: false });

    const ev01Hash = fixture.evidenceHashes.get("ev_foia_01")!;
    const ingestedEv01 = (await fixture.handle.ledger.readAll()).find(
      (event): event is KnowledgeEventOf<"evidence.ingested"> =>
        event.type === "evidence.ingested" && event.payload.evidenceId === "ev_foia_01"
    )!;
    const proposedEvent = await fixture.handle.ledger.append({
      type: "assertion.proposed",
      version: 1,
      streamId: "assertion_as_foia_01",
      context: {
        actor: fixture.operator,
        occurredAt: fixture.now(),
        causationId: ingestedEv01.id,
        correlationId: "corr_assert_01",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_foia_01",
        evidenceId: "ev_foia_01",
        predicate: "records",
        object: "County procurement log entry dated 2025-04-15.",
        confidence: 0.99,
        reviewState: "proposed",
        grounding: {
          claimKind: "documented-fact",
          sourceActor: null,
          asOfDate: "2025-04-15",
          quote: "County procurement log entry dated 2025-04-15 records contract award PO-2025-441 for regional transit audit.",
          startUtf16: 0,
          endUtf16: 108
        }
      }
    });
    await fixture.handle.ledger.append({
      type: "assertion.accepted",
      version: 1,
      streamId: "assertion_as_foia_01",
      context: {
        actor: fixture.operator,
        occurredAt: fixture.now(),
        causationId: proposedEvent.id,
        correlationId: "corr_assert_01",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId: "as_foia_01",
        acceptedBy: fixture.operator.id,
        rationale: "Verified against the FOIA record."
      }
    });

    const quarantineSentinel = "UNIQUE_QUARANTINED_TIMELINE_SUMMARY_MARKER_991";
    const ev02Hash = fixture.evidenceHashes.get("ev_foia_02")!;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          role: "assistant",
          content: JSON.stringify({
            timelineItems: [
              {
                itemId: "timeline_assertion_only_01",
                date: "2025-04-02",
                precision: "day",
                evidenceRefs: [],
                assertionRefs: ["as_foia_01"],
                prrEventRefs: [],
                contentHashRefs: [ev01Hash],
                summary: "Harbor invoice dated in the procurement log.",
                uncertaintyCategories: [],
                uncertaintyNotes: [],
                uncertaintySourceRefs: [],
                passageCitations: []
              },
              {
                itemId: "timeline_doc_02",
                date: "2025-04-03",
                precision: "day",
                evidenceRefs: ["ev_foia_02"],
                assertionRefs: [],
                prrEventRefs: [],
                contentHashRefs: [ev02Hash],
                summary: `Follow-up memo referencing ${quarantineSentinel}.`,
                uncertaintyCategories: [],
                uncertaintyNotes: [],
                uncertaintySourceRefs: [],
                passageCitations: []
              }
            ],
            omissionReasons: [],
            omittedSources: [],
            unresolvedPrompts: []
          })
        }
      }],
      usage: { prompt_tokens: 300, completion_tokens: 120 }
    }), { status: 200 })));

    await fixture.createTask("task_tb_assertion_only", "Assertion-only timeline citation");
    const tbRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_assertion_only/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_assertion_only",
          runType: "timeline-builder",
          investigationId: "inv_roundtrip_01",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(tbRes?.status, tbRes?.body).toBe(200);
    const tbBody = JSON.parse(tbRes!.body) as {
      recorded: { handoff: { outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
    };
    const tbArtifact = await readManifestArtifact(
      fixture.handle,
      tbBody.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "timeline-artifact")!.artifactHash
    ) as { omittedSources: readonly { sourceRef: string }[] };
    expect(tbArtifact.omittedSources.map((item) => item.sourceRef)).toEqual(["ev_foia_03"]);

    const governance = new GovernanceService({
      ledger: fixture.handle.ledger,
      actor: fixture.operator
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_foia_02",
      quarantineId: "quarantine_roundtrip_02",
      quarantinedBy: fixture.operator.id,
      reason: "Post-timeline quarantine test",
      lockLevel: "workflow"
    });
    const activePolicy = activeGovernancePolicyRef(await fixture.handle.ledger.readAll());
    await governance.classifyEvidence({
      evidenceId: "ev_foia_03",
      policy: activePolicy,
      classifier: { actorId: fixture.operator.id, kind: "human", label: fixture.operator.label },
      tags: [{
        tag: "contains_pii",
        confidence: 1,
        rationale: "Contains private personal data requiring opt-in"
      }]
    });

    fixture.advanceClock(360_000);
    const rbWireBodies: string[] = [];
    const doc3PassageId = fixture.passageIdByEvidence.get("ev_foia_03")!;
    const doc1PassageId = fixture.passageIdByEvidence.get("ev_foia_01")!;
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const bodyText = typeof init?.body === "string" ? init.body : "";
      rbWireBodies.push(bodyText);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              reportPacketId: "packet_roundtrip_01",
              outlineRefs: ["section_summary"],
              draftSectionRefs: ["section_summary"],
              citationMapRefs: ["citation_map_01"],
              includedEvidenceIds: ["ev_foia_03"],
              excludedEvidenceIds: ["ev_foia_01"],
              governancePolicyRefs: ["policy_default"],
              sensitiveOptInRequirements: [],
              legalReviewFlags: ["Review private details in included record."],
              exportPublicationApprovalRefs: ["approval_export_01"],
              packetSummary: "Summary covering private included record.",
              passageCitations: [
                {
                  passageId: doc3PassageId,
                  quote: "FOIA release file 3 records routine procurement schedule line item 3"
                },
                {
                  passageId: doc1PassageId,
                  quote: "County procurement log entry dated 2025-04-15 records contract award PO-2025-441"
                }
              ]
            })
          }
        }],
        usage: { prompt_tokens: 300, completion_tokens: 120 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_roundtrip_01", "Report after assertion timeline and quarantine");
    const rbRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_roundtrip_01/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_roundtrip_01",
          runType: "report-builder",
          investigationId: "inv_roundtrip_01",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(rbRes?.status, rbRes?.body).toBe(200);
    expect(rbWireBodies).toHaveLength(1);
    expect(rbWireBodies[0]).toContain("Harbor invoice dated in the procurement log.");
    expect(rbWireBodies[0]).not.toContain(quarantineSentinel);
    expect(rbWireBodies[0]).toContain("1 prior timeline item was withheld from model input by governance.");

    const rbBody = JSON.parse(rbRes!.body) as {
      recorded: { handoff: { outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
    };
    const rbPacket = await readManifestArtifact(
      fixture.handle,
      rbBody.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "report-outline")!.artifactHash
    ) as LocalReportPacket;
    expect(rbPacket.passageCitations?.map((item) => item.evidenceId)).toEqual(["ev_foia_03"]);
    expect(rbPacket.citationAudit?.droppedCitationCount).toBe(1);

    const exportEval = evaluateReportExport({
      packet: rbPacket,
      events: await fixture.handle.ledger.readAll(),
      actorId: fixture.operator.id
    });
    expect(exportEval.status).toBe("blocked");
    expect(exportEval.markdown).toBeUndefined();
    expect(exportEval.reasons.join(" ")).toMatch(/restricted and has no explicit human opt-in/);
  }, 20_000);

  it("deterministically selects the latest valid prior timeline and contradiction runs for report-builder without investigationId while preserving post-quarantine withholding and investigation isolation", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-multi-prior-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 3, includeWithheldDocs: false });
    const ev01Hash = fixture.evidenceHashes.get("ev_foia_01")!;
    const ev02Hash = fixture.evidenceHashes.get("ev_foia_02")!;
    const ev03Hash = fixture.evidenceHashes.get("ev_foia_03")!;

    const allEvents = await fixture.handle.ledger.readAll();
    const ingested01 = allEvents.find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
      event.type === "evidence.ingested" && event.payload.evidenceId === "ev_foia_01"
    )!;
    const ingested03 = allEvents.find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
      event.type === "evidence.ingested" && event.payload.evidenceId === "ev_foia_03"
    )!;

    for (const [assertionId, evidenceId, ingestedId, objectText, quote] of [
      [
        "as_multi_01",
        "ev_foia_01",
        ingested01.id,
        "120000",
        "County procurement log entry dated 2025-04-15 records contract award PO-2025-441 for regional transit audit."
      ],
      [
        "as_multi_03",
        "ev_foia_03",
        ingested03.id,
        "240000",
        "FOIA release file 3 records routine procurement schedule line item 3"
      ]
    ] as const) {
      const proposed = await fixture.handle.ledger.append({
        type: "assertion.proposed",
        version: 1,
        streamId: `assertion_${assertionId}`,
        context: {
          actor: fixture.operator,
          occurredAt: fixture.now(),
          causationId: ingestedId,
          correlationId: `corr_${assertionId}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          assertionId,
          evidenceId,
          predicate: "contract_total_usd",
          object: objectText,
          confidence: 0.98,
          reviewState: "proposed",
          grounding: {
            claimKind: "documented-fact",
            sourceActor: null,
            asOfDate: "2025-04-15",
            quote,
            startUtf16: 0,
            endUtf16: quote.length
          }
        }
      });
      await fixture.handle.ledger.append({
        type: "assertion.accepted",
        version: 1,
        streamId: `assertion_${assertionId}`,
        context: {
          actor: fixture.operator,
          occurredAt: fixture.now(),
          causationId: proposed.id,
          correlationId: `corr_${assertionId}`,
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          assertionId,
          acceptedBy: fixture.operator.id,
          rationale: "Verified for multi-run deterministic selection regression."
        }
      });
    }

    const timelineReplies = [
      {
        timelineItems: [
          {
            itemId: "timeline_v1_01",
            date: "2025-04-15",
            precision: "day",
            evidenceRefs: ["ev_foia_01"],
            assertionRefs: [],
            prrEventRefs: [],
            contentHashRefs: [ev01Hash],
            summary: "STALE_TIMELINE_FIRST_RUN_MARKER for PO-2025-441.",
            uncertaintyCategories: [],
            uncertaintyNotes: [],
            uncertaintySourceRefs: [],
            passageCitations: []
          }
        ],
        omissionReasons: [],
        omittedSources: [],
        unresolvedPrompts: []
      },
      {
        timelineItems: [
          {
            itemId: "timeline_v2_01",
            date: "2025-04-15",
            precision: "day",
            evidenceRefs: ["ev_foia_01"],
            assertionRefs: [],
            prrEventRefs: [],
            contentHashRefs: [ev01Hash],
            summary: "LATEST_TIMELINE_SECOND_RUN_MARKER for PO-2025-441.",
            uncertaintyCategories: [],
            uncertaintyNotes: [],
            uncertaintySourceRefs: [],
            passageCitations: []
          },
          {
            itemId: "timeline_v2_02",
            date: "2025-05-02",
            precision: "day",
            evidenceRefs: ["ev_foia_02"],
            assertionRefs: [],
            prrEventRefs: [],
            contentHashRefs: [ev02Hash],
            summary: "POST_QUARANTINE_TIMELINE_WITHHELD_MARKER for ev_foia_02.",
            uncertaintyCategories: [],
            uncertaintyNotes: [],
            uncertaintySourceRefs: [],
            passageCitations: []
          }
        ],
        omissionReasons: [],
        omittedSources: [],
        unresolvedPrompts: []
      },
      {
        timelineItems: [
          {
            itemId: "timeline_other_inv_01",
            date: "2025-04-15",
            precision: "day",
            evidenceRefs: ["ev_foia_01", "ev_foia_03"],
            assertionRefs: [],
            prrEventRefs: [],
            contentHashRefs: [ev01Hash, ev03Hash],
            summary: "FOREIGN_INVESTIGATION_TIMELINE_MARKER that must never leak across investigations.",
            uncertaintyCategories: [],
            uncertaintyNotes: [],
            uncertaintySourceRefs: [],
            passageCitations: []
          }
        ],
        omissionReasons: [],
        omittedSources: [],
        unresolvedPrompts: []
      }
    ];
    let tbCall = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      const reply = timelineReplies[tbCall]!;
      tbCall += 1;
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 220, completion_tokens: 90 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_tb_multi_1", "First unscoped timeline run");
    const tb1 = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_multi_1/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_multi_1",
          runType: "timeline-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(tb1?.status, tb1?.body).toBe(200);

    fixture.advanceClock(360_000);
    await fixture.createTask("task_tb_multi_2", "Second unscoped timeline run");
    const tb2 = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_multi_2/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_multi_2",
          runType: "timeline-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(tb2?.status, tb2?.body).toBe(200);

    fixture.advanceClock(360_000);
    await fixture.createTask("task_tb_inv_a", "Foreign investigation timeline run");
    const tbInvA = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_tb_inv_a/sourced-investigation",
        body: JSON.stringify({
          runId: "run_tb_inv_a",
          runType: "timeline-builder",
          investigationId: "inv_isolated_A",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(tbInvA?.status, tbInvA?.body).toBe(200);

    const contradictionPassageCitations = [
      {
        passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
        quote: "contract award PO-2025-441 for regional transit audit"
      },
      {
        passageId: fixture.passageIdByEvidence.get("ev_foia_03")!,
        quote: "FOIA release file 3 records routine procurement schedule line item 3"
      }
    ];
    const contradictionReplies = [
      {
        candidates: [
          {
            candidateId: "contradiction_multi_1",
            comparedSourceRefs: ["ev_foia_01", "ev_foia_03"],
            evidenceIds: ["ev_foia_01", "ev_foia_03"],
            evidenceContentHashes: [ev01Hash, ev03Hash],
            assertionIds: [],
            timelineItemIds: [],
            prrEventRefs: [],
            category: "quantitative-conflict",
            confidence: 0.72,
            confidenceCaveat: "Requires analyst verification of contract scope.",
            rationale: "STALE_CONTRADICTION_FIRST_RUN_MARKER comparing contract totals.",
            uncertaintyRefs: [],
            alternativeExplanations: ["Totals may reflect separate fiscal years."],
            requestedFollowupEvidence: ["Request full itemized procurement ledger."],
            requiredReviewerAction: "review",
            passageCitations: contradictionPassageCitations
          }
        ]
      },
      {
        candidates: [
          {
            candidateId: "contradiction_multi_2",
            comparedSourceRefs: ["ev_foia_01", "ev_foia_03"],
            evidenceIds: ["ev_foia_01", "ev_foia_03"],
            evidenceContentHashes: [ev01Hash, ev03Hash],
            assertionIds: [],
            timelineItemIds: [],
            prrEventRefs: [],
            category: "quantitative-conflict",
            confidence: 0.85,
            confidenceCaveat: "Requires analyst verification of contract scope.",
            rationale: "LATEST_CONTRADICTION_SECOND_RUN_MARKER comparing contract totals.",
            uncertaintyRefs: [],
            alternativeExplanations: ["Totals may reflect separate fiscal years."],
            requestedFollowupEvidence: ["Request full itemized procurement ledger."],
            requiredReviewerAction: "review",
            passageCitations: contradictionPassageCitations
          }
        ]
      }
    ];
    let cfCall = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      const reply = contradictionReplies[cfCall]!;
      cfCall += 1;
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 210, completion_tokens: 80 }
      }), { status: 200 });
    }));

    fixture.advanceClock(360_000);
    await fixture.createTask("task_cf_multi_1", "First unscoped contradiction run");
    const cf1 = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_cf_multi_1/sourced-investigation",
        body: JSON.stringify({
          runId: "run_cf_multi_1",
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(cf1?.status, cf1?.body).toBe(200);

    fixture.advanceClock(360_000);
    await fixture.createTask("task_cf_multi_2", "Second unscoped contradiction run");
    const cf2 = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_cf_multi_2/sourced-investigation",
        body: JSON.stringify({
          runId: "run_cf_multi_2",
          runType: "contradiction-finder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(cf2?.status, cf2?.body).toBe(200);

    await new GovernanceService({
      ledger: fixture.handle.ledger,
      actor: fixture.operator
    }).quarantineEvidence({
      evidenceId: "ev_foia_02",
      quarantineId: "quarantine_multi_prior_02",
      quarantinedBy: fixture.operator.id,
      reason: "Verify post-quarantine withholding across latest multi-run timeline selection.",
      lockLevel: "workflow"
    });

    fixture.advanceClock(360_000);
    const rbWireBodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      rbWireBodies.push(typeof init?.body === "string" ? init.body : "");
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              reportPacketId: "packet_multi_prior_01",
              outlineRefs: ["section_summary"],
              draftSectionRefs: ["section_summary"],
              citationMapRefs: ["citation_map_01"],
              includedEvidenceIds: ["ev_foia_01", "ev_foia_03"],
              excludedEvidenceIds: [],
              governancePolicyRefs: ["policy_default"],
              sensitiveOptInRequirements: [],
              legalReviewFlags: [],
              exportPublicationApprovalRefs: ["approval_export_01"],
              packetSummary: "Report assembled deterministically from the latest valid timeline and contradiction runs.",
              passageCitations: []
            })
          }
        }],
        usage: { prompt_tokens: 260, completion_tokens: 90 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_multi_prior", "Report after multiple timelines and contradictions");
    const rbRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_multi_prior/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_multi_prior",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(rbRes?.status, rbRes?.body).toBe(200);
    expect(rbWireBodies).toHaveLength(1);
    expect(rbWireBodies[0]).toContain("LATEST_TIMELINE_SECOND_RUN_MARKER");
    expect(rbWireBodies[0]).not.toContain("STALE_TIMELINE_FIRST_RUN_MARKER");
    expect(rbWireBodies[0]).not.toContain("POST_QUARANTINE_TIMELINE_WITHHELD_MARKER");
    expect(rbWireBodies[0]).not.toContain("FOREIGN_INVESTIGATION_TIMELINE_MARKER");
    expect(rbWireBodies[0]).toContain("LATEST_CONTRADICTION_SECOND_RUN_MARKER");
    expect(rbWireBodies[0]).not.toContain("STALE_CONTRADICTION_FIRST_RUN_MARKER");

    fixture.advanceClock(360_000);
    const rbInvBWireBodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      rbInvBWireBodies.push(typeof init?.body === "string" ? init.body : "");
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              reportPacketId: "packet_inv_b_01",
              outlineRefs: ["section_summary"],
              draftSectionRefs: ["section_summary"],
              citationMapRefs: ["citation_map_01"],
              includedEvidenceIds: ["ev_foia_01"],
              excludedEvidenceIds: ["ev_foia_03"],
              governancePolicyRefs: ["policy_default"],
              sensitiveOptInRequirements: [],
              legalReviewFlags: [],
              exportPublicationApprovalRefs: ["approval_export_01"],
              packetSummary: "Report scoped to inv_isolated_B must not pull inv_isolated_A timelines.",
              passageCitations: []
            })
          }
        }],
        usage: { prompt_tokens: 240, completion_tokens: 80 }
      }), { status: 200 });
    }));
    await fixture.createTask("task_rb_inv_b", "Report scoped to isolated investigation B");
    const rbInvB = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_inv_b/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_inv_b",
          runType: "report-builder",
          investigationId: "inv_isolated_B",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(rbInvB?.status, rbInvB?.body).toBe(200);
    expect(rbInvBWireBodies).toHaveLength(1);
    expect(rbInvBWireBodies[0]).not.toContain("FOREIGN_INVESTIGATION_TIMELINE_MARKER");
  }, 25_000);

  it("executes a bounded 1-turn audited repair loop for report-builder on scope/governance verification mismatch and non-canonical refs without leaking withheld evidence", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-rb-scope-repair-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 6, includeWithheldDocs: true });
    const taskId = "task_rb_scope_repair_001";
    const runId = "run_rb_scope_repair_001";
    await fixture.createTask(taskId, "Repair report-builder scope and non-canonical governance ref");

    let fetchCount = 0;
    const wireBodies: string[] = [];
    const reqAuditsVerified: boolean[] = [];

    const firstTurnReply = {
      reportPacketId: "packet_scope_repair_01",
      outlineRefs: ["section_summary"],
      draftSectionRefs: ["section_summary"],
      citationMapRefs: ["citation_map_01"],
      includedEvidenceIds: ["ev_foia_01", "ev_quarantined_q1", "ev_out_of_scope_999"],
      excludedEvidenceIds: ["ev_foia_01", "ev_out_of_scope_888"],
      governancePolicyRefs: ["PRR-2025-01"],
      sensitiveOptInRequirements: ["Separate human approval is required before any export."],
      legalReviewFlags: ["Review county procurement contract terms before publication."],
      exportPublicationApprovalRefs: ["approval_export_01"],
      packetSummary: "Draft report packet covering procurement award PO-2025-441 and invoice batch INV-8840.",
      passageCitations: [
        {
          passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
          quote: "contract award PO-2025-441 for regional transit audit"
        }
      ]
    };

    const repairTurnReply = {
      repairs: [
        { path: "governancePolicyRefs.0", text: "policy_default" }
      ],
      includedEvidenceIds: ["ev_foia_01", "ev_foia_02"],
      excludedEvidenceIds: ["ev_foia_03"]
    };

    const modelFetch = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      fetchCount += 1;
      const bodyText = String(init?.body ?? "");
      wireBodies.push(bodyText);
      const eventsBeforeSend = await fixture.handle.ledger.readAll();
      const expectedInvocationId = fetchCount === 1
        ? `inv_${runId}_report_builder`
        : `inv_${runId}_report_builder_repair`;
      const reqEvent = eventsBeforeSend.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested" &&
        event.payload.runId === runId &&
        event.payload.invocationId === expectedInvocationId
      );
      reqAuditsVerified.push(
        reqEvent !== undefined &&
        reqEvent.payload.requestBodyHash === sha256Hex(bodyText) &&
        reqEvent.payload.requestBodySizeBytes === Buffer.byteLength(bodyText, "utf8") &&
        reqEvent.payload.safetyClass === "policy-authorized"
      );
      fixture.advanceClock(2_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify(fetchCount === 1 ? firstTurnReply : repairTurnReply)
          }
        }],
        usage: { prompt_tokens: 420, completion_tokens: 140 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${taskId}/sourced-investigation`,
        body: JSON.stringify({
          runId,
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });

    expect(response?.status, response?.body).toBe(200);
    expect(fetchCount).toBe(2);
    expect(reqAuditsVerified).toEqual([true, true]);
    for (const wireText of wireBodies) {
      for (const sentinel of fixture.leakedSentinels) {
        expect(wireText).not.toContain(sentinel);
      }
    }
    expect(wireBodies[1]!.split("Repair turn:")[1]).not.toContain("ev_quarantined_q1");
    expect(wireBodies[1]!.split("Repair turn:")[1]).not.toContain("ev_cred_q4");

    const body = JSON.parse(response!.body) as {
      recorded: {
        handoff: {
          status: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[];
        };
      };
      cockpit: {
        selectedRun?: { runId: string; handoff?: { status: string } };
      };
    };
    expect(body.recorded.handoff.status).toBe("ready-for-review");
    expect(body.cockpit.selectedRun?.runId).toBe(runId);
    expect(body.cockpit.selectedRun?.handoff?.status).toBe("ready-for-review");
    const packetRef = body.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "report-outline");
    expect(packetRef).toBeDefined();
    const packet = await readManifestArtifact(fixture.handle, packetRef!.artifactHash) as LocalReportPacket;
    const summaryRiskNote = packet.riskNotes.find((note) =>
      note.summary.includes("procurement award PO-2025-441")
    );
    expect(summaryRiskNote?.sourceRefs).toEqual(["ev_foia_01", "ev_foia_02"]);
    expect(packet.passageCitations?.map((item) => item.evidenceId)).toEqual(["ev_foia_01"]);
    expect(packet.publicSafePreview.includedEvidence.map((item) => item.evidenceRef)).not.toContain("ev_quarantined_q1");
    expect(packet.excludedEvidenceList.map((item) => item.evidenceRef)).toContain("ev_quarantined_q1");
  }, 20_000);

  it("fails report-builder closed after one repair turn when scope mismatch persists and fails closed with zero repair turns on secret-unsafe text", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-rb-fail-closed-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 4, includeWithheldDocs: true });

    let persistentFetchCount = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      persistentFetchCount += 1;
      fixture.advanceClock(1_000);
      const reply = persistentFetchCount === 1
        ? {
            reportPacketId: "packet_persistent_mismatch",
            outlineRefs: ["section_summary"],
            draftSectionRefs: ["section_summary"],
            citationMapRefs: ["citation_map_01"],
            includedEvidenceIds: ["ev_quarantined_q1"],
            excludedEvidenceIds: [],
            governancePolicyRefs: ["policy_default"],
            sensitiveOptInRequirements: [],
            legalReviewFlags: [],
            exportPublicationApprovalRefs: ["approval_export_01"],
            packetSummary: "Attempt to include quarantined record.",
            passageCitations: []
          }
        : {
            repairs: [],
            includedEvidenceIds: ["ev_quarantined_q1"],
            excludedEvidenceIds: []
          };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 200, completion_tokens: 60 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_persist_mismatch", "Fail closed after one repair turn");
    const persistRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_persist_mismatch/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_persist_mismatch",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(persistRes?.status, persistRes?.body).toBe(409);
    expect(persistentFetchCount).toBe(2);
    expect(JSON.parse(persistRes!.body)).toMatchObject({
      diagnostic: {
        category: "model-output-invalid",
        message: expect.stringMatching(/after one repair turn/i)
      }
    });
    const eventsAfterPersist = await fixture.handle.ledger.readAll();
    expect(buildAgentProjection(eventsAfterPersist).tasks.get("task_rb_persist_mismatch")?.status).toBe("failed");
    expect(eventsAfterPersist.some((event) =>
      event.type === "agent.specialist-handoff.recorded" && event.payload.runId === "run_rb_persist_mismatch"
    )).toBe(false);

    fixture.advanceClock(360_000);
    let secretFetchCount = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      secretFetchCount += 1;
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              reportPacketId: "packet_unsafe_text",
              outlineRefs: ["section_summary"],
              draftSectionRefs: ["section_summary"],
              citationMapRefs: ["citation_map_01"],
              includedEvidenceIds: ["ev_foia_01"],
              excludedEvidenceIds: [],
              governancePolicyRefs: ["policy_default"],
              sensitiveOptInRequirements: [],
              legalReviewFlags: [],
              exportPublicationApprovalRefs: ["approval_export_01"],
              packetSummary: "Summary mentioning CESTUS_SYNTHETIC_API_KEY env var.",
              passageCitations: []
            })
          }
        }],
        usage: { prompt_tokens: 200, completion_tokens: 60 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_unsafe_text", "Fail closed with zero repair turns on unsafe output text");
    const unsafeRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_unsafe_text/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_unsafe_text",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(unsafeRes?.status, unsafeRes?.body).toBe(409);
    expect(secretFetchCount).toBe(1);
    expect(["model-output-invalid", "provider-unavailable"]).toContain(
      JSON.parse(unsafeRes!.body).diagnostic.category
    );
    const eventsAfterUnsafe = await fixture.handle.ledger.readAll();
    expect(buildAgentProjection(eventsAfterUnsafe).tasks.get("task_rb_unsafe_text")?.status).toBe("failed");
    expect(eventsAfterUnsafe.some((event) =>
      event.type === "agent.specialist-handoff.recorded" && event.payload.runId === "run_rb_unsafe_text"
    )).toBe(false);
  }, 20_000);

  it("repairs malformed report evidence IDs via the bounded repair turn without echoing invalid strings and fails closed if repair drops a valid cited source", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-rb-malformed-id-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 4, includeWithheldDocs: true });

    let malformedFetchCount = 0;
    const malformedWires: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: string }) => {
      malformedFetchCount += 1;
      malformedWires.push(String(init?.body ?? ""));
      fixture.advanceClock(1_000);
      const reply = malformedFetchCount === 1
        ? {
            reportPacketId: "packet_malformed_id_01",
            outlineRefs: ["section_summary"],
            draftSectionRefs: ["section_summary"],
            citationMapRefs: ["citation_map_01"],
            includedEvidenceIds: ["procurement log label", "ev_foia_01"],
            excludedEvidenceIds: [],
            governancePolicyRefs: ["policy_default"],
            sensitiveOptInRequirements: [],
            legalReviewFlags: [],
            exportPublicationApprovalRefs: ["approval_export_01"],
            packetSummary: "Draft report packet covering procurement award PO-2025-441.",
            passageCitations: [
              {
                passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
                quote: "contract award PO-2025-441 for regional transit audit"
              }
            ]
          }
        : {
            repairs: [],
            includedEvidenceIds: ["ev_foia_01"]
          };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 240, completion_tokens: 80 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_malformed_id", "Repair malformed report evidence ID label");
    const malformedRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_malformed_id/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_malformed_id",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(malformedRes?.status, malformedRes?.body).toBe(200);
    expect(malformedFetchCount).toBe(2);
    const repairSuffix = malformedWires[1]!.split("Repair turn:")[1] ?? "";
    expect(repairSuffix).not.toContain("procurement log label");
    expect(repairSuffix).not.toContain("ev_quarantined_q1");
    expect(repairSuffix).toContain("ev_foia_01");

    fixture.advanceClock(360_000);
    let dropCitationFetchCount = 0;
    const dropCitationWires: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: string }) => {
      dropCitationFetchCount += 1;
      dropCitationWires.push(String(init?.body ?? ""));
      fixture.advanceClock(1_000);
      const reply = dropCitationFetchCount === 1
        ? {
            reportPacketId: "packet_drop_citation_01",
            outlineRefs: ["section_summary"],
            draftSectionRefs: ["section_summary"],
            citationMapRefs: ["citation_map_01"],
            includedEvidenceIds: ["ev_foia_01", "ev_foia_02", "ev_out_of_scope_999"],
            excludedEvidenceIds: [],
            governancePolicyRefs: ["policy_default"],
            sensitiveOptInRequirements: [],
            legalReviewFlags: [],
            exportPublicationApprovalRefs: ["approval_export_01"],
            packetSummary: "Draft report packet covering award PO-2025-441 and invoice batch INV-8840.",
            passageCitations: [
              {
                passageId: fixture.passageIdByEvidence.get("ev_foia_01")!,
                quote: "contract award PO-2025-441 for regional transit audit"
              }
            ]
          }
        : {
            repairs: [],
            includedEvidenceIds: ["ev_foia_02"]
          };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 240, completion_tokens: 80 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_drop_cited", "Fail closed when repair drops a verified cited source");
    const dropRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_drop_cited/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_drop_cited",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(dropRes?.status, dropRes?.body).toBe(409);
    expect(dropCitationFetchCount).toBe(2);
    const dropRepairSuffix = dropCitationWires[1]!.split("Repair turn:")[1] ?? "";
    expect(dropRepairSuffix).toContain("cited valid IDs to preserve");
    expect(dropRepairSuffix).toContain("ev_foia_01");
    expect(dropRepairSuffix).not.toContain("ev_out_of_scope_999");
    expect(JSON.parse(dropRes!.body)).toMatchObject({
      diagnostic: {
        category: "model-output-invalid",
        message: expect.stringMatching(/after one repair turn/i)
      }
    });
  }, 20_000);

  it("accepts 19 grounded report-builder passageCitations directly, repairs >32 passageCitations via 1 audited turn, and fails closed on persistent >32, ungrounded/withheld citations, or secret-unsafe text", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-rb-citations-cap-key");
    const fixture = await createFoiaCorpusFixture({ docCount: 19, includeWithheldDocs: true });

    const nonWithheldIds = fixture.selectedEvidenceIds.filter((id) => id.startsWith("ev_foia_"));
    expect(nonWithheldIds.length).toBeGreaterThanOrEqual(19);
    const quoteForDocIndex = (docNumber: number) =>
      docNumber === 1
        ? "contract award PO-2025-441 for regional transit audit"
        : docNumber === 2
          ? "invoice batch INV-8840 for Harbor Logistics"
          : `FOIA release file ${docNumber} records routine procurement schedule line item ${docNumber}`;
    const grounded19 = nonWithheldIds.slice(0, 19).map((evidenceId, index) => ({
      passageId: fixture.passageIdByEvidence.get(evidenceId)!,
      quote: quoteForDocIndex(index + 1)
    }));
    const baseReply = {
      reportPacketId: "packet_cap_19_direct",
      outlineRefs: ["section_summary"],
      draftSectionRefs: ["section_summary"],
      citationMapRefs: ["citation_map_01"],
      includedEvidenceIds: nonWithheldIds.slice(0, 19),
      excludedEvidenceIds: [],
      governancePolicyRefs: ["policy_default"],
      sensitiveOptInRequirements: [],
      legalReviewFlags: [],
      exportPublicationApprovalRefs: ["approval_export_01"],
      packetSummary: "Draft report packet covering 19 procurement records."
    };

    let directFetchCount = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      directFetchCount += 1;
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify({ ...baseReply, passageCitations: grounded19 }) } }],
        usage: { prompt_tokens: 400, completion_tokens: 200 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_19_citations", "Accept 19 grounded citations directly");
    const directRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_19_citations/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_19_citations",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(directRes?.status, directRes?.body).toBe(200);
    expect(directFetchCount).toBe(1);
    const directBody = JSON.parse(directRes!.body) as {
      recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
    };
    const directPacketRef = directBody.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "report-outline")!;
    const directPacket = await readManifestArtifact(fixture.handle, directPacketRef.artifactHash) as LocalReportPacket;
    expect(directPacket.passageCitations).toHaveLength(19);
    expect(directPacket.citationAudit?.droppedCitationCount).toBe(0);

    fixture.advanceClock(360_000);
    const oversized35 = Array.from({ length: 35 }, (_, index) => {
      const docIndex = index % 19;
      const evidenceId = nonWithheldIds[docIndex]!;
      return {
        passageId: fixture.passageIdByEvidence.get(evidenceId)!,
        quote: index < 19
          ? quoteForDocIndex(docIndex + 1)
          : docIndex === 0
            ? "regional transit audit"
            : docIndex === 1
              ? "Harbor Logistics"
              : "municipal archive batch 2025"
      };
    });
    let repairFetchCount = 0;
    const repairWireBodies: string[] = [];
    const repairAuditsVerified: boolean[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: string }) => {
      repairFetchCount += 1;
      const bodyText = String(init?.body ?? "");
      repairWireBodies.push(bodyText);
      const eventsBeforeSend = await fixture.handle.ledger.readAll();
      const expectedInvocationId = repairFetchCount === 1
        ? "inv_run_rb_35_repair_report_builder"
        : "inv_run_rb_35_repair_report_builder_repair";
      const reqEvent = eventsBeforeSend.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested" &&
        event.payload.runId === "run_rb_35_repair" &&
        event.payload.invocationId === expectedInvocationId
      );
      repairAuditsVerified.push(
        reqEvent !== undefined &&
        reqEvent.payload.requestBodyHash === sha256Hex(bodyText) &&
        reqEvent.payload.requestBodySizeBytes === Buffer.byteLength(bodyText, "utf8") &&
        reqEvent.payload.safetyClass === "policy-authorized"
      );
      fixture.advanceClock(1_000);
      const reply = repairFetchCount === 1
        ? { ...baseReply, reportPacketId: "packet_cap_35_repair", passageCitations: oversized35 }
        : {
            repairs: [],
            passageCitations: [
              ...grounded19,
              { passageId: fixture.passageIdByEvidence.get(nonWithheldIds[0]!)!, quote: "fabricated ungrounded quote not in passage" },
              { passageId: "passage:ev_quarantined_q1:ext_q1:0", quote: "quarantined excerpt" }
            ]
          };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 420, completion_tokens: 180 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_35_repair", "Repair >32 passageCitations via 1 audited turn");
    const repairRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_35_repair/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_35_repair",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(repairRes?.status, repairRes?.body).toBe(200);
    expect(repairFetchCount).toBe(2);
    expect(repairAuditsVerified).toEqual([true, true]);
    const repairSuffix = repairWireBodies[1]!.split("Repair turn:")[1] ?? "";
    expect(repairSuffix).toContain("emitted 35 passageCitations; maximum allowed is 32");
    expect(repairSuffix).not.toContain("ev_quarantined_q1");
    expect(repairSuffix).not.toContain("ev_cred_q4");
    const repairBody = JSON.parse(repairRes!.body) as {
      recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } };
    };
    const repairPacketRef = repairBody.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "report-outline")!;
    const repairPacket = await readManifestArtifact(fixture.handle, repairPacketRef.artifactHash) as LocalReportPacket;
    expect(repairPacket.passageCitations).toHaveLength(19);
    expect(repairPacket.passageCitations?.every((item) => item.evidenceId !== "ev_quarantined_q1")).toBe(true);
    expect(repairPacket.citationAudit?.droppedCitationCount).toBe(2);

    fixture.advanceClock(360_000);
    let persistentOverCapCount = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      persistentOverCapCount += 1;
      fixture.advanceClock(1_000);
      const reply = persistentOverCapCount === 1
        ? { ...baseReply, reportPacketId: "packet_cap_35_still_big", passageCitations: oversized35 }
        : { repairs: [], passageCitations: oversized35 };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 300, completion_tokens: 150 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_35_persist", "Fail closed when >32 passageCitations persists");
    const persistRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_35_persist/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_35_persist",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(persistRes?.status, persistRes?.body).toBe(409);
    expect(persistentOverCapCount).toBe(2);

    fixture.advanceClock(360_000);
    let secretOverCapCount = 0;
    const secretOversized = [
      ...oversized35.slice(0, 34),
      {
        passageId: fixture.passageIdByEvidence.get(nonWithheldIds[0]!)!,
        quote: "Excerpt referencing CESTUS_SYNTHETIC_API_KEY env var."
      }
    ];
    vi.stubGlobal("fetch", vi.fn(async () => {
      secretOverCapCount += 1;
      fixture.advanceClock(1_000);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify({ ...baseReply, reportPacketId: "packet_cap_35_secret", passageCitations: secretOversized }) } }],
        usage: { prompt_tokens: 300, completion_tokens: 150 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_35_unsafe", "Fail closed with zero repair turns on unsafe >32 citations");
    const unsafeRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_35_unsafe/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_35_unsafe",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(unsafeRes?.status, unsafeRes?.body).toBe(409);
    expect(secretOverCapCount).toBe(1);

    fixture.advanceClock(360_000);
    let jointDropCount = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      jointDropCount += 1;
      fixture.advanceClock(1_000);
      const reply = jointDropCount === 1
        ? {
            ...baseReply,
            reportPacketId: "packet_joint_drop_01",
            includedEvidenceIds: [...nonWithheldIds.slice(0, 19), "ev_out_of_scope_999"],
            passageCitations: oversized35
          }
        : {
            repairs: [],
            includedEvidenceIds: nonWithheldIds.slice(1, 19),
            passageCitations: grounded19.slice(1)
          };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 300, completion_tokens: 150 }
      }), { status: 200 });
    }));

    await fixture.createTask("task_rb_joint_drop", "Fail closed when joint repair drops cited included source");
    const jointDropRes = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: "/api/agent/tasks/task_rb_joint_drop/sourced-investigation",
        body: JSON.stringify({
          runId: "run_rb_joint_drop",
          runType: "report-builder",
          evidenceIds: fixture.selectedEvidenceIds
        })
      },
      handle: fixture.handle,
      actor: fixture.operator,
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(jointDropRes?.status, jointDropRes?.body).toBe(409);
    expect(jointDropCount).toBe(2);
  }, 30_000);
});
