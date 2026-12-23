/** @vitest-environment jsdom */
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createFixtureHelixReadClient } from "../../agent/fixtures/fixture-helix-read-client.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { InMemoryEventLedger } from "../../ontology/src/event-ledger.js";
import { buildResidentHandoffDto } from "../../local-runtime/src/agent-handoff-projection.js";
import {
  FakeModelProvider,
  createAgentRuntime,
  createContextPackRegistry,
  createSpecialistDerivativeArtifactStore,
  productionSpecialistPromptRegistrationFor,
  renderProductionSpecialistPrompt,
  runPrrNegotiationWorkflow
} from "../../agent/src/index.js";
import { registerContextPackPayloadParserAuthority } from "../../agent/src/context-packs.js";
import { buildPrrReadModelContextPack } from "../../agent/src/prr-context-packs.js";
import { validateKnowledgeEvent, type KnowledgeEvent } from "../../ontology/src/contracts.js";
import { buildPrrProjection, projectPrrRequests } from "../../prr/src/projection.js";
import {
  createMountedProductionPromptReadbackAuthority,
  issueMountedProductionPromptReadback
} from "../../agent/src/production-prompt-readback.js";
import { serializePromptArtifactEnvelope } from "../../agent/src/prompt-artifacts.js";
import { issueMountedSpecialistHandoffAuthorityWitness } from "../../agent/src/specialist-handoff-authority.js";
import { buildTaskAttemptId } from "../../agent/src/task-orchestrator-events.js";
import type { AgentContextPackJsonValue } from "../../agent/src/index.js";
import { buildAgentCockpit } from "../../agent/src/cockpit.js";
import { AgentRunCockpit } from "../src/agent/AgentRunCockpit.js";
import {
  agentCockpitFromJson,
  runtimeUnavailableAgentStatus
} from "../src/agent/agent-adapter.js";
import type { AgentCockpitDto } from "../src/agent/agent-types.js";

describe("AgentRunCockpit", () => {
  it("renders a dense read-only cockpit with safe summary labels and queue detail", () => {
    render(<AgentRunCockpit cockpit={cockpitFixture()} />);

    const region = screen.getByRole("region", { name: "Agent run cockpit" });

    for (const label of ["Watching", "Doing", "Needs", "Blocked", "Changed", "Evidence"]) {
      expect(within(region).getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(within(region).getByRole("tab", { name: "Queue" })).toHaveAttribute("aria-selected", "true");
    expect(within(region).getAllByText(/task_provider_review/).length).toBeGreaterThan(0);
    expect(within(region).getAllByText(/task_unstarted/).length).toBeGreaterThan(0);
    expect(within(region).getAllByText(/run_report_done/).length).toBeGreaterThan(0);
    expect(within(region).getAllByText(/run_provider_review/).length).toBeGreaterThan(0);
    expect(within(region).getByRole("region", { name: "Specialist workflow readiness" })).toBeInTheDocument();
    expect(within(region).getAllByText(/contradiction-claim-review/).length).toBeGreaterThan(0);
    expect(within(region).getByText("PRR Negotiation")).toBeInTheDocument();
    expect(within(region).getAllByText(/agent_default/).length).toBeGreaterThan(0);
    expect(within(region).getByText("Draft follow-ups, deadline reviews, fee challenges, and escalation posture notes without sending anything.")).toBeInTheDocument();
    expect(within(region).getByText("timeline-draft-summary.v1")).toBeInTheDocument();
    expect(within(region).getByText("accepted-graph-projection.v1")).toBeInTheDocument();
    expect(within(region).getByText("workspace-runtime-status.v1")).toBeInTheDocument();
    expect(within(region).getAllByText("executionReady: false").length).toBeGreaterThan(0);

    for (const forbiddenName of [
      /approve/i,
      /deny/i,
      /execute/i,
      /send prr/i,
      /transfer provider bytes/i,
      /clear lock/i,
      /accept graph/i,
      /export/i,
      /repair/i
    ]) {
      expect(within(region).queryByRole("button", { name: forbiddenName })).not.toBeInTheDocument();
    }
  });

  it("shows an explicit missing-data diagnostic without substituting the active queue run", () => {
    render(<AgentRunCockpit cockpit={cockpitFixture({ includeSelectedRun: false })} />);

    const region = screen.getByRole("region", { name: "Agent run cockpit" });

    fireEvent.click(within(region).getByRole("tab", { name: "Audit" }));
    expect(within(region).queryByRole("region", { name: "Active queued run" })).not.toBeInTheDocument();
    expect(within(region).queryByText("run_report_done")).not.toBeInTheDocument();
    expect(within(region).queryByText("report-builder")).not.toBeInTheDocument();
    expect(within(region).getByText(/selected-run data is unavailable; queue summary was not substituted/i)).toBeInTheDocument();
    expect(within(region).getByText(/no selected-run audit details are available yet/i)).toBeInTheDocument();

    fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));
    expect(within(region).queryByRole("region", { name: "Active queued run" })).not.toBeInTheDocument();
    expect(within(region).getByText(/selected-run data is unavailable; queue summary was not substituted/i)).toBeInTheDocument();
    expect(within(region).getByText(/no selected-run handoff artifacts are available yet/i)).toBeInTheDocument();
  });

  it("renders typed PRR drafts, fee findings, cost strategy, oversight, enforcement, and blocked gates", () => {
    const cockpit = cockpitFixture();
    const selectedRun = cockpit.selectedRun;
    if (selectedRun?.handoff === undefined) throw new Error("fixture missing handoff");
    const reviewed = {
      ...cockpit,
      selectedRun: {
        ...selectedRun,
        handoff: {
          ...selectedRun.handoff,
          outputArtifacts: selectedRun.handoff.outputArtifacts.map((artifact, index) => index === 0 ? {
            ...artifact,
            investigativeReview: {
              drafts: [{ draftId: "draft_fee_review", addressee: "Records custodian", body: "Please itemize the copy charge. This draft has not been sent." }],
              feeFindings: ["The quote is not itemized."],
              costStrategy: "two-stage-header-log: ask for headers before body review",
              oversight: ["Office of Government Information Services"],
              enforcementOptions: ["Administrative appeal remains a human filing."],
              blockedGates: ["send is blocked until a human approves.", "legal escalation is not ready."]
            }
          } : artifact)
        }
      }
    };
    render(<AgentRunCockpit cockpit={reviewed} />);
    const region = screen.getByRole("region", { name: "Agent run cockpit" });
    fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));
    expect(within(region).getByRole("region", { name: "PRR draft draft_fee_review" })).toHaveTextContent("Please itemize the copy charge");
    expect(within(region).getByRole("list", { name: "Fee findings" })).toHaveTextContent("The quote is not itemized.");
    expect(within(region).getByLabelText("Cost strategy")).toHaveTextContent("two-stage-header-log");
    expect(within(region).getByRole("list", { name: "Oversight offices" })).toHaveTextContent("Office of Government Information Services");
    expect(within(region).getByRole("list", { name: "Enforcement options" })).toHaveTextContent("Administrative appeal remains a human filing.");
    expect(within(region).getByRole("list", { name: "Blocked gates" })).toHaveTextContent("legal escalation is not ready.");
  });

  it("renders the projected negotiation review from the workflow", async () => {
    const now = () => "2026-07-10T01:00:00.000Z";
    const actor = { id: "actor_agent", kind: "agent" as const, label: "Cestus Agent" };
    const ledger = new InMemoryEventLedger();
    const provider = new FakeModelProvider({
      providerId: "provider_fake_local",
      modelFamilies: ["fake-local"],
      responseText: JSON.stringify({
        draftSummary: "advisory draft for human review. the send has not happened.",
        requestFollowUpApproval: false,
        citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"],
        jurisdictionRefs: ["jurisdiction_florida_public_records_001"],
        deadlineRefs: ["jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"],
        deadlineNotes: [],
        feeOrStallingSignals: [],
        unresolvedQuestions: [],
        costStrategy: {
          recommendation: "two-stage-header-log",
          rejected: [],
          tradeoff: "headers before bodies",
          citedRuleRefs: ["jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001"]
        },
        enforcementOptions: [],
        oversightOffices: []
      })
    });
    const runtime = createAgentRuntime({ ledger, actor, now, providers: [provider] });
    await runtime.initializeDefaultIdentity({ workspaceId: "ws_prr" });
    await runtime.createTask({
      taskId: "task_prr_001",
      title: "Review the mailbox quote",
      requestedBy: "actor_investigator",
      priority: "normal"
    });
    await runtime.startRun({
      runId: "run_prr_001",
      taskId: "task_prr_001",
      runType: "prr-negotiation",
      scope: { kind: "workspace", refs: ["ws_prr"] }
    });
    const blobStore = new FileBlobStore(mkdtempSync(join(tmpdir(), "cestus-prr-cockpit-")));
    const derivative = createSpecialistDerivativeArtifactStore(blobStore);
    const readHash = async (hash: `sha256:${string}`) => Buffer.from(await blobStore.get(hash));
    const store = { put: derivative.put, get: readHash };
    const materialStore = { get: readHash };
    const manifestStore = { get: async (hash: `sha256:${string}`) => Buffer.from(await blobStore.get(hash)) };
    const rule = "jurisdiction-rule:florida-public-records@0.1.0:rule_fl_copying_001";
    const prrPayload = projectedNegotiationReadModel();
    const payloads: Record<string, AgentContextPackJsonValue> = {
      "prr-read-model.v1": prrPayload as AgentContextPackJsonValue,
      "jurisdiction-pack-summary.v1": {
        schemaVersion: "jurisdiction-pack-summary-context.v1",
        packName: "florida-public-records",
        packVersion: "0.1.0",
        jurisdiction: "Florida",
        citedRules: [{ kind: "deadline", id: "rule_fl_copying_001", ruleRef: rule, label: "copying", citation: "chapter 119 copying", marker: "jurisdiction_florida_public_records_001" }],
        advisoryPosture: { summary: "advisory only", status: "review" },
        omissions: []
      },
      "governance-locks.v1": { items: { activeLocks: [], governanceRestrictions: [] } },
      "evidence-summary.v1": { items: [{ evidenceId: "ev_fee_001", ingestionEventId: "evt_prr_created_001", contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222", occurrenceIds: ["occurrence_fee"], safeNarrative: "the county quoted a counsel-rate review of 6000 email bodies" }] },
      "corpus-passages.v1": { schemaVersion: "corpus-passages.v1", trust: "untrusted-source-text", status: "unbound", bm25: "unbound", queryPlan: { queries: [], seedEntityCount: 0, seedGapCount: 0 }, passages: [], omitted: { budget: 0, duplicate: 0, restricted: 0 } },
      "agent-memory-summary.v1": { memory: { activeMemory: [], aggregateCounts: { active: 0 }, sourceEventIds: ["evt_prr_created_001"], artifactHashes: [] } },
      "task-run-history.v1": { history: { projectionHighWaterMark: 1, projectionSourceRef: "agent.projection.task-run-history", tasks: [{ taskId: "task_prr_001", status: "running" }], runs: [], modelInvocations: [], toolRequests: [], aggregateCounts: { tasks: 1 }, sourceEventIds: ["evt_prr_created_001"], artifactHashes: [] } },
      "workspace-runtime-status.v1": { runtime: { runtimeHighWaterMark: 1, workspaceMounted: true, storageStrategy: "local", bindPosture: "bound", authPosture: "none", providerStates: [], diagnostics: [], projectionHighWaterMarks: { agent: 1 }, omissionCodes: [] } }
    };
    const registry = createContextPackRegistry();
    for (const contextPackId of Object.keys(payloads)) {
      const parser = (payload: AgentContextPackJsonValue) => payload;
      Object.defineProperty(parser, "cestusContextPackParserId", { value: contextPackId });
      registerContextPackPayloadParserAuthority(parser);
      registry.register({
        descriptor: { contextPackId, version: 1, label: contextPackId, maxBytes: 262_144, requiredProvenanceKinds: ["event"], redactionPolicy: "safe-summary-only", sourceProjection: "cockpit-e2e" },
        parsePayload: parser,
        build: () => ({
          contextPackId,
          version: 1,
          generatedAt: now(),
          payload: payloads[contextPackId]!,
          safeSummary: "synthetic florida corpus for local review",
          provenanceRefs: ["event:evt_prr_created_001"],
          ...(contextPackId === "prr-read-model.v1" ? { scope: { kind: "prr-request", id: "prr_req_001" } } : {}),
          sizeBudgetBytes: 262_144
        })
      });
    }
    const registration = productionSpecialistPromptRegistrationFor("prr-negotiation");
    const resolvedContextPacks = await Promise.all(registration.contextRequirements.map(async (requirement) =>
      await registry.buildResolved(requirement.contextPackId)
    ));
    const scope = { kind: "prr-request" as const, refs: ["prr_req_001"], associatedPrrRequestId: "prr_req_001" };
    const rendered = renderProductionSpecialistPrompt({
      taskId: "task_prr_001",
      runId: "run_prr_001",
      runType: "prr-negotiation",
      generatedAt: now(),
      scope,
      resolvedContextPacks
    });
    const serialized = Buffer.from(serializePromptArtifactEnvelope(rendered));
    const mountedPromptReadbackWitness = await issueMountedProductionPromptReadback({
      serializedEnvelope: serialized,
      authoritativeResolvedContextPacks: rendered.resolvedContextPacks,
      authority: createMountedProductionPromptReadbackAuthority({
        currentMount: () => ({ workspaceId: "ws_prr", rootDir: "/mounted/prr", blobRoot: "/mounted/prr/blobs" })
      }),
      rereadCanonicalBytes: async () => Buffer.from(serialized)
    });
    const started = (await ledger.readStream("agent_run_run_prr_001")).find((event) => event.type === "agent.specialist-run.started");
    if (started === undefined) throw new Error("negotiation run did not start");
    const workflow = await runPrrNegotiationWorkflow({
      ledger,
      actor,
      now,
      contextPacks: registry,
      runtime,
      providerReadiness: {
        schemaVersion: "agent-provider-readiness.v1",
        generatedAt: now(),
        cards: [{
          providerId: "provider_fake_local",
          label: "Local",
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
      },
      runId: "run_prr_001",
      taskId: "task_prr_001",
      providerId: "provider_fake_local",
      modelFamily: "fake-local",
      credentialRef: { credentialRefId: "agent_credref_fake_local", providerId: "provider_fake_local", kind: "local-no-secret" },
      derivativeStore: store,
      handoffStore: store,
      prrRequestId: "prr_req_001",
      correspondenceId: "corr_prr_001",
      jurisdictionRuleRefs: [rule],
      followUpApprovalPreview: {
        provider: "gmail",
        messageSourceEventId: "evt_prr_created_001",
        message: {
          from: "investigator@example.org",
          to: ["records@example.gov"],
          cc: [],
          subject: "synthetic follow-up",
          subjectHash: `sha256:${createHash("sha256").update("synthetic follow-up").digest("hex")}`,
          bodyHash: `sha256:${createHash("sha256").update("body").digest("hex")}`,
          renderedBodyHash: `sha256:${createHash("sha256").update("rendered").digest("hex")}`,
          attachments: [],
          requiresLegalConfirmation: false,
          providerIdempotencyKey: "followup_prr_req_001_corr_prr_001"
        },
        requestState: {
          requestCreatedEventId: "evt_prr_created_001",
          status: "sent",
          jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
          confirmedStalling: false,
          initialSentEventId: "evt_prr_initial_sent_001"
        },
        providerCapability: {
          provider: "gmail",
          canSend: true,
          canSync: true,
          canFetchAttachments: false,
          capabilityRef: `sha256:${createHash("sha256").update("gmail").digest("hex")}`
        },
        legalGateChecks: [{ id: "legal-confirmation-not-required", ready: true, locked: false, detail: "Routine follow-up does not require legal escalation confirmation." }],
        legalEvidenceBindings: [],
        lockSnapshot: [],
        projectionHighWaterMark: 1
      },
      scope,
      corpusClient: createFixtureHelixReadClient([{
        label: "Passage",
        row: {
          stableKey: "passage:ev_fee_001",
          _db: "ws_local_corpus",
          text: "the county quoted a counsel-rate review of 6000 email bodies",
          evidenceId: "ev_fee_001",
          contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222"
        }
      }]),
      promptArtifact: rendered,
      mountedPromptReadbackWitness,
      handoffAuthorityWitness: issueMountedSpecialistHandoffAuthorityWitness({
        authorityBinding: {
          workspaceIdentityHash: `sha256:${createHash("sha256").update("prr mounted workspace").digest("hex")}`,
          mountGeneration: "prr-mounted-generation-001",
          ledgerStoreIdentity: "prr-mounted-ledger-001",
          artifactStoreIdentity: "prr-mounted-artifacts-001",
          ledgerHighWaterEventId: started.id,
          policyHash: `sha256:${createHash("sha256").update("prr mounted policy").digest("hex")}`,
          activeLocksHash: `sha256:${createHash("sha256").update("prr mounted locks").digest("hex")}`
        },
        taskLifecycle: {
          taskId: "task_prr_001",
          attemptId: buildTaskAttemptId({ taskId: "task_prr_001", runType: "prr-negotiation", retryGeneration: 0 }),
          runId: "run_prr_001",
          runType: "prr-negotiation",
          retryGeneration: 0
        },
        revalidateCurrent: async () => undefined
      })
    });
    expect(workflow.handoff.status, workflow.handoff.safeSummary).toBe("ready-for-review");
    const projected = await buildResidentHandoffDto({
      runId: "run_prr_001",
      events: await ledger.readAll(),
      materialStore,
      manifestStore,
      authorityBinding: {
        workspaceIdentityHash: `sha256:${createHash("sha256").update("prr mounted workspace").digest("hex")}`,
        mountGeneration: "prr-mounted-generation-001",
        ledgerStoreIdentity: "prr-mounted-ledger-001",
        artifactStoreIdentity: "prr-mounted-artifacts-001",
        ledgerHighWaterEventId: started.id,
        policyHash: `sha256:${createHash("sha256").update("prr mounted policy").digest("hex")}`,
        activeLocksHash: `sha256:${createHash("sha256").update("prr mounted locks").digest("hex")}`
      }
    });
    const review = projected.artifactRefs.find((artifact) => artifact.investigativeReview !== undefined)?.investigativeReview;
    expect(review?.drafts.length, projected.lifecycle).toBeGreaterThan(0);
    expect(review?.feeFindings.length).toBeGreaterThan(0);
    expect(review?.costStrategy).toMatch(/two-stage-header-log/);
    expect(review?.oversight.length).toBeGreaterThan(0);
    expect(review?.enforcementOptions.length).toBeGreaterThan(0);
    expect(review?.blockedGates.length).toBeGreaterThan(0);
    const cockpit = cockpitFixture();
    const selectedRun = cockpit.selectedRun;
    if (selectedRun?.handoff === undefined || review === undefined) throw new Error("projected review missing");
    render(<AgentRunCockpit cockpit={{
      ...cockpit,
      selectedRun: {
        ...selectedRun,
        runId: "run_prr_001",
        handoff: {
          ...selectedRun.handoff,
          runId: "run_prr_001",
          outputArtifacts: projected.artifactRefs.map((artifact) => ({
            artifactId: artifact.artifactId,
            artifactKind: artifact.artifactKind,
            schemaId: artifact.schemaId,
            artifactHash: artifact.artifactHash,
            safeSummary: artifact.safeSummary,
            ...(artifact.investigativeReview === undefined ? {} : { investigativeReview: artifact.investigativeReview })
          }))
        }
      }
    }} />);
    const region = screen.getByRole("region", { name: "Agent run cockpit" });
    fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));
    expect(within(region).getByText(review.drafts[0]!.body)).toBeInTheDocument();
    expect(within(region).getByRole("list", { name: "Fee findings" })).toHaveTextContent(review.feeFindings[0]!);
    expect(within(region).getByLabelText("Cost strategy")).toHaveTextContent(review.costStrategy!);
    expect(within(region).getByRole("list", { name: "Oversight offices" })).toHaveTextContent(review.oversight[0]!);
    expect(within(region).getByRole("list", { name: "Enforcement options" })).toHaveTextContent(review.enforcementOptions[0]!);
    expect(within(region).getByRole("list", { name: "Blocked gates" })).toHaveTextContent(review.blockedGates[0]!);
  });

  it("wraps section header meta values instead of truncating them", () => {
    const longRunId = `run_${"a".repeat(80)}`;
    render(<AgentRunCockpit cockpit={cockpitFixture({ selectedRunId: longRunId })} />);

    const region = screen.getByRole("region", { name: "Agent run cockpit" });
    fireEvent.click(within(region).getByRole("tab", { name: "Run" }));

    const meta = within(region).getByText(longRunId);
    expect(meta).toHaveClass("break-all");
    expect(meta).not.toHaveClass("truncate");
  });

  it("renders run steps, pending approval refs, audit summaries, and handoff artifacts across tabs", () => {
    render(<AgentRunCockpit cockpit={cockpitFixture()} />);

    const region = screen.getByRole("region", { name: "Agent run cockpit" });

    fireEvent.click(within(region).getByRole("tab", { name: "Run" }));
    expect(within(region).getByText("step_report_draft")).toBeInTheDocument();
    expect(within(region).getAllByText("toolreq_provider_review").length).toBeGreaterThan(0);
    expect(within(region).getByText("lock_provider_review")).toBeInTheDocument();
    expect(within(region).getAllByText(/plan_report_done \| revision 0/).length).toBe(2);
    expect(within(region).getByText("evt_resident_plan_report")).toBeInTheDocument();
    expect(within(region).getByText(/1\. local\.report-outline/)).toBeInTheDocument();
    expect(within(region).getByText(/observation_report_done \| tool-result/)).toBeInTheDocument();
    expect(within(region).getByText("Draft outline artifact recorded for human review.")).toBeInTheDocument();
    expect(within(region).getByText("evt_resident_observation_report")).toBeInTheDocument();

    fireEvent.click(within(region).getByRole("tab", { name: "Audit" }));
    expect(within(region).getAllByText("provider_fake_local").length).toBeGreaterThan(0);
    expect(within(region).getAllByText("fake-local").length).toBeGreaterThan(0);
    expect(within(region).getByText("completed")).toBeInTheDocument();
    expect(within(region).getByText("sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBeInTheDocument();
    expect(within(region).getByText("12 input, 8 output, 20 total")).toBeInTheDocument();
    expect(within(region).getByText("task-run-history.v1")).toBeInTheDocument();
    expect(within(region).getByText("sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc")).toBeInTheDocument();
    expect(within(region).getByText("2 omissions")).toBeInTheDocument();
    expect(within(region).getByText("3 staleness inputs")).toBeInTheDocument();
    expect(within(region).getByText("mem_case_goal")).toBeInTheDocument();
    expect(within(region).getByText("0.82")).toBeInTheDocument();

    fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));
    expect(within(region).getByText("ready-for-review")).toBeInTheDocument();
    expect(within(region).getByText("Draft report outline ready for human review.")).toBeInTheDocument();
    expect(within(region).getByText("artifact_report_outline")).toBeInTheDocument();
    expect(within(region).getByText("report-outline | report-builder-handoff.v1")).toBeInTheDocument();
    expect(within(region).getByText("sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd")).toBeInTheDocument();
    expect(within(region).getByText("task-run-history.v1")).toBeInTheDocument();
    expect(within(region).getByText("toolreq_provider_review")).toBeInTheDocument();
    expect(within(region).getByText("human-review")).toBeInTheDocument();
    expect(within(region).getByText("Review draft report outline")).toBeInTheDocument();
  });

  it("selects run cards without substituting either run's detail, audit, or handoff", () => {
    render(<AgentRunCockpit cockpit={cockpitFixture()} />);

    const region = screen.getByRole("region", { name: "Agent run cockpit" });

    fireEvent.click(within(region).getByRole("button", { name: "Select run run_provider_review" }));
    fireEvent.click(within(region).getByRole("tab", { name: "Audit" }));

    expect(within(region).queryByRole("region", { name: "Active queued run" })).not.toBeInTheDocument();
    expect(within(region).queryByText("run_provider_review")).not.toBeInTheDocument();
    expect(within(region).queryByText("evidence-triage")).not.toBeInTheDocument();
    expect(within(region).getByText(/selected-run data is unavailable; queue summary was not substituted/i)).toBeInTheDocument();
    expect(within(region).queryByText("inv_report_done")).not.toBeInTheDocument();
    expect(within(region).queryByText("sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).not.toBeInTheDocument();

    fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));
    expect(within(region).queryByRole("region", { name: "Active queued run" })).not.toBeInTheDocument();
    expect(within(region).queryByText("run_provider_review")).not.toBeInTheDocument();
    expect(within(region).queryByText("Draft report outline ready for human review.")).not.toBeInTheDocument();
    expect(within(region).queryByText("artifact_report_outline")).not.toBeInTheDocument();
  });

  it("renders browser-safe sourced timeline and contradiction handoffs for the exact selected run", () => {
    for (const runType of ["timeline-builder", "contradiction-finder"] as const) {
      const { unmount } = render(<AgentRunCockpit cockpit={sourcedSelectedRunCockpit(runType)} />);
      const region = screen.getByRole("region", { name: "Agent run cockpit" });
      fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));

      const timeline = runType === "timeline-builder";
      expect(within(region).getByText(timeline
        ? "Sourced timeline with exact citations is ready for review."
        : "Contradiction candidates with exact paired sources are ready for review."
      )).toBeInTheDocument();
      expect(within(region).getByText(timeline
        ? "timeline-artifact | timeline-builder-handoff.v1"
        : "contradiction-candidate-dossier | contradiction-finder-handoff.v1"
      )).toBeInTheDocument();
      expect(within(region).getByText("Human review required")).toBeInTheDocument();
      expect(within(region).getAllByText("evidence-summary.v1").length).toBeGreaterThan(0);
      expect(within(region).getByText(timeline
        ? "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        : "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
      )).toBeInTheDocument();
      expect(within(region).queryByText(/raw source|provider body|authorization:/i)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("renders only the safe report preview IDs, exclusion categories, and approval requirements", () => {
    const base = cockpitFixture();
    if (base.selectedRun === undefined) throw new Error("report cockpit fixture requires a selected run");
    const cockpit = agentCockpitFromJson({
      ...base,
      selectedRun: {
        ...base.selectedRun,
        modelInvocations: [],
        reportPreview: {
          schemaVersion: "agent-report-public-safe-preview.v1",
          mode: "preview-only",
          includedEvidenceRefs: ["ev_source_public"],
          excludedEvidence: [{
            evidenceRef: "ev_source_private",
            categories: ["private"],
            approvalIds: ["human-approve-private-evidence-inclusion"]
          }],
          sensitiveOptInRequirements: [{
            evidenceRef: "ev_source_private",
            category: "private",
            approvalId: "human-approve-private-evidence-inclusion"
          }]
        }
      }
    });

    render(<AgentRunCockpit cockpit={cockpit} />);
    const region = screen.getByRole("region", { name: "Agent run cockpit" });
    fireEvent.click(within(region).getByRole("tab", { name: "Handoff" }));

    expect(within(region).getByRole("region", { name: "Public-safe report preview" })).toBeInTheDocument();
    expect(within(region).getByText("ev_source_public")).toBeInTheDocument();
    expect(within(region).getAllByText("ev_source_private").length).toBeGreaterThan(0);
    expect(within(region).getAllByText("private").length).toBeGreaterThan(0);
    expect(within(region).getAllByText("human-approve-private-evidence-inclusion").length).toBeGreaterThan(0);
    expect(JSON.stringify(cockpit.selectedRun)).not.toMatch(/private mailbox body|authorization: bearer|sk_live_/i);
    expect(within(region).queryByText(/private mailbox body|authorization: bearer|sk_live_/i)).not.toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: /include private|export|publish/i })).not.toBeInTheDocument();
  });
});

function sourcedSelectedRunCockpit(runType: "timeline-builder" | "contradiction-finder"): AgentCockpitDto {
  const base = cockpitFixture();
  const timeline = runType === "timeline-builder";
  const runId = timeline ? "run_timeline_browser_001" : "run_contradiction_browser_001";
  const taskId = timeline ? "task_timeline_browser_001" : "task_contradiction_browser_001";
  const artifactId = timeline ? "artifact_timeline_browser_001" : "artifact_contradiction_browser_001";
  const artifactHash = timeline
    ? "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    : "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
  const selectedRun = {
    runId,
    taskId,
    runType,
    state: "completed",
    startedAt: "2026-08-03T12:00:00.000Z",
    summary: timeline ? "Sourced timeline prepared." : "Contradiction candidates prepared.",
    currentStepCount: 1,
    modelInvocationCount: 1,
    pendingApprovalCount: 0,
    blockedReasonCount: 0,
    stepIds: [`step_${runId}_final_output`],
    pendingApprovalIds: [],
    blockedReasons: [],
    modelInvocations: [],
    contextPacks: [],
    planHistory: [],
    observationHistory: [],
    handoff: {
      schemaVersion: "agent-specialist-handoff.v1",
      handoffId: `handoff_${runId}_0123456789abcdef`,
      handoffRevision: 1,
      runType,
      runId,
      taskId,
      residentAgentId: "agent_default",
      generatedAt: "2026-08-03T12:01:00.000Z",
      status: "ready-for-review",
      safeSummary: timeline
        ? "Sourced timeline with exact citations is ready for review."
        : "Contradiction candidates with exact paired sources are ready for review.",
      contextPackRefs: [{
        contextPackId: "evidence-summary.v1",
        version: 1,
        contentHash: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        sizeBytes: 128,
        generatedAt: "2026-08-03T12:00:00.000Z",
        safeSummary: "Exact evidence identities and content hashes.",
        provenanceRefs: ["evt_browser_source_001"],
        sourceEventIds: ["evt_browser_source_001"]
      }],
      promptArtifactHash: "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      outputArtifacts: [{
        artifactId,
        artifactKind: timeline ? "timeline-artifact" : "contradiction-candidate-dossier",
        schemaId: timeline ? "timeline-builder-handoff.v1" : "contradiction-finder-handoff.v1",
        artifactHash,
        safeSummary: timeline
          ? "Local sourced timeline; advisory only."
          : "Local contradiction candidates; advisory only."
      }],
      toolRequestIds: [],
      approvalRequirements: [],
      nextSafeActions: [{
        actionId: `action_${runId}_review`,
        label: "Human review required",
        kind: "review",
        effect: "none",
        artifactId
      }]
    }
  };
  return agentCockpitFromJson({
    ...base,
    runQueue: [{
      runId,
      taskId,
      runType,
      state: "completed",
      startedAt: "2026-08-03T12:00:00.000Z",
      summary: selectedRun.summary,
      currentStepCount: 1,
      modelInvocationCount: 1,
      pendingApprovalCount: 0,
      blockedReasonCount: 0
    }],
    selectedRun
  });
}

function cockpitFixture(input: {
  readonly includeSelectedRun?: boolean;
  readonly selectedRunId?: string;
} = {}): AgentCockpitDto {
  return cockpitFixtureWithOptions(input);
}

function cockpitFixtureWithOptions(input: {
  readonly includeSelectedRun?: boolean;
  readonly selectedRunId?: string;
} = {}): AgentCockpitDto {
  const selectedRunId = input.selectedRunId ?? "run_report_done";
  const selectedRun = input.includeSelectedRun === false ? undefined : {
    runId: selectedRunId,
    taskId: "task_unstarted",
    runType: "report-builder",
    state: "completed",
    startedAt: "2026-07-09T12:01:30.000Z",
    summary: "Draft report outline produced.",
    currentStepCount: 1,
    modelInvocationCount: 2,
    pendingApprovalCount: 0,
    blockedReasonCount: 0,
    stepIds: ["step_report_draft"],
    pendingApprovalIds: ["toolreq_provider_review"],
    blockedReasons: ["lock_provider_review"],
    modelInvocations: [
      {
        invocationId: "inv_report_done",
        providerId: "provider_fake_local",
        modelFamily: "fake-local",
        status: "completed",
        inputArtifactHash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        outputArtifactHash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        omissionCount: 2,
        usageSummary: "12 input, 8 output, 20 total"
      },
      {
        invocationId: "inv_report_retry",
        providerId: "provider_fake_local",
        modelFamily: "fake-local",
        status: "failed",
        inputArtifactHash: "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        omissionCount: 0,
        failureCategory: "model-output-invalid",
        retryable: true
      }
    ],
    contextPacks: [
      {
        contextPackId: "task-run-history.v1",
        contentHash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        safeSummary: "Prior agent task history.",
        generatedAt: "2026-07-09T12:01:00.000Z",
        provenanceRefs: ["evt_task_history_001", "evt_task_history_002", "evt_task_history_003"],
        stalenessInputCount: 3,
        sourceEventIds: ["evt_task_history_001"],
        artifactHashes: ["sha256:9999999999999999999999999999999999999999999999999999999999999999"]
      }
    ],
    planHistory: [
      {
        eventId: "evt_resident_plan_report",
        runId: selectedRunId,
        taskId: "task_unstarted",
        attemptId: "attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        planId: "plan_report_done",
        planRevision: 0,
        recordedAt: "2026-07-09T12:01:31.000Z",
        steps: [
          {
            ordinal: 1,
            purpose: "Prepare a local draft outline.",
            toolId: "local.report-outline",
            expectedSafeOutputClass: "derivative"
          }
        ]
      }
    ],
    observationHistory: [
      {
        eventId: "evt_resident_observation_report",
        runId: selectedRunId,
        taskId: "task_unstarted",
        attemptId: "attempt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        observationId: "observation_report_done",
        planId: "plan_report_done",
        planRevision: 0,
        stepOrdinal: 1,
        kind: "tool-result",
        safeSummary: "Draft outline artifact recorded for human review.",
        artifactHashes: ["sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"],
        toolRequestId: "toolreq_provider_review",
        recordedAt: "2026-07-09T12:01:40.000Z"
      }
    ],
    handoff: {
      schemaVersion: "agent-specialist-handoff.v1",
      handoffId: "handoff_run_report_done_0123456789abcdef",
      handoffRevision: 1,
      runType: "report-builder",
      runId: selectedRunId,
      taskId: "task_unstarted",
      residentAgentId: "agent_default",
      generatedAt: "2026-07-09T12:02:00.000Z",
      status: "ready-for-review",
      safeSummary: "Draft report outline ready for human review.",
      contextPackRefs: [
        {
          contextPackId: "task-run-history.v1",
          version: 1,
          contentHash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
          sizeBytes: 120,
          generatedAt: "2026-07-09T12:01:00.000Z",
          safeSummary: "Prior agent task history.",
          provenanceRefs: ["evt_task_history_001"],
          sourceEventIds: ["evt_task_history_001"],
          artifactHashes: ["sha256:9999999999999999999999999999999999999999999999999999999999999999"]
        }
      ],
      outputArtifacts: [
        {
          artifactId: "artifact_report_outline",
          artifactKind: "report-outline",
          schemaId: "report-builder-handoff.v1",
          artifactHash: "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
          safeSummary: "Local draft outline artifact."
        }
      ],
      toolRequestIds: ["toolreq_provider_review"],
      approvalRequirements: [
        {
          approvalClass: "human-review",
          reason: "Human review before use.",
          toolRequestId: "toolreq_provider_review"
        }
      ],
      nextSafeActions: [
        {
          actionId: "action_review_report_outline",
          label: "Review draft report outline",
          kind: "review",
          effect: "none",
          artifactId: "artifact_report_outline"
        }
      ]
    }
  };

  const specialists = buildAgentCockpit({
    status: runtimeUnavailableAgentStatus({ generatedAt: "2026-07-09T12:10:00.000Z" }),
    generatedAt: "2026-07-09T12:10:00.000Z"
  }).specialists;
  const specialistsWithVisibleBlockers = {
    ...specialists,
    readiness: specialists.readiness.map((readiness) =>
      readiness.runType === "contradiction-finder"
        ? {
            ...readiness,
            staleContextPackIds: ["timeline-draft-summary.v1"],
            missingProjectionHighWaterMarkIds: ["accepted-graph-projection.v1"],
            missingProvenanceContextPackIds: ["workspace-runtime-status.v1"],
            nextSafeActions: [
              ...readiness.nextSafeActions,
              "refresh projection freshness for timeline-draft-summary.v1",
              "refresh projection freshness for accepted-graph-projection.v1"
            ]
          }
        : readiness
    )
  };

  return agentCockpitFromJson({
    schemaVersion: "agent-cockpit.v1",
    generatedAt: "2026-07-09T12:10:00.000Z",
    summary: {
      activeTaskCount: 2,
      activeRunCount: 2,
      pendingApprovalCount: 1,
      activeLockCount: 1,
      mergeAfterScheduler: true
    },
    taskQueue: [
      {
        taskId: "task_provider_review",
        title: "Review provider approval",
        priority: "normal",
        status: "waiting-for-approval",
        createdAt: "2026-07-09T12:00:00.000Z",
        runId: "run_provider_review"
      },
      {
        taskId: "task_unstarted",
        title: "Draft report outline",
        priority: "high",
        status: "queued",
        createdAt: "2026-07-09T12:01:00.000Z"
      }
    ],
    runQueue: [
      {
        runId: "run_report_done",
        taskId: "task_unstarted",
        runType: "report-builder",
        state: "completed",
        startedAt: "2026-07-09T12:01:30.000Z",
        summary: "Draft report outline produced.",
        currentStepCount: 1,
        modelInvocationCount: 2,
        pendingApprovalCount: 0,
        blockedReasonCount: 0
      },
      {
        runId: "run_provider_review",
        taskId: "task_provider_review",
        runType: "evidence-triage",
        state: "running",
        startedAt: "2026-07-09T12:00:30.000Z",
        currentStepCount: 1,
        modelInvocationCount: 1,
        pendingApprovalCount: 1,
        blockedReasonCount: 1
      }
    ],
    ...(selectedRun === undefined ? {} : { selectedRun }),
    needsNext: [
      {
        kind: "approval",
        severity: "action-required",
        label: "Review provider byte-transfer approval",
        relatedTaskId: "task_provider_review",
        relatedRunId: "run_provider_review",
        relatedToolRequestId: "toolreq_provider_review",
        safeAction: "review-approval"
      },
      {
        kind: "handoff",
        severity: "info",
        label: "Review report-builder handoff",
        relatedTaskId: "task_unstarted",
        relatedRunId: "run_report_done",
        safeAction: "review-handoff"
      }
    ],
    memorySnippets: [
      {
        memoryId: "mem_case_goal",
        scope: "investigation",
        summary: "Keep PRR drafts human-reviewed.",
        createdAt: "2026-07-09T12:00:10.000Z",
        sourceEventIds: ["evt_memory_source_001"],
        artifactHashes: ["sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"],
        confidence: 0.82
      }
    ],
    forbiddenDirectEffects: [
      "provider-byte-transfer",
      "prr-send-followup",
      "export-publication",
      "destructive-repair",
      "legal-escalation",
      "lock-clearing",
      "accepted-graph-review",
      "legacy-raw-import",
      "legacy-staging-execution"
    ],
    specialists: specialistsWithVisibleBlockers
  });
}

function projectedNegotiationReadModel() {
  const events = cockpitPrrLedgerEvents();
  for (const event of events) {
    const parsed = validateKnowledgeEvent(event);
    if (!parsed.success) throw new Error(parsed.error.message);
  }
  const projection = buildPrrProjection(events);
  const request = projectPrrRequests(events).get("prr_req_001");
  if (request === undefined) throw new Error("projected request missing");
  const timeline = projection.timelineForRequest("prr_req_001");
  const sourceEventIds = timeline.map((entry) => entry.eventId);
  return buildPrrReadModelContextPack({
    generatedAt: "2026-07-10T01:00:00.000Z",
    scope: { kind: "prr-request", id: "prr_req_001" },
    request,
    timeline,
    requestStream: {
      requestCreatedEventId: sourceEventIds[0]!,
      streamHeadEventId: sourceEventIds[sourceEventIds.length - 1]!,
      streamHighWaterMark: timeline.length,
      sourceEventIds
    },
    projectionHighWaterMark: timeline.length,
    workspace: { totalPrrRequestCount: 1 },
    correspondenceHashes: [{
      id: "corr_prr_001_body",
      contentHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      sourceEventId: "evt_prr_initial_sent_001"
    }],
    evidenceHashes: [{
      id: "ev_fee_001",
      contentHash: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      sourceEventId: "evt_prr_reply_001"
    }],
    gates: [],
    sizeBudgetBytes: 262_144
  }).payload;
}

function cockpitPrrLedgerEvents(): KnowledgeEvent[] {
  const context = {
    actor: { id: "actor_system", kind: "system" as const, label: "cockpit projection" },
    occurredAt: "2026-06-01T12:00:00.000Z",
    correlationId: "corr_cockpit_prr",
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0", "florida-public-records": "0.1.0" }
  };
  const pack = { name: "florida-public-records", version: "0.1.0" };
  return [
    {
      id: "evt_prr_created_001",
      type: "prr.request.created",
      version: 1,
      streamId: "prr_req_001",
      sequence: 1,
      context,
      payload: {
        prrRequestId: "prr_req_001",
        jurisdictionPack: pack,
        agencyKind: "county-department",
        agency: { name: "example county" },
        requester: { name: "example requester" },
        requestText: "the county quoted a counsel-rate review of 6000 email bodies",
        status: "draft"
      }
    },
    {
      id: "evt_prr_fee_001",
      type: "prr.fee.estimated",
      version: 1,
      streamId: "prr_req_001",
      sequence: 2,
      context: { ...context, occurredAt: "2026-06-20T12:00:00.000Z", causationId: "evt_prr_created_001" },
      payload: {
        prrRequestId: "prr_req_001",
        amountCents: 1_800_000,
        currency: "USD",
        sourceEvidenceId: "ev_fee_001",
        evidenceIds: ["ev_fee_001"],
        requesterCategory: "other",
        rateRole: "general-counsel",
        reviewHours: 120,
        hourlyRateCents: 15_000,
        format: "email-body-review",
        emailsReviewed: 6000,
        extensiveUseAsserted: true,
        itemized: false
      }
    },
    {
      id: "evt_prr_initial_sent_001",
      type: "prr.request.sent",
      version: 1,
      streamId: "prr_req_001",
      sequence: 3,
      context: {
        ...context,
        actor: { id: "actor_investigator", kind: "human" as const, label: "investigator" },
        occurredAt: "2026-06-01T12:00:00.000Z",
        causationId: "evt_prr_created_001"
      },
      payload: {
        prrRequestId: "prr_req_001",
        correspondenceId: "corr_prr_001",
        provider: "gmail",
        providerMessageId: "msg_prr_001",
        idempotencyKey: "idem_prr_001",
        subject: "request for the mailbox export",
        bodyHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
        attachmentEvidenceIds: [],
        sentAt: "2026-06-01T12:00:00.000Z",
        approvedBy: "actor_investigator",
        rawMetadata: {}
      }
    },
    {
      id: "evt_prr_reply_001",
      type: "prr.correspondence.received",
      version: 1,
      streamId: "prr_req_001",
      sequence: 4,
      context: { ...context, occurredAt: "2026-06-20T12:00:00.000Z", causationId: "evt_prr_initial_sent_001" },
      payload: {
        prrRequestId: "prr_req_001",
        correspondenceId: "corr_prr_002",
        provider: "gmail",
        providerMessageId: "msg_prr_002",
        subject: "counsel-rate quote for 6000 email bodies",
        from: { name: "example county" },
        receivedAt: "2026-06-20T12:00:00.000Z",
        evidenceIds: ["ev_fee_001"]
      }
    }
  ] as KnowledgeEvent[];
}
