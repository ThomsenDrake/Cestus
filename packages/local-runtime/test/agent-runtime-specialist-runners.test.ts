import { createFixtureHelixReadClient } from "../../agent/fixtures/fixture-helix-read-client.js";
import { HelixClient, HttpHelixGraphTransport, InMemoryHelixGraphTransport, WATERMARK_NODE_LABEL } from "../../helix-contrib/src/index.js";
import { rebuildHelixFromLedger } from "../../ontology/src/helix-adapter.js";
import { extractionMediaType, localExtractorIdentity } from "../../ontology/src/extraction-contracts.js";
import { investigationVocabulary } from "../../ontology/src/knowledge-contracts.js";
import { createMountedCorpusPassagesSource, type MountedSpecialistGraph } from "../src/specialist-graph-context.js";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createContextPackRegistry,
  registerContextPackPayloadParserAuthority,
  serializeContextPackPayload,
  type AgentContextPackJsonValue
} from "../../agent/src/context-packs.js";
import { buildAgentCockpit } from "../../agent/src/cockpit.js";
import { byokModelProviders, createByokModelProvider } from "../../agent/src/byok-model-provider.js";
import {
  buildSelectionManifestHash,
  investigativeRegistrationIdentity,
  registerInvestigativeContextPacks,
  type InvestigativeContextPackDependencies,
  type InvestigativeEvidenceRow,
  type InvestigativeSelectionManifestBody
} from "../../agent/src/investigative-context-packs.js";
import { registerCorpusPassagesContextPack } from "../../agent/src/investigative-specialist-tools.js";
import {
  registerOperationalContextPackBuilders,
  type OperationalContextPackProvider
} from "../../agent/src/operational-context-packs.js";
import {
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt
} from "../../agent/src/production-specialist-prompts.js";
import {
  buildSpecialistHandoffMaterial,
  hashSpecialistHandoffMaterial
} from "../../agent/src/specialist-handoff-manifest.js";
import {
  hashUntrustedSpecialistHandoffPreparation,
  type UntrustedSpecialistHandoffPreparationV1
} from "../../agent/src/specialist-handoff-preparation.js";
import { buildSpecialistHandoffProjection } from "../../agent/src/specialist-handoff-projection.js";
import { createAgentRuntime } from "../../agent/src/runtime.js";
import { createAgentToolGateway } from "../../agent/src/tool-gateway.js";
import { FakeModelProvider } from "../../agent/src/provider.js";
import { SecretMaterial, StaticSecretStore } from "../../agent/src/secret-store.js";
import { createSourcedInvestigationTurnTransfer } from "../../agent/src/sourced-investigation-turn-transfer.js";
import type { PrrNegotiationFollowUpApprovalPreviewInput } from "../../agent/src/prr-negotiation-workflow.js";
import type { ProviderReadinessDto } from "../../agent/src/provider-readiness.js";
import { buildTaskAttemptId, taskOrchestrationStreamId } from "../../agent/src/task-orchestrator-events.js";
import type {
  ActiveClaimReconciliationPort,
  DurableSupervisorLeasePort,
  SupervisorLeaseReadbackEvidence,
  WorkspaceAdmissionSnapshot
} from "../../agent/src/wake-supervisor.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import type { AppendableKnowledgeEvent, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import { buildOntologyWorkspaceReadDto } from "../../ontology/src/ontology-workspace-read.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { hasPrecommitGuardedAppend, SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { activeGovernancePolicyRef } from "../../ontology/src/governance-read-model.js";
import { GovernanceService } from "../../ontology/src/governance-service.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { readOrRecordMountedSourcedProviderAuthorization } from "../src/mounted-sourced-provider-authorization.js";
import { exactMountedSourcedTurnAppendIds, hasOnlyForeignSourcedTurnInterleavings, mountedSourcedTurnAuthorization, verifyMountedSourcedTurnBootstrap } from "../src/mounted-sourced-turn-currentness.js";
import { readExactResidentGraphReclaim } from "../src/resident-graph-reclaim.js";
import { decideResidentGraphApproval } from "../src/resident-graph-approval.js";
import {
  consumeMountedSourcedInvestigationDispatch,
  createMountedPrrNegotiationSpecialistRunner,
  createSourcedInvestigationSpecialistRunner,
  createUntrustedSpecialistRunner,
  type UntrustedSpecialistRunner
} from "../src/agent-runtime-specialist-runners.js";
import * as specialistRunnerSurface from "../src/agent-runtime-specialist-runners.js";
import { handleAgentHttpRoute } from "../src/agent-http-routes.js";
import {
  bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory,
  bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory,
  mountedResidentTaskLocalAgentRuntimeFactory
} from "../src/agent-runtime-factory.js";
import { createMountedSourcedInvestigationExecutionPort, MountedResidentTaskError } from "../src/agent-runtime-mounted-task.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { createMountedPromptArtifactStore } from "../src/mounted-prompt-artifact-store.js";
import {
  issueMountedArtifactAuthorityOperationForFactory,
  registerMountedArtifactAuthorityIssuerForWakeRuntime
} from "../src/mounted-artifact-authority-operation.js";
import {
  createPortableMountedAgentArtifactStoreProducer,
  preflightPortableMountedAgentHandoffBinding,
  type FactoryPortableMountedAgentHandoffProducerResultV1
} from "../src/portable-mounted-agent-artifact-stores.js";
import {
  createPortableWorkspaceLifecyclePorts,
  type PortableWorkspaceLifecyclePorts
} from "../src/portable-workspace-lifecycle.js";
import { createSqlitePrrRuntime, type LocalRuntimeHandle } from "../src/runtime-factory.js";
import { createLocalRuntimeHttpHandler } from "../src/http-handler.js";
import {
  createResidentSupervisionRuntime,
  type ResidentBackgroundExecutionPort,
  type ResidentSupervisionRuntime,
  type WakeSupervisorRuntime
} from "../src/wake-supervisor-runtime.js";

const dispatch = Object.freeze({
  taskId: "task_runtime",
  runType: "evidence-triage" as const,
  attemptId: "attempt_runtime",
  approvedRunId: "run_runtime"
});
const mountedTempDirs: string[] = [];
const mountedHandles: LocalRuntimeHandle[] = [];
const mountedSupervisions: ResidentSupervisionRuntime[] = [];
const mountedSourcedMultiWorkflowTimeoutMs = 15_000;

afterEach(async () => {
  for (const supervision of mountedSupervisions.splice(0)) await supervision.stop();
  for (const handle of mountedHandles.splice(0)) handle.close();
  for (const dir of mountedTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("untrusted specialist runner", () => {
  it.each(["one date", "two dates", "renamed snapshot", "large renamed snapshot", "uncertain range", "split range", "partial split range", "date beyond traversal", "withdrawn date", "withdrawn split range", "superseded split range", "third occurrence source", "two split ranges", "primary reused as endpoint", "unselected occurrence source", "skipped comparison without accepted workbook assertion", "quarantined byte copy outside the selection", "quarantined segment copy outside the selection"] as const)("consumes Helix dates and a mapped workbook comparison: %s", async (scenario) => {
    const twoDates = scenario === "two dates" || scenario === "withdrawn date";
    const unassertedWorkbook = scenario === "skipped comparison without accepted workbook assertion";
    const oversizedSnapshot = scenario === "large renamed snapshot" || unassertedWorkbook;
    const renamedSnapshot = scenario === "renamed snapshot" || oversizedSnapshot;
    const withdrawnSplitRange = scenario === "withdrawn split range";
    const supersededSplitRange = scenario === "superseded split range";
    const unselectedOccurrenceSource = scenario === "unselected occurrence source" || supersededSplitRange;
    const twoSplitRanges = scenario === "two split ranges";
    const primaryReusedAsEndpoint = scenario === "primary reused as endpoint";
    const thirdOccurrenceSource = withdrawnSplitRange || scenario === "third occurrence source" || unselectedOccurrenceSource || primaryReusedAsEndpoint;
    const splitRange = scenario === "split range" || scenario === "partial split range" || thirdOccurrenceSource || twoSplitRanges;
    const rangeEnd = scenario === "partial split range" ? "2025-03" : "2025-03-18";
    const transport = new InMemoryHelixGraphTransport();
    const databaseName = "ws_synthetic_workbook";
    const calls: string[] = [];
    const executeRead: MountedSpecialistGraph["client"]["executeRead"] = async <R>(batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const { query } = JSON.parse(batch.toQueryJson());
      const labels: Record<string, string> = { nodes: WATERMARK_NODE_LABEL, marker: "InvestigativeProjection",
        result0: "Passage", result1: "Date", snapshots: "ExtractionRecord" };
      const results = await Promise.all((query.read.returns as string[]).map(async binding => {
        calls.push(binding);
        if (binding === "passages" || binding.startsWith("passages_") || binding === "bridges") return [binding, []];
        const label = labels[binding];
        if (!label) throw new Error(`Unexpected Helix binding: ${binding}`);
        const nodes = await transport.findNodesByLabel(databaseName, label);
        const selected = binding === "result0" ? nodes.filter(node =>
          query.read && batch.toQueryJson().includes(`doc:${node.properties.evidenceId}`)) :
          binding === "result1" ? nodes.filter(node => scenario !== "date beyond traversal" &&
            batch.toQueryJson().includes(`doc:${node.properties.sourceId}`)) :
            binding === "snapshots" ? nodes.filter(node => batch.toQueryJson().includes(JSON.stringify(node.properties.evidenceId))) : nodes;
        return [binding, (binding === "result0" ? selected.slice(0, 9) : selected).map(node => ({ $label: node.label, ...node.properties }))];
      }));
      return Object.fromEntries(results) as R;
    };
    const fixture = await mountedSourcedResidentFactoryFixture({
      specialistGraph: { client: { executeRead }, databaseName }, canonicalDatedFacts: scenario !== "date beyond traversal",
      unrelatedTimelineIncludesFirstEvidence: true,
      mediaType: "text/csv", sourceBytes: Buffer.from("id,date,county\n1,2025-03-14,Orange"),
      secondEvidence: unassertedWorkbook ? "undated" : "accepted-assertion", secondWorkbookBytes: Buffer.from("id,date,county\n1,2025-03-14,N/A"),
      ...(thirdOccurrenceSource ? { thirdWorkbookBytes: Buffer.from("id,date,county\n1,undated,Seminole") } : {}),
      excludeThirdFromTask: unselectedOccurrenceSource
    });
    const mount = fixture.handle.mountedWorkspace!;
    const ledger = fixture.handle.ledger;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const evidenceIds = [fixture.evidenceId, fixture.secondEvidenceId!, ...(fixture.thirdEvidenceId ? [fixture.thirdEvidenceId] : [])];
    const originals = (await ledger.readAll()).filter(event => event.type === "evidence.ingested" && evidenceIds.includes(event.payload.evidenceId));
    const context = { ...originals[0]!.context, actor: { id: "actor_workbook_reviewer", kind: "human" as const, label: "Workbook reviewer" } };
    const refs = [];
    const citations = [];
    for (const [index, original] of originals.entries()) {
      if (original.type !== "evidence.ingested") throw new Error("Expected source ingestion.");
      const { evidenceId, contentHash } = original.payload;
      const extractionId = `parse_workbook_${index}`;
      const county = index === 0 ? "Orange" : "N/A";
      const headers = ["id", "date", "county"];
      const renamed = index === 1 && renamedSnapshot;
      const locator = { kind: "csv" as const, sheet: renamed ? "new-roster.csv" : "roster.csv",
        row: renamed ? 4 : 2, headerRow: renamed ? 3 : 1, columnStart: 1, columnEnd: 3,
        headers, omittedColumns: [], cells: ["1", "2025-03-14", county].map((value, i) => ({ column: i + 1, header: headers[i]!, value })) };
      const rowDate = index === 2 ? "undated" : index === 1 && splitRange ? rangeEnd : "2025-03-14";
      const text = `id: 1\ndate: ${rowDate}\ncounty: ${county}` +
        (index === 0 && (twoDates || scenario === "uncertain range") ? "\nFollow-up: 2025-03-18" : "") +
        (twoSplitRanges || (primaryReusedAsEndpoint && index !== 0)
          ? `\nPublished: ${index === 1 ? "2025-04-02" : "2025-04-01"}` : "");
      const passages = index === 0 && scenario === "date beyond traversal"
        ? [...Array.from({ length: 8 }, (_, i) => ({ locator: { ...locator, row: i + 3 }, text: "Undated roster entry" })), { locator, text }]
        : [{ locator, text }];
      const passageIndex = passages.length - 1;
      if (renamed && oversizedSnapshot) {
        for (let row = 5; row <= 10_004; row++) passages.push({
          locator: { ...locator, row, cells: locator.cells.map(cell => cell.column === 1 ? { ...cell, value: String(row) } : cell) },
          text: `id: ${row}\ndate: 2025-03-14\ncounty: N/A`
        });
      }
      const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({ schemaVersion: "evidence-extraction.v1", extractionId,
        evidenceId, sourceContentHash: contentHash, extractor: localExtractorIdentity, format: "csv", text: passages.map(p => p.text).join("\n"), passages })));
      const parsed = await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: extractionId, context,
        payload: { sourceCollectionId: "src_workbook", importBatchId: "imp_workbook", evidenceId, parseJobId: extractionId,
          lane: "local", parser: localExtractorIdentity, outputHash: derivative.contentHash, outputMediaType: extractionMediaType,
          completedAt: context.occurredAt } });
      const root = { evidenceId, extractionId, sourceContentHash: contentHash, extractionContentHash: derivative.contentHash,
        provenanceEventIds: [original.id, parsed.id] };
      refs.push({ ...root, sheet: locator.sheet, headerRow: locator.headerRow, passageIndex });
      citations.push({ ...root, workspaceId: mount.workspaceId, locator, quote: text, passageIndex });
      if (index === (thirdOccurrenceSource ? 2 : splitRange ? 1 : 0)) {
        await ledger.append({ type: "knowledge.schema.recorded", version: 2, streamId: "knowledge", context, payload: investigationVocabulary });
        for (const date of twoDates ? ["2025-03-14", "2025-03-18"] : ["2025-03-14"]) {
          const assertionId = `as_workbook_date_${date}`;
          const dateProposal = scenario === "uncertain range" || splitRange
            ? { kind: "occurrence" as const, predicate: "meeting", occurrenceId: "occ_workbook_meeting",
              value: { type: "string" as const, value: "Follow-up" },
              occurredTime: { start: date, end: rangeEnd, uncertain: true },
              ...(twoSplitRanges ? { publicationTime: { start: "2025-04-01", end: "2025-04-02", uncertain: false } } : {}) }
            : { kind: "fact" as const, predicate: "date", value: { type: "date" as const, value: date } };
          const proposal = await ledger.append({ type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
            payload: { workspaceId: mount.workspaceId, assertionId, schemaId: investigationVocabulary.schemaId,
              ...dateProposal, provenance: { kind: "manual" },
              evidence: thirdOccurrenceSource && !unselectedOccurrenceSource ? [citations[2]!, citations[0]!, citations[1]!] : splitRange ? citations : [citations[index]!] } });
        await ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
          payload: { assertionId, proposalEventId: proposal.id, action: "accept", rationale: "Checked workbook date", decisionId: `accept_workbook_${date}` } });
        }
      }
    }
    if (primaryReusedAsEndpoint) {
      const assertionId = "as_other_workbook_meeting";
      const proposal = await ledger.append({ type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
        payload: { workspaceId: mount.workspaceId, assertionId, schemaId: investigationVocabulary.schemaId,
          kind: "occurrence", predicate: "meeting", occurrenceId: "occ_other_workbook_meeting",
          value: { type: "string", value: "Follow-up" },
          occurredTime: { start: "2025-04-01", end: "2025-04-02", uncertain: true },
          provenance: { kind: "manual" }, evidence: citations } });
      await ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
        payload: { assertionId, proposalEventId: proposal.id, action: "accept", rationale: "Checked workbook date", decisionId: "accept_other_meeting" } });
    }
    await ledger.append({ type: "knowledge.table.source_changed", version: 2, streamId: "knowledge", context,
      payload: { workspaceId: mount.workspaceId, decisionId: "map_workbook", kind: "cell-cleared", prior: refs[0]!,
        current: refs[1]!, priorRow: 2, currentRow: renamedSnapshot ? 4 : 2, column: 3, keyColumns: [1] } });
    if (scenario === "quarantined byte copy outside the selection") {
      const primary = originals[0]!;
      if (primary.type !== "evidence.ingested") throw new Error("Expected source ingestion.");
      await ledger.append({ ...primary, streamId: "evidence_ev_workbook_restricted_copy",
        payload: { ...primary.payload, evidenceId: "ev_workbook_restricted_copy" } });
      await new GovernanceService({ ledger, actor: context.actor }).quarantineEvidence({
        evidenceId: "ev_workbook_restricted_copy", quarantineId: "quarantine_workbook_copy", quarantinedBy: context.actor.id,
        reason: "Synthetic quarantined duplicate.", lockLevel: "workflow"
      });
    }
    if (scenario === "quarantined segment copy outside the selection") {
      const primary = originals[0]!;
      if (primary.type !== "evidence.ingested") throw new Error("Expected source ingestion.");
      const copyBytes = Buffer.from("Synthetic workbook copy with distinct source bytes.\n", "utf8");
      const copyStored = await blobStore.put(copyBytes);
      await ledger.append({
        ...primary, streamId: "evidence_ev_workbook_segment_copy",
        payload: {
          ...primary.payload, evidenceId: "ev_workbook_segment_copy",
          source: { kind: "file", label: "workbook-segment-copy.csv" },
          contentHash: copyStored.contentHash, sizeBytes: copyBytes.byteLength
        }
      });
      const sharedSegment = citations[0]!.quote;
      const copyExtraction = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_workbook_segment_copy",
        evidenceId: "ev_workbook_segment_copy", sourceContentHash: copyStored.contentHash,
        extractor: localExtractorIdentity, format: "text",
        text: `${sharedSegment}\n\nSynthetic trailing note with distinct header text for local timeline control check.`,
        passages: [
          { locator: { kind: "text", block: 1, start: 0, end: sharedSegment.length }, text: sharedSegment },
          { locator: { kind: "text", block: 2, start: sharedSegment.length + 2, end: sharedSegment.length + 86 },
            text: "Synthetic trailing note with distinct header text for local timeline control check." }
        ]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_workbook_segment_copy", context,
        payload: {
          sourceCollectionId: "src_workbook", importBatchId: "imp_workbook",
          evidenceId: "ev_workbook_segment_copy", parseJobId: "parse_ev_workbook_segment_copy",
          lane: "local", parser: localExtractorIdentity, outputHash: copyExtraction.contentHash,
          outputMediaType: extractionMediaType, completedAt: context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: context.actor }).quarantineEvidence({
        evidenceId: "ev_workbook_segment_copy", quarantineId: "quarantine_workbook_segment_copy", quarantinedBy: context.actor.id,
        reason: "Synthetic quarantined segment twin.", lockLevel: "workflow"
      });
    }
    await rebuildHelixFromLedger({ databaseName, transport, events: await ledger.readAll(), blobStore, derivativeStore });
    const selectedEvidenceIds = unselectedOccurrenceSource ? evidenceIds.slice(0, 2) : evidenceIds;
    if (scenario === "date beyond traversal") {
      expect(await transport.findNodesByLabel(databaseName, "Date")).toMatchObject([{ properties: { date: "2025-03-14" } }]);
    }
    for (const [runType, taskId, runId] of [
      ["timeline-builder", fixture.timelineTaskId, fixture.timelineRunId],
      ["contradiction-finder", fixture.contradictionTaskId, fixture.contradictionRunId],
      ["report-builder", fixture.reportTaskId, fixture.reportRunId]
    ] as const) {
      const { recorded } = await fixture.supervision.executeSourcedInvestigation({ runType, taskId, runId, evidenceIds: selectedEvidenceIds }) as {
        recorded: { manifest: { outputArtifacts: readonly { artifactHash: `sha256:${string}` }[] } };
      };
      const [output] = recorded.manifest.outputArtifacts;
      if (!output) throw new Error("Missing mounted specialist output.");
      const artifact = await readMountedSourcedOutputArtifact(fixture.handle, output.artifactHash);
      if (runType === "timeline-builder" && scenario === "date beyond traversal") {
        expect(artifact).toMatchObject({ omittedSources: expect.arrayContaining([
          { sourceRef: evidenceIds[0], reason: "The bounded graph scan did not establish a citable date for this selected evidence." }
        ]) });
        return;
      }
      if (runType === "timeline-builder" && scenario !== "uncertain range" && !splitRange) expect(artifact).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ itemId: expect.stringMatching(/^timeline_helix_/), date: "2025-03-14",
          evidence: [expect.objectContaining({ evidenceId: evidenceIds[0] })] })
      ]) });
      if (runType === "timeline-builder" && twoDates) expect(artifact).toMatchObject({ items: expect.arrayContaining([
        expect.objectContaining({ date: "2025-03-18", evidence: [],
          assertions: [expect.objectContaining({ assertionId: "as_workbook_date_2025-03-18", evidenceId: evidenceIds[0] })] })
      ]) });
      if (runType === "timeline-builder" && (twoSplitRanges || primaryReusedAsEndpoint || unselectedOccurrenceSource)) {
        const ranges = (artifact as { items: { dateRange?: unknown }[] }).items.filter(item => item.dateRange !== undefined);
        expect(ranges).toMatchObject([
          { dateRange: { start: "2025-03-14", end: rangeEnd },
            rangeEndpoints: { start: { evidenceId: evidenceIds[0] }, end: { evidenceId: evidenceIds[1] } },
            ...(unselectedOccurrenceSource ? { assertions: [], evidence: [] } : {}) },
          ...(twoSplitRanges || primaryReusedAsEndpoint ? [{ dateRange: { start: "2025-04-01", end: "2025-04-02" },
            rangeEndpoints: { start: { evidenceId: evidenceIds[primaryReusedAsEndpoint ? 2 : 0] },
              end: { evidenceId: evidenceIds[1] } } }] : [])
        ]);
      }
      if (runType === "timeline-builder" && splitRange && !unselectedOccurrenceSource && !twoSplitRanges) {
        const item = (artifact as { items: { itemId: string; evidence: { evidenceId: string }[];
          rangeEndpoints?: { start: { evidenceId: string }; end: { evidenceId: string } };
          assertions: { assertionId: string; evidenceId: string }[] }[] }).items.find(item => item.itemId.startsWith("timeline_helix_"));
        expect(item).toMatchObject({ dateRange: { start: "2025-03-14", end: rangeEnd },
          rangeEndpoints: { start: { evidenceId: evidenceIds[0] }, end: { evidenceId: evidenceIds[1] } },
          assertions: [expect.objectContaining({ assertionId: "as_workbook_date_2025-03-14", evidenceId: evidenceIds[thirdOccurrenceSource ? 2 : 0] })],
          uncertainty: { categories: ["date-uncertain"] } });
        expect(new Set([...(item?.evidence ?? []), ...(item?.assertions ?? []),
          ...(item?.rangeEndpoints ? [item.rangeEndpoints.start, item.rangeEndpoints.end] : [])].map(ref => ref.evidenceId))).toEqual(new Set(evidenceIds));
      }
      if (runType === "timeline-builder" && (scenario === "withdrawn date" || withdrawnSplitRange || supersededSplitRange)) {
        const assertionId = withdrawnSplitRange || supersededSplitRange ? "as_workbook_date_2025-03-14" : "as_workbook_date_2025-03-18";
        const proposal = (await ledger.readAll()).find(event => event.type === "knowledge.proposed" && event.payload.assertionId === assertionId)!;
        if (supersededSplitRange) {
          if (proposal.type !== "knowledge.proposed") throw new Error("Missing original occurrence.");
          const replacement = await ledger.append({ type: "knowledge.proposed", version: 2, streamId: "knowledge", context,
            payload: { ...proposal.payload, assertionId: "as_replacement_workbook_meeting", evidence: citations.slice(0, 2) } });
          await ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
            payload: { assertionId: "as_replacement_workbook_meeting", proposalEventId: replacement.id,
              action: "accept", rationale: "Checked replacement occurrence", decisionId: "accept_replacement_workbook_date" } });
        }
        await ledger.append({ type: "knowledge.reviewed", version: 2, streamId: "knowledge", context,
          payload: { assertionId, proposalEventId: proposal.id, rationale: "Date no longer supported", decisionId: "retire_workbook_date",
            ...(supersededSplitRange ? { action: "supersede", replacementId: "as_replacement_workbook_meeting" } : { action: "withdraw" }) } });
        await rebuildHelixFromLedger({ databaseName, transport, events: await ledger.readAll(), blobStore, derivativeStore });
        fixture.advancePastLeaseExpiry();
        const replacement = await runMountedSourcedResidentRequest(fixture, {
          runType, taskId: fixture.unrelatedTimelineTaskId!, runId: fixture.unrelatedTimelineRunId!, evidenceIds: selectedEvidenceIds
        });
        expect(replacement.status, replacement.body).toBe(200);
      }
      if (runType === "timeline-builder" && scenario === "uncertain range") {
        const items = (artifact as { items: { itemId: string }[] }).items.filter(item => item.itemId.startsWith("timeline_helix_"));
        expect(items).toMatchObject([{ dateRange: { start: "2025-03-14", end: "2025-03-18" }, precision: "range",
          uncertainty: { categories: ["date-uncertain"], sourceRefs: [evidenceIds[0]] } }]);
      }
      if (runType === "contradiction-finder") expect(artifact).toMatchObject({ candidates: expect.arrayContaining([
        expect.objectContaining({ candidateId: expect.stringMatching(/^contradiction_workbook_/), comparedSourceRefs: evidenceIds.slice(0, 2) })
      ]) });
      if (runType === "contradiction-finder" && oversizedSnapshot) {
        const { contextPackRefs } = artifact as { contextPackRefs: { contextPackId: string; contentHash: `sha256:${string}` }[] };
        const summary = contextPackRefs.find(ref => ref.contextPackId === "evidence-summary.v1")!;
        const summaryText = JSON.stringify(await readMountedSourcedOutputArtifact(fixture.handle, summary.contentHash));
        expect(summaryText).toContain("tabular-comparison");
        expect(summaryText).toContain("totalAdded");
        expect(summaryText).not.toContain("Workbook comparison skipped");
      }
      if (runType === "report-builder" && !unassertedWorkbook) expect(artifact).toMatchObject({ riskNotes: expect.arrayContaining([
        expect.objectContaining({ riskNoteId: "uncertainty_workbook_0", sourceRefs: expect.arrayContaining([
            supersededSplitRange ? "as_replacement_workbook_meeting" :
              primaryReusedAsEndpoint ? "as_other_workbook_meeting" : "as_sourced_factory_001", "as_sourced_factory_002"
          ]) })
      ]) });
      if (runType === "report-builder" && unassertedWorkbook) {
        expect((artifact as { riskNotes: { riskNoteId: string }[] }).riskNotes.some(note => note.riskNoteId === "uncertainty_workbook_0")).toBe(false);
      }
      if (runType === "report-builder" && oversizedSnapshot) expect(JSON.stringify(artifact)).not.toContain("Workbook comparison skipped");
      if (runType === "report-builder" && (scenario === "split range" || scenario === "unselected occurrence source")) {
        expect(artifact).toMatchObject({ riskNotes: expect.arrayContaining([
          expect.objectContaining({ riskNoteId: expect.stringMatching(/^uncertainty_timeline_helix_/),
            sourceRefs: unselectedOccurrenceSource ? [] : ["as_workbook_date_2025-03-14"] })
        ]) });
      }
      fixture.advancePastLeaseExpiry();
    }
    expect(calls.filter(binding => binding === "snapshots")).toHaveLength(2);
    expect(calls.filter(binding => binding === "result1")).toHaveLength(withdrawnSplitRange ? 12 : selectedEvidenceIds.length === 3 ? 9 :
      scenario === "withdrawn date" || supersededSplitRange ? 8 : 6);
  }, 45_000);

  it("uses watermarked Helix gap findings in a mounted planner handoff", async () => {
    const databaseName = "ws_synthetic_specialist_graph";
    const transport = new InMemoryHelixGraphTransport();
    const executeRead = vi.fn(async (batch: Parameters<HelixClient["executeRead"]>[0]) => {
      const { query } = JSON.parse(batch.toQueryJson());
      const binding = query.read.returns[0] as string;
      if (binding === "documentaryGaps") return { documentaryGaps: [], producers: [] };
      const labels: Record<string, string> = { nodes: WATERMARK_NODE_LABEL, marker: "InvestigativeProjection", gaps: "Document" };
      if (labels[binding] === undefined) throw new Error("Unexpected graph query.");
      const nodes = await transport.findNodesByLabel(databaseName, labels[binding]!);
      return { [binding]: nodes.map(node => ({ $label: node.label, ...node.properties })) };
    });
    const fixture = await mountedSourcedResidentFactoryFixture({ specialistGraph: {
      databaseName,
      client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
        return await executeRead(batch) as R;
      } }
    } });
    const workspace = fixture.handle.mountedWorkspace!;
    await rebuildHelixFromLedger({
      databaseName, transport, events: await fixture.handle.ledger.readAll(),
      blobStore: new FileBlobStore(workspace.paths.blobRoot),
      derivativeStore: new FileBlobStore(workspace.paths.derivativeRoot)
    });
    const result = await fixture.supervision.executeSourcedInvestigation({
      taskId: fixture.plannerTaskId, runId: fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { recorded: { handoff: { outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };
    const artifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
    expect(await readMountedSourcedOutputArtifact(fixture.handle, artifact!.artifactHash)).toMatchObject({
      prioritizedGaps: [{ linkedEvidenceRefs: [fixture.evidenceId], rationale: expect.stringContaining("no grounded date") }],
      prrDrafts: []
    });
    expect(executeRead.mock.calls.some(([batch]) => batch.toQueryJson().includes('"gaps"'))).toBe(true);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("binds verified Helix passages into the mounted planner corpus pack and prompt", async () => {
    const corpus = await mountedPlannerCorpusFixture();
    const result = await corpus.fixture.supervision.executeSourcedInvestigation({
      taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { recorded: { handoff: { outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };
    const artifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
    const plan = await readMountedSourcedOutputArtifact(corpus.fixture.handle, artifact!.artifactHash) as {
      contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
      corpusRead: unknown;
      promptArtifactHash: `sha256:${string}`;
    };
    const corpusRef = plan.contextPackRefs.find(ref => ref.contextPackId === "corpus-passages.v1");
    const pack = await readMountedSourcedOutputArtifact(corpus.fixture.handle, corpusRef!.contentHash);
    expect(pack).toMatchObject({
      status: "bound",
      passages: [{
        passageId: `passage:${corpus.fixture.evidenceId}:parse_planner_corpus:0`,
        evidenceId: corpus.fixture.evidenceId,
        text: corpus.passageText
      }]
    });
    expect(plan.corpusRead).toEqual({ harnessToolId: "helix_search_passages", helixReportHitCount: 1 });
    const prompt = await readMountedSourcedOutputArtifact(corpus.fixture.handle, plan.promptArtifactHash) as { text: string };
    expect(prompt.text).toContain(`Corpus passage 1 text: ${JSON.stringify(corpus.passageText)}`);
    expect(corpus.searches.length).toBeGreaterThan(0);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("recalls passages across smaller narrative docs and caps a dominant spreadsheet on mounted cold-start planning in one ontology batch", async () => {
    const databaseName = "ws_synthetic_cold_start_multidoc";
    const workspaceId = `ws_cold_start_${mountedTempDirs.length + 1}`;
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-cold-start-"));
    mountedTempDirs.push(workspaceRoot);
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId,
      label: "Mounted cold-start multi-doc corpus",
      createdAt: sourcedNow,
      createdBy: "agent_default"
    });
    const handle = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: workspaceRoot,
        env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
      }),
      actor: { id: "actor_cold_start_test", kind: "system", label: "Cold Start Test" },
      now: () => sourcedNow
    });
    mountedHandles.push(handle);
    const actor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });
    const operator = Object.freeze({ id: "actor_cold_start_op", kind: "human" as const, label: "Cold Start Operator" });
    const setup = createAgentRuntime({ ledger: handle.ledger, actor, now: () => sourcedNow, providers: [] });
    await setup.initializeDefaultIdentity({ workspaceId, allowedRunTypes: ["investigation-planner"] });
    const mount = handle.mountedWorkspace!;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const context = {
      actor: operator,
      occurredAt: sourcedNow,
      correlationId: "corr_cold_start",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    };
    const sourceEventIds: string[] = [];
    const inputArtifactHashes: `sha256:${string}`[] = [];
    const ingestDoc = async (input: {
      readonly evidenceId: string;
      readonly label: string;
      readonly mediaType: string;
      readonly sourceBytes: Buffer;
      readonly passages: readonly string[];
    }) => {
      const stored = await blobStore.put(input.sourceBytes);
      const occurrenceId = `occ_${input.evidenceId}`;
      await handle.ledger.append({
        type: "ingestion.occurrence.observed",
        version: 1,
        streamId: `ingestion_occurrence_${occurrenceId}`,
        context,
        payload: {
          occurrenceId,
          scanBatchId: "scan_cold_start",
          sourceCollectionId: "src_cold_start",
          contentHash: stored.contentHash,
          sourcePath: `county_records/2026/${input.label}`,
          sizeBytes: stored.sizeBytes,
          observedAt: sourcedNow,
          status: "new"
        }
      });
      const ingested = await handle.ledger.append({
        type: "evidence.ingested",
        version: 1,
        streamId: `evidence_${input.evidenceId}`,
        context,
        payload: {
          evidenceId: input.evidenceId,
          source: { kind: "dataset", label: "Public ingestion import src_cold_start/imp_cold_start" },
          contentHash: stored.contentHash,
          mediaType: input.mediaType,
          sizeBytes: stored.sizeBytes
        }
      });
      const linked = await handle.ledger.append({
        type: "ingestion.evidence.linked",
        version: 1,
        streamId: `ingestion_evidence_link_${input.evidenceId}`,
        context: { ...context, causationId: ingested.id },
        payload: {
          evidenceId: input.evidenceId,
          sourceCollectionId: "src_cold_start",
          importBatchId: "imp_cold_start",
          contentHash: stored.contentHash,
          occurrenceIds: [occurrenceId]
        }
      });
      const extractionId = `parse_${input.evidenceId}`;
      const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1",
        extractionId,
        evidenceId: input.evidenceId,
        sourceContentHash: stored.contentHash,
        extractor: localExtractorIdentity,
        format: "text",
        text: input.passages.join("\n"),
        passages: input.passages.map((text, index) => ({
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
          sourceCollectionId: "src_cold_start",
          importBatchId: "imp_cold_start",
          evidenceId: input.evidenceId,
          parseJobId: extractionId,
          lane: "local",
          parser: localExtractorIdentity,
          outputHash: derivative.contentHash,
          outputMediaType: extractionMediaType,
          completedAt: sourcedNow
        }
      });
      sourceEventIds.push(ingested.id, linked.id);
      inputArtifactHashes.push(stored.contentHash);
    };

    const rosterRows = Array.from({ length: 200 }, (_, index) =>
      `Detention roster row ${index}: County ${index % 12}, Agency ${index % 7}, bed minimum billing contract line ${index}.`
    );
    await ingestDoc({
      evidenceId: "ev_roster_dominant",
      label: "county_detention_roster.csv",
      mediaType: "text/csv",
      sourceBytes: Buffer.from(rosterRows.join("\n"), "utf8"),
      passages: rosterRows
    });
    const narrativeDocs = [
      {
        evidenceId: "ev_agreement_01",
        label: "IGSA-24-0117_Detention_Agreement.pdf",
        text: "Agreement IGSA-24-0117 establishes a guaranteed daily minimum of 450 detention beds."
      },
      {
        evidenceId: "ev_invoice_02",
        label: "Harbor_Transport_Invoice.pdf",
        text: "Harbor Transport invoice charges quarterly detention transport and bed fees."
      },
      {
        evidenceId: "ev_memo_03",
        label: "Sheriff_Staffing_Memo.pdf",
        text: "Sheriff staffing memo documents open detention facility shift vacancies."
      },
      {
        evidenceId: "ev_reply_04",
        label: "Records_Custodian_Reply.txt",
        text: "Records custodian reply confirms missing detention agreement amendments."
      }
    ] as const;
    for (const doc of narrativeDocs) {
      await ingestDoc({
        evidenceId: doc.evidenceId,
        label: doc.label,
        mediaType: "text/plain",
        sourceBytes: Buffer.from(doc.text, "utf8"),
        passages: [doc.text]
      });
    }
    const restrictedBytes = Buffer.from("Restricted whistleblower interview notes on county detention.");
    await ingestDoc({
      evidenceId: "ev_quarantined_05",
      label: "Whistleblower_Confidential_Notes.txt",
      mediaType: "text/plain",
      sourceBytes: restrictedBytes,
      passages: [restrictedBytes.toString("utf8")]
    });
    await new GovernanceService({ ledger: handle.ledger, actor: operator }).quarantineEvidence({
      evidenceId: "ev_quarantined_05",
      quarantineId: "quarantine_cold_start_mounted",
      quarantinedBy: operator.id,
      reason: "Restricted draft.",
      lockLevel: "workflow"
    });

    const transport = new InMemoryHelixGraphTransport();
    await rebuildHelixFromLedger({
      databaseName,
      transport,
      events: await handle.ledger.readAll(),
      blobStore,
      derivativeStore
    });
    let markerReads = 0;
    let passageSearchReads = 0;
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
          const returns = query.read.returns;
          const binding = returns[0]!;
          if (binding === "marker") markerReads += 1;
          if (binding === "documentaryGaps") return { documentaryGaps: [], producers: [] } as R;
          if (returns.every(name => name === "passages" || name.startsWith("passages_")) && json.includes("text_search_nodes")) {
            const nodes = await transport.findNodesByLabel(databaseName, "Passage");
            const entryByName = new Map(
              (query.read.entries ?? []).flatMap((entry) =>
                typeof entry.query?.name === "string" ? [[entry.query.name, entry.query.root] as const] : []
              )
            );
            const output: Record<string, unknown> = {};
            for (const name of returns) {
              passageSearchReads += 1;
              const entryJson = JSON.stringify(entryByName.get(name) ?? {});
              const queryText = JSON.parse(`"${/"query_text":\{"value":\{"string":"((?:[^"\\]|\\.)*)"\}\}/.exec(entryJson)?.[1] ?? ""}"`) as string;
              const kMatch = /"k":\{"literal":(\d+)\}/.exec(entryJson);
              const k = kMatch === null ? 20 : Number(kMatch[1]);
              const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
              const allowed = /"string_array":(\[[^\]]*\])/.exec(entryJson);
              const candidates = allowed === null ? undefined : JSON.parse(allowed[1]!) as string[];
              output[name] = nodes
                .filter(node => candidates === undefined || candidates.includes(String(node.properties.extractionId)))
                .map(node => ({
                  node,
                  score: terms.filter(term => String(node.properties.text).toLowerCase().includes(term)).length +
                    (node.properties.evidenceId === "ev_roster_dominant" ? 5 : 0)
                }))
                .filter(entry => entry.score > 0)
                .sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey))
                .slice(0, k)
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
          const labels: Record<string, string> = { nodes: WATERMARK_NODE_LABEL, marker: "InvestigativeProjection", gaps: "Document" };
          if (labels[binding] === undefined) throw new Error(`Unexpected graph query ${binding}.`);
          const nodes = await transport.findNodesByLabel(databaseName, labels[binding]!);
          return { [binding]: nodes.map(node => ({ $label: node.label, ...node.properties })) } as R;
        }
      }
    };

    const taskId = "task_cold_start_planner";
    const created = await setup.createTask({
      taskId,
      title: "Investigate county detention agreements, bed minimums, and vendor invoices",
      requestedBy: actor.id,
      priority: "normal",
      sourceEventIds,
      inputArtifactHashes
    });
    expect(created.ok).toBe(true);
    const supervision = createResidentSupervisionRuntime({
      runtimeHandle: handle,
      actor,
      now: () => sourcedNow,
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        const advisory = task as unknown as { readonly taskId: string; readonly runId: string };
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: advisory.taskId,
          runId: advisory.runId,
          runType: "investigation-planner",
          investigationId: "inv_cold_start_001"
        });
      },
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
        handle,
        now: () => sourcedNow,
        operator,
        specialistGraph: graph
      })
    });
    mountedSupervisions.push(supervision);

    const result = await supervision.executeSourcedInvestigation({
      taskId,
      runId: "run_cold_start_planner",
      runType: "investigation-planner",
      investigationId: "inv_cold_start_001"
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };
    expect(result.recorded.handoff.status).toBe("ready-for-review");
    const artifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
    const plan = await readMountedSourcedOutputArtifact(handle, artifact!.artifactHash) as {
      contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
      promptArtifactHash: `sha256:${string}`;
    };
    const corpusRef = plan.contextPackRefs.find(ref => ref.contextPackId === "corpus-passages.v1");
    const pack = await readMountedSourcedOutputArtifact(handle, corpusRef!.contentHash) as {
      status: string;
      queryPlan: { exact: string[]; bm25: string[] };
      passages: readonly { evidenceId: string; text: string }[];
      omitted: { governance: number; budget: number };
    };
    expect(pack.status).toBe("bound");
    const serializedPlan = JSON.stringify(pack.queryPlan);
    expect(serializedPlan).toContain("IGSA-24-0117");
    expect(serializedPlan).toContain("Harbor Transport Invoice");
    expect(serializedPlan).toContain("Sheriff Staffing Memo");
    expect(serializedPlan).toContain("Records Custodian Reply");
    expect(serializedPlan).not.toContain("imp_cold_start");
    expect(serializedPlan).not.toContain("imp cold start");
    expect(serializedPlan).not.toContain("county_records/2026");
    expect(serializedPlan).not.toContain("Whistleblower");
    const countsByDoc = new Map<string, number>();
    for (const passage of pack.passages) {
      countsByDoc.set(passage.evidenceId, (countsByDoc.get(passage.evidenceId) ?? 0) + 1);
    }
    for (const doc of narrativeDocs) {
      expect(countsByDoc.get(doc.evidenceId)).toBe(1);
    }
    expect(countsByDoc.get("ev_roster_dominant")).toBeLessThanOrEqual(4);
    expect(countsByDoc.has("ev_quarantined_05")).toBe(false);
    expect(pack.omitted.governance).toBe(1);
    expect(passageSearchReads).toBeGreaterThan(markerReads);

    const prompt = await readMountedSourcedOutputArtifact(handle, plan.promptArtifactHash) as { text: string };
    for (const doc of narrativeDocs) expect(prompt.text).toContain(doc.text);
    expect(prompt.text).not.toContain("Whistleblower");
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("cites a short offered passage verbatim in the local mounted planner output", async () => {
    const corpus = await mountedPlannerCorpusFixture({ passageText: "Date 5/1/24" });
    const result = await corpus.fixture.supervision.executeSourcedInvestigation({
      taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };
    expect(result.recorded.handoff.status).toBe("ready-for-review");
    const artifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
    const plan = await readMountedSourcedOutputArtifact(corpus.fixture.handle, artifact!.artifactHash) as {
      claims: readonly { quote: string }[]; claimAudit: unknown;
    };
    expect(plan.claims.map(claim => claim.quote)).toEqual(["Date 5/1/24"]);
    expect(plan.claimAudit).toEqual({ offeredPassageCount: 1, citedClaimCount: 1, droppedClaimCount: 0 });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("stops a mounted planner run when a Helix corpus passage is altered", async () => {
    const corpus = await mountedPlannerCorpusFixture({ titleSearchMisses: true });
    corpus.change.current = "altered";
    await expect(corpus.fixture.supervision.executeSourcedInvestigation({
      taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    })).rejects.toThrow(/does not match a safe canonical passage/);
    const events = await corpus.fixture.handle.ledger.readAll();
    const types = events.map(event => event.type);
    expect(types).not.toContain("agent.model-invocation.requested");
    expect(types).not.toContain("agent.specialist-handoff.recorded");
    expect(events.find(event => event.type === "agent.specialist-run.failed")?.payload).toMatchObject({
      runId: corpus.fixture.plannerRunId, category: "stale-source", retryable: false
    });
    expect(events.find(event => event.type === "agent.task.orchestration.failed")?.payload).toMatchObject({
      taskId: corpus.fixture.plannerTaskId, category: "stale-source", retryable: false
    });
    expect(events.filter(event => event.type === "agent.task.status.changed").at(-1)?.payload).toMatchObject({
      taskId: corpus.fixture.plannerTaskId, status: "failed"
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("memoizes corpus-passages.v1 to a single Helix search wave per mounted planner run", async () => {
    const corpus = await mountedPlannerCorpusFixture();
    const result = await corpus.fixture.supervision.executeSourcedInvestigation({
      taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { recorded: { handoff: { status: string } } };
    expect(result.recorded.handoff.status).toBe("ready-for-review");
    expect(corpus.searches.length).toBeGreaterThan(0);
    expect(corpus.searches.length).toBe(new Set(corpus.searches).size);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("stops a mounted planner run before model invocation when selected evidence finishes parsing after prompt preparation", async () => {
    let parseCompletedAfterPrompt = false;
    const corpus = await mountedPlannerCorpusFixture({
      beforePromptArtifactWriteForTest: async () => {
        const ledger = corpus.fixture.handle.ledger;
        const mount = corpus.fixture.handle.mountedWorkspace!;
        const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
        const original = (await ledger.readAll()).find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
          event.type === "evidence.ingested" && event.payload.evidenceId === corpus.fixture.evidenceId);
        if (original === undefined) throw new Error("Expected selected evidence ingestion event.");
        const lateText = "Late OCR completion passage confirming 600 contracted beds per day.";
        const lateExtractionId = "parse_planner_corpus_late_ocr";
        const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
          schemaVersion: "evidence-extraction.v1",
          extractionId: lateExtractionId,
          evidenceId: corpus.fixture.evidenceId,
          sourceContentHash: original.payload.contentHash,
          extractor: localExtractorIdentity,
          format: "text",
          text: lateText,
          passages: [{ locator: { kind: "text", block: 1, start: 0, end: lateText.length }, text: lateText }]
        })));
        await ledger.append({
          type: "ingestion.parse.completed",
          version: 1,
          streamId: lateExtractionId,
          context: { ...original.context, actor: { id: "actor_late_ocr", kind: "system", label: "Late OCR" } },
          payload: {
            sourceCollectionId: "src_sourced_factory",
            importBatchId: "imp_sourced_factory",
            evidenceId: corpus.fixture.evidenceId,
            parseJobId: lateExtractionId,
            lane: "local",
            parser: localExtractorIdentity,
            outputHash: derivative.contentHash,
            outputMediaType: extractionMediaType,
            completedAt: corpus.fixture.now()
          }
        });
        await corpus.rebuild();
        parseCompletedAfterPrompt = true;
      }
    });
    await expect(corpus.fixture.supervision.executeSourcedInvestigation({
      taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    })).rejects.toThrow();
    expect(parseCompletedAfterPrompt).toBe(true);
    expect(corpus.searches.length).toBeGreaterThan(0);
    expect(corpus.searches.length).toBe(new Set(corpus.searches).size);
    const events = await corpus.fixture.handle.ledger.readAll();
    const types = events.map(event => event.type);
    expect(types).not.toContain("agent.model-invocation.requested");
    expect(types).not.toContain("agent.specialist-handoff.recorded");
    expect(events.find(event => event.type === "agent.specialist-run.failed")?.payload).toMatchObject({
      runId: corpus.fixture.plannerRunId, category: "stale-source", retryable: false
    });
    expect(events.find(event => event.type === "agent.task.orchestration.failed")?.payload).toMatchObject({
      taskId: corpus.fixture.plannerTaskId, category: "stale-source", retryable: false
    });
    expect(events.filter(event => event.type === "agent.task.status.changed").at(-1)?.payload).toMatchObject({
      taskId: corpus.fixture.plannerTaskId, status: "failed"
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each([true, false])("skips evidence whose canonical extraction has credential-shaped text instead of aborting mounted planning (title search misses: %s)", async (titleSearchMisses) => {
    const corpus = await mountedPlannerCorpusFixture({
      extraPassages: ["Procurement setup note. GITHUB_TOKEN=fixture-sensitive-value"],
      titleSearchMisses
    });
    const result = await corpus.fixture.supervision.executeSourcedInvestigation({
      taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };
    expect(result.recorded.handoff.status).toBe("ready-for-review");
    const artifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
    const plan = await readMountedSourcedOutputArtifact(corpus.fixture.handle, artifact!.artifactHash) as {
      contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
      promptArtifactHash: `sha256:${string}`;
    };
    const corpusRef = plan.contextPackRefs.find(ref => ref.contextPackId === "corpus-passages.v1");
    const pack = await readMountedSourcedOutputArtifact(corpus.fixture.handle, corpusRef!.contentHash);
    expect(pack).toMatchObject({ status: "bound", passages: [] });
    const prompt = await readMountedSourcedOutputArtifact(corpus.fixture.handle, plan.promptArtifactHash) as { text: string };
    expect(prompt.text).not.toContain("fixture-sensitive-value");
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("stops a cloud planner send when evidence is marked credential-risk after the prompt is prepared", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker KILO for the planner."),
      beforePromptArtifactWriteForTest: async () => {
        await new GovernanceService({ ledger: fixture.handle.ledger, actor: operator }).classifyEvidence({
          evidenceId: fixture.evidenceId,
          policy: activeGovernancePolicyRef(await fixture.handle.ledger.readAll()),
          classifier: { actorId: operator.id, kind: "human", label: operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic late credential-risk marker." }]
        });
      }
    });
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      await expect(fixture.supervision.executeSourcedInvestigation({
        taskId: fixture.plannerTaskId, runId: fixture.plannerRunId, runType: "investigation-planner",
        investigationId: "inv_sourced_factory_001"
      })).rejects.toThrow();
      expect(modelFetch).not.toHaveBeenCalled();
      const events = await fixture.handle.ledger.readAll();
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining(["agent.model-invocation.requested"]));
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining(["agent.model-invocation.failed"]));
      expect(events.find(event => event.type === "agent.specialist-run.failed")?.payload).toMatchObject({
        runId: fixture.plannerRunId, category: "stale-source", retryable: false
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each([
    ["withholds credential-risk source text from a cloud planner run without a graph", "credential-risk"],
    ["withholds credential-shaped source text from a cloud planner run without a graph", "credential-shaped"],
    ["sends redaction-required source text to a cloud planner run without a graph", "redaction-required"],
    ["withholds source text that matches quarantined evidence byte for byte from a cloud planner run", "quarantined-copy"],
    ["sends source text when a matching evidence copy is not restricted", "unrestricted-copy"]
  ] as const)("%s", async (_name, sourceState) => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const copied = sourceState === "quarantined-copy" || sourceState === "unrestricted-copy";
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from(sourceState === "credential-shaped"
        ? "Synthetic vendor setup note. GITHUB_TOKEN=fixture-sensitive-value"
        : copied ? "mounted resident sourced evidence bytes" : "Synthetic vendor ledger note marker KILO for the planner."),
      ...(copied ? { secondEvidence: "undated" as const, secondEvidenceSameSourceBytes: true } : {})
    });
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const governance = new GovernanceService({ ledger: fixture.handle.ledger, actor: operator });
      if (sourceState === "credential-risk") {
        await governance.classifyEvidence({
          evidenceId: fixture.evidenceId,
          policy: activeGovernancePolicyRef(await fixture.handle.ledger.readAll()),
          classifier: { actorId: operator.id, kind: "human", label: operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
        });
      }
      if (sourceState === "redaction-required") {
        await governance.applyEvidenceRedaction({
          evidenceId: fixture.evidenceId, redactionId: "redaction_synthetic_002", appliedBy: operator.id,
          rationale: "Synthetic redaction-required marker."
        });
      }
      if (sourceState === "quarantined-copy") {
        await governance.quarantineEvidence({
          evidenceId: fixture.secondEvidenceId!, quarantineId: "quarantine_synthetic_copy", quarantinedBy: operator.id,
          reason: "Synthetic quarantine of a duplicate upload.", lockLevel: "workflow"
        });
      }
      await fixture.supervision.executeSourcedInvestigation({
        taskId: fixture.plannerTaskId, runId: fixture.plannerRunId, runType: "investigation-planner",
        investigationId: "inv_sourced_factory_001"
      });
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const sent = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      if (sourceState === "redaction-required") {
        expect(sent).toContain("marker KILO");
      } else if (sourceState === "unrestricted-copy") {
        expect(sent).toContain("mounted resident sourced evidence bytes");
      } else if (sourceState === "quarantined-copy") {
        expect(sent).toContain(`Evidence ${fixture.evidenceId} source text is withheld from model input.`);
        expect(sent).not.toContain("mounted resident sourced evidence bytes");
      } else {
        if (sourceState === "credential-risk") expect(sent).toContain("credential_risk");
        expect(sent).toContain(`Evidence ${fixture.evidenceId} source text is withheld from model input.`);
        expect(sent).not.toContain("fixture-sensitive-value");
        expect(sent).not.toContain("marker KILO");
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each([
    ["sends an unreviewed passage to a cloud planner run without a per-send approval", "unreviewed"],
    ["sends a redaction-required passage to a cloud planner run without a per-send approval", "redaction-required"],
    ["drops credential-risk evidence from a cloud planner run with a graph and carries on", "credential-risk"]
  ] as const)("%s", async (_name, governanceState) => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const modelFetch = vi.fn(async (_url?: unknown, _init?: { body?: unknown }) => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const corpus = await mountedPlannerCorpusFixture({ operator });
      const ledger = corpus.fixture.handle.ledger;
      const governance = new GovernanceService({ ledger, actor: operator });
      if (governanceState === "redaction-required") {
        await governance.applyEvidenceRedaction({
          evidenceId: corpus.fixture.evidenceId, redactionId: "redaction_synthetic_001", appliedBy: operator.id,
          rationale: "Synthetic redaction-required marker."
        });
      }
      if (governanceState === "credential-risk") {
        await governance.classifyEvidence({
          evidenceId: corpus.fixture.evidenceId,
          policy: activeGovernancePolicyRef(await ledger.readAll()),
          classifier: { actorId: operator.id, kind: "human", label: operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
        });
      }
      await corpus.rebuild();
      modelFetch.mockImplementation(async (_url?: unknown, init?: { body?: unknown }) => new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify({
          claims: offeredPassageClaims(String(init?.body ?? "")),
          planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
          objectiveRefs: ["inv_sourced_factory_001"],
          gapIds: ["gap_sourced_factory_planner"],
          prioritizedGaps: [{
            gapId: "gap_sourced_factory_planner", priority: "high", linkedEvidenceRefs: [corpus.fixture.evidenceId],
            timelineRefs: [], contradictionRefs: [],
            rationale: "The selected evidence leaves a bounded question for investigator review.",
            dependencyRefs: ["inv_sourced_factory_001"]
          }],
          taskCandidates: [{
            taskId: "task_candidate_sourced_factory_planner",
            summary: "Review the selected evidence and document the remaining investigation gap.",
            priorityRationale: "This local review preserves provenance before any later action.",
            linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
            approvalRequirements: ["human-review"]
          }],
          prrDrafts: [],
          safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
        }) } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }), { status: 200 }));

      const execution = corpus.fixture.supervision.executeSourcedInvestigation({
        taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId, runType: "investigation-planner",
        investigationId: "inv_sourced_factory_001"
      });
      const result = await execution as { recorded: { handoff: { status: string } } };

      expect(result.recorded.handoff.status).toBe("ready-for-review");
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const events = await ledger.readAll();
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining(["agent.tool.requested", "agent.tool.approved"]));
      const audit = events.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested" && event.payload.runId === corpus.fixture.plannerRunId);
      const corpusRef = audit?.payload.contextPackRefs?.find(ref => ref.contextPackId === "corpus-passages.v1");
      expect(corpusRef).toBeDefined();
      const sent = JSON.parse(String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body)) as { messages: readonly { content: string }[] };
      const sentText = sent.messages.map(message => message.content).join("\n");
      expect(sentText).toContain(`Content hash: ${corpusRef!.contentHash}`);
      if (governanceState === "credential-risk") {
        expect(sentText).toContain("passages: 0");
        expect(sentText).not.toContain("guaranteed minimum of 450 beds");
      } else {
        expect(sentText).toContain(`Corpus passage 1 text: ${JSON.stringify(corpus.passageText)}`);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("withholds a near-duplicate 20KB document sharing byte-identical and whitespace-altered segments from cloud planner corpus-passages, prompt, and HTTP body", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const makeSegment = (index: number) => {
      const core = `Mounted investigation audit ledger segment NEAR-DUP-${String(index).padStart(2, "0")} recording quarterly regional procurement verification, equipment custody logs, and compliance sign-off records.`;
      return `${core} ${core} ${core} ${core} ${core} ${core}`;
    };
    const sharedSegments = Array.from({ length: 19 }, (_, index) => makeSegment(index + 1));
    const restrictedHeader = "Synthetic Regional Filing Copy Alpha — Internal Audit Draft Version 1.0 — Custody Docket Reference 2026-ALPHA-001.";
    const selectedHeader = "Synthetic Regional Filing Copy Bravo — External Archive Release Version 2.0 — Custody Docket Reference 2026-BRAVO-999.";
    const restrictedPassages = [restrictedHeader, ...sharedSegments];
    const selectedPassages = [
      selectedHeader,
      ...sharedSegments.slice(0, 15),
      ...sharedSegments.slice(15).map((segment) => `  ${segment.replace(/ /g, "   \n  ")}  `)
    ];
    expect(Buffer.byteLength(restrictedPassages.join("\n\n"), "utf8")).toBeGreaterThan(18_000);
    const modelFetch = vi.fn(async (_url?: unknown, init?: { body?: unknown }) => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({
        claims: offeredPassageClaims(String(init?.body ?? "")),
        planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
        objectiveRefs: ["inv_sourced_factory_001"],
        gapIds: ["gap_sourced_factory_planner"],
        prioritizedGaps: [{
          gapId: "gap_sourced_factory_planner", priority: "high", linkedEvidenceRefs: [corpus.fixture.evidenceId],
          timelineRefs: [], contradictionRefs: [],
          rationale: "The selected evidence leaves a bounded question for investigator review.",
          dependencyRefs: ["inv_sourced_factory_001"]
        }],
        taskCandidates: [{
          taskId: "task_candidate_sourced_factory_planner",
          summary: "Review the selected evidence and document the remaining investigation gap.",
          priorityRationale: "This local review preserves provenance before any later action.",
          linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
          approvalRequirements: ["human-review"]
        }],
        prrDrafts: [],
        safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
      }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const corpus = await mountedPlannerCorpusFixture({
      operator,
      passageText: selectedPassages[0]!,
      extraPassages: selectedPassages.slice(1)
    });
    try {
      const mount = corpus.fixture.handle.mountedWorkspace!;
      const ledger = corpus.fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const restrictedBytes = Buffer.from(restrictedPassages.join("\n\n"), "utf8");
      const storedBytes = await blobStore.put(restrictedBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_restricted_near_dup",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_restricted_near_dup", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_restricted_near_dup", source: { kind: "file", label: "restricted-near-dup.txt" },
          contentHash: storedBytes.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
        }
      });
      const restrictedArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_restricted_near_dup",
        evidenceId: "ev_restricted_near_dup", sourceContentHash: storedBytes.contentHash,
        extractor: localExtractorIdentity, format: "text", text: restrictedPassages.join("\n\n"),
        passages: restrictedPassages.map((text, index) => ({ locator: { kind: "text", block: index + 1, start: 0, end: text.length }, text }))
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_restricted_near_dup",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_restricted_near_dup", parseJobId: "parse_ev_restricted_near_dup",
          lane: "local", parser: localExtractorIdentity, outputHash: restrictedArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_restricted_near_dup", quarantineId: "quarantine_near_dup_e2e",
        quarantinedBy: operator.id, reason: "Synthetic quarantine of near-duplicate original.", lockLevel: "workflow"
      });
      await corpus.rebuild();

      const result = await corpus.fixture.supervision.executeSourcedInvestigation({
        taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };

      expect(result.recorded.handoff.status).toBe("ready-for-review");
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const planArtifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
      const plan = await readMountedSourcedOutputArtifact(corpus.fixture.handle, planArtifact!.artifactHash) as {
        contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
        promptArtifactHash: `sha256:${string}`;
      };
      const corpusRef = plan.contextPackRefs.find(ref => ref.contextPackId === "corpus-passages.v1");
      const pack = await readMountedSourcedOutputArtifact(corpus.fixture.handle, corpusRef!.contentHash) as {
        passages: readonly unknown[]; omitted: { governance: number };
      };
      expect(pack.passages).toEqual([]);
      expect(pack.omitted.governance).toBeGreaterThanOrEqual(1);
      const prompt = await readMountedSourcedOutputArtifact(corpus.fixture.handle, plan.promptArtifactHash) as { text: string };
      expect(prompt.text).not.toContain("NEAR-DUP-");
      expect(prompt.text).not.toContain("2026-BRAVO-999");
      const rawHttpBody = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(rawHttpBody).not.toContain("NEAR-DUP-");
      expect(rawHttpBody).not.toContain("2026-BRAVO-999");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("withholds embedded restricted passages inside a 20-segment unrestricted packet in corpus-passages.v1 while keeping unrelated passages usable", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const restrictedSeg1 = "Plan the mounted investigation Agreement IGSA-24-0117 note EMBED-LOCK-01 documenting restricted site security protocol alpha.";
    const restrictedSeg2 = "Plan the mounted investigation Agreement IGSA-24-0117 note EMBED-LOCK-02 documenting restricted site security protocol bravo.";
    const restrictedSeg2Whitespace = "  Plan  the  mounted  investigation\nAgreement  IGSA-24-0117  note  EMBED-LOCK-02\tdocumenting restricted site security protocol bravo. ";
    const usablePassage = "Plan the mounted investigation Agreement IGSA-24-0117 public docket CLEAN-PACKET-03 listing municipal road maintenance hours.";
    const fillerPassages = Array.from({ length: 17 }, (_, index) =>
      `Archived municipal zoning appendix entry FILLER-SECTION-${String(index + 1).padStart(2, "0")} covering routine sidewalk permits and drainage inspections.`
    );
    const packetPassages = [restrictedSeg1, restrictedSeg2Whitespace, usablePassage, ...fillerPassages];
    const modelFetch = vi.fn(async (_url?: unknown, init?: { body?: unknown }) => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({
        claims: offeredPassageClaims(String(init?.body ?? "")),
        planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
        objectiveRefs: ["inv_sourced_factory_001"],
        gapIds: ["gap_sourced_factory_planner"],
        prioritizedGaps: [{
          gapId: "gap_sourced_factory_planner", priority: "high", linkedEvidenceRefs: [corpus.fixture.evidenceId],
          timelineRefs: [], contradictionRefs: [],
          rationale: "The selected evidence leaves a bounded question for investigator review.",
          dependencyRefs: ["inv_sourced_factory_001"]
        }],
        taskCandidates: [{
          taskId: "task_candidate_sourced_factory_planner",
          summary: "Review the selected evidence and document the remaining investigation gap.",
          priorityRationale: "This local review preserves provenance before any later action.",
          linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
          approvalRequirements: ["human-review"]
        }],
        prrDrafts: [],
        safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
      }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const corpus = await mountedPlannerCorpusFixture({
      operator,
      passageText: packetPassages[0]!,
      extraPassages: packetPassages.slice(1)
    });
    try {
      const mount = corpus.fixture.handle.mountedWorkspace!;
      const ledger = corpus.fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const smallBytes = Buffer.from(`${restrictedSeg1}\n\n${restrictedSeg2}`, "utf8");
      const storedSmall = await blobStore.put(smallBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_small_embedded",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_small_embedded", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_small_embedded", source: { kind: "file", label: "small-embedded.txt" },
          contentHash: storedSmall.contentHash, mediaType: "text/plain", sizeBytes: smallBytes.byteLength
        }
      });
      const smallArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_small_embedded",
        evidenceId: "ev_small_embedded", sourceContentHash: storedSmall.contentHash,
        extractor: localExtractorIdentity, format: "text", text: `${restrictedSeg1}\n\n${restrictedSeg2}`,
        passages: [
          { locator: { kind: "text", block: 1, start: 0, end: restrictedSeg1.length }, text: restrictedSeg1 },
          { locator: { kind: "text", block: 2, start: restrictedSeg1.length + 2, end: restrictedSeg1.length + 2 + restrictedSeg2.length }, text: restrictedSeg2 }
        ]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_small_embedded",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_small_embedded", parseJobId: "parse_ev_small_embedded",
          lane: "local", parser: localExtractorIdentity, outputHash: smallArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_small_embedded", quarantineId: "quarantine_small_embedded",
        quarantinedBy: operator.id, reason: "Synthetic quarantine of embedded 2-segment doc.", lockLevel: "workflow"
      });
      await corpus.rebuild();

      const result = await corpus.fixture.supervision.executeSourcedInvestigation({
        taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };

      expect(result.recorded.handoff.status).toBe("ready-for-review");
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const planArtifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
      const plan = await readMountedSourcedOutputArtifact(corpus.fixture.handle, planArtifact!.artifactHash) as {
        contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
        promptArtifactHash: `sha256:${string}`;
      };
      const corpusRef = plan.contextPackRefs.find(ref => ref.contextPackId === "corpus-passages.v1");
      const pack = await readMountedSourcedOutputArtifact(corpus.fixture.handle, corpusRef!.contentHash) as {
        passages: readonly { text: string }[]; omitted: { governance: number };
      };
      expect(pack.passages.map((passage) => passage.text)).toContain(usablePassage);
      expect(pack.passages.every((passage) => !passage.text.includes("EMBED-LOCK-"))).toBe(true);
      expect(pack.omitted.governance).toBe(2);
      const prompt = await readMountedSourcedOutputArtifact(corpus.fixture.handle, plan.promptArtifactHash) as { text: string };
      expect(prompt.text).toContain("CLEAN-PACKET-03");
      expect(prompt.text).not.toContain("EMBED-LOCK-01");
      expect(prompt.text).not.toContain("EMBED-LOCK-02");
      const rawHttpBody = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(rawHttpBody).toContain("CLEAN-PACKET-03");
      expect(rawHttpBody).not.toContain("EMBED-LOCK-01");
      expect(rawHttpBody).not.toContain("EMBED-LOCK-02");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("does not falsely withhold unrelated evidence sharing short boilerplate headers like Page 1 of 5", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const boilerplate = "Page 1 of 5";
    const restrictedBody = "Confidential quarterly facility security audit note RESTRICTED-BOILER-01 not for external disclosure.";
    const cleanBody = "Plan the mounted investigation public procurement summary CLEAN-BOILER-02 for district fleet repairs.";
    const modelFetch = vi.fn(async (_url?: unknown, init?: { body?: unknown }) => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify({
        claims: offeredPassageClaims(String(init?.body ?? "")),
        planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
        objectiveRefs: ["inv_sourced_factory_001"],
        gapIds: ["gap_sourced_factory_planner"],
        prioritizedGaps: [{
          gapId: "gap_sourced_factory_planner", priority: "high", linkedEvidenceRefs: [corpus.fixture.evidenceId],
          timelineRefs: [], contradictionRefs: [],
          rationale: "The selected evidence leaves a bounded question for investigator review.",
          dependencyRefs: ["inv_sourced_factory_001"]
        }],
        taskCandidates: [{
          taskId: "task_candidate_sourced_factory_planner",
          summary: "Review the selected evidence and document the remaining investigation gap.",
          priorityRationale: "This local review preserves provenance before any later action.",
          linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
          approvalRequirements: ["human-review"]
        }],
        prrDrafts: [],
        safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
      }) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const corpus = await mountedPlannerCorpusFixture({
      operator,
      passageText: boilerplate,
      extraPassages: [cleanBody]
    });
    try {
      const mount = corpus.fixture.handle.mountedWorkspace!;
      const ledger = corpus.fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const restrictedBytes = Buffer.from(`${boilerplate}\n\n${restrictedBody}`, "utf8");
      const storedBytes = await blobStore.put(restrictedBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_boiler_restricted",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_boiler_restricted", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_boiler_restricted", source: { kind: "file", label: "boiler-restricted.txt" },
          contentHash: storedBytes.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
        }
      });
      const restrictedArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_boiler_restricted",
        evidenceId: "ev_boiler_restricted", sourceContentHash: storedBytes.contentHash,
        extractor: localExtractorIdentity, format: "text", text: `${boilerplate}\n\n${restrictedBody}`,
        passages: [
          { locator: { kind: "text", block: 1, start: 0, end: boilerplate.length }, text: boilerplate },
          { locator: { kind: "text", block: 2, start: boilerplate.length + 2, end: boilerplate.length + 2 + restrictedBody.length }, text: restrictedBody }
        ]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_boiler_restricted",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_boiler_restricted", parseJobId: "parse_ev_boiler_restricted",
          lane: "local", parser: localExtractorIdentity, outputHash: restrictedArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_boiler_restricted", quarantineId: "quarantine_boiler",
        quarantinedBy: operator.id, reason: "Synthetic quarantine with shared short boilerplate.", lockLevel: "workflow"
      });
      await corpus.rebuild();

      const result = await corpus.fixture.supervision.executeSourcedInvestigation({
        taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      }) as { recorded: { handoff: { status: string; outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };

      expect(result.recorded.handoff.status).toBe("ready-for-review");
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const planArtifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
      const plan = await readMountedSourcedOutputArtifact(corpus.fixture.handle, planArtifact!.artifactHash) as {
        contextPackRefs: readonly { contextPackId: string; contentHash: `sha256:${string}` }[];
      };
      const corpusRef = plan.contextPackRefs.find(ref => ref.contextPackId === "corpus-passages.v1");
      const pack = await readMountedSourcedOutputArtifact(corpus.fixture.handle, corpusRef!.contentHash) as {
        passages: readonly { text: string }[]; omitted: { governance: number };
      };
      expect(pack.passages.map((passage) => passage.text)).toContain(cleanBody);
      expect(pack.omitted.governance).toBe(0);
      const rawHttpBody = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(rawHttpBody).toContain("CLEAN-BOILER-02");
      expect(rawHttpBody).not.toContain("RESTRICTED-BOILER-01");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("trips the pre-send model-input fence when an embedded restricted segment is quarantined after prompt preparation", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const embeddedSeg1 = "Plan the mounted investigation late-fence note LATE-EMBED-01 describing restricted site procedures.";
    const embeddedSeg2 = "Plan the mounted investigation late-fence note LATE-EMBED-02 describing restricted vendor keys.";
    const fillerPassages = Array.from({ length: 18 }, (_, index) =>
      `Archived public facilities calendar entry LATE-FILLER-${String(index + 1).padStart(2, "0")} covering routine building inspections and utility logs.`
    );
    const packetPassages = [embeddedSeg1, embeddedSeg2, ...fillerPassages];
    let quarantineLateEmbedded: (() => Promise<void>) | undefined;
    let quarantineCalled = false;
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from(packetPassages.join("\n\n"), "utf8"),
      beforePromptArtifactWriteForTest: async () => {
        quarantineCalled = true;
        await quarantineLateEmbedded?.();
      }
    });
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const mount = fixture.handle.mountedWorkspace!;
      const ledger = fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const original = (await ledger.readAll()).find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
        event.type === "evidence.ingested" && event.payload.evidenceId === fixture.evidenceId);
      if (original === undefined) throw new Error("Selected evidence missing.");
      const packetArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_packet_late_fence",
        evidenceId: fixture.evidenceId, sourceContentHash: original.payload.contentHash,
        extractor: localExtractorIdentity, format: "text", text: packetPassages.join("\n\n"),
        passages: packetPassages.map((text, index) => ({ locator: { kind: "text", block: index + 1, start: 0, end: text.length }, text }))
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_packet_late_fence",
        context: original.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: fixture.evidenceId, parseJobId: "parse_ev_packet_late_fence",
          lane: "local", parser: localExtractorIdentity, outputHash: packetArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: original.context.occurredAt
        }
      });
      const smallBytes = Buffer.from(`${embeddedSeg1}\n\n${embeddedSeg2}`, "utf8");
      const storedSmall = await blobStore.put(smallBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_late_embedded",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_late_embedded", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_late_embedded", source: { kind: "file", label: "late-embedded.txt" },
          contentHash: storedSmall.contentHash, mediaType: "text/plain", sizeBytes: smallBytes.byteLength
        }
      });
      const smallArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_late_embedded",
        evidenceId: "ev_late_embedded", sourceContentHash: storedSmall.contentHash,
        extractor: localExtractorIdentity, format: "text", text: `${embeddedSeg1}\n\n${embeddedSeg2}`,
        passages: [
          { locator: { kind: "text", block: 1, start: 0, end: embeddedSeg1.length }, text: embeddedSeg1 },
          { locator: { kind: "text", block: 2, start: embeddedSeg1.length + 2, end: embeddedSeg1.length + 2 + embeddedSeg2.length }, text: embeddedSeg2 }
        ]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_late_embedded",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_late_embedded", parseJobId: "parse_ev_late_embedded",
          lane: "local", parser: localExtractorIdentity, outputHash: smallArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      quarantineLateEmbedded = async () => {
        await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
          evidenceId: "ev_late_embedded", quarantineId: "quarantine_late_embedded",
          quarantinedBy: operator.id, reason: "Synthetic late quarantine of embedded segments.", lockLevel: "workflow"
        });
      };

      await expect(fixture.supervision.executeSourcedInvestigation({
        taskId: fixture.plannerTaskId, runId: fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      })).rejects.toThrow();
      expect(quarantineCalled).toBe(true);
      expect(modelFetch).not.toHaveBeenCalled();
      const events = await ledger.readAll();
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining(["agent.model-invocation.requested"]));
      expect(events.find(event => event.type === "agent.specialist-run.failed")?.payload).toMatchObject({
        runId: fixture.plannerRunId, category: "stale-source", retryable: false
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("withholds embedded restricted segments in no-graph evidence-summary safeNarrative and fails closed on unreadable restricted extraction", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const restrictedSeg = "Synthetic restricted narrative clause NARRATIVE-LOCK-01 covering sealed internal audit records.";
    const selectedText = `${restrictedSeg}\n\n${Array.from({ length: 19 }, (_, index) =>
      `Synthetic public attachment paragraph NARRATIVE-PUBLIC-${String(index + 1).padStart(2, "0")} covering routine fleet scheduling.`
    ).join("\n\n")}`;
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from(selectedText, "utf8")
    });
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const mount = fixture.handle.mountedWorkspace!;
      const ledger = fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const restrictedBytes = Buffer.from(restrictedSeg, "utf8");
      const storedBytes = await blobStore.put(restrictedBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_restricted_narrative",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_restricted_narrative", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_restricted_narrative", source: { kind: "file", label: "restricted-narrative.txt" },
          contentHash: storedBytes.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
        }
      });
      const restrictedArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_restricted_narrative",
        evidenceId: "ev_restricted_narrative", sourceContentHash: storedBytes.contentHash,
        extractor: localExtractorIdentity, format: "text", text: restrictedSeg,
        passages: [{ locator: { kind: "text", block: 1, start: 0, end: restrictedSeg.length }, text: restrictedSeg }]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_restricted_narrative",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_restricted_narrative", parseJobId: "parse_ev_restricted_narrative",
          lane: "local", parser: localExtractorIdentity, outputHash: restrictedArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_restricted_narrative", quarantineId: "quarantine_narrative_seg",
        quarantinedBy: operator.id, reason: "Synthetic quarantine for narrative passage check.", lockLevel: "workflow"
      });

      await fixture.supervision.executeSourcedInvestigation({
        taskId: fixture.plannerTaskId, runId: fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      });
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const sent = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(sent).toContain(`Evidence ${fixture.evidenceId} source text is withheld from model input.`);
      expect(sent).not.toContain("NARRATIVE-LOCK-01");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("refuses a cloud sourced turn when selected evidence embeds a restricted segment in its sourced passage window", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-segment-operator-token";
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_API_KEY", "disposable-source-model-key");
    const restrictedSeg = "From: Morgan Vale\nDate: 2026-03-14\nRestricted sourced passage SOURCED-LOCK-01 covering sealed internal audit records.";
    const selectedText = `${restrictedSeg}\n\n${Array.from({ length: 19 }, (_, index) =>
      `Archived public attachment paragraph SOURCED-PUBLIC-${String(index + 1).padStart(2, "0")} covering routine fleet scheduling.`
    ).join("\n\n")}`;
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true,
      mediaType: "text/plain",
      sourceBytes: Buffer.from(selectedText, "utf8")
    });
    const modelFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    try {
      const mount = fixture.handle.mountedWorkspace!;
      const ledger = fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const restrictedBytes = Buffer.from(restrictedSeg, "utf8");
      const storedBytes = await blobStore.put(restrictedBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_restricted_sourced",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_restricted_sourced", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_restricted_sourced", source: { kind: "file", label: "restricted-sourced.txt" },
          contentHash: storedBytes.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
        }
      });
      const restrictedArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_restricted_sourced",
        evidenceId: "ev_restricted_sourced", sourceContentHash: storedBytes.contentHash,
        extractor: localExtractorIdentity, format: "text", text: restrictedSeg,
        passages: [{ locator: { kind: "text", block: 1, start: 0, end: restrictedSeg.length }, text: restrictedSeg }]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_restricted_sourced",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_restricted_sourced", parseJobId: "parse_ev_restricted_sourced",
          lane: "local", parser: localExtractorIdentity, outputHash: restrictedArtifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_restricted_sourced", quarantineId: "quarantine_sourced_seg",
        quarantinedBy: operator.id, reason: "Synthetic quarantine for sourced turn passage check.", lockLevel: "workflow"
      });

      const started = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ runType: "timeline-builder", runId: fixture.timelineRunId, evidenceIds: [fixture.evidenceId] })
      });
      expect(started.status, started.body).toBe(409);
      expect(started.body).not.toContain("SOURCED-LOCK-01");
      expect(modelFetch).not.toHaveBeenCalled();
      expect((await ledger.readAll()).some(event =>
        event.type === "agent.task.orchestration.claimed" && event.payload.taskId === fixture.timelineTaskId)).toBe(false);
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("fails a cloud planner run closed without calling the provider when a restricted extraction is unreadable", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const corpus = await mountedPlannerCorpusFixture({ operator });
    const modelFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const ledger = corpus.fixture.handle.ledger;
      const missingHash = `sha256:${createHash("sha256").update("missing-restricted-blob").digest("hex")}` as const;
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_unreadable_restricted",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_unreadable_restricted", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_unreadable_restricted", source: { kind: "file", label: "unreadable-restricted.txt" },
          contentHash: `sha256:${createHash("sha256").update("unreadable-source-bytes").digest("hex")}`,
          mediaType: "text/plain", sizeBytes: 64
        }
      });
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_unreadable_restricted",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_unreadable_restricted", parseJobId: "parse_ev_unreadable_restricted",
          lane: "local", parser: localExtractorIdentity, outputHash: missingHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_unreadable_restricted", quarantineId: "quarantine_unreadable_e2e",
        quarantinedBy: operator.id, reason: "Synthetic unreadable extraction quarantine.", lockLevel: "workflow"
      });

      await expect(corpus.fixture.supervision.executeSourcedInvestigation({
        taskId: corpus.fixture.plannerTaskId, runId: corpus.fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      })).rejects.toThrow();
      expect(modelFetch).not.toHaveBeenCalled();
      const events = await ledger.readAll();
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining(["agent.model-invocation.requested"]));
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("trips the pre-send model-input fence when a paragraph of an unextracted flattened excerpt is quarantined after prompt preparation", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const paragraphOne = "Synthetic unextracted paragraph ONE-FLATTEN-01 describing restricted regional custody scheduling procedures.";
    const paragraphTwo = "Synthetic unextracted paragraph TWO-FLATTEN-02 describing routine public fleet maintenance logs.";
    let quarantineParagraphOne: (() => Promise<void>) | undefined;
    let quarantineCalled = false;
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from(`${paragraphOne}\n\n${paragraphTwo}`, "utf8"),
      beforePromptArtifactWriteForTest: async () => {
        quarantineCalled = true;
        await quarantineParagraphOne?.();
      }
    });
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const mount = fixture.handle.mountedWorkspace!;
      const ledger = fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const restrictedBytes = Buffer.from(paragraphOne, "utf8");
      const storedRestricted = await blobStore.put(restrictedBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_late_flatten",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_late_flatten", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_late_flatten", source: { kind: "file", label: "late-flatten.txt" },
          contentHash: storedRestricted.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
        }
      });
      const artifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_late_flatten",
        evidenceId: "ev_late_flatten", sourceContentHash: storedRestricted.contentHash,
        extractor: localExtractorIdentity, format: "text", text: paragraphOne,
        passages: [{ locator: { kind: "text", block: 1, start: 0, end: paragraphOne.length }, text: paragraphOne }]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_late_flatten",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_late_flatten", parseJobId: "parse_ev_late_flatten",
          lane: "local", parser: localExtractorIdentity, outputHash: artifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      quarantineParagraphOne = async () => {
        await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
          evidenceId: "ev_late_flatten", quarantineId: "quarantine_late_flatten",
          quarantinedBy: operator.id, reason: "Synthetic late quarantine of flattened paragraph.", lockLevel: "workflow"
        });
      };

      await expect(fixture.supervision.executeSourcedInvestigation({
        taskId: fixture.plannerTaskId, runId: fixture.plannerRunId,
        runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
      })).rejects.toThrow();
      expect(quarantineCalled).toBe(true);
      expect(modelFetch).not.toHaveBeenCalled();
      const events = await ledger.readAll();
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining(["agent.model-invocation.requested"]));
      expect(events.find(event => event.type === "agent.specialist-run.failed")?.payload).toMatchObject({
        runId: fixture.plannerRunId, category: "stale-source", retryable: false
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("continues a policy-authorized sourced turn with the remaining clean file after raw-text filtering drops a restricted attachment", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-raw-filter-token";
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_API_KEY", "disposable-source-model-key");
    const cleanText = "From: Parker Reed\nDate: 2026-04-02\n\nClean sourced note CLEAN-CONT-01 documenting public dock hours.";
    const restrictedSeg = "Restricted sourced attachment segment RAW-DROP-01 covering sealed internal audit procedures.";
    const rawAttachmentText = `${restrictedSeg}\n\nSynthetic public footer paragraph RAW-FOOTER-02 covering routine dock hours.`;
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true,
      mediaType: "text/plain",
      sourceBytes: Buffer.from(cleanText, "utf8"),
      secondEvidence: "undated",
      secondSourceBytes: Buffer.from(rawAttachmentText, "utf8")
    });
    const modelFetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const packet = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
      const choice = packet.choices.find((entry: { evidenceId: string }) => entry.evidenceId === fixture.evidenceId);
      return new Response(JSON.stringify({ choices: [{ message: {
        role: "assistant", content: "Please review this clean source.",
        tool_calls: [{ id: "call_sourced_clean_cont", type: "function", function: {
          name: "select_graph_review_target",
          arguments: JSON.stringify({ choiceId: choice.id, assertion: {
            subjectRef: "Parker Reed", predicate: "stated", object: "public dock hours", confidence: 0.8,
            grounding: { claimKind: "reported-statement", sourceActor: "Parker Reed", asOfDate: "2026-04-02",
              quote: "Clean sourced note CLEAN-CONT-01 documenting public dock hours." }
          } })
        } }]
      } }] }));
    });
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    try {
      const mount = fixture.handle.mountedWorkspace!;
      const ledger = fixture.handle.ledger;
      const blobStore = new FileBlobStore(mount.paths.blobRoot);
      const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
      const restrictedBytes = Buffer.from(restrictedSeg, "utf8");
      const storedRestricted = await blobStore.put(restrictedBytes);
      const ingested = await ledger.append({
        type: "evidence.ingested", version: 1, streamId: "evidence_ev_raw_drop_restricted",
        context: {
          actor: operator, occurredAt: "2026-12-22T10:05:00.000Z",
          correlationId: "corr_ev_raw_drop_restricted", coreVersion: "0.1.0", packVersions: { core: "0.1.0" }
        },
        payload: {
          evidenceId: "ev_raw_drop_restricted", source: { kind: "file", label: "raw-drop-restricted.txt" },
          contentHash: storedRestricted.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
        }
      });
      const artifact = await derivativeStore.put(Buffer.from(JSON.stringify({
        schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_raw_drop_restricted",
        evidenceId: "ev_raw_drop_restricted", sourceContentHash: storedRestricted.contentHash,
        extractor: localExtractorIdentity, format: "text", text: restrictedSeg,
        passages: [{ locator: { kind: "text", block: 1, start: 0, end: restrictedSeg.length }, text: restrictedSeg }]
      })));
      await ledger.append({
        type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_raw_drop_restricted",
        context: ingested.context,
        payload: {
          sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
          evidenceId: "ev_raw_drop_restricted", parseJobId: "parse_ev_raw_drop_restricted",
          lane: "local", parser: localExtractorIdentity, outputHash: artifact.contentHash,
          outputMediaType: extractionMediaType, completedAt: ingested.context.occurredAt
        }
      });
      await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
        evidenceId: "ev_raw_drop_restricted", quarantineId: "quarantine_raw_drop",
        quarantinedBy: operator.id, reason: "Synthetic quarantine for raw-only continuation test.", lockLevel: "workflow"
      });

      const started = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          runType: "timeline-builder", runId: fixture.timelineRunId,
          evidenceIds: [fixture.evidenceId, fixture.secondEvidenceId!]
        })
      });
      expect(started.status, started.body).toBe(200);
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const sentBody = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(sentBody).toContain("CLEAN-CONT-01");
      expect(sentBody).not.toContain("RAW-DROP-01");
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("keeps sourced review running on a clean UTF-8 file with a pending assertion when an unused text attachment has an unsupported encoding", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-unused-encoding-token";
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_API_KEY", "disposable-source-model-key");
    const cleanText = "From: Parker Reed\nDate: 2026-04-02\n\nClean UTF-8 record CLEAN-ENC-01 with pending assertion.";
    const windows1252Bytes = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x6e, 0x6f, 0x74, 0x65]);
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true,
      mediaType: "text/plain",
      sourceBytes: Buffer.from(cleanText, "utf8"),
      secondEvidence: "undated",
      secondSourceBytes: windows1252Bytes
    });
    const modelFetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const packet = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
      const choice = packet.choices[0]!;
      return new Response(JSON.stringify({ choices: [{ message: {
        role: "assistant", content: "Reviewing the pending assertion.",
        tool_calls: [{ id: "call_sourced_pending_review", type: "function", function: {
          name: "select_graph_review_target",
          arguments: JSON.stringify({ choiceId: choice.id })
        } }]
      } }] }));
    });
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    try {
      const ledger = fixture.handle.ledger;
      const ingested = (await ledger.readAll()).find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
        event.type === "evidence.ingested" && event.payload.evidenceId === fixture.evidenceId);
      if (ingested === undefined) throw new Error("Expected primary evidence.");
      await ledger.append({
        type: "assertion.proposed", version: 1, streamId: "assertion_as_pending_utf8",
        context: { ...ingested.context, causationId: ingested.id },
        payload: {
          assertionId: "as_pending_utf8", evidenceId: fixture.evidenceId,
          subjectRef: "Parker Reed", predicate: "stated", object: "Clean UTF-8 record CLEAN-ENC-01",
          confidence: 0.9, reviewState: "proposed"
        }
      });

      const started = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          runType: "timeline-builder", runId: fixture.timelineRunId,
          evidenceIds: [fixture.evidenceId, fixture.secondEvidenceId!]
        })
      });
      expect(started.status, started.body).toBe(200);
      expect(modelFetch).toHaveBeenCalledTimes(1);
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("recovers clean passages ranked behind restricted passages via bounded top-up when restricted hits fill the query limit", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const databaseName = "ws_synthetic_topup_corpus";
    const transport = new InMemoryHelixGraphTransport();
    const graph: MountedSpecialistGraph = { databaseName, client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
      const json = batch.toQueryJson();
      const { query } = JSON.parse(json);
      const binding = query.read.returns[0] as string;
      if (binding === "passages" && json.includes("text_search_nodes")) {
        const kMatch = /"k":\{"literal":(\d+)\}/.exec(json);
        const k = kMatch === null ? 5 : Number(kMatch[1]);
        const nodes = (await transport.findNodesByLabel(databaseName, "Passage"))
          .filter((node) => node.properties.extractionId === "parse_topup_packet");
        const scored = nodes.map((node) => ({
          node,
          score: String(node.properties.text).includes("TOPUP-RESTRICTED-") ? 10 : 5
        })).sort((left, right) => right.score - left.score || left.node.stableKey.localeCompare(right.node.stableKey));
        return { passages: scored.slice(0, k).map(({ node, score }) => ({
          $id: node.stableKey, $label: node.label, $score: score, stableKey: node.stableKey, ...node.properties
        })) } as R;
      }
      const labels: Record<string, string> = { nodes: WATERMARK_NODE_LABEL, marker: "InvestigativeProjection" };
      const nodes = await transport.findNodesByLabel(databaseName, labels[binding]!);
      return { [binding]: nodes.map(node => ({ $label: node.label, ...node.properties })) } as R;
    } } };
    const restrictedPassages = Array.from({ length: 4 }, (_, index) =>
      `Audit packet clause TOPUP-RESTRICTED-${String(index + 1).padStart(2, "0")} detailing sealed facility inspection thresholds.`
    );
    const cleanPassages = Array.from({ length: 6 }, (_, index) =>
      `Audit packet clause TOPUP-CLEAN-${String(index + 1).padStart(2, "0")} detailing public municipal facility maintenance hours.`
    );
    const packetPassages = [...restrictedPassages, ...cleanPassages];
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from(packetPassages.join("\n\n"), "utf8"),
      specialistGraph: graph
    });
    const mount = fixture.handle.mountedWorkspace!;
    const ledger = fixture.handle.ledger;
    const blobStore = new FileBlobStore(mount.paths.blobRoot);
    const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
    const original = (await ledger.readAll()).find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
      event.type === "evidence.ingested" && event.payload.evidenceId === fixture.evidenceId);
    if (original === undefined) throw new Error("Expected packet evidence.");
    const packetArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1", extractionId: "parse_topup_packet",
      evidenceId: fixture.evidenceId, sourceContentHash: original.payload.contentHash,
      extractor: localExtractorIdentity, format: "text", text: packetPassages.join("\n\n"),
      passages: packetPassages.map((text, index) => ({ locator: { kind: "text", block: index + 1, start: 0, end: text.length }, text }))
    })));
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "parse_topup_packet",
      context: original.context,
      payload: {
        sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
        evidenceId: fixture.evidenceId, parseJobId: "parse_topup_packet",
        lane: "local", parser: localExtractorIdentity, outputHash: packetArtifact.contentHash,
        outputMediaType: extractionMediaType, completedAt: original.context.occurredAt
      }
    });
    const restrictedBytes = Buffer.from(restrictedPassages.join("\n\n"), "utf8");
    const storedRestricted = await blobStore.put(restrictedBytes);
    const restrictedIngested = await ledger.append({
      type: "evidence.ingested", version: 1, streamId: "evidence_ev_topup_restricted",
      context: { ...original.context, actor: operator, correlationId: "corr_ev_topup_restricted" },
      payload: {
        evidenceId: "ev_topup_restricted", source: { kind: "file", label: "topup-restricted.txt" },
        contentHash: storedRestricted.contentHash, mediaType: "text/plain", sizeBytes: restrictedBytes.byteLength
      }
    });
    const restrictedArtifact = await derivativeStore.put(Buffer.from(JSON.stringify({
      schemaVersion: "evidence-extraction.v1", extractionId: "parse_ev_topup_restricted",
      evidenceId: "ev_topup_restricted", sourceContentHash: storedRestricted.contentHash,
      extractor: localExtractorIdentity, format: "text", text: restrictedPassages.join("\n\n"),
      passages: restrictedPassages.map((text, index) => ({ locator: { kind: "text", block: index + 1, start: 0, end: text.length }, text }))
    })));
    await ledger.append({
      type: "ingestion.parse.completed", version: 1, streamId: "parse_ev_topup_restricted",
      context: restrictedIngested.context,
      payload: {
        sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory",
        evidenceId: "ev_topup_restricted", parseJobId: "parse_ev_topup_restricted",
        lane: "local", parser: localExtractorIdentity, outputHash: restrictedArtifact.contentHash,
        outputMediaType: extractionMediaType, completedAt: restrictedIngested.context.occurredAt
      }
    });
    await new GovernanceService({ ledger, actor: operator }).quarantineEvidence({
      evidenceId: "ev_topup_restricted", quarantineId: "quarantine_topup",
      quarantinedBy: operator.id, reason: "Synthetic quarantine for ranked top-up test.", lockLevel: "workflow"
    });
    await rebuildHelixFromLedger({ databaseName, transport, events: await ledger.readAll(), blobStore, derivativeStore });

    const source = createMountedCorpusPassagesSource({
      graph,
      handle: fixture.handle,
      evidence: [{ evidenceId: fixture.evidenceId, contentHash: original.payload.contentHash as `sha256:${string}` }],
      revalidate: async () => {},
      readSourceArtifact: (hash) => blobStore.get(hash)
    });
    const events = await source.readEvents();
    const restriction = await source.readModelInputRestriction!(events, [fixture.evidenceId]);
    expect(restriction.withheldEvidenceIds).toEqual(new Set());
    if (!("searchPassagesBatch" in source)) throw new Error("Expected batched passage search.");
    const [hits] = await source.searchPassagesBatch([{ text: "Audit packet clause", limit: 4 }]);
    const withheldHits = hits!.filter((hit) => hit.governanceWithheld === true);
    const cleanHits = hits!.filter((hit) => hit.governanceWithheld !== true);
    expect(withheldHits).toHaveLength(4);
    expect(cleanHits).toHaveLength(4);
    expect(cleanHits.every((hit) => hit.text.includes("TOPUP-CLEAN-"))).toBe(true);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.runIf(Boolean(process.env.HELIX_LIVE_TEST_URL))("uses a scoped graph date gap instead of the flat planner rationale", async () => {
    const client = new HelixClient({
      url: process.env.HELIX_LIVE_TEST_URL!,
      env: { DO_NOT_TRACK: "1", HELIX_TELEMETRY_LEVEL: "off" }
    });
    const transport = new HttpHelixGraphTransport(client);
    const databaseName = `ws_specialist_graph_${Date.now()}`;
    try {
      for (const graph of [undefined, { client, databaseName }]) {
        const fixture = await mountedSourcedResidentFactoryFixture({ specialistGraph: graph });
        const mount = fixture.handle.mountedWorkspace!;
        if (graph) await rebuildHelixFromLedger({
          databaseName, transport, events: await fixture.handle.ledger.readAll(),
          blobStore: new FileBlobStore(mount.paths.blobRoot),
          derivativeStore: new FileBlobStore(mount.paths.derivativeRoot)
        });
        const result = await fixture.supervision.executeSourcedInvestigation({
          taskId: fixture.plannerTaskId, runId: fixture.plannerRunId,
          runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
        }) as { recorded: { handoff: { outputArtifacts: readonly { artifactKind: string; artifactHash: `sha256:${string}` }[] } } };
        const artifact = result.recorded.handoff.outputArtifacts.find(item => item.artifactKind === "investigation-plan-artifact");
        expect(artifact).toBeDefined();
        const plan = await readMountedSourcedOutputArtifact(fixture.handle, artifact!.artifactHash);
        expect(plan).toMatchObject({
          prioritizedGaps: [expect.objectContaining({
            linkedEvidenceRefs: [fixture.evidenceId],
            rationale: graph ? expect.stringContaining("no grounded date") : expect.stringContaining("bounded question")
          })],
          prrDrafts: []
        });
      }
    } finally {
      await transport.dropDatabase(databaseName);
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);
  it("records mounted provider provenance from the first approved turn without reusing its byte approval", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const { ledger, mountedWorkspace } = fixture.handle;
    if (!hasPrecommitGuardedAppend(ledger) || mountedWorkspace === undefined) throw new Error("Mounted ledger required.");
    const events = await ledger.readAll();
    const evidence = events.find((event) =>
      event.type === "evidence.ingested" && event.payload.evidenceId === fixture.evidenceId);
    if (evidence === undefined) throw new Error("Mounted evidence required.");
    const actor = { id: "actor_turn_operator", kind: "human" as const, label: "Turn operator" };
    const token = "disposable-mounted-provider-test-token";
    const base = fixture.handle.config;
    const handler = createLocalRuntimeHttpHandler({
      config: { ...base, http: { ...base.http, authRequired: true, authToken: token } },
      actor, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const secretStore = new StaticSecretStore({
      agent_credref_openrouter: SecretMaterial.fromRuntimeValue("placeholder-binding")
    }, { now: fixture.now });
    const artifacts = new FileBlobStore(join(mountedWorkspace.paths.derivativeRoot, "mounted-sourced-turns"));
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "Reviewed." } }]
    }), { status: 200 }));
    const policy = { version: "agent-identity-policy-initialized.v1", digest: `sha256:${"1".repeat(64)}` as const };
    const open = (model: string) => {
      const provider = createByokModelProvider({ provider: "openrouter", model, secretStore, fetch: modelFetch });
      const transfer = createSourcedInvestigationTurnTransfer({
        ledger, provider, now: fixture.now, assertCurrent: () => undefined,
        artifacts,
        actor: { id: "agent_default", kind: "agent", label: "Resident Agent" },
        operatorId: actor.id,
        workspaceId: mountedWorkspace.workspaceId,
        runId: fixture.timelineRunId,
        taskId: fixture.timelineTaskId,
        destination: byokModelProviders.openrouter.endpoint,
        sourceEventIds: [evidence.id]
      });
      return {
        resume: transfer.resume,
        request(invocationId: string, content: string) {
          const body = { messages: [{ role: "user" as const, content }], tools: [] };
          return transfer.suspend({
            ...body, invocationId, runId: fixture.timelineRunId, modelFamily: model,
            credentialRef: { providerId: "provider_openrouter", credentialRefId: "agent_credref_openrouter", kind: "api-key-bearer" },
            inputArtifactHash: `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`
          });
        },
        read(toolRequestId: string) {
          return readOrRecordMountedSourcedProviderAuthorization({
            ledger, transfer, toolRequestId, secretStore, assertCurrent: () => undefined, now: fixture.now,
            policy
          });
        }
      };
    };
    async function approve(request: { readonly toolRequestId: string; readonly previewHash: string }) {
      const response = await handler({
        method: "POST", url: `/api/agent/approvals/${request.toolRequestId}/approve`,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ rationale: "Approve this exact transfer.", approvedPreviewHash: request.previewHash })
      });
      expect(response?.status, response?.body).toBe(200);
    }
    try {
      const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
      const payload = Buffer.from(JSON.stringify({ sub: "fiction" })).toString("base64url");
      await expect(open("approved-model").request("inv_sourced_unlabeled_token",
        `${header}.${payload}.`))
        .rejects.toThrow("contains possible credential material");
      const client = open("approved-model");
      const first = await client.request("inv_mounted_auth_first", "Review available evidence.");
      await expect(client.read(first.toolRequestId)).rejects.toThrow("not current");
      await approve(first);
      const authorized = await client.read(first.toolRequestId);
      expect(authorized.configuration.feasibility[0]?.sourceEventIds).toEqual([
        first.checkpointEventId, authorized.approved.decision.id, authorized.authorizationEventId
      ].sort());
      expect(authorized.configuration.endpointPolicies[0]?.sourceEventIds).toEqual([authorized.authorizationEventId]);
      await appendMountedAttemptBinding(ledger, {
        taskId: fixture.timelineTaskId, runId: fixture.timelineRunId,
        attemptId: buildTaskAttemptId({ taskId: fixture.timelineTaskId, runType: "timeline-builder", retryGeneration: 0 }),
        actor: { id: "agent_default", kind: "agent", label: "Resident Agent" }
      });
      const bindEvents = await ledger.readAll();
      expect(modelFetch).not.toHaveBeenCalled();
      expect((await client.resume(first.toolRequestId)).status).toBe("completed");
      const baseline = await ledger.readAll();
      const checkAppends = (
        events: readonly KnowledgeEvent[],
        policyDigest: string = policy.digest,
        before = baseline
      ) => exactMountedSourcedTurnAppendIds({
        events,
        beforeCount: before.length,
        workspaceId: mountedWorkspace.workspaceId,
        taskId: fixture.timelineTaskId,
        runId: fixture.timelineRunId,
        policyVersion: policy.version,
        policyDigest,
        claimOrdinal: before.findLastIndex((event) => event.type === "agent.task.orchestration.claimed") + 1,
        readPacket: (hash) => artifacts.get(hash)
      });
      const firstInvocation = baseline.slice(bindEvents.length);
      expect(firstInvocation.map((event) => event.type)).toEqual([
        "agent.model-invocation.requested", "agent.model-invocation.completed"
      ]);
      await expect(checkAppends(baseline, policy.digest, bindEvents))
        .resolves.toEqual(new Set(firstInvocation.map((event) => event.id)));
      const second = await client.request("inv_mounted_auth_second", "Review a different question.");
      const secondRequested = await ledger.readAll();
      await expect(checkAppends([...bindEvents, secondRequested.at(-1)!], policy.digest, bindEvents))
        .resolves.toBeUndefined();
      await expect(client.read(second.toolRequestId)).rejects.toThrow("not current");
      await approve(second);
      const reused = await open("approved-model").read(second.toolRequestId);
      expect(reused.authorizationEventId).toBe(authorized.authorizationEventId);
      expect(reused.approved.inputArtifactHash).not.toBe(authorized.approved.inputArtifactHash);
      expect(modelFetch).toHaveBeenCalledTimes(1);
      expect((await client.resume(second.toolRequestId)).status).toBe("completed");
      const invocationEvents = await ledger.readAll();
      const appended = invocationEvents.slice(baseline.length);
      expect(appended.map((event) => event.type)).toEqual([
        "agent.tool.requested", "agent.tool.approved", "agent.model-invocation.requested", "agent.model-invocation.completed"
      ]);
      await expect(checkAppends(invocationEvents)).resolves.toEqual(new Set(appended.map((event) => event.id)));
      const acceptedRequest = [...baseline, appended[0]!];
      await expect(checkAppends(invocationEvents, policy.digest, acceptedRequest))
        .resolves.toEqual(new Set(appended.slice(1).map((event) => event.id)));
      await expect(checkAppends(invocationEvents, `sha256:${"2".repeat(64)}`)).resolves.toBeUndefined();
      await expect(checkAppends(invocationEvents.map((event) => event.type === "agent.model-invocation.requested"
        ? { ...event, payload: { ...event.payload, runId: "run_foreign_turn" } }
        : event))).resolves.toBeUndefined();
      await expect(checkAppends(invocationEvents.map((event) => event.type === "agent.tool.approved" && event.id === reused.approved.decision.id
        ? { ...event, context: { ...event.context, actor: { ...event.context.actor, id: "actor_foreign_turn" } } }
        : event))).resolves.toBeUndefined();
      await expect(checkAppends([...baseline, appended[0]!, appended[2]!, appended[1]!, appended[3]!])).resolves.toBeUndefined();
      const claimIndex = baseline.findLastIndex((event) => event.type === "agent.task.orchestration.claimed");
      const staleBaseline = [
        ...baseline.slice(0, claimIndex),
        ...appended.slice(0, 2),
        ...baseline.slice(claimIndex)
      ];
      await expect(checkAppends(
        [...staleBaseline, ...appended.slice(2)], policy.digest, staleBaseline
      )).resolves.toBeUndefined();
      const changed = open("changed-model");
      const overlapping = await client.request("inv_mounted_auth_overlap", "Review another question.");
      const overlapEvent = (await ledger.readAll()).find((event) => event.id === overlapping.checkpointEventId)!;
      await expect(checkAppends([...baseline, appended[0]!, overlapEvent, ...appended.slice(1)]))
        .resolves.toBeUndefined();
      await expect(changed.read(first.toolRequestId)).rejects.toThrow("not current");
      const third = await changed.request("inv_mounted_auth_third", "Review available evidence.");
      await expect(changed.read(third.toolRequestId)).rejects.toThrow("not current");
      await approve(third);
      const fresh = await changed.read(third.toolRequestId);
      expect(fresh.authorizationEventId).not.toBe(authorized.authorizationEventId);
      expect((await ledger.readAll()).filter((event) => event.type === "agent.provider.mounted-authorized.v1")).toHaveLength(2);
      expect(modelFetch).toHaveBeenCalledTimes(2);
    } finally {
      await handler.close();
    }
  });

  it.each(["approve", "deny"] as const)("reopens an exact sourced transfer after an HTTP %s decision", async (action) => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const actor = { id: "actor_turn_operator", kind: "human" as const, label: "Turn operator" };
    const authToken = "disposable-turn-operator-test-token";
    const base = fixture.handle.config;
    const config = { ...base, http: { ...base.http, authRequired: true, authToken } };
    const openHandler = () => createLocalRuntimeHttpHandler({
      config, actor, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${authToken}` };
    const { ledger, mountedWorkspace } = fixture.handle;
    if (!hasPrecommitGuardedAppend(ledger) || mountedWorkspace === undefined) throw new Error("Mounted ledger required.");
    const evidence = (await ledger.readAll()).find((event) =>
      event.type === "evidence.ingested" && event.payload.evidenceId === fixture.evidenceId);
    if (evidence === undefined) throw new Error("Mounted evidence required.");
    const fake = new FakeModelProvider({ providerId: "provider_turn_test", modelFamilies: ["test-model"], responseText: "unused" });
    const invoke = vi.fn();
    const openTransfer = () => createSourcedInvestigationTurnTransfer({
      ledger, now: fixture.now, assertCurrent: () => undefined,
      artifacts: new FileBlobStore(join(mountedWorkspace.paths.derivativeRoot, "test-model-turns")),
      actor: { id: "agent_default", kind: "agent", label: "Resident Agent" },
      operatorId: actor.id,
      workspaceId: mountedWorkspace.workspaceId,
      runId: fixture.timelineRunId,
      taskId: fixture.timelineTaskId,
      destination: "test provider",
      sourceEventIds: [evidence.id],
      provider: {
        describe: () => fake.describe(),
        invoke: (input) => fake.invoke(input),
        async invokeTurn(input) {
          await input.beforeTransfer?.();
          invoke();
          return { message: { role: "assistant", content: "Reviewed.", toolCalls: [] }, usage: null };
        }
      }
    });
    const body = { messages: [{ role: "user" as const, content: "Review the selected evidence." }], tools: [] };
    const checkpoint = await openTransfer().suspend({
      ...body,
      invocationId: "inv_sourced_transfer_test",
      runId: fixture.timelineRunId,
      modelFamily: "test-model",
      credentialRef: { providerId: "provider_turn_test", credentialRefId: "agent_credref_turn_test", kind: "local-no-secret" },
      inputArtifactHash: `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`
    });
    expect(await openTransfer().resume(checkpoint.toolRequestId)).toEqual({ status: "waiting-for-approval" });
    expect(invoke).not.toHaveBeenCalled();

    const decide = {
      method: "POST" as const,
      url: `/api/agent/approvals/${checkpoint.toolRequestId}/${action}`,
      headers,
      body: JSON.stringify({
        rationale: "Decision for the exact model transfer.",
        ...(action === "approve" ? { approvedPreviewHash: checkpoint.previewHash } : {})
      })
    };
    const handler = openHandler();
    try {
      const response = await handler(decide);
      expect(response.status, response.body).toBe(200);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await handler.close();
    }
    const restarted = openHandler();
    try {
      expect((await restarted(decide)).status).toBe(action === "approve" ? 200 : 400);
      const first = await openTransfer().resume(checkpoint.toolRequestId);
      expect(first.status).toBe(action === "approve" ? "completed" : "denied");
      expect(await openTransfer().resume(checkpoint.toolRequestId)).toEqual(first);
      expect(invoke).toHaveBeenCalledTimes(action === "approve" ? 1 : 0);
    } finally {
      await restarted.close();
    }
  });

  it("uses a service wake lease and preserves the authenticated operator on the sourced-investigation HTTP path", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const actor = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-operator-test-token";
    const config = fixture.handle.config;
    const handler = createLocalRuntimeHttpHandler({
      config: { ...config, http: { ...config.http, authRequired: true, authToken: token } },
      actor,
      now: fixture.now,
      seedEvents: []
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const response = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        headers,
        body: JSON.stringify({
          runId: fixture.timelineRunId, runType: "timeline-builder", evidenceIds: [fixture.evidenceId]
        })
      });
      expect(response.status, response.body).toBe(200);
      const lease = (await fixture.handle.ledger.readAll()).find((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      );
      expect(lease?.context.actor).toMatchObject({ id: "agent_wake_resident", kind: "agent" });
      expect((await handler({
        method: "POST", url: `/api/agent/tasks/${fixture.contradictionTaskId}/cancel`, headers
      })).status).toBe(200);
      const canceled = (await fixture.handle.ledger.readAll()).find((event) =>
        event.type === "agent.task.status.changed" && event.payload.taskId === fixture.contradictionTaskId &&
        event.payload.status === "canceled"
      );
      expect(canceled?.context.actor).toEqual(actor);
    } finally {
      await handler.close();
    }
  });

  const sourcedHttpCases = [
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain", failPacketWrite: true },
    { liveLease: true, reversed: false, interleaved: false, mediaType: "text/plain" },
    { liveLease: false, reversed: true, interleaved: false, mediaType: "text/plain" },
    { liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain" },
    { liveLease: false, reversed: false, interleaved: false, denyGraph: true, mediaType: "text/plain" },
    { liveLease: false, reversed: false, interleaved: true, deny: true, mediaType: "text/plain" },
    { liveLease: false, reversed: false, interleaved: false, touchRun: true, mediaType: "text/plain" },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/markdown" },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/csv" },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/csv", encoding: "utf16" },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/csv", encoding: "invalid" },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain", credential: true },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain", textOnly: true },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain", invalidQuote: true },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain", unqualifiedReport: true },
    { liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain", foreignChoice: true }
  ];
  async function runSourcedHttpCase({
    liveLease, reversed, interleaved, deny, denyGraph, touchRun, mediaType, encoding, failPacketWrite, credential, textOnly, invalidQuote, unqualifiedReport, foreignChoice
  }: typeof sourcedHttpCases[number], followup?: "planner" | "live-lease" | "crash" | "canceled" | "expired" | "post-acceptance-crash" | "advancing-clock" | "null-tool-calls" | "credential-review",
  providerName: "openrouter" | "mistral" = "openrouter", model = "approved-model") {
    const evidenceText = "From: Parker Reed\nDate: 2026-04-02\n\nmounted resident sourced evidence bytes; ArrayBuffer.prototype.resizable; Private key rotation completed";
    const fakeKey = ["sk", "live", "fictional0000000000000000"].join("_");
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true, mediaType,
      ...(encoding === "utf16" ? { sourceBytes: Buffer.from(`\ufeff${evidenceText}`, "utf16le") } : {}),
      ...(encoding === "invalid" ? { sourceBytes: Buffer.from([0xc3, 0x28]) } : {}),
      ...(credential ? { sourceBytes: Buffer.from(`${fakeKey} ${evidenceText}`) } : {}),
      ...(encoding === undefined && !credential ? { sourceBytes: Buffer.from(evidenceText, "utf8") } : {}),
      ...(reversed ? { secondEvidence: "undated", contradictionIncludesSecondEvidence: true } : {})
    });
    const taskId = reversed ? fixture.contradictionTaskId : fixture.timelineTaskId;
    const runId = reversed ? fixture.contradictionRunId : fixture.timelineRunId;
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-transfer-operator-token";
    const config = fixture.handle.config;
    vi.stubEnv(`CESTUS_AGENT_${providerName.toUpperCase()}_MODEL`, model);
    vi.stubEnv(`CESTUS_AGENT_${providerName.toUpperCase()}_API_KEY`, "disposable-source-model-key");
    const modelFetch = vi.fn(async (_url: unknown, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      const packet = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
      if (packet.graphReview !== undefined && followup === "null-tool-calls") {
        expect(body).not.toHaveProperty("tools");
        return Response.json({ choices: [{ finish_reason: "stop", message: {
          role: "assistant", tool_calls: null, content: [
            { type: "thinking", thinking: [{ type: "text", text: "Private fixture reasoning." }] },
            { type: "text", text: "The operator accepted one sourced assertion." }
          ]
        } }] });
      }
      if (textOnly || packet.graphReview !== undefined) {
        return new Response(JSON.stringify({ choices: [{ message: {
          role: "assistant", content: "The operator accepted one sourced assertion."
        } }] }));
      }
      if (followup === "advancing-clock") fixture.advanceClock(1_000);
      const [choice] = packet.choices;
      return new Response(JSON.stringify({ choices: [{ message: {
        role: "assistant", content: "Please review this source.",
        tool_calls: [{ id: "call_sourced_review", type: "function", function: {
          name: "select_graph_review_target",
          arguments: JSON.stringify({ choiceId: foreignChoice ? `${choice.id}deadbeef` : choice.id, ...(choice.action === "propose" ? {
            assertion: {
              ...(choice.evidenceId === fixture.evidenceId ? { subjectRef: unqualifiedReport ? "The record" : "Parker Reed" } : {}),
              predicate: "has-reviewed-record", object: true, confidence: 0.8, grounding: {
                ...(choice.evidenceId === fixture.evidenceId
                  ? { claimKind: "reported-statement", sourceActor: "Parker Reed", asOfDate: "2026-04-02" }
                  : { claimKind: "documented-fact", sourceActor: null, asOfDate: null }),
                quote: invalidQuote ? "The footbridge is closed." : choice.evidenceId === fixture.evidenceId
                  ? "mounted resident sourced evidence bytes" : "mounted resident second sourced evidence bytes"
              }
            }
          } : {}) })
        } }]
      } }] }));
    });
    vi.stubGlobal("fetch", modelFetch);
    const open = (actor = operator) => createLocalRuntimeHttpHandler({
      config: { ...config, http: { ...config.http, authRequired: true, authToken: token } },
      actor, now: fixture.now, seedEvents: [], legacySourcedTurnApprovalForTest: true,
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    const firstHandler = open();
    let approvalHandler: ReturnType<typeof open> | undefined;
    let foreignHandler: ReturnType<typeof open> | undefined;
    try {
      if (failPacketWrite) {
        const originalPut = FileBlobStore.prototype.put;
        const put = vi.spyOn(FileBlobStore.prototype, "put").mockImplementation(async function (this: FileBlobStore, bytes) {
          if (Buffer.from(bytes).toString("utf8").startsWith('{"binding":')) throw new Error("Packet write failed.");
          return originalPut.call(this, bytes);
        });
        try {
          const failed = await firstHandler({
            method: "POST", url: `/api/agent/tasks/${taskId}/sourced-investigation`, headers,
            body: JSON.stringify({ runId, runType: "timeline-builder", evidenceIds: [fixture.evidenceId] })
          });
          expect(failed.status).toBeGreaterThanOrEqual(400);
          expect((await fixture.handle.ledger.readAll()).find(event =>
            event.type === "agent.task.orchestration.released" && event.payload.taskId === taskId
          )?.payload).toMatchObject({ releaseReason: "transfer-suspension-failed" });
        } finally {
          put.mockRestore();
        }
      }
      if (liveLease) {
        const wake = await firstHandler({ method: "POST", url: "/api/agent/supervision/resume", headers });
        expect(wake.status, wake.body).toBe(200);
      }
      const started = await firstHandler({
        method: "POST", url: `/api/agent/tasks/${taskId}/sourced-investigation`, headers,
        body: JSON.stringify({
          runId, runType: reversed ? "contradiction-finder" : "timeline-builder",
          evidenceIds: reversed ? [fixture.secondEvidenceId!, fixture.evidenceId] : [fixture.evidenceId]
        })
      });
      if (encoding === "invalid" || credential) {
        expect(started.status, started.body).toBe(409);
        expect(started.body).toContain(credential
          ? "contains possible credential material"
          : "requires valid UTF-8 or BOM-marked UTF-16");
        expect(started.body).not.toContain(fakeKey);
        expect((await fixture.handle.ledger.readAll()).some(event =>
          event.type === "agent.task.orchestration.claimed" && event.payload.taskId === taskId
        )).toBe(false);
        return;
      }
      expect(started.status, started.body).toBe(200);
      const awaiting = JSON.parse(started.body);
      expect(awaiting).toMatchObject({ status: "waiting-for-approval" });
      expect((await fixture.handle.ledger.readAll()).find(event => event.type === "agent.tool.requested" &&
        event.payload.toolRequestId === awaiting.toolRequestId)?.payload).toMatchObject({
        scope: expect.not.stringContaining("mounted resident sourced evidence bytes"),
        inputArtifactSizeBytes: expect.any(Number)
      });
      const preview = await firstHandler({
        method: "GET", url: "/api/agent/approvals", headers
      });
      expect(preview.status, preview.body).toBe(200);
      const pending = JSON.parse(preview.body).queue.pending;
      expect(pending).toEqual(expect.arrayContaining([
        expect.objectContaining({
          toolRequestId: awaiting.toolRequestId,
          sourcedTurnPacket: expect.objectContaining({
            text: expect.stringContaining("mounted resident sourced evidence bytes"),
            previewHash: awaiting.previewHash
          })
        })
      ]));
      const reviewed = pending.find((item: { toolRequestId: string }) =>
        item.toolRequestId === awaiting.toolRequestId).sourcedTurnPacket;
      expect(Buffer.byteLength(reviewed.text)).toBe(reviewed.sizeBytes);
      expect(`sha256:${createHash("sha256").update(reviewed.text).digest("hex")}`).toBe(reviewed.packetHash);
      const stagedMessages = JSON.parse(reviewed.text).turn.messages;
      expect(stagedMessages[0].content).toContain("as a reported statement");
      expect(JSON.parse(stagedMessages[1].content).passages.find((entry: { evidenceId: string }) =>
        entry.evidenceId === fixture.evidenceId).document).toEqual({
        author: "Parker Reed", date: "2026-04-02"
      });
      expect(preview.headers["cache-control"]).toBe("no-store");
      const pendingEvents = await fixture.handle.ledger.readAll();
      const pendingClaim = pendingEvents.findLast((event) =>
        event.type === "agent.task.orchestration.claimed" && event.payload.taskId === taskId);
      const pendingRequest = pendingEvents.find((event) =>
        event.type === "agent.tool.requested" && event.payload.toolRequestId === awaiting.toolRequestId);
      if (pendingClaim?.type !== "agent.task.orchestration.claimed" || pendingRequest?.type !== "agent.tool.requested") {
        throw new Error("Expected a pending sourced transfer.");
      }
      expect(hasOnlyForeignSourcedTurnInterleavings(pendingEvents, pendingClaim, pendingRequest)).toBe(true);
      const supervisorResume = {
        ...pendingClaim,
        id: "evt_supervisor_resume_before_transfer_approval",
        type: "agent.wake.supervisor.resume.requested.v1" as const,
        streamId: "agent_wake_supervisor_fixture",
        context: { ...pendingClaim.context, correlationId: "corr_supervisor_resume", causationId: "evt_supervisor_resume_command" },
        payload: { workspaceId: "ws_supervisor_fixture" }
      };
      expect(hasOnlyForeignSourcedTurnInterleavings(
        [...pendingEvents, supervisorResume as unknown as KnowledgeEvent], pendingClaim, pendingRequest
      )).toBe(true);
      const supervisorLease = {
        ...pendingClaim,
        id: "evt_supervisor_lease_after_transfer_request",
        type: "agent.wake.supervisor.lease.claimed.v1" as const,
        streamId: "agent_wake_supervisor_fixture",
        context: { ...pendingClaim.context, correlationId: "corr_supervisor_lease", causationId: pendingRequest.id },
        payload: { workspaceId: "ws_supervisor_fixture", highWaterMark: pendingRequest.id }
      };
      expect(hasOnlyForeignSourcedTurnInterleavings(
        [...pendingEvents, supervisorLease as unknown as KnowledgeEvent], pendingClaim, pendingRequest
      )).toBe(true);
      const detailUrl = `/api/agent/approvals/${awaiting.toolRequestId}`;
      const detail = await firstHandler({ method: "GET", url: detailUrl, headers });
      expect(detail.status, detail.body).toBe(200);
      expect(JSON.parse(detail.body).item.sourcedTurnPacket).toEqual(reviewed);
      expect(detail.headers["cache-control"]).toBe("no-store");
      if (failPacketWrite) {
        const originalGet = FileBlobStore.prototype.get;
        const get = vi.spyOn(FileBlobStore.prototype, "get").mockImplementation(function (this: FileBlobStore, hash) {
          return hash === reviewed.packetHash ? Promise.resolve(Buffer.from("incorrect bytes")) : originalGet.call(this, hash);
        });
        try {
          const damaged = await firstHandler({ method: "GET", url: "/api/agent/approvals", headers });
          expect(damaged.status, damaged.body).toBe(200);
          expect(damaged.body).not.toContain("sourcedTurnPacket");
          const damagedDetail = await firstHandler({ method: "GET", url: detailUrl, headers });
          expect(damagedDetail.status, damagedDetail.body).toBe(200);
          expect(damagedDetail.body).not.toContain("sourcedTurnPacket");
        } finally {
          get.mockRestore();
        }
      }
      expect(modelFetch).not.toHaveBeenCalled();
      await firstHandler.close();
      const approval = {
        method: "POST" as const, url: `/api/agent/approvals/${awaiting.toolRequestId}/approve`, headers,
        body: JSON.stringify({ rationale: "Approve this exact sourced transfer.", approvedPreviewHash: awaiting.previewHash })
      };
      foreignHandler = open({ ...operator, id: "actor_foreign_operator" });
      expect((await foreignHandler(approval)).status).toBe(409);
      approvalHandler = open();
      if (touchRun) {
        const claim = (await fixture.handle.ledger.readAll()).find(event =>
          event.type === "agent.task.orchestration.claimed" && event.payload.taskId === taskId);
        if (claim?.type !== "agent.task.orchestration.claimed") throw new Error("Missing sourced claim.");
        await fixture.handle.ledger.append({
          type: claim.type, streamId: claim.streamId, version: claim.version, context: claim.context,
          payload: { ...claim.payload, leaseClaimGeneration: 2, idempotencyKey: `${claim.payload.idempotencyKey}:second` }
        });
        const blocked = await approvalHandler(approval);
        expect(blocked.status, blocked.body).toBe(409);
        expect(blocked.body).toContain("touching this investigation");
        expect((await fixture.handle.ledger.readAll()).some(event =>
          event.type === "agent.tool.approved" && event.payload.toolRequestId === awaiting.toolRequestId)).toBe(false);
        expect(modelFetch).not.toHaveBeenCalled();
        return;
      }
      if (interleaved) {
        const other = await approvalHandler({
          method: "POST", url: `/api/agent/tasks/${fixture.contradictionTaskId}/sourced-investigation`, headers,
          body: JSON.stringify({ runId: fixture.contradictionRunId, runType: "contradiction-finder", evidenceIds: [fixture.evidenceId] })
        });
        expect(other.status, other.body).toBe(200);
        expect(JSON.parse(other.body)).toMatchObject({ status: "waiting-for-approval" });
      }
      if (deny) {
        const denied = await approvalHandler({
          method: "POST", url: `/api/agent/approvals/${awaiting.toolRequestId}/deny`, headers,
          body: JSON.stringify({ rationale: "Do not send this sourced transfer." })
        });
        expect(denied.status, denied.body).toBe(200);
        expect((await fixture.handle.ledger.readAll()).filter(event => event.type === "agent.tool.denied" &&
          event.payload.toolRequestId === awaiting.toolRequestId)).toHaveLength(1);
        expect((await fixture.handle.ledger.readAll()).filter(event => event.type === "agent.task.orchestration.failed" &&
          event.payload.taskId === taskId)).toMatchObject([{ payload: { category: "approval-denied", retryable: false } }]);
        expect((await fixture.handle.ledger.readStream(`agent_task_${taskId}`)).at(-1))
          .toMatchObject({ type: "agent.task.status.changed", payload: { status: "failed" } });
        expect(modelFetch).not.toHaveBeenCalled();
        return;
      }
      if (liveLease) {
        const blocked = await approvalHandler(approval);
        expect(blocked.status, blocked.body).toBe(409);
        expect((await fixture.handle.ledger.readAll()).some(event =>
          event.type === "agent.tool.approved" && event.payload.toolRequestId === awaiting.toolRequestId)).toBe(false);
        expect(modelFetch).not.toHaveBeenCalled();
        fixture.advancePastLeaseExpiry();
      }
      const approved = await approvalHandler(approval);
      expect(approved.status, approved.body).toBe(200);
      expect((await approvalHandler(approval)).status).toBe(409);
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const providerBody = JSON.parse(String(modelFetch.mock.calls[0]?.[1].body));
      const humanApprovedSend = (await fixture.handle.ledger.readAll()).find(event =>
        event.type === "agent.model-invocation.requested" && event.payload.runId === runId);
      expect(humanApprovedSend?.payload).toMatchObject({
        safetyClass: "provider-approved",
        requestBodyHash: `sha256:${createHash("sha256").update(String(modelFetch.mock.calls[0]?.[1].body), "utf8").digest("hex")}`
      });
      expect(modelFetch.mock.calls[0]?.[0]).toBe(byokModelProviders[providerName].endpoint);
      expect(providerBody.model).toBe(model);
      expect(providerBody.messages.find((message: { role: string }) => message.role === "user").content)
        .toContain("mounted resident sourced evidence bytes");
      const events = await fixture.handle.ledger.readAll();
      if (textOnly || invalidQuote || unqualifiedReport || foreignChoice) {
        expect(events.filter(event => event.type === "agent.model-invocation.completed" &&
          event.payload.runId === runId)).toHaveLength(1);
        expect(events.filter(event => event.type === "agent.task.orchestration.failed" &&
          event.payload.runId === runId)).toMatchObject([{
          payload: { category: "model-output-invalid", retryable: false, message: expect.stringContaining(
            foreignChoice ? "unavailable sourced ontology action"
              : unqualifiedReport ? "speech-act predicate" : invalidQuote ? "supporting quote" : "no action"
          ) }
        }]);
        expect((await fixture.handle.ledger.readStream(`agent_task_${taskId}`)).at(-1))
          .toMatchObject({ type: "agent.task.status.changed", payload: { status: "failed" } });
        expect(events.some(event => (event.type === "assertion.proposed" && event.context.actor.kind === "agent") ||
          event.type === "agent.resident-domain.requested.v1" ||
          event.type === "assertion.accepted")).toBe(false);
        return;
      }
      const claimIndex = events.findLastIndex(event => event.type === "agent.task.orchestration.claimed" &&
        event.payload.taskId === taskId);
      expect(claimIndex).toBeGreaterThan(-1);
      const authorizationIndex = events.findIndex(event => event.type === "agent.provider.mounted-authorized.v1" &&
        event.payload.runId === runId);
      const firstTurnEvents = events.slice(claimIndex, authorizationIndex + 2).filter(event =>
        !interleaved || !("runId" in event.payload && event.payload.runId === fixture.contradictionRunId) &&
          !("taskId" in event.payload && event.payload.taskId === fixture.contradictionTaskId));
      expect(firstTurnEvents.map(event => event.type)).toEqual([
        "agent.task.orchestration.claimed", "agent.tool.requested", "agent.tool.approved",
        "agent.provider.mounted-authorized.v1", "agent.wake.supervisor.lease.claimed.v1"
      ]);
      const [claim, request, decision, authorization] = firstTurnEvents;
      if (authorization?.type !== "agent.provider.mounted-authorized.v1" ||
        claim?.type !== "agent.task.orchestration.claimed" || request?.type !== "agent.tool.requested" ||
        decision?.type !== "agent.tool.approved" || fixture.handle.mountedWorkspace === undefined) {
        throw new Error("Expected the exact persisted first-turn sequence.");
      }
      const artifacts = new FileBlobStore(join(fixture.handle.mountedWorkspace.paths.derivativeRoot, "mounted-sourced-turns"));
      const scope = {
        events: events.slice(0, authorizationIndex + 1),
        ...authorization.payload,
        claimOrdinal: claimIndex + 1, authorizationOrdinal: authorizationIndex + 1,
        readPacket: (hash: `sha256:${string}`) => artifacts.get(hash)
      };
      expect(mountedSourcedTurnAuthorization(scope)?.id).toBe(authorization.id);
      await expect(verifyMountedSourcedTurnBootstrap(scope)).resolves.toMatchObject({ authorization: { id: authorization.id } });
      for (const changed of [
        [...events.slice(0, claimIndex), claim, decision, request, authorization],
        [...events.slice(0, claimIndex), claim, events[0]!, decision, authorization],
        [...events.slice(0, claimIndex), claim, request, { ...request, id: "evt_touched_request" }, decision, authorization],
        [...events.slice(0, claimIndex), claim, request, { ...decision, context: {
          ...decision.context, actor: { ...operator, id: "actor_foreign_operator" }
        }, payload: { ...decision.payload, approvedBy: "actor_foreign_operator" } }, authorization]
      ]) {
        await expect(verifyMountedSourcedTurnBootstrap({
          ...scope, events: changed, authorizationOrdinal: changed.length
        })).resolves.toBeUndefined();
      }
      await expect(verifyMountedSourcedTurnBootstrap({ ...scope, runId: "run_foreign" })).resolves.toBeUndefined();
      await expect(verifyMountedSourcedTurnBootstrap({ ...scope, policyVersion: "foreign" })).resolves.toBeUndefined();
      await expect(verifyMountedSourcedTurnBootstrap({
        ...scope, readPacket: async () => Buffer.from("different bytes")
      })).resolves.toBeUndefined();
      expect(events.filter(event => event.type === "agent.model-invocation.completed" &&
        event.payload.runId === runId)).toHaveLength(1);
      expect(events.filter(event => event.type === "agent.resident-domain.requested.v1" &&
        event.payload.logicalLocator.runId === runId)).toMatchObject([
        { payload: { requiredApprovalClass: "ledger-review" } }
      ]);
      expect(events.filter(event => event.type === "agent.task.orchestration.checkpointed" &&
        event.payload.runId === runId)).toMatchObject([
        { payload: { residentLoopSuspension: { suspensionCategory: "approval-required" } } }
      ]);
      if (followup === "advancing-clock") {
        const checkpoint = events.find(event => event.type === "agent.task.orchestration.checkpointed" &&
          event.payload.runId === runId);
        if (checkpoint?.type !== "agent.task.orchestration.checkpointed") throw new Error("Missing graph checkpoint.");
        const observation = events.find(event => event.id === checkpoint.payload.residentLoopSuspension?.finalObservationEventId);
        if (observation?.type !== "agent.resident-observation.recorded.v2") throw new Error("Missing checkpoint observation.");
        expect(Date.parse(observation.context.occurredAt)).toBeGreaterThan(Date.parse(authorization.context.occurredAt));
        expect(Date.parse(checkpoint.context.occurredAt)).toBeGreaterThanOrEqual(Date.parse(observation.context.occurredAt));
      }
      expect(events.some(event => event.type === "assertion.accepted")).toBe(false);
      if (!interleaved && !denyGraph) return;
      const graph = events.find(event => event.type === "agent.resident-domain.requested.v1" &&
        event.payload.logicalLocator.runId === runId);
      const release = events.find(event => event.type === "agent.task.orchestration.released" &&
        event.payload.claimEventId === claim.id);
      if (graph?.type !== "agent.resident-domain.requested.v1" ||
        release?.type !== "agent.task.orchestration.released") throw new Error("Missing graph approval wait.");
      const proposal = events.find(event => event.type === "assertion.proposed" && graph.payload.sourceEventIds.includes(event.id));
      if (proposal?.type !== "assertion.proposed" || proposal.payload.grounding === undefined) {
        throw new Error("Missing grounded proposal.");
      }
      const graphPreview = await approvalHandler({
        method: "GET", url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}`, headers
      });
      expect(graphPreview.status, graphPreview.body).toBe(200);
      expect(JSON.parse(graphPreview.body).item.sourcedGraphGrounding).toMatchObject({
        predicate: proposal.payload.predicate, object: proposal.payload.object,
        assertionId: proposal.payload.assertionId, evidenceId: proposal.payload.evidenceId, grounding: proposal.payload.grounding
      });
      expect(buildOntologyWorkspaceReadDto(events).assertions).toContainEqual(expect.objectContaining({
        assertionId: proposal.payload.assertionId, citationScope: "passage", grounding: proposal.payload.grounding
      }));
      if (followup === "credential-review") {
        const classification = await approvalHandler({
          method: "POST", url: "/api/evidence/initial-classification", headers,
          body: JSON.stringify({ evidenceRef: proposal.payload.evidenceId, tag: "public_safe", rationale: "Synthetic initial classification." })
        });
        expect(classification.status, classification.body).toBe(201);
        const review = await approvalHandler({
          method: "POST", url: "/api/evidence/governance-reviews", headers,
          body: JSON.stringify({ evidenceRef: proposal.payload.evidenceId, tag: "credential_risk", action: "add", rationale: "Synthetic source restriction." })
        });
        expect(review.status, review.body).toBe(201);
        const source = await approvalHandler({ method: "GET", url: `/api/evidence/${proposal.payload.evidenceId}/content`, headers });
        expect(source.status, source.body).toBe(403);
        const restricted = await approvalHandler({ method: "GET", url: "/api/agent/approvals", headers });
        expect(restricted.status, restricted.body).toBe(200);
        const graphItem = Object.values(JSON.parse(restricted.body).queue).flat().find(item =>
          (item as { toolRequestId?: string })?.toolRequestId === graph.payload.logicalLocator.toolRequestId);
        expect(graphItem).toBeDefined();
        expect(graphItem).not.toHaveProperty("sourcedGraphGrounding");
        const restrictedDetail = await approvalHandler({
          method: "GET", url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}`, headers
        });
        expect(restrictedDetail.status, restrictedDetail.body).toBe(200);
        expect(restrictedDetail.body).not.toContain(proposal.payload.grounding.quote);
        expect(modelFetch).toHaveBeenCalledTimes(1);
        return;
      }
      const advanceToGraphDeadline = (offset = 0) => {
        const checkpoint = events.find(event => event.type === "agent.task.orchestration.checkpointed" &&
          event.payload.residentLoopSuspension?.requestEventId === graph.id);
        if (checkpoint?.type !== "agent.task.orchestration.checkpointed" || checkpoint.payload.residentLoopSuspension === undefined) {
          throw new Error("Missing graph checkpoint deadline.");
        }
        fixture.advanceClock(Date.parse(checkpoint.payload.residentLoopSuspension.resumptionDeadlineAt) - Date.parse(fixture.now()) + offset);
      };
      if (followup === "live-lease") fixture.advanceClock(1);
      else fixture.advancePastLeaseExpiry();
      if (denyGraph) {
        const denial = {
          method: "POST" as const, url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}/deny`, headers,
          body: JSON.stringify({ rationale: "Do not accept this assertion." })
        };
        expect((await foreignHandler(denial)).status).toBe(409);
        const denied = await approvalHandler(denial);
        expect(denied.status, denied.body).toBe(200);
        expect((await approvalHandler(denial)).status).toBe(409);
        const deniedEvents = await fixture.handle.ledger.readAll();
        expect(deniedEvents.filter(event => event.type === "agent.resident-domain.denied.v1")).toHaveLength(1);
        expect(deniedEvents.filter(event => event.type === "agent.task.orchestration.failed" &&
          event.payload.runId === runId)).toMatchObject([{ payload: { category: "approval-denied", retryable: false } }]);
        expect((await fixture.handle.ledger.readStream(`agent_task_${taskId}`)).at(-1))
          .toMatchObject({ type: "agent.task.status.changed", payload: { status: "failed" } });
        expect(deniedEvents.some(event => event.type === "assertion.accepted")).toBe(false);
        expect(modelFetch).toHaveBeenCalledTimes(1);
        return;
      }
      const graphDecision = {
        method: "POST" as const, url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}/approve`, headers,
        body: JSON.stringify({ approvedPreviewHash: graph.payload.previewHash, rationale: "Reviewed the selected source." })
      };
      const foreignTask = await approvalHandler({
        method: "POST", url: "/api/agent/tasks", headers,
        body: JSON.stringify({ taskId: "task_graph_review_foreign", title: "An unrelated investigation" })
      });
      expect(foreignTask.status, foreignTask.body).toBe(200);
      expect((await foreignHandler(graphDecision)).status).toBe(409);
      if (followup === "crash" || followup === "canceled" || followup === "expired") {
        await decideResidentGraphApproval({
          ledger: fixture.handle.ledger, events: await fixture.handle.ledger.readAll(),
          toolRequestId: graph.payload.logicalLocator.toolRequestId, actor: operator,
          decision: { kind: "approve", previewHash: graph.payload.previewHash, rationale: "Reviewed the selected source." },
          now: fixture.now, assertMounted: () => undefined
        });
        await approvalHandler.close();
        approvalHandler = open();
        expect((await foreignHandler(graphDecision)).status).toBe(409);
        if (followup === "canceled" || followup === "expired") {
          if (followup === "canceled") {
            const canceled = await approvalHandler({ method: "POST", url: `/api/agent/tasks/${taskId}/cancel`, headers });
            expect(canceled.status, canceled.body).toBe(200);
          } else {
            advanceToGraphDeadline();
          }
          const resumed = await approvalHandler({ method: "POST", url: "/api/agent/supervision/resume", headers });
          expect(resumed.status, resumed.body).toBe(200);
          expect(JSON.parse(resumed.body).supervision.supervisorState).not.toBe("paused");
          expect((await fixture.handle.ledger.readAll()).some(event => event.type === "assertion.accepted")).toBe(false);
          expect(modelFetch).toHaveBeenCalledTimes(1);
          return;
        }
      } else if (followup === "live-lease") {
        const deferred = await approvalHandler(graphDecision);
        expect(deferred.status, deferred.body).toBe(200);
        const deferredEvents = await fixture.handle.ledger.readAll();
        expect(deferredEvents.filter(event => event.type === "agent.resident-domain.human-approved.v1")).toHaveLength(1);
        expect(deferredEvents.some(event => event.type === "assertion.accepted")).toBe(false);
        fixture.advancePastLeaseExpiry();
      }
      if (followup === "post-acceptance-crash") {
        const originalPut = FileBlobStore.prototype.put;
        const put = vi.spyOn(FileBlobStore.prototype, "put").mockImplementation(async function (this: FileBlobStore, bytes) {
          if (Buffer.from(bytes).toString("utf8").includes("graphReview")) throw new Error("Interrupted before follow-up transfer.");
          return originalPut.call(this, bytes);
        });
        try {
          expect((await approvalHandler(graphDecision)).status).toBe(500);
        } finally {
          put.mockRestore();
        }
        const interrupted = await fixture.handle.ledger.readAll();
        expect(interrupted.filter(event => event.type === "assertion.accepted")).toHaveLength(1);
        const graphResult = interrupted.find(event => event.type === "agent.resident-domain.completed.v1" &&
          event.payload.requestEventId === graph.id);
        expect(graphResult).toBeDefined();
        expect(interrupted.some(event => event.type === "agent.tool.requested" &&
          event.context.causationId === graphResult?.id)).toBe(false);
        await approvalHandler.close();
        advanceToGraphDeadline(1);
        approvalHandler = open();
      }
      const graphApproval = await approvalHandler(followup === "live-lease" || followup === "post-acceptance-crash"
        ? { method: "POST", url: "/api/agent/supervision/resume", headers }
        : graphDecision);
      expect(graphApproval.status, graphApproval.body).toBe(200);
      const approvedEvents = await fixture.handle.ledger.readAll();
      const reclaim = approvedEvents.find(event => event.type === "agent.task.orchestration.claimed" &&
        event.context.causationId === release.id);
      if (reclaim === undefined) throw new Error("Expected a durable graph reclaim.");
      expect(approvedEvents.filter(event => event.type === "assertion.accepted")).toHaveLength(1);
      expect(buildOntologyWorkspaceReadDto(approvedEvents).assertions).toContainEqual(expect.objectContaining({
        assertionId: proposal.payload.assertionId, reviewState: "accepted", grounding: proposal.payload.grounding
      }));
      expect(approvedEvents.filter(event => event.type === "agent.resident-domain.human-approved.v1")).toHaveLength(1);
      expect(approvedEvents.filter(event => event.type === "agent.resident-domain.completed.v1")).toHaveLength(1);
      if (followup === "planner") {
        const completedPreview = await approvalHandler({
          method: "GET", url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}`, headers
        });
        expect(completedPreview.status, completedPreview.body).toBe(200);
        expect(JSON.parse(completedPreview.body).item).not.toHaveProperty("sourcedGraphGrounding");
      }
      expect(approvedEvents.some(event => event.type === "agent.specialist-handoff.recorded" &&
        event.payload.runId === runId)).toBe(false);
      expect(approvedEvents.some(event => event.type === "agent.task.orchestration.completed" &&
        event.payload.runId === runId)).toBe(false);
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const binding = { ...claim.payload, runId };
      const trace = approvedEvents.slice(0, approvedEvents.indexOf(reclaim) + 1);
      await expect(readExactResidentGraphReclaim(trace, binding, reclaim.id, scope)).resolves.toMatchObject({
        authorityAnchor: authorization.id
      });
      await expect(readExactResidentGraphReclaim(trace, binding, reclaim.id, {
        ...scope, readPacket: async () => Buffer.from("tampered packet")
      })).resolves.toBeUndefined();
      const extra = { ...graph, id: "evt_unexpected_graph_request" };
      await expect(readExactResidentGraphReclaim([...trace.slice(0, -1), extra, reclaim], binding, reclaim.id, scope))
        .resolves.toBeUndefined();
      const lease = approvedEvents.find((event) => event.type === "agent.wake.supervisor.lease.claimed.v1");
      if (lease === undefined) throw new Error("Expected a durable supervisor lease.");
      const recovery = {
        ...lease,
        id: "evt_supervisor_recovery_between_approval_and_reclaim",
        type: "agent.wake.supervisor.recovery.verified.v1" as const
      } as unknown as KnowledgeEvent;
      await expect(readExactResidentGraphReclaim(
        [...trace.slice(0, -1), lease, recovery, reclaim], binding, reclaim.id, scope
      )).resolves.toMatchObject({ authorityAnchor: authorization.id });
      await expect(readExactResidentGraphReclaim(
        [...trace.slice(0, -1), recovery, extra, reclaim], binding, reclaim.id, scope
      )).resolves.toBeUndefined();
      const secondRequests = approvedEvents.filter(event => event.type === "agent.tool.requested" &&
        event.payload.runId === runId && event.context.causationId === approvedEvents.find(event =>
          event.type === "agent.resident-domain.completed.v1")?.id);
      expect(secondRequests).toHaveLength(1);
      const [second] = secondRequests;
      if (second?.type !== "agent.tool.requested") throw new Error("Expected a separately approved second turn.");
      expect(second.payload.toolRequestId).not.toBe(awaiting.toolRequestId);
      await approvalHandler.close();
      approvalHandler = open();
      expect((await approvalHandler(graphDecision)).status).toBe(409);
      const secondPreview = await approvalHandler({
        method: "GET", url: `/api/agent/approvals/${second.payload.toolRequestId}`, headers
      });
      expect(secondPreview.status, secondPreview.body).toBe(200);
      expect(JSON.parse(secondPreview.body).item.sourcedTurnPacket).toMatchObject({
        text: expect.stringContaining("graphReview"), previewHash: second.payload.previewHash
      });
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const secondApproval = {
        method: "POST" as const, url: `/api/agent/approvals/${second.payload.toolRequestId}/approve`, headers,
        body: JSON.stringify({ approvedPreviewHash: second.payload.previewHash, rationale: "Send the reviewed graph result." })
      };
      expect((await foreignHandler(secondApproval)).status).toBe(409);
      const secondResponse = await approvalHandler(secondApproval);
      expect(secondResponse.status, secondResponse.body).toBe(200);
      await approvalHandler.close();
      approvalHandler = open();
      expect((await approvalHandler(secondApproval)).status).toBe(409);
      expect(modelFetch).toHaveBeenCalledTimes(2);
      const finalEvents = await fixture.handle.ledger.readAll();
      expect(finalEvents.filter(event => event.type === "agent.provider.mounted-authorized.v1" &&
        event.payload.runId === runId)).toHaveLength(1);
      expect(finalEvents.filter(event => event.type === "agent.model-invocation.completed" &&
        event.payload.runId === runId)).toHaveLength(2);
      expect(finalEvents.filter(event => event.type === "agent.resident-domain.requested.v1" &&
        event.payload.logicalLocator.runId === runId)).toEqual([graph]);
      const handoffs = finalEvents.filter(event => event.type === "agent.specialist-handoff.recorded" &&
        event.payload.runId === runId);
      expect(handoffs).toHaveLength(1);
      expect(finalEvents.filter(event => event.type === "agent.specialist-run.completed" &&
        event.payload.runId === runId)).toMatchObject([{ context: { causationId: handoffs[0]?.id } }]);
      expect(finalEvents.filter(event => event.type === "agent.task.orchestration.completed" &&
        event.payload.runId === runId)).toMatchObject([{ payload: { handoffRecordedEventId: handoffs[0]?.id } }]);
      expect((await fixture.handle.ledger.readStream(`agent_task_${taskId}`)).at(-1))
        .toMatchObject({ type: "agent.task.status.changed", payload: { status: "completed", runId } });
      const mounted = fixture.handle.mountedWorkspace;
      if (mounted === undefined) throw new Error("Expected the sourced workspace.");
      const replay = await buildSpecialistHandoffProjection({
        events: finalEvents, runId, taskId,
        manifestReader: new FileBlobStore(join(mounted.paths.derivativeRoot, "specialist-handoff-manifest"))
      });
      expect(replay).toMatchObject({
        state: "task-completed", diagnostics: [],
        selectedHandoff: { status: "ready-for-review" },
        selectedReadback: { recordedEventId: handoffs[0]?.id }
      });
      const [draft] = replay.selectedHandoff?.outputArtifacts ?? [];
      if (draft === undefined) throw new Error("Expected the sourced model draft.");
      expect(await readMountedSourcedOutputArtifact(fixture.handle, draft.artifactHash)).toMatchObject({
        message: { content: "The operator accepted one sourced assertion." }
      });
      if (followup === "planner") {
        fixture.advancePastLeaseExpiry();
        const planner = await approvalHandler({
          method: "POST", url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`, headers,
          body: JSON.stringify({
            runId: fixture.plannerRunId, runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
          })
        });
        expect(planner.status, planner.body).toBe(409);
        const plannerEvents = (await fixture.handle.ledger.readAll()).filter(event =>
          "runId" in event.payload && event.payload.runId === fixture.plannerRunId);
        expect(plannerEvents.map(event => event.type)).toEqual(expect.arrayContaining([
          "agent.model-invocation.requested", "agent.model-invocation.failed", "agent.specialist-run.failed"
        ]));
        expect(plannerEvents.map(event => event.type)).not.toContain("agent.tool.requested");
        expect(plannerEvents.find(event => event.type === "agent.specialist-run.failed")?.payload)
          .toMatchObject({ category: "provider-unavailable", retryable: false });
      }
    } finally {
      await firstHandler.close();
      await foreignHandler?.close();
      await approvalHandler?.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }

  async function openPolicySourcedRun(options: {
    readonly runType: "timeline-builder" | "contradiction-finder" | "report-builder";
    readonly secondEvidence?: boolean;
    readonly legacy?: boolean;
    readonly textOnly?: boolean;
  }) {
    const evidenceText = "From: Parker Reed\nDate: 2026-04-02\n\nmounted resident sourced evidence bytes";
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true, mediaType: "text/plain", sourceBytes: Buffer.from(evidenceText, "utf8"),
      ...(options.secondEvidence === true ? { secondEvidence: "undated", contradictionIncludesSecondEvidence: true } : {})
    });
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-policy-operator-token";
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_API_KEY", "disposable-source-model-key");
    const modelFetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const packet = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
      if (packet.graphReview !== undefined || options.textOnly === true) {
        return new Response(JSON.stringify({ choices: [{ message: {
          role: "assistant", content: "The operator accepted one sourced assertion."
        } }] }));
      }
      const choice = packet.choices.find((entry: { evidenceId: string }) => entry.evidenceId === fixture.evidenceId);
      return new Response(JSON.stringify({ choices: [{ message: {
        role: "assistant", content: "Please review this source.",
        tool_calls: [{ id: "call_sourced_review", type: "function", function: {
          name: "select_graph_review_target",
          arguments: JSON.stringify({ choiceId: choice.id, ...(choice.action === "propose" ? { assertion: {
            subjectRef: "Parker Reed", predicate: "has-reviewed-record", object: true, confidence: 0.8,
            grounding: { claimKind: "reported-statement", sourceActor: "Parker Reed", asOfDate: "2026-04-02",
              quote: "mounted resident sourced evidence bytes" }
          } } : {}) })
        } }]
      } }] }));
    });
    vi.stubGlobal("fetch", modelFetch);
    const open = (legacy = options.legacy === true) => createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      ...(legacy ? { legacySourcedTurnApprovalForTest: true } : {}),
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    const taskId = options.runType === "timeline-builder" ? fixture.timelineTaskId
      : options.runType === "contradiction-finder" ? fixture.contradictionTaskId : fixture.reportTaskId;
    const runId = options.runType === "timeline-builder" ? fixture.timelineRunId
      : options.runType === "contradiction-finder" ? fixture.contradictionRunId : fixture.reportRunId;
    const evidenceIds = options.secondEvidence === true ? [fixture.evidenceId, fixture.secondEvidenceId!] : [fixture.evidenceId];
    const start = async (handler: ReturnType<typeof open>) => await handler({
      method: "POST", url: `/api/agent/tasks/${taskId}/sourced-investigation`, headers,
      body: JSON.stringify({ runId, runType: options.runType, evidenceIds })
    });
    return { fixture, operator, modelFetch, open, headers, taskId, runId, start };
  }

  async function expectAuditedPolicySend(
    fixture: Awaited<ReturnType<typeof mountedSourcedResidentFactoryFixture>>,
    request: KnowledgeEventOf<"agent.tool.requested">,
    sentBody: string
  ) {
    const events = await fixture.handle.ledger.readAll();
    const stream = events.filter(event => event.streamId === request.streamId);
    expect(stream.map(event => event.type)).toEqual(["agent.tool.requested", "agent.tool.policy-authorized.v1"]);
    const authorization = stream[1];
    if (authorization?.type !== "agent.tool.policy-authorized.v1") throw new Error("Expected a policy authorization.");
    expect(authorization.context.actor).toMatchObject({ id: "agent_default", kind: "agent" });
    expect(authorization.payload).toMatchObject({
      toolRequestId: request.payload.toolRequestId, operatorId: "actor_sourced_operator",
      authorizedPreviewHash: request.payload.previewHash, packetHash: request.payload.inputArtifactHashes?.[0],
      approvalClass: "provider-byte-transfer", policyRef: "model-input-policy:drake:2026-12-21"
    });
    const invocation = events.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
      event.type === "agent.model-invocation.requested" && event.context.causationId === authorization.id);
    if (invocation === undefined) throw new Error("Expected an audit record before the send.");
    const completed = events.find(event => event.type === "agent.model-invocation.completed" &&
      event.context.causationId === invocation.id);
    expect(events.indexOf(invocation)).toBeLessThan(events.indexOf(completed!));
    expect(invocation.payload).toMatchObject({ providerId: "provider_openrouter", modelFamily: "approved-model", runId: request.payload.runId });
    expect(invocation.payload).toMatchObject({
      safetyClass: "policy-authorized",
      requestBodyHash: `sha256:${createHash("sha256").update(sentBody, "utf8").digest("hex")}`,
      requestBodySizeBytes: Buffer.byteLength(sentBody, "utf8")
    });
    const packet = await new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "mounted-sourced-turns"))
      .get(authorization.payload.packetHash as `sha256:${string}`);
    expect(`sha256:${createHash("sha256").update(packet).digest("hex")}`).toBe(authorization.payload.packetHash);
    const { turn } = JSON.parse(packet.toString("utf8")) as { turn: { messages: { content: string }[]; tools: unknown[] } };
    expect(`sha256:${createHash("sha256").update(JSON.stringify({ messages: turn.messages, tools: turn.tools })).digest("hex")}`)
      .toBe(invocation.payload.inputArtifactHash);
    const sent = JSON.parse(sentBody) as { messages: { content: string }[] };
    expect(sent.messages.map(message => message.content)).toEqual(turn.messages.map(message => message.content));
    return authorization;
  }

  it.each(["timeline-builder", "contradiction-finder"] as const)(
    "sends both %s model turns under the standing model-input policy with an audit record and no per-send approval",
    async (runType) => {
      const run = await openPolicySourcedRun({ runType });
      let handler = run.open();
      try {
        const started = await run.start(handler);
        expect(started.status, started.body).toBe(200);
        expect(started.body).not.toContain("mounted resident sourced evidence bytes");
        expect(run.modelFetch).toHaveBeenCalledTimes(1);
        let events = await run.fixture.handle.ledger.readAll();
        expect(events.some(event => event.type === "agent.tool.approved")).toBe(false);
        const first = events.find((event): event is KnowledgeEventOf<"agent.tool.requested"> =>
          event.type === "agent.tool.requested" && event.payload.runId === run.runId &&
          event.payload.toolId === "agent.provider-byte-transfer.turn");
        if (first === undefined) throw new Error("Expected the first sourced turn request.");
        await expectAuditedPolicySend(run.fixture, first, String((run.modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body));
        const queue = JSON.parse((await handler({ method: "GET", url: "/api/agent/approvals", headers: run.headers })).body).queue;
        expect(queue.pending.some((item: { toolRequestId: string }) => item.toolRequestId === first.payload.toolRequestId)).toBe(false);
        const humanApproval = await handler({
          method: "POST", url: `/api/agent/approvals/${first.payload.toolRequestId}/approve`, headers: run.headers,
          body: JSON.stringify({ rationale: "Approve this exact sourced transfer.", approvedPreviewHash: first.payload.previewHash })
        });
        expect(humanApproval.status, humanApproval.body).toBe(409);
        const graph = events.find(event => event.type === "agent.resident-domain.requested.v1" &&
          event.payload.logicalLocator.runId === run.runId);
        if (graph?.type !== "agent.resident-domain.requested.v1") throw new Error("Expected a pending graph review.");
        expect(events.some(event => event.type === "assertion.accepted")).toBe(false);
        expect(run.modelFetch).toHaveBeenCalledTimes(1);
        await handler.close();
        run.fixture.advancePastLeaseExpiry();
        handler = run.open();
        const graphApproval = await handler({
          method: "POST", url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}/approve`, headers: run.headers,
          body: JSON.stringify({ approvedPreviewHash: graph.payload.previewHash, rationale: "Reviewed the selected source." })
        });
        expect(graphApproval.status, graphApproval.body).toBe(200);
        expect(run.modelFetch).toHaveBeenCalledTimes(2);
        events = await run.fixture.handle.ledger.readAll();
        expect(events.filter(event => event.type === "agent.resident-domain.human-approved.v1")).toHaveLength(1);
        const graphCompleted = events.find(event => event.type === "agent.resident-domain.completed.v1");
        const second = events.find((event): event is KnowledgeEventOf<"agent.tool.requested"> =>
          event.type === "agent.tool.requested" && event.context.causationId === graphCompleted?.id);
        if (second === undefined) throw new Error("Expected the second sourced turn request.");
        await expectAuditedPolicySend(run.fixture, second, String((run.modelFetch.mock.calls[1] as unknown as [unknown, { body: string }])[1].body));
        expect(events.some(event => event.type === "agent.tool.approved")).toBe(false);
        expect(events.some(event => event.type === "agent.specialist-handoff.recorded" && event.payload.runId === run.runId)).toBe(true);
      } finally {
        await handler.close();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each([true, false])("drops credential-risk evidence from a sourced model turn and carries on with the rest (tagged: %s)", async (tagged) => {
    const run = await openPolicySourcedRun({ runType: "contradiction-finder", secondEvidence: true });
    const handler = run.open();
    try {
      if (tagged) {
        await new GovernanceService({ ledger: run.fixture.handle.ledger, actor: run.operator }).classifyEvidence({
          evidenceId: run.fixture.secondEvidenceId!,
          policy: activeGovernancePolicyRef(await run.fixture.handle.ledger.readAll()),
          classifier: { actorId: run.operator.id, kind: "human", label: run.operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
        });
      }
      const started = await run.start(handler);
      expect(started.status, started.body).toBe(200);
      expect(run.modelFetch).toHaveBeenCalledTimes(1);
      const sent = String((run.modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(sent).toContain("mounted resident sourced evidence bytes");
      if (tagged) {
        expect(sent).not.toContain("mounted resident second sourced evidence bytes");
        expect(sent).not.toContain(run.fixture.secondEvidenceId!);
      } else {
        expect(sent).toContain("mounted resident second sourced evidence bytes");
      }
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each(["credential-risk", "quarantined"] as const)(
    "refuses a sourced model turn when all selected evidence is %s, before any claim or send",
    async (state) => {
      const run = await openPolicySourcedRun({ runType: "timeline-builder" });
      const handler = run.open();
      try {
        const governance = new GovernanceService({ ledger: run.fixture.handle.ledger, actor: run.operator });
        if (state === "credential-risk") {
          await governance.classifyEvidence({
            evidenceId: run.fixture.evidenceId,
            policy: activeGovernancePolicyRef(await run.fixture.handle.ledger.readAll()),
            classifier: { actorId: run.operator.id, kind: "human", label: run.operator.label },
            tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
          });
        } else {
          await governance.quarantineEvidence({
            evidenceId: run.fixture.evidenceId, quarantineId: "quarantine_synthetic_sourced",
            quarantinedBy: run.operator.id, reason: "Synthetic quarantine marker.", lockLevel: "workflow"
          });
        }
        const started = await run.start(handler);
        expect(started.status, started.body).toBe(409);
        expect(started.body).not.toContain("mounted resident sourced evidence bytes");
        expect(run.modelFetch).not.toHaveBeenCalled();
        expect((await run.fixture.handle.ledger.readAll()).some(event =>
          event.type === "agent.task.orchestration.claimed" && event.payload.taskId === run.taskId)).toBe(false);
      } finally {
        await handler.close();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }, mountedSourcedMultiWorkflowTimeoutMs);

  it("sends redaction-required sourced evidence to the model under the standing policy", async () => {
    const run = await openPolicySourcedRun({ runType: "timeline-builder" });
    const handler = run.open();
    try {
      await new GovernanceService({ ledger: run.fixture.handle.ledger, actor: run.operator }).applyEvidenceRedaction({
        evidenceId: run.fixture.evidenceId, redactionId: "redaction_synthetic_sourced", appliedBy: run.operator.id,
        rationale: "Synthetic redaction-required marker."
      });
      const started = await run.start(handler);
      expect(started.status, started.body).toBe(200);
      expect(run.modelFetch).toHaveBeenCalledTimes(1);
      expect(String((run.modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body))
        .toContain("mounted resident sourced evidence bytes");
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("keeps the per-send human approval for a model-backed report-builder turn", async () => {
    const run = await openPolicySourcedRun({ runType: "report-builder" });
    const handler = run.open();
    try {
      const started = await run.start(handler);
      expect(started.status, started.body).toBe(200);
      expect(JSON.parse(started.body)).toMatchObject({ status: "waiting-for-approval" });
      expect((await run.fixture.handle.ledger.readAll()).some(event => event.type === "agent.tool.policy-authorized.v1")).toBe(false);
      expect(run.modelFetch).not.toHaveBeenCalled();
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("reports a failed sourced run when the policy-authorized model turn returns no graph-review action", async () => {
    const run = await openPolicySourcedRun({ runType: "timeline-builder", textOnly: true });
    const handler = run.open();
    try {
      const started = await run.start(handler);
      expect(started.status, started.body).toBe(200);
      expect(JSON.parse(started.body)).toMatchObject({ status: "failed", category: "model-output-invalid" });
      expect((await run.fixture.handle.ledger.readStream(`agent_task_${run.taskId}`)).at(-1))
        .toMatchObject({ type: "agent.task.status.changed", payload: { status: "failed" } });
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  async function approvePolicyGraphReview(run: Awaited<ReturnType<typeof openPolicySourcedRun>>) {
    let handler = run.open();
    const started = await run.start(handler);
    expect(started.status, started.body).toBe(200);
    const graph = (await run.fixture.handle.ledger.readAll()).find(event =>
      event.type === "agent.resident-domain.requested.v1" && event.payload.logicalLocator.runId === run.runId);
    if (graph?.type !== "agent.resident-domain.requested.v1") throw new Error("Expected a pending graph review.");
    await handler.close();
    run.fixture.advancePastLeaseExpiry();
    handler = run.open();
    const approved = await handler({
      method: "POST", url: `/api/agent/approvals/${graph.payload.logicalLocator.toolRequestId}/approve`, headers: run.headers,
      body: JSON.stringify({ approvedPreviewHash: graph.payload.previewHash, rationale: "Reviewed the selected source." })
    });
    return { handler, approved };
  }

  it("resumes a policy-authorized follow-up turn that was interrupted before its send", async () => {
    const run = await openPolicySourcedRun({ runType: "timeline-builder" });
    const original = SQLiteEventLedger.prototype.appendWithPrecommitGuard;
    let interrupted = false;
    const spy = vi.spyOn(SQLiteEventLedger.prototype, "appendWithPrecommitGuard").mockImplementation(async function (
      this: SQLiteEventLedger, event, options, guard
    ) {
      if (!interrupted && event.type === "agent.model-invocation.requested" &&
        (await this.readAll()).some(prior => prior.type === "agent.resident-domain.completed.v1")) {
        interrupted = true;
        throw new Error("Interrupted before the follow-up send.");
      }
      return await original.call(this, event, options, guard);
    });
    let handler: Awaited<ReturnType<typeof approvePolicyGraphReview>>["handler"] | undefined;
    try {
      const review = await approvePolicyGraphReview(run);
      handler = review.handler;
      expect(review.approved.status).toBeGreaterThanOrEqual(400);
      expect(interrupted).toBe(true);
      spy.mockRestore();
      expect(run.modelFetch).toHaveBeenCalledTimes(1);
      const authorized = (await run.fixture.handle.ledger.readAll()).filter(event => event.type === "agent.tool.policy-authorized.v1");
      expect(authorized).toHaveLength(2);
      await handler.close();
      handler = run.open();
      const followUp = (await run.fixture.handle.ledger.readAll()).find(event => event.id === authorized[1]!.context.causationId);
      if (followUp?.type !== "agent.tool.requested") throw new Error("Expected the follow-up request.");
      const retry = (previewHash: string) => handler!({
        method: "POST", url: `/api/agent/approvals/${followUp.payload.toolRequestId}/approve`, headers: run.headers,
        body: JSON.stringify({ rationale: "Retry the authorized follow-up.", approvedPreviewHash: previewHash })
      });
      expect((await retry(`sha256:${"0".repeat(64)}`)).status).toBe(409);
      expect(run.modelFetch).toHaveBeenCalledTimes(1);
      const resumed = await retry(followUp.payload.previewHash);
      expect(resumed.status, resumed.body).toBe(200);
      expect(run.modelFetch).toHaveBeenCalledTimes(2);
      expect((await retry(followUp.payload.previewHash)).status).toBe(409);
      expect(run.modelFetch).toHaveBeenCalledTimes(2);
      const events = await run.fixture.handle.ledger.readAll();
      expect(events.filter(event => event.type === "agent.model-invocation.requested" &&
        event.context.causationId === authorized[1]!.id)).toHaveLength(1);
      expect(events.some(event => event.type === "agent.specialist-handoff.recorded" && event.payload.runId === run.runId)).toBe(true);
    } finally {
      spy.mockRestore();
      await handler?.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("does not send the follow-up turn when its evidence becomes credential-risk after policy authorization", async () => {
    const run = await openPolicySourcedRun({ runType: "timeline-builder" });
    const original = SQLiteEventLedger.prototype.appendWithPrecommitGuard;
    let tagged = false;
    const spy = vi.spyOn(SQLiteEventLedger.prototype, "appendWithPrecommitGuard").mockImplementation(async function (
      this: SQLiteEventLedger, event, options, guard
    ) {
      const appended = await original.call(this, event, options, guard);
      if (!tagged && event.type === "agent.tool.policy-authorized.v1" &&
        (await this.readAll()).some(prior => prior.type === "agent.resident-domain.completed.v1")) {
        tagged = true;
        await new GovernanceService({ ledger: run.fixture.handle.ledger, actor: run.operator }).classifyEvidence({
          evidenceId: run.fixture.evidenceId,
          policy: activeGovernancePolicyRef(await run.fixture.handle.ledger.readAll()),
          classifier: { actorId: run.operator.id, kind: "human", label: run.operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic late credential-risk marker." }]
        });
      }
      return appended;
    });
    let handler: Awaited<ReturnType<typeof approvePolicyGraphReview>>["handler"] | undefined;
    try {
      const review = await approvePolicyGraphReview(run);
      handler = review.handler;
      expect(tagged).toBe(true);
      expect(review.approved.status).toBeGreaterThanOrEqual(400);
      expect(run.modelFetch).toHaveBeenCalledTimes(1);
      spy.mockRestore();
      await handler.close();
      handler = run.open();
      const authorizedEvents = await run.fixture.handle.ledger.readAll();
      const followUp = authorizedEvents.find(event => event.type === "agent.tool.requested" &&
        authorizedEvents.find(prior => prior.id === event.context.causationId)?.type === "agent.resident-domain.completed.v1");
      if (followUp?.type !== "agent.tool.requested") throw new Error("Expected the follow-up request.");
      const retried = await handler({
        method: "POST", url: `/api/agent/approvals/${followUp.payload.toolRequestId}/approve`, headers: run.headers,
        body: JSON.stringify({ rationale: "Retry the authorized follow-up.", approvedPreviewHash: followUp.payload.previewHash })
      });
      expect(retried.status, retried.body).toBeGreaterThanOrEqual(400);
      expect(run.modelFetch).toHaveBeenCalledTimes(1);
      const events = await run.fixture.handle.ledger.readAll();
      expect(events.filter(event => event.type === "agent.model-invocation.requested" &&
        event.payload.runId === run.runId)).toHaveLength(1);
    } finally {
      spy.mockRestore();
      await handler?.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("keeps an old pending sourced transfer approval closed instead of authorizing it by policy", async () => {
    const run = await openPolicySourcedRun({ runType: "timeline-builder", legacy: true });
    let handler = run.open(true);
    try {
      const started = await run.start(handler);
      expect(started.status, started.body).toBe(200);
      const awaiting = JSON.parse(started.body) as { status: string; toolRequestId: string; previewHash: string };
      expect(awaiting.status).toBe("waiting-for-approval");
      await handler.close();
      handler = run.open(false);
      const resumed = await handler({ method: "POST", url: "/api/agent/supervision/resume", headers: run.headers });
      expect(resumed.status, resumed.body).toBe(200);
      const events = await run.fixture.handle.ledger.readAll();
      expect(events.some(event => event.type === "agent.tool.policy-authorized.v1")).toBe(false);
      expect(run.modelFetch).not.toHaveBeenCalled();
      const queue = JSON.parse((await handler({ method: "GET", url: "/api/agent/approvals", headers: run.headers })).body).queue;
      expect(queue.pending.some((item: { toolRequestId: string }) => item.toolRequestId === awaiting.toolRequestId)).toBe(true);
      const stale = await handler({
        method: "POST", url: `/api/agent/approvals/${awaiting.toolRequestId}/approve`, headers: run.headers,
        body: JSON.stringify({ rationale: "Approve a changed preview.", approvedPreviewHash: `sha256:${"0".repeat(64)}` })
      });
      expect(stale.status, stale.body).toBeGreaterThanOrEqual(400);
      expect(run.modelFetch).not.toHaveBeenCalled();
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("refuses to start a sourced model turn while a resident wake lease holds the workspace", async () => {
    const run = await openPolicySourcedRun({ runType: "timeline-builder" });
    const handler = run.open();
    try {
      const wake = await handler({ method: "POST", url: "/api/agent/supervision/resume", headers: run.headers });
      expect(wake.status, wake.body).toBe(200);
      const started = await run.start(handler);
      expect(started.status, started.body).toBe(409);
      expect(started.body).toContain("wake lease");
      expect(run.modelFetch).not.toHaveBeenCalled();
      expect((await run.fixture.handle.ledger.readAll()).some(event =>
        event.type === "agent.task.orchestration.claimed" && event.payload.taskId === run.taskId)).toBe(false);
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each(sourcedHttpCases)("binds the private mounted factory before dispatching the first approved sourced HTTP turn (live lease: $liveLease; reversed evidence: $reversed; interleaved: $interleaved; deny: $deny; graph denial: $denyGraph; same task: $touchRun; media: $mediaType; encoding: $encoding; credential: $credential; text only: $textOnly; foreign choice: $foreignChoice)", async (testCase) => {
    await runSourcedHttpCase(testCase);
  });

  it("refuses a sourced transfer approval while supervision is paused without recording the approval", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true, mediaType: "text/plain",
      sourceBytes: Buffer.from("From: Parker Reed\nDate: 2026-04-02\n\nmounted resident sourced evidence bytes")
    });
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-transfer-operator-token";
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_API_KEY", "disposable-source-model-key");
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: {
      role: "assistant", content: "Please review this source.", tool_calls: []
    } }] })));
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [], legacySourcedTurnApprovalForTest: true,
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const started = await handler({
        method: "POST", url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`, headers,
        body: JSON.stringify({
          runId: fixture.timelineRunId, runType: "timeline-builder", evidenceIds: [fixture.evidenceId]
        })
      });
      expect(started.status, started.body).toBe(200);
      const awaiting = JSON.parse(started.body);
      const paused = await handler({ method: "POST", url: "/api/agent/supervision/pause", headers });
      expect(paused.status, paused.body).toBe(200);
      const blocked = await handler({
        method: "POST", url: `/api/agent/approvals/${awaiting.toolRequestId}/approve`, headers,
        body: JSON.stringify({ rationale: "Approve this exact sourced transfer.", approvedPreviewHash: awaiting.previewHash })
      });
      expect(blocked.status, blocked.body).toBe(409);
      expect(blocked.body).toContain("paused");
      expect((await fixture.handle.ledger.readAll()).some(event =>
        event.type === "agent.tool.approved" && event.payload.toolRequestId === awaiting.toolRequestId)).toBe(false);
      expect(modelFetch).not.toHaveBeenCalled();
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("resumes an approved sourced transfer that never reached provider authorization", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      ontologyReviewEvidence: true, mediaType: "text/plain",
      sourceBytes: Buffer.from("From: Parker Reed\nDate: 2026-04-02\n\nmounted resident sourced evidence bytes")
    });
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-sourced-transfer-operator-token";
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_OPENROUTER_API_KEY", "disposable-source-model-key");
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: {
      role: "assistant", content: "The sourced model returned no action.", tool_calls: []
    } }] })));
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [], legacySourcedTurnApprovalForTest: true,
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const started = await handler({
        method: "POST", url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`, headers,
        body: JSON.stringify({
          runId: fixture.timelineRunId, runType: "timeline-builder", evidenceIds: [fixture.evidenceId]
        })
      });
      expect(started.status, started.body).toBe(200);
      const awaiting = JSON.parse(started.body);
      const paused = await handler({ method: "POST", url: "/api/agent/supervision/pause", headers });
      expect(paused.status, paused.body).toBe(200);
      const snapshot = await fixture.handle.ledger.readAll();
      await createAgentToolGateway({
        ledger: fixture.handle.ledger,
        actor: { id: "actor_local_runtime_approval_gateway", kind: "system", label: "Local Runtime Approval Gateway" },
        now: fixture.now
      }).approveTool({
        toolRequestId: awaiting.toolRequestId,
        approvedPreviewHash: awaiting.previewHash,
        actor: operator,
        rationale: "Approve this exact sourced transfer.",
        expectedGlobalEventCount: snapshot.length
      });
      expect(modelFetch).not.toHaveBeenCalled();
      const resumed = await handler({ method: "POST", url: "/api/agent/supervision/resume", headers });
      expect(resumed.status, resumed.body).toBe(200);
      fixture.advancePastLeaseExpiry();
      const continued = await handler({
        method: "POST", url: `/api/agent/approvals/${awaiting.toolRequestId}/approve`, headers,
        body: JSON.stringify({ rationale: "Approve this exact sourced transfer.", approvedPreviewHash: awaiting.previewHash })
      });
      expect(continued.status, continued.body).toBe(200);
      expect(modelFetch).toHaveBeenCalledTimes(1);
      expect((await fixture.handle.ledger.readAll()).some(event =>
        event.type === "agent.model-invocation.completed" && event.payload.runId === fixture.timelineRunId)).toBe(true);
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each(["mistral-large-4", "deepseek-v4-1-flash-1017", "zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-5-4"])(
    "uses the configured Mistral model %s for the mounted sourced approval flow",
    async (model) => {
      await runSourcedHttpCase({ liveLease: false, reversed: false, interleaved: false, mediaType: "text/plain" }, undefined, "mistral", model);
    }
  );

  it("plans after completing a model-backed sourced graph investigation", async () => {
    await runSourcedHttpCase({ liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain" }, "planner");
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("withholds graph grounding after evidence access is revoked", async () => {
    await runSourcedHttpCase({ liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain" }, "credential-review");
  });

  it("resumes a sourced graph checkpoint when the clock advances during the first model turn", async () => {
    await runSourcedHttpCase({ liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain" },
      "advancing-clock", "mistral", "deepseek-v4-1-flash-1017");
  });

  it("records the no-tools Mistral summary handoff when tool_calls is null", async () => {
    await runSourcedHttpCase({ liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain" },
      "null-tool-calls", "mistral", "zai-glm-5-3");
  });

  it("continues graph review after retried admission", async () => {
    await runSourcedHttpCase({
      liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain", failPacketWrite: true
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each(["live-lease", "crash"] as const)("resumes a committed graph approval after %s", async (followup) => {
    await runSourcedHttpCase({
      liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain"
    }, followup);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each(["canceled", "expired"] as const)("resumes supervision past a graph approval that is %s", async (followup) => {
    await runSourcedHttpCase({
      liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain"
    }, followup);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("queues the second turn after restart past the completed graph review deadline", async () => {
    await runSourcedHttpCase({
      liveLease: false, reversed: false, interleaved: true, mediaType: "text/plain"
    }, "post-acceptance-crash");
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("reaches both sourced run types through the production mounted resident HTTP caller", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    type SourcedRequest = {
      readonly taskId: string;
      readonly runId: string;
      readonly runType: "timeline-builder" | "contradiction-finder";
      readonly evidenceIds: readonly string[];
    };
    type SourcedSuccess = {
      readonly recorded: { readonly manifest: {
        readonly schemaVersion: string;
        readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
      } };
      readonly replay: { readonly state: string; readonly diagnostics: readonly unknown[] };
      readonly cockpit: { readonly selectedRun?: {
        readonly runId: string;
        readonly runType: string;
        readonly state: string;
        readonly handoff?: { readonly outputArtifacts: readonly { readonly artifactKind: string }[] };
      } };
    };
    const request = async (input: SourcedRequest) => await handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${input.taskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: input.runId,
            runType: input.runType,
            evidenceIds: input.evidenceIds
          })
        },
        handle: fixture.handle,
        actor: { id: "actor_sourced_factory_http", kind: "system", label: "Sourced Factory HTTP" },
        now: fixture.now,
        supervision: fixture.supervision
      });
    const success = (response: NonNullable<Awaited<ReturnType<typeof request>>>): SourcedSuccess => {
      expect(response?.status).toBe(200);
      return JSON.parse(response.body) as SourcedSuccess;
    };

    const timelineResponse = await request({
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    if (timelineResponse === undefined) throw new Error("sourced timeline route was not reached");
    const timeline = success(timelineResponse);
    expect(timeline).toMatchObject({
      recorded: { manifest: { schemaVersion: "agent-specialist-handoff-manifest.v2" } },
      replay: { state: "task-completed", diagnostics: [] },
      cockpit: { selectedRun: {
        runId: fixture.timelineRunId,
        runType: "timeline-builder",
        state: "completed",
        handoff: { outputArtifacts: [{ artifactKind: "timeline-artifact" }] }
      } }
    });
    const timelineArtifact = await readMountedSourcedOutputArtifact(
      fixture.handle,
      timeline.recorded.manifest.outputArtifacts[0]!.artifactHash
    );
    expect(timelineArtifact).toMatchObject({
      schemaVersion: "sourced-timeline-artifact.v1",
      items: [],
      omittedSources: [{
        sourceRef: fixture.evidenceId,
        reason: expect.stringMatching(/structured canonical source date/i)
      }],
      unresolvedPrompts: [expect.stringMatching(/source date|date range/i)]
    });

    const contradictionRequest = Object.freeze({
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder" as const,
      evidenceIds: [fixture.evidenceId]
    });
    const eventsBeforeLiveLeaseRetry = await fixture.handle.ledger.readAll();
    const artifactsBeforeLiveLeaseRetry = mountedSourcedArtifactSnapshot(fixture.handle);
    const liveLeaseResponse = await request(contradictionRequest);
    expect(liveLeaseResponse?.status).toBe(409);
    expect(liveLeaseResponse === undefined ? undefined : JSON.parse(liveLeaseResponse.body)).toMatchObject({
      ok: false,
      diagnostic: {
        message: "The current resident wake lease has already issued its one-shot investigation authority.",
        allowedRepairActions: [
          "retry after the current resident wake lease expires",
          "inspect resident supervision status without invoking a provider"
        ]
      }
    });
    expect(await fixture.handle.ledger.readAll()).toEqual(eventsBeforeLiveLeaseRetry);
    expect(mountedSourcedArtifactSnapshot(fixture.handle)).toEqual(artifactsBeforeLiveLeaseRetry);

    fixture.advancePastLeaseExpiry();
    const contradictionResponse = await request(contradictionRequest);
    if (contradictionResponse === undefined) throw new Error("sourced contradiction route was not reached");
    const contradiction = success(contradictionResponse);
    expect(contradiction).toMatchObject({
      recorded: { manifest: { schemaVersion: "agent-specialist-handoff-manifest.v2" } },
      replay: { state: "task-completed", diagnostics: [] },
      cockpit: { selectedRun: {
        runId: fixture.contradictionRunId,
        runType: "contradiction-finder",
        state: "completed",
        handoff: { outputArtifacts: [{ artifactKind: "contradiction-candidate-dossier" }] }
      } }
    });
    const contradictionArtifact = await readMountedSourcedOutputArtifact(
      fixture.handle,
      contradiction.recorded.manifest.outputArtifacts[0]!.artifactHash
    );
    expect(contradictionArtifact).toMatchObject({
      schemaVersion: "contradiction-candidate-dossier.v1",
      candidates: []
    });
    const events = await fixture.handle.ledger.readAll();
    expect(events.filter((event) => event.type === "agent.task.orchestration.completed")).toHaveLength(2);
    expect(events.filter((event) => event.type === "agent.specialist-handoff.recorded")).toHaveLength(2);
    expect(events.filter((event) => event.type === "agent.wake.supervisor.lease.claimed.v1")).toHaveLength(2);
    expect(events.filter((event) => event.type === "agent.model-invocation.requested" ||
      event.type === "agent.model-invocation.completed")).toHaveLength(0);
    expect(JSON.stringify([timeline.cockpit, contradiction.cockpit]))
      .not.toMatch(/mounted resident sourced evidence bytes|authorization:|provider body/i);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("rebuilds the exact mounted report packet and safe cockpit preview after restart without effects", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({ canonicalDatedFacts: true });
    const response = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.reportTaskId,
      runId: fixture.reportRunId,
      runType: "report-builder",
      evidenceIds: [fixture.evidenceId]
    });
    expect(response.status, response.body).toBe(200);
    const completed = JSON.parse(response.body) as {
      readonly recorded: { readonly manifest: {
        readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
      } };
      readonly replay: { readonly selectedHandoff?: unknown };
      readonly cockpit: { readonly selectedRun?: { readonly reportPreview?: unknown } };
    };
    const packetHash = completed.recorded.manifest.outputArtifacts[0]!.artifactHash;
    const packetBefore = await readMountedSourcedOutputArtifact(fixture.handle, packetHash);
    expect(packetBefore).toMatchObject({
      schemaVersion: "local-report-packet.v1",
      citationMap: [{
        acceptedAssertionRefs: [fixture.canonicalDatedFacts!.assertionId],
        evidenceCitations: [{ evidenceId: fixture.evidenceId }]
      }],
      truthBoundary: {
        localDerivativeOnly: true,
        exportAllowed: false,
        publicationAllowed: false,
        sensitiveOptInConsumed: false
      }
    });
    expect(completed.cockpit.selectedRun?.reportPreview).toMatchObject({
      schemaVersion: "agent-report-public-safe-preview.v1",
      mode: "preview-only"
    });

    const beforeEvents = await fixture.handle.ledger.readAll();
    expect(beforeEvents.filter((event) => [
      "agent.model-invocation.requested",
      "agent.model-invocation.completed",
      "agent.model-invocation.failed",
      "export.generated",
      "report.generated"
    ].includes(event.type))).toHaveLength(0);
    await fixture.supervision.stop();
    mountedSupervisions.splice(mountedSupervisions.indexOf(fixture.supervision), 1);
    fixture.handle.close();
    mountedHandles.splice(mountedHandles.indexOf(fixture.handle), 1);

    const restarted = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: fixture.workspaceRoot,
        env: {
          CESTUS_LOCAL_STORAGE: "portable-workspace",
          CESTUS_WORKSPACE_ROOT: fixture.workspaceRoot
        }
      }),
      actor: { id: "actor_report_restart", kind: "system", label: "Report Restart" },
      now: fixture.now
    });
    mountedHandles.push(restarted);
    const mounted = restarted.mountedWorkspace;
    if (mounted === undefined) throw new Error("restarted report fixture is not mounted");
    const replayed = await buildSpecialistHandoffProjection({
      events: await restarted.ledger.readAll(),
      manifestReader: new FileBlobStore(join(mounted.paths.derivativeRoot, "specialist-handoff-manifest")),
      runId: fixture.reportRunId,
      taskId: fixture.reportTaskId
    });
    const packetAfter = await readMountedSourcedOutputArtifact(restarted, packetHash);
    const cockpitResponse = await handleAgentHttpRoute({
      request: { method: "GET", url: "/api/agent/cockpit" },
      handle: restarted,
      actor: { id: "actor_report_restart", kind: "system", label: "Report Restart" },
      now: fixture.now,
      agentRuntimeFactory: mountedResidentTaskLocalAgentRuntimeFactory
    });
    if (cockpitResponse === undefined) throw new Error("restarted report cockpit route was not reached");
    const cockpit = JSON.parse(cockpitResponse.body) as {
      readonly selectedRun?: { readonly reportPreview?: unknown };
    };

    expect(replayed.state).toBe("task-completed");
    expect(replayed.selectedHandoff).toEqual(completed.replay.selectedHandoff);
    expect(packetAfter).toEqual(packetBefore);
    expect(cockpit.selectedRun?.reportPreview).toEqual(completed.cockpit.selectedRun?.reportPreview);
    expect(JSON.stringify(cockpit)).not.toMatch(/mounted resident sourced evidence bytes|authorization:|provider body|private mailbox body/i);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("omits the immediate POST report preview when the canonical packet disappears after handoff recording", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({ canonicalDatedFacts: true });
    const originalGet = FileBlobStore.prototype.get;
    let removedAfterRecording = false;
    let removedPacketHash: `sha256:${string}` | undefined;
    const getSpy = vi.spyOn(FileBlobStore.prototype, "get").mockImplementation(async function (
      this: FileBlobStore,
      contentHash: `sha256:${string}`
    ) {
      const rootDir = Reflect.get(this, "rootDir");
      if (!removedAfterRecording && typeof rootDir === "string" &&
        rootDir.endsWith("specialist-handoff-manifest")) {
        const recorded = (await fixture.handle.ledger.readAll()).find(
          (event): event is KnowledgeEventOf<"agent.specialist-handoff.recorded"> =>
            event.type === "agent.specialist-handoff.recorded" && event.payload.runId === fixture.reportRunId
        );
        const packetHash = recorded?.payload.outputArtifactHashes[0];
        if (recorded !== undefined && typeof packetHash === "string" &&
          /^sha256:[a-f0-9]{64}$/.test(packetHash) &&
          contentHash === recorded.payload.handoffManifestHash) {
          removedPacketHash = packetHash as `sha256:${string}`;
          unlinkSync(mountedArtifactPath(rootDir, removedPacketHash));
          removedAfterRecording = true;
        }
      }
      return await originalGet.call(this, contentHash);
    });
    try {
      const response = await runMountedSourcedResidentRequest(fixture, {
        taskId: fixture.reportTaskId,
        runId: fixture.reportRunId,
        runType: "report-builder",
        evidenceIds: [fixture.evidenceId]
      });
      expect(removedAfterRecording).toBe(true);
      if (removedPacketHash === undefined) throw new Error("removed report packet hash is unavailable");
      const mounted = fixture.handle.mountedWorkspace;
      if (mounted === undefined) throw new Error("mounted immediate report fixture is unavailable");
      await expect(new FileBlobStore(join(
        mounted.paths.derivativeRoot,
        "specialist-handoff-material"
      )).get(removedPacketHash)).resolves.toBeInstanceOf(Buffer);
      expect(response.status, response.body).toBe(200);
      expect(JSON.parse(response.body).cockpit?.selectedRun).not.toHaveProperty("reportPreview");
    } finally {
      getSpy.mockRestore();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("omits the report preview when its canonical manifest packet is missing despite an intact material copy", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({ canonicalDatedFacts: true });
    const response = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.reportTaskId,
      runId: fixture.reportRunId,
      runType: "report-builder",
      evidenceIds: [fixture.evidenceId]
    });
    expect(response.status, response.body).toBe(200);
    const packetHash = reportPacketHashFromResponse(response.body);
    const mounted = fixture.handle.mountedWorkspace;
    if (mounted === undefined) throw new Error("mounted report canonical replay fixture is unavailable");
    const manifestRoot = join(mounted.paths.derivativeRoot, "specialist-handoff-manifest");
    const materialRoot = join(mounted.paths.derivativeRoot, "specialist-handoff-material");
    await expect(new FileBlobStore(materialRoot).get(packetHash)).resolves.toBeInstanceOf(Buffer);
    await expect(new FileBlobStore(manifestRoot).get(packetHash)).resolves.toBeInstanceOf(Buffer);
    unlinkSync(mountedArtifactPath(manifestRoot, packetHash));

    const restarted = await restartMountedSourcedFixture(fixture);
    const cockpit = await handleAgentHttpRoute({
      request: { method: "GET", url: "/api/agent/cockpit" },
      handle: restarted,
      actor: { id: "actor_report_manifest_missing", kind: "system", label: "Report Manifest Missing" },
      now: fixture.now,
      agentRuntimeFactory: mountedResidentTaskLocalAgentRuntimeFactory
    });
    expect(cockpit?.status, cockpit?.body).toBe(200);
    expect(JSON.parse(cockpit!.body).selectedRun).not.toHaveProperty("reportPreview");
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("replays the report preview from its canonical manifest packet when the material copy is missing", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({ canonicalDatedFacts: true });
    const response = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.reportTaskId,
      runId: fixture.reportRunId,
      runType: "report-builder",
      evidenceIds: [fixture.evidenceId]
    });
    expect(response.status, response.body).toBe(200);
    const packetHash = reportPacketHashFromResponse(response.body);
    const mounted = fixture.handle.mountedWorkspace;
    if (mounted === undefined) throw new Error("mounted report material replay fixture is unavailable");
    const manifestRoot = join(mounted.paths.derivativeRoot, "specialist-handoff-manifest");
    const materialRoot = join(mounted.paths.derivativeRoot, "specialist-handoff-material");
    await expect(new FileBlobStore(manifestRoot).get(packetHash)).resolves.toBeInstanceOf(Buffer);
    await expect(new FileBlobStore(materialRoot).get(packetHash)).resolves.toBeInstanceOf(Buffer);
    unlinkSync(mountedArtifactPath(materialRoot, packetHash));

    const restarted = await restartMountedSourcedFixture(fixture);
    const cockpit = await handleAgentHttpRoute({
      request: { method: "GET", url: "/api/agent/cockpit" },
      handle: restarted,
      actor: { id: "actor_report_material_missing", kind: "system", label: "Report Material Missing" },
      now: fixture.now,
      agentRuntimeFactory: mountedResidentTaskLocalAgentRuntimeFactory
    });
    expect(cockpit?.status, cockpit?.body).toBe(200);
    expect(JSON.parse(cockpit!.body).selectedRun?.reportPreview).toMatchObject({
      schemaVersion: "agent-report-public-safe-preview.v1",
      mode: "preview-only",
      includedEvidenceRefs: [],
      excludedEvidence: [{ evidenceRef: fixture.evidenceId }]
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("reaches planner and PRR advice through the production mounted resident HTTP caller", async () => {
    const plannerFixture = await mountedSourcedResidentFactoryFixture();
    const prrFixture = await mountedSourcedResidentFactoryFixture();

    const invalidPlanner = await runMountedAdvisoryResidentRequest(plannerFixture, plannerFixture.plannerTaskId, {
      runId: plannerFixture.plannerRunId,
      runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001",
      evidenceIds: [plannerFixture.evidenceId]
    });
    const invalidPrr = await runMountedAdvisoryResidentRequest(prrFixture, prrFixture.prrTaskId, {
      runId: prrFixture.prrRunId,
      runType: "prr-negotiation",
      prrRequestId: "prr_req_sourced_factory_001",
      jurisdictionRuleRefs: [
        "jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"
      ],
      investigationId: "inv_extraneous_001"
    });
    expect(invalidPlanner.status).toBe(400);
    expect(invalidPrr.status).toBe(400);

    const [planner, prr] = await Promise.all([
      runMountedAdvisoryResidentRequest(plannerFixture, plannerFixture.plannerTaskId, {
        runId: plannerFixture.plannerRunId,
        runType: "investigation-planner",
        investigationId: "inv_sourced_factory_001"
      }),
      runMountedAdvisoryResidentRequest(prrFixture, prrFixture.prrTaskId, {
        runId: prrFixture.prrRunId,
        runType: "prr-negotiation",
        prrRequestId: "prr_req_sourced_factory_001",
        correspondenceId: "corr_prr_sourced_factory_001",
        jurisdictionRuleRefs: [
          "jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"
        ]
      })
    ]);

    expect(planner.status, planner.body).toBe(200);
    expect(JSON.parse(planner.body)).toMatchObject({
      cockpit: { selectedRun: { runType: "investigation-planner", state: "completed" } }
    });
    expect(prr.status, prr.body).toBe(200);
    expect(JSON.parse(prr.body)).toMatchObject({
      cockpit: { selectedRun: { runType: "prr-negotiation", state: "completed" } }
    });
    const draftFixture = await mountedSourcedResidentFactoryFixture();
    const draftRejected = await runMountedAdvisoryResidentRequest(draftFixture, draftFixture.prrTaskId, {
      runId: draftFixture.prrRunId,
      runType: "prr-negotiation",
      prrRequestId: "prr-draft-not-an-id",
      correspondenceId: "corr_prr_sourced_factory_001",
      jurisdictionRuleRefs: [
        "jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"
      ]
    });
    expect(draftRejected.status).toBe(400);
    const created = (await draftFixture.handle.ledger.readAll()).find((event) =>
      event.type === "prr.request.created" && event.payload.prrRequestId === "prr_req_sourced_factory_001"
    );
    if (created?.type !== "prr.request.created") throw new Error("Expected the factory PRR request.");
    await draftFixture.handle.ledger.append({
      type: "prr.request.created",
      version: 1,
      streamId: "prr_draft_sourced_factory_001",
      context: created.context,
      payload: { ...created.payload, prrRequestId: "prr_draft_sourced_factory_001" }
    });
    const liveDraft = await runMountedAdvisoryResidentRequest(draftFixture, draftFixture.prrTaskId, {
      runId: draftFixture.prrRunId,
      runType: "prr-negotiation",
      prrRequestId: "prr_draft_sourced_factory_001",
      correspondenceId: created.context.correlationId,
      jurisdictionRuleRefs: [
        "jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"
      ]
    });
    expect(liveDraft.status, liveDraft.body).toBe(200);
    for (const fixture of [plannerFixture, prrFixture]) {
      const types = (await fixture.handle.ledger.readAll()).map((event) => event.type);
      expect(types.filter((type) => type === "agent.specialist-handoff.recorded")).toHaveLength(1);
      expect(types).not.toEqual(expect.arrayContaining([
        "agent.tool.executed",
        "agent.tool.completed",
        "prr.followup.sent",
        "prr.legal-escalation.confirmed"
      ]));
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("sends live planner advice to the cloud model without a per-send approval and audits the exact bytes", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-advisory-operator-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "{}" } }]
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const open = async () => {
      const fixture = await mountedSourcedResidentFactoryFixture();
      const handler = createLocalRuntimeHttpHandler({
        config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
        actor: operator, now: fixture.now, seedEvents: [],
        residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
          schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
          workspaceId, initialized: true, eventIds: [],
          safeMessage: "Resident identity is ready.", allowedRepairActions: []
        })
      });
      return { fixture, handler, headers: { authorization: `Bearer ${token}` } };
    };
    try {
      const live = await open();
      try {
        const plannerOutput = {
          planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
          objectiveRefs: ["inv_sourced_factory_001"],
          gapIds: ["gap_sourced_factory_planner"],
          prioritizedGaps: [{
            gapId: "gap_sourced_factory_planner",
            priority: "high",
            linkedEvidenceRefs: [live.fixture.evidenceId],
            timelineRefs: [],
            contradictionRefs: [],
            rationale: "The selected evidence leaves a bounded question for investigator review.",
            dependencyRefs: ["inv_sourced_factory_001"]
          }],
          taskCandidates: [{
            taskId: "task_candidate_sourced_factory_planner",
            summary: "Review the selected evidence and document the remaining investigation gap.",
            priorityRationale: "This local review preserves provenance before any later action.",
            linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
            approvalRequirements: ["human-review"]
          }],
          prrDrafts: [],
          safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
        };
        modelFetch.mockImplementation(async () => new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: JSON.stringify(plannerOutput) } }],
          usage: { prompt_tokens: 12, completion_tokens: 34 }
        }), { status: 200 }));

        const started = await live.handler({
          method: "POST", url: `/api/agent/tasks/${live.fixture.plannerTaskId}/sourced-investigation`,
          headers: live.headers,
          body: JSON.stringify({
            runId: live.fixture.plannerRunId, runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
          })
        });
        expect(started.status, started.body).toBe(200);
        expect(JSON.parse(started.body)).not.toMatchObject({ state: "waiting-for-approval" });
        expect(modelFetch).toHaveBeenCalledTimes(1);
        const events = await live.fixture.handle.ledger.readAll();
        expect(events.some((event) => event.type === "agent.specialist-handoff.recorded" && event.payload.runId === live.fixture.plannerRunId)).toBe(true);
        expect(events.map((event) => event.type)).not.toEqual(expect.arrayContaining([
          "agent.tool.requested", "agent.tool.approved", "ingestion.provider.approved"
        ]));
        const pending = JSON.parse((await live.handler({
          method: "GET", url: "/api/agent/approvals", headers: live.headers
        })).body) as { queue: { pending: readonly unknown[] } };
        expect(pending.queue.pending).toEqual([]);
        const sends = events.filter((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
          event.type === "agent.model-invocation.requested" && event.payload.runId === live.fixture.plannerRunId);
        expect(sends).toHaveLength(1);
        const audit = sends[0]!;
        expect(audit.payload).toMatchObject({ providerId: "provider_mistral", modelFamily: "approved-model", transferApprovalClass: "provider-byte-transfer" });
        expect(audit.payload.contextPackRefs?.map((ref) => ref.contextPackId)).toContain("corpus-passages.v1");
        const material = new FileBlobStore(join(live.fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-material"));
        const promptBytes = await material.get(audit.payload.inputArtifactHash as `sha256:${string}`);
        expect(`sha256:${createHash("sha256").update(promptBytes).digest("hex")}`).toBe(audit.payload.inputArtifactHash);
        const prompt = JSON.parse(promptBytes.toString("utf8")) as { text: string; manifest: { contextPackRefs: readonly { contentHash: string }[] } };
        expect(prompt.manifest.contextPackRefs.map((ref) => ref.contentHash)).toEqual(audit.payload.contextPackRefs?.map((ref) => ref.contentHash));
        for (const ref of audit.payload.contextPackRefs ?? []) {
          const packBytes = await material.get(ref.contentHash as `sha256:${string}`);
          expect(`sha256:${createHash("sha256").update(packBytes).digest("hex")}`).toBe(ref.contentHash);
        }
        const sent = JSON.parse(String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body)) as { messages: readonly { content: string }[] };
        expect(sent.messages.map((message) => message.content).join("\n")).toContain(prompt.text);
      } finally {
        await live.handler.close();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("does not mention a repair turn when an unparseable planner reply fails without one", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-planner-unparseable-operator-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const fixture = await mountedSourcedResidentFactoryFixture();
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "not json" } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    try {
      const started = await handler({
        method: "POST", url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          runId: fixture.plannerRunId, runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
        })
      });
      expect(modelFetch).toHaveBeenCalledTimes(1);
      expect(started.status, started.body).toBe(409);
      const body = JSON.parse(started.body) as { diagnostic: { category: string; message: string } };
      expect(body.diagnostic.category).toBe("model-output-invalid");
      expect(body.diagnostic.message).toContain("failed validation; inspect");
      expect(body.diagnostic.message).not.toContain("repair turn");
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each([
    ["repairs one flagged planner field with a second audited send and keeps the rest of the plan", "repaired"],
    ["fails with a model-output-invalid conflict when the repaired planner field still claims authority", "still-flagged"]
  ] as const)("%s", async (_name, scenario) => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-planner-repair-operator-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const fixture = await mountedSourcedResidentFactoryFixture();
    const plannerOutput = {
      planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
      objectiveRefs: ["inv_sourced_factory_001"],
      gapIds: ["gap_sourced_factory_planner"],
      prioritizedGaps: [{
        gapId: "gap_sourced_factory_planner",
        priority: "high",
        linkedEvidenceRefs: [fixture.evidenceId],
        timelineRefs: [],
        contradictionRefs: [],
        rationale: "I accepted the assertion for the selected evidence.",
        dependencyRefs: ["inv_sourced_factory_001"]
      }],
      taskCandidates: [{
        taskId: "task_candidate_sourced_factory_planner",
        summary: "Review the selected evidence and document the remaining investigation gap.",
        priorityRationale: "This local review preserves provenance before any later action.",
        linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
        approvalRequirements: ["human-review"]
      }],
      prrDrafts: [],
      safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
    };
    const repairText = scenario === "repaired"
      ? "The selected evidence leaves a bounded question for investigator review."
      : "We recorded the relationship in the graph.";
    const replies = [
      JSON.stringify(plannerOutput),
      JSON.stringify({ repairs: [{ path: "prioritizedGaps.0.rationale", text: repairText }] })
    ];
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: replies.shift() ?? "{}" } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const started = await handler({
        method: "POST", url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
        headers,
        body: JSON.stringify({
          runId: fixture.plannerRunId, runType: "investigation-planner", investigationId: "inv_sourced_factory_001"
        })
      });
      expect(modelFetch).toHaveBeenCalledTimes(2);
      const events = await fixture.handle.ledger.readAll();
      const sends = events.filter((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested" && event.payload.runId === fixture.plannerRunId);
      expect(sends).toHaveLength(2);
      const material = new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-material"));
      const sentBodies = modelFetch.mock.calls.map((call) =>
        JSON.parse(String((call as unknown as [unknown, { body: string }])[1].body)) as { messages: readonly { content: string }[] });
      for (const [index, audit] of sends.entries()) {
        expect(audit.payload).toMatchObject({ providerId: "provider_mistral", modelFamily: "approved-model", transferApprovalClass: "provider-byte-transfer" });
        const rawBody = String((modelFetch.mock.calls[index] as unknown as [unknown, { body: string }])[1].body);
        expect(audit.payload).toMatchObject({
          safetyClass: "policy-authorized",
          requestBodyHash: `sha256:${createHash("sha256").update(rawBody, "utf8").digest("hex")}`
        });
        expect(audit.payload.contextPackRefs).toEqual(sends[0]!.payload.contextPackRefs);
        const promptBytes = await material.get(audit.payload.inputArtifactHash as `sha256:${string}`);
        expect(`sha256:${createHash("sha256").update(promptBytes).digest("hex")}`).toBe(audit.payload.inputArtifactHash);
        const prompt = JSON.parse(promptBytes.toString("utf8")) as { text: string };
        expect(sentBodies[index]!.messages.map((message) => message.content).join("\n")).toContain(prompt.text);
      }
      const repairPrompt = sentBodies[1]!.messages.map((message) => message.content).join("\n");
      expect(repairPrompt).toContain("prioritizedGaps.0.rationale");
      expect(repairPrompt).toContain("must not claim authority");
      expect(sends[1]!.context.occurredAt >= sends[0]!.context.occurredAt).toBe(true);
      const runEvents = events.filter((event) => "runId" in event.payload && event.payload.runId === fixture.plannerRunId);
      if (scenario === "repaired") {
        expect(started.status, started.body).toBe(200);
        expect(runEvents.some((event) => event.type === "agent.specialist-handoff.recorded")).toBe(true);
        return;
      }
      expect(started.status, started.body).toBe(409);
      expect(JSON.parse(started.body)).toMatchObject({
        ok: false,
        diagnostic: {
          category: "model-output-invalid",
          allowedRepairActions: ["inspect-model-output"],
          message: expect.stringContaining("failed validation after one repair turn")
        }
      });
      expect(runEvents.filter((event) => event.type === "agent.specialist-run.failed").map((event) => event.payload))
        .toEqual([expect.objectContaining({ category: "model-output-invalid", retryable: false })]);
      expect(events.find((event) => event.type === "agent.task.orchestration.failed" &&
        event.payload.taskId === fixture.plannerTaskId)?.payload).toMatchObject({
        category: "model-output-invalid", retryable: false, allowedActions: ["inspect-model-output"]
      });
      expect(events.filter((event) => event.type === "agent.task.status.changed" &&
        event.payload.taskId === fixture.plannerTaskId).at(-1)?.payload).toMatchObject({ status: "failed" });
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it.each([
    ["sends live PRR advice to the cloud model without a per-send approval and audits the exact bytes", "unreviewed"],
    ["withholds credential-risk source text from cloud PRR advice", "credential-risk"],
    ["returns a conflict and records a non-retryable failure when the cloud PRR advice call fails", "provider-failure"],
    ["fails the task instead of leaving it running when cloud PRR advice returns invalid output", "invalid-output"]
  ] as const)("%s", async (_name, scenario) => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-prr-advisory-operator-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const prrOutput = {
      draftSummary: "Review a narrow records follow-up before any external send.",
      requestFollowUpApproval: false,
      citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      jurisdictionRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineNotes: ["The cited response period should be checked against the current request stream."],
      narrowingOptions: ["Limit the follow-up to the named contract and date range."],
      feeOptions: [{ optionId: "feeopt_itemized_003", recommendation: "paper-schedule", tradeoff: "Ask for an itemized estimate before accepting any fee.", citedRuleRefs: [] }],
      feeOrStallingSignals: ["Check for production records and agency timing before characterizing delay."],
      unresolvedQuestions: ["Has the agency acknowledged the request?"],
      costStrategy: {
        recommendation: "paper-schedule",
        rejected: [],
        tradeoff: "State the production-format tradeoff from the verified fee and correspondence.",
        citedRuleRefs: []
      },
      legalPressureNotes: ["Any legal escalation remains a separate human-confirmed action."]
    };
    let advanceClock: ((ms: number) => void) | undefined;
    const modelFetch = vi.fn(async () => {
      advanceClock?.(5_000);
      return scenario === "provider-failure"
        ? new Response("{}", { status: 500 })
        : new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: scenario === "invalid-output" ? "{}" : JSON.stringify(prrOutput) } }],
          usage: { prompt_tokens: 12, completion_tokens: 34 }
        }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);
    const fixture = await mountedSourcedResidentFactoryFixture({ evidenceOnlyPrrTask: true });
    advanceClock = (ms) => fixture.advanceClock(ms);
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      if (scenario === "credential-risk") {
        await new GovernanceService({ ledger: fixture.handle.ledger, actor: operator }).classifyEvidence({
          evidenceId: fixture.evidenceId,
          policy: activeGovernancePolicyRef(await fixture.handle.ledger.readAll()),
          classifier: { actorId: operator.id, kind: "human", label: operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic credential-risk marker." }]
        });
      }
      const started = await handler({
        method: "POST", url: `/api/agent/tasks/${fixture.prrTaskId}/sourced-investigation`,
        headers,
        body: JSON.stringify({
          runId: fixture.prrRunId,
          runType: "prr-negotiation",
          prrRequestId: "prr_req_sourced_factory_001",
          correspondenceId: "corr_prr_sourced_factory_001",
          jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
        })
      });
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const events = await fixture.handle.ledger.readAll();
      const runEvents = events.filter(event => "runId" in event.payload && event.payload.runId === fixture.prrRunId);
      expect(events.map(event => event.type)).not.toEqual(expect.arrayContaining([
        "agent.tool.requested", "agent.tool.approved", "ingestion.provider.approved"
      ]));
      const audit = runEvents.find((event): event is KnowledgeEventOf<"agent.model-invocation.requested"> =>
        event.type === "agent.model-invocation.requested");
      expect(audit?.payload).toMatchObject({ providerId: "provider_mistral", modelFamily: "approved-model" });
      const requestBody = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(audit?.payload).toMatchObject({
        safetyClass: "policy-authorized",
        requestBodyHash: `sha256:${createHash("sha256").update(requestBody, "utf8").digest("hex")}`,
        requestBodySizeBytes: Buffer.byteLength(requestBody, "utf8")
      });
      expect(JSON.parse(requestBody)).toMatchObject({ model: "approved-model" });
      const terminal = runEvents.find(event => event.type === "agent.model-invocation.completed" ||
        event.type === "agent.model-invocation.failed");
      expect(Date.parse(terminal!.context.occurredAt)).toBeGreaterThanOrEqual(Date.parse(audit!.context.occurredAt) + 5_000);
      if (scenario === "provider-failure") {
        expect(started.status, started.body).toBe(409);
        expect(runEvents.find(event => event.type === "agent.specialist-run.failed")?.payload)
          .toMatchObject({ category: "provider-unavailable", retryable: false });
        return;
      }
      if (scenario === "invalid-output") {
        expect(started.status, started.body).toBe(409);
        expect(JSON.parse(started.body)).toMatchObject({ diagnostic: { category: "model-output-invalid" } });
        expect(JSON.parse(started.body).diagnostic.message).not.toContain("repair turn");
        expect(runEvents.filter(event => event.type === "agent.specialist-run.failed").map(event => event.payload))
          .toEqual([expect.objectContaining({ category: "model-output-invalid" })]);
        expect(events.find(event => event.type === "agent.task.orchestration.failed" &&
          event.payload.taskId === fixture.prrTaskId)?.payload).toMatchObject({ category: "model-output-invalid", retryable: false });
        expect(events.filter(event => event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.prrTaskId).at(-1)?.payload).toMatchObject({ status: "failed" });
        return;
      }
      expect(started.status, started.body).toBe(200);
      expect(runEvents.some(event => event.type === "agent.specialist-handoff.recorded")).toBe(true);
      const material = new FileBlobStore(join(fixture.handle.mountedWorkspace!.paths.derivativeRoot, "specialist-handoff-material"));
      const promptBytes = await material.get(audit!.payload.inputArtifactHash as `sha256:${string}`);
      expect(`sha256:${createHash("sha256").update(promptBytes).digest("hex")}`).toBe(audit!.payload.inputArtifactHash);
      for (const ref of audit!.payload.contextPackRefs ?? []) {
        const packBytes = await material.get(ref.contentHash as `sha256:${string}`);
        expect(`sha256:${createHash("sha256").update(packBytes).digest("hex")}`).toBe(ref.contentHash);
      }
      const prompt = JSON.parse(promptBytes.toString("utf8")) as { text: string };
      const sent = String((modelFetch.mock.calls[0] as unknown as [unknown, { body: string }])[1].body);
      expect(JSON.parse(sent).messages.map((message: { content: string }) => message.content).join("\n")).toContain(prompt.text);
      if (scenario === "credential-risk") {
        expect(sent).toContain(`Evidence ${fixture.evidenceId} source text is withheld from model input.`);
        expect(sent).not.toContain("mounted resident sourced evidence bytes");
      } else {
        expect(sent).toContain("mounted resident sourced evidence bytes");
      }
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("returns HTTP 200 approval-pending for mounted cloud PRR advice when requestFollowUpApproval is true without any external send", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-prr-approval-pending-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const prrOutput = {
      draftSummary: "Draft narrow FOIA follow-up requesting status update and fee itemization; requires human approval before any send.",
      requestFollowUpApproval: true,
      citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      jurisdictionRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineNotes: ["The 20 working day statutory response period has been checked against the request stream."],
      narrowingOptions: ["Limit the follow-up to the named contract and date range."],
      feeOptions: [{ optionId: "feeopt_itemized_003", recommendation: "paper-schedule", tradeoff: "Ask for an itemized estimate before accepting any fee.", citedRuleRefs: [] }],
      feeOrStallingSignals: ["Check for production records and agency timing before characterizing delay."],
      unresolvedQuestions: ["Has the agency acknowledged the request?"],
      costStrategy: {
        recommendation: "paper-schedule",
        rejected: [],
        tradeoff: "State the production-format tradeoff from the verified fee and correspondence.",
        citedRuleRefs: []
      },
      legalPressureNotes: ["Any legal escalation remains a separate human-confirmed action."]
    };
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(prrOutput) } }],
      usage: { prompt_tokens: 18, completion_tokens: 64 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const fixture = await mountedSourcedResidentFactoryFixture({ evidenceOnlyPrrTask: true });
    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const started = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.prrTaskId}/sourced-investigation`,
        headers,
        body: JSON.stringify({
          runId: fixture.prrRunId,
          runType: "prr-negotiation",
          prrRequestId: "prr_req_sourced_factory_001",
          correspondenceId: "corr_prr_sourced_factory_001",
          jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
        })
      });
      expect(started.status, started.body).toBe(200);
      expect(modelFetch).toHaveBeenCalledTimes(1);
      const expectedToolRequestId = `toolreq_${fixture.prrRunId}_followup`;
      const payload = JSON.parse(started.body) as {
        readonly state: string;
        readonly approval: {
          readonly toolRequestId: string;
          readonly toolId: string;
          readonly requiredApprovalClass: string;
          readonly previewHash: string;
        };
        readonly recorded: {
          readonly handoff: {
            readonly status: string;
            readonly toolRequestIds: readonly string[];
            readonly approvalRequirements: readonly { readonly approvalClass: string; readonly toolRequestId: string }[];
          };
        };
        readonly replay: { readonly diagnostics: readonly unknown[] };
        readonly cockpit: { readonly selectedRun?: { readonly runId: string; readonly pendingApprovalIds: readonly string[] } };
      };
      expect(payload.state).toBe("waiting-for-approval");
      expect(payload.recorded.handoff.status).toBe("waiting-for-approval");
      expect(payload.recorded.handoff.toolRequestIds).toEqual([expectedToolRequestId]);
      expect(payload.recorded.handoff.approvalRequirements).toEqual(expect.arrayContaining([
        expect.objectContaining({
          approvalClass: "external-message-send",
          toolRequestId: expectedToolRequestId
        })
      ]));
      expect(payload.approval).toMatchObject({
        toolRequestId: expectedToolRequestId,
        toolId: "prr.follow-up.execute",
        requiredApprovalClass: "external-message-send"
      });
      expect(payload.approval.previewHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(payload.replay.diagnostics).toEqual([]);
      expect(payload.cockpit.selectedRun?.runId).toBe(fixture.prrRunId);
      expect(payload.cockpit.selectedRun?.pendingApprovalIds).toContain(expectedToolRequestId);

      const events = await fixture.handle.ledger.readAll();
      const runEvents = events.filter((event) => "runId" in event.payload && event.payload.runId === fixture.prrRunId);
      expect(events.some((event) => event.type === "prr.followup.drafted")).toBe(true);
      expect(runEvents.find((event) => event.type === "agent.tool.requested")?.payload).toMatchObject({
        toolRequestId: expectedToolRequestId,
        toolId: "prr.follow-up.execute",
        requiredApprovalClass: "external-message-send",
        sideEffectClass: "external-message-send"
      });
      expect(events.filter((event) => event.type === "agent.task.status.changed" &&
        event.payload.taskId === fixture.prrTaskId).at(-1)?.payload).toMatchObject({ status: "waiting-for-approval" });
      expect(events.map((event) => event.type)).not.toEqual(expect.arrayContaining([
        "prr.followup.sent",
        "prr.legal-escalation.confirmed",
        "agent.tool.approved",
        "agent.tool.policy-authorized.v1",
        "agent.tool.execution.claimed",
        "agent.tool.completed"
      ]));
      expect(runEvents.map((event) => event.type)).not.toEqual(expect.arrayContaining([
        "agent.specialist-run.completed",
        "agent.specialist-run.failed"
      ]));
      expect(events.filter((event) => event.type === "agent.task.orchestration.completed" &&
        event.payload.taskId === fixture.prrTaskId)).toHaveLength(0);

      const approvalsRes = await handler({ method: "GET", url: "/api/agent/approvals", headers });
      expect(approvalsRes.status, approvalsRes.body).toBe(200);
      const approvalsBody = JSON.parse(approvalsRes.body) as {
        readonly queue: {
          readonly pending: readonly {
            readonly toolRequestId: string;
            readonly toolId: string;
            readonly sideEffectClass: string;
            readonly executableByApproval: boolean;
            readonly stale: boolean;
          }[];
        };
      };
      expect(approvalsBody.queue.pending).toEqual(expect.arrayContaining([
        expect.objectContaining({
          toolRequestId: expectedToolRequestId,
          toolId: "prr.follow-up.execute",
          sideEffectClass: "external-message-send",
          executableByApproval: false,
          stale: false
        })
      ]));
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("allows new PRR follow-up approval-pending responses after a prior human-confirmed escalation on the same PRR request", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-prr-prior-escalation-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const prrOutput = {
      draftSummary: "Draft narrow follow-up correspondence after an earlier human-confirmed escalation.",
      requestFollowUpApproval: true,
      citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      jurisdictionRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineNotes: ["Statutory response timeline checked against current correspondence."],
      narrowingOptions: ["Limit the follow-up to the named contract and date range."],
      feeOptions: [{ optionId: "feeopt_itemized_003", recommendation: "paper-schedule", tradeoff: "Ask for an itemized estimate before accepting any fee.", citedRuleRefs: [] }],
      feeOrStallingSignals: ["Check for production records and agency timing before characterizing delay."],
      unresolvedQuestions: ["Has the agency acknowledged the request?"],
      costStrategy: {
        recommendation: "paper-schedule",
        rejected: [],
        tradeoff: "State the production-format tradeoff from the verified fee and correspondence.",
        citedRuleRefs: []
      },
      legalPressureNotes: ["Any legal escalation remains a separate human-confirmed action."]
    };
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(prrOutput) } }],
      usage: { prompt_tokens: 18, completion_tokens: 64 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const fixture = await mountedSourcedResidentFactoryFixture({ evidenceOnlyPrrTask: true });
    const allSeedEvents = await fixture.handle.ledger.readAll();
    const prrCreatedEvent = allSeedEvents.find((event) =>
      event.type === "prr.request.created" && event.payload.prrRequestId === "prr_req_sourced_factory_001"
    )!;
    const priorPrrEvents = await fixture.handle.ledger.readStream(prrCreatedEvent.streamId);
    await fixture.handle.ledger.append({
      type: "prr.legal-escalation.confirmed",
      version: 1,
      streamId: prrCreatedEvent.streamId,
      context: {
        actor: operator,
        occurredAt: fixture.now(),
        causationId: priorPrrEvents.at(-1)!.id,
        correlationId: "corr_prior_escalation_001",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", prr: "0.1.0" }
      },
      payload: {
        prrRequestId: "prr_req_sourced_factory_001",
        confirmedBy: operator.id,
        rationale: "Prior human escalation confirmed before this new follow-up negotiation run.",
        citedRules: [{
          jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
          label: "20 working day determination",
          citation: "5 U.S.C. 552(a)(6)(A)(i)"
        }],
        evidenceIds: [fixture.evidenceId]
      }
    }, { expectedNextSequence: priorPrrEvents.length + 1 });

    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const started = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.prrTaskId}/sourced-investigation`,
        headers,
        body: JSON.stringify({
          runId: fixture.prrRunId,
          runType: "prr-negotiation",
          prrRequestId: "prr_req_sourced_factory_001",
          correspondenceId: "corr_prr_sourced_factory_002",
          jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
        })
      });
      expect(started.status, started.body).toBe(200);
      expect(JSON.parse(started.body)).toMatchObject({
        state: "waiting-for-approval",
        approval: {
          toolRequestId: `toolreq_${fixture.prrRunId}_followup`,
          toolId: "prr.follow-up.execute",
          requiredApprovalClass: "external-message-send"
        }
      });
      const events = await fixture.handle.ledger.readAll();
      expect(events.filter((event) => event.type === "agent.task.status.changed" &&
        event.payload.taskId === fixture.prrTaskId).at(-1)?.payload).toMatchObject({ status: "waiting-for-approval" });
    } finally {
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("refuses to overwrite a concurrent task cancellation with waiting-for-approval after PRR follow-up approval request", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const token = "disposable-live-prr-cancel-race-token";
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const prrOutput = {
      draftSummary: "Draft narrow follow-up requiring human approval.",
      requestFollowUpApproval: true,
      citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      jurisdictionRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"],
      deadlineNotes: ["Statutory response timeline checked against current correspondence."],
      narrowingOptions: ["Limit the follow-up to the named contract and date range."],
      feeOptions: [{ optionId: "feeopt_itemized_003", recommendation: "paper-schedule", tradeoff: "Ask for an itemized estimate before accepting any fee.", citedRuleRefs: [] }],
      feeOrStallingSignals: ["Check for production records and agency timing before characterizing delay."],
      unresolvedQuestions: ["Has the agency acknowledged the request?"],
      costStrategy: {
        recommendation: "paper-schedule",
        rejected: [],
        tradeoff: "State the production-format tradeoff from the verified fee and correspondence.",
        citedRuleRefs: []
      },
      legalPressureNotes: ["Any legal escalation remains a separate human-confirmed action."]
    };
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(prrOutput) } }],
      usage: { prompt_tokens: 18, completion_tokens: 64 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    const fixture = await mountedSourcedResidentFactoryFixture({ evidenceOnlyPrrTask: true });
    let cancelInjected = false;
    const originalAppendWithGuard = SQLiteEventLedger.prototype.appendWithPrecommitGuard;
    const spy = vi.spyOn(SQLiteEventLedger.prototype, "appendWithPrecommitGuard").mockImplementation(async function (
      this: SQLiteEventLedger, event, options, guard
    ) {
      if (
        !cancelInjected &&
        event.type === "agent.task.status.changed" &&
        event.payload.taskId === fixture.prrTaskId &&
        event.payload.status === "waiting-for-approval"
      ) {
        cancelInjected = true;
        const currentEvents = await this.readAll();
        const taskEvents = currentEvents.filter((item) => item.streamId === `agent_task_${fixture.prrTaskId}`);
        await originalAppendWithGuard.call(this, {
          type: "agent.task.status.changed",
          version: 1,
          streamId: `agent_task_${fixture.prrTaskId}`,
          context: {
            actor: operator,
            occurredAt: fixture.now(),
            causationId: taskEvents.at(-1)!.id,
            correlationId: `corr_cancel_${fixture.prrTaskId}`,
            coreVersion: "0.1.0",
            packVersions: { core: "0.1.0", agent: "0.1.0" }
          },
          payload: {
            taskId: fixture.prrTaskId,
            status: "canceled",
            changedBy: operator.id,
            reason: "Human canceled resident work."
          }
        }, {
          expectedGlobalEventCount: currentEvents.length,
          expectedNextSequence: taskEvents.length + 1
        }, () => undefined);
      }
      return await originalAppendWithGuard.call(this, event, options, guard);
    });

    const handler = createLocalRuntimeHttpHandler({
      config: { ...fixture.handle.config, http: { ...fixture.handle.config.http, authRequired: true, authToken: token } },
      actor: operator, now: fixture.now, seedEvents: [],
      residentIdentityBootstrapForTest: async ({ workspaceId }) => ({
        schemaVersion: "resident-identity-lifecycle.v1", state: "ready", residentAgentId: "agent_default",
        workspaceId, initialized: true, eventIds: [],
        safeMessage: "Resident identity is ready.", allowedRepairActions: []
      })
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const started = await handler({
        method: "POST",
        url: `/api/agent/tasks/${fixture.prrTaskId}/sourced-investigation`,
        headers,
        body: JSON.stringify({
          runId: fixture.prrRunId,
          runType: "prr-negotiation",
          prrRequestId: "prr_req_sourced_factory_001",
          correspondenceId: "corr_prr_sourced_factory_001",
          jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:federal-determination-20-working-days"]
        })
      });
      expect(cancelInjected).toBe(true);
      expect(started.status, started.body).toBe(409);
      const events = await fixture.handle.ledger.readAll();
      const statuses = events
        .filter((event): event is KnowledgeEventOf<"agent.task.status.changed"> =>
          event.type === "agent.task.status.changed" && event.payload.taskId === fixture.prrTaskId
        )
        .map((event) => event.payload.status);
      expect(statuses.at(-1)).toBe("canceled");
      expect(statuses).not.toContain("waiting-for-approval");
    } finally {
      spy.mockRestore();
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("fails cockpit replay when canonical manifest material is absent even if material storage remains intact", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const response = await fixture.supervision.executeSourcedInvestigation({
      taskId: fixture.plannerTaskId,
      runId: fixture.plannerRunId,
      runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { readonly cockpit: { readonly selectedRun?: { readonly handoff?: unknown } } };
    expect(response.cockpit.selectedRun?.handoff).toBeDefined();
    const finalOutput = (await fixture.handle.ledger.readAll()).find((event) =>
      event.type === "agent.specialist-run.step.recorded" &&
      event.payload.runId === fixture.plannerRunId && event.payload.stepKind === "final-output"
    );
    if (finalOutput?.type !== "agent.specialist-run.step.recorded" ||
      finalOutput.payload.handoffMaterialArtifactHash === undefined) {
      throw new Error("planner final-output material hash is unavailable");
    }
    const mounted = fixture.handle.mountedWorkspace;
    if (mounted === undefined) throw new Error("planner workspace is unavailable");
    const materialHash = finalOutput.payload.handoffMaterialArtifactHash as `sha256:${string}`;
    await expect(new FileBlobStore(join(
      mounted.paths.derivativeRoot,
      "specialist-handoff-material"
    )).get(materialHash)).resolves.toBeInstanceOf(Buffer);
    unlinkSync(mountedArtifactPath(
      join(mounted.paths.derivativeRoot, "specialist-handoff-manifest"),
      materialHash
    ));

    const cockpit = await handleAgentHttpRoute({
      request: { method: "GET", url: "/api/agent/cockpit" },
      handle: fixture.handle,
      actor: { id: "actor_manifest_replay", kind: "system", label: "Manifest Replay" },
      now: fixture.now,
      supervision: fixture.supervision,
      agentRuntimeFactory: mountedResidentTaskLocalAgentRuntimeFactory
    });
    expect(cockpit?.status, cockpit?.body).toBe(200);
    expect(JSON.parse(cockpit!.body).selectedRun).not.toHaveProperty("handoff");
  });

  it("binds mounted planner gaps to prior canonical timeline and contradiction artifact IDs", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "conflicting-assertion",
      contradictionIncludesSecondEvidence: true
    });
    if (fixture.secondEvidenceId === undefined) throw new Error("second planner evidence is unavailable");
    const evidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const invalidScopedTimeline = await runMountedAdvisoryResidentRequest(fixture, fixture.timelineTaskId, {
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      investigationId: "inv_sourced_factory_001",
      evidenceIds,
      prrRequestId: "prr_req_extraneous"
    });
    expect(invalidScopedTimeline.status).toBe(400);
    const timelineResponse = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      investigationId: "inv_sourced_factory_001",
      evidenceIds
    });
    expect(timelineResponse.status, timelineResponse.body).toBe(200);
    const timelineEnvelope = JSON.parse(timelineResponse.body) as {
      readonly recorded: {
        readonly manifest: {
          readonly investigationId?: string;
          readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
        };
        readonly handoff: { readonly investigationId?: string };
      };
    };
    expect(timelineEnvelope.recorded.manifest.investigationId).toBe("inv_sourced_factory_001");
    expect(timelineEnvelope.recorded.handoff.investigationId).toBe("inv_sourced_factory_001");
    const timelineArtifact = await readMountedSourcedOutputArtifact(
      fixture.handle,
      timelineEnvelope.recorded.manifest.outputArtifacts[0]!.artifactHash
    );
    fixture.advancePastLeaseExpiry();
    const contradictionResponse = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      investigationId: "inv_sourced_factory_001",
      evidenceIds
    });
    expect(contradictionResponse.status, contradictionResponse.body).toBe(200);
    const contradictionEnvelope = JSON.parse(contradictionResponse.body) as {
      readonly recorded: {
        readonly manifest: {
          readonly investigationId?: string;
          readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
        };
        readonly handoff: { readonly investigationId?: string };
      };
    };
    expect(contradictionEnvelope.recorded.manifest.investigationId).toBe("inv_sourced_factory_001");
    expect(contradictionEnvelope.recorded.handoff.investigationId).toBe("inv_sourced_factory_001");
    const contradictionArtifact = await readMountedSourcedOutputArtifact(
      fixture.handle,
      contradictionEnvelope.recorded.manifest.outputArtifacts[0]!.artifactHash
    );
    fixture.advancePastLeaseExpiry();
    const planner = await fixture.supervision.executeSourcedInvestigation({
      taskId: fixture.plannerTaskId,
      runId: fixture.plannerRunId,
      runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { readonly recorded: { readonly handoff: { readonly outputArtifacts: readonly {
      readonly artifactKind: string;
      readonly artifactHash: `sha256:${string}`;
    }[] } } };
    const planHash = planner.recorded.handoff.outputArtifacts.find((artifact) =>
      artifact.artifactKind === "investigation-plan-artifact"
    )?.artifactHash;
    if (planHash === undefined) throw new Error("mounted planner artifact is unavailable");
    const plan = await readMountedSourcedOutputArtifact(fixture.handle, planHash);
    const timelineIds = (timelineArtifact.items as readonly { readonly itemId: string }[]).map((item) => item.itemId);
    const contradictionIds = (contradictionArtifact.candidates as readonly { readonly candidateId: string }[])
      .map((candidate) => candidate.candidateId);
    expect(timelineArtifact.investigationId).toBe("inv_sourced_factory_001");
    expect(contradictionArtifact.investigationId).toBe("inv_sourced_factory_001");
    const sourcedRunStarts = (await fixture.handle.ledger.readAll()).filter((event):
      event is KnowledgeEventOf<"agent.specialist-run.started"> =>
      event.type === "agent.specialist-run.started" &&
      (event.payload.runId === fixture.timelineRunId || event.payload.runId === fixture.contradictionRunId)
    );
    expect(sourcedRunStarts).toHaveLength(2);
    expect(sourcedRunStarts.every((event) => event.payload.investigationId === "inv_sourced_factory_001")).toBe(true);
    expect(timelineIds.length).toBeGreaterThan(0);
    expect(contradictionIds.length).toBeGreaterThan(0);
    expect(plan).toMatchObject({
      prioritizedGaps: [expect.objectContaining({
        timelineRefs: expect.arrayContaining(timelineIds),
        contradictionRefs: expect.arrayContaining(contradictionIds)
      })]
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("does not relabel exact-evidence timeline or contradiction artifacts across investigations", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "conflicting-assertion",
      contradictionIncludesSecondEvidence: true
    });
    if (fixture.secondEvidenceId === undefined) throw new Error("second planner evidence is unavailable");
    const evidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      investigationId: "inv_sourced_factory_001",
      evidenceIds
    });
    expect(timeline.status, timeline.body).toBe(200);
    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      investigationId: "inv_sourced_factory_001",
      evidenceIds
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    fixture.advancePastLeaseExpiry();

    const planner = await fixture.supervision.executeSourcedInvestigation({
      taskId: fixture.plannerTaskId,
      runId: fixture.plannerRunId,
      runType: "investigation-planner",
      investigationId: "inv_sourced_factory_002"
    }) as { readonly recorded: { readonly handoff: { readonly outputArtifacts: readonly {
      readonly artifactKind: string;
      readonly artifactHash: `sha256:${string}`;
    }[] } } };
    const planHash = planner.recorded.handoff.outputArtifacts.find((artifact) =>
      artifact.artifactKind === "investigation-plan-artifact"
    )?.artifactHash;
    if (planHash === undefined) throw new Error("mounted planner artifact is unavailable");
    const plan = await readMountedSourcedOutputArtifact(fixture.handle, planHash);
    expect(plan).toMatchObject({
      investigationId: "inv_sourced_factory_002",
      prioritizedGaps: [expect.objectContaining({
        timelineRefs: [],
        contradictionRefs: []
      })]
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("does not relabel legacy unscoped timeline or contradiction artifacts into a planner investigation", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "conflicting-assertion",
      contradictionIncludesSecondEvidence: true
    });
    if (fixture.secondEvidenceId === undefined) throw new Error("second planner evidence is unavailable");
    const evidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds
    });
    expect(timeline.status, timeline.body).toBe(200);
    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    fixture.advancePastLeaseExpiry();

    const planner = await fixture.supervision.executeSourcedInvestigation({
      taskId: fixture.plannerTaskId,
      runId: fixture.plannerRunId,
      runType: "investigation-planner",
      investigationId: "inv_sourced_factory_001"
    }) as { readonly recorded: { readonly handoff: { readonly outputArtifacts: readonly {
      readonly artifactKind: string;
      readonly artifactHash: `sha256:${string}`;
    }[] } } };
    const planHash = planner.recorded.handoff.outputArtifacts.find((artifact) =>
      artifact.artifactKind === "investigation-plan-artifact"
    )?.artifactHash;
    if (planHash === undefined) throw new Error("mounted planner artifact is unavailable");
    const plan = await readMountedSourcedOutputArtifact(fixture.handle, planHash);
    expect(plan).toMatchObject({
      investigationId: "inv_sourced_factory_001",
      prioritizedGaps: [expect.objectContaining({
        timelineRefs: [],
        contradictionRefs: []
      })]
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("grounds production timeline items only in exact assertion and PRR ledger history", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({ canonicalDatedFacts: true });
    if (fixture.canonicalDatedFacts === undefined) throw new Error("canonical dated facts are unavailable");
    const response = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: fixture.timelineRunId,
          runType: "timeline-builder",
          evidenceIds: [fixture.evidenceId]
        })
      },
      handle: fixture.handle,
      actor: { id: "actor_sourced_grounded_http", kind: "system", label: "Sourced Grounded HTTP" },
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(response?.status).toBe(200);
    const result = JSON.parse(response!.body) as {
      readonly recorded: { readonly manifest: {
        readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
      } };
    };
    const artifact = await readMountedSourcedOutputArtifact(
      fixture.handle,
      result.recorded.manifest.outputArtifacts[0]!.artifactHash
    );
    expect(artifact).toMatchObject({
      schemaVersion: "sourced-timeline-artifact.v1",
      items: expect.arrayContaining([expect.objectContaining({
        itemId: `timeline_assertion_${fixture.canonicalDatedFacts.assertionId}`,
        date: "2026-04-03",
        precision: "day",
        summary: `Ledger history includes human review event ${fixture.canonicalDatedFacts.assertionAcceptedEventId} for assertion ${fixture.canonicalDatedFacts.assertionId}.`,
        evidence: expect.arrayContaining([expect.objectContaining({ evidenceId: fixture.evidenceId })]),
        assertions: expect.arrayContaining([expect.objectContaining({
          assertionId: fixture.canonicalDatedFacts.assertionId,
          acceptedByEventId: fixture.canonicalDatedFacts.assertionAcceptedEventId
        })]),
        prrEvents: []
      }), expect.objectContaining({
        itemId: `timeline_prr_${fixture.canonicalDatedFacts.prrProductionEventId}`,
        date: "2026-04-05",
        precision: "day",
        summary: `PRR event ${fixture.canonicalDatedFacts.prrProductionEventId} (prr.production.received) occurred.`,
        evidence: [],
        assertions: [],
        prrEvents: expect.arrayContaining([expect.objectContaining({
          eventId: fixture.canonicalDatedFacts.prrProductionEventId
        })])
      })]),
      omittedSources: [],
      unresolvedPrompts: []
    });
    expect(JSON.stringify(artifact)).not.toContain("mounted resident sourced evidence bytes");
    const events = await fixture.handle.ledger.readAll();
    expect(events.filter((event) => event.type === "agent.model-invocation.requested" ||
      event.type === "agent.model-invocation.completed")).toHaveLength(0);
  });

  it("binds each timeline summary item only to its own exact ledger provenance", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "accepted-assertion"
    });
    if (fixture.canonicalDatedFacts === undefined || fixture.secondEvidenceId === undefined ||
      fixture.secondEvidenceFacts?.assertionId === undefined ||
      fixture.secondEvidenceFacts.assertionProposedEventId === undefined ||
      fixture.secondEvidenceFacts.assertionAcceptedEventId === undefined) {
      throw new Error("two exact assertion histories are unavailable");
    }
    const selectedEvidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: selectedEvidenceIds
    });
    expect(timeline.status, timeline.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: selectedEvidenceIds
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    const timelineContext = await readTimelineContextFromSourcedResponse(fixture.handle, contradiction.body);
    const items = timelineContext.items as readonly {
      readonly itemId: string;
      readonly sourceEventIds: readonly string[];
    }[];
    const first = items.find((item) =>
      item.itemId === `timeline_assertion_${fixture.canonicalDatedFacts!.assertionId}`
    );
    const second = items.find((item) =>
      item.itemId === `timeline_assertion_${fixture.secondEvidenceFacts!.assertionId}`
    );
    expect(first?.sourceEventIds).toEqual([
      fixture.canonicalDatedFacts.evidenceIngestedEventId,
      fixture.canonicalDatedFacts.assertionProposedEventId,
      fixture.canonicalDatedFacts.assertionAcceptedEventId
    ].sort());
    expect(second?.sourceEventIds).toEqual([
      fixture.secondEvidenceFacts.evidenceIngestedEventId,
      fixture.secondEvidenceFacts.assertionProposedEventId,
      fixture.secondEvidenceFacts.assertionAcceptedEventId
    ].sort());
    expect(first === undefined || second === undefined
      ? undefined
      : first.sourceEventIds.filter((eventId) => second.sourceEventIds.includes(eventId))).toEqual([]);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("produces an advisory contradiction candidate from two exact conflicting ledger assertions", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "conflicting-assertion"
    });
    if (fixture.canonicalDatedFacts === undefined || fixture.secondEvidenceId === undefined ||
      fixture.secondEvidenceFacts?.assertionId === undefined) {
      throw new Error("exact conflicting assertion histories are unavailable");
    }
    const selectedEvidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: selectedEvidenceIds
    });
    expect(timeline.status, timeline.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: selectedEvidenceIds
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    const response = JSON.parse(contradiction.body) as {
      readonly recorded: { readonly manifest: {
        readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
      } };
    };
    const artifact = await readMountedSourcedOutputArtifact(
      fixture.handle,
      response.recorded.manifest.outputArtifacts[0]!.artifactHash
    );
    expect(artifact).toMatchObject({
      schemaVersion: "contradiction-candidate-dossier.v1",
      candidates: [expect.objectContaining({
        category: "direct-conflict",
        comparedSourceRefs: expect.arrayContaining([
          fixture.evidenceId,
          fixture.secondEvidenceId,
          fixture.canonicalDatedFacts.assertionId,
          fixture.secondEvidenceFacts.assertionId,
          `timeline_assertion_${fixture.canonicalDatedFacts.assertionId}`,
          `timeline_assertion_${fixture.secondEvidenceFacts.assertionId}`
        ]),
        evidence: expect.arrayContaining([
          expect.objectContaining({ evidenceId: fixture.evidenceId }),
          expect.objectContaining({ evidenceId: fixture.secondEvidenceId })
        ]),
        assertions: expect.arrayContaining([
          expect.objectContaining({ assertionId: fixture.canonicalDatedFacts.assertionId }),
          expect.objectContaining({ assertionId: fixture.secondEvidenceFacts.assertionId })
        ]),
        timelineItems: expect.arrayContaining([
          expect.objectContaining({ itemId: `timeline_assertion_${fixture.canonicalDatedFacts.assertionId}` }),
          expect.objectContaining({ itemId: `timeline_assertion_${fixture.secondEvidenceFacts.assertionId}` })
        ]),
        confidenceCaveat: expect.stringMatching(/advisory|review|scope|date/i),
        rationale: expect.stringMatching(/different|conflict/i),
        alternativeExplanations: [expect.any(String)],
        requestedFollowupEvidence: [expect.any(String)],
        requiredReviewerAction: "review"
      })]
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("rejects a mounted contradiction comparison whose distinct evidence IDs resolve to the same exact source bytes", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "conflicting-assertion",
      secondEvidenceSameSourceBytes: true
    });
    if (fixture.secondEvidenceId === undefined) throw new Error("same-byte evidence fixture is unavailable");
    const selectedEvidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: selectedEvidenceIds
    });
    expect(timeline.status, timeline.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: selectedEvidenceIds
    });

    expect(contradiction.status, contradiction.body).toBe(409);
    expect((await fixture.handle.ledger.readAll()).some((event) =>
      event.type === "agent.specialist-handoff.recorded" &&
      event.payload.runId === fixture.contradictionRunId
    )).toBe(false);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("does not emit a contradiction for semantically identical numeric zero values", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      canonicalAssertionObject: 0,
      secondEvidence: "conflicting-assertion",
      secondAssertionObject: -0
    });
    if (fixture.secondEvidenceId === undefined) throw new Error("numeric assertion fixture is unavailable");
    const selectedEvidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: selectedEvidenceIds
    });
    expect(timeline.status, timeline.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: selectedEvidenceIds
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    const response = JSON.parse(contradiction.body) as {
      readonly recorded: { readonly manifest: {
        readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
      } };
    };
    await expect(readMountedSourcedOutputArtifact(
      fixture.handle,
      response.recorded.manifest.outputArtifacts[0]!.artifactHash
    )).resolves.toMatchObject({ candidates: [] });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("selects the replayable timeline relevant to current evidence when a newer unrelated timeline exists", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "undated"
    });
    if (fixture.canonicalDatedFacts === undefined || fixture.secondEvidenceId === undefined ||
      fixture.unrelatedTimelineTaskId === undefined || fixture.unrelatedTimelineRunId === undefined) {
      throw new Error("relevant and unrelated timeline histories are unavailable");
    }
    const relevant = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    expect(relevant.status, relevant.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const unrelated = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.unrelatedTimelineTaskId,
      runId: fixture.unrelatedTimelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.secondEvidenceId]
    });
    expect(unrelated.status, unrelated.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: [fixture.evidenceId]
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    const timelineContext = await readTimelineContextFromSourcedResponse(fixture.handle, contradiction.body);
    expect(timelineContext.items).toEqual(expect.arrayContaining([expect.objectContaining({
      itemId: `timeline_assertion_${fixture.canonicalDatedFacts.assertionId}`
    })]));
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("rejects a prior timeline that does not exactly account for every currently selected source", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "undated",
      contradictionIncludesSecondEvidence: true
    });
    if (fixture.secondEvidenceId === undefined) {
      throw new Error("strict selected-source coverage fixture is unavailable");
    }
    const timeline = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    expect(timeline.status, timeline.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: [fixture.evidenceId, fixture.secondEvidenceId]
    });
    expect(contradiction.status).toBe(409);
    expect(JSON.parse(contradiction.body)).toMatchObject({
      diagnostic: { message: expect.stringMatching(/exactly one replayable timeline relevant/i) }
    });
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("deterministically selects the latest valid replayable timeline when multiple timelines match the selected evidence", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture({
      canonicalDatedFacts: true,
      secondEvidence: "accepted-assertion",
      unrelatedTimelineIncludesFirstEvidence: true
    });
    if (fixture.secondEvidenceId === undefined || fixture.unrelatedTimelineTaskId === undefined ||
      fixture.unrelatedTimelineRunId === undefined) {
      throw new Error("ambiguous timeline histories are unavailable");
    }
    const selectedEvidenceIds = [fixture.evidenceId, fixture.secondEvidenceId];
    const aggregate = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: selectedEvidenceIds
    });
    expect(aggregate.status, aggregate.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const overlapping = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.unrelatedTimelineTaskId,
      runId: fixture.unrelatedTimelineRunId,
      runType: "timeline-builder",
      evidenceIds: selectedEvidenceIds
    });
    expect(overlapping.status, overlapping.body).toBe(200);

    fixture.advancePastLeaseExpiry();
    const contradiction = await runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.contradictionTaskId,
      runId: fixture.contradictionRunId,
      runType: "contradiction-finder",
      evidenceIds: selectedEvidenceIds
    });
    expect(contradiction.status, contradiction.body).toBe(200);
    const allEvents = await fixture.handle.ledger.readAll();
    const latestTimelineHandoff = allEvents.find((event) =>
      event.type === "agent.specialist-handoff.recorded" &&
      event.payload.runId === fixture.unrelatedTimelineRunId
    );
    expect(latestTimelineHandoff).toBeDefined();
    const contradictionHandoff = allEvents.find((event) =>
      event.type === "agent.specialist-handoff.recorded" &&
      event.payload.runId === fixture.contradictionRunId
    );
    expect(contradictionHandoff).toBeDefined();
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("keeps successful HTTP cancellation quiescent across an active sourced execution", async () => {
    const promptBoundaryEntered = Promise.withResolvers<void>();
    const releasePromptBoundary = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      beforePromptArtifactWriteForTest: async () => {
        promptBoundaryEntered.resolve();
        await releasePromptBoundary.promise;
      }
    });
    const controller = createSqlitePrrRuntime({
      config: resolveLocalRuntimeConfig({
        cwd: fixture.workspaceRoot,
        env: {
          CESTUS_LOCAL_STORAGE: "portable-workspace",
          CESTUS_WORKSPACE_ROOT: fixture.workspaceRoot
        }
      }),
      actor: { id: "actor_sourced_cancel", kind: "human", label: "Sourced Cancellation Reviewer" },
      now: fixture.now
    });
    mountedHandles.push(controller);
    const execution = runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    await promptBoundaryEntered.promise;
    const controllerRuntime = createAgentRuntime({
      ledger: controller.ledger,
      actor: { id: "agent_default", kind: "agent", label: "Cestus Agent" },
      now: fixture.now,
      providers: []
    });
    const statusAtBoundary = await controllerRuntime.status();
    const artifactsAtFence = mountedSourcedArtifactSnapshot(fixture.handle);
    let cancelSettled = false;
    const cancellation = handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/cancel`
      },
      handle: controller,
      actor: { id: "actor_sourced_cancel", kind: "human", label: "Sourced Cancellation Reviewer" },
      now: fixture.now,
      supervision: fixture.supervision,
      agentRuntimeFactory: () => controllerRuntime
    }).then((response) => {
      cancelSettled = true;
      return response;
    });
    try {
      expect(statusAtBoundary.tasks)
        .toContainEqual(expect.objectContaining({ taskId: fixture.timelineTaskId, status: "running" }));
      await Promise.race([
        waitForMountedLedgerEvent(controller, (event) =>
          event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
        ),
        cancellation.then((response) => {
          throw new Error(`cancellation settled before its durable fence with status ${response?.status}`);
        })
      ]);
      await Promise.resolve();
      expect(cancelSettled).toBe(false);
    } finally {
      releasePromptBoundary.resolve();
    }

    const [canceled, sourced] = await Promise.all([cancellation, execution]);
    expect(canceled?.status, canceled?.body).toBe(200);
    expect(canceled === undefined ? undefined : JSON.parse(canceled.body)).toMatchObject({
      task: { taskId: fixture.timelineTaskId, status: "canceled" }
    });
    expect(sourced.status).toBe(409);
    const events = await fixture.handle.ledger.readAll();
    const canceledIndex = events.findIndex((event) => event.type === "agent.task.status.changed" &&
      event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled");
    expect(canceledIndex).toBeGreaterThanOrEqual(0);
    expect(events.slice(canceledIndex + 1).some((event) =>
      (event.type.startsWith("agent.specialist-handoff.") && Reflect.get(event.payload, "runId") === fixture.timelineRunId) ||
      (event.type === "agent.specialist-run.completed" && event.payload.runId === fixture.timelineRunId) ||
      (event.type === "agent.task.orchestration.completed" && event.payload.runId === fixture.timelineRunId) ||
      (event.type === "agent.task.status.changed" && event.payload.taskId === fixture.timelineTaskId &&
        event.payload.status !== "canceled")
    )).toBe(false);
    expect(mountedSourcedArtifactSnapshot(fixture.handle)).toEqual(artifactsAtFence);
  });

  it("does not admit an ordinary background execution over an active sourced cancellation fence", async () => {
    const promptBoundaryEntered = Promise.withResolvers<void>();
    const releasePromptBoundary = Promise.withResolvers<void>();
    const backgroundScanEntered = Promise.withResolvers<void>();
    const releaseOrdinary = Promise.withResolvers<void>();
    let offerOrdinary = false;
    let ordinaryOffered = false;
    let ordinaryEntered = false;
    const backgroundExecution: ResidentBackgroundExecutionPort = {
      async pendingLocalTasks() {
        if (!offerOrdinary || ordinaryOffered) return [];
        ordinaryOffered = true;
        backgroundScanEntered.resolve();
        return [{ taskId: "task_sourced_factory_ordinary_race", runId: "run_sourced_factory_ordinary_race" }];
      },
      async execute() {
        ordinaryEntered = true;
        await releaseOrdinary.promise;
      }
    };
    const fixture = await mountedSourcedResidentFactoryFixture({
      backgroundExecution,
      beforePromptArtifactWriteForTest: async () => {
        promptBoundaryEntered.resolve();
        await releasePromptBoundary.promise;
      }
    });
    const controller = createMountedSourcedCancellationController(fixture, "ordinary_race");
    const execution = runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    await promptBoundaryEntered.promise;
    offerOrdinary = true;
    fixture.supervision.signalLocalAdmission();
    await Promise.race([
      backgroundScanEntered.promise,
      new Promise<void>((resolve) => setTimeout(resolve, 25))
    ]);
    await new Promise<void>((resolve) => setImmediate(resolve));

    let cancelSettled = false;
    const cancellation = cancelMountedSourcedTask(fixture, controller).then((response) => {
      cancelSettled = true;
      return response;
    });
    await waitForMountedLedgerEvent(controller.handle, (event) =>
      event.type === "agent.task.status.changed" &&
      event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
    );
    await Promise.resolve();
    const observedBeforeRelease = { ordinaryEntered, cancelSettled };
    releaseOrdinary.resolve();
    releasePromptBoundary.resolve();
    const [canceled, sourced] = await Promise.all([cancellation, execution]);

    expect(observedBeforeRelease).toEqual({ ordinaryEntered: false, cancelSettled: false });
    expect(canceled?.status, canceled?.body).toBe(200);
    expect(sourced.status).toBe(409);
  });

  it("serializes an in-flight mounted artifact write before the durable cancellation fence", async () => {
    const promptBoundaryEntered = Promise.withResolvers<void>();
    const releasePromptBoundary = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      beforePromptArtifactWriteForTest: async () => {
        promptBoundaryEntered.resolve();
        await releasePromptBoundary.promise;
      }
    });
    const controller = createMountedSourcedCancellationController(fixture, "inflight_write");
    const writeEntered = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const originalPut = FileBlobStore.prototype.put;
    let interceptNextPut = true;
    const execution = runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    await promptBoundaryEntered.promise;
    const putSpy = vi.spyOn(FileBlobStore.prototype, "put").mockImplementation(async function (
      this: FileBlobStore,
      content: Buffer
    ) {
      if (interceptNextPut) {
        interceptNextPut = false;
        writeEntered.resolve();
        await releaseWrite.promise;
      }
      return await originalPut.call(this, content);
    });
    releasePromptBoundary.resolve();
    await writeEntered.promise;
    const cancellation = cancelMountedSourcedTask(fixture, controller);
    let snapshotAtCancellation: readonly string[] | undefined;
    try {
      const canceledBeforeRelease = await Promise.race([
        waitForMountedLedgerEvent(controller.handle, (event) =>
          event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
        ).then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
      ]);
      if (canceledBeforeRelease) {
        snapshotAtCancellation = mountedSourcedArtifactSnapshot(fixture.handle);
      }
      releaseWrite.resolve();
      if (!canceledBeforeRelease) {
        await waitForMountedLedgerEvent(controller.handle, (event) =>
          event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
        );
        snapshotAtCancellation = mountedSourcedArtifactSnapshot(fixture.handle);
      }
      const [canceled, sourced] = await Promise.all([cancellation, execution]);
      expect(canceled?.status, canceled?.body).toBe(200);
      expect(mountedSourcedArtifactSnapshot(fixture.handle)).toEqual(snapshotAtCancellation);
      expect(sourced.status, sourced.body).toBe(409);
    } finally {
      releaseWrite.resolve();
      putSpy.mockRestore();
    }
  });

  it("uses one mounted task gate across a real portable-workspace symlink alias", async () => {
    const promptBoundaryEntered = Promise.withResolvers<void>();
    const releasePromptBoundary = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      beforePromptArtifactWriteForTest: async () => {
        promptBoundaryEntered.resolve();
        await releasePromptBoundary.promise;
      }
    });
    const aliasParent = mkdtempSync(join(tmpdir(), "cestus-sourced-alias-"));
    mountedTempDirs.push(aliasParent);
    const aliasParentLink = join(aliasParent, "portable-parent-alias");
    symlinkSync(dirname(fixture.workspaceRoot), aliasParentLink, "dir");
    const aliasRoot = join(aliasParentLink, basename(fixture.workspaceRoot));
    const controller = createMountedSourcedCancellationController({
      ...fixture,
      workspaceRoot: aliasRoot
    }, "symlink_alias");
    const writeEntered = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const originalPut = FileBlobStore.prototype.put;
    let interceptNextPut = true;
    const execution = runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    await promptBoundaryEntered.promise;
    const putSpy = vi.spyOn(FileBlobStore.prototype, "put").mockImplementation(async function (
      this: FileBlobStore,
      content: Buffer
    ) {
      if (interceptNextPut) {
        interceptNextPut = false;
        writeEntered.resolve();
        await releaseWrite.promise;
      }
      return await originalPut.call(this, content);
    });
    releasePromptBoundary.resolve();
    await writeEntered.promise;
    const cancellation = cancelMountedSourcedTask(fixture, controller);
    try {
      const canceledBeforeRelease = await Promise.race([
        waitForMountedLedgerEvent(controller.handle, (event) =>
          event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
        ).then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
      ]);
      expect(canceledBeforeRelease).toBe(false);
      releaseWrite.resolve();
      const [canceled, sourced] = await Promise.all([cancellation, execution]);
      expect(canceled?.status, canceled?.body).toBe(200);
      expect(sourced.status, sourced.body).toBe(409);
    } finally {
      releaseWrite.resolve();
      putSpy.mockRestore();
    }
  });

  it("serializes a direct terminal handoff-store write before sourced cancellation", async () => {
    const promptBoundaryEntered = Promise.withResolvers<void>();
    const releasePromptBoundary = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      beforePromptArtifactWriteForTest: async () => {
        promptBoundaryEntered.resolve();
        await releasePromptBoundary.promise;
      }
    });
    const controller = createMountedSourcedCancellationController(fixture, "terminal_store");
    const terminalWriteEntered = Promise.withResolvers<void>();
    const releaseTerminalWrite = Promise.withResolvers<void>();
    const originalPut = FileBlobStore.prototype.put;
    let intercepted = false;
    const execution = runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    await promptBoundaryEntered.promise;
    const putSpy = vi.spyOn(FileBlobStore.prototype, "put").mockImplementation(async function (
      this: FileBlobStore,
      content: Buffer
    ) {
      const rootDir = Reflect.get(this, "rootDir");
      if (!intercepted && typeof rootDir === "string" && rootDir.endsWith("specialist-handoff-manifest")) {
        intercepted = true;
        terminalWriteEntered.resolve();
        await releaseTerminalWrite.promise;
      }
      return await originalPut.call(this, content);
    });
    releasePromptBoundary.resolve();
    await terminalWriteEntered.promise;
    const cancellation = cancelMountedSourcedTask(fixture, controller);
    try {
      const canceledBeforeRelease = await Promise.race([
        waitForMountedLedgerEvent(controller.handle, (event) =>
          event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
        ).then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
      ]);
      expect(canceledBeforeRelease).toBe(false);
      releaseTerminalWrite.resolve();
      const [canceled, sourced] = await Promise.all([cancellation, execution]);
      expect(canceled?.status, canceled?.body).toBe(200);
      expect(sourced.status, sourced.body).toBe(409);
    } finally {
      releaseTerminalWrite.resolve();
      putSpy.mockRestore();
    }
  });

  it("fences the pre-run orchestration claim and checkpoint against sourced cancellation", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const controller = createMountedSourcedCancellationController(fixture, "pre_run_ledger");
    const checkpointEntered = Promise.withResolvers<void>();
    const releaseCheckpoint = Promise.withResolvers<void>();
    const originalGuardedAppend = SQLiteEventLedger.prototype.appendWithPrecommitGuard;
    let intercepted = false;
    SQLiteEventLedger.prototype.appendWithPrecommitGuard = async function (event, options, guard) {
      if (!intercepted && event.type === "agent.task.orchestration.checkpointed" &&
        event.payload.taskId === fixture.timelineTaskId) {
        intercepted = true;
        checkpointEntered.resolve();
        await releaseCheckpoint.promise;
      }
      return await originalGuardedAppend.call(this, event, options, guard);
    };
    const execution = runMountedSourcedResidentRequest(fixture, {
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder",
      evidenceIds: [fixture.evidenceId]
    });
    await checkpointEntered.promise;
    const claimEvents = await controller.handle.ledger.readAll();
    expect(claimEvents.some((event) => event.type === "agent.task.orchestration.claimed" &&
      event.payload.taskId === fixture.timelineTaskId)).toBe(true);
    const cancellation = cancelMountedSourcedTask(fixture, controller);
    try {
      const canceledBeforeRelease = await Promise.race([
        waitForMountedLedgerEvent(controller.handle, (event) =>
          event.type === "agent.task.status.changed" &&
          event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled"
        ).then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 25))
      ]);
      expect(canceledBeforeRelease).toBe(false);
      releaseCheckpoint.resolve();
      const [canceled, sourced] = await Promise.all([cancellation, execution]);
      expect(canceled?.status, canceled?.body).toBe(200);
      expect(sourced.status, sourced.body).toBe(409);
      const events = await controller.handle.ledger.readAll();
      const canceledIndex = events.findIndex((event) => event.type === "agent.task.status.changed" &&
        event.payload.taskId === fixture.timelineTaskId && event.payload.status === "canceled");
      expect(events.slice(canceledIndex + 1).some((event) =>
        event.type === "agent.task.orchestration.checkpointed" &&
        event.payload.taskId === fixture.timelineTaskId
      )).toBe(false);
    } finally {
      releaseCheckpoint.resolve();
      SQLiteEventLedger.prototype.appendWithPrecommitGuard = originalGuardedAppend;
    }
  });

  it("forgets a sourced wake identity whose startup is blocked before a later retry", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    await fixture.supervision.snapshot();
    const contender = createResidentSupervisionRuntime({
      runtimeHandle: fixture.handle,
      actor: { id: "agent_default", kind: "agent", label: "Cestus Agent" },
      now: fixture.now,
      createSupervisorOwnerId: () => "owner_sourced_blocked_retry",
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        if (task.runType !== "timeline-builder" && task.runType !== "contradiction-finder") {
          throw new Error("blocked-retry fixture accepts only sourced-investigation tasks");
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
        handle: fixture.handle,
        now: fixture.now
      })
    });
    mountedSupervisions.push(contender);
    const task = Object.freeze({
      taskId: fixture.timelineTaskId,
      runId: fixture.timelineRunId,
      runType: "timeline-builder" as const,
      evidenceIds: Object.freeze([fixture.evidenceId])
    });
    await expect(contender.executeSourcedInvestigation(task)).rejects.toThrow(
      "Resident supervision lease is unavailable for sourced investigation."
    );
    const blocked = await fixture.handle.ledger.readAll();
    const claim = blocked.find(event => event.type === "agent.task.orchestration.claimed" &&
      event.payload.taskId === task.taskId);
    expect(claim).toBeDefined();
    expect(blocked.at(-1)).toMatchObject({
      type: "agent.task.orchestration.released",
      context: { causationId: claim?.id },
      payload: { claimEventId: claim?.id, releaseReason: "wake-admission-failed", leaseClaimGeneration: 1 }
    });

    fixture.advancePastLeaseExpiry();
    await expect(contender.executeSourcedInvestigation(task)).resolves.toMatchObject({
      replay: { state: "task-completed", diagnostics: [] }
    });
    const completed = await fixture.handle.ledger.readAll();
    expect(completed.filter((event) =>
      event.type === "agent.wake.supervisor.lease.claimed.v1"
    )).toHaveLength(2);
    const retry = completed.findIndex(event => event.type === "agent.task.orchestration.claimed" &&
      event.payload.taskId === task.taskId && event.payload.leaseClaimGeneration === 2);
    expect(retry).toBeGreaterThan(blocked.length - 1);
    expect(retry).toBeLessThan(completed.findLastIndex(event => event.type === "agent.wake.supervisor.lease.claimed.v1"));
  });

  it("returns HTTP 409 with a safe diagnostic when restarted within an active one-shot wake lease TTL", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const first = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: fixture.timelineRunId,
          runType: "timeline-builder",
          evidenceIds: [fixture.evidenceId]
        })
      },
      handle: fixture.handle,
      actor: { id: "actor_sourced_restart_http", kind: "system", label: "Sourced Restart HTTP" },
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(first?.status).toBe(200);

    await fixture.supervision.stop();
    const restarted = createResidentSupervisionRuntime({
      runtimeHandle: fixture.handle,
      actor: { id: "agent_default", kind: "agent", label: "Cestus Agent" },
      now: fixture.now,
      createSupervisorOwnerId: () => "owner_sourced_after_restart",
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        if (task.runType !== "timeline-builder" && task.runType !== "contradiction-finder") {
          throw new Error("restart fixture accepts only sourced-investigation tasks");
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
        handle: fixture.handle,
        now: fixture.now
      })
    });
    mountedSupervisions.push(restarted);

    const requestAfterRestart = () => handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.contradictionTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: fixture.contradictionRunId,
          runType: "contradiction-finder",
          evidenceIds: [fixture.evidenceId]
        })
      },
      handle: fixture.handle,
      actor: { id: "actor_sourced_restart_http", kind: "system", label: "Sourced Restart HTTP" },
      now: fixture.now,
      supervision: restarted
    });

    const conflicted = await requestAfterRestart();
    expect(conflicted?.status).toBe(409);
    expect(conflicted === undefined ? undefined : JSON.parse(conflicted.body)).toMatchObject({
      ok: false,
      diagnostic: {
        category: "supervisor-lease-held",
        message: "Another resident wake lease still holds the workspace. Retry after the current resident wake lease expires.",
        allowedRepairActions: [
          "retry after the current resident wake lease expires",
          "inspect resident supervision status without invoking a provider"
        ]
      }
    });

    const statusDuringLease = await restarted.snapshot();
    expect(statusDuringLease.diagnostics).toContainEqual(expect.objectContaining({
      category: "supervisor-lease-held"
    }));
    const conflictedAfterSnapshot = await requestAfterRestart();
    expect(conflictedAfterSnapshot?.status).toBe(409);
    expect(conflictedAfterSnapshot === undefined ? undefined : JSON.parse(conflictedAfterSnapshot.body)).toMatchObject({
      ok: false,
      diagnostic: {
        category: "supervisor-lease-held",
        message: "Another resident wake lease still holds the workspace. Retry after the current resident wake lease expires.",
        allowedRepairActions: [
          "retry after the current resident wake lease expires",
          "inspect resident supervision status without invoking a provider"
        ]
      }
    });

    fixture.advancePastLeaseExpiry();
    const afterExpiry = await requestAfterRestart();
    expect(afterExpiry?.status).toBe(200);
    const events = await fixture.handle.ledger.readAll();
    expect(events.filter((event) =>
      event.type === "agent.wake.supervisor.lease.claimed.v1"
    )).toHaveLength(2);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("recovers an expired sourced claim after disconnection prevented recording its release", async () => {
    const fixture = await mountedSourcedResidentFactoryFixture();
    const task = {
      taskId: fixture.timelineTaskId, runId: fixture.timelineRunId, runType: "timeline-builder" as const,
      evidenceIds: [fixture.evidenceId]
    };
    const execution = createMountedSourcedInvestigationExecutionPort({ handle: fixture.handle, now: fixture.now });
    const disconnectedRoot = `${fixture.workspaceRoot}-disconnected`;
    try {
      await expect(execution.execute(task, async () => {
        renameSync(fixture.workspaceRoot, disconnectedRoot);
        throw new Error("Workspace disconnected during wake admission.");
      })).rejects.toThrow();
    } finally {
      renameSync(disconnectedRoot, fixture.workspaceRoot);
    }
    const claim = (await fixture.handle.ledger.readAll()).at(-1);
    expect(claim).toMatchObject({
      type: "agent.task.orchestration.claimed", payload: { taskId: task.taskId, leaseClaimGeneration: 1 }
    });
    await expect(fixture.supervision.executeSourcedInvestigation(task)).rejects.toMatchObject({
      safeMessage: "Mounted sourced-investigation orchestration is not available for admission."
    });
    for (let index = 0; index < 12; index += 1) fixture.advancePastLeaseExpiry();
    await expect(fixture.supervision.executeSourcedInvestigation(task)).resolves.toMatchObject({
      replay: { state: "task-completed", diagnostics: [] }
    });
    const events = await fixture.handle.ledger.readAll();
    expect(events.slice(events.findIndex(event => event.id === claim?.id) + 1, -1)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "agent.task.orchestration.released",
        payload: expect.objectContaining({ claimEventId: claim?.id, releaseReason: "wake-admission-failed" })
      }),
      expect.objectContaining({
        type: "agent.task.orchestration.claimed",
        payload: expect.objectContaining({ taskId: task.taskId, leaseClaimGeneration: 2 })
      })
    ]));
  });

  it("uses a fresh one-shot authority after the normal lease poll replaces the consumed wake", async () => {
    vi.useFakeTimers();
    const fixture = await mountedSourcedResidentFactoryFixture();
    await fixture.supervision.snapshot();
    const timeline = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: fixture.timelineRunId,
          runType: "timeline-builder",
          evidenceIds: [fixture.evidenceId]
        })
      },
      handle: fixture.handle,
      actor: { id: "actor_sourced_poll_http", kind: "system", label: "Sourced Poll HTTP" },
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(timeline?.status).toBe(200);

    fixture.advancePastLeaseExpiry();
    await vi.advanceTimersByTimeAsync(300_001);
    expect((await fixture.handle.ledger.readAll()).filter((event) =>
      event.type === "agent.wake.supervisor.lease.claimed.v1"
    )).toHaveLength(2);

    const contradiction = await handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${fixture.contradictionTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: fixture.contradictionRunId,
          runType: "contradiction-finder",
          evidenceIds: [fixture.evidenceId]
        })
      },
      handle: fixture.handle,
      actor: { id: "actor_sourced_poll_http", kind: "system", label: "Sourced Poll HTTP" },
      now: fixture.now,
      supervision: fixture.supervision
    });
    expect(contradiction?.status).toBe(200);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("defers background lease polling during an in-flight cloud planner run and resumes polling after completion", async () => {
    vi.useFakeTimers();
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    let pollAttempts = 0;
    const pollFired = Promise.withResolvers<void>();
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker DELTA for poll deferral."),
      beforeLeaseExpiryPollForTest: () => {
        pollAttempts += 1;
        if (pollAttempts === 1) pollFired.resolve();
      }
    });
    const modelFetch = vi.fn(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);
    try {
      await fixture.supervision.snapshot();
      expect((await fixture.handle.ledger.readAll()).filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      )).toHaveLength(1);

      const plannerPromise = handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });

      await modelEntered.promise;
      await vi.advanceTimersByTimeAsync(300_001);
      await pollFired.promise;
      expect(pollAttempts).toBe(1);
      expect((await fixture.handle.ledger.readAll()).filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      )).toHaveLength(1);

      releaseModel.resolve();
      const planner = await plannerPromise;
      expect(planner?.status, planner?.body).toBe(200);
      expect(JSON.parse(planner!.body)).toMatchObject({
        recorded: { handoff: { status: "ready-for-review" } }
      });

      fixture.advancePastLeaseExpiry();
      await vi.advanceTimersByTimeAsync(300_001);
      expect(pollAttempts).toBeGreaterThanOrEqual(2);
      expect((await fixture.handle.ledger.readAll()).filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      )).toHaveLength(2);

      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      const followUp = await handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.timelineRunId,
            runType: "timeline-builder",
            evidenceIds: [fixture.evidenceId]
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });
      expect(followUp?.status, followUp?.body).toBe(200);
    } finally {
      releaseModel.resolve();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("returns HTTP 409 stale-source with a safe diagnostic when a poll-owned lease TTL genuinely expires mid-flight", async () => {
    vi.useFakeTimers();
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    let pollAttempts = 0;
    const pollFired = Promise.withResolvers<void>();
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker SIGMA for real lease expiry."),
      beforeLeaseExpiryPollForTest: () => {
        pollAttempts += 1;
        if (pollAttempts === 1) pollFired.resolve();
      }
    });
    const modelFetch = vi.fn(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);
    try {
      await fixture.supervision.snapshot();
      const plannerPromise = handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });

      await modelEntered.promise;
      fixture.advancePastLeaseExpiry();
      await vi.advanceTimersByTimeAsync(300_001);
      await pollFired.promise;
      expect((await fixture.handle.ledger.readAll()).filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      )).toHaveLength(1);

      releaseModel.resolve();
      const planner = await plannerPromise;
      expect(planner?.status, planner?.body).toBe(409);
      expect(JSON.parse(planner!.body)).toEqual({
        ok: false,
        diagnostic: {
          category: "stale-source",
          message: "Mounted planner run stopped before recording a handoff; queue a new planner task.",
          allowedRepairActions: ["queue-a-new-advisory-task"]
        }
      });
      expect(planner!.body).not.toContain("portable-mounted-handoff-authority-invalid");
      expect(planner!.body).not.toContain("Agent runtime route failed.");
      const events = await fixture.handle.ledger.readAll();
      expect(events.map((event) => event.type)).not.toContain("agent.specialist-handoff.recorded");
      expect(events.find((event) =>
        event.type === "agent.task.orchestration.failed" && event.payload.runId === fixture.plannerRunId
      )?.payload).toMatchObject({
        runId: fixture.plannerRunId,
        category: "stale-source",
        retryable: false
      });
      expect(events.filter((event) =>
        event.type === "agent.task.status.changed" && event.payload.taskId === fixture.plannerTaskId
      ).at(-1)?.payload).toMatchObject({ status: "failed" });

      await vi.advanceTimersByTimeAsync(1);
      expect(pollAttempts).toBeGreaterThanOrEqual(2);
      expect((await fixture.handle.ledger.readAll()).filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      )).toHaveLength(2);
    } finally {
      releaseModel.resolve();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("returns HTTP 409 stale-source with a safe diagnostic on external ledger mutation mid-run", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker OMEGA for HTTP stale-source."),
      beforePromptArtifactWriteForTest: async () => {
        await new GovernanceService({ ledger: fixture.handle.ledger, actor: operator }).classifyEvidence({
          evidenceId: fixture.evidenceId,
          policy: activeGovernancePolicyRef(await fixture.handle.ledger.readAll()),
          classifier: { actorId: operator.id, kind: "human", label: operator.label },
          tags: [{ tag: "credential_risk", confidence: 1, rationale: "Synthetic late credential-risk marker." }]
        });
      }
    });
    const modelFetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
      usage: { prompt_tokens: 12, completion_tokens: 34 }
    }), { status: 200 }));
    vi.stubGlobal("fetch", modelFetch);
    try {
      const response = await handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });
      expect(modelFetch).not.toHaveBeenCalled();
      expect(response?.status, response?.body).toBe(409);
      expect(JSON.parse(response!.body)).toEqual({
        ok: false,
        diagnostic: {
          category: "stale-source",
          message: "Mounted planner run stopped before recording a handoff; queue a new planner task.",
          allowedRepairActions: ["queue-a-new-advisory-task"]
        }
      });
      expect(response!.body).not.toContain("Agent runtime route failed.");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("directs callers to inspect-existing-run when lease expiry occurs after a handoff was already recorded", async () => {
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker KAPPA for post-recording lease expiry.")
    });
    const originalGuardedAppend = SQLiteEventLedger.prototype.appendWithPrecommitGuard;
    let expiredAfterRecord = false;
    SQLiteEventLedger.prototype.appendWithPrecommitGuard = async function (event, options, precommitGuard) {
      const appended = await originalGuardedAppend.call(this, event, options, precommitGuard);
      if (!expiredAfterRecord && event.type === "agent.specialist-handoff.recorded" &&
        event.payload.runId === fixture.plannerRunId) {
        expiredAfterRecord = true;
        fixture.advancePastLeaseExpiry();
      }
      return appended;
    };
    try {
      const response = await handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });
      expect(expiredAfterRecord).toBe(true);
      expect(response?.status, response?.body).toBe(409);
      expect(JSON.parse(response!.body)).toEqual({
        ok: false,
        diagnostic: {
          category: "stale-source",
          message: "Mounted planner handoff was recorded, but final verification stopped because workspace or lease authority changed; inspect or recover the existing planner run before queuing another task.",
          allowedRepairActions: ["inspect-existing-run"]
        }
      });
      const events = await fixture.handle.ledger.readAll();
      expect(events.some((event) =>
        event.type === "agent.specialist-handoff.recorded" && event.payload.runId === fixture.plannerRunId
      )).toBe(true);
      expect(events.some((event) =>
        event.type === "agent.task.orchestration.failed" && event.payload.runId === fixture.plannerRunId
      )).toBe(false);
    } finally {
      SQLiteEventLedger.prototype.appendWithPrecommitGuard = originalGuardedAppend;
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("renews a partially-elapsed poll lease through a 240s cloud planner model turn and returns HTTP 200 ready-for-review", async () => {
    vi.useFakeTimers();
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker LAMBDA for mid-lease 240s cloud planner.")
    });
    const modelFetch = vi.fn(async () => {
      modelEntered.resolve();
      await releaseModel.promise;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(fixture.evidenceId)) } }],
        usage: { prompt_tokens: 18, completion_tokens: 64 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);
    try {
      await fixture.supervision.snapshot();
      expect((await fixture.handle.ledger.readAll()).filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      )).toHaveLength(1);

      fixture.advanceClock(180_000);
      await vi.advanceTimersByTimeAsync(180_000);

      const plannerPromise = handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });

      await modelEntered.promise;
      for (let step = 0; step < 8; step += 1) {
        fixture.advanceClock(30_000);
        await vi.advanceTimersByTimeAsync(30_000);
      }

      releaseModel.resolve();
      const planner = await plannerPromise;
      expect(planner?.status, planner?.body).toBe(200);
      expect(JSON.parse(planner!.body)).toMatchObject({
        recorded: { handoff: { status: "ready-for-review" } }
      });

      const events = await fixture.handle.ledger.readAll();
      const leaseClaims = events.filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      );
      expect(leaseClaims.length).toBeGreaterThanOrEqual(2);
      expect(events.some((event) =>
        event.type === "agent.specialist-handoff.recorded" && event.payload.runId === fixture.plannerRunId
      )).toBe(true);

      const immediateFollowUp = await handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.timelineTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.timelineRunId,
            runType: "timeline-builder",
            evidenceIds: [fixture.evidenceId]
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });
      expect(immediateFollowUp?.status, immediateFollowUp?.body).toBe(409);
    } finally {
      releaseModel.resolve();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("keeps an inherited planner wake lease alive across a 575s initial turn and a 575s repair turn", async () => {
    vi.useFakeTimers();
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const repairEntered = Promise.withResolvers<void>();
    const releaseRepair = Promise.withResolvers<void>();
    const fixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker MU for slow planner repair heartbeat.")
    });
    const baseOutput = cloudPlannerOutput(fixture.evidenceId);
    const repairableOutput = {
      ...baseOutput,
      prioritizedGaps: baseOutput.prioritizedGaps.map((gap, index) =>
        index === 0 ? { ...gap, rationale: "I accepted the assertion for the selected evidence." } : gap
      )
    };
    const repairReply = {
      repairs: [{
        path: "prioritizedGaps.0.rationale",
        text: "The selected evidence leaves a bounded question for investigator review."
      }]
    };
    let callCount = 0;
    const modelFetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
        return new Response(JSON.stringify({
          choices: [{ message: { role: "assistant", content: JSON.stringify(repairableOutput) } }],
          usage: { prompt_tokens: 18, completion_tokens: 64 }
        }), { status: 200 });
      }
      repairEntered.resolve();
      await releaseRepair.promise;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(repairReply) } }],
        usage: { prompt_tokens: 14, completion_tokens: 28 }
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", modelFetch);
    const advanceClockAndTimers = async (totalMs: number) => {
      const stepMs = 25_000;
      for (let remaining = totalMs; remaining > 0; remaining -= stepMs) {
        const delta = Math.min(stepMs, remaining);
        fixture.advanceClock(delta);
        await vi.advanceTimersByTimeAsync(delta);
      }
    };
    try {
      await fixture.supervision.snapshot();
      await advanceClockAndTimers(60_000);

      const plannerPromise = handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${fixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: fixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: fixture.handle,
        actor: operator,
        now: fixture.now,
        supervision: fixture.supervision
      });

      await firstEntered.promise;
      await advanceClockAndTimers(575_000);
      releaseFirst.resolve();

      await repairEntered.promise;
      await advanceClockAndTimers(575_000);
      releaseRepair.resolve();

      const planner = await plannerPromise;
      expect(planner?.status, planner?.body).toBe(200);
      expect(modelFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(planner!.body)).toMatchObject({
        recorded: { handoff: { status: "ready-for-review" } }
      });
      const events = await fixture.handle.ledger.readAll();
      expect(events.some((event) =>
        event.type === "agent.specialist-handoff.recorded" && event.payload.runId === fixture.plannerRunId
      )).toBe(true);
    } finally {
      releaseFirst.resolve();
      releaseRepair.resolve();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("keeps a sourced cloud model turn alive across a 360s model call without tripping durableLedgerEventCount or currentness", async () => {
    vi.useFakeTimers();
    const run = await openPolicySourcedRun({ runType: "timeline-builder" });
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    const baseFetch = run.modelFetch;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init: RequestInit) => {
      modelEntered.resolve();
      await releaseModel.promise;
      return await baseFetch(url, init);
    }));
    const handler = run.open();
    try {
      const startedPromise = run.start(handler);
      await modelEntered.promise;
      for (let step = 0; step < 12; step += 1) {
        run.fixture.advanceClock(30_000);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      releaseModel.resolve();
      const started = await startedPromise;
      expect(started.status, started.body).toBe(200);
      const events = await run.fixture.handle.ledger.readAll();
      expect(events.filter((event) =>
        event.type === "agent.wake.supervisor.lease.claimed.v1"
      ).length).toBeGreaterThanOrEqual(2);
      expect(events.some((event) =>
        event.type === "agent.resident-domain.requested.v1" &&
        event.payload.logicalLocator.runId === run.runId
      )).toBe(true);
    } finally {
      releaseModel.resolve();
      await handler.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("fails closed with HTTP 409 on foreign owner takeover and durable pause mid-flight, while dead owners still lose their lease after TTL", async () => {
    vi.useFakeTimers();
    const operator = { id: "actor_sourced_operator", kind: "human" as const, label: "Sourced operator" };
    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const foreignEntered = Promise.withResolvers<void>();
    const releaseForeign = Promise.withResolvers<void>();
    const foreignFixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker THETA for foreign takeover mid-flight.")
    });
    vi.stubGlobal("fetch", vi.fn(async () => {
      foreignEntered.resolve();
      await releaseForeign.promise;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(foreignFixture.evidenceId)) } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }), { status: 200 });
    }));
    try {
      await foreignFixture.supervision.snapshot();
      const plannerPromise = handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${foreignFixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: foreignFixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: foreignFixture.handle,
        actor: operator,
        now: foreignFixture.now,
        supervision: foreignFixture.supervision
      });
      await foreignEntered.promise;
      const existingLease = (await foreignFixture.handle.ledger.readAll()).findLast(
        (event): event is KnowledgeEventOf<"agent.wake.supervisor.lease.claimed.v1"> =>
          event.type === "agent.wake.supervisor.lease.claimed.v1"
      )!;
      await foreignFixture.handle.ledger.append({
        type: "agent.wake.supervisor.lease.claimed.v1",
        version: 1,
        streamId: `agent_wake_supervisor_${existingLease.payload.workspaceId}_epoch_foreign_owner`,
        context: {
          ...existingLease.context,
          occurredAt: foreignFixture.now()
        },
        payload: {
          ...existingLease.payload,
          supervisorEpoch: "epoch_foreign_owner",
          leaseId: "lease_foreign_owner",
          leaseExpiresAt: new Date(Date.parse(foreignFixture.now()) + 300_000).toISOString()
        }
      });
      foreignFixture.advanceClock(180_000);
      await vi.advanceTimersByTimeAsync(180_000);
      releaseForeign.resolve();
      const foreignResponse = await plannerPromise;
      expect(foreignResponse?.status, foreignResponse?.body).toBe(409);
      expect(JSON.parse(foreignResponse!.body)).toMatchObject({
        ok: false,
        diagnostic: { category: "stale-source" }
      });
      expect((await foreignFixture.handle.ledger.readAll()).some((event) =>
        event.type === "agent.specialist-handoff.recorded" && event.payload.runId === foreignFixture.plannerRunId
      )).toBe(false);
    } finally {
      releaseForeign.resolve();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }

    vi.stubEnv("CESTUS_AGENT_MISTRAL_MODEL", "approved-model");
    vi.stubEnv("CESTUS_AGENT_MISTRAL_API_KEY", "disposable-source-model-key");
    const pauseEntered = Promise.withResolvers<void>();
    const releasePause = Promise.withResolvers<void>();
    const pauseFixture = await mountedSourcedResidentFactoryFixture({
      operator,
      sourceBytes: Buffer.from("Synthetic vendor ledger note marker ZETA for durable pause mid-flight.")
    });
    vi.stubGlobal("fetch", vi.fn(async () => {
      pauseEntered.resolve();
      await releasePause.promise;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(cloudPlannerOutput(pauseFixture.evidenceId)) } }],
        usage: { prompt_tokens: 12, completion_tokens: 34 }
      }), { status: 200 });
    }));
    try {
      await pauseFixture.supervision.snapshot();
      const plannerPromise = handleAgentHttpRoute({
        request: {
          method: "POST",
          url: `/api/agent/tasks/${pauseFixture.plannerTaskId}/sourced-investigation`,
          body: JSON.stringify({
            runId: pauseFixture.plannerRunId,
            runType: "investigation-planner",
            investigationId: "inv_sourced_factory_001"
          })
        },
        handle: pauseFixture.handle,
        actor: operator,
        now: pauseFixture.now,
        supervision: pauseFixture.supervision
      });
      await pauseEntered.promise;
      const existingLease = (await pauseFixture.handle.ledger.readAll()).findLast(
        (event): event is KnowledgeEventOf<"agent.wake.supervisor.lease.claimed.v1"> =>
          event.type === "agent.wake.supervisor.lease.claimed.v1"
      )!;
      await pauseFixture.handle.ledger.append({
        type: "agent.wake.supervisor.paused.v1",
        version: 1,
        streamId: existingLease.streamId,
        context: {
          ...existingLease.context,
          occurredAt: pauseFixture.now()
        },
        payload: {
          workspaceId: existingLease.payload.workspaceId,
          residentId: "agent_default",
          supervisorEpoch: existingLease.payload.supervisorEpoch,
          workspaceIdentityEventId: existingLease.payload.workspaceIdentityEventId,
          mountInstanceId: existingLease.payload.mountInstanceId,
          mountEvidenceId: existingLease.payload.mountEvidenceId,
          authorityEvidenceId: existingLease.payload.authorityEvidenceId,
          policyVersion: existingLease.payload.policyVersion,
          policyDigest: existingLease.payload.policyDigest,
          lockStateDigest: existingLease.payload.lockStateDigest,
          highWaterMark: existingLease.payload.highWaterMark,
          causation: existingLease.payload.causation,
          pauseRequestEventId: existingLease.id
        }
      });
      pauseFixture.advanceClock(180_000);
      await vi.advanceTimersByTimeAsync(180_000);
      releasePause.resolve();
      const pausedResponse = await plannerPromise;
      expect(pausedResponse?.status, pausedResponse?.body).toBe(409);
      expect(JSON.parse(pausedResponse!.body)).toMatchObject({
        ok: false,
        diagnostic: { category: "stale-source" }
      });
      expect((await pauseFixture.handle.ledger.readAll()).some((event) =>
        event.type === "agent.specialist-handoff.recorded" && event.payload.runId === pauseFixture.plannerRunId
      )).toBe(false);
    } finally {
      releasePause.resolve();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }

    const deadOwnerFixture = await mountedSourcedResidentFactoryFixture();
    await deadOwnerFixture.supervision.snapshot();
    await deadOwnerFixture.supervision.stop();

    const successor = createResidentSupervisionRuntime({
      runtimeHandle: deadOwnerFixture.handle,
      actor: { id: "agent_default", kind: "agent", label: "Cestus Agent" },
      now: deadOwnerFixture.now,
      createSupervisorOwnerId: () => "owner_after_dead_owner",
      issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
        if (task.runType !== "timeline-builder") throw new Error("unexpected run type");
        return await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: task.runType
        });
      },
      sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
        handle: deadOwnerFixture.handle,
        now: deadOwnerFixture.now
      })
    });
    mountedSupervisions.push(successor);

    const requestSuccessor = () => handleAgentHttpRoute({
      request: {
        method: "POST",
        url: `/api/agent/tasks/${deadOwnerFixture.timelineTaskId}/sourced-investigation`,
        body: JSON.stringify({
          runId: deadOwnerFixture.timelineRunId,
          runType: "timeline-builder",
          evidenceIds: [deadOwnerFixture.evidenceId]
        })
      },
      handle: deadOwnerFixture.handle,
      actor: operator,
      now: deadOwnerFixture.now,
      supervision: successor
    });

    const beforeExpiry = await requestSuccessor();
    expect(beforeExpiry?.status, beforeExpiry?.body).toBe(409);
    expect(JSON.parse(beforeExpiry!.body)).toMatchObject({
      ok: false,
      diagnostic: { category: "supervisor-lease-held" }
    });

    deadOwnerFixture.advancePastLeaseExpiry();
    const afterExpiry = await requestSuccessor();
    expect(afterExpiry?.status, afterExpiry?.body).toBe(200);
  }, mountedSourcedMultiWorkflowTimeoutMs);

  it("dispatches through mounted authority and replays the handoff into the selected-run cockpit", async () => {
    expect(Reflect.get(specialistRunnerSurface, "consumeMountedSourcedInvestigationDispatch"))
      .toBeTypeOf("function");
    const fixture = await mountedSourcedInvestigationFixture();
    const sourceBytes = Buffer.from("mounted sourced timeline evidence bytes", "utf8");
    const sourceHash = hashBytes(sourceBytes);
    const authority = await sourcedRunnerAuthority(fixture.dispatch, {
      sourceEventId: fixture.sourceEventId,
      evidenceContentHash: sourceHash,
      investigationId: fixture.investigationId,
      workspaceId: fixture.workspaceId
    });
    const storedSource = await fixture.handoff.binding.materialStore.put(sourceBytes);
    expect(storedSource.contentHash).toBe(sourceHash);
    const evidencePack = await authority.contextRegistry.buildResolved("evidence-summary.v1");
    const selectionManifest = (evidencePack.payload as unknown as {
      readonly selectionManifest: Readonly<Record<string, unknown>>;
    }).selectionManifest;
    const { manifestHash, ...selectionManifestBody } = selectionManifest;
    const selectionBytes = Buffer.from(serializeContextPackPayload(selectionManifestBody));
    const storedSelection = await fixture.handoff.binding.materialStore.put(selectionBytes);
    expect(storedSelection.contentHash).toBe(manifestHash);
    await appendMountedModelTranscript({
      ledger: fixture.handle.ledger,
      actor: fixture.actor,
      dispatch: fixture.dispatch,
      startedEventId: fixture.startedEventId,
      inputArtifactHash: authority.promptArtifact.manifest.inputArtifactHash as `sha256:${string}`
    });
    const runner = createSourcedInvestigationSpecialistRunner({
      resolve: () => ({
        ...authority,
        artifactStore: fixture.handoff.binding.materialStore,
        execution: { mode: "fake" as const, invoke: async () => sourcedTimelineOutput(sourceHash) }
      })
    });

    const consumed = await consumeMountedSourcedInvestigationDispatch({
      runner,
      dispatch: fixture.dispatch,
      retryGeneration: 0,
      handoff: fixture.handoff,
      stores: {
        material: fixture.handoff.binding.materialStore,
        manifest: fixture.handoff.binding.manifestStore
      },
      ledger: fixture.handle.ledger,
      actor: fixture.actor,
      now: () => sourcedNow
    });

    expect(consumed.recorded.manifest.schemaVersion).toBe("agent-specialist-handoff-manifest.v2");
    expect(consumed.authorityConsumption.eventIds).toHaveLength(6);
    const mounted = fixture.handle.mountedWorkspace;
    if (mounted === undefined) throw new Error("portable fixture is not mounted");
    const replayed = await buildSpecialistHandoffProjection({
      events: await fixture.handle.ledger.readAll(),
      manifestReader: new FileBlobStore(join(mounted.paths.derivativeRoot, "specialist-handoff-manifest")),
      runId: fixture.dispatch.approvedRunId,
      taskId: fixture.dispatch.taskId
    });
    expect(replayed).toMatchObject({
      state: "task-completed",
      diagnostics: [],
      selectedHandoff: {
        runType: "timeline-builder",
        runId: fixture.dispatch.approvedRunId,
        taskId: fixture.dispatch.taskId,
        outputArtifacts: [{ artifactKind: "timeline-artifact" }]
      }
    });
    const cockpit = buildAgentCockpit({
      status: await fixture.runtime.status(),
      selectedRunId: fixture.dispatch.approvedRunId,
      specialistHandoffs: replayed.selectedHandoff === undefined ? [] : [replayed.selectedHandoff]
    });
    expect(cockpit.selectedRun).toMatchObject({
      runId: fixture.dispatch.approvedRunId,
      runType: "timeline-builder",
      state: "completed",
      handoff: {
        runType: "timeline-builder",
        status: "ready-for-review",
        outputArtifacts: [{
          artifactKind: "timeline-artifact",
          schemaId: "timeline-builder-handoff.v1"
        }]
      }
    });
    expect(JSON.stringify(cockpit.selectedRun)).not.toMatch(/mounted sourced timeline evidence bytes|authorization:|provider body/i);
  });

  it("composes mounted PRR advice while leaving exact send approval pending and unconsumed", async () => {
    const completed = await mountedPrrNegotiationFixture(false);
    expect(completed.mounted.result.handoff).toMatchObject({
      runType: "prr-negotiation",
      status: "ready-for-review",
      outputArtifacts: [{ artifactKind: "correspondence-draft-artifact" }]
    });
    expect(completed.mounted.authorityConsumption?.eventIds).toHaveLength(6);
    const completedWorkspace = completed.handle.mountedWorkspace;
    if (completedWorkspace === undefined) throw new Error("mounted PRR workspace is unavailable");
    const replayed = await buildSpecialistHandoffProjection({
      events: await completed.handle.ledger.readAll(),
      manifestReader: new FileBlobStore(join(
        completedWorkspace.paths.derivativeRoot,
        "specialist-handoff-manifest"
      )),
      runId: completed.dispatch.approvedRunId,
      taskId: completed.dispatch.taskId
    });
    expect(replayed).toMatchObject({
      state: "task-completed",
      diagnostics: [],
      selectedHandoff: {
        runType: "prr-negotiation",
        status: "ready-for-review"
      }
    });
    const cockpit = buildAgentCockpit({
      status: await completed.runtime.status(),
      selectedRunId: completed.dispatch.approvedRunId,
      specialistHandoffs: replayed.selectedHandoff === undefined ? [] : [replayed.selectedHandoff]
    });
    expect(cockpit.selectedRun).toMatchObject({
      runType: "prr-negotiation",
      state: "completed",
      handoff: { status: "ready-for-review" }
    });

    const waiting = await mountedPrrNegotiationFixture(true);
    expect(waiting.mounted.result.handoff).toMatchObject({
      runType: "prr-negotiation",
      status: "waiting-for-approval",
      approvalRequirements: [{ approvalClass: "external-message-send" }]
    });
    expect(waiting.mounted.authorityConsumption).toBeUndefined();
    const waitingEvents = await waiting.handle.ledger.readAll();
    expect(waitingEvents.filter((event) => event.type === "agent.tool.requested")).toHaveLength(1);
    expect(waitingEvents.find((event) => event.type === "agent.tool.requested")?.payload).toMatchObject({
      toolId: "prr.follow-up.execute",
      requiredApprovalClass: "external-message-send",
      sideEffectClass: "external-message-send"
    });
    expect(waitingEvents.map((event) => event.type)).not.toEqual(expect.arrayContaining([
      "agent.tool.executed",
      "agent.tool.completed",
      "prr.followup.sent",
      "prr.legal-escalation.confirmed",
      "agent.specialist-run.completed",
      "agent.task.orchestration.completed"
    ]));
  });

  it("rejects caller authority, store, registration, provenance, readiness, and H tuples before delegation", async () => {
    let delegateCalls = 0;
    let handoffCalls = 0;
    let providerCalls = 0;
    const hostileConstructor = {
      delegate: async () => {
        delegateCalls += 1;
        return preparationFor(dispatch);
      },
      authority: Object.freeze({ workspaceId: "ws_forged" }),
      artifactStores: Object.freeze({}),
      registration: Object.freeze({}),
      registrationProvenance: Object.freeze({}),
      readiness: Object.freeze({}),
      handoffCapability: Object.freeze({
        async readback() {
          handoffCalls += 1;
        }
      }),
      provider: Object.freeze({
        async invoke() {
          providerCalls += 1;
        }
      })
    };

    expect(() => createUntrustedSpecialistRunner(hostileConstructor as never))
      .toThrow(expect.objectContaining({ code: "runner-preparation-invalid" }));
    expect(delegateCalls).toBe(0);
    expect(handoffCalls).toBe(0);
    expect(providerCalls).toBe(0);

    const runner = runnerFor(async () => {
      delegateCalls += 1;
      return preparationFor(dispatch);
    });
    await expect(runner.dispatch({
      ...dispatch,
      authority: hostileConstructor.authority,
      artifactStores: hostileConstructor.artifactStores,
      registration: hostileConstructor.registration,
      registrationProvenance: hostileConstructor.registrationProvenance,
      readiness: hostileConstructor.readiness,
      handoffCapability: hostileConstructor.handoffCapability,
      provider: hostileConstructor.provider
    } as never)).rejects.toMatchObject({ code: "runner-preparation-invalid" });
    expect(delegateCalls).toBe(0);
    expect(handoffCalls).toBe(0);
    expect(providerCalls).toBe(0);
  });

  it("normalizes the public dispatch before the delegate await", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let received: unknown;
    const runner = runnerFor(async (input) => {
      received = input;
      entered();
      await blocked;
      return preparationFor(input);
    });
    const mutableDispatch: {
      taskId: string;
      runType: "evidence-triage";
      attemptId: string;
      approvedRunId: string;
    } = { ...dispatch };

    const pending = runner.dispatch(mutableDispatch);
    await started;
    mutableDispatch.taskId = "task_swapped_after_await";
    release();

    await expect(pending).resolves.toMatchObject({
      preparation: {
        preparation: { taskId: "task_runtime" }
      }
    });
    expect(received).toEqual(dispatch);
    expect(Object.isFrozen(received)).toBe(true);
  });

  it("composes deterministic local timeline execution into a canonical nonterminal preparation", async () => {
    const store = sourcedStore();
    let invocations = 0;
    const runner = createSourcedInvestigationSpecialistRunner({
      resolve: async (dispatch) => ({
        ...await sourcedRunnerAuthority(dispatch),
        artifactStore: store,
        execution: {
          mode: "fake" as const,
          invoke: async () => {
            invocations += 1;
            return sourcedTimelineOutput();
          }
        }
      })
    });

    const result = await runner.dispatch({
      taskId: "task_timeline_runtime",
      runType: "timeline-builder",
      attemptId: "attempt_timeline_runtime",
      approvedRunId: "run_timeline_runtime"
    });

    expect(invocations).toBe(1);
    expect(store.putCount()).toBe(9);
    expect(result.preparation?.preparation).toMatchObject({
      taskId: "task_timeline_runtime",
      attemptId: "attempt_timeline_runtime",
      approvedRunId: "run_timeline_runtime",
      runType: "timeline-builder",
      handoffMaterial: {
        status: "ready-for-review",
        outputArtifacts: [{
          artifactKind: "timeline-artifact",
          schemaId: "timeline-builder-handoff.v1"
        }]
      }
    });
  });

  it("keeps the sourced runner fail-closed for remote provider transfer", async () => {
    const store = sourcedStore();
    let invocations = 0;
    const runner = createSourcedInvestigationSpecialistRunner({
      resolve: async (dispatch) => ({
        ...await sourcedRunnerAuthority(dispatch),
        artifactStore: store,
        execution: {
          mode: "remote" as const,
          invoke: async () => {
            invocations += 1;
            return sourcedTimelineOutput();
          }
        }
      })
    });

    await expect(runner.dispatch({
      taskId: "task_timeline_remote",
      runType: "timeline-builder",
      attemptId: "attempt_timeline_remote",
      approvedRunId: "run_timeline_remote"
    })).rejects.toThrow(/provider byte-transfer approval|remote.*blocked/i);
    expect(invocations).toBe(0);
    expect(store.putCount()).toBe(0);
  });
});

function runnerFor(delegate: (input: {
  readonly taskId: string;
  readonly runType: string;
  readonly attemptId: string;
  readonly approvedRunId: string;
}) => Promise<unknown>): UntrustedSpecialistRunner {
  return createUntrustedSpecialistRunner({ delegate });
}

function preparationFor(input: {
  readonly taskId: string;
  readonly runType: string;
  readonly attemptId: string;
  readonly approvedRunId: string;
}): UntrustedSpecialistHandoffPreparationV1 {
  const handoffMaterial = buildSpecialistHandoffMaterial({
    status: "ready-for-review",
    safeSummary: "A bounded nonterminal preparation.",
    contextPackRefs: [Object.freeze({
      contextPackId: "workspace-overview.v1",
      version: 1,
      contentHash: hash("a"),
      sizeBytes: 1,
      generatedAt: "2026-07-15T00:00:00.000Z",
      safeSummary: "Workspace overview.",
      provenanceRefs: Object.freeze(["evt_source_runtime"])
    })],
    outputArtifacts: [],
    toolRequestIds: [],
    approvalRequirements: [],
    nextSafeActions: [],
    sourceEventIds: ["evt_source_runtime"],
    relatedEventIds: ["evt_related_runtime"]
  });
  const unsigned = {
    schemaVersion: "agent-specialist-handoff-preparation.v1" as const,
    taskId: input.taskId,
    attemptId: input.attemptId,
    approvedRunId: input.approvedRunId,
    runType: input.runType,
    handoffMaterial,
    handoffMaterialHash: hashSpecialistHandoffMaterial(handoffMaterial)
  };
  return Object.freeze({
    ...unsigned,
    preparationHash: hashUntrustedSpecialistHandoffPreparation(unsigned)
  });
}

function hash(character: string): `sha256:${string}` {
  return `sha256:${character.repeat(64)}`;
}

function hashBytes(bytes: Buffer): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function mountedSourcedArtifactSnapshot(handle: LocalRuntimeHandle): readonly string[] {
  const mounted = handle.mountedWorkspace;
  if (mounted === undefined) throw new Error("mounted sourced artifact snapshot requires a workspace");
  const files: string[] = [];
  const visit = (root: string, label: string, relativePath = ""): void => {
    const directory = relativePath.length === 0 ? root : join(root, relativePath);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = relativePath.length === 0 ? entry.name : join(relativePath, entry.name);
      if (entry.isDirectory()) {
        visit(root, label, child);
      } else if (entry.isFile()) {
        files.push(`${label}/${child}:${hashBytes(readFileSync(join(root, child)))}`);
      }
    }
  };
  for (const [label, root] of [
    ["blob", mounted.paths.blobRoot],
    ["derivative", mounted.paths.derivativeRoot],
    ["job", mounted.paths.jobRoot],
    ["projection", mounted.paths.projectionRoot],
    ["cache", mounted.paths.cacheRoot],
    ["config", mounted.paths.configRoot]
  ] as const) {
    visit(root, label);
  }
  return Object.freeze(files.sort());
}

function offeredPassageClaims(requestBody: string) {
  const prompt = (JSON.parse(requestBody) as { messages: readonly { content: string }[] }).messages
    .map((message) => message.content).join("\n");
  const passageId = /Corpus passage 1 begins\. passageId: ("(?:[^"\\]|\\.)*")/.exec(prompt)?.[1];
  return passageId === undefined ? [] : [{
    claimId: "claim_sourced_factory_planner",
    statement: "The offered passage names a bed guarantee for investigator review.",
    passageId: JSON.parse(passageId) as string,
    quote: "guaranteed minimum of 450 beds per day"
  }];
}

function cloudPlannerOutput(evidenceId: string) {
  return {
    planSummary: "Review the evidence-bound investigation gap and decide the next local task.",
    objectiveRefs: ["inv_sourced_factory_001"],
    gapIds: ["gap_sourced_factory_planner"],
    prioritizedGaps: [{
      gapId: "gap_sourced_factory_planner", priority: "high", linkedEvidenceRefs: [evidenceId],
      timelineRefs: [], contradictionRefs: [],
      rationale: "The selected evidence leaves a bounded question for investigator review.",
      dependencyRefs: ["inv_sourced_factory_001"]
    }],
    taskCandidates: [{
      taskId: "task_candidate_sourced_factory_planner",
      summary: "Review the selected evidence and document the remaining investigation gap.",
      priorityRationale: "This local review preserves provenance before any later action.",
      linkedRefs: ["inv_sourced_factory_001", "gap_sourced_factory_planner"],
      approvalRequirements: ["human-review"]
    }],
    prrDrafts: [],
    safeNextSteps: ["Review the local plan and decide whether to create a separate task."]
  };
}

async function mountedPlannerCorpusFixture(options: {
  readonly beforePromptArtifactWriteForTest?: () => void | Promise<void>;
  readonly extraPassages?: readonly string[];
  readonly titleSearchMisses?: boolean;
  readonly operator?: { readonly id: string; readonly kind: "human"; readonly label: string };
  readonly passageText?: string;
} = {}) {
  const databaseName = "ws_synthetic_planner_corpus";
  const passageText = options.passageText ??
    "Procurement file note. Agreement IGSA-24-0117 sets a guaranteed minimum of 450 beds per day; the effective date is listed in Appendix B.";
  const transport = new InMemoryHelixGraphTransport();
  const change = { current: "intact" as "intact" | "removed" | "altered" };
  const searches: string[] = [];
  const graph: MountedSpecialistGraph = { databaseName, client: { async executeRead<R>(batch: Parameters<HelixClient["executeRead"]>[0]): Promise<R> {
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
    const binding = returns[0]!;
    if (binding === "documentaryGaps") return { documentaryGaps: [], producers: [] } as R;
    if (returns.every(name => name === "passages" || name.startsWith("passages_")) && json.includes("text_search_nodes")) {
      const nodes = change.current === "removed" ? [] : await transport.findNodesByLabel(databaseName, "Passage");
      const entryByName = new Map(
        (query.read.entries ?? []).flatMap((entry) =>
          typeof entry.query?.name === "string" ? [[entry.query.name, entry.query.root] as const] : []
        )
      );
      const output: Record<string, unknown> = {};
      for (const name of returns) {
        const entryJson = JSON.stringify(entryByName.get(name) ?? {});
        const queryText = JSON.parse(`"${/"query_text":\{"value":\{"string":"((?:[^"\\]|\\.)*)"\}\}/.exec(entryJson)?.[1] ?? ""}"`) as string;
        searches.push(queryText);
        if (options.titleSearchMisses === true && queryText === "Plan the mounted investigation") {
          output[name] = [];
          continue;
        }
        const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
        const allowed = /"string_array":(\[[^\]]*\])/.exec(entryJson);
        const candidates = allowed === null ? undefined : JSON.parse(allowed[1]!) as string[];
        output[name] = nodes
          .filter(node => candidates === undefined || candidates.includes(String(node.properties.extractionId)))
          .map(node => ({ node, score: terms.filter(term => String(node.properties.text).toLowerCase().includes(term)).length }))
          .filter(entry => entry.score > 0)
          .map(({ node, score }) => ({
            $id: node.stableKey, $label: node.label, $score: score, stableKey: node.stableKey, ...node.properties,
            ...(change.current === "altered" ? { text: `${String(node.properties.text)} Amended.` } : {})
          }));
      }
      return output as R;
    }
    const labels: Record<string, string> = { nodes: WATERMARK_NODE_LABEL, marker: "InvestigativeProjection", gaps: "Document" };
    if (labels[binding] === undefined) throw new Error(`Unexpected graph query ${binding}.`);
    const nodes = await transport.findNodesByLabel(databaseName, labels[binding]!);
    return { [binding]: nodes.map(node => ({ $label: node.label, ...node.properties })) } as R;
  } } };
  const fixture = await mountedSourcedResidentFactoryFixture({
    specialistGraph: graph,
    ...(options.operator === undefined ? {} : { operator: options.operator }),
    ...(options.beforePromptArtifactWriteForTest === undefined ? {} : { beforePromptArtifactWriteForTest: options.beforePromptArtifactWriteForTest })
  });
  const mount = fixture.handle.mountedWorkspace!;
  const ledger = fixture.handle.ledger;
  const blobStore = new FileBlobStore(mount.paths.blobRoot);
  const derivativeStore = new FileBlobStore(mount.paths.derivativeRoot);
  const original = (await ledger.readAll()).find((event): event is KnowledgeEventOf<"evidence.ingested"> =>
    event.type === "evidence.ingested" && event.payload.evidenceId === fixture.evidenceId);
  if (original === undefined) throw new Error("Mounted planner evidence is missing.");
  const extractionId = "parse_planner_corpus";
  const texts = [passageText, ...(options.extraPassages ?? [])];
  const derivative = await derivativeStore.put(Buffer.from(JSON.stringify({
    schemaVersion: "evidence-extraction.v1", extractionId, evidenceId: fixture.evidenceId,
    sourceContentHash: original.payload.contentHash, extractor: localExtractorIdentity, format: "text", text: texts.join("\n"),
    passages: texts.map((text, index) => ({ locator: { kind: "text", block: index + 1, start: 0, end: text.length }, text }))
  })));
  await ledger.append({ type: "ingestion.parse.completed", version: 1, streamId: extractionId,
    context: { ...original.context, actor: { id: "actor_corpus_reviewer", kind: "human", label: "Corpus reviewer" } },
    payload: { sourceCollectionId: "src_sourced_factory", importBatchId: "imp_sourced_factory", evidenceId: fixture.evidenceId,
      parseJobId: extractionId, lane: "local", parser: localExtractorIdentity, outputHash: derivative.contentHash,
      outputMediaType: extractionMediaType, completedAt: original.context.occurredAt } });
  const rebuild = async () => await rebuildHelixFromLedger({ databaseName, transport, events: await ledger.readAll(), blobStore, derivativeStore });
  await rebuild();
  return { fixture, passageText, change, searches, rebuild };
}

async function readMountedSourcedOutputArtifact(
  handle: LocalRuntimeHandle,
  artifactHash: `sha256:${string}`
): Promise<Record<string, unknown>> {
  const mounted = handle.mountedWorkspace;
  if (mounted === undefined) throw new Error("mounted sourced output requires a workspace");
  const bytes = await new FileBlobStore(
    join(mounted.paths.derivativeRoot, "specialist-handoff-material")
  ).get(artifactHash);
  return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
}

async function runMountedSourcedResidentRequest(
  fixture: {
    readonly handle: LocalRuntimeHandle;
    readonly supervision: ResidentSupervisionRuntime;
    readonly now: () => string;
  },
  input: {
    readonly taskId: string;
    readonly runId: string;
    readonly runType: "timeline-builder" | "contradiction-finder" | "report-builder";
    readonly investigationId?: string;
    readonly evidenceIds: readonly string[];
  }
) {
  const response = await handleAgentHttpRoute({
    request: {
      method: "POST",
      url: `/api/agent/tasks/${input.taskId}/sourced-investigation`,
      body: JSON.stringify({
        runId: input.runId,
        runType: input.runType,
        ...(input.investigationId === undefined ? {} : { investigationId: input.investigationId }),
        evidenceIds: input.evidenceIds
      })
    },
    handle: fixture.handle,
    actor: { id: "actor_sourced_helper", kind: "system", label: "Sourced Helper" },
    now: fixture.now,
    supervision: fixture.supervision
  });
  if (response === undefined) throw new Error("sourced resident route was not reached");
  return response;
}

async function runMountedAdvisoryResidentRequest(
  fixture: {
    readonly handle: LocalRuntimeHandle;
    readonly supervision: ResidentSupervisionRuntime;
    readonly now: () => string;
  },
  taskId: string,
  body: Readonly<Record<string, unknown>>
) {
  const response = await handleAgentHttpRoute({
    request: {
      method: "POST",
      url: `/api/agent/tasks/${taskId}/sourced-investigation`,
      body: JSON.stringify(body)
    },
    handle: fixture.handle,
    actor: { id: "actor_advisory_helper", kind: "system", label: "Advisory Helper" },
    now: fixture.now,
    supervision: fixture.supervision
  });
  if (response === undefined) throw new Error("advisory resident route was not reached");
  return response;
}

function mountedArtifactPath(root: string, contentHash: `sha256:${string}`): string {
  const digest = contentHash.slice("sha256:".length);
  return join(root, "sha256", digest.slice(0, 2), digest);
}

function reportPacketHashFromResponse(body: string): `sha256:${string}` {
  const parsed = JSON.parse(body) as {
    readonly recorded?: { readonly manifest?: {
      readonly outputArtifacts?: readonly { readonly artifactHash?: unknown }[];
    } };
  };
  const artifactHash = parsed.recorded?.manifest?.outputArtifacts?.[0]?.artifactHash;
  if (typeof artifactHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(artifactHash)) {
    throw new Error("mounted report response packet hash is unavailable");
  }
  return artifactHash as `sha256:${string}`;
}

async function restartMountedSourcedFixture(fixture: {
  readonly handle: LocalRuntimeHandle;
  readonly supervision: ResidentSupervisionRuntime;
  readonly workspaceRoot: string;
  readonly now: () => string;
}): Promise<LocalRuntimeHandle> {
  await fixture.supervision.stop();
  mountedSupervisions.splice(mountedSupervisions.indexOf(fixture.supervision), 1);
  fixture.handle.close();
  mountedHandles.splice(mountedHandles.indexOf(fixture.handle), 1);
  const restarted = createSqlitePrrRuntime({
    config: resolveLocalRuntimeConfig({
      cwd: fixture.workspaceRoot,
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: fixture.workspaceRoot
      }
    }),
    actor: { id: "actor_report_restart_helper", kind: "system", label: "Report Restart Helper" },
    now: fixture.now
  });
  mountedHandles.push(restarted);
  return restarted;
}

function createMountedSourcedCancellationController(
  fixture: { readonly workspaceRoot: string; readonly now: () => string },
  suffix: string
): {
  readonly handle: LocalRuntimeHandle;
  readonly runtime: ReturnType<typeof createAgentRuntime>;
} {
  const handle = createSqlitePrrRuntime({
    config: resolveLocalRuntimeConfig({
      cwd: fixture.workspaceRoot,
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: fixture.workspaceRoot
      }
    }),
    actor: { id: `actor_sourced_cancel_${suffix}`, kind: "human", label: "Sourced Cancellation Reviewer" },
    now: fixture.now
  });
  mountedHandles.push(handle);
  return Object.freeze({
    handle,
    runtime: createAgentRuntime({
      ledger: handle.ledger,
      actor: { id: "agent_default", kind: "agent", label: "Cestus Agent" },
      now: fixture.now,
      providers: []
    })
  });
}

async function cancelMountedSourcedTask(
  fixture: {
    readonly timelineTaskId: string;
    readonly supervision: ResidentSupervisionRuntime;
    readonly now: () => string;
  },
  controller: {
    readonly handle: LocalRuntimeHandle;
    readonly runtime: ReturnType<typeof createAgentRuntime>;
  }
) {
  return await handleAgentHttpRoute({
    request: {
      method: "POST",
      url: `/api/agent/tasks/${fixture.timelineTaskId}/cancel`
    },
    handle: controller.handle,
    actor: { id: "actor_sourced_cancel", kind: "human", label: "Sourced Cancellation Reviewer" },
    now: fixture.now,
    supervision: fixture.supervision,
    agentRuntimeFactory: () => controller.runtime
  });
}

async function readTimelineContextFromSourcedResponse(
  handle: LocalRuntimeHandle,
  responseBody: string
): Promise<Record<string, unknown>> {
  const response = JSON.parse(responseBody) as {
    readonly recorded: { readonly manifest: {
      readonly outputArtifacts: readonly { readonly artifactHash: `sha256:${string}` }[];
    } };
  };
  const dossier = await readMountedSourcedOutputArtifact(
    handle,
    response.recorded.manifest.outputArtifacts[0]!.artifactHash
  );
  const timelineRef = (dossier.contextPackRefs as readonly {
    readonly contextPackId: string;
    readonly contentHash: `sha256:${string}`;
  }[]).find((ref) => ref.contextPackId === "timeline-draft-summary.v1");
  if (timelineRef === undefined) throw new Error("timeline draft context ref is unavailable");
  return await readMountedSourcedOutputArtifact(handle, timelineRef.contentHash);
}

async function waitForMountedLedgerEvent(
  handle: LocalRuntimeHandle,
  predicate: (event: KnowledgeEvent) => boolean
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await handle.ledger.readAll()).some(predicate)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("timed out waiting for mounted ledger event");
}

async function mountedSourcedResidentFactoryFixture(options: {
  readonly specialistGraph?: MountedSpecialistGraph | undefined;
  readonly ontologyReviewEvidence?: boolean;
  readonly mediaType?: string;
  readonly sourceBytes?: Buffer;
  readonly canonicalDatedFacts?: boolean;
  readonly canonicalAssertionObject?: string | number | boolean | null;
  readonly secondEvidence?: "undated" | "accepted-assertion" | "conflicting-assertion";
  readonly secondEvidenceSameSourceBytes?: boolean;
  readonly secondSourceBytes?: Buffer;
  readonly secondWorkbookBytes?: Buffer;
  readonly thirdWorkbookBytes?: Buffer;
  readonly excludeThirdFromTask?: boolean;
  readonly secondAssertionObject?: string | number | boolean | null;
  readonly contradictionIncludesSecondEvidence?: boolean;
  readonly unrelatedTimelineIncludesFirstEvidence?: boolean;
  readonly backgroundExecution?: ResidentBackgroundExecutionPort;
  readonly beforeLeaseExpiryPollForTest?: (() => void | Promise<void>) | undefined;
  readonly beforePromptArtifactWriteForTest?: (() => void | Promise<void>) | undefined;
  readonly evidenceOnlyPrrTask?: boolean;
  readonly operator?: { readonly id: string; readonly kind: "human"; readonly label: string };
} = {}): Promise<{
  readonly handle: LocalRuntimeHandle;
  readonly workspaceRoot: string;
  readonly supervision: ResidentSupervisionRuntime;
  readonly now: () => string;
  advancePastLeaseExpiry(): void;
  advanceClock(milliseconds: number): void;
  readonly evidenceId: string;
  readonly thirdEvidenceId?: string;
  readonly timelineTaskId: string;
  readonly timelineRunId: string;
  readonly contradictionTaskId: string;
  readonly contradictionRunId: string;
  readonly reportTaskId: string;
  readonly reportRunId: string;
  readonly plannerTaskId: string;
  readonly plannerRunId: string;
  readonly prrTaskId: string;
  readonly prrRunId: string;
  readonly canonicalDatedFacts?: {
    readonly assertionId: string;
    readonly assertionProposedEventId: string;
    readonly assertionAcceptedEventId: string;
    readonly prrProductionEventId: string;
    readonly evidenceIngestedEventId: string;
    readonly evidenceLinkedEventId: string;
  };
  readonly secondEvidenceId?: string;
  readonly secondEvidenceFacts?: {
    readonly evidenceIngestedEventId: string;
    readonly evidenceLinkedEventId: string;
    readonly assertionId?: string | undefined;
    readonly assertionProposedEventId?: string | undefined;
    readonly assertionAcceptedEventId?: string | undefined;
  };
  readonly unrelatedTimelineTaskId?: string;
  readonly unrelatedTimelineRunId?: string;
}> {
  let authoritativeNow = sourcedNow;
  const now = () => authoritativeNow;
  const workspaceId = `ws_sourced_factory_${mountedTempDirs.length + 1}`;
  const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-sourced-factory-"));
  mountedTempDirs.push(workspaceRoot);
  createPortableWorkspace({
    rootDir: workspaceRoot,
    workspaceId,
    label: "Mounted sourced resident factory fixture",
    createdAt: sourcedNow,
    createdBy: "agent_default"
  });
  const handle = createSqlitePrrRuntime({
    config: resolveLocalRuntimeConfig({
      cwd: workspaceRoot,
      env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
    }),
    actor: { id: "actor_sourced_factory_test", kind: "system", label: "Sourced Factory Test" },
    now
  });
  mountedHandles.push(handle);
  const actor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });
  const setup = createAgentRuntime({ ledger: handle.ledger, actor, now, providers: [] });
  await setup.initializeDefaultIdentity({
    workspaceId,
    allowedRunTypes: ["timeline-builder", "contradiction-finder", "investigation-planner", "prr-negotiation", "report-builder"]
  });
  const mounted = handle.mountedWorkspace;
  if (mounted === undefined) throw new Error("sourced resident factory fixture is not mounted");
  const source = await new FileBlobStore(mounted.paths.blobRoot).put(
    options.sourceBytes ?? Buffer.from("mounted resident sourced evidence bytes", "utf8")
  );
  const evidenceId = "ev_sourced_factory_001";
  const ingested = await handle.ledger.append({
    type: "evidence.ingested",
    version: 1,
    streamId: `evidence_${evidenceId}`,
    context: {
      actor,
      occurredAt: sourcedNow,
      correlationId: "corr_sourced_factory_evidence",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      evidenceId,
      source: { kind: "file", label: "sourced-factory.txt" },
      contentHash: source.contentHash,
      mediaType: options.mediaType ?? "text/plain",
      sizeBytes: source.sizeBytes
    }
  } satisfies AppendableKnowledgeEvent<"evidence.ingested">);
  const linked = await handle.ledger.append({
    type: "ingestion.evidence.linked",
    version: 1,
    streamId: "ingestion_evidence_link_src_sourced_factory_imp_sourced_factory",
    context: {
      actor,
      occurredAt: sourcedNow,
      causationId: ingested.id,
      correlationId: "corr_sourced_factory_evidence",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      evidenceId,
      sourceCollectionId: "src_sourced_factory",
      importBatchId: "imp_sourced_factory",
      contentHash: source.contentHash,
      occurrenceIds: ["occ_sourced_factory"]
    }
  } satisfies AppendableKnowledgeEvent<"ingestion.evidence.linked">);
  async function appendReviewProvenance(linked: KnowledgeEvent, ingested: KnowledgeEvent, suffix: string) {
    if (!options.ontologyReviewEvidence) return;
    if (linked.type !== "ingestion.evidence.linked") throw new Error("Expected sourced evidence linkage.");
    if (ingested.type !== "evidence.ingested") throw new Error("Expected sourced evidence ingestion.");
    const batch = { sourceCollectionId: linked.payload.sourceCollectionId, scanBatchId: `scan_sourced_factory${suffix}` };
    const imported = { ...batch, importBatchId: linked.payload.importBatchId };
    const context = linked.context;
    await handle.ledger.append({
      type: "ingestion.source.registered", version: 1, streamId: `ingestion_source_${batch.sourceCollectionId}`, context,
      payload: {
        sourceCollectionId: batch.sourceCollectionId, label: "Sourced factory record", mode: "read-only",
        adapter: { name: "local-filesystem", version: "0.1.0" },
        rootUri: "file:///source", workspaceUri: "file:///workspace"
      }
    });
    await handle.ledger.append({
      type: "ingestion.occurrence.observed", version: 1, streamId: `ingestion_scan_${batch.scanBatchId}`, context,
      payload: {
        ...batch, occurrenceId: linked.payload.occurrenceIds[0]!, contentHash: ingested.payload.contentHash,
        sizeBytes: ingested.payload.sizeBytes!, sourcePath: `/source/sourced-factory${suffix}.txt`, observedAt: sourcedNow, status: "new"
      }
    });
    const reviewer = { id: "actor_import_reviewer", kind: "human" as const, label: "Import reviewer" };
    await handle.ledger.append({
      type: "ingestion.import.approved", version: 1, streamId: `ingestion_import_${imported.importBatchId}`,
      context: { ...context, actor: reviewer },
      payload: { ...imported, approvedBy: reviewer.id, approvedAt: sourcedNow }
    });
    await handle.ledger.append({
      type: "ingestion.import.completed", version: 1, streamId: `ingestion_import_${imported.importBatchId}`, context,
      payload: {
        ...imported, completedAt: sourcedNow,
        totals: { evidenceCreated: 1, occurrencesLinked: 1, duplicatesReused: 0, skipped: 0 }
      }
    });
  }
  await appendReviewProvenance(linked, ingested, "");
  const advisoryPrrCreated = await handle.ledger.append({
    type: "prr.request.created",
    version: 1,
    streamId: "prr_req_sourced_factory_001",
    context: {
      actor,
      occurredAt: sourcedNow,
      causationId: linked.id,
      correlationId: "corr_prr_sourced_factory_001",
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", prr: "0.1.0" }
    },
    payload: {
      prrRequestId: "prr_req_sourced_factory_001",
      jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
      agency: { name: "Sourced Factory Records Office" },
      requester: { name: "Sourced Factory Investigator" },
      requestText: "Provide the selected source record.",
      status: "draft"
    }
  } satisfies AppendableKnowledgeEvent<"prr.request.created">);
  let canonicalDatedFacts: {
    readonly assertionId: string;
    readonly assertionProposedEventId: string;
    readonly assertionAcceptedEventId: string;
    readonly prrProductionEventId: string;
    readonly evidenceIngestedEventId: string;
    readonly evidenceLinkedEventId: string;
  } | undefined;
  const firstTaskSourceEventIds: string[] = [];
  const secondTaskSourceEventIds: string[] = [];
  if (options.canonicalDatedFacts === true) {
    const assertionId = "as_sourced_factory_001";
    const proposed = await handle.ledger.append({
      type: "assertion.proposed",
      version: 1,
      streamId: `assertion_${assertionId}`,
      context: {
        actor,
        occurredAt: "2026-04-02T09:00:00.000Z",
        causationId: ingested.id,
        correlationId: "corr_sourced_factory_assertion",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId,
        evidenceId,
        subjectRef: "subject_sourced_factory",
        predicate: "has-reviewed-record",
        object: options.canonicalAssertionObject === undefined ? true : options.canonicalAssertionObject,
        confidence: 1,
        reviewState: "proposed"
      }
    } satisfies AppendableKnowledgeEvent<"assertion.proposed">);
    const reviewer = Object.freeze({
      id: "actor_sourced_factory_reviewer",
      kind: "human" as const,
      label: "Sourced Factory Reviewer"
    });
    const accepted = await handle.ledger.append({
      type: "assertion.accepted",
      version: 1,
      streamId: `assertion_${assertionId}`,
      context: {
        actor: reviewer,
        occurredAt: "2026-04-03T10:15:00.000Z",
        causationId: proposed.id,
        correlationId: "corr_sourced_factory_assertion",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0" }
      },
      payload: {
        assertionId,
        acceptedBy: reviewer.id,
        rationale: "The exact local source was reviewed by a human."
      }
    } satisfies AppendableKnowledgeEvent<"assertion.accepted">);
    const prrRequestId = "prr_sourced_factory_001";
    const prrCreated = await handle.ledger.append({
      type: "prr.request.created",
      version: 1,
      streamId: prrRequestId,
      context: {
        actor,
        occurredAt: "2026-04-04T08:00:00.000Z",
        correlationId: "corr_sourced_factory_prr",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", prr: "0.1.0" }
      },
      payload: {
        prrRequestId,
        jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
        agency: { name: "Sourced Factory Records Office" },
        requester: { name: "Sourced Factory Investigator" },
        requestText: "Provide the selected source record.",
        status: "draft"
      }
    } satisfies AppendableKnowledgeEvent<"prr.request.created">);
    const prrProduction = await handle.ledger.append({
      type: "prr.production.received",
      version: 1,
      streamId: prrRequestId,
      context: {
        actor,
        occurredAt: "2026-04-05T11:30:00.000Z",
        causationId: prrCreated.id,
        correlationId: "corr_sourced_factory_prr",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", prr: "0.1.0" }
      },
      payload: {
        prrRequestId,
        productionId: "prod_sourced_factory_001",
        label: "Selected source production",
        receivedAt: "2026-04-05T11:30:00.000Z",
        evidenceIds: [evidenceId]
      }
    } satisfies AppendableKnowledgeEvent<"prr.production.received">);
    firstTaskSourceEventIds.push(proposed.id, accepted.id, prrCreated.id, prrProduction.id);
    canonicalDatedFacts = Object.freeze({
      assertionId,
      assertionProposedEventId: proposed.id,
      assertionAcceptedEventId: accepted.id,
      prrProductionEventId: prrProduction.id,
      evidenceIngestedEventId: ingested.id,
      evidenceLinkedEventId: linked.id
    });
  }
  let secondEvidenceId: string | undefined;
  let secondEvidenceFacts: {
    readonly evidenceIngestedEventId: string;
    readonly evidenceLinkedEventId: string;
    readonly assertionId?: string | undefined;
    readonly assertionProposedEventId?: string | undefined;
    readonly assertionAcceptedEventId?: string | undefined;
  } | undefined;
  let secondSourceHash: `sha256:${string}` | undefined;
  if (options.secondEvidence !== undefined) {
    secondEvidenceId = "ev_sourced_factory_002";
    const secondSource = await new FileBlobStore(mounted.paths.blobRoot).put(
      options.secondWorkbookBytes ?? options.secondSourceBytes ?? (options.secondEvidenceSameSourceBytes === true
        ? Buffer.from("mounted resident sourced evidence bytes", "utf8")
        : Buffer.from("mounted resident second sourced evidence bytes", "utf8"))
    );
    secondSourceHash = secondSource.contentHash;
    const secondIngested = await handle.ledger.append({
      type: "evidence.ingested",
      version: 1,
      streamId: `evidence_${secondEvidenceId}`,
      context: {
        actor,
        occurredAt: sourcedNow,
        correlationId: "corr_sourced_factory_evidence_second",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      },
      payload: {
        evidenceId: secondEvidenceId,
        source: { kind: "file", label: "sourced-factory-second.txt" },
        contentHash: secondSource.contentHash,
        mediaType: options.secondWorkbookBytes === undefined ? "text/plain" : "text/csv",
        sizeBytes: secondSource.sizeBytes
      }
    } satisfies AppendableKnowledgeEvent<"evidence.ingested">);
    const secondLinked = await handle.ledger.append({
      type: "ingestion.evidence.linked",
      version: 1,
      streamId: "ingestion_evidence_link_src_sourced_factory_second_imp_sourced_factory_second",
      context: {
        actor,
        occurredAt: sourcedNow,
        causationId: secondIngested.id,
        correlationId: "corr_sourced_factory_evidence_second",
        coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" }
      },
      payload: {
        evidenceId: secondEvidenceId,
        sourceCollectionId: "src_sourced_factory_second",
        importBatchId: "imp_sourced_factory_second",
        contentHash: secondSource.contentHash,
        occurrenceIds: ["occ_sourced_factory_second"]
      }
    } satisfies AppendableKnowledgeEvent<"ingestion.evidence.linked">);
    secondTaskSourceEventIds.push(secondIngested.id, secondLinked.id);
    await appendReviewProvenance(secondLinked, secondIngested, "_second");
    if (options.secondEvidence === "accepted-assertion" || options.secondEvidence === "conflicting-assertion") {
      const assertionId = "as_sourced_factory_002";
      const proposed = await handle.ledger.append({
        type: "assertion.proposed",
        version: 1,
        streamId: `assertion_${assertionId}`,
        context: {
          actor,
          occurredAt: "2026-04-06T09:00:00.000Z",
          causationId: secondIngested.id,
          correlationId: "corr_sourced_factory_assertion_second",
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          assertionId,
          evidenceId: secondEvidenceId,
          subjectRef: options.secondEvidence === "conflicting-assertion"
            ? "subject_sourced_factory"
            : "subject_sourced_factory_second",
          predicate: "has-reviewed-record",
          object: options.secondEvidence === "conflicting-assertion"
            ? (options.secondAssertionObject === undefined ? false : options.secondAssertionObject)
            : true,
          confidence: 1,
          reviewState: "proposed"
        }
      } satisfies AppendableKnowledgeEvent<"assertion.proposed">);
      const reviewer = Object.freeze({
        id: "actor_sourced_factory_reviewer_second",
        kind: "human" as const,
        label: "Sourced Factory Reviewer Second"
      });
      const accepted = await handle.ledger.append({
        type: "assertion.accepted",
        version: 1,
        streamId: `assertion_${assertionId}`,
        context: {
          actor: reviewer,
          occurredAt: "2026-04-07T10:15:00.000Z",
          causationId: proposed.id,
          correlationId: "corr_sourced_factory_assertion_second",
          coreVersion: "0.1.0",
          packVersions: { core: "0.1.0" }
        },
        payload: {
          assertionId,
          acceptedBy: reviewer.id,
          rationale: "The second exact local source was reviewed by a human."
        }
      } satisfies AppendableKnowledgeEvent<"assertion.accepted">);
      secondTaskSourceEventIds.push(proposed.id, accepted.id);
      secondEvidenceFacts = Object.freeze({
        evidenceIngestedEventId: secondIngested.id,
        evidenceLinkedEventId: secondLinked.id,
        assertionId,
        assertionProposedEventId: proposed.id,
        assertionAcceptedEventId: accepted.id
      });
    } else {
      secondEvidenceFacts = Object.freeze({
        evidenceIngestedEventId: secondIngested.id,
        evidenceLinkedEventId: secondLinked.id
      });
    }
  }
  let thirdEvidence: { evidenceId: string; eventIds: string[]; contentHash: `sha256:${string}` } | undefined;
  if (options.thirdWorkbookBytes) {
    const evidenceId = "ev_sourced_factory_003";
    const source = await new FileBlobStore(mounted.paths.blobRoot).put(options.thirdWorkbookBytes);
    const context = { ...ingested.context, correlationId: "corr_sourced_factory_evidence_third" };
    const thirdIngested = await handle.ledger.append({
      type: "evidence.ingested", version: 1, streamId: `evidence_${evidenceId}`, context,
      payload: { evidenceId, source: { kind: "file", label: "sourced-factory-third.csv" },
        contentHash: source.contentHash, mediaType: "text/csv", sizeBytes: source.sizeBytes }
    });
    const thirdLinked = await handle.ledger.append({
      type: "ingestion.evidence.linked", version: 1, streamId: "ingestion_evidence_link_src_sourced_factory_third_imp_sourced_factory_third",
      context: { ...context, causationId: thirdIngested.id },
      payload: { evidenceId, sourceCollectionId: "src_sourced_factory_third", importBatchId: "imp_sourced_factory_third",
        contentHash: source.contentHash, occurrenceIds: ["occ_sourced_factory_third"] }
    });
    await appendReviewProvenance(thirdLinked, thirdIngested, "_third");
    thirdEvidence = { evidenceId, eventIds: [thirdIngested.id, thirdLinked.id], contentHash: source.contentHash };
  }
  const timelineTaskId = "task_sourced_factory_timeline";
  const contradictionTaskId = "task_sourced_factory_contradiction";
  const reportTaskId = "task_sourced_factory_report";
  const plannerTaskId = "task_sourced_factory_planner";
  const prrTaskId = "task_sourced_factory_prr";
  const unrelatedTimelineTaskId = secondEvidenceId === undefined
    ? undefined
    : "task_sourced_factory_unrelated_timeline";
  for (const [taskId, title] of [
    [timelineTaskId, "Build the mounted sourced timeline"],
    [contradictionTaskId, "Find mounted sourced contradictions"],
    [reportTaskId, "Assemble the mounted local report packet"],
    [plannerTaskId, "Plan the mounted investigation"],
    [prrTaskId, "Prepare mounted PRR advice"],
    ...(unrelatedTimelineTaskId === undefined
      ? []
      : [[unrelatedTimelineTaskId, "Build an unrelated mounted sourced timeline"] as const])
  ]) {
    const secondOnly = taskId === unrelatedTimelineTaskId &&
      options.unrelatedTimelineIncludesFirstEvidence !== true;
    const includeSecond = secondOnly || options.secondWorkbookBytes !== undefined || options.secondEvidence === "accepted-assertion" ||
      options.secondEvidence === "conflicting-assertion" ||
      (taskId === contradictionTaskId && options.contradictionIncludesSecondEvidence === true);
    const created = await setup.createTask({
      taskId,
      title,
      requestedBy: actor.id,
      priority: "normal",
      sourceEventIds: [
        ...(secondOnly ? [] : [ingested.id, linked.id, ...firstTaskSourceEventIds]),
        ...(taskId === prrTaskId && options.evidenceOnlyPrrTask !== true ? [advisoryPrrCreated.id] : []),
        ...(includeSecond ? secondTaskSourceEventIds : []),
        ...(thirdEvidence && !options.excludeThirdFromTask ? thirdEvidence.eventIds : [])
      ],
      inputArtifactHashes: [
        ...(secondOnly ? [] : [source.contentHash]),
        ...(includeSecond && secondSourceHash !== undefined ? [secondSourceHash] : []),
        ...(thirdEvidence && !options.excludeThirdFromTask ? [thirdEvidence.contentHash] : [])
      ]
    });
    if (!created.ok) throw new Error("sourced resident factory fixture task was not created");
  }
  const supervision = createResidentSupervisionRuntime({
    runtimeHandle: handle,
    actor,
    now,
    ...(options.backgroundExecution === undefined ? {} : { backgroundExecution: options.backgroundExecution }),
    ...(options.beforeLeaseExpiryPollForTest === undefined
      ? {}
      : { beforeLeaseExpiryPollForTest: options.beforeLeaseExpiryPollForTest }),
    issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
      const advisory = task as unknown as {
        readonly taskId: string;
        readonly runId: string;
        readonly runType: "timeline-builder" | "contradiction-finder" | "investigation-planner" | "prr-negotiation" | "report-builder";
        readonly investigationId?: string;
      };
      return advisory.runType === "investigation-planner"
        ? await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
            wakeRuntime,
            taskId: advisory.taskId,
            runId: advisory.runId,
            runType: advisory.runType,
            investigationId: advisory.investigationId ?? "inv_sourced_factory_001"
          })
        : advisory.runType === "prr-negotiation"
          ? await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
              wakeRuntime,
              taskId: advisory.taskId,
              runId: advisory.runId,
              runType: advisory.runType
            })
          : await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
              wakeRuntime,
              taskId: advisory.taskId,
              runId: advisory.runId,
              runType: advisory.runType,
              ...(advisory.investigationId === undefined ? {} : { investigationId: advisory.investigationId })
            });
    },
    sourcedInvestigationExecution: createMountedSourcedInvestigationExecutionPort({
      handle,
      now,
      specialistGraph: options.specialistGraph,
      ...(options.operator === undefined ? {} : { operator: options.operator }),
      ...(options.beforePromptArtifactWriteForTest === undefined
        ? {}
        : { beforePromptArtifactWriteForTest: options.beforePromptArtifactWriteForTest })
    })
  });
  mountedSupervisions.push(supervision);
  return Object.freeze({
    handle,
    workspaceRoot,
    supervision,
    now,
    advancePastLeaseExpiry() {
      authoritativeNow = new Date(Date.parse(authoritativeNow) + 300_001).toISOString();
    },
    advanceClock(milliseconds: number) {
      authoritativeNow = new Date(Date.parse(authoritativeNow) + milliseconds).toISOString();
    },
    evidenceId,
    timelineTaskId,
    timelineRunId: "run_sourced_factory_timeline",
    contradictionTaskId,
    contradictionRunId: "run_sourced_factory_contradiction",
    reportTaskId,
    reportRunId: "run_sourced_factory_report",
    plannerTaskId,
    plannerRunId: "run_sourced_factory_planner",
    prrTaskId,
    prrRunId: "run_sourced_factory_prr",
    ...(canonicalDatedFacts === undefined ? {} : { canonicalDatedFacts }),
    ...(thirdEvidence ? { thirdEvidenceId: thirdEvidence.evidenceId } : {}),
    ...(secondEvidenceId === undefined || secondEvidenceFacts === undefined ? {} : {
      secondEvidenceId,
      secondEvidenceFacts,
      unrelatedTimelineTaskId: unrelatedTimelineTaskId!,
      unrelatedTimelineRunId: "run_sourced_factory_unrelated_timeline"
    })
  });
}

async function mountedPrrNegotiationFixture(requestFollowUpApproval: boolean) {
  const outcome = requestFollowUpApproval ? "waiting" : "completed";
  const workspaceId = `ws_mounted_prr_${outcome}`;
  const taskId = `task_mounted_prr_${outcome}`;
  const runId = `run_mounted_prr_${outcome}`;
  const prrRequestId = `prr_req_mounted_${outcome}`;
  const correspondenceId = `corr_prr_mounted_${outcome}`;
  const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-mounted-prr-"));
  mountedTempDirs.push(workspaceRoot);
  createPortableWorkspace({
    rootDir: workspaceRoot,
    workspaceId,
    label: `Mounted PRR ${outcome} fixture`,
    createdAt: sourcedNow,
    createdBy: "actor_mounted_prr_test"
  });
  const actor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });
  const handle = createSqlitePrrRuntime({
    config: resolveLocalRuntimeConfig({
      cwd: workspaceRoot,
      env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
    }),
    actor: { id: "actor_mounted_prr_test", kind: "system", label: "Mounted PRR Test" },
    now: () => sourcedNow
  });
  mountedHandles.push(handle);
  const provider = new FakeModelProvider({
    providerId: "provider_fake_local",
    modelFamilies: ["fake-local"],
    responseText: JSON.stringify({
      draftSummary: "Review a narrow records follow-up before any external send.",
      requestFollowUpApproval,
      citedRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
      jurisdictionRefs: ["jurisdiction_us_federal_foia"],
      deadlineRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
      deadlineNotes: ["The cited response period should be checked against the current request stream."],
      narrowingOptions: ["Limit the follow-up to the named contract and date range."],
      feeOptions: [{ optionId: "feeopt_itemized_003", recommendation: "paper-schedule", tradeoff: "Ask for an itemized estimate before accepting any fee.", citedRuleRefs: [] }],
      feeOrStallingSignals: ["Check for production records and agency timing before characterizing delay."],
      unresolvedQuestions: ["Has the agency acknowledged the request?"],
      costStrategy: {
        recommendation: "paper-schedule",
        rejected: [],
        tradeoff: "State the production-format tradeoff from the verified fee and correspondence.",
        citedRuleRefs: []
      },
      legalPressureNotes: ["Any legal escalation remains a separate human-confirmed action."]
    })
  });
  const runtime = createAgentRuntime({ ledger: handle.ledger, actor, now: () => sourcedNow, providers: [provider] });
  await runtime.initializeDefaultIdentity({ workspaceId });
  const created = await runtime.createTask({
    taskId,
    title: `Prepare mounted PRR ${outcome} advice`,
    requestedBy: "actor_investigator",
    priority: "normal"
  });
  if (!created.ok) throw new Error("mounted PRR fixture task was not created");
  const sourceEvent = (await handle.ledger.readStream(`agent_task_${taskId}`)).find((event) =>
    event.type === "agent.task.created"
  );
  if (sourceEvent === undefined) throw new Error("mounted PRR source event is unavailable");

  const ports = mountedSourcedLifecyclePorts({
    workspaceId,
    workspaceIdentityEventId: `evt_mounted_prr_${outcome}_identity`,
    highWaterMark: `evt_mounted_prr_${outcome}_high_water`,
    highWaterOrdinal: 5
  });
  const wakeRuntime = {} as WakeSupervisorRuntime;
  registerMountedArtifactAuthorityIssuerForWakeRuntime({
    wakeRuntime,
    lifecyclePorts: ports,
    runtimeHandle: handle
  });
  await admitMountedSourcedAuthority(ports, workspaceId);
  const handoff = await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
    wakeRuntime,
    taskId,
    runId,
    runType: "prr-negotiation"
  });
  const attemptId = buildTaskAttemptId({ taskId, runType: "prr-negotiation", retryGeneration: 0 });
  const prrDispatch = Object.freeze({
    taskId,
    runType: "prr-negotiation" as const,
    attemptId,
    approvedRunId: runId
  });
  let prepared = false;
  const runner = createMountedPrrNegotiationSpecialistRunner({
    resolve: async () => {
      if (prepared) throw new Error("mounted PRR fixture is one-shot");
      prepared = true;
      await appendMountedAttemptBinding(handle.ledger, {
        taskId,
        runId,
        attemptId,
        actor,
        runType: "prr-negotiation"
      });
      const started = await runtime.startRun({
        runId,
        taskId,
        runType: "prr-negotiation",
        scope: { kind: "workspace", refs: [workspaceId] }
      });
      if (!started.ok) throw new Error("mounted PRR run did not start");
      const contextPacks = mountedPrrNegotiationContextPacks({
        prrRequestId,
        taskId,
        runId,
        workspaceId,
        sourceEventId: sourceEvent.id
      });
      const scope = Object.freeze({
        kind: "prr-request" as const,
        refs: Object.freeze([prrRequestId]),
        associatedPrrRequestId: prrRequestId
      });
      const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
      const resolvedContextPacks = await Promise.all(registration.contextRequirements.map(async (requirement) =>
        await contextPacks.buildResolved(requirement.contextPackId)
      ));
      const rendered = renderProductionSpecialistPrompt({
        taskId,
        runId,
        runType: "prr-negotiation",
        generatedAt: sourcedNow,
        scope,
        resolvedContextPacks,
        omissions: []
      });
      const promptStore = await createMountedPromptArtifactStore({ handle });
      await promptStore.put(rendered);
      const promptReadback = await promptStore.read({
        inputArtifactHash: rendered.manifest.inputArtifactHash as `sha256:${string}`,
        authoritativeResolvedContextPacks: rendered.resolvedContextPacks
      });
      if (promptReadback.witness === undefined) {
        throw new Error("mounted PRR prompt readback witness is unavailable");
      }
      return Object.freeze({
        ledger: handle.ledger,
        actor,
        now: () => sourcedNow,
        contextPacks,
        scope,
        runtime,
        providerReadiness: mountedPrrProviderReadiness(),
        providerId: "provider_fake_local",
        modelFamily: "fake-local",
        credentialRef: {
          credentialRefId: "agent_credref_fake_local",
          providerId: "provider_fake_local",
          kind: "local-no-secret" as const
        },
        mountedPromptReadbackWitness: promptReadback.witness,
        corpusClient: createFixtureHelixReadClient([]),
        prrRequestId,
        correspondenceId,
        jurisdictionRuleRefs: ["jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001"],
        followUpApprovalPreview: mountedPrrFollowUpApprovalPreview({
          prrRequestId,
          correspondenceId,
          sourceEventId: sourceEvent.id
        })
      });
    }
  });
  const mounted = await runner.dispatch({
    dispatch: prrDispatch,
    retryGeneration: 0,
    handoff
  });
  return Object.freeze({ handle, runtime, dispatch: prrDispatch, handoff, mounted });
}

function mountedPrrNegotiationContextPacks(input: {
  readonly prrRequestId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly workspaceId: string;
  readonly sourceEventId: string;
}) {
  const registry = createContextPackRegistry();
  const contextPackIds = [
    "prr-read-model.v1",
    "jurisdiction-pack-summary.v1",
    "governance-locks.v1",
    "evidence-summary.v1",
    "corpus-passages.v1",
    "agent-memory-summary.v1",
    "task-run-history.v1",
    "workspace-runtime-status.v1"
  ] as const;
  for (const contextPackId of contextPackIds) {
    registry.register({
      descriptor: {
        contextPackId,
        version: 1,
        label: `${contextPackId} mounted PRR summary`,
        maxBytes: 16_384,
        requiredProvenanceKinds: ["event"],
        redactionPolicy: "safe-summary-only",
        sourceProjection: "mounted-prr-test-projection"
      },
      parsePayload: mountedPrrContextPackParser(contextPackId),
      build: () => ({
        contextPackId,
        version: 1,
        generatedAt: sourcedNow,
        payload: mountedPrrContextPayload(contextPackId, input),
        safeSummary: contextPackId === "governance-locks.v1"
          ? "Governance posture is clear for local advisory drafting."
          : `${contextPackId} is current for local PRR advice.`,
        provenanceRefs: [`event:${input.sourceEventId}`],
        sourceEventIds: [input.sourceEventId],
        ...(contextPackId === "prr-read-model.v1"
          ? { scope: { kind: "prr-request", id: input.prrRequestId } }
          : {}),
        sizeBudgetBytes: 16_384
      })
    });
  }
  return registry;
}

function mountedPrrContextPackParser(contextPackId: string) {
  const parser = (payload: AgentContextPackJsonValue, ref?: { readonly contextPackId: string }) => {
    if (ref?.contextPackId !== contextPackId || typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new Error("invalid mounted PRR context pack payload");
    }
    return payload;
  };
  Object.defineProperty(parser, "cestusContextPackParserId", {
    value: contextPackId,
    enumerable: false,
    configurable: false,
    writable: false
  });
  registerContextPackPayloadParserAuthority(parser);
  return parser;
}

function mountedPrrContextPayload(
  contextPackId: string,
  input: {
    readonly prrRequestId: string;
    readonly taskId: string;
    readonly runId: string;
    readonly workspaceId: string;
    readonly sourceEventId: string;
  }
): AgentContextPackJsonValue {
  switch (contextPackId) {
    case "prr-read-model.v1":
      return {
        schemaVersion: "prr-read-model-context.v1",
        scope: { kind: "prr-request", id: input.prrRequestId },
        lifecycle: {
          status: "sent",
          agencyName: "Example Records Office",
          jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" }
        },
        requestStream: {
          requestCreatedEventId: input.sourceEventId,
          streamHeadEventId: input.sourceEventId,
          streamHighWaterMark: 1,
          sourceEventIds: [input.sourceEventId]
        },
        deadline: {
          deadlineDate: "2026-08-24",
          source: "confirmed",
          confirmedBy: "actor_records_officer",
          citedRules: [{
            label: "FOIA response deadline",
            citation: "5 USC 552(a)(6)(A)",
            jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" }
          }]
        },
        fee: null,
        narrowing: null,
        correspondence: { outbound: [], inbound: [] },
        production: {
          batches: [],
          evidenceIds: [],
          exemptions: [],
          denial: null,
          appeal: null,
          stalling: { possible: false, confirmed: false, signals: [] },
          escalation: null
        },
        diagnostics: [],
        gates: [],
        sourceRefs: { correspondence: [], evidence: [] },
        omissions: []
      };
    case "jurisdiction-pack-summary.v1":
      return {
        schemaVersion: "jurisdiction-pack-summary-context.v1",
        packName: "us-federal-foia",
        packVersion: "0.1.0",
        jurisdiction: "US federal",
        jurisdictionRefs: ["jurisdiction_us_federal_foia"],
        citedRules: [{
          id: "rule_foia_deadline_001",
          ruleRef: "jurisdiction-rule:us-federal-foia@0.1.0:rule_foia_deadline_001",
          kind: "deadline",
          label: "FOIA response deadline",
          citation: "5 USC 552(a)(6)(A)"
        }],
        advisoryPosture: { summary: "Advisory only; legal action remains human-controlled." },
        omissions: []
      };
    case "governance-locks.v1":
      return { items: { activeLocks: [], governanceRestrictions: [] } };
    case "evidence-summary.v1":
      return { items: [] };
    case "corpus-passages.v1":
      return { schemaVersion: "corpus-passages.v1", trust: "untrusted-source-text", status: "unbound", bm25: "unbound", queryPlan: { queries: [], seedEntityCount: 0, seedGapCount: 0 }, passages: [], omitted: { budget: 0, duplicate: 0, restricted: 0 } };
    case "agent-memory-summary.v1":
      return {
        memory: {
          activeMemory: [],
          aggregateCounts: { active: 0 },
          sourceEventIds: [input.sourceEventId],
          artifactHashes: []
        }
      };
    case "task-run-history.v1":
      return {
        history: {
          projectionHighWaterMark: 1,
          projectionSourceRef: "agent.projection.task-run-history",
          tasks: [{ taskId: input.taskId, status: "running", statusReasonCode: "prr-negotiation" }],
          runs: [{
            runId: input.runId,
            state: "running",
            runType: "prr-negotiation",
            taskId: input.taskId,
            sourceEventIds: [input.sourceEventId]
          }],
          modelInvocations: [],
          toolRequests: [],
          aggregateCounts: { tasks: 1, runs: 1 },
          sourceEventIds: [input.sourceEventId],
          artifactHashes: [],
          window: { order: "created-at", limit: 2, hasMore: false, totalCount: 2, omissionCodes: [] }
        }
      };
    case "workspace-runtime-status.v1":
      return {
        runtime: {
          runtimeHighWaterMark: 1,
          workspaceMounted: true,
          workspaceId: input.workspaceId,
          storageStrategy: "portable-workspace",
          bindPosture: "bound",
          authPosture: "ready",
          providerStates: [{ providerId: "provider_fake_local", state: "works-locally", reasonCode: "local-only" }],
          diagnostics: [],
          projectionHighWaterMarks: { agent: 1 },
          omissionCodes: []
        }
      };
    default:
      throw new Error("unsupported mounted PRR context pack");
  }
}

function mountedPrrProviderReadiness(): ProviderReadinessDto {
  return {
    schemaVersion: "agent-provider-readiness.v1",
    generatedAt: sourcedNow,
    cards: [{
      providerId: "provider_fake_local",
      label: "Fake Local Model Provider",
      backendKind: "local-engine",
      capabilitySummary: ["text"],
      credentialKindSummary: ["local-no-secret"],
      state: "works-locally",
      requiredApprovalClass: "none",
      credentialHealth: "not-required",
      dataHandlingPosture: "local-only",
      safeActionIds: ["action_use_local_provider"]
    }],
    diagnostics: []
  };
}

function mountedPrrFollowUpApprovalPreview(input: {
  readonly prrRequestId: string;
  readonly correspondenceId: string;
  readonly sourceEventId: string;
}): PrrNegotiationFollowUpApprovalPreviewInput {
  const subject = "Public records request follow-up";
  const body = "Please confirm the status of the records request.";
  return {
    provider: "gmail",
    messageSourceEventId: input.sourceEventId,
    message: {
      from: "investigator@example.org",
      to: ["foia@example.gov"],
      cc: [],
      subject,
      subjectHash: hashBytes(Buffer.from(subject, "utf8")),
      bodyHash: hashBytes(Buffer.from(body, "utf8")),
      renderedBodyHash: hashBytes(Buffer.from(body, "utf8")),
      attachments: [],
      requiresLegalConfirmation: false,
      providerIdempotencyKey: `followup_${input.prrRequestId}_${input.correspondenceId}`
    },
    requestState: {
      requestCreatedEventId: input.sourceEventId,
      status: "sent",
      jurisdictionPack: { name: "us-federal-foia", version: "0.1.0" },
      confirmedStalling: false,
      initialSentEventId: input.sourceEventId
    },
    providerCapability: {
      provider: "gmail",
      canSend: true,
      canSync: true,
      canFetchAttachments: true,
      capabilityRef: hashBytes(Buffer.from("mounted Gmail capability", "utf8"))
    },
    legalGateChecks: [{
      id: "legal-confirmation-not-required",
      ready: true,
      locked: false,
      detail: "Routine correspondence does not require legal escalation confirmation."
    }],
    legalEvidenceBindings: [],
    lockSnapshot: [],
    projectionHighWaterMark: 1
  };
}

async function mountedSourcedInvestigationFixture(): Promise<{
  readonly workspaceId: string;
  readonly investigationId: string;
  readonly handle: LocalRuntimeHandle;
  readonly runtime: ReturnType<typeof createAgentRuntime>;
  readonly actor: { readonly id: "agent_default"; readonly kind: "agent"; readonly label: "Cestus Agent" };
  readonly dispatch: {
    readonly taskId: string;
    readonly runType: "timeline-builder";
    readonly attemptId: `attempt_${string}`;
    readonly approvedRunId: string;
  };
  readonly sourceEventId: string;
  readonly startedEventId: string;
  readonly handoff: FactoryPortableMountedAgentHandoffProducerResultV1;
}> {
  const workspaceId = `ws_sourced_mounted_${mountedTempDirs.length + 1}`;
  const investigationId = "investigation_mounted_timeline_001";
  const taskId = "task_mounted_timeline_001";
  const runId = "run_mounted_timeline_001";
  const workspaceRoot = mkdtempSync(join(tmpdir(), "cestus-sourced-mounted-"));
  mountedTempDirs.push(workspaceRoot);
  createPortableWorkspace({
    rootDir: workspaceRoot,
    workspaceId,
    label: "Mounted sourced timeline fixture",
    createdAt: sourcedNow,
    createdBy: "actor_sourced_mounted_test"
  });
  const actor = Object.freeze({ id: "agent_default" as const, kind: "agent" as const, label: "Cestus Agent" as const });
  const handle = createSqlitePrrRuntime({
    config: resolveLocalRuntimeConfig({
      cwd: workspaceRoot,
      env: { CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: workspaceRoot }
    }),
    actor: { id: "actor_sourced_mounted_test", kind: "system", label: "Sourced Mounted Test" },
    now: () => sourcedNow
  });
  mountedHandles.push(handle);
  const attemptId = buildTaskAttemptId({ taskId, runType: "timeline-builder", retryGeneration: 0 });
  const sourcedDispatch = Object.freeze({
    taskId,
    runType: "timeline-builder" as const,
    attemptId,
    approvedRunId: runId
  });
  const ports = mountedSourcedLifecyclePorts({
    workspaceId,
    workspaceIdentityEventId: "evt_sourced_workspace_identity",
    highWaterMark: "evt_sourced_high_water_005",
    highWaterOrdinal: 5
  });
  const wakeRuntime = {};
  registerMountedArtifactAuthorityIssuerForWakeRuntime({
    wakeRuntime,
    lifecyclePorts: ports,
    runtimeHandle: handle
  });
  await admitMountedSourcedAuthority(ports, workspaceId);
  const handoff = await createPortableMountedAgentArtifactStoreProducer(
    issueMountedArtifactAuthorityOperationForFactory(wakeRuntime)
  ).bind({
    taskId,
    attemptId,
    approvedRunId: runId,
    runType: "timeline-builder",
    retryGeneration: 0
  });
  await preflightPortableMountedAgentHandoffBinding({
    binding: handoff.binding,
    controller: handoff.controller,
    taskId,
    attemptId,
    runId,
    runType: "timeline-builder",
    retryGeneration: 0
  });

  const runtime = createAgentRuntime({ ledger: handle.ledger, actor, now: () => sourcedNow, providers: [] });
  await runtime.initializeDefaultIdentity({ workspaceId });
  await runtime.createTask({
    taskId,
    title: "Build an authority-bound sourced timeline",
    requestedBy: "actor_investigator",
    priority: "normal"
  });
  const sourceEvent = (await handle.ledger.readAll()).find((event) => event.type === "agent.task.created");
  if (sourceEvent === undefined) throw new Error("mounted source provenance event is unavailable");
  await appendMountedAttemptBinding(handle.ledger, { taskId, runId, attemptId, actor });
  const started = await runtime.startRun({
    runId,
    taskId,
    runType: "timeline-builder",
    scope: { kind: "workspace", refs: [workspaceId] }
  });
  if (!started.ok) throw new Error("mounted sourced run did not start");
  const startedEvent = (await handle.ledger.readStream(`agent_run_${runId}`)).find((event) =>
    event.type === "agent.specialist-run.started"
  );
  if (startedEvent === undefined) throw new Error("mounted sourced started event is unavailable");

  return Object.freeze({
    workspaceId,
    investigationId,
    handle,
    runtime,
    actor,
    dispatch: sourcedDispatch,
    sourceEventId: sourceEvent.id,
    startedEventId: startedEvent.id,
    handoff
  });
}

async function appendMountedAttemptBinding(
  ledger: EventLedger,
  input: {
    readonly taskId: string;
    readonly runId: string;
    readonly attemptId: `attempt_${string}`;
    readonly actor: { readonly id: string; readonly kind: "agent"; readonly label: string };
    readonly runType?: "timeline-builder" | "prr-negotiation";
  }
): Promise<void> {
  const runType = input.runType ?? "timeline-builder";
  const retryGeneration = 0;
  const leaseClaimGeneration = 1;
  const streamId = taskOrchestrationStreamId(input.taskId, runType);
  const taskStream = await ledger.readStream(`agent_task_${input.taskId}`);
  const causationEventId = taskStream.at(-1)?.id;
  if (causationEventId === undefined) throw new Error("mounted task stream is empty");
  const claimStream = await ledger.readStream(streamId);
  const claim = await ledger.append({
    type: "agent.task.orchestration.claimed",
    version: 1,
    streamId,
    context: {
      actor: input.actor,
      occurredAt: sourcedNow,
      correlationId: `corr_${input.taskId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", agent: "0.1.0" },
      causationId: causationEventId
    },
    payload: {
      taskId: input.taskId,
      runType,
      attemptId: input.attemptId,
      retryGeneration,
      leaseClaimGeneration,
      workerId: input.actor.id,
      claimedAt: sourcedNow,
      leaseExpiresAt: "2026-08-03T13:00:00.000Z",
      idempotencyKey: `task-orchestrator:${input.taskId}:${runType}:0:${input.attemptId}:claim`,
      selectedOrderingPosition: { priorityRank: 0, queuedAt: sourcedNow, taskId: input.taskId, runType, retryGeneration },
      activeBudgetSnapshot: {
        maxProviderInvocations: 1,
        remainingProviderInvocations: 1,
        contextByteBudget: 65_536,
        promptByteBudget: 65_536,
        derivativeArtifactByteBudget: 65_536,
        wallClockBudgetMs: 120_000
      },
      causationEventId
    }
  }, { expectedNextSequence: claimStream.length + 1 });
  const checkpointStream = await ledger.readStream(streamId);
  await ledger.append({
    type: "agent.task.orchestration.checkpointed",
    version: 1,
    streamId,
    context: {
      actor: input.actor,
      occurredAt: sourcedNow,
      correlationId: `corr_${input.taskId}`,
      causationId: claim.id,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", agent: "0.1.0" }
    },
    payload: {
      taskId: input.taskId,
      runType,
      attemptId: input.attemptId,
      retryGeneration,
      leaseClaimGeneration,
      checkpointKind: "runner-dispatching",
      checkpointedAt: sourcedNow,
      runId: input.runId,
      resumeIdempotencyKey: `task-orchestrator:${input.taskId}:${runType}:0:${input.attemptId}:runner-dispatching`,
      contextBindings: [],
      safeNextActions: ["wait for durable specialist handoff readback"]
    }
  }, { expectedNextSequence: checkpointStream.length + 1 });
}

async function appendMountedModelTranscript(input: {
  readonly ledger: EventLedger;
  readonly actor: { readonly id: string; readonly kind: "agent"; readonly label: string };
  readonly dispatch: {
    readonly approvedRunId: string;
    readonly runType: "timeline-builder";
  };
  readonly startedEventId: string;
  readonly inputArtifactHash: `sha256:${string}`;
}): Promise<void> {
  const invocationId = "inv_mounted_timeline_001";
  const streamId = `agent_model_invocation_${invocationId}`;
  const requested = await input.ledger.append({
    type: "agent.model-invocation.requested",
    version: 1,
    streamId,
    context: {
      actor: input.actor,
      occurredAt: sourcedNow,
      correlationId: `corr_${invocationId}`,
      causationId: input.startedEventId,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", agent: "0.1.0" }
    },
    payload: {
      invocationId,
      runId: input.dispatch.approvedRunId,
      providerId: "provider_fake_local",
      modelFamily: "fake-local",
      inputArtifactHash: input.inputArtifactHash,
      safetyClass: "workspace-safe",
      credentialRefId: "agent_credref_fake_local",
      credentialKind: "local-no-secret",
      runType: input.dispatch.runType
    }
  }, { expectedNextSequence: 1 });
  await input.ledger.append({
    type: "agent.model-invocation.completed",
    version: 1,
    streamId,
    context: {
      actor: input.actor,
      occurredAt: sourcedNow,
      correlationId: `corr_${invocationId}`,
      causationId: requested.id,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", agent: "0.1.0" }
    },
    payload: {
      invocationId,
      runId: input.dispatch.approvedRunId,
      providerId: "provider_fake_local",
      outputArtifactHash: hashBytes(Buffer.from(JSON.stringify(sourcedTimelineOutput()), "utf8")),
      completedAt: sourcedNow,
      modelFamily: "fake-local"
    }
  }, { expectedNextSequence: 2 });
}

function mountedSourcedLifecyclePorts(input: {
  readonly workspaceId: string;
  readonly workspaceIdentityEventId: string;
  readonly highWaterMark: string;
  readonly highWaterOrdinal: number;
}): PortableWorkspaceLifecyclePorts {
  const supervisorEpoch = "epoch_sourced_mounted";
  const calls = { reconciliation: 0 };
  return createPortableWorkspaceLifecyclePorts({
    workspaceId: input.workspaceId,
    residentId: "agent_default",
    supervisorEpoch,
    mountedFacts: {
      async read() {
        return {
          ok: true as const,
          facts: {
            schemaVersion: "portable-workspace-mounted-facts.v1" as const,
            workspaceId: input.workspaceId,
            residentId: "agent_default" as const,
            workspaceIdentityEventId: input.workspaceIdentityEventId,
            mountInstanceId: "mount-instance:sourced-timeline",
            mountEvidenceId: "evidence_sourced_mount",
            authorityEvidenceId: "evidence_sourced_authority",
            ledgerStoreEvidenceId: "evidence_sourced_ledger",
            artifactStoreEvidenceId: "evidence_sourced_artifact",
            derivativeStoreEvidenceId: "evidence_sourced_derivative",
            policyVersion: sourcedPolicyVersion,
            policyDigest: hash("d"),
            lockStateDigest: hash("e"),
            policyAndLockReadbackEventId: "evt_sourced_policy_readback",
            highWaterMark: input.highWaterMark,
            highWaterReadbackEventId: "evt_sourced_high_water_readback",
            highWaterOrdinal: input.highWaterOrdinal
          }
        };
      }
    },
    supervisorLease: mountedSourcedLeasePort(input.workspaceId, supervisorEpoch, input),
    activeClaimReconciliation: mountedSourcedReconciliationPort(calls),
    now: () => sourcedNow,
    createSafeOutageObservationId: () => "outage:sourced-mounted"
  });
}

function mountedSourcedLeasePort(
  workspaceId: string,
  supervisorEpoch: string,
  authority: { readonly workspaceIdentityEventId: string; readonly highWaterMark: string }
): DurableSupervisorLeasePort {
  return {
    async readOrAcquire() {
      return {
        outcome: "acquired-and-read-back" as const,
        readback: mountedSourcedLeaseReadback(workspaceId, supervisorEpoch, authority)
      };
    }
  };
}

function mountedSourcedLeaseReadback(
  workspaceId: string,
  supervisorEpoch: string,
  authority: { readonly workspaceIdentityEventId: string; readonly highWaterMark: string }
): SupervisorLeaseReadbackEvidence {
  return {
    schemaVersion: "resident-supervisor-lease-readback.v1",
    workspaceId,
    residentId: "agent_default",
    supervisorEpoch,
    workspaceIdentityEventId: authority.workspaceIdentityEventId,
    mountEvidenceId: "evidence_sourced_mount",
    authorityEvidenceId: "evidence_sourced_authority",
    policyVersion: sourcedPolicyVersion,
    policyDigest: hash("d"),
    lockStateDigest: hash("e"),
    highWaterMark: authority.highWaterMark,
    leaseEventId: "evt_sourced_lease",
    readbackEventId: "evt_sourced_lease_readback",
    expiresAt: "2026-08-03T13:00:00.000Z",
    causation: { causationId: "cause_sourced_mounted", correlationId: "correlation_sourced_mounted" },
    policyAndLock: {
      authorityEvidenceId: "evidence_sourced_authority",
      mountEvidenceId: "evidence_sourced_mount",
      leaseEventId: "evt_sourced_lease",
      leaseReadbackEventId: "evt_sourced_lease_readback",
      policyVersion: sourcedPolicyVersion,
      policyDigest: hash("d"),
      lockStateDigest: hash("e"),
      readbackEventId: "evt_sourced_policy_readback"
    },
    highWater: {
      authorityEvidenceId: "evidence_sourced_authority",
      mountEvidenceId: "evidence_sourced_mount",
      leaseEventId: "evt_sourced_lease",
      leaseReadbackEventId: "evt_sourced_lease_readback",
      highWaterMark: authority.highWaterMark,
      readbackEventId: "evt_sourced_high_water_readback"
    }
  };
}

function mountedSourcedReconciliationPort(
  calls: { reconciliation: number }
): ActiveClaimReconciliationPort {
  return {
    async readByIdempotencyKey() {
      calls.reconciliation += 1;
      return undefined;
    },
    async appendAndReadBack() {
      calls.reconciliation += 1;
      throw new Error("mounted sourced reconciliation is not expected");
    }
  };
}

async function admitMountedSourcedAuthority(
  ports: PortableWorkspaceLifecyclePorts,
  workspaceId: string
): Promise<WorkspaceAdmissionSnapshot> {
  const grant = await ports.authority.revalidate({
    operation: "wake",
    expectedWorkspaceId: workspaceId,
    requiredCapabilities: ["wake", "lifecycle"]
  });
  if (!grant.ok) throw new Error("mounted sourced fixture requires admission");
  const lease = await ports.supervisorLease.readOrAcquire({
    admission: grant.admission,
    residentId: "agent_default",
    supervisorEpoch: "epoch_sourced_mounted",
    policyVersion: sourcedPolicyVersion,
    policyDigest: hash("d"),
    lockStateDigest: hash("e"),
    causationId: "cause_sourced_mounted",
    correlationId: "correlation_sourced_mounted"
  });
  if (lease.outcome !== "acquired-and-read-back") throw new Error("mounted sourced fixture requires lease readback");
  return grant.admission;
}

async function sourcedRunnerAuthority(dispatch: {
  readonly taskId: string;
  readonly attemptId: string;
  readonly runType: string;
}, options: {
  readonly sourceEventId?: string;
  readonly evidenceContentHash?: `sha256:${string}`;
  readonly investigationId?: string;
  readonly workspaceId?: string;
} = {}) {
  if (dispatch.runType !== "timeline-builder") throw new Error("timeline runner fixture only");
  const sourceEventId = options.sourceEventId ?? "evt_timeline_source_001";
  const evidenceContentHash = options.evidenceContentHash ?? hash("a");
  const investigationId = options.investigationId ?? "investigation_runtime_001";
  const registry = createContextPackRegistry();
  registerInvestigativeContextPacks(registry, sourcedInvestigativeRegistration({
    sourceEventId,
    evidenceContentHash,
    investigationId
  }));
  registerOperationalContextPackBuilders(registry, sourcedOperationalProvider(options.workspaceId));
  registerCorpusPassagesContextPack(registry, { generatedAt: sourcedNow });
  const scope = { kind: "investigation" as const, refs: [investigationId] };
  const resolvedContextPacks = await Promise.all(
    productionSpecialistPromptRegistrationFor("timeline-builder").contextRequirements
      .filter((requirement) => requirement.requirementMode === "always")
      .map((requirement) => registry.buildResolved(requirement.contextPackId))
  );
  return Object.freeze({
    contextRegistry: registry,
    scope,
    promptArtifact: renderProductionSpecialistPrompt({
      runType: "timeline-builder",
      runId: dispatch.attemptId,
      taskId: dispatch.taskId,
      generatedAt: sourcedNow,
      scope,
      resolvedContextPacks,
      omissions: []
    })
  });
}

function sourcedInvestigativeRegistration(input: {
  readonly sourceEventId: string;
  readonly evidenceContentHash: `sha256:${string}`;
  readonly investigationId: string;
}) {
  const body: InvestigativeSelectionManifestBody = {
    manifestVersion: "investigative-selection-manifest.v1",
    scope: { kind: "investigation", id: input.investigationId },
    sourceProjectionHighWaterMarks: { ingestion: 42, graph: 41, governance: 40, agent: 39 },
    ordering: "ref-kind-ref-id-content-hash-v1",
    window: { cursor: "cursor_runtime_001", offset: 0, limit: 10, stableSort: "ref-kind-ref-id-content-hash-v1" },
    totalEligibleCount: 1,
    includedRefs: [{
      refKind: "evidence",
      refId: "ev_timeline_source_001",
      sortKey: `evidence/ev_timeline_source_001/${input.evidenceContentHash}`,
      contentHash: input.evidenceContentHash,
      sourceEventIds: [input.sourceEventId],
      mandatory: true
    }],
    aggregateOmissions: []
  };
  const manifest = Object.freeze({ ...body, manifestHash: buildSelectionManifestHash(body) });
  const evidence: InvestigativeEvidenceRow = {
    evidenceId: "ev_timeline_source_001",
    ingestionEventId: input.sourceEventId,
    contentHash: input.evidenceContentHash,
    occurrenceIds: [],
    parseJobs: [],
    governanceTags: [],
    safeNarrative: "One date-bearing local source."
  };
  const deps: InvestigativeContextPackDependencies = {
    selection: { capabilityVersion: "investigative-selection.v1", select: async () => manifest },
    evidenceReader: { readEvidenceByIds: async () => [evidence] },
    graphReader: {
      readAcceptedGraphByIds: async () => ({
        assertions: [], entities: [], relationships: [], relationshipProjectionAvailable: true
      })
    },
    governanceReader: { readActiveRestrictionsByIds: async () => [] },
    agentLockReader: { readActiveLocksByIds: async () => [] },
    eventReader: { readEventsByIds: async () => [] },
    evidenceSourcePosture: {
      postureVersion: "ingestion-current-source-posture.v1",
      checkEvidence: async () => ({
        ok: true as const,
        stalenessInputs: [{ kind: "source-byte-current-hash", ref: evidence.evidenceId, value: evidence.contentHash }]
      })
    },
    now: () => sourcedNow,
    policyVersion: sourcedPolicyVersion,
    ontologyCoreVersion: "ontology.v1",
    packVersions: { ingestion: "ingestion.v1" },
    registrationIdentity: investigativeRegistrationIdentity
  };
  return { deps, scope: body.scope, window: body.window };
}

function sourcedOperationalProvider(workspaceId = "ws_runtime_sourced"): OperationalContextPackProvider {
  const scope = { kind: "workspace", id: workspaceId } as const;
  return {
    providerId: "sourced-runner-test-provider",
    capabilities: ["workspace-runtime-status", "task-run-history", "agent-memory-summary"],
    policyVersion: sourcedPolicyVersion,
    generatedAt: sourcedNow,
    scope,
    sizeBudgets: { workspaceRuntimeStatus: 16_384, taskRunHistory: 32_768, agentMemorySummary: 16_384 },
    async workspaceRuntimeStatus() {
      return {
        runtimeHighWaterMark: 42,
        workspaceMounted: true,
        workspaceId: scope.id,
        storageStrategy: "repo-local",
        bindPosture: "loopback",
        authPosture: "local-disabled",
        providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 42 }, omissionCodes: []
      };
    },
    async taskRunHistorySnapshot() {
      return emptyOperationalSnapshot("agent.projection.task-run-history", "updatedAt:desc", scope);
    },
    async agentMemorySnapshot() {
      return {
        projectionHighWaterMark: 42,
        projectionSourceRef: "agent.projection.memory",
        activeMemory: [], aggregateCounts: { active: 0, totalCount: 0 }, sourceEventIds: [], artifactHashes: [],
        window: { order: "createdAt:asc", limit: 25, hasMore: false, totalCount: 0, omissionCodes: [] },
        emptyProof: {
          projectionName: "agent.projection.memory", scope, projectionHighWaterMark: 42,
          sourceEventCount: 0, generatedAt: sourcedNow, emptyReasonCode: "empty"
        }
      };
    }
  };
}

function emptyOperationalSnapshot(
  projectionName: string,
  order: "updatedAt:desc",
  scope: { readonly kind: string; readonly id: string }
) {
  return {
    projectionHighWaterMark: 42,
    projectionSourceRef: projectionName,
    tasks: [], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { total: 0 },
    sourceEventIds: [], artifactHashes: [],
    window: { order, limit: 25, hasMore: false, totalCount: 0, omissionCodes: [] },
    emptyProof: {
      projectionName, scope, projectionHighWaterMark: 42,
      sourceEventCount: 0, generatedAt: sourcedNow, emptyReasonCode: "empty"
    }
  };
}

function sourcedTimelineOutput(contentHash: `sha256:${string}` = hash("a")) {
  return {
    timelineItems: [{
      itemId: "timeline_runtime_001",
      date: "2026-03-01",
      precision: "day" as const,
      evidenceRefs: ["ev_timeline_source_001"],
      assertionRefs: [],
      prrEventRefs: [],
      contentHashRefs: [contentHash],
      summary: "One exact local source anchors this advisory date.",
      uncertaintyCategories: [],
      uncertaintyNotes: [],
      uncertaintySourceRefs: []
    }],
    omissionReasons: [],
    omittedSources: [],
    unresolvedPrompts: []
  };
}

function sourcedStore() {
  const values = new Map<string, Buffer>();
  let puts = 0;
  return Object.freeze({
    async put(content: Buffer) {
      puts += 1;
      const contentHash = `sha256:${createHash("sha256").update(content).digest("hex")}` as `sha256:${string}`;
      values.set(contentHash, Buffer.from(content));
      return Object.freeze({ contentHash, sizeBytes: content.byteLength });
    },
    async get(contentHash: `sha256:${string}`) {
      const value = values.get(contentHash);
      if (value === undefined) throw new Error("artifact missing");
      return Buffer.from(value);
    },
    putCount: () => puts
  });
}

const sourcedNow = "2026-08-03T12:00:00.000Z";
const sourcedPolicyVersion = "policy.sourced-runner.v1";
