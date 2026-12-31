// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buildPrrProjection } from "../../prr/src/projection.js";
import { buildPrrWorkspaceDto } from "../../prr/src/read-api.js";
import { prrWorkspaceSeedEvents } from "../../prr/src/workspace-seed.js";
import { App } from "../src/App.js";
import { createStaticAgentAdapter, runtimeUnavailableAgentStatus } from "../src/agent/agent-adapter.js";
import type { EvidenceWorkspaceDto } from "../src/evidence/evidence-types.js";
import { createMagiApiClient } from "../src/magi/magi-api.js";
import type { MagiApiClient } from "../src/magi/magi-types.js";

const HASH_ALPHA = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as const;
const HASH_BETA = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as const;
const HASH_EXT = "sha256:3333333333333333333333333333333333333333333333333333333333333333" as const;

function sampleEvidenceWorkspace(): EvidenceWorkspaceDto {
  return {
    schemaVersion: "evidence-workspace.v1",
    status: "ready",
    sourceHighWaterMark: 42,
    items: [
      {
        evidenceId: "ev_alpha_01",
        contentHash: HASH_ALPHA,
        mediaType: "application/pdf",
        sizeBytes: 48_120,
        source: { kind: "local-directory", label: "Synthetic Transit Production" },
        sourceCollections: [{ sourceCollectionId: "src_transit_01", label: "Synthetic Transit" }],
        importBatchIds: ["imp_001"],
        occurrences: [
          {
            occurrenceId: "occ_001",
            sourceCollectionId: "src_transit_01",
            scanBatchId: "scan_001",
            sourcePath: "productions/contract-ledger-2026.pdf",
            contentHash: HASH_ALPHA,
            sizeBytes: 48_120,
            status: "new"
          }
        ],
        parseJobs: [
          {
            parseJobId: "parse_ocr_01",
            sourceCollectionId: "src_transit_01",
            importBatchId: "imp_001",
            lane: "provider",
            parser: { name: "mistral-ocr", version: "2.0.0" },
            state: "succeeded",
            coverageStatus: "complete",
            derivative: { contentHash: HASH_EXT, mediaType: "application/vnd.cestus.extraction+json" }
          }
        ],
        governanceTags: [
          {
            tag: "contains_pii",
            confidence: 1,
            rationale: "Contains redacted contact field.",
            source: "human",
            status: "active",
            eventId: "evt_gov_01"
          }
        ],
        quarantined: false,
        quarantineLockLevels: [],
        tombstoned: false,
        linkedReferences: [{ kind: "prr", id: "prr_synth_01", eventIds: ["evt_link_01"] }],
        provenanceComplete: true,
        selectableForAssertionCandidate: true,
        blockingReasons: []
      },
      {
        evidenceId: "ev_quar_02",
        contentHash: HASH_BETA,
        mediaType: "text/plain",
        sizeBytes: 2_048,
        source: { kind: "local-directory", label: "Quarantined Drop" },
        sourceCollections: [{ sourceCollectionId: "src_transit_01", label: "Synthetic Transit" }],
        importBatchIds: ["imp_001"],
        occurrences: [
          {
            occurrenceId: "occ_002",
            sourceCollectionId: "src_transit_01",
            scanBatchId: "scan_001",
            sourcePath: "productions/withheld-note.txt",
            contentHash: HASH_BETA,
            sizeBytes: 2_048,
            status: "new"
          }
        ],
        parseJobs: [],
        governanceTags: [
          {
            tag: "credential_risk",
            confidence: 1,
            rationale: "Quarantined pending clearance.",
            source: "human",
            status: "active",
            eventId: "evt_gov_02"
          }
        ],
        quarantined: true,
        quarantineLockLevels: ["all"],
        tombstoned: false,
        linkedReferences: [],
        provenanceComplete: true,
        selectableForAssertionCandidate: false,
        blockingReasons: ["Quarantined evidence is excluded from ordinary assertion preparation."]
      }
    ],
    assertionCandidates: [],
    diagnostics: [],
    governance: {
      schemaVersion: "evidence-governance-workspace.v1",
      reviews: [
        {
          evidenceRef: "ev_alpha_01",
          classificationStatus: "succeeded",
          proposedTags: [],
          humanDecisions: [
            {
              tag: "contains_pii",
              action: "affirm",
              rationale: "Contains redacted contact field.",
              reviewedBy: "operator_test",
              eventRef: "evt_gov_01"
            }
          ],
          diagnostics: []
        } as never,
        {
          evidenceRef: "ev_quar_02",
          classificationStatus: "succeeded",
          proposedTags: [],
          humanDecisions: [],
          diagnostics: []
        } as never
      ],
      exportPreview: {
        schemaVersion: "governance-export-preview.v1",
        includedEvidence: [],
        excludedEvidence: [
          {
            evidenceRef: "ev_quar_02",
            reasons: ["Quarantined evidence excluded."],
            requiredApprovals: []
          }
        ],
        diagnostics: []
      } as never
    }
  };
}

function createMockApi(overrides: Partial<MagiApiClient> = {}): MagiApiClient {
  const staticAgent = createStaticAgentAdapter({
    ...runtimeUnavailableAgentStatus({ generatedAt: "2026-10-15T12:00:00.000Z" }),
    identityLifecycle: {
      schemaVersion: "resident-identity-lifecycle.v1",
      state: "ready",
      residentAgentId: "agent_default",
      workspaceId: "ws_synth",
      initialized: true,
      eventIds: ["evt_init_01"],
      safeMessage: "Resident identity ready.",
      allowedRepairActions: []
    },
    diagnostics: []
  });
  const prrWorkspace = buildPrrWorkspaceDto(buildPrrProjection(prrWorkspaceSeedEvents), {
    now: "2026-10-15T12:00:00.000Z"
  });
  const evidenceWorkspace = sampleEvidenceWorkspace();

  return {
    establishLocalSession: vi.fn(async () => ({ authenticated: true, status: 200 })),
    clearLocalSession: vi.fn(async () => undefined),
    loadWorkspaceStatus: vi.fn(async () => ({
      state: "ready" as const,
      workspaceId: "ws_synth",
      label: "Synthetic Corridor Investigation",
      operatorLabel: "Operator One"
    })),
    loadOperatorStatus: vi.fn(async () => ({
      schemaVersion: "operator-status.v1" as const,
      generatedAt: "2026-10-15T12:00:00.000Z",
      runtime: { available: true, storageStrategy: "portable-workspace", bindMode: "loopback", workspaceMounted: true, safeMessage: "Ready" },
      summary: { overallState: "ready" as const, blockedCount: 0, actionRequiredCount: 0, degradedCount: 0 },
      sections: [],
      safeActions: []
    })),
    loadEvidenceWorkspace: vi.fn(async () => evidenceWorkspace),
    searchEvidence: vi.fn(async () => ({
      total: 1,
      limit: 20,
      offset: 0,
      results: [
        {
          evidenceId: "ev_alpha_01",
          extractionId: "parse_ocr_01",
          passageIndex: 0,
          locator: { kind: "pdf" as const, page: 2, block: 1, start: 0, end: 94 },
          snippet: "CONTRACT-9941 awarded to Acme Logistics with [REDACTED — PII] contact line.",
          label: "productions/contract-ledger-2026.pdf"
        }
      ]
    })),
    readEvidenceContent: vi.fn(async (evidenceId: string) => ({
      item: evidenceWorkspace.items.find((i) => i.evidenceId === evidenceId) ?? evidenceWorkspace.items[0]!,
      extractionHash: HASH_EXT,
      provenanceEventIds: ["evt_ing_01", "evt_parse_01"],
      extraction: {
        schemaVersion: "evidence-extraction.v1" as const,
        extractionId: "parse_ocr_01",
        evidenceId,
        sourceContentHash: HASH_ALPHA,
        format: "pdf" as const,
        extractor: { name: "mistral-ocr", version: "2.0.0", engine: "mistral-ocr", engineVersion: "2.0.0" },
        text: "CONTRACT-9941 awarded to Acme Logistics with [REDACTED — PII] contact line.",
        passages: [
          {
            text: "CONTRACT-9941 awarded to Acme Logistics with [REDACTED — PII] contact line.",
            locator: { kind: "pdf" as const, page: 2, block: 1, start: 0, end: 75 }
          }
        ]
      },
      extractions: [
        {
          extractionId: "parse_ocr_01",
          contentHash: HASH_EXT,
          completedAt: "2026-10-15T11:30:00.000Z",
          parser: { name: "mistral-ocr", version: "2.0.0" }
        }
      ],
      failures: []
    })),
    readEvidenceOriginal: vi.fn(async (evidenceId: string) => ({
      evidenceId,
      contentHash: HASH_ALPHA,
      mediaType: "text/plain",
      base64: btoa("Original verified text")
    })),
    appendGovernanceReview: vi.fn(async () => ({ workspace: evidenceWorkspace })),
    recordInitialClassification: vi.fn(async () => ({ ok: true as const })),
    prepareAssertionCandidate: vi.fn(async () => ({ candidate: {} as never, workspace: evidenceWorkspace })),
    loadIngestionState: vi.fn(async () => ({
      workspace: { mounted: true, workspaceId: "ws_synth", label: "Synthetic", diagnostics: [] },
      sources: [{
        sourceCollectionId: "src_transit_01",
        label: "Synthetic Transit",
        rootUri: "file:///tmp/synth",
        registeredAt: "2026-10-01T00:00:00.000Z",
        scanBatchIds: [],
        importBatchIds: [],
        diagnosticIds: []
      }],
      jobs: []
    })),
    registerSource: vi.fn(async () => ({ ok: false as const, error: { code: "INGESTION_RUNTIME_INTERNAL", message: "noop", allowedRepairActions: [], diagnostics: [] } })),
    dryRunScan: vi.fn(async () => ({ ok: false as const, error: { code: "INGESTION_RUNTIME_INTERNAL", message: "noop", allowedRepairActions: [], diagnostics: [] } })),
    approveRawImport: vi.fn(async () => ({ ok: false as const, error: { code: "INGESTION_RUNTIME_INTERNAL", message: "noop", allowedRepairActions: [], diagnostics: [] } })),
    importApproved: vi.fn(async () => ({ ok: false as const, error: { code: "INGESTION_RUNTIME_INTERNAL", message: "noop", allowedRepairActions: [], diagnostics: [] } })),
    runLocalParsing: vi.fn(async () => ({ jobs: [] })),
    retryIngestionJob: vi.fn(async () => ({ ok: false as const, error: { code: "INGESTION_RUNTIME_INTERNAL", message: "noop", allowedRepairActions: [], diagnostics: [] } })),
    recomposeMistralOcr: vi.fn(async () => ({
      ok: true,
      recomposedEvidenceIds: ["ev_alpha_01"],
      skippedEvidenceIds: [],
      eventIds: ["evt_recomp_01"]
    })),
    reparseWorkbooks: vi.fn(async () => ({
      ok: true,
      upgradedEvidenceIds: ["ev_alpha_01"],
      skippedEvidenceIds: [],
      eventIds: ["evt_reparse_01"]
    })),
    loadAgentBundle: vi.fn(async () => ({
      status: await staticAgent.loadStatus(),
      cockpit: await staticAgent.loadCockpit(),
      approvals: await staticAgent.loadApprovalCockpit()
    })),
    createAgentTask: vi.fn(async (input) => ({ ok: true as const, taskId: input.taskId })),
    runSourcedInvestigation: vi.fn(async (input) => ({
      recorded: {
        handoff: {
          schemaVersion: "agent-specialist-handoff.v1" as const,
          handoffId: "handoff_cf_01",
          handoffRevision: 1,
          runType: input.runType,
          runId: input.runId,
          taskId: input.taskId,
          residentAgentId: "agent_default" as const,
          generatedAt: "2026-10-15T12:05:00.000Z",
          status: "ready-for-review" as const,
          safeSummary: "Invoice total in ev_alpha_01#p0 diverges from ledger cap by 18%.",
          contextPackRefs: [],
          outputArtifacts: [
            {
              artifactId: "art_cf_01",
              artifactKind: "contradiction-report",
              schemaId: "contradiction-finder.v1",
              artifactHash: HASH_ALPHA,
              safeSummary: "Cross-document discrepancy verified on ev_alpha_01#p0."
            }
          ],
          toolRequestIds: [],
          approvalRequirements: [],
          nextSafeActions: []
        }
      },
      multiTurn: {
        protocolVersion: "investigative-multiturn.v1" as const,
        enabled: true,
        maxFollowUpTurns: "maxFollowUpTurns" in input ? (input.maxFollowUpTurns ?? 0) : 0,
        turnsUsed: 3,
        followUpTurnsUsed: 2,
        queriesExecuted: [
          { turn: 1, kind: "search_passages" as const, returnedCount: 4 },
          { turn: 2, kind: "connection_paths" as const, returnedCount: 2 }
        ],
        newPassagesOffered: 6,
        newEvidenceIdsDiscovered: ["ev_alpha_01"],
        cumulativeFollowUpBytes: 8192,
        multiDocHubHintsOffered: 5,
        perTurnLatencyMs: [420, 510, 390],
        stoppedReason: "final-output" as const
      }
    })),
    approveToolRequest: vi.fn(async () => undefined),
    denyToolRequest: vi.fn(async () => undefined),
    pauseResidentWork: vi.fn(async () => undefined),
    resumeResidentWork: vi.fn(async () => undefined),
    retryAgentTask: vi.fn(async () => undefined),
    cancelAgentTask: vi.fn(async () => undefined),
    loadRequestsWorkspace: vi.fn(async () => prrWorkspace),
    createDraftRequest: vi.fn(async () => ({
      ok: true as const,
      prrRequestId: "prr_new_01",
      committedEventIds: ["evt_prr_01"],
      workspace: prrWorkspace
    })),
    recordAgencyResponse: vi.fn(async () => ({ ok: true, action: "response", externalEffect: "none" as const, autonomousSend: false as const, approvalRequired: false, committedEventIds: [], workspace: prrWorkspace })),
    recordFeeEstimate: vi.fn(async () => ({ ok: true, action: "fee", externalEffect: "none" as const, autonomousSend: false as const, approvalRequired: false, committedEventIds: [], workspace: prrWorkspace })),
    draftFeeChallenge: vi.fn(async () => ({ ok: true, action: "draft-fee-challenge", externalEffect: "none" as const, autonomousSend: false as const, approvalRequired: true, committedEventIds: [], workspace: prrWorkspace })),
    draftElectedOfficialEscalation: vi.fn(async () => ({ ok: true, action: "draft-escalation", externalEffect: "none" as const, autonomousSend: false as const, approvalRequired: true, committedEventIds: [], workspace: prrWorkspace })),
    approveFeeChallenge: vi.fn(async () => ({ ok: true, action: "approve-fee-challenge", externalEffect: "none" as const, autonomousSend: false as const, approvalRequired: true, committedEventIds: [], workspace: prrWorkspace })),
    approveElectedOfficialEscalation: vi.fn(async () => ({ ok: true, action: "approve-escalation", externalEffect: "none" as const, autonomousSend: false as const, approvalRequired: true, committedEventIds: [], workspace: prrWorkspace })),
    loadOntologyWorkspace: vi.fn(async () => ({
      workspace: {
        schemaVersion: "ontology-workspace.v1" as const,
        status: "ready" as const,
        sourceHighWaterMark: 42,
        entities: [],
        relationships: [],
        assertions: [],
        diagnostics: []
      }
    })),
    loadOntologyKnowledge: vi.fn(async () => ({
      knowledge: {
        revision: 42,
        cases: [],
        entities: [],
        bindings: [],
        memberships: [],
        proposals: [
          {
            assertionId: "as_prop_01",
            predicate: "awarded",
            reviewState: "proposed"
          } as never
        ],
        schemas: [],
        diagnostics: []
      } as never
    })),
    syncOntologyProjection: vi.fn(async () => ({ ok: true, message: "Helix projection synchronized." })),
    rebuildOntologyProjection: vi.fn(async () => ({
      ok: true,
      status: { status: "running" as const, jobId: "rb_mock_01", startedAt: "2026-10-15T12:00:00.000Z" }
    })),
    getOntologyRebuildStatus: vi.fn(async () => ({
      status: { status: "idle" as const }
    })),
    queryConnectionPaths: vi.fn(async () => ({
      data: {
        ok: true as const,
        databaseName: "ws_synth",
        totalCount: 1,
        omittedCount: 0,
        truncated: false,
        paths: [
          {
            pathId: "path_01",
            hopCount: 2,
            viaShortestPath: true,
            source: { engineId: "n1", label: "IdentifierHub", stableKey: "hub:vendor:acme", displayLabel: "Acme Logistics" },
            target: { engineId: "n2", label: "IdentifierHub", stableKey: "hub:agency:transit", displayLabel: "Synthetic Transit" },
            nodes: [],
            hops: [
              {
                hopIndex: 1,
                edgeLabel: "LINKED_TO_HUB",
                edgeStableKey: "e1",
                direction: "out" as const,
                from: { engineId: "n1", label: "IdentifierHub", stableKey: "hub:vendor:acme", displayLabel: "Acme Logistics" },
                to: { engineId: "n2", label: "IdentifierHub", stableKey: "hub:agency:transit", displayLabel: "Synthetic Transit" },
                sourceEventIds: ["evt_ing_01"]
              }
            ],
            evidenceRefs: [
              {
                evidenceId: "ev_alpha_01",
                documentId: "doc_alpha_01",
                contentHash: HASH_ALPHA,
                sourceEventIds: ["evt_ing_01"]
              }
            ],
            agencies: ["Synthetic Transit"],
            hubKeys: ["hub:vendor:acme", "hub:agency:transit"]
          }
        ]
      }
    })),
    explainOntologyQuery: vi.fn(async () => ({
      data: {
        ok: true as const,
        databaseName: "ws_synth",
        mode: "watermark" as const,
        ledgerRevision: 42,
        helixRevision: 42,
        synced: true,
        explainSupported: true,
        plan: { index: "IdentifierHub.stableKey", strategy: "point-read" },
        diagnostics: ["Live /v2/query/explain plan returned from Helix."]
      }
    })),
    executeKnowledgeCommand: vi.fn(async () => ({ ok: true, message: "Human graph review recorded." })),
    previewReportExport: vi.fn(async () => ({ ok: true, status: "preview", publishable: false, reasons: [] })),
    recordReportExportChecklist: vi.fn(async () => ({ ok: true, status: "recorded", publishable: true, reasons: [] })),
    generateReportExport: vi.fn(async () => ({ ok: true, status: "exported", publishable: true, reasons: [] })),
    ...overrides
  };
}

describe("MAGI Matisse Console end-to-end UI behavior", () => {
  it("renders all 4 views, corpus search/filter, and 1-click OPEN IN READER jump", async () => {
    const api = createMockApi();
    render(<App api={api} />);

    expect(await screen.findByText("01 CORPUS // EVIDENCE LEDGER INDEX")).toBeInTheDocument();
    expect(screen.getByText("MELCHIOR // HELIX WATERMARK")).toBeInTheDocument();
    expect(screen.getByText("BALTHASAR // SPECIALISTS AUDIT")).toBeInTheDocument();
    expect(screen.getByText("CASPER // GOVERNANCE & PRR")).toBeInTheDocument();
    const corpusTable = screen.getByLabelText("Evidence corpus index");
    expect(within(corpusTable).getByText("productions/contract-ledger-2026.pdf")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("SEARCH EXTRACTED PASSAGES..."), {
      target: { value: "CONTRACT-9941" }
    });
    fireEvent.click(screen.getByRole("button", { name: "SEARCH" }));

    const hits = await screen.findByLabelText("Passage search results");
    expect(within(hits).getByText(/CONTRACT-9941 awarded to Acme Logistics/)).toBeInTheDocument();

    fireEvent.click(within(hits).getByRole("button", { name: "OPEN IN READER" }));
    expect(await screen.findByText("02 READER // DOCUMENT & OCR ROOM")).toBeInTheDocument();
    expect(await screen.findByText("[REDACTED — PII]")).toBeInTheDocument();
    expect(screen.getByText("PII / WITHHELD REDACTION ENFORCED")).toBeInTheDocument();
  });

  it("enforces fail-closed quarantine banner and triggers zero-cost OCR recovery in 02 READER", async () => {
    const api = createMockApi();
    render(<App api={api} initialView="reader" />);

    expect(await screen.findByText("02 READER // DOCUMENT & OCR ROOM")).toBeInTheDocument();
    expect(await screen.findByText(/CONTRACT-9941 awarded to Acme Logistics/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "RECOMPOSE OCR (ZERO-COST)" }));
    await waitFor(() => {
      expect(api.recomposeMistralOcr).toHaveBeenCalledWith({ evidenceId: "ev_alpha_01" });
    });
    expect(await screen.findByText(/Zero-cost OCR recomposition succeeded/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("ACTIVE RECORD"), {
      target: { value: "ev_quar_02" }
    });
    expect(await screen.findByText("QUARANTINED — FAIL CLOSED")).toBeInTheDocument();
    expect(screen.getByText(/CONTENT WITHHELD BY GOVERNANCE POLICY/)).toBeInTheDocument();
    expect(api.readEvidenceContent).not.toHaveBeenCalledWith("ev_quar_02", expect.anything());
  });

  it("supports all 5 specialists, Phase 3 maxFollowUpTurns (0..3), T1->T3 trace, and citation lock in 03 SPECIALISTS", async () => {
    const api = createMockApi();
    render(<App api={api} initialView="specialists" />);

    expect(await screen.findByText("03 SPECIALISTS // MULTI-TURN AUDIT CONSOLE")).toBeInTheDocument();
    const roster = screen.getByLabelText("Available Cestus specialists");
    expect(within(roster).getByText(/INVESTIGATION PLANNER/)).toBeInTheDocument();
    expect(within(roster).getByText(/CONTRADICTION FINDER/)).toBeInTheDocument();
    expect(within(roster).getByText(/TIMELINE BUILDER/)).toBeInTheDocument();
    expect(within(roster).getByText(/PRR NEGOTIATION/)).toBeInTheDocument();
    expect(within(roster).getByText(/REPORT BUILDER/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "T3" }));
    fireEvent.click(screen.getByRole("button", { name: "RUN CONTRADICTION FINDER" }));

    await waitFor(() => {
      expect(api.runSourcedInvestigation).toHaveBeenCalledWith(
        expect.objectContaining({
          runType: "contradiction-finder",
          maxFollowUpTurns: 3
        })
      );
    });

    expect(await screen.findByText(/HUB HINTS 5/)).toBeInTheDocument();
    expect(screen.getByText(/BYTES 8192/)).toBeInTheDocument();

    const citationButtons = screen.getAllByRole("button", { name: /\[ev_alpha_01 · p\.0\]/ });
    fireEvent.click(citationButtons[0]!);

    const citationPane = screen.getByLabelText("Locked citation companion pane");
    expect(await within(citationPane).findByText(HASH_ALPHA)).toBeInTheDocument();
    expect(within(citationPane).getByText(/CHARS 0\.\.75/)).toBeInTheDocument();
  });

  it("enforces HUMAN-ONLY SEND GATE, traces IdentifierHub paths, runs /v2/query/explain, and gates graph acceptance in 04 PRR & GRAPH", async () => {
    const api = createMockApi();
    render(<App api={api} initialView="prr" />);

    expect(await screen.findByText("04 PRR & GRAPH // HUMAN-GATED DOCKET")).toBeInTheDocument();
    expect(await screen.findByText("HUMAN-ONLY SEND GATE (prr_send)")).toBeInTheDocument();
    expect(screen.getByText(/Cestus NEVER auto-sends public records requests/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("IDENTIFIER VALUE"), {
      target: { value: "Acme Logistics" }
    });
    fireEvent.click(screen.getByRole("button", { name: "TRACE PATHS" }));

    const pathResults = await screen.findByLabelText("Cross-agency connection path results");
    expect(within(pathResults).getByText(/Acme Logistics → Synthetic Transit/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "RUN EXPLAIN" }));
    expect(await screen.findByText("WATERMARK SYNCED")).toBeInTheDocument();
    expect(screen.getByText(/IdentifierHub\.stableKey/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "ACCEPT PROPOSAL (graph_acceptance)" }));
    await waitFor(() => {
      expect(api.executeKnowledgeCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "review",
          assertionId: "as_prop_01",
          decision: "accept"
        })
      );
    });
  });

  it("displays fail-closed 503 HELIX_PROJECTION_LAG banner, starts async POST /api/ontology/rebuild, polls GET /api/ontology/rebuild, and reloads on success", async () => {
    const rebuildOntologyProjection = vi.fn(async () => ({
      ok: true,
      status: { status: "running" as const, jobId: "rb_poll_01", startedAt: "2026-10-15T12:00:00.000Z" }
    }));
    const getOntologyRebuildStatus = vi
      .fn()
      .mockResolvedValueOnce({ status: { status: "idle" as const } })
      .mockResolvedValueOnce({
        status: { status: "running" as const, jobId: "rb_poll_01", startedAt: "2026-10-15T12:00:00.000Z" }
      })
      .mockResolvedValue({
        status: {
          status: "succeeded" as const,
          jobId: "rb_poll_01",
          startedAt: "2026-10-15T12:00:00.000Z",
          completedAt: "2026-10-15T12:00:02.000Z",
          revision: 42,
          message: "Helix projection rebuilt to revision 42."
        }
      });
    const loadOntologyWorkspace = vi
      .fn()
      .mockResolvedValueOnce({
        lag: {
          lagging: true,
          code: "HELIX_PROJECTION_LAG" as const,
          message: "Helix projection lags authoritative ledger.",
          helixHighWaterMark: 18,
          ledgerHighWaterMark: 42
        }
      })
      .mockResolvedValue({
        workspace: {
          schemaVersion: "ontology-workspace.v1" as const,
          status: "ready" as const,
          sourceHighWaterMark: 42,
          entities: [],
          relationships: [],
          assertions: [],
          diagnostics: []
        }
      });

    const api = createMockApi({
      loadOntologyWorkspace,
      loadOntologyKnowledge: vi.fn(async () => ({})),
      rebuildOntologyProjection,
      getOntologyRebuildStatus
    });

    render(<App api={api} rebuildPollIntervalMs={10} />);

    const banner = await screen.findByLabelText("Helix projection lag banner");
    expect(within(banner).getByText("503 HELIX_PROJECTION_LAG")).toBeInTheDocument();
    expect(within(banner).getByText(/HELIX HWM 18 \/ LEDGER HWM 42/)).toBeInTheDocument();

    fireEvent.click(within(banner).getByRole("button", { name: "REBUILD PROJECTION" }));
    await waitFor(() => {
      expect(rebuildOntologyProjection).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("Helix projection lag banner")).not.toBeInTheDocument();
    });
    expect(await screen.findByText("SYNCED · HWM 42")).toBeInTheDocument();
    expect(getOntologyRebuildStatus.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("surfaces exact secret-safe failure message when async Helix rebuild fails", async () => {
    const rebuildOntologyProjection = vi.fn(async () => ({
      ok: true,
      status: { status: "running" as const, jobId: "rb_fail_01", startedAt: "2026-10-15T12:00:00.000Z" }
    }));
    const getOntologyRebuildStatus = vi
      .fn()
      .mockResolvedValueOnce({ status: { status: "idle" as const } })
      .mockResolvedValue({
        status: {
          status: "failed" as const,
          jobId: "rb_fail_01",
          startedAt: "2026-10-15T12:00:00.000Z",
          completedAt: "2026-10-15T12:00:01.000Z",
          errorCode: "HELIX_LOCK_CONTENTION",
          message: "Another Helix projection write holds this workspace lock. Retry after it finishes."
        }
      });
    const api = createMockApi({
      loadOntologyWorkspace: vi.fn(async () => ({
        lag: {
          lagging: true,
          code: "HELIX_PROJECTION_LAG" as const,
          message: "Helix projection lags authoritative ledger."
        }
      })),
      loadOntologyKnowledge: vi.fn(async () => ({})),
      rebuildOntologyProjection,
      getOntologyRebuildStatus
    });

    render(<App api={api} rebuildPollIntervalMs={10} />);

    const banner = await screen.findByLabelText("Helix projection lag banner");
    fireEvent.click(within(banner).getByRole("button", { name: "REBUILD PROJECTION" }));

    expect(
      await screen.findByText(/Another Helix projection write holds this workspace lock/)
    ).toBeInTheDocument();
  });

  it("reflects an already-running rebuild on initial authenticated load and polls until completion", async () => {
    const getOntologyRebuildStatus = vi
      .fn()
      .mockResolvedValueOnce({
        status: { status: "running" as const, jobId: "rb_refresh_01", startedAt: "2026-10-15T12:00:00.000Z" }
      })
      .mockResolvedValue({
        status: {
          status: "succeeded" as const,
          jobId: "rb_refresh_01",
          startedAt: "2026-10-15T12:00:00.000Z",
          completedAt: "2026-10-15T12:00:05.000Z",
          revision: 42
        }
      });
    const api = createMockApi({
      getOntologyRebuildStatus
    });

    render(<App api={api} rebuildPollIntervalMs={15} />);

    expect(await screen.findByText("REBUILDING PROJECTION...")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("REBUILDING PROJECTION...")).not.toBeInTheDocument();
    });
    expect(await screen.findByText("SYNCED · HWM 42")).toBeInTheDocument();
  });

  it("surfaces body.helixSync.message on HTTP 503 sync failures and does not misclassify HTTP 401 as 503 HELIX_UNAVAILABLE", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/ontology/sync") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            helixSync: {
              ok: false,
              stale: true,
              message: "Helix investigative projection schema requires an explicit ledger rebuild."
            }
          }),
          { status: 503, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          ok: false,
          diagnostic: { message: "Authentication is required for this local runtime route." }
        }),
        { status: 401, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const client = createMagiApiClient({ baseUrl: "", fetcher });

    const syncRes = await client.syncOntologyProjection();
    expect(syncRes).toEqual({
      ok: false,
      message: "Helix investigative projection schema requires an explicit ledger rebuild."
    });

    expect(await client.loadOntologyWorkspace()).toEqual({ authRequired: true });
    expect(await client.loadOntologyKnowledge()).toEqual({ authRequired: true });
    expect(await client.getOntologyRebuildStatus()).toEqual({ authRequired: true });

    render(<App api={client} />);

    expect(await screen.findByLabelText("Authentication required banner")).toBeInTheDocument();
    expect(screen.queryByLabelText("Helix projection lag banner")).not.toBeInTheDocument();
    expect(screen.queryByText(/503 HELIX_UNAVAILABLE/)).not.toBeInTheDocument();
    expect(screen.queryByText(/503 OFFLINE/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Helix watermark status: AUTH REQ")).toBeInTheDocument();
  });

  it("sends bearer token strictly via Authorization header in memory and never in URLs or storage", async () => {
    const calls: { url: string; authHeader: string | null }[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), authHeader: headers.get("authorization") });
      return new Response(JSON.stringify({ ok: true, backend: "running", workspaceState: "ready", authRequired: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const client = createMagiApiClient({
      baseUrl: "http://127.0.0.1:4173",
      getAuthToken: () => "disposable-memory-token",
      fetcher
    });

    await client.loadWorkspaceStatus();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:4173/api/workspace-status");
    expect(calls[0]!.url).not.toContain("disposable-memory-token");
    expect(calls[0]!.authHeader).toBe("Bearer disposable-memory-token");
    expect(window.location.href).not.toContain("disposable-memory-token");
    if (typeof window.localStorage?.length === "number") {
      expect(window.localStorage.length).toBe(0);
    }
    if (typeof window.sessionStorage?.length === "number") {
      expect(window.sessionStorage.length).toBe(0);
    }
  });

  it("exchanges bearer token through POST /api/local-session in the token drawer without touching browser storage", async () => {
    const calls: { url: string; method: string; authHeader: string | null; credentials?: RequestCredentials; body?: BodyInit | null }[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        authHeader: headers.get("authorization"),
        ...(init?.credentials === undefined ? {} : { credentials: init.credentials }),
        body: init?.body ?? null
      });
      if (url.endsWith("/api/local-session")) {
        return new Response(JSON.stringify({ authenticated: true }), {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" }
        });
      }
      return new Response(JSON.stringify({ ok: true, backend: "running", workspaceState: "ready", authRequired: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const client = createMagiApiClient({ baseUrl: "", fetcher });
    const sessionRes = await client.establishLocalSession("disposable-drawer-token");
    expect(sessionRes).toEqual({ authenticated: true, status: 200 });
    expect(calls[0]).toEqual({
      url: "/api/local-session",
      method: "POST",
      authHeader: "Bearer disposable-drawer-token",
      credentials: "same-origin",
      body: null
    });

    const establishLocalSession = vi.fn(async (_token: string) => ({ authenticated: true, status: 200 }));
    const loadWorkspaceStatus = vi
      .fn()
      .mockResolvedValueOnce({ state: "unauthenticated" as const, authRequired: true })
      .mockResolvedValue({
        state: "ready" as const,
        workspaceId: "ws_synth",
        label: "Synthetic Corridor Investigation",
        operatorLabel: "Operator One"
      });
    const api = createMockApi({ establishLocalSession, loadWorkspaceStatus });

    render(<App api={api} />);

    const authBanner = await screen.findByLabelText("Authentication required banner");
    fireEvent.click(within(authBanner).getByRole("button", { name: "ENTER TOKEN" }));

    const input = screen.getByPlaceholderText("PASTE LOCAL RUNTIME TOKEN") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "disposable-drawer-token" } });
    fireEvent.click(screen.getByRole("button", { name: "APPLY TOKEN" }));

    expect(input.value).toBe("");
    await waitFor(() => {
      expect(establishLocalSession).toHaveBeenCalledWith("disposable-drawer-token");
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("Authentication required banner")).not.toBeInTheDocument();
    });
    expect(window.location.href).not.toContain("disposable-drawer-token");
    if (typeof window.localStorage?.length === "number") {
      expect(window.localStorage.length).toBe(0);
    }
    if (typeof window.sessionStorage?.length === "number") {
      expect(window.sessionStorage.length).toBe(0);
    }
  });

  it("keeps the token drawer open with AUTH ERROR when POST /api/local-session rejects a token with 401", async () => {
    const establishLocalSession = vi.fn(async () => ({
      authenticated: false,
      status: 401,
      message: "Authentication is required for this local runtime route."
    }));
    const api = createMockApi({
      establishLocalSession,
      loadWorkspaceStatus: vi.fn(async () => ({ state: "unauthenticated" as const, authRequired: true }))
    });

    render(<App api={api} />);

    const authBanner = await screen.findByLabelText("Authentication required banner");
    fireEvent.click(within(authBanner).getByRole("button", { name: "ENTER TOKEN" }));

    const input = screen.getByPlaceholderText("PASTE LOCAL RUNTIME TOKEN") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "rejected-token" } });
    fireEvent.click(screen.getByRole("button", { name: "APPLY TOKEN" }));

    expect(input.value).toBe("");
    expect(await screen.findByText("AUTH ERROR")).toBeInTheDocument();
    expect(screen.getByText("Authentication is required for this local runtime route.")).toBeInTheDocument();
  });

  it("calls DELETE /api/local-session when CLEAR TOKEN is clicked", async () => {
    const deleteCalls: { url: string; method: string; credentials?: RequestCredentials }[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      deleteCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        ...(init?.credentials === undefined ? {} : { credentials: init.credentials })
      });
      return new Response(JSON.stringify({ authenticated: false }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const client = createMagiApiClient({ baseUrl: "", fetcher });
    await client.clearLocalSession();
    expect(deleteCalls).toEqual([
      { url: "/api/local-session", method: "DELETE", credentials: "same-origin" }
    ]);

    const clearLocalSession = vi.fn(async () => undefined);
    const api = createMockApi({ clearLocalSession });
    render(<App api={api} />);

    const linkBtn = await screen.findByRole("button", { name: "LINK OK" });
    fireEvent.click(linkBtn);
    fireEvent.click(await screen.findByRole("button", { name: "CLEAR TOKEN" }));

    await waitFor(() => {
      expect(clearLocalSession).toHaveBeenCalledTimes(1);
    });
  });
});
