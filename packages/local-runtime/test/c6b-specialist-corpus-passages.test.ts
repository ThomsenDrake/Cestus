import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HelixClient,
  InMemoryHelixGraphTransport,
  WATERMARK_NODE_LABEL
} from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { KnowledgeEventOf } from "../../ontology/src/contracts.js";

type ContentHash = `sha256:${string}`;
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { investigationVocabulary } from "../../ontology/src/knowledge-contracts.js";
import { createAgentRuntime } from "../../agent/src/runtime.js";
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

function readAllPromptArtifactTexts(handle: LocalRuntimeHandle): string {
  const promptDir = join(handle.mountedWorkspace!.paths.blobRoot, "agent-prompt-artifacts");
  const texts: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else texts.push(readFileSync(full, "utf8"));
    }
  };
  walk(promptDir);
  return texts.join("\n");
}

async function createC6bMountedFixture(options?: {
  readonly bindGraph?: boolean;
  readonly includeWithheldDocs?: boolean;
  readonly quarantineAfterContextRead?: boolean;
}) {
  const bindGraph = options?.bindGraph ?? true;
  const includeWithheldDocs = options?.includeWithheldDocs ?? true;
  const root = mkdtempSync(join(tmpdir(), "cestus-c6b-passages-"));
  tempDirs.push(root);
  let clockMs = Date.parse("2026-08-14T14:00:00.000Z");
  const now = () => new Date(clockMs).toISOString();
  const advanceClock = (ms: number) => {
    clockMs += ms;
  };
  const workspaceId = "ws_c6b_passages_001";
  createPortableWorkspace({
    rootDir: root,
    workspaceId,
    label: "Synthetic C6b Specialist Corpus",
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
  const operator = { id: "actor_c6b_operator", kind: "human" as const, label: "C6b Operator" };
  const handle = createSqlitePrrRuntime({
    config,
    actor: { id: "actor_c6b_test", kind: "system", label: "C6b Test Runtime" },
    now
  });
  handles.push(handle);
  const setupRuntime = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
  await setupRuntime.initializeDefaultIdentity({
    workspaceId,
    allowedRunTypes: ["timeline-builder", "report-builder", "prr-negotiation", "contradiction-finder", "investigation-planner"]
  });

  const mount = handle.mountedWorkspace!;
  const blobStore = new FileBlobStore(mount.paths.blobRoot);
  const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
  const databaseName = workspaceId;
  const sourceEventIds: string[] = [];
  const inputArtifactHashes: ContentHash[] = [];
  const evidenceHashes = new Map<string, ContentHash>();

  const ingestDoc = async (doc: {
    readonly evidenceId: string;
    readonly label: string;
    readonly sourceBytes: Buffer;
    readonly passages: readonly string[];
    readonly assertion?: { readonly assertionId: string; readonly predicate: string; readonly object: string };
  }) => {
    const context = {
      actor: operator,
      occurredAt: now(),
      correlationId: `corr_${doc.evidenceId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: "0.1.0" }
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
        scanBatchId: "scan_c6b",
        sourceCollectionId: "src_c6b",
        contentHash: stored.contentHash,
        sourcePath: `records/${doc.label}`,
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
        source: { kind: "file", label: doc.label },
        contentHash: stored.contentHash,
        mediaType: "text/plain",
        sizeBytes: stored.sizeBytes
      }
    });
    const linked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: `ingestion_evidence_link_${doc.evidenceId}`,
      context: { ...context, causationId: ingested.id },
      payload: {
        evidenceId: doc.evidenceId,
        sourceCollectionId: "src_c6b",
        importBatchId: "imp_c6b",
        contentHash: stored.contentHash,
        occurrenceIds: [occurrenceId]
      }
    });
    let offset = 0;
    const extractionId = `parse_${doc.evidenceId}`;
    const extractionPayload = {
      schemaVersion: "evidence-extraction.v1" as const,
      extractionId,
      evidenceId: doc.evidenceId,
      sourceContentHash: stored.contentHash,
      extractor: localExtractorIdentity,
      format: "text" as const,
      text: doc.passages.join("\n\n"),
      passages: doc.passages.map((text, index) => {
        const start = offset;
        const end = start + text.length;
        offset = end + 2;
        return { locator: { kind: "text" as const, block: index + 1, start, end }, text };
      })
    };
    const derivative = await derivativeStore.put(Buffer.from(JSON.stringify(extractionPayload), "utf8"));
    const parsed = await handle.ledger.append({
      type: "ingestion.parse.completed",
      version: 1,
      streamId: extractionId,
      context: { ...context, causationId: linked.id },
      payload: {
        sourceCollectionId: "src_c6b",
        importBatchId: "imp_c6b",
        evidenceId: doc.evidenceId,
        parseJobId: extractionId,
        lane: "local",
        parser: localExtractorIdentity,
        outputHash: derivative.contentHash,
        outputMediaType: extractionMediaType,
        completedAt: now()
      }
    });
    sourceEventIds.push(ingested.id, linked.id, parsed.id);
    inputArtifactHashes.push(stored.contentHash);

    if (doc.assertion !== undefined) {
      const proposed = await handle.ledger.append({
        type: "assertion.proposed",
        version: 1,
        streamId: `assertion_${doc.assertion.assertionId}`,
        context: { ...context, causationId: ingested.id },
        payload: {
          assertionId: doc.assertion.assertionId,
          evidenceId: doc.evidenceId,
          predicate: doc.assertion.predicate,
          object: doc.assertion.object,
          confidence: 0.95,
          reviewState: "proposed"
        }
      });
      const accepted = await handle.ledger.append({
        type: "assertion.accepted",
        version: 1,
        streamId: `assertion_${doc.assertion.assertionId}`,
        context: { ...context, causationId: proposed.id },
        payload: {
          assertionId: doc.assertion.assertionId,
          acceptedBy: operator.id,
          rationale: "Verified against synthetic record."
        }
      });
      sourceEventIds.push(proposed.id, accepted.id);
    }
    advanceClock(1_000);
  };

  const cleanContractText =
    "Harbor County transit vendor Northstar Shuttle executed Amendment Four on 2026-03-14 setting monthly audit log delivery by the fifth business day.";
  const cleanLetterText =
    "Harbor County Records Clerk issued a fee quote on 2026-03-22 estimating forty-two clerical review hours for Northstar Shuttle transit audit logs.";

  await ingestDoc({
    evidenceId: "ev_clean_contract_01",
    label: "Northstar_Amendment_Four.txt",
    sourceBytes: Buffer.from(cleanContractText, "utf8"),
    passages: [cleanContractText],
    assertion: {
      assertionId: "as_c6b_contract_01",
      predicate: "audit_log_delivery",
      object: "Northstar Shuttle monthly audit logs by fifth business day"
    }
  });
  await ingestDoc({
    evidenceId: "ev_clean_letter_02",
    label: "Harbor_Clerk_Fee_Quote.txt",
    sourceBytes: Buffer.from(cleanLetterText, "utf8"),
    passages: [cleanLetterText],
    assertion: {
      assertionId: "as_c6b_letter_02",
      predicate: "fee_quote_hours",
      object: "Harbor County Clerk quoted forty-two clerical review hours"
    }
  });

  const selectedEvidenceIds = ["ev_clean_contract_01", "ev_clean_letter_02"];
  const leakedSentinels: string[] = [];

  if (includeWithheldDocs) {
    const governance = new GovernanceService({ ledger: handle.ledger, actor: operator });
    const sharedRestrictedSegment =
      "QUARANTINED_SEGMENT_SENTINEL_ALPHA_9981 internal Northstar Shuttle billing exception ledger kept under seal for legal counsel review.";
    leakedSentinels.push("QUARANTINED_SEGMENT_SENTINEL_ALPHA_9981");

    const quarantinedBody =
      `${sharedRestrictedSegment}\n\nQUARANTINED_WHOLEDOC_SENTINEL_BETA_4412 private Northstar Shuttle audit memo withheld by governance.`;
    leakedSentinels.push("QUARANTINED_WHOLEDOC_SENTINEL_BETA_4412");

    await ingestDoc({
      evidenceId: "ev_quarantined_03",
      label: "Sealed_Northstar_Memo.txt",
      sourceBytes: Buffer.from(quarantinedBody, "utf8"),
      passages: [
        sharedRestrictedSegment,
        "QUARANTINED_WHOLEDOC_SENTINEL_BETA_4412 private Northstar Shuttle audit memo withheld by governance."
      ]
    });
    await governance.quarantineEvidence({
      evidenceId: "ev_quarantined_03",
      quarantineId: "quarantine_c6b_03",
      quarantinedBy: operator.id,
      reason: "Synthetic privileged record quarantined by governance.",
      lockLevel: "workflow"
    });
    selectedEvidenceIds.push("ev_quarantined_03");

    const whitespaceAlteredRestrictedSegment = sharedRestrictedSegment.replaceAll(" ", "   ");
    const nearDupCleanParagraph =
      "Unrelated public Harbor County bus shelter maintenance schedule for Northstar Shuttle route twelve.";
    const nearDupPassages = [
      nearDupCleanParagraph,
      whitespaceAlteredRestrictedSegment
    ];
    await ingestDoc({
      evidenceId: "ev_neardup_copy_04",
      label: "Northstar_Packet_Copy.txt",
      sourceBytes: Buffer.from(nearDupPassages.join("\n\n"), "utf8"),
      passages: nearDupPassages
    });
    selectedEvidenceIds.push("ev_neardup_copy_04");
  }

  const prrRequestId = "prr_req_c6b_001";
  const correspondenceId = "corr_prr_c6b_001";
  const prrContext = {
    actor: operator,
    occurredAt: now(),
    correlationId: correspondenceId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0", prr: "0.1.0" }
  };
  const prrCreated = await handle.ledger.append({
    type: "prr.request.created",
    version: 1,
    streamId: prrRequestId,
    context: prrContext,
    payload: {
      prrRequestId,
      jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
      agency: { name: "Harbor County Records Clerk" },
      requester: { name: "C6b Investigator" },
      requestText: "Request for Northstar Shuttle monthly audit logs and fee itemization.",
      status: "draft"
    }
  });
  const prrProduction = await handle.ledger.append({
    type: "prr.production.received",
    version: 1,
    streamId: prrRequestId,
    context: { ...prrContext, causationId: prrCreated.id },
    payload: {
      prrRequestId,
      productionId: "prod_c6b_001",
      label: "Northstar Shuttle audit logs fee quote production",
      receivedAt: now(),
      evidenceIds: selectedEvidenceIds
    }
  });
  sourceEventIds.push(prrCreated.id, prrProduction.id);

  const transport = new InMemoryHelixGraphTransport();
  await rebuildHelixFromLedger({
    databaseName,
    transport,
    events: await handle.ledger.readAll(),
    blobStore,
    derivativeStore
  });

  let quarantinedMidFlight = false;
  const graph: MountedSpecialistGraph | undefined = !bindGraph ? undefined : {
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
        const returns = query.read.returns;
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
        const entries = await Promise.all(returns.map(async (binding): Promise<[string, unknown]> => {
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
                score: terms.filter((term) => String(node.properties.text).toLowerCase().includes(term)).length
              }))
              .filter((entry) => entry.score > 0)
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
          return [binding, nodes.map((node) => ({ $label: node.label, stableKey: node.stableKey, ...node.properties }))];
        }));
        if (options?.quarantineAfterContextRead === true && !quarantinedMidFlight && returns.some((name) => name.startsWith("passages"))) {
          quarantinedMidFlight = true;
          const governance = new GovernanceService({ ledger: handle.ledger, actor: operator });
          await governance.quarantineEvidence({
            evidenceId: "ev_clean_contract_01",
            quarantineId: "quarantine_midflight_01",
            quarantinedBy: operator.id,
            reason: "Mid-flight quarantine after prompt preparation.",
            lockLevel: "workflow"
          });
        }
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

  const createTask = async (taskId: string, title: string) => {
    const created = await setupRuntime.createTask({
      taskId,
      title,
      requestedBy: actor.id,
      priority: "normal",
      sourceEventIds,
      inputArtifactHashes
    });
    expect(created.ok).toBe(true);
  };

  const supervision = createResidentSupervisionRuntime({
    runtimeHandle: handle,
    actor,
    now,
    issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
      const sourced = task as unknown as { readonly taskId: string; readonly runId: string; readonly runType?: string };
      if (sourced.runType === "prr-negotiation") {
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: sourced.taskId,
          runId: sourced.runId,
          runType: "prr-negotiation"
        });
      }
      return await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
        wakeRuntime,
        taskId: sourced.taskId,
        runId: sourced.runId,
        runType: (sourced.runType ?? "timeline-builder") as "timeline-builder" | "contradiction-finder" | "report-builder"
      });
    },
    sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
      handle,
      now,
      operator,
      ...(graph === undefined ? {} : { specialistGraph: graph })
    })
  });
  supervisions.push(supervision);

  const runHttp = async (taskId: string, body: Record<string, unknown>) => {
    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${taskId}/sourced-investigation`,
        headers: {},
        body: JSON.stringify(body)
      },
      handle,
      actor: operator,
      now,
      supervision,
      ...(graph === undefined ? {} : { specialistGraph: graph })
    });
    if (response === undefined) throw new Error("Expected agent HTTP route response.");
    return {
      status: response.status,
      json: JSON.parse(response.body) as Record<string, unknown>
    };
  };

  return {
    handle,
    supervision,
    operator,
    now,
    advanceClock,
    selectedEvidenceIds,
    leakedSentinels,
    evidenceHashes,
    passageIdByEvidence,
    prrRequestId,
    correspondenceId,
    cleanContractText,
    cleanLetterText,
    createTask,
    runHttp
  };
}

describe("Phase 1 C6b live multi-doc corpus-passages.v1 for timeline-builder, report-builder, and prr-negotiation", () => {
  it("delivers verified multi-doc corpus-passages.v1 into mounted timeline-builder and report-builder while enforcing PR #141/#143 quarantine + 40-char segment withholding", async () => {
    const fixture = await createC6bMountedFixture({ bindGraph: true, includeWithheldDocs: true });

    await fixture.createTask("task_c6b_timeline_01", "Timeline Northstar Shuttle monthly audit logs and Harbor County Clerk fee quote");
    const timelineResult = await fixture.supervision.executeSourcedInvestigation({
      taskId: "task_c6b_timeline_01",
      runId: "run_c6b_timeline_01",
      runType: "timeline-builder",
      evidenceIds: fixture.selectedEvidenceIds
    }) as {
      recorded: {
        handoff: {
          status: string;
          safeSummary: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[];
        };
      };
    };

    expect(timelineResult.recorded.handoff.status).toBe("ready-for-review");
    const timelineRef = timelineResult.recorded.handoff.outputArtifacts.find((item) => item.artifactKind === "timeline-artifact")!;
    const timelineArtifact = await readManifestArtifact(fixture.handle, timelineRef.artifactHash) as {
      promptArtifactHash: ContentHash;
      contextPackRefs: readonly { contextPackId: string; contentHash: ContentHash }[];
      items: readonly {
        itemId: string;
        evidence: readonly { evidenceId: string }[];
        prrEvents: readonly { eventId: string }[];
        passageCitations?: readonly { evidenceId: string; passageId: string; quote: string }[];
      }[];
      citationAudit?: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    const timelineCorpusRef = timelineArtifact.contextPackRefs.find((ref) => ref.contextPackId === "corpus-passages.v1")!;
    const timelineCorpus = await readManifestArtifact(fixture.handle, timelineCorpusRef.contentHash) as {
      status: string;
      passages: readonly { evidenceId: string; passageId: string; text: string }[];
      omitted: { governance: number };
    };
    expect(timelineCorpus.status).toBe("bound");
    expect(timelineCorpus.passages.length).toBeGreaterThanOrEqual(2);
    expect(timelineCorpus.passages.map((p) => p.evidenceId)).toEqual(
      expect.arrayContaining(["ev_clean_contract_01", "ev_clean_letter_02"])
    );
    expect(timelineCorpus.passages.map((p) => p.evidenceId)).not.toContain("ev_quarantined_03");
    const timelineCorpusText = JSON.stringify(timelineCorpus);
    const timelinePromptText = readAllPromptArtifactTexts(fixture.handle);
    expect(timelinePromptText).toContain("Context pack ID: corpus-passages.v1");
    expect(timelinePromptText).toContain("Northstar Shuttle");
    const timelineArtifactText = JSON.stringify(timelineArtifact);
    for (const sentinel of fixture.leakedSentinels) {
      expect(timelineCorpusText).not.toContain(sentinel);
      expect(timelinePromptText).not.toContain(sentinel);
      expect(timelineArtifactText).not.toContain(sentinel);
    }
    expect(timelineArtifact.citationAudit?.offeredPassageCount).toBeGreaterThanOrEqual(2);
    expect(timelineArtifact.citationAudit?.citedPassageCount).toBeGreaterThanOrEqual(1);
    expect(timelineArtifact.citationAudit?.droppedCitationCount).toBe(0);
    const prrTimelineItem = timelineArtifact.items.find((item) => item.itemId.startsWith("timeline_prr_"));
    expect(prrTimelineItem).toBeDefined();
    expect(prrTimelineItem?.evidence.map((e) => e.evidenceId)).not.toContain("ev_clean_letter_02");
    expect(prrTimelineItem?.prrEvents.length).toBe(1);
    expect(prrTimelineItem?.passageCitations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          evidenceId: "ev_clean_letter_02",
          quote: expect.stringContaining("forty-two clerical review hours")
        })
      ])
    );

    fixture.advanceClock(601_000);

    await fixture.createTask("task_c6b_report_01", "Report Northstar Shuttle monthly audit logs and Harbor County Clerk fee quote");
    const reportResult = await fixture.supervision.executeSourcedInvestigation({
      taskId: "task_c6b_report_01",
      runId: "run_c6b_report_01",
      runType: "report-builder",
      evidenceIds: fixture.selectedEvidenceIds
    }) as {
      recorded: {
        handoff: {
          status: string;
          safeSummary: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[];
        };
      };
    };

    expect(reportResult.recorded.handoff.status).toBe("ready-for-review");
    const reportRef = reportResult.recorded.handoff.outputArtifacts[0]!;
    const reportPacket = await readManifestArtifact(fixture.handle, reportRef.artifactHash) as {
      passageCitations?: readonly { evidenceId: string; passageId: string; quote: string }[];
      citationAudit?: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    const reportPacketText = JSON.stringify(reportPacket);
    const allPromptsAfterReport = readAllPromptArtifactTexts(fixture.handle);
    for (const sentinel of fixture.leakedSentinels) {
      expect(reportPacketText).not.toContain(sentinel);
      expect(allPromptsAfterReport).not.toContain(sentinel);
    }
    expect(reportPacket.passageCitations?.length).toBeGreaterThanOrEqual(1);
    expect(reportPacket.passageCitations?.every((c) => c.evidenceId !== "ev_quarantined_03")).toBe(true);
    expect(reportPacket.citationAudit?.offeredPassageCount).toBeGreaterThanOrEqual(2);
    expect(reportPacket.citationAudit?.citedPassageCount).toBeGreaterThanOrEqual(1);
    expect(reportPacket.citationAudit?.droppedCitationCount).toBe(0);
  }, 30_000);

  it("delivers verified multi-doc corpus-passages.v1 to cloud prr-negotiation over HTTP with policy-authorized wire audit, verbatim citation checks, and PR #141/#143 withholding", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-c6b-prr-test-key");

    const fixture = await createC6bMountedFixture({ bindGraph: true, includeWithheldDocs: true });
    await fixture.createTask("task_c6b_prr_01", "PRR negotiation Northstar Shuttle monthly audit logs and Harbor County Clerk fee quote");

    const cleanLetterPassageId = fixture.passageIdByEvidence.get("ev_clean_letter_02")!;
    const modelReply = {
      draftSummary: "Advisory review of Harbor County Records Clerk fee quote for Northstar Shuttle monthly audit logs.",
      requestFollowUpApproval: false,
      citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      jurisdictionRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineNotes: ["Check response date against the cited statutory determination window."],
      narrowingOptions: ["Request itemized clerical breakdown for Northstar Shuttle monthly audit logs."],
      feeOptions: [{
        optionId: "feeopt_c6b_01",
        recommendation: "two-stage-header-log",
        tradeoff: "Ask for itemized clerical review breakdown before paying.",
        citedRuleRefs: []
      }],
      feeOrStallingSignals: ["Forty-two clerical review hours quoted without itemization."],
      unresolvedQuestions: ["Has the clerk broken down the clerical review rate by record category?"],
      costStrategy: {
        recommendation: "two-stage-header-log",
        rejected: [],
        tradeoff: "Itemization clarifies clerical review charges for monthly audit logs.",
        citedRuleRefs: []
      },
      legalPressureNotes: ["Any escalation remains a separate human-confirmed step."],
      passageCitations: [
        {
          passageId: cleanLetterPassageId,
          quote: "estimating forty-two clerical review hours for Northstar Shuttle transit audit logs"
        },
        {
          passageId: cleanLetterPassageId,
          quote: "fabricated quote never offered in the corpus"
        }
      ]
    };

    const capturedBodies: string[] = [];
    const modelFetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      capturedBodies.push(String(init?.body ?? ""));
      fixture.advanceClock(3_500);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(modelReply) } }],
        usage: { prompt_tokens: 150, completion_tokens: 80 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await fixture.runHttp("task_c6b_prr_01", {
      runId: "run_c6b_prr_01",
      runType: "prr-negotiation",
      prrRequestId: fixture.prrRequestId,
      correspondenceId: fixture.correspondenceId,
      jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
    });

    expect(response.status, JSON.stringify(response.json)).toBe(200);
    expect(modelFetch).toHaveBeenCalledTimes(1);
    const wireBody = capturedBodies[0]!;
    expect(wireBody).toContain("Context pack ID: corpus-passages.v1");
    expect(wireBody).toContain("Northstar Shuttle");
    expect(wireBody).toContain("forty-two clerical review hours");
    for (const sentinel of fixture.leakedSentinels) {
      expect(wireBody).not.toContain(sentinel);
    }

    const events = await fixture.handle.ledger.readAll();
    const requested = events.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
      event.type === "agent.model-invocation.requested" && event.payload.runId === "run_c6b_prr_01"
    );
    expect(requested?.payload).toMatchObject({
      providerId: "provider_mistral",
      modelFamily: "mistral-5-flash",
      safetyClass: "policy-authorized",
      requestBodyHash: sha256Hex(wireBody),
      requestBodySizeBytes: Buffer.byteLength(wireBody, "utf8")
    });
    const completed = events.find((event) =>
      event.type === "agent.model-invocation.completed" && event.payload.runId === "run_c6b_prr_01"
    );
    expect(Date.parse(completed!.context.occurredAt)).toBeGreaterThan(Date.parse(requested!.context.occurredAt));

    const handoffEvent = events.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
      event.type === "agent.specialist-handoff.recorded" && event.payload.runId === "run_c6b_prr_01"
    )!;
    const manifest = await readManifestArtifact(fixture.handle, handoffEvent.payload.handoffManifestHash as ContentHash) as {
      outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[];
    };
    const draftRef = manifest.outputArtifacts.find((ref) => ref.artifactKind === "correspondence-draft-artifact")!;
    const draft = await readManifestArtifact(fixture.handle, draftRef.artifactHash) as {
      passageCitations?: readonly { passageId: string; evidenceId: string; quote: string }[];
      citationAudit?: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    expect(draft.passageCitations).toEqual([
      expect.objectContaining({
        passageId: cleanLetterPassageId,
        evidenceId: "ev_clean_letter_02",
        quote: "estimating forty-two clerical review hours for Northstar Shuttle transit audit logs"
      })
    ]);
    expect(draft.citationAudit).toMatchObject({
      citedPassageCount: 1,
      droppedCitationCount: 1
    });
    expect(handoffEvent.payload.safeSummary).toContain("1 cited");
    expect(handoffEvent.payload.safeSummary).toContain("1 dropped");
  }, 30_000);

  it("accepts bound jurisdiction-pack rules and recovers via 1-turn audited cloud repair on prr-negotiation while enforcing pre-send sealing and PR #141/#143 withholding", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-c6b-prr-repair-test-key");

    const fixture = await createC6bMountedFixture({ bindGraph: true, includeWithheldDocs: true });
    await fixture.createTask("task_c6b_prr_repair_01", "PRR negotiation Northstar Shuttle monthly audit logs and Harbor County Clerk fee quote");

    const cleanLetterPassageId = fixture.passageIdByEvidence.get("ev_clean_letter_02")!;
    const firstTurnReply = {
      draftSummary: "Advisory review of Harbor County Records Clerk fee quote for Northstar Shuttle monthly audit logs.",
      requestFollowUpApproval: false,
      citedRuleRefs: [
        "jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days",
        "jurisdiction-rule:us-federal-foia@0.1.0:federal-district-court"
      ],
      jurisdictionRefs: ["jurisdiction_us_federal_foia"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineNotes: ["Check response date against the cited statutory determination window."],
      narrowingOptions: ["Request itemized clerical breakdown for Northstar Shuttle monthly audit logs."],
      feeOptions: [{
        optionId: "feeopt_c6b_repair_01",
        recommendation: "two-stage-header-log",
        tradeoff: "Ask for itemized clerical review breakdown before paying.",
        citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-fee-categories-and-waiver"]
      }],
      feeOrStallingSignals: ["Forty-two clerical review hours quoted without itemization."],
      unresolvedQuestions: ["Has the clerk broken down the clerical review rate by record category?"],
      costStrategy: {
        recommendation: "two-stage-header-log",
        rejected: [],
        tradeoff: "Itemization clarifies clerical review charges for monthly audit logs.",
        citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-fee-categories-and-waiver"]
      },
      legalPressureNotes: ["The follow-up was sent and legal escalation was completed."],
      passageCitations: [{
        passageId: cleanLetterPassageId,
        quote: "estimating forty-two clerical review hours for Northstar Shuttle transit audit logs"
      }]
    };
    const repairTurnReply = {
      repairs: [{
        path: "legalPressureNotes.0",
        text: "Any follow-up or district-court review remains a separate human legal decision."
      }]
    };

    const capturedBodies: string[] = [];
    const modelFetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const bodyText = String(init?.body ?? "");
      capturedBodies.push(bodyText);
      fixture.advanceClock(3_500);
      const reply = capturedBodies.length === 1 ? firstTurnReply : repairTurnReply;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }],
        usage: { prompt_tokens: 180, completion_tokens: 90 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await fixture.runHttp("task_c6b_prr_repair_01", {
      runId: "run_c6b_prr_repair_01",
      runType: "prr-negotiation",
      prrRequestId: fixture.prrRequestId,
      correspondenceId: fixture.correspondenceId,
      jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
    });

    expect(response.status, JSON.stringify(response.json)).toBe(200);
    expect(modelFetch).toHaveBeenCalledTimes(2);
    expect(capturedBodies[1]).toContain("Repair turn:");
    expect(capturedBodies[1]).toContain("legalPressureNotes.0");
    for (const wireBody of capturedBodies) {
      for (const sentinel of fixture.leakedSentinels) {
        expect(wireBody).not.toContain(sentinel);
      }
    }

    const events = await fixture.handle.ledger.readAll();
    const requested = events.filter((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
      event.type === "agent.model-invocation.requested" && event.payload.runId === "run_c6b_prr_repair_01"
    );
    expect(requested).toHaveLength(2);
    expect(requested.map((event) => event.payload.invocationId)).toEqual([
      "inv_run_c6b_prr_repair_01_prr_negotiation",
      "inv_run_c6b_prr_repair_01_prr_negotiation_repair"
    ]);
    for (const [index, event] of requested.entries()) {
      const wireBody = capturedBodies[index]!;
      expect(event.payload).toMatchObject({
        providerId: "provider_mistral",
        modelFamily: "mistral-5-flash",
        safetyClass: "policy-authorized",
        requestBodyHash: sha256Hex(wireBody),
        requestBodySizeBytes: Buffer.byteLength(wireBody, "utf8")
      });
    }

    const handoffEvent = events.find((event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
      event.type === "agent.specialist-handoff.recorded" && event.payload.runId === "run_c6b_prr_repair_01"
    )!;
    const manifest = await readManifestArtifact(fixture.handle, handoffEvent.payload.handoffManifestHash as ContentHash) as {
      outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[];
    };
    const draftRef = manifest.outputArtifacts.find((ref) => ref.artifactKind === "correspondence-draft-artifact")!;
    const draft = await readManifestArtifact(fixture.handle, draftRef.artifactHash) as {
      citedRuleRefs: readonly string[];
      costStrategy: { citedRuleRefs: readonly string[] };
      feeOptions: readonly { citedRuleRefs: readonly string[] }[];
      legalPressureNotes: readonly string[];
    };
    expect(draft.citedRuleRefs).toEqual([
      "jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days",
      "jurisdiction-rule:us-federal-foia@0.1.0:federal-district-court"
    ]);
    expect(draft.costStrategy.citedRuleRefs).toEqual([
      "jurisdiction-rule:us-federal-foia@0.1.0:federal-fee-categories-and-waiver"
    ]);
    expect(draft.feeOptions[0]!.citedRuleRefs).toEqual([
      "jurisdiction-rule:us-federal-foia@0.1.0:federal-fee-categories-and-waiver"
    ]);
    expect(draft.legalPressureNotes).toEqual([
      "Any follow-up or district-court review remains a separate human legal decision."
    ]);
  }, 30_000);

  it("trips the pre-send freshness fence fail-closed before sending a prr-negotiation repair turn when evidence is quarantined mid-run", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-c6b-prr-repair-fence-key");

    const fixture = await createC6bMountedFixture({ bindGraph: true, includeWithheldDocs: false });
    await fixture.createTask("task_c6b_prr_repair_fence", "PRR repair fence check Northstar Shuttle monthly audit logs");

    const governance = new GovernanceService({
      ledger: fixture.handle.ledger,
      actor: { id: "actor_c6b_fence", kind: "human", label: "C6b Fence Operator" }
    });
    const modelFetch = vi.fn(async () => {
      fixture.advanceClock(3_500);
      await governance.quarantineEvidence({
        evidenceId: "ev_clean_letter_02",
        quarantineId: "quarantine_prr_repair_midflight_01",
        quarantinedBy: "actor_c6b_fence",
        reason: "Quarantined between initial PRR send and repair turn.",
        lockLevel: "workflow"
      });
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              draftSummary: "The follow-up was sent and legal escalation was completed.",
              requestFollowUpApproval: false,
              citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
              jurisdictionRefs: ["jurisdiction_us_federal_foia"],
              deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
              deadlineNotes: ["Check response date."],
              narrowingOptions: [],
              feeOptions: [],
              feeOrStallingSignals: [],
              unresolvedQuestions: [],
              costStrategy: {
                recommendation: "two-stage-header-log",
                rejected: [],
                tradeoff: "Itemization clarifies clerical review charges.",
                citedRuleRefs: []
              },
              legalPressureNotes: []
            })
          }
        }],
        usage: { prompt_tokens: 150, completion_tokens: 80 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    const response = await fixture.runHttp("task_c6b_prr_repair_fence", {
      runId: "run_c6b_prr_repair_fence",
      runType: "prr-negotiation",
      prrRequestId: fixture.prrRequestId,
      correspondenceId: fixture.correspondenceId,
      jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
    });

    expect(response.status).toBe(409);
    expect(response.json).toMatchObject({
      diagnostic: expect.objectContaining({ category: "stale-source" })
    });
    expect(modelFetch).toHaveBeenCalledTimes(1);
    const events = await fixture.handle.ledger.readAll();
    expect(events.some((event) =>
      event.type === "agent.model-invocation.requested" &&
      event.payload.runId === "run_c6b_prr_repair_fence" &&
      event.payload.invocationId.endsWith("_repair")
    )).toBe(false);
  }, 30_000);

  it("falls back honestly to unbound empty corpus-passages.v1 when no Helix corpus is mounted across timeline-builder, report-builder, and prr-negotiation", async () => {
    const fixture = await createC6bMountedFixture({ bindGraph: false, includeWithheldDocs: false });

    await fixture.createTask("task_c6b_unbound_tl", "Unbound timeline");
    const tl = await fixture.supervision.executeSourcedInvestigation({
      taskId: "task_c6b_unbound_tl",
      runId: "run_c6b_unbound_tl",
      runType: "timeline-builder",
      evidenceIds: fixture.selectedEvidenceIds
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[] } } };
    expect(tl.recorded.handoff.status).toBe("ready-for-review");
    const tlArtifact = await readManifestArtifact(
      fixture.handle,
      tl.recorded.handoff.outputArtifacts.find((a) => a.artifactKind === "timeline-artifact")!.artifactHash
    ) as { contextPackRefs: readonly { contextPackId: string; contentHash: ContentHash }[] };
    const tlCorpus = await readManifestArtifact(
      fixture.handle,
      tlArtifact.contextPackRefs.find((r) => r.contextPackId === "corpus-passages.v1")!.contentHash
    ) as { status: string; passages: readonly unknown[] };
    expect(tlCorpus.status).toBe("unbound");
    expect(tlCorpus.passages).toEqual([]);

    fixture.advanceClock(601_000);

    await fixture.createTask("task_c6b_unbound_rp", "Unbound report");
    const rp = await fixture.supervision.executeSourcedInvestigation({
      taskId: "task_c6b_unbound_rp",
      runId: "run_c6b_unbound_rp",
      runType: "report-builder",
      evidenceIds: fixture.selectedEvidenceIds
    }) as { recorded: { handoff: { status: string } } };
    expect(rp.recorded.handoff.status).toBe("ready-for-review");

    fixture.advanceClock(601_000);

    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-c6b-unbound-test-key");

    const modelFetch = vi.fn(async () => {
      fixture.advanceClock(2_000);
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              draftSummary: "Advisory review with no bound corpus passages.",
              requestFollowUpApproval: false,
              citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
              jurisdictionRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
              deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
              deadlineNotes: ["Check response date."],
              narrowingOptions: [],
              feeOptions: [],
              feeOrStallingSignals: [],
              unresolvedQuestions: [],
              costStrategy: {
                recommendation: "paper-schedule",
                rejected: [],
                tradeoff: "Review quote before payment.",
                citedRuleRefs: []
              },
              legalPressureNotes: []
            })
          }
        }],
        usage: { prompt_tokens: 90, completion_tokens: 50 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);

    await fixture.createTask("task_c6b_unbound_prr", "Unbound PRR");
    const prrResponse = await fixture.runHttp("task_c6b_unbound_prr", {
      runId: "run_c6b_unbound_prr",
      runType: "prr-negotiation",
      prrRequestId: fixture.prrRequestId,
      correspondenceId: fixture.correspondenceId,
      jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
    });
    expect(prrResponse.status, JSON.stringify(prrResponse.json)).toBe(200);
    expect(modelFetch).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("trips the pre-send freshness fence fail-closed on cloud prr-negotiation when evidence is quarantined after prompt preparation", async () => {
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "mistral-5-flash");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-c6b-fence-test-key");

    const fixture = await createC6bMountedFixture({
      bindGraph: true,
      includeWithheldDocs: false,
      quarantineAfterContextRead: true
    });
    await fixture.createTask("task_c6b_fence_prr", "Fence check Northstar Shuttle monthly audit logs");

    const modelFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);

    const response = await fixture.runHttp("task_c6b_fence_prr", {
      runId: "run_c6b_fence_prr",
      runType: "prr-negotiation",
      prrRequestId: fixture.prrRequestId,
      correspondenceId: fixture.correspondenceId,
      jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
    });

    expect(response.status).toBe(409);
    expect(modelFetch).toHaveBeenCalledTimes(0);
  }, 30_000);

  it("trips the pre-commit freshness fence fail-closed on mounted timeline-builder when evidence is quarantined after prompt preparation", async () => {
    const fixture = await createC6bMountedFixture({
      bindGraph: true,
      includeWithheldDocs: false,
      quarantineAfterContextRead: true
    });
    await fixture.createTask("task_c6b_fence_tl", "Fence check Northstar Shuttle monthly audit logs");

    await expect(fixture.supervision.executeSourcedInvestigation({
      taskId: "task_c6b_fence_tl",
      runId: "run_c6b_fence_tl",
      runType: "timeline-builder",
      evidenceIds: fixture.selectedEvidenceIds
    })).rejects.toThrow();

    const events = await fixture.handle.ledger.readAll();
    expect(events.some((event) =>
      event.type === "agent.specialist-handoff.recorded" && event.payload.runId === "run_c6b_fence_tl"
    )).toBe(false);
  }, 30_000);

  it("grounds timeline-builder graph date citations in the matching date sentence and omits unrelated excerpts when the grounded quote is not offered", async () => {
    const root = mkdtempSync(join(tmpdir(), "cestus-c6b-grounded-dates-"));
    tempDirs.push(root);
    let clockMs = Date.parse("2026-08-14T16:00:00.000Z");
    const now = () => new Date(clockMs).toISOString();
    const advanceClock = (ms: number) => {
      clockMs += ms;
    };
    const workspaceId = "ws_c6b_dates_001";
    createPortableWorkspace({
      rootDir: root,
      workspaceId,
      label: "Synthetic C6b Grounded Dates",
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
    const operator = { id: "actor_c6b_dates", kind: "human" as const, label: "C6b Dates Operator" };
    const handle = createSqlitePrrRuntime({
      config,
      actor: { id: "actor_c6b_dates_runtime", kind: "system", label: "C6b Dates Runtime" },
      now
    });
    handles.push(handle);
    const setupRuntime = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
    await setupRuntime.initializeDefaultIdentity({
      workspaceId,
      allowedRunTypes: ["timeline-builder", "report-builder", "prr-negotiation", "contradiction-finder", "investigation-planner"]
    });
    const mount = handle.mountedWorkspace!;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const context = {
      actor: operator,
      occurredAt: now(),
      correlationId: "corr_c6b_dates",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0", knowledge: investigationVocabulary.schemaId }
    };
    await handle.ledger.append({
      type: "knowledge.schema.recorded",
      version: 2,
      streamId: "knowledge",
      context,
      payload: investigationVocabulary
    });

    const ingestDateDoc = async (doc: {
      readonly evidenceId: string;
      readonly label: string;
      readonly passages: readonly string[];
      readonly dateValue: string;
      readonly assertionId: string;
      readonly quotePassageIndex: number;
      readonly quote: string;
    }) => {
      const sourceBytes = Buffer.from(doc.passages.join("\n\n"), "utf8");
      const stored = await blobStore.put(sourceBytes);
      const occurrenceId = `occ_${doc.evidenceId}`;
      const observed = await handle.ledger.append({
        type: "ingestion.occurrence.observed",
        version: 1,
        streamId: `ingestion_occurrence_${occurrenceId}`,
        context,
        payload: {
          occurrenceId,
          scanBatchId: "scan_c6b_dates",
          sourceCollectionId: "src_c6b_dates",
          contentHash: stored.contentHash,
          sourcePath: `records/${doc.label}`,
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
          source: { kind: "file", label: doc.label },
          contentHash: stored.contentHash,
          mediaType: "text/plain",
          sizeBytes: stored.sizeBytes
        }
      });
      const linked = await handle.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_evidence_link_${doc.evidenceId}`,
        context: { ...context, causationId: ingested.id },
        payload: {
          evidenceId: doc.evidenceId,
          sourceCollectionId: "src_c6b_dates",
          importBatchId: "imp_c6b_dates",
          contentHash: stored.contentHash,
          occurrenceIds: [occurrenceId]
        }
      });
      let offset = 0;
      const extractionId = `parse_${doc.evidenceId}`;
      const passageEntries = doc.passages.map((text, index) => {
        const start = offset;
        const end = start + text.length;
        offset = end + 2;
        return { locator: { kind: "text" as const, block: index + 1, start, end }, text };
      });
      const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId: doc.evidenceId,
        sourceContentHash: stored.contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text: doc.passages.join("\n\n"),
        passages: passageEntries
      }), "utf8"));
      const parsed = await handle.ledger.append({
        type: "ingestion.parse.completed",
        version: 1,
        streamId: extractionId,
        context: { ...context, causationId: linked.id },
        payload: {
          sourceCollectionId: "src_c6b_dates",
          importBatchId: "imp_c6b_dates",
          evidenceId: doc.evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: derivative.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: now()
        }
      });
      const quotedEntry = passageEntries[doc.quotePassageIndex]!;
      const proposal = await handle.ledger.append({
        type: "knowledge.proposed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          workspaceId,
          assertionId: doc.assertionId,
          schemaId: investigationVocabulary.schemaId,
          kind: "fact",
          predicate: "date",
          value: {
            type: "date",
            value: doc.dateValue,
            ...(doc.quote === doc.dateValue
              ? {}
              : {
                  normalization: {
                    method: "written-date.v1",
                    sourceExpression: doc.quote,
                    citationIndex: 0
                  }
                })
          },
          provenance: { kind: "manual" },
          evidence: [{
            workspaceId,
            evidenceId: doc.evidenceId,
            extractionId,
            sourceContentHash: stored.contentHash,
            extractionContentHash: derivative.contentHash,
            provenanceEventIds: [ingested.id, parsed.id],
            locator: quotedEntry.locator,
            quote: doc.quote,
            passageIndex: doc.quotePassageIndex
          }]
        }
      });
      await handle.ledger.append({
        type: "knowledge.reviewed",
        version: 2,
        streamId: "knowledge",
        context,
        payload: {
          assertionId: doc.assertionId,
          proposalEventId: proposal.id,
          action: "accept",
          rationale: "Verified grounded contract date.",
          decisionId: `accept_${doc.assertionId}`
        }
      });
      advanceClock(1_000);
    };

    const contractPassage =
      "Invoices are payable within thirty days. The Harbor County transit contract takes effect on March 14, 2025.";
    await ingestDateDoc({
      evidenceId: "ev_date_contract_01",
      label: "Harbor_Transit_Contract.txt",
      passages: [contractPassage],
      dateValue: "2025-03-14",
      assertionId: "as_date_contract_01",
      quotePassageIndex: 0,
      quote: "March 14, 2025"
    });
    await ingestDateDoc({
      evidenceId: "ev_date_unmatched_02",
      label: "Harbor_Billing_Addendum.txt",
      passages: [
        "Harbor County transit invoices are payable within thirty days under billing schedule alpha.",
        "Signature block dated 2025-04-02."
      ],
      dateValue: "2025-04-02",
      assertionId: "as_date_unmatched_02",
      quotePassageIndex: 1,
      quote: "2025-04-02"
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
            if (binding === "documentaryGaps" || binding === "producers" || binding === "bridges") {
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
              const passageNodes = await transport.findNodesByLabel(workspaceId, "Passage");
              return [binding, passageNodes
                .filter((node) => candidates === undefined || candidates.includes(String(node.properties.extractionId)))
                .map((node) => ({
                  node,
                  score: terms.filter((term) => String(node.properties.text).toLowerCase().includes(term)).length
                }))
                .filter((entry) => entry.score > 0)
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
            const batchResultMatch = /^result_(\d+)_([01])$/.exec(binding);
            if (batchResultMatch !== null) {
              const seedJson = JSON.stringify(entryByName.get(`seed_${batchResultMatch[1]}`) ?? {});
              const docMatch = /"doc:(ev_[^"]+)"/.exec(seedJson);
              const seedEvidenceId = docMatch?.[1];
              const hopLabel = batchResultMatch[2] === "0" ? "Passage" : "Date";
              const nodes = await transport.findNodesByLabel(workspaceId, hopLabel);
              const selected = nodes.filter((node) =>
                seedEvidenceId !== undefined &&
                (hopLabel === "Passage"
                  ? node.properties.evidenceId === seedEvidenceId
                  : node.properties.sourceId === seedEvidenceId)
              );
              return [binding, selected.map((node) => ({ $id: node.stableKey, $label: node.label, stableKey: node.stableKey, ...node.properties }))];
            }
            const label = labels[binding];
            if (label === undefined) return [binding, []];
            const nodes = await transport.findNodesByLabel(workspaceId, label);
            const selected = binding === "result0"
              ? nodes.filter((node) => json.includes(`doc:${node.properties.evidenceId}`))
              : binding === "result1"
                ? nodes.filter((node) => json.includes(`doc:${node.properties.sourceId}`))
                : binding === "snapshots"
                  ? nodes.filter((node) => json.includes(JSON.stringify(node.properties.evidenceId)))
                  : nodes;
            return [binding, selected.map((node) => ({ $id: node.stableKey, $label: node.label, stableKey: node.stableKey, ...node.properties }))];
          }));
          return Object.fromEntries(entries) as R;
        }
      }
    };

    const supervision = createResidentSupervisionRuntime({
      runtimeHandle: handle,
      actor,
      now,
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) =>
        await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: "timeline-builder"
        }),
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
        handle,
        now,
        operator,
        specialistGraph: graph
      })
    });
    supervisions.push(supervision);

    const taskRuntime = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
    await taskRuntime.createTask({
      taskId: "task_c6b_grounded_dates",
      title: "Harbor County transit invoices payable within thirty days",
      requestedBy: operator.id,
      priority: "normal"
    });
    const result = await supervision.executeSourcedInvestigation({
      taskId: "task_c6b_grounded_dates",
      runId: "run_c6b_grounded_dates",
      runType: "timeline-builder",
      evidenceIds: ["ev_date_contract_01", "ev_date_unmatched_02"]
    }) as {
      recorded: {
        handoff: {
          status: string;
          outputArtifacts: readonly { artifactKind: string; artifactHash: ContentHash }[];
        };
      };
    };

    expect(result.recorded.handoff.status).toBe("ready-for-review");
    const artifactRef = result.recorded.handoff.outputArtifacts.find((a) => a.artifactKind === "timeline-artifact")!;
    const artifact = await readManifestArtifact(handle, artifactRef.artifactHash) as {
      items: readonly {
        itemId: string;
        date?: string;
        passageCitations?: readonly { evidenceId: string; quote: string }[];
      }[];
      citationAudit?: { offeredPassageCount: number; citedPassageCount: number; droppedCitationCount: number };
    };
    const marchItem = artifact.items.find((item) => item.date === "2025-03-14");
    const aprilItem = artifact.items.find((item) => item.date === "2025-04-02");
    expect(marchItem).toBeDefined();
    expect(marchItem?.passageCitations).toEqual([
      expect.objectContaining({
        evidenceId: "ev_date_contract_01",
        quote: "The Harbor County transit contract takes effect on March 14, 2025."
      })
    ]);
    expect(aprilItem).toBeDefined();
    expect(aprilItem?.passageCitations).toBeUndefined();
    expect(artifact.citationAudit).toEqual({
      offeredPassageCount: 2,
      citedPassageCount: 1,
      droppedCitationCount: 0
    });
  }, 30_000);
});
