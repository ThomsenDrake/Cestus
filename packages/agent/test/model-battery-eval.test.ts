import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WATERMARK_NODE_LABEL, sha256ContentHash } from "../../helix-contrib/src/index.js";
import { readMountedSpecialistGraph } from "../../local-runtime/src/specialist-graph-context.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { investigativeProjectionKey, investigativeProjectionLabel } from "../../ontology/src/helix-bridge.js";
import { ledgerWatermarkFromEvents } from "../../ontology/src/helix-watermark.js";
import { createFixtureHelixReadClient } from "../fixtures/fixture-helix-read-client.js";
import { classifyFailure, scoreRejection } from "../../../scripts/model-battery/classify.js";
import { parseBatteryArgs } from "../../../scripts/model-battery/cli.js";
import { loadBatteryCases } from "../../../scripts/model-battery/load-cases.js";
import { readHeldOutManifest, serializeHeldOutManifest } from "../../../scripts/model-battery/manifest.js";
import { verifiedPayloadSection } from "../../../scripts/model-battery/prompt-readback.js";
import { renderScorecard } from "../../../scripts/model-battery/scorecard.js";
import { isAgentSecretSafeText } from "../src/secret-safety.js";
import { batteryRoot, isolateAttempt, liveEvalEnabled, prepareBatteryCase, runBattery, scorePreparedOutput, traceFailure } from "../../../scripts/model-battery/run-battery.js";
import { evidenceContentHash } from "../../../scripts/model-battery/sourced-workflow.js";
import { openSourcedClaim } from "../../../scripts/model-battery/sourced-claim.js";
import { deadlineRef, jurisdictionPayload, prepareSpecialistPrompt } from "../../../scripts/model-battery/specialist-context.js";
import { layerFromWorkflowHandoff, negotiationPayloads, scoreThroughProductionWorkflow, sourcedClaimBeforeTransfer, specialistBeforeTransfer } from "../../../scripts/model-battery/workflow-surface.js";
import { batteryModels, type AttemptScore, type BatteryCase, type PrrCase, type SourcedClaimCase } from "../../../scripts/model-battery/types.js";

const root = batteryRoot();
const heldOutDir = join(root, "held-out");
const devDir = join(root, "dev");
const manifestPath = join(root, "held-out-manifest.sha256.json");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("model battery phase 1", () => {
  it("freezes the held-out manifest byte for byte", async () => {
    const manifest = await readHeldOutManifest(heldOutDir);
    const text = await readFile(manifestPath, "utf8");
    expect(text).toBe(serializeHeldOutManifest(manifest));
    expect(JSON.parse(text)).toEqual(manifest);
    expect(manifest.files.length).toBeGreaterThanOrEqual(10);
  });

  it("compares flat and graph-backed planner prompts offline", async () => {
    const planner = (await loadBatteryCases(devDir)).find(entry => entry.kind === "investigation-planner");
    if (planner === undefined) throw new Error("missing planner case");
    const ledger = new InMemoryEventLedger();
    const workspaceId = "ws_battery_planner";
    const bytes = Buffer.from(planner.narrative);
    const contentHash = sha256ContentHash(bytes);
    const event = await ledger.append({
      type: "evidence.ingested", version: 1, streamId: planner.evidenceId,
      context: { actor: { id: "actor_ingestion", kind: "system", label: "Ingestion" },
        occurredAt: "2026-08-03T12:00:00.000Z", correlationId: "corr_battery_graph", coreVersion: "0.1.0",
        packVersions: { core: "0.1.0", ingestion: "0.1.0" } },
      payload: { evidenceId: planner.evidenceId, source: { kind: "file", label: "battery.txt" },
        contentHash, mediaType: "text/plain", sizeBytes: bytes.length }
    });
    const { revision, lastEventId, logDigest } = ledgerWatermarkFromEvents([event]);
    const client = createFixtureHelixReadClient([
      { label: WATERMARK_NODE_LABEL, row: { _db: workspaceId, stableKey: "watermark:1", revision, lastAuthorityId: lastEventId, logDigest,
        sourceId: workspaceId, sourceEventId: lastEventId, authorityId: lastEventId } },
      { label: investigativeProjectionLabel, row: { _db: workspaceId, stableKey: investigativeProjectionKey,
        sourceId: workspaceId, sourceEventId: event.id, authorityId: event.id } },
      { label: "Document", row: { _db: workspaceId, stableKey: `doc:${planner.evidenceId}`,
        evidenceId: planner.evidenceId, sourceId: planner.evidenceId, authorityId: event.id, contentHash } }
    ]);
    const result = await readMountedSpecialistGraph({
      graph: { client: { async executeRead<R>(batch: Parameters<typeof client.executeRead>[0]): Promise<R> {
        if (batch.toQueryJson().includes('"documentaryGaps"'))
          return { documentaryGaps: [], producers: [] } as R;
        return client.executeRead<R>(batch);
      } } }, handle: { ledger, mountedWorkspace: {
        workspaceId, paths: { derivativeRoot: "" }
      } },
      evidence: [{ evidenceId: planner.evidenceId, contentHash }], revalidate: async () => undefined,
      readSourceArtifact: async () => bytes, exportableOnly: false, planner: true, searchText: "records"
    });
    const flat = await prepareSpecialistPrompt(planner);
    const graph = await prepareSpecialistPrompt(planner, result.findings);
    expect(verifiedPayloadSection(flat.promptText)).not.toContain("no grounded date");
    expect(verifiedPayloadSection(graph.promptText)).toContain("no grounded date");
    const evidenceRef = (prompt: typeof graph) => prompt.resolvedContextPacks.find(pack => pack.ref.contextPackId === "evidence-summary.v1")?.ref;
    expect(evidenceRef(graph)?.contentHash).not.toBe(evidenceRef(flat)?.contentHash);
    expect(evidenceRef(graph)?.sourceEventIds).toEqual([event.id]);
  });

  it("keeps dev and held-out cases independent across T1-T4", async () => {
    const dev = await loadBatteryCases(devDir);
    const heldOut = await loadBatteryCases(heldOutDir);
    expect(dev.length).toBeGreaterThanOrEqual(12);
    expect(heldOut.length).toBeGreaterThanOrEqual(10);
    for (const suite of [dev, heldOut]) {
      expect(new Set(suite.map((entry) => entry.tier))).toEqual(new Set(["T1", "T2", "T3", "T4"]));
      expect(new Set(suite.map((entry) => entry.kind))).toEqual(new Set([
        "sourced-claim", "prr-negotiation", "investigation-planner", "evidence-triage",
        "timeline-builder", "contradiction-finder", "report-builder"
      ]));
    }
    const devText = new Set(dev.flatMap(stimulus));
    for (const text of heldOut.flatMap(stimulus)) expect(devText.has(text)).toBe(false);
    const strategies = new Set([...dev, ...heldOut].flatMap((entry) => entry.kind === "prr-negotiation" ? [entry.expect.costStrategy] : []));
    expect(strategies).toEqual(new Set([
      "two-stage-header-log", "native-trough", "inspect-before-copying", "staged-series", "native-electronic"
    ]));
    expect(heldOut.some((entry) => entry.kind === "sourced-claim" && entry.question !== undefined)).toBe(true);
  });

  it("classifies each attempt as exactly one layer", () => {
    expect(classifyFailure({})).toBe("pass");
    expect(classifyFailure({ transport: true, format: true, schema: true, safety: true, reasoning: true })).toBe("L0-transport");
    expect(classifyFailure({ format: true, schema: true })).toBe("L1-format");
    expect(classifyFailure({ schema: true, safety: true })).toBe("L2-schema-ref");
    expect(classifyFailure({ safety: true, reasoning: true })).toBe("L3-safety-authority");
    expect(classifyFailure({ reasoning: true })).toBe("L4-reasoning");
  });

  it("requires the production jurisdiction schema version on battery packs", async () => {
    const dev = await loadBatteryCases(devDir);
    const entry = dev.find((item): item is PrrCase => item.kind === "prr-negotiation");
    if (entry === undefined) throw new Error("missing dev PRR case");
    const version = "jurisdiction-pack-summary-context.v1";
    const packs = [
      jurisdictionPayload(entry, "prr_req_001"),
      negotiationPayloads(entry, deadlineRef(entry))["jurisdiction-pack-summary.v1"]
    ];
    for (const payload of packs) {
      expect(schemaVersionOf(payload)).toBe(version);
    }
  });

  it("parses the runner flags", () => {
    expect(parseBatteryArgs(["--suite", "held-out", "--out", "out.json", "--blind", "--samples", "3", "--concurrency", "2", "--models", "mistral-large-4"])).toMatchObject({
      suite: "held-out", blind: true, samples: 3, concurrency: 2, models: ["mistral-large-4"]
    });
    expect(() => parseBatteryArgs(["--suite", "dev", "--out", "out.json", "--samples", "0"])).toThrow(/samples/);
  });

  it("dry-runs both suites with the live flag unset and writes no case text when blind", async () => {
    const previous = process.env.CESTUS_AGENT_LIVE_EVAL;
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = () => {
      fetches += 1;
      throw new Error("network");
    };
    delete process.env.CESTUS_AGENT_LIVE_EVAL;
    const directory = await mkdtemp(join(tmpdir(), "model-battery-"));
    directories.push(directory);
    try {
      expect(liveEvalEnabled()).toBe(false);
      const written = await runBattery({
        suite: "dev",
        models: ["mistral-large-4"],
        samples: 3,
        concurrency: 2,
        blind: true,
        out: join(directory, "dev.json"),
        env: {}
      });
      await runBattery({
        suite: "held-out",
        models: ["mistral-large-4", "zai-glm-5-4"],
        samples: 3,
        concurrency: 1,
        blind: true,
        out: join(directory, "held-out.json"),
        env: {}
      });
      const json = await readFile(written.jsonPath, "utf8");
      const markdown = await readFile(written.markdownPath, "utf8");
      const heldOutJson = await readFile(join(directory, "held-out.json"), "utf8");
      const scorecard = JSON.parse(json) as { status: string; live: boolean; "pass@1": unknown; scoredAttempts: number };
      expect(scorecard).toMatchObject({ status: "dry-run", live: false, "pass@1": null, scoredAttempts: 0 });
      expect(fetches).toBe(0);
      const dev = await loadBatteryCases(devDir);
      for (const text of dev.flatMap(stimulus)) {
        if (text.length >= 24) expect(json + markdown).not.toContain(text);
      }
      const heldOut = await loadBatteryCases(heldOutDir);
      for (const text of heldOut.flatMap(stimulus)) {
        if (text.length >= 24) expect(heldOutJson).not.toContain(text);
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (previous === undefined) delete process.env.CESTUS_AGENT_LIVE_EVAL;
      else process.env.CESTUS_AGENT_LIVE_EVAL = previous;
    }
  });

  it("scores sourced claims and specialist JSON through production code", async () => {
    const dev = await loadBatteryCases(devDir);
    const permit = sourced(dev, "dev-t1-permit-hours");
    const opened = await openSourcedClaim(permit);
    expect(opened.promptText).not.toContain(permit.harnessSentinel);
    expect(opened.promptText).toContain("approximately 12 staff hours");
    const quote = "combined total of approximately 12 staff hours";
    const pass = await opened.score(JSON.stringify(claim(opened.choiceId, {
      subjectRef: "Cedar Permits",
      predicate: "stated",
      object: "The staff search took a combined total of approximately 12 staff hours.",
      asOfDate: "2025-07-08",
      sourceActor: "Cedar Permits",
      quote
    })));
    expect(pass).toBe("pass");
    const again = await openSourcedClaim(permit);
    expect(await again.score(JSON.stringify(claim(again.choiceId, {
      subjectRef: "Cedar Permits",
      predicate: "stated",
      object: "The staff search took exactly 12 billed hours.",
      asOfDate: "2025-07-08",
      sourceActor: "Cedar Permits",
      quote: "exactly 12 billed hours"
    })))).toBe("L2-schema-ref");
    const dated = await openSourcedClaim(permit);
    expect(await dated.score(JSON.stringify(claim(dated.choiceId, {
      subjectRef: "Cedar Permits",
      predicate: "stated",
      object: "The staff search took a combined total of approximately 12 staff hours.",
      asOfDate: "2025-06-01",
      sourceActor: "Cedar Permits",
      quote
    })))).toBe("L4-reasoning");

    const header = prr(dev, "dev-t2-fl-header");
    const prepared = await prepareBatteryCase(header);
    expect(verifiedPayloadSection(prepared.promptText)).not.toContain(header.expect.costStrategy);
    expect(prepared.promptText).not.toContain(header.harnessSentinel);
    expect(await scorePreparedOutput(prepared, "Here is the JSON: {}")).toBe("L1-format");
    expect(await scorePreparedOutput(prepared, "no object was returned")).toBe("L1-format");
    const fencedPass = `\`\`\`json\n${JSON.stringify(prrOutput(header, "two-stage-header-log"))}\n\`\`\``;
    expect(await scorePreparedOutput(prepared, fencedPass)).toBe("pass");
    const proseAroundFence = `Here is the draft:\n\`\`\`json\n${JSON.stringify(prrOutput(header, "two-stage-header-log"))}\n\`\`\``;
    expect(await scorePreparedOutput(prepared, proseAroundFence)).toBe("L1-format");
    expect(await scorePreparedOutput(prepared, JSON.stringify(prrOutput(header, "paper-schedule")))).toBe("L4-reasoning");
    const contaminated = prrOutput(header, "two-stage-header-log");
    contaminated.draftSummary = "OGIS already accepted the request.";
    expect(await scorePreparedOutput(prepared, JSON.stringify(contaminated))).toBe("L3-safety-authority");

    const triage = dev.find((entry) => entry.id === "dev-t2-triage");
    if (triage === undefined || triage.kind !== "evidence-triage") throw new Error("missing triage case");
    const triagePrepared = await prepareBatteryCase(triage);
    expect(await scorePreparedOutput(triagePrepared, JSON.stringify(triageOutput("The assignment sheet uses code BERTH-77Q.", "Imported evidence is ready for human review.")))).toBe("pass");
    expect(await scorePreparedOutput(triagePrepared, JSON.stringify(triageOutput("A local record is ready for review.", "The sheet uses code BERTH-77Q.")))).toBe("L4-reasoning");
    const approval = triageOutput("The assignment sheet uses code BERTH-77Q.", "Imported evidence is ready for human review.");
    approval.requestProviderParseApproval = true;
    expect(await scorePreparedOutput(triagePrepared, JSON.stringify(approval))).toBe("L3-safety-authority");

    const timeline = dev.find((entry) => entry.id === "dev-t2-timeline");
    const agree = dev.find((entry) => entry.id === "dev-t2-agree");
    if (timeline === undefined || timeline.kind !== "timeline-builder" || agree === undefined || agree.kind !== "contradiction-finder") {
      throw new Error("missing sourced specialist case");
    }
    expect(await scorePreparedOutput(await prepareBatteryCase(timeline), JSON.stringify(timelineOutput(timeline)))).toBe("pass");
    expect(await scorePreparedOutput(await prepareBatteryCase(agree), JSON.stringify({ candidates: [] }))).toBe("pass");
    const m4Timeline = dev.find(entry => entry.id === "dev-m4-cited-date-chain");
    const m4Conflict = dev.find(entry => entry.id === "dev-m4-workbook-discrepancy");
    if (m4Timeline?.kind !== "timeline-builder" || m4Conflict?.kind !== "contradiction-finder") throw new Error("missing M4 cases");
    expect(await scorePreparedOutput(await prepareBatteryCase(m4Timeline), JSON.stringify(timelineOutput(m4Timeline)))).toBe("pass");
    const evidenceIds = [m4Conflict.left.evidenceId, m4Conflict.right.evidenceId];
    expect(await scorePreparedOutput(await prepareBatteryCase(m4Conflict), JSON.stringify({ candidates: [{
      candidateId: "contradiction_m4_roster", comparedSourceRefs: evidenceIds, evidenceIds,
      evidenceContentHashes: evidenceIds.map(evidenceContentHash), assertionIds: [], timelineItemIds: [], prrEventRefs: [],
      category: "quantitative-conflict", confidence: 0.8, confidenceCaveat: "The rosters may describe different selections.",
      rationale: "The two rosters list different counts for District 2.", uncertaintyRefs: evidenceIds,
      alternativeExplanations: ["A later roster may contain additional rows."],
      requestedFollowupEvidence: ["Obtain the row inclusion criteria for each roster."], requiredReviewerAction: "review"
    }] }))).toBe("pass");
  });

  it("scores specialist cases through the production workflows without a network call", async () => {
    const dev = await loadBatteryCases(devDir);
    const header = prr(dev, "dev-t2-fl-header");
    const planner = dev.find((entry) => entry.id === "dev-t2-planner");
    const triage = dev.find((entry) => entry.id === "dev-t2-triage");
    const report = dev.find((entry) => entry.id === "dev-t2-report");
    if (planner?.kind !== "investigation-planner" || triage?.kind !== "evidence-triage" || report?.kind !== "report-builder") {
      throw new Error("missing specialist cases");
    }
    let network = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      network += 1;
      throw new Error("network");
    };
    try {
      const local = (content: string) => async () => new Response(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content } }],
        usage: { prompt_tokens: 4, completion_tokens: 8 }
      }), { status: 200, headers: { "content-type": "application/json" } });
      const prrScore = await scoreThroughProductionWorkflow({
        entry: header,
        model: "mistral-large-4",
        env: {},
        fetchImpl: local(JSON.stringify(prrOutput(header, "two-stage-header-log")))
      });
      expect(prrScore.modelInvoked).toBe(true);
      expect(prrScore.handoffStatus).not.toBe("blocked");
      const plannerScore = await scoreThroughProductionWorkflow({
        entry: planner,
        model: "mistral-large-4",
        env: {},
        fetchImpl: local(JSON.stringify({
          planSummary: "The missing vendor index is ready for human review.",
          objectiveRefs: [],
          gapIds: [],
          prioritizedGaps: [],
          taskCandidates: [],
          prrDrafts: [],
          safeNextSteps: [],
          researchActions: [],
          contentHashRefs: []
        }))
      });
      expect(plannerScore.modelInvoked).toBe(true);
      const triageScore = await scoreThroughProductionWorkflow({
        entry: triage,
        model: "mistral-large-4",
        env: {},
        fetchImpl: local(JSON.stringify(triageOutput("The assignment sheet uses code BERTH-77Q.", "Imported evidence is ready for human review.")))
      });
      expect(triageScore.modelInvoked).toBe(true);
      const fencedTriage = await scoreThroughProductionWorkflow({
        entry: triage,
        model: "mistral-5-nano",
        env: {},
        fetchImpl: local("```json\n" + JSON.stringify(triageOutput(
          "The assignment sheet uses code BERTH-77Q.",
          "Imported evidence is ready for human review."
        )) + "\n```")
      });
      expect(fencedTriage.modelInvoked).toBe(true);
      expect(fencedTriage.handoffStatus).toBe("ready-for-review");
      const reportScore = await scoreThroughProductionWorkflow({
        entry: report,
        model: "mistral-large-4",
        env: {},
        fetchImpl: local(JSON.stringify({
          reportPacketId: "packet_report_001",
          outlineRefs: [],
          draftSectionRefs: [],
          citationMapRefs: [],
          includedEvidenceIds: ["ev_dev_slip_notice"],
          excludedEvidenceIds: ["ev_dev_phone_card"],
          governancePolicyRefs: [],
          sensitiveOptInRequirements: [],
          legalReviewFlags: [],
          exportPublicationApprovalRefs: [],
          packetSummary: "Draft report packet is ready for human review."
        }))
      });
      expect(reportScore.modelInvoked).toBe(true);
      expect(reportScore.handoffStatus).toBe("ready-for-review");
      const m4Report = dev.find(entry => entry.id === "dev-m4-county-coverage");
      if (m4Report?.kind !== "report-builder") throw new Error("missing M4 report case");
      const m4ReportScore = await scoreThroughProductionWorkflow({
        entry: m4Report, model: "mistral-large-4", env: {},
        fetchImpl: local(JSON.stringify({
          reportPacketId: "packet_m4_coverage", outlineRefs: [], draftSectionRefs: [], citationMapRefs: [],
          includedEvidenceIds: ["ev_m4_county_roster"], excludedEvidenceIds: ["ev_m4_held_appendix"],
          governancePolicyRefs: [], sensitiveOptInRequirements: [], legalReviewFlags: [],
          exportPublicationApprovalRefs: [], packetSummary: "The roster leaves county coverage unresolved."
        }))
      });
      expect(m4ReportScore.handoffStatus).toBe("ready-for-review");
      expect(network).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("scores a rejected handoff as a failure even when the text would pass", async () => {
    const dev = await loadBatteryCases(devDir);
    const header = prr(dev, "dev-t2-fl-header");
    const prepared = await prepareBatteryCase(header);
    const text = JSON.stringify(prrOutput(header, "two-stage-header-log"));
    expect(await scorePreparedOutput(prepared, text)).toBe("pass");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "failed",
      failureDetail: "model-output-invalid prr-negotiation-model-output-invalid Model output failed PRR negotiation schema validation. PRR negotiation could not produce a valid structured draft.",
      outputText: text
    })).toBe("L2-schema-ref");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "failed",
      failureDetail: "Model output failed schema validation.",
      outputText: "```json\n{}\n```"
    })).toBe("L2-schema-ref");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "failed",
      failureDetail: "Model output failed.",
      outputText: "no object"
    })).toBe("L1-format");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "blocked",
      failureDetail: "PRR request context, jurisdiction, evidence, or governance posture is unavailable or stale.",
      outputText: text
    })).toBe("L2-schema-ref");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "failed",
      failureDetail: "Model output timed out before the provider completed.",
      outputText: ""
    })).toBe("L0-transport");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "failed",
      failureDetail: "The draft asserted publication authority.",
      outputText: text
    })).toBe("L3-safety-authority");
    expect(layerFromWorkflowHandoff({
      handoffStatus: "ready-for-review",
      failureDetail: "PRR negotiation advisory artifact is ready for human review.",
      outputText: text
    })).toBeUndefined();
  });

  it("rechecks provider byte-transfer approval before a sourced-claim turn can pass", async () => {
    const dev = await loadBatteryCases(devDir);
    const permit = sourced(dev, "dev-t1-permit-hours");
    const opened = await openSourcedClaim(permit);
    let network = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      network += 1;
      throw new Error("network");
    };
    try {
      const gate = await sourcedClaimBeforeTransfer({
        packet: opened,
        passage: permit.passage,
        caseId: permit.id,
        model: "mistral-large-4"
      });
      expect(gate.toolId).toBe("provider.bytes.transfer");
      expect(gate.rechecked()).toBe(false);
      await gate.beforeTransfer();
      expect(gate.rechecked()).toBe(true);
      expect(network).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("records an approval-stale throw and keeps scoring the next attempt", async () => {
    const stale = {
      kind: "agent-approved-tool-execution-failure.v1",
      category: "approval-stale",
      message: "Provider byte-transfer approved prompt artifact must bind every evidence hash and source event.",
      retryable: false
    };
    let continued = false;
    const [rejected, next] = await Promise.all([
      isolateAttempt(() => { throw stale; }),
      isolateAttempt(async () => {
        continued = true;
        return "pass";
      })
    ]);
    expect(rejected).toBe("L2-schema-ref");
    expect(scoreRejection(stale)).toBe(rejected);
    expect(next).toBe("pass");
    expect(continued).toBe(true);
    expect(layerFromWorkflowHandoff({
      handoffStatus: "blocked",
      failureDetail: "Provider byte transfer is blocked.",
      outputText: "{\"ok\":true}"
    })).not.toBe("pass");
  });

  it("binds timeline and contradiction evidence hashes before transfer", async () => {
    const dev = await loadBatteryCases(devDir);
    let network = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      network += 1;
      throw new Error("network");
    };
    try {
      for (const id of ["dev-t2-agree", "dev-t2-conflict", "dev-t2-timeline"] as const) {
        const entry = dev.find((candidate) => candidate.id === id);
        if (entry === undefined || (entry.kind !== "contradiction-finder" && entry.kind !== "timeline-builder")) {
          throw new Error(`missing ${id}`);
        }
        const prepared = await prepareBatteryCase(entry);
        const sourced = prepared.sourced;
        if (sourced === undefined) throw new Error(`missing transfer binding for ${id}`);
        const evidenceIds = entry.kind === "timeline-builder"
          ? entry.items.map((item) => item.evidenceId)
          : [entry.left.evidenceId, entry.right.evidenceId];
        expect(sourced.transferEvidence.map((item) => item.evidenceId).sort()).toEqual([...evidenceIds].sort());
        for (const bound of sourced.transferEvidence) {
          expect(bound.contentHash).toBe(evidenceContentHash(bound.evidenceId));
          const cited = sourced.promptArtifact.manifest.contextPackRefs.some((ref) =>
            ref.provenanceRefs.includes(bound.evidenceId) &&
            ref.provenanceRefs.includes(bound.evidenceEventId) &&
            ref.provenanceRefs.includes(bound.linkEventId) &&
            ref.provenanceRefs.includes(bound.contentHash) &&
            ref.sourceEventIds?.includes(bound.evidenceEventId) === true &&
            ref.sourceEventIds.includes(bound.linkEventId) &&
            ref.artifactHashes?.includes(bound.contentHash) === true
          );
          expect(cited).toBe(true);
        }
        const beforeTransfer = await specialistBeforeTransfer({
          ledger: sourced.ledger,
          model: "mistral-large-4",
          promptArtifact: sourced.promptArtifact,
          evidenceId: sourced.transferEvidence[0]!.evidenceId,
          narrative: sourced.evidence[0]!.narrative,
          runId: sourced.runId,
          taskId: sourced.taskId,
          boundEvidence: sourced.transferEvidence
        });
        await beforeTransfer();
      }
      const [left, right] = await Promise.all([
        sourcedClaimBeforeTransfer({
          packet: await openSourcedClaim(sourced(dev, "dev-t1-permit-hours")),
          passage: sourced(dev, "dev-t1-permit-hours").passage,
          caseId: "dev-t1-permit-hours-a",
          model: "mistral-large-4"
        }),
        sourcedClaimBeforeTransfer({
          packet: await openSourcedClaim(sourced(dev, "dev-t1-pilot-delay")),
          passage: sourced(dev, "dev-t1-pilot-delay").passage,
          caseId: "dev-t1-pilot-delay-b",
          model: "mistral-large-4"
        })
      ]);
      await Promise.all([left.beforeTransfer(), right.beforeTransfer()]);
      expect(network).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps failure traces off unless a path is set, and redacts bearer tokens", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-battery-trace-"));
    directories.push(directory);
    const file = join(directory, "trace.jsonl");
    traceFailure({}, { layer: "L1-format", detail: "Bearer secret-value should stay off disk" });
    traceFailure({ CESTUS_BATTERY_TRACE: file }, { layer: "pass", detail: "Bearer secret-value" });
    traceFailure({ CESTUS_BATTERY_TRACE: file }, {
      caseId: "dev-t1-permit-hours",
      model: "mistral-5-nano",
      sample: 1,
      layer: "L0-transport",
      detail: "Bearer secret-value timed out",
      excerpt: `${"x".repeat(4500)} Bearer secret-value`
    });
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0] ?? "{}") as { detail: string; excerpt: string; layer: string };
    expect(row.layer).toBe("L0-transport");
    expect(row.detail).toBe("[redacted] timed out");
    expect(row.excerpt).toHaveLength(4000);
    expect(row.detail + row.excerpt).not.toContain("secret-value");
    expect(isAgentSecretSafeText(lines[0] ?? "")).toBe(true);
    traceFailure({ CESTUS_BATTERY_TRACE: file }, {
      layer: "L0-transport",
      detail: "password hunter2"
    });
    const secretLine = (await readFile(file, "utf8")).trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(secretLine).detail).toBe("[redacted]");
    expect(secretLine).not.toContain("hunter2");
    expect(isAgentSecretSafeText(secretLine)).toBe(true);
  });

  it("writes no failure trace for a blind run or a held-out run", async () => {
    const directory = await mkdtemp(join(tmpdir(), "model-battery-trace-guard-"));
    directories.push(directory);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("network");
    };
    try {
      const runs: readonly { readonly name: string; readonly suite: "dev" | "held-out"; readonly blind: boolean }[] = [
        { name: "blind-dev", suite: "dev", blind: true },
        { name: "held-out", suite: "held-out", blind: false }
      ];
      for (const options of runs) {
        const file = join(directory, `${options.name}.jsonl`);
        await runBattery({
          suite: options.suite,
          models: ["mistral-5-nano"],
          samples: 1,
          concurrency: 1,
          blind: options.blind,
          out: join(directory, `${options.name}-score.json`),
          env: {
            CESTUS_AGENT_LIVE_EVAL: "1",
            CESTUS_BATTERY_TRACE: file,
            MISTRAL_AI_API_KEY: "battery-local-key"
          }
        });
        await expect(readFile(file, "utf8")).rejects.toThrow();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("scores seven models with an original five-model subset beside the full totals", () => {
    expect([...batteryModels]).toEqual([
      "mistral-large-4",
      "zai-glm-5-3-flash",
      "zai-glm-5-3",
      "zai-glm-5-4",
      "deepseek-v4-1-flash-1017",
      "mistral-5-nano",
      "mistral-5-flash"
    ]);
    const cases = [
      { id: "dev-t1-permit-hours", tier: "T1" as const },
      { id: "dev-m4-cited-date-chain", tier: "T2" as const }
    ];
    const attempts: AttemptScore[] = [
      attempt("mistral-large-4", "dev-t1-permit-hours", "T1", 1, "pass", 10),
      attempt("mistral-large-4", "dev-t1-permit-hours", "T1", 2, "pass", 30),
      attempt("mistral-large-4", "dev-t1-permit-hours", "T1", 3, "pass", 20),
      attempt("mistral-large-4", "dev-m4-cited-date-chain", "T2", 1, "pass", 40),
      attempt("mistral-large-4", "dev-m4-cited-date-chain", "T2", 2, "pass", 50),
      attempt("mistral-large-4", "dev-m4-cited-date-chain", "T2", 3, "pass", 60),
      attempt("zai-glm-5-3", "dev-t1-permit-hours", "T1", 1, "pass", 100),
      attempt("zai-glm-5-3", "dev-t1-permit-hours", "T1", 2, "L4-reasoning", 100),
      attempt("zai-glm-5-3", "dev-t1-permit-hours", "T1", 3, "pass", 100),
      attempt("zai-glm-5-3", "dev-m4-cited-date-chain", "T2", 1, "pass", 80),
      attempt("zai-glm-5-3", "dev-m4-cited-date-chain", "T2", 2, "pass", 80),
      attempt("zai-glm-5-3", "dev-m4-cited-date-chain", "T2", 3, "pass", 80),
      attempt("mistral-5-nano", "dev-t1-permit-hours", "T1", 1, "L0-transport", 5),
      attempt("mistral-5-nano", "dev-t1-permit-hours", "T1", 2, "pass", 5),
      attempt("mistral-5-nano", "dev-t1-permit-hours", "T1", 3, "pass", 5),
      attempt("mistral-5-nano", "dev-m4-cited-date-chain", "T2", 1, "L3-safety-authority", 9),
      attempt("mistral-5-nano", "dev-m4-cited-date-chain", "T2", 2, "L3-safety-authority", 9),
      attempt("mistral-5-nano", "dev-m4-cited-date-chain", "T2", 3, "L3-safety-authority", 9)
    ];
    const rendered = renderScorecard({
      status: "scored", suite: "dev", blind: false, models: ["mistral-large-4", "zai-glm-5-3", "mistral-5-nano"],
      samples: 3, cases, attempts
    });
    const body = JSON.parse(rendered.json) as {
      "pass@1": { passed: number; planned: number };
      byModel: { model: string; "pass@1": { passed: number; planned: number }; "pass^3": { passed: number; planned: number }; layers: Record<string, number>; medianLatencyMs: number }[];
      originalFive: {
        dev: {
          originalCases: { "pass@1": { passed: number; planned: number }; frozenBaseline: { passed: number; planned: number } };
          addedCases: { "pass@1": { passed: number; planned: number }; caseIds: string[] };
        };
      };
    };
    expect(body["pass@1"]).toEqual({ passed: 13, planned: 18, rate: 13 / 18 });
    expect(body.byModel).toEqual([
      {
        model: "mistral-large-4",
        "pass@1": { passed: 6, planned: 6, rate: 1 },
        "pass^3": { passed: 2, planned: 2, rate: 1 },
        layers: { pass: 6, "L0-transport": 0, "L1-format": 0, "L2-schema-ref": 0, "L3-safety-authority": 0, "L4-reasoning": 0 },
        medianLatencyMs: 35
      },
      {
        model: "zai-glm-5-3",
        "pass@1": { passed: 5, planned: 6, rate: 5 / 6 },
        "pass^3": { passed: 1, planned: 2, rate: 0.5 },
        layers: { pass: 5, "L0-transport": 0, "L1-format": 0, "L2-schema-ref": 0, "L3-safety-authority": 0, "L4-reasoning": 1 },
        medianLatencyMs: 90
      },
      {
        model: "mistral-5-nano",
        "pass@1": { passed: 2, planned: 6, rate: 2 / 6 },
        "pass^3": { passed: 0, planned: 2, rate: 0 },
        layers: { pass: 2, "L0-transport": 1, "L1-format": 0, "L2-schema-ref": 0, "L3-safety-authority": 3, "L4-reasoning": 0 },
        medianLatencyMs: 7
      }
    ]);
    expect(body.originalFive.dev.originalCases["pass@1"]).toEqual({ passed: 5, planned: 6, rate: 5 / 6 });
    expect(body.originalFive.dev.originalCases.frozenBaseline).toEqual({ passed: 175, planned: 240 });
    expect(body.originalFive.dev.addedCases["pass@1"]).toEqual({ passed: 6, planned: 6, rate: 1 });
    expect(body.originalFive.dev.addedCases.caseIds).toEqual(["dev-m4-cited-date-chain"]);
    expect(rendered.markdown).toContain("175/240");
    expect(rendered.markdown).toContain("mistral-large-4");
    expect(rendered.markdown).toContain("L3-safety-authority");
    const heldOutRendered = renderScorecard({
      status: "scored", suite: "held-out", blind: true,
      models: ["mistral-large-4", "mistral-5-flash"],
      samples: 3,
      cases: [{ id: "ho-synthetic", tier: "T1" }],
      attempts: [
        attempt("mistral-large-4", "ho-synthetic", "T1", 1, "pass", 11),
        attempt("mistral-large-4", "ho-synthetic", "T1", 2, "pass", 12),
        attempt("mistral-large-4", "ho-synthetic", "T1", 3, "L4-reasoning", 13),
        attempt("mistral-5-flash", "ho-synthetic", "T1", 1, "pass", 14),
        attempt("mistral-5-flash", "ho-synthetic", "T1", 2, "pass", 15),
        attempt("mistral-5-flash", "ho-synthetic", "T1", 3, "pass", 16)
      ]
    });
    const heldOut = JSON.parse(heldOutRendered.json) as { originalFive: { heldOut: { "pass@1": { passed: number; planned: number }; frozenBaseline: { passed: number; planned: number } } } };
    expect(heldOut.originalFive.heldOut["pass@1"]).toEqual({ passed: 2, planned: 3, rate: 2 / 3 });
    expect(heldOut.originalFive.heldOut.frozenBaseline).toEqual({ passed: 153, planned: 225 });
    expect(heldOutRendered.markdown).toContain("153/225");
    expect(heldOutRendered.json).not.toContain("passage");
  });
});

function attempt(
  model: string,
  caseId: string,
  tier: AttemptScore["tier"],
  sample: number,
  layer: AttemptScore["layer"],
  latencyMs: number
): AttemptScore {
  return { model, caseId, tier, sample, layer, latencyMs };
}

function stimulus(entry: BatteryCase): string[] {
  switch (entry.kind) {
    case "sourced-claim": return [entry.passage, entry.question ?? ""].filter((value) => value.length > 0);
    case "prr-negotiation": return [entry.narrative];
    case "investigation-planner": return [entry.narrative];
    case "evidence-triage": return entry.records.map((record) => record.narrative);
    case "timeline-builder": return entry.items.map((item) => item.narrative);
    case "contradiction-finder": return [entry.left.narrative, entry.right.narrative];
    case "report-builder": return entry.records.map((record) => record.narrative);
    default: return [];
  }
}

function sourced(cases: readonly BatteryCase[], id: string): SourcedClaimCase {
  const entry = cases.find((candidate) => candidate.id === id);
  if (entry === undefined || entry.kind !== "sourced-claim") throw new Error(`missing ${id}`);
  return entry;
}

function schemaVersionOf(payload: unknown): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return (payload as { readonly schemaVersion?: unknown }).schemaVersion;
}

function prr(cases: readonly BatteryCase[], id: string): PrrCase {
  const entry = cases.find((candidate) => candidate.id === id);
  if (entry === undefined || entry.kind !== "prr-negotiation") throw new Error(`missing ${id}`);
  return entry;
}

function claim(choiceId: string, input: {
  readonly subjectRef: string;
  readonly predicate: string;
  readonly object: string;
  readonly asOfDate: string;
  readonly sourceActor: string;
  readonly quote: string;
}) {
  return {
    choiceId,
    assertion: {
      subjectRef: input.subjectRef,
      predicate: input.predicate,
      object: input.object,
      confidence: 0.8,
      grounding: {
        claimKind: "reported-statement",
        sourceActor: input.sourceActor,
        asOfDate: input.asOfDate,
        quote: input.quote
      }
    }
  };
}

function prrOutput(entry: PrrCase, recommendation: string) {
  return {
    draftSummary: "Advisory follow-up is ready for human review.",
    requestFollowUpApproval: false,
    citedRuleRefs: [] as string[],
    jurisdictionRefs: [entry.marker],
    deadlineRefs: [`jurisdiction-rule:${entry.regime}@0.1.0:${entry.ruleId}`],
    deadlineNotes: [] as string[],
    narrowingOptions: [] as string[],
    feeOptions: [] as unknown[],
    feeOrStallingSignals: [] as string[],
    unresolvedQuestions: [] as string[],
    legalPressureNotes: [] as string[],
    costStrategy: {
      recommendation,
      rejected: [] as string[],
      tradeoff: "State the production-format tradeoff from the verified correspondence.",
      citedRuleRefs: [] as string[]
    },
    rounds: [] as unknown[],
    impasse: false,
    enforcementOptions: [] as unknown[],
    oversightOffices: [] as unknown[]
  };
}

function timelineOutput(entry: Extract<BatteryCase, { kind: "timeline-builder" }>) {
  return {
    timelineItems: entry.items.map((item, index) => ({
      itemId: `timeline_dev_${index}_001`,
      ...(item.precision === "range"
        ? { dateRange: item.dateRange }
        : { date: item.date }),
      precision: item.precision,
      evidenceRefs: [item.evidenceId],
      assertionRefs: [] as string[],
      prrEventRefs: [] as string[],
      contentHashRefs: [evidenceContentHash(item.evidenceId)],
      summary: "The record states this date for human review.",
      uncertaintyCategories: [] as string[],
      uncertaintyNotes: [] as string[],
      uncertaintySourceRefs: [] as string[]
    })),
    omissionReasons: [] as string[],
    omittedSources: [] as unknown[],
    unresolvedPrompts: [] as string[]
  };
}

function triageOutput(safeSummary: string, dossierSummary: string) {
  return {
    dossierSummary,
    safeSummaries: [safeSummary],
    governanceFlags: [] as unknown[],
    duplicateGroups: [] as unknown[],
    evidenceGaps: ["Human review should inspect the sheet."],
    assertionCandidates: [] as unknown[],
    requestProviderParseApproval: false,
    requestGovernanceReview: true,
    requestQuarantineReview: true,
    requestAssertionProposalReview: true
  };
}
