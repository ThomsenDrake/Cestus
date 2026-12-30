import { Fragment, useMemo, useState } from "react";
import type { InvestigativeMultiTurnTelemetry } from "../../../agent/src/investigative-multiturn-contracts.js";
import type { SpecialistWorkflowHandoffDto } from "../../../agent/src/specialist-handoffs.js";
import type { PrrWorkspaceDto } from "../../../prr/src/read-api.js";
import type {
  AgentApprovalCockpitDto,
  AgentCockpitDto,
  AgentStatusDto
} from "../agent/agent-types.js";
import { locatorLabel } from "../evidence/evidence-location.js";
import type { EvidenceWorkspaceDto } from "../evidence/evidence-types.js";
import type {
  LockedCitation,
  MagiApiClient,
  RealSpecialistRunType,
  SourcedInvestigationCommand
} from "./magi-types.js";

export interface SpecialistsViewProps {
  readonly api: MagiApiClient;
  readonly agentStatus?: AgentStatusDto | undefined;
  readonly agentCockpit?: AgentCockpitDto | undefined;
  readonly agentApprovals?: AgentApprovalCockpitDto | undefined;
  readonly evidenceWorkspace?: EvidenceWorkspaceDto | undefined;
  readonly requestsWorkspace?: PrrWorkspaceDto | undefined;
  readonly onOpenInReader: (evidenceId: string, extractionId?: string, passageIndex?: number) => void;
  readonly onReloadAgent: () => void;
}

const SPECIALISTS: readonly {
  readonly id: RealSpecialistRunType;
  readonly code: string;
  readonly label: string;
  readonly supportsMultiTurn: boolean;
  readonly scopeNote: string;
}[] = [
  {
    id: "investigation-planner",
    code: "S-01",
    label: "INVESTIGATION PLANNER",
    supportsMultiTurn: true,
    scopeNote: "Multi-turn (0..3) gap analysis, hub hints, and next-step planning"
  },
  {
    id: "contradiction-finder",
    code: "S-02",
    label: "CONTRADICTION FINDER",
    supportsMultiTurn: true,
    scopeNote: "Multi-turn (0..3) cross-record conflict detection with verbatim quotes"
  },
  {
    id: "timeline-builder",
    code: "S-03",
    label: "TIMELINE BUILDER",
    supportsMultiTurn: false,
    scopeNote: "Single-shot chronological event reconstruction from cited passages"
  },
  {
    id: "prr-negotiation",
    code: "S-04",
    label: "PRR NEGOTIATION",
    supportsMultiTurn: false,
    scopeNote: "Single-shot statutory deadline, fee challenge, and human-gated reply drafts"
  },
  {
    id: "report-builder",
    code: "S-05",
    label: "REPORT BUILDER",
    supportsMultiTurn: false,
    scopeNote: "Single-shot sourced investigative report packet with export gates"
  }
];

const EVIDENCE_TOKEN_RE = /(\bev_[a-zA-Z0-9_-]+(?:#p\d+)?\b)/g;

export function SpecialistsView({
  api,
  agentStatus,
  agentCockpit,
  agentApprovals,
  evidenceWorkspace,
  requestsWorkspace,
  onOpenInReader,
  onReloadAgent
}: SpecialistsViewProps) {
  const [activeSpecialist, setActiveSpecialist] = useState<RealSpecialistRunType>("contradiction-finder");
  const [maxFollowUpTurns, setMaxFollowUpTurns] = useState<0 | 1 | 2 | 3>(2);
  const [taskTitle, setTaskTitle] = useState("");
  const [investigationId, setInvestigationId] = useState("inv_corridor_01");
  const [selectedEvidenceIds, setSelectedEvidenceIds] = useState<readonly string[]>([]);
  const [prrRequestId, setPrrRequestId] = useState("");
  const [correspondenceId, setCorrespondenceId] = useState("corr_inbound_01");
  const [jurisdictionRuleRef, setJurisdictionRuleRef] = useState("jurisdiction-rule:florida-public-records@0.1.0:ack");

  const [runBusy, setRunBusy] = useState(false);
  const [runFeedback, setRunFeedback] = useState<{ readonly kind: "ok" | "err"; readonly text: string } | undefined>();
  const [liveHandoff, setLiveHandoff] = useState<SpecialistWorkflowHandoffDto | undefined>();
  const [liveMultiTurn, setLiveMultiTurn] = useState<InvestigativeMultiTurnTelemetry | undefined>();

  const [lockedCitation, setLockedCitation] = useState<LockedCitation | undefined>();
  const [citationLoading, setCitationLoading] = useState(false);
  const [approvalRationale, setApprovalRationale] = useState("");
  const [approvalBusy, setApprovalBusy] = useState(false);

  const specMeta = SPECIALISTS.find((s) => s.id === activeSpecialist) ?? SPECIALISTS[0]!;
  const evidenceItems = evidenceWorkspace?.items ?? [];
  const prrCards = requestsWorkspace?.cards ?? [];

  const activeHandoff = useMemo<SpecialistWorkflowHandoffDto | undefined>(() => {
    if (liveHandoff && liveHandoff.runType === activeSpecialist) {
      return liveHandoff;
    }
    const selected = agentCockpit?.selectedRun?.handoff;
    if (selected && selected.runType === activeSpecialist) {
      return selected as SpecialistWorkflowHandoffDto;
    }
    return undefined;
  }, [agentCockpit, activeSpecialist, liveHandoff]);

  const activeReportPreview =
    activeSpecialist === "report-builder" ? agentCockpit?.selectedRun?.reportPreview : undefined;

  const invocations = useMemo(() => {
    const all = agentStatus?.modelInvocations ?? [];
    if (activeHandoff) {
      const matching = all.filter((inv) => inv.runId === activeHandoff.runId);
      if (matching.length > 0) return matching;
    }
    return all.filter((inv) => inv.runType === activeSpecialist).slice(-8);
  }, [agentStatus, activeHandoff, activeSpecialist]);

  const pendingApprovals = agentApprovals?.queue.pending ?? [];
  const effectivePrrId = prrRequestId || prrCards[0]?.prrRequestId || "prr_001";

  function toggleEvidence(evidenceId: string) {
    setSelectedEvidenceIds((prev) =>
      prev.includes(evidenceId) ? prev.filter((id) => id !== evidenceId) : [...prev, evidenceId]
    );
  }

  async function lockCitation(evidenceId: string, passageIndex = 0, fallbackQuote?: string) {
    const item = evidenceItems.find((candidate) => candidate.evidenceId === evidenceId);
    setLockedCitation({
      evidenceId,
      passageIndex,
      locatorLabel: `PASSAGE #${passageIndex}`,
      contentHash: item?.contentHash,
      quote: fallbackQuote ?? "Resolving verbatim passage from canonical extraction...",
      sourceLabel: item?.occurrences[0]?.sourcePath ?? item?.source?.label
    });
    setCitationLoading(true);
    try {
      const content = await api.readEvidenceContent(evidenceId);
      const passage = content.extraction?.passages[passageIndex] ?? content.extraction?.passages[0];
      const locator = passage?.locator;
      const byteSpan =
        locator && "start" in locator && "end" in locator
          ? `CHARS ${locator.start}..${locator.end}`
          : undefined;
      setLockedCitation({
        evidenceId,
        extractionId: content.extraction?.extractionId,
        passageIndex,
        locatorLabel: locator ? locatorLabel(locator) : `PASSAGE #${passageIndex}`,
        byteSpan,
        contentHash: content.item.contentHash ?? item?.contentHash,
        quote: passage?.text ?? fallbackQuote ?? "No extracted passage text stored for this evidence item.",
        sourceLabel: content.item.occurrences[0]?.sourcePath ?? content.item.source?.label
      });
    } catch (error) {
      setLockedCitation({
        evidenceId,
        passageIndex,
        locatorLabel: `PASSAGE #${passageIndex}`,
        contentHash: item?.contentHash,
        quote:
          fallbackQuote ??
          (error instanceof Error ? error.message : "Passage could not be read under current governance."),
        sourceLabel: item?.occurrences[0]?.sourcePath ?? item?.source?.label
      });
    } finally {
      setCitationLoading(false);
    }
  }

  function renderTextWithCitations(text: string) {
    const segments = text.split(EVIDENCE_TOKEN_RE);
    return segments.map((segment, index) => {
      if (index % 2 === 0) {
        return <Fragment key={index}>{segment}</Fragment>;
      }
      const [evId, pPart] = segment.split("#p");
      const pIdx = pPart ? Number(pPart) : 0;
      const isLocked =
        lockedCitation !== undefined &&
        lockedCitation.evidenceId === evId &&
        (lockedCitation.passageIndex ?? 0) === pIdx;
      return (
        <button
          key={index}
          type="button"
          className="citation-chip"
          data-locked={isLocked ? "true" : "false"}
          onClick={() => void lockCitation(evId!, Number.isFinite(pIdx) ? pIdx : 0)}
        >
          [{evId}{pPart ? ` · p.${pIdx}` : ""}]
        </button>
      );
    });
  }

  async function handleLaunchSpecialist(event: React.FormEvent) {
    event.preventDefault();
    setRunBusy(true);
    setRunFeedback(undefined);
    const stamp = Date.now().toString(36);
    const taskId = `task_${activeSpecialist.replaceAll("-", "_")}_${stamp}`;
    const runId = `run_${activeSpecialist.replaceAll("-", "_")}_${stamp}`;
    const chosenEvidenceIds =
      selectedEvidenceIds.length > 0
        ? selectedEvidenceIds
        : evidenceItems
            .filter((item) => !item.quarantined && !item.tombstoned && item.selectableForAssertionCandidate)
            .slice(0, 6)
            .map((item) => item.evidenceId);

    try {
      await api.createAgentTask({
        taskId,
        title: taskTitle.trim() || `${specMeta.label} run`,
        priority: "high",
        ...(chosenEvidenceIds.length > 0 && activeSpecialist !== "prr-negotiation"
          ? { evidenceIds: chosenEvidenceIds }
          : {})
      });

      let command: SourcedInvestigationCommand;
      if (activeSpecialist === "investigation-planner") {
        command = {
          taskId,
          runId,
          runType: "investigation-planner",
          investigationId: investigationId.trim() || "inv_default",
          maxFollowUpTurns
        };
      } else if (activeSpecialist === "prr-negotiation") {
        command = {
          taskId,
          runId,
          runType: "prr-negotiation",
          prrRequestId: effectivePrrId,
          correspondenceId: correspondenceId.trim() || "corr_inbound_01",
          jurisdictionRuleRefs: [jurisdictionRuleRef.trim()]
        };
      } else {
        if (chosenEvidenceIds.length === 0) {
          throw new Error("Select at least one non-quarantined evidence item before launching this specialist.");
        }
        command = {
          taskId,
          runId,
          runType: activeSpecialist,
          ...(investigationId.trim() ? { investigationId: investigationId.trim() } : {}),
          evidenceIds: chosenEvidenceIds,
          ...(activeSpecialist === "contradiction-finder" ? { maxFollowUpTurns } : {})
        };
      }

      const response = await api.runSourcedInvestigation(command);
      if (response.recorded?.handoff) {
        setLiveHandoff(response.recorded.handoff);
      }
      if (response.multiTurn) {
        setLiveMultiTurn(response.multiTurn);
      }
      setRunFeedback({
        kind: "ok",
        text: `Specialist ${specMeta.label} completed (${runId})${response.multiTurn ? ` · ${response.multiTurn.turnsUsed} turns (${response.multiTurn.stoppedReason})` : ""}.`
      });
      setTaskTitle("");
      onReloadAgent();
    } catch (error) {
      setRunFeedback({
        kind: "err",
        text: error instanceof Error ? error.message : "Specialist run could not be launched."
      });
    } finally {
      setRunBusy(false);
    }
  }

  async function handleApprovalDecision(
    kind: "approve" | "deny",
    toolRequestId: string,
    previewHash: string
  ) {
    const rationale = approvalRationale.trim() || (kind === "approve" ? "Operator reviewed preview and approved." : "Operator denied preview.");
    setApprovalBusy(true);
    try {
      if (kind === "approve") {
        await api.approveToolRequest({ toolRequestId, approvedPreviewHash: previewHash, rationale });
      } else {
        await api.denyToolRequest({ toolRequestId, rationale });
      }
      setApprovalRationale("");
      onReloadAgent();
    } finally {
      setApprovalBusy(false);
    }
  }

  const supervisionState = agentCockpit?.supervision?.supervisorState ?? "idle";

  return (
    <section aria-label="03 Multi-turn specialist console" className="pane">
      <div className="title-card-strip">
        <div className="title-card-heading">
          <div className="matisse-wrap">
            <h2 className="matisse title-card-title">03 SPECIALISTS // MULTI-TURN AUDIT CONSOLE</h2>
          </div>
          <p className="title-card-sub">
            5 REAL SPECIALISTS · PHASE 3 BOUNDED FOLLOW-UP LOOPS (0..3) · VERBATIM CITATION LOCK · SEALED AUDIT TRAIL
          </p>
        </div>

        <div className="verdict-slabs">
          <span className="slab slab-amber">{specMeta.code} {specMeta.label}</span>
          <span className="slab slab-wire">
            RUNS <span className="slab-num">{agentStatus?.runs.length ?? 0}</span>
          </span>
          <span className={pendingApprovals.length > 0 ? "slab slab-red" : "slab slab-green"}>
            APPROVALS <span className="slab-num">{pendingApprovals.length}</span>
          </span>
          <span className="slab slab-dim">
            SUPERVISOR <span className="slab-num">{supervisionState.toUpperCase()}</span>
          </span>
        </div>
      </div>

      <div className="split-specialists">
        <aside className="pane pane-left" aria-label="Specialist selector and launch controls">
          <div className="section-bar">
            <h3 className="section-kicker">SPECIALIST ROSTER</h3>
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-wire btn-sm"
                onClick={() => void api.pauseResidentWork().then(onReloadAgent)}
              >
                PAUSE
              </button>
              <button
                type="button"
                className="btn btn-green btn-sm"
                onClick={() => void api.resumeResidentWork().then(onReloadAgent)}
              >
                RESUME
              </button>
            </div>
          </div>

          <div role="list" aria-label="Available Cestus specialists">
            {SPECIALISTS.map((spec) => (
              <button
                key={spec.id}
                type="button"
                className="specialist-btn"
                data-active={activeSpecialist === spec.id ? "true" : "false"}
                onClick={() => setActiveSpecialist(spec.id)}
              >
                <span className="specialist-name">
                  {spec.code} · {spec.label}
                </span>
                <span className="specialist-sub">{spec.scopeNote}</span>
              </button>
            ))}
          </div>

          <form className="panel-pad rule-bottom stack-sm" onSubmit={handleLaunchSpecialist}>
            <h3 className="section-kicker">LAUNCH {specMeta.label}</h3>

            <label className="field">
              <span className="field-label">TASK TITLE</span>
              <input
                className="input"
                value={taskTitle}
                onChange={(event) => setTaskTitle(event.target.value)}
                placeholder={`${specMeta.label} — case sweep`}
              />
            </label>

            {specMeta.supportsMultiTurn ? (
              <div className="field">
                <span className="field-label">MAX FOLLOW-UP TURNS (PHASE 3: 0..3)</span>
                <div className="turn-picker" role="group" aria-label="Max follow-up turns">
                  {([0, 1, 2, 3] as const).map((turns) => (
                    <button
                      key={turns}
                      type="button"
                      className="turn-btn"
                      aria-pressed={maxFollowUpTurns === turns}
                      onClick={() => setMaxFollowUpTurns(turns)}
                    >
                      T{turns}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="kv-val muted">SINGLE-SHOT MODE (maxFollowUpTurns locked to 0)</div>
            )}

            {activeSpecialist === "prr-negotiation" ? (
              <>
                <label className="field">
                  <span className="field-label">PRR REQUEST ID</span>
                  <input
                    className="input"
                    value={effectivePrrId}
                    onChange={(event) => setPrrRequestId(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">CORRESPONDENCE ID</span>
                  <input
                    className="input"
                    value={correspondenceId}
                    onChange={(event) => setCorrespondenceId(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">JURISDICTION RULE REF</span>
                  <input
                    className="input"
                    value={jurisdictionRuleRef}
                    onChange={(event) => setJurisdictionRuleRef(event.target.value)}
                  />
                </label>
              </>
            ) : (
              <label className="field">
                <span className="field-label">INVESTIGATION ID</span>
                <input
                  className="input"
                  value={investigationId}
                  onChange={(event) => setInvestigationId(event.target.value)}
                />
              </label>
            )}

            {activeSpecialist !== "investigation-planner" && activeSpecialist !== "prr-negotiation" ? (
              <div className="field">
                <span className="field-label">
                  EVIDENCE SCOPE ({selectedEvidenceIds.length || "AUTO TOP-6"} SELECTED)
                </span>
                <div style={{ maxHeight: "120px", overflowY: "auto", border: "1px solid var(--hair)", padding: "6px" }}>
                  {evidenceItems.length === 0 ? (
                    <span className="muted">No corpus records loaded.</span>
                  ) : (
                    evidenceItems.map((item) => {
                      const blocked = item.quarantined || item.tombstoned;
                      return (
                        <label
                          key={item.evidenceId}
                          style={{ display: "flex", gap: "6px", alignItems: "center", fontSize: "11px", marginBottom: "4px" }}
                        >
                          <input
                            type="checkbox"
                            disabled={blocked}
                            checked={selectedEvidenceIds.includes(item.evidenceId)}
                            onChange={() => toggleEvidence(item.evidenceId)}
                          />
                          <span className={blocked ? "text-red" : ""}>
                            {item.evidenceId} {blocked ? "[WITHHELD]" : ""}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}

            <button type="submit" className="btn btn-amber" disabled={runBusy}>
              {runBusy ? "EXECUTING SPECIALIST..." : `RUN ${specMeta.label}`}
            </button>

            {runFeedback ? (
              <div role="status" className={runFeedback.kind === "ok" ? "alert-green" : "alert-red"}>
                {runFeedback.text}
              </div>
            ) : null}
          </form>

          {pendingApprovals.length > 0 ? (
            <div className="panel-pad stack-sm" aria-label="Pending human tool approvals">
              <h3 className="section-kicker">HUMAN APPROVAL QUEUE ({pendingApprovals.length})</h3>
              <label className="field">
                <span className="field-label">DECISION RATIONALE</span>
                <input
                  className="input"
                  value={approvalRationale}
                  onChange={(event) => setApprovalRationale(event.target.value)}
                  placeholder="HUMAN RATIONALE..."
                />
              </label>
              {pendingApprovals.map((item) => (
                <div key={item.toolRequestId} className="path-card stack-sm">
                  <div className="text-amber">{item.toolId} · {item.toolRequestId}</div>
                  <div className="kv-val">{item.previewSummary}</div>
                  <div className="row-wrap">
                    <button
                      type="button"
                      className="btn btn-green btn-sm"
                      disabled={approvalBusy || item.stale}
                      onClick={() => void handleApprovalDecision("approve", item.toolRequestId, item.previewHash)}
                    >
                      APPROVE
                    </button>
                    <button
                      type="button"
                      className="btn btn-red btn-sm"
                      disabled={approvalBusy}
                      onClick={() => void handleApprovalDecision("deny", item.toolRequestId, item.previewHash)}
                    >
                      DENY
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </aside>

        <div className="pane">
          <div className="section-bar">
            <h3 className="section-kicker">SUBSTANTIVE SPECIALIST OUTPUT</h3>
            {activeHandoff ? (
              <span className={activeHandoff.status === "failed" ? "slab slab-red" : "slab slab-green"}>
                {activeHandoff.status.toUpperCase()} · {activeHandoff.runId}
              </span>
            ) : null}
          </div>

          <div className="panel-pad stack-md">
            {activeHandoff ? (
              <>
                <div className="path-card stack-sm">
                  <div className="kv-key">HANDOFF SUMMARY ({activeHandoff.handoffId})</div>
                  <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.55 }}>
                    {renderTextWithCitations(activeHandoff.safeSummary)}
                  </div>
                </div>

                {activeHandoff.outputArtifacts.map((artifact) => (
                  <article key={artifact.artifactId} className="path-card stack-sm">
                    <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                      <span className="slab slab-wire">{artifact.artifactKind}</span>
                      <span className="muted" style={{ fontSize: "11px" }}>
                        {artifact.artifactHash.slice(0, 18)}
                      </span>
                    </div>
                    <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.55 }}>
                      {renderTextWithCitations(artifact.safeSummary)}
                    </div>

                    {artifact.investigativeReview ? (
                      <div className="stack-sm rule-top" style={{ paddingTop: "8px" }}>
                        {artifact.investigativeReview.feeFindings.length > 0 ? (
                          <div>
                            <span className="field-label">FEE FINDINGS</span>
                            {artifact.investigativeReview.feeFindings.map((finding, idx) => (
                              <div key={idx} className="kv-val">
                                • {renderTextWithCitations(finding)}
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {artifact.investigativeReview.drafts.map((draft) => (
                          <div key={draft.draftId} className="path-card">
                            <div className="text-amber">DRAFT {draft.draftId} → {draft.addressee}</div>
                            <div style={{ whiteSpace: "pre-wrap", marginTop: "4px" }}>
                              {renderTextWithCitations(draft.body)}
                            </div>
                          </div>
                        ))}
                        {artifact.investigativeReview.blockedGates.length > 0 ? (
                          <div className="alert-red">
                            HUMAN-ONLY GATES: {artifact.investigativeReview.blockedGates.join(" · ")}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                ))}
              </>
            ) : activeReportPreview ? (
              <article className="path-card stack-sm">
                <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                  <span className="slab slab-green">REPORT PREVIEW // {activeReportPreview.mode.toUpperCase()}</span>
                  <span className="slab slab-wire">EXPORT GATED</span>
                </div>
                <div className="row-wrap">
                  <span className="slab slab-green">
                    INCLUDED {activeReportPreview.includedEvidenceRefs.length}
                  </span>
                  <span className={activeReportPreview.excludedEvidence.length > 0 ? "slab slab-red" : "slab slab-dim"}>
                    EXCLUDED {activeReportPreview.excludedEvidence.length}
                  </span>
                  <span className="slab slab-amber">
                    OPT-INS REQ {activeReportPreview.sensitiveOptInRequirements.length}
                  </span>
                </div>
                {activeReportPreview.includedEvidenceRefs.length > 0 ? (
                  <div className="row-wrap rule-top" style={{ paddingTop: "8px" }}>
                    <span className="field-label">INCLUDED EVIDENCE:</span>
                    {activeReportPreview.includedEvidenceRefs.map((evId) => (
                      <button
                        key={evId}
                        type="button"
                        className="citation-chip"
                        onClick={() => void lockCitation(evId, 0)}
                      >
                        [{evId}]
                      </button>
                    ))}
                  </div>
                ) : null}
                {activeReportPreview.excludedEvidence.length > 0 ? (
                  <div className="stack-sm rule-top" style={{ paddingTop: "8px" }}>
                    <span className="field-label">EXCLUDED UNDER GOVERNANCE:</span>
                    {activeReportPreview.excludedEvidence.map((ex) => (
                      <div key={ex.evidenceRef} className="kv-val text-red">
                        {ex.evidenceRef} · {ex.categories.join(", ")} · {ex.approvalIds.join(", ")}
                      </div>
                    ))}
                  </div>
                ) : null}
              </article>
            ) : (
              <div className="path-card muted">
                No completed handoff yet for {specMeta.label}. Configure scope and click RUN {specMeta.label} on the left.
              </div>
            )}

            <details className="trace-details" open={liveMultiTurn !== undefined}>
              <summary>
                T1 → T3 MULTI-TURN TOOL / HUB / BUDGET &amp; SEALED AUDIT TRACE
              </summary>
              {liveMultiTurn ? (
                <div className="panel-pad stack-sm">
                  <div className="row-wrap">
                    <span className="slab slab-amber">
                      TURNS {liveMultiTurn.turnsUsed} / {liveMultiTurn.maxFollowUpTurns + 1}
                    </span>
                    <span className="slab slab-wire">
                      FOLLOW-UPS {liveMultiTurn.followUpTurnsUsed}
                    </span>
                    <span className="slab slab-green">
                      HUB HINTS {liveMultiTurn.multiDocHubHintsOffered}
                    </span>
                    <span className="slab slab-wire">
                      PASSAGES +{liveMultiTurn.newPassagesOffered}
                    </span>
                    <span className="slab slab-wire">
                      BYTES {liveMultiTurn.cumulativeFollowUpBytes}
                    </span>
                    <span className="slab slab-dim">
                      STOP: {liveMultiTurn.stoppedReason.toUpperCase()}
                    </span>
                  </div>

                  {liveMultiTurn.queriesExecuted.map((query, idx) => (
                    <div key={idx} className="trace-hop">
                      <span className="text-amber">T{query.turn}</span> · TOOL <strong>{query.kind}</strong> · RETURNED{" "}
                      <span className="mono-num">{query.returnedCount}</span> ITEMS
                    </div>
                  ))}

                  {liveMultiTurn.newEvidenceIdsDiscovered.length > 0 ? (
                    <div className="row-wrap">
                      <span className="field-label">DISCOVERED EVIDENCE:</span>
                      {liveMultiTurn.newEvidenceIdsDiscovered.map((evId) => (
                        <button
                          key={evId}
                          type="button"
                          className="citation-chip"
                          onClick={() => void lockCitation(evId, 0)}
                        >
                          [{evId}]
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="panel-pad muted">
                  Launch a Phase 3 multi-turn run (T1–T3 on Investigation Planner or Contradiction Finder) to observe live turn-by-turn query, hub-hint, and byte-budget telemetry.
                </div>
              )}

              <div className="rule-top">
                <div className="section-bar">
                  <span className="section-kicker">SEALED MODEL INVOCATION AUDIT ({invocations.length})</span>
                </div>
                {invocations.length === 0 ? (
                  <div className="panel-pad muted">No sealed model invocations recorded for this specialist yet.</div>
                ) : (
                  invocations.map((inv) => (
                    <div key={inv.invocationId} className="trace-hop">
                      <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                        <span className="text-amber">
                          {inv.invocationId} · {inv.providerId} / {inv.modelFamily}
                        </span>
                        <span className={inv.status === "completed" ? "slab slab-green" : "slab slab-amber"}>
                          {inv.safetyClass.toUpperCase()} · {inv.status.toUpperCase()}
                        </span>
                      </div>
                      <div className="muted" style={{ marginTop: "3px" }}>
                        INPUT {inv.inputArtifactHash.slice(0, 18)}
                        {inv.requestBodyHash ? ` · BODY ${inv.requestBodyHash.slice(0, 18)} (${inv.requestBodySizeBytes ?? 0} B)` : ""}
                        {inv.usage?.totalTokens ? ` · TOKENS ${inv.usage.totalTokens}` : ""}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </details>
          </div>
        </div>

        <aside className="pane pane-right" aria-label="Locked citation companion pane">
          <div className="section-bar">
            <h3 className="section-kicker">CITATION LOCK PANE</h3>
            {lockedCitation ? (
              <button
                type="button"
                className="btn btn-amber btn-sm"
                onClick={() =>
                  onOpenInReader(
                    lockedCitation.evidenceId,
                    lockedCitation.extractionId,
                    lockedCitation.passageIndex
                  )
                }
              >
                OPEN IN READER
              </button>
            ) : null}
          </div>

          {lockedCitation ? (
            <div className="stack-sm">
              <div className="kv-list">
                <div className="kv-row">
                  <span className="kv-key">CITED EVIDENCE ID</span>
                  <span className="kv-val text-amber">{lockedCitation.evidenceId}</span>
                </div>
                {lockedCitation.sourceLabel ? (
                  <div className="kv-row">
                    <span className="kv-key">SOURCE DOCUMENT</span>
                    <span className="kv-val">{lockedCitation.sourceLabel}</span>
                  </div>
                ) : null}
                <div className="kv-row">
                  <span className="kv-key">LOCATOR &amp; SPAN</span>
                  <span className="kv-val">
                    {lockedCitation.locatorLabel}
                    {lockedCitation.byteSpan ? ` · ${lockedCitation.byteSpan}` : ""}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-key">CANONICAL SHA-256</span>
                  <span className="kv-val">{lockedCitation.contentHash ?? "UNVERIFIED"}</span>
                </div>
              </div>

              <div className="panel-pad stack-sm">
                <span className="field-label">
                  {citationLoading ? "VERIFYING VERBATIM PASSAGE..." : "VERBATIM PASSAGE EXCERPT"}
                </span>
                <blockquote
                  style={{
                    margin: 0,
                    padding: "10px",
                    borderLeft: "3px solid var(--amber)",
                    borderTop: "1px solid var(--hair)",
                    borderRight: "1px solid var(--hair)",
                    borderBottom: "1px solid var(--hair)",
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                    color: "var(--bone-hi)"
                  }}
                >
                  {lockedCitation.quote}
                </blockquote>
              </div>
            </div>
          ) : (
            <div className="panel-pad muted">
              Click any inline citation chip ([ev_...]) in the specialist output to lock verbatim passage, byte/char span, and SHA-256 provenance here.
            </div>
          )}
        </aside>
      </div>
    </section>
  );
}
