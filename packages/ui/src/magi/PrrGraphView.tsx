import { useEffect, useMemo, useState } from "react";
import type { IdentifierHubKind } from "../../../ontology/src/helix-bridge.js";
import type { KnowledgeWorkspaceDto } from "../../../ontology/src/knowledge-projection.js";
import type { PrrWorkspaceDto } from "../../../prr/src/read-api.js";
import type { EvidenceWorkspaceDto } from "../evidence/evidence-types.js";
import type { OntologyWorkspaceDto } from "../ontology/ontology-types.js";
import type {
  ConnectionPathsApiResponse,
  HelixLagState,
  MagiApiClient,
  QueryExplainApiResponse
} from "./magi-types.js";

export interface PrrGraphViewProps {
  readonly api: MagiApiClient;
  readonly requestsWorkspace?: PrrWorkspaceDto | undefined;
  readonly requestsLoading: boolean;
  readonly requestsError?: string | undefined;
  readonly ontologyWorkspace?: OntologyWorkspaceDto | undefined;
  readonly knowledgeWorkspace?: KnowledgeWorkspaceDto | undefined;
  readonly evidenceWorkspace?: EvidenceWorkspaceDto | undefined;
  readonly initialHubQuery?: { readonly hubKind: IdentifierHubKind; readonly value: string } | undefined;
  readonly onOpenInReader: (evidenceId: string) => void;
  readonly onRequestsUpdated: (workspace: PrrWorkspaceDto) => void;
  readonly onHelixLag: (lag: HelixLagState) => void;
  readonly onReloadAll: () => void;
}

const HUB_KINDS: readonly IdentifierHubKind[] = [
  "contract",
  "vendor",
  "agency",
  "facility",
  "address",
  "prr"
];

function formatCents(cents: number | undefined, currency = "USD"): string {
  if (cents === undefined) return "—";
  return `${currency} $${(cents / 100).toFixed(2)}`;
}

export function PrrGraphView({
  api,
  requestsWorkspace,
  requestsLoading,
  requestsError,
  ontologyWorkspace,
  knowledgeWorkspace,
  evidenceWorkspace,
  initialHubQuery,
  onOpenInReader,
  onRequestsUpdated,
  onHelixLag,
  onReloadAll
}: PrrGraphViewProps) {
  const cards = requestsWorkspace?.cards ?? [];
  const [selectedPrrId, setSelectedPrrId] = useState<string | undefined>();
  const [draftOpen, setDraftOpen] = useState(false);
  const [agencyName, setAgencyName] = useState("");
  const [agencyEmail, setAgencyEmail] = useState("");
  const [requesterName, setRequesterName] = useState("");
  const [requestText, setRequestText] = useState("");
  const [prrBusy, setPrrBusy] = useState(false);
  const [prrFeedback, setPrrFeedback] = useState<{ readonly kind: "ok" | "err"; readonly text: string } | undefined>();
  const [activePacketPreview, setActivePacketPreview] = useState<{
    readonly draftId: string;
    readonly packetKind: "fee-challenge" | "elected-official-escalation";
    readonly title: string;
    readonly addressee: string;
    readonly body: string;
  } | undefined>();

  const [sourceHubKind, setSourceHubKind] = useState<IdentifierHubKind>(initialHubQuery?.hubKind ?? "vendor");
  const [sourceHubValue, setSourceHubValue] = useState(initialHubQuery?.value ?? "");
  const [targetHubKind, setTargetHubKind] = useState<IdentifierHubKind>("agency");
  const [maxHops, setMaxHops] = useState<number>(3);
  const [pathBusy, setPathBusy] = useState(false);
  const [pathResult, setPathResult] = useState<ConnectionPathsApiResponse | undefined>();
  const [pathError, setPathError] = useState<string | undefined>();

  const [explainMode, setExplainMode] = useState<"watermark" | "connection_paths" | "hybrid_search">("watermark");
  const [explainBusy, setExplainBusy] = useState(false);
  const [explainResult, setExplainResult] = useState<QueryExplainApiResponse | undefined>();
  const [explainError, setExplainError] = useState<string | undefined>();

  const [graphFeedback, setGraphFeedback] = useState<{ readonly kind: "ok" | "err"; readonly text: string } | undefined>();

  useEffect(() => {
    if (initialHubQuery) {
      setSourceHubKind(initialHubQuery.hubKind);
      setSourceHubValue(initialHubQuery.value);
    }
  }, [initialHubQuery]);

  const selectedDetail = useMemo(() => {
    const id = selectedPrrId ?? cards[0]?.prrRequestId;
    return requestsWorkspace?.requestDetails.find((detail) => detail.prrRequestId === id);
  }, [requestsWorkspace, cards, selectedPrrId]);

  const overdueCount = useMemo(
    () => cards.filter((card) => card.dueState === "overdue").length,
    [cards]
  );

  const proposedAssertions = useMemo(
    () => (knowledgeWorkspace?.proposals ?? []).filter((p) => p.reviewState === "proposed"),
    [knowledgeWorkspace]
  );

  const exportPreview = evidenceWorkspace?.governance.exportPreview;
  const sendGateAllReady = selectedDetail
    ? selectedDetail.sendGate.every((check) => check.ready && !check.locked)
    : false;

  async function handleCreateDraft(event: React.FormEvent) {
    event.preventDefault();
    const pack = requestsWorkspace?.builder.jurisdictionPacks[0] ?? {
      name: "florida-public-records",
      version: "0.1.0"
    };
    if (!agencyName.trim() || !requesterName.trim() || !requestText.trim()) return;
    setPrrBusy(true);
    setPrrFeedback(undefined);
    try {
      const res = await api.createDraftRequest({
        jurisdictionPack: { name: pack.name, version: pack.version },
        agency: {
          name: agencyName.trim(),
          ...(agencyEmail.trim() ? { email: agencyEmail.trim() } : {})
        },
        requester: { name: requesterName.trim() },
        requestText: requestText.trim()
      });
      onRequestsUpdated(res.workspace);
      if (res.ok) {
        setSelectedPrrId(res.prrRequestId);
        setDraftOpen(false);
        setAgencyName("");
        setAgencyEmail("");
        setRequestText("");
        setPrrFeedback({
          kind: "ok",
          text: `Draft ${res.prrRequestId} saved to ledger. External send remains HUMAN-ONLY gated.`
        });
      } else {
        setPrrFeedback({ kind: "err", text: res.diagnostic.message });
      }
    } catch (error) {
      setPrrFeedback({ kind: "err", text: error instanceof Error ? error.message : "Draft creation failed." });
    } finally {
      setPrrBusy(false);
    }
  }

  async function handleDraftPacket(kind: "fee-challenge" | "elected-official-escalation") {
    if (!selectedDetail) return;
    setPrrBusy(true);
    setPrrFeedback(undefined);
    try {
      const res =
        kind === "fee-challenge"
          ? await api.draftFeeChallenge(selectedDetail.prrRequestId)
          : await api.draftElectedOfficialEscalation(selectedDetail.prrRequestId);
      onRequestsUpdated(res.workspace);
      if (res.ok && res.packet) {
        setActivePacketPreview({
          draftId: res.packet.draftId,
          packetKind: res.packet.packetKind,
          title: res.packet.title,
          addressee: res.packet.addressee,
          body: res.packet.body
        });
        setPrrFeedback({
          kind: "ok",
          text: `Prepared ${kind} draft ${res.packet.draftId} (externalEffect: none, autonomousSend: false).`
        });
      } else {
        setPrrFeedback({ kind: "err", text: res.diagnostic?.message ?? "Draft generation blocked." });
      }
    } finally {
      setPrrBusy(false);
    }
  }

  async function handleApprovePacket() {
    if (!selectedDetail || !activePacketPreview) return;
    setPrrBusy(true);
    setPrrFeedback(undefined);
    try {
      const res =
        activePacketPreview.packetKind === "fee-challenge"
          ? await api.approveFeeChallenge(selectedDetail.prrRequestId, activePacketPreview.draftId)
          : await api.approveElectedOfficialEscalation(selectedDetail.prrRequestId, activePacketPreview.draftId);
      onRequestsUpdated(res.workspace);
      setPrrFeedback({
        kind: res.ok ? "ok" : "err",
        text: res.ok
          ? `Human approval recorded for ${activePacketPreview.draftId}. External dispatch remains manual human-only.`
          : (res.diagnostic?.message ?? "Approval blocked.")
      });
    } finally {
      setPrrBusy(false);
    }
  }

  async function handleQueryConnectionPaths(event: React.FormEvent) {
    event.preventDefault();
    if (!sourceHubValue.trim()) return;
    setPathBusy(true);
    setPathError(undefined);
    try {
      const res = await api.queryConnectionPaths({
        source: { kind: "hub", hubKind: sourceHubKind, value: sourceHubValue.trim() },
        targetHubs: [{ hubKind: targetHubKind }],
        minHops: 1,
        maxHops,
        limit: 10
      });
      if (res.lag) {
        onHelixLag(res.lag);
        setPathError(res.lag.message);
        setPathResult(undefined);
      } else if (res.error) {
        setPathError(res.error);
        setPathResult(undefined);
      } else {
        setPathResult(res.data);
      }
    } finally {
      setPathBusy(false);
    }
  }

  async function handleRunExplain() {
    setExplainBusy(true);
    setExplainError(undefined);
    try {
      const res = await api.explainOntologyQuery({
        mode: explainMode,
        ...(sourceHubValue.trim() ? { queryText: sourceHubValue.trim() } : {})
      });
      if (res.lag) {
        onHelixLag(res.lag);
        setExplainError(res.lag.message);
        setExplainResult(undefined);
      } else if (res.error) {
        setExplainError(res.error);
        setExplainResult(undefined);
      } else {
        setExplainResult(res.data);
      }
    } finally {
      setExplainBusy(false);
    }
  }

  async function handleAcceptProposal(assertionId: string) {
    if (!knowledgeWorkspace) return;
    setGraphFeedback(undefined);
    const res = await api.executeKnowledgeCommand({
      action: "review",
      decisionId: `dec_accept_${assertionId}_${Date.now().toString(36)}`,
      expectedRevision: knowledgeWorkspace.revision,
      assertionId,
      decision: "accept",
      rationale: "Human investigator verified verbatim source citation."
    });
    setGraphFeedback({ kind: res.ok ? "ok" : "err", text: res.message ?? (res.ok ? "Accepted." : "Blocked.") });
    if (res.ok) onReloadAll();
  }

  return (
    <section aria-label="04 PRR docket and cross-agency graph ledger" className="pane">
      <div className="title-card-strip">
        <div className="title-card-heading">
          <div className="matisse-wrap">
            <h2 className="matisse title-card-title">04 PRR &amp; GRAPH // HUMAN-GATED DOCKET</h2>
          </div>
          <p className="title-card-sub">
            STATUTORY DEADLINES · HUMAN-ONLY SEND GATE (prr_send) · IDENTIFIERHUB CONNECTION LEDGER · /v2/query/explain
          </p>
        </div>

        <div className="verdict-slabs">
          <span className="slab slab-wire">
            REQUESTS <span className="slab-num">{cards.length}</span>
          </span>
          <span className={overdueCount > 0 ? "slab slab-red" : "slab slab-green"}>
            OVERDUE <span className="slab-num">{overdueCount}</span>
          </span>
          <span className="slab slab-amber">
            HWM <span className="slab-num">{ontologyWorkspace?.sourceHighWaterMark ?? "—"}</span>
          </span>
          <span className="slab slab-red">SEND GATE // HUMAN-ONLY</span>
        </div>
      </div>

      <div className="split-prr">
        <div className="pane">
          <div className="section-bar">
            <h3 className="section-kicker">PUBLIC RECORDS REQUEST DOCKET</h3>
            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-amber btn-sm"
                onClick={() => setDraftOpen((open) => !open)}
              >
                {draftOpen ? "CLOSE COMPOSER" : "NEW PRR DRAFT"}
              </button>
              <button type="button" className="btn btn-wire btn-sm" onClick={onReloadAll}>
                REFRESH
              </button>
            </div>
          </div>

          {draftOpen ? (
            <form className="panel-pad rule-bottom stack-sm" onSubmit={handleCreateDraft}>
              <h4 className="section-kicker">NEW DRAFT PRR (LOCAL LEDGER ONLY — NEVER AUTO-SENT)</h4>
              <div className="row-wrap">
                <label className="field" style={{ flex: "1 1 180px" }}>
                  <span className="field-label">AGENCY NAME</span>
                  <input
                    className="input"
                    value={agencyName}
                    onChange={(event) => setAgencyName(event.target.value)}
                    placeholder="County Sheriff Records Division"
                    required
                  />
                </label>
                <label className="field" style={{ flex: "1 1 180px" }}>
                  <span className="field-label">AGENCY EMAIL</span>
                  <input
                    className="input"
                    value={agencyEmail}
                    onChange={(event) => setAgencyEmail(event.target.value)}
                    placeholder="records@example.gov"
                  />
                </label>
                <label className="field" style={{ flex: "1 1 160px" }}>
                  <span className="field-label">REQUESTER</span>
                  <input
                    className="input"
                    value={requesterName}
                    onChange={(event) => setRequesterName(event.target.value)}
                    placeholder="Investigator Name"
                    required
                  />
                </label>
              </div>
              <label className="field">
                <span className="field-label">REQUEST SCOPE TEXT</span>
                <textarea
                  className="textarea"
                  value={requestText}
                  onChange={(event) => setRequestText(event.target.value)}
                  placeholder="Specify public records scope, date range, and statutory citation..."
                  required
                />
              </label>
              <button type="submit" className="btn btn-amber" disabled={prrBusy}>
                {prrBusy ? "SAVING DRAFT..." : "COMMIT DRAFT TO LEDGER"}
              </button>
            </form>
          ) : null}

          {prrFeedback ? (
            <div className="panel-pad rule-bottom">
              <div role="status" className={prrFeedback.kind === "ok" ? "alert-green" : "alert-red"}>
                {prrFeedback.text}
              </div>
            </div>
          ) : null}

          {requestsError ? (
            <div role="alert" className="panel-pad">
              <div className="alert-red">{requestsError}</div>
            </div>
          ) : requestsLoading && !requestsWorkspace ? (
            <div className="panel-pad muted">LOADING PRR DOCKET...</div>
          ) : cards.length === 0 ? (
            <div className="panel-pad muted">No public records requests recorded yet. Click NEW PRR DRAFT to compose one.</div>
          ) : (
            <table className="docket-table" aria-label="Public records request docket">
              <thead>
                <tr>
                  <th className="docket-col-id">PRR ID</th>
                  <th className="docket-col-agency">AGENCY</th>
                  <th className="docket-col-status">STATUS</th>
                  <th className="docket-col-due">DEADLINE</th>
                  <th className="docket-col-fee">FEE</th>
                  <th className="docket-col-gate">SEND GATE</th>
                </tr>
              </thead>
              <tbody>
                {cards.map((card) => (
                  <tr
                    key={card.prrRequestId}
                    data-selected={selectedDetail?.prrRequestId === card.prrRequestId ? "true" : "false"}
                    onClick={() => {
                      setSelectedPrrId(card.prrRequestId);
                      setActivePacketPreview(undefined);
                    }}
                  >
                    <td title={card.prrRequestId}>{card.prrRequestId}</td>
                    <td title={card.agencyName}>{card.agencyName}</td>
                    <td>{card.status.toUpperCase()}</td>
                    <td className={card.dueState === "overdue" ? "text-red" : "text-amber"}>
                      {card.deadlineDate ?? "UNFILED"}
                    </td>
                    <td>{card.feeSignal ?? "—"}</td>
                    <td className="text-red">HUMAN-ONLY</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {selectedDetail ? (
            <div className="panel-pad stack-md rule-top" aria-label="Selected PRR detail and human send gate">
              <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                <div>
                  <div className="text-amber">
                    {selectedDetail.prrRequestId} · {selectedDetail.agencyName}
                  </div>
                  <div className="muted" style={{ fontSize: "11px" }}>
                    PACK: {selectedDetail.jurisdictionPack.name}@{selectedDetail.jurisdictionPack.version} · STATUS:{" "}
                    {selectedDetail.status.toUpperCase()}
                  </div>
                </div>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-wire btn-sm"
                    disabled={prrBusy}
                    onClick={() => void handleDraftPacket("fee-challenge")}
                  >
                    DRAFT FEE CHALLENGE
                  </button>
                  <button
                    type="button"
                    className="btn btn-wire btn-sm"
                    disabled={prrBusy}
                    onClick={() => void handleDraftPacket("elected-official-escalation")}
                  >
                    DRAFT ESCALATION
                  </button>
                </div>
              </div>

              <div className="row-wrap">
                <span className="slab slab-wire">
                  DEADLINE {selectedDetail.activeDeadline?.deadlineDate ?? "NONE"}
                </span>
                <span className={selectedDetail.feeEstimate ? "slab slab-amber" : "slab slab-dim"}>
                  FEE {formatCents(selectedDetail.feeEstimate?.amountCents, selectedDetail.feeEstimate?.currency)}
                </span>
                {selectedDetail.stallingSignals.map((sig, idx) => (
                  <span key={idx} className="slab slab-red">
                    {sig.kind.toUpperCase()}
                  </span>
                ))}
              </div>

              <div className="path-card stack-sm">
                <span className="field-label">DRAFT / FOLLOW-UP PREVIEW (READABLE — NOT SENT)</span>
                {activePacketPreview ? (
                  <>
                    <div className="text-amber">
                      {activePacketPreview.title} → {activePacketPreview.addressee}
                    </div>
                    <pre className="code-block">{activePacketPreview.body}</pre>
                    <button
                      type="button"
                      className="btn btn-green btn-sm"
                      disabled={prrBusy}
                      onClick={() => void handleApprovePacket()}
                    >
                      RECORD HUMAN APPROVAL FOR DRAFT (NO AUTO-SEND)
                    </button>
                  </>
                ) : selectedDetail.followUpDraft ? (
                  <>
                    <div className="text-amber">
                      SUBJECT: {selectedDetail.followUpDraft.subject} · TO:{" "}
                      {selectedDetail.followUpDraft.recipients.join(", ") || "UNSET"}
                    </div>
                    <pre className="code-block">{selectedDetail.followUpDraft.body}</pre>
                  </>
                ) : (
                  <pre className="code-block">{selectedDetail.requestText}</pre>
                )}
              </div>

              <div
                className="human-gate-box stack-sm"
                data-ready={sendGateAllReady ? "true" : "false"}
                aria-label="Human-only PRR send gate"
              >
                <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                  <span className="slab slab-red">HUMAN-ONLY SEND GATE (prr_send)</span>
                  <span className={sendGateAllReady ? "slab slab-green" : "slab slab-red"}>
                    {sendGateAllReady ? "CHECKS READY — MANUAL DISPATCH ONLY" : "LOCKED — BLOCKED"}
                  </span>
                </div>
                <p className="lag-banner-msg">
                  Cestus NEVER auto-sends public records requests or legal escalations. Copy and dispatch externally only after every statutory check below is green.
                </p>
                {selectedDetail.sendGate.map((check) => (
                  <div key={check.id} className="row-wrap" style={{ justifyContent: "space-between", fontSize: "11px" }}>
                    <span>
                      [{check.ready ? "PASS" : "LOCKED"}] {check.label}
                    </span>
                    <span className="muted">{check.detail}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <aside className="pane pane-right" aria-label="Cross-agency connection ledger and query explain">
          <div className="section-bar">
            <h3 className="section-kicker">CONNECTION LEDGER // IDENTIFIERHUB PATHS</h3>
            <span className="slab slab-amber">HELIX</span>
          </div>

          <form className="panel-pad rule-bottom stack-sm" onSubmit={handleQueryConnectionPaths}>
            <div className="row-wrap">
              <label className="field" style={{ width: "110px" }}>
                <span className="field-label">SOURCE HUB</span>
                <select
                  className="select"
                  value={sourceHubKind}
                  onChange={(event) => setSourceHubKind(event.target.value as IdentifierHubKind)}
                >
                  {HUB_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {kind.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" style={{ flex: "1 1 160px" }}>
                <span className="field-label">IDENTIFIER VALUE</span>
                <input
                  className="input"
                  value={sourceHubValue}
                  onChange={(event) => setSourceHubValue(event.target.value)}
                  placeholder="VENDOR, CONTRACT, OR PRR..."
                  required
                />
              </label>
            </div>

            <div className="row-wrap">
              <label className="field" style={{ flex: "1 1 120px" }}>
                <span className="field-label">TARGET HUB KIND</span>
                <select
                  className="select"
                  value={targetHubKind}
                  onChange={(event) => setTargetHubKind(event.target.value as IdentifierHubKind)}
                >
                  {HUB_KINDS.map((kind) => (
                    <option key={kind} value={kind}>
                      {kind.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" style={{ width: "86px" }}>
                <span className="field-label">MAX HOPS</span>
                <select
                  className="select"
                  value={String(maxHops)}
                  onChange={(event) => setMaxHops(Number(event.target.value))}
                >
                  <option value="1">1 HOP</option>
                  <option value="2">2 HOPS</option>
                  <option value="3">3 HOPS</option>
                  <option value="4">4 HOPS</option>
                </select>
              </label>
              <button type="submit" className="btn btn-amber" disabled={pathBusy || !sourceHubValue.trim()}>
                {pathBusy ? "TRACING..." : "TRACE PATHS"}
              </button>
            </div>

            {pathError ? (
              <div role="alert" className="alert-red">
                {pathError}
              </div>
            ) : null}

            {pathResult ? (
              <div className="path-hop-chain" aria-label="Cross-agency connection path results">
                <div className="row-wrap">
                  <span className="slab slab-green">
                    PATHS {pathResult.paths.length} / {pathResult.totalCount}
                  </span>
                  <span className="slab slab-wire">DB {pathResult.databaseName}</span>
                </div>
                {pathResult.paths.length === 0 ? (
                  <div className="muted">No multi-hop connection paths matched in current Helix snapshot.</div>
                ) : (
                  pathResult.paths.map((path) => (
                    <div key={path.pathId} className="path-card stack-sm">
                      <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                        <span className="text-amber">
                          {path.source.displayLabel} → {path.target.displayLabel}
                        </span>
                        <span className="slab slab-dim">{path.hopCount} HOPS</span>
                      </div>
                      {path.agencies.length > 0 ? (
                        <div className="kv-val muted">AGENCIES: {path.agencies.join(" · ")}</div>
                      ) : null}
                      {path.hops.map((hop) => (
                        <div key={`${path.pathId}-${hop.hopIndex}`} style={{ fontSize: "11px" }}>
                          H{hop.hopIndex}: {hop.from.displayLabel} —[{hop.edgeLabel}]→ {hop.to.displayLabel}
                        </div>
                      ))}
                      {path.evidenceRefs.length > 0 ? (
                        <div className="row-wrap">
                          {path.evidenceRefs.slice(0, 4).map((ref) => (
                            <button
                              key={`${path.pathId}-${ref.evidenceId}`}
                              type="button"
                              className="citation-chip"
                              onClick={() => onOpenInReader(ref.evidenceId)}
                            >
                              [{ref.evidenceId}]
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </form>

          <div className="section-bar">
            <h3 className="section-kicker">/v2/query/explain DIAGNOSTIC</h3>
            <div className="row-wrap">
              <select
                className="select"
                aria-label="Query explain mode"
                style={{ width: "136px", padding: "3px 6px" }}
                value={explainMode}
                onChange={(event) =>
                  setExplainMode(event.target.value as "watermark" | "connection_paths" | "hybrid_search")
                }
              >
                <option value="watermark">WATERMARK</option>
                <option value="connection_paths">CONN PATHS</option>
                <option value="hybrid_search">HYBRID RRF</option>
              </select>
              <button
                type="button"
                className="btn btn-wire btn-sm"
                disabled={explainBusy}
                onClick={() => void handleRunExplain()}
              >
                {explainBusy ? "PROBING..." : "RUN EXPLAIN"}
              </button>
            </div>
          </div>

          <div className="panel-pad rule-bottom stack-sm">
            {explainError ? <div role="alert" className="alert-red">{explainError}</div> : null}
            {explainResult ? (
              <>
                <div className="row-wrap">
                  <span className={explainResult.synced ? "slab slab-green" : "slab slab-red"}>
                    {explainResult.synced ? "WATERMARK SYNCED" : "LAGGING"}
                  </span>
                  <span className="slab slab-wire">
                    LEDGER {explainResult.ledgerRevision} / HELIX {explainResult.helixRevision}
                  </span>
                  <span className="slab slab-dim">
                    EXPLAIN {explainResult.explainSupported ? "LIVE" : "SUMMARY"}
                  </span>
                </div>
                {explainResult.diagnostics.map((line, idx) => (
                  <div key={idx} className="kv-val muted">
                    {line}
                  </div>
                ))}
                {explainResult.plan !== undefined ? (
                  <pre className="code-block">{JSON.stringify(explainResult.plan, null, 2)}</pre>
                ) : null}
              </>
            ) : (
              <div className="muted">Run /v2/query/explain to verify Helix watermark alignment and query plan posture.</div>
            )}
          </div>

          <div className="section-bar">
            <h3 className="section-kicker">HUMAN GATES // GRAPH &amp; EXPORT</h3>
            <span className="slab slab-red">MANUAL ONLY</span>
          </div>

          <div className="panel-pad stack-sm">
            <div className="row-wrap">
              <span className="slab slab-amber">
                PROPOSED ASSERTIONS {proposedAssertions.length}
              </span>
              <span className={exportPreview && exportPreview.excludedEvidence.length > 0 ? "slab slab-red" : "slab slab-green"}>
                EXPORT INCLUDED {exportPreview?.includedEvidence.length ?? 0} / EXCLUDED{" "}
                {exportPreview?.excludedEvidence.length ?? 0}
              </span>
            </div>

            {graphFeedback ? (
              <div role="status" className={graphFeedback.kind === "ok" ? "alert-green" : "alert-red"}>
                {graphFeedback.text}
              </div>
            ) : null}

            {proposedAssertions.slice(0, 4).map((prop) => (
              <div key={prop.assertionId} className="path-card stack-sm">
                <div className="kv-val">
                  <strong>{prop.assertionId}</strong> · {prop.predicate}
                </div>
                <button
                  type="button"
                  className="btn btn-green btn-sm"
                  onClick={() => void handleAcceptProposal(prop.assertionId)}
                >
                  ACCEPT PROPOSAL (graph_acceptance)
                </button>
              </div>
            ))}
          </div>
        </aside>
      </div>
    </section>
  );
}
