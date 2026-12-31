import { useState, type ReactNode } from "react";
import type { HelixLagState, MagiViewId, WorkspaceConnectionStatus } from "./magi-types.js";

export interface TriCoreSummary {
  readonly helixState: "green" | "amber" | "red";
  readonly helixValue: string;
  readonly specialistsState: "green" | "amber" | "red";
  readonly specialistsValue: string;
  readonly governanceState: "green" | "amber" | "red";
  readonly governanceValue: string;
}

export interface MagiShellProps {
  readonly activeView: MagiViewId;
  readonly onSelectView: (view: MagiViewId) => void;
  readonly workspaceStatus: WorkspaceConnectionStatus;
  readonly triCore: TriCoreSummary;
  readonly helixLag?: HelixLagState | undefined;
  readonly rebuildingHelix: boolean;
  readonly onRebuildHelix: () => void;
  readonly hasAuthToken: boolean;
  readonly authError?: string | undefined;
  readonly onApplyAuthToken: (token: string | undefined) => void | boolean | Promise<void | boolean>;
  readonly onRefreshAll: () => void;
  readonly children: ReactNode;
}

const navItems: readonly { readonly id: MagiViewId; readonly code: string; readonly label: string }[] = [
  { id: "corpus", code: "01", label: "CORPUS" },
  { id: "reader", code: "02", label: "READER" },
  { id: "specialists", code: "03", label: "SPECIALISTS" },
  { id: "prr", code: "04", label: "PRR & GRAPH" }
];

export function MagiShell({
  activeView,
  onSelectView,
  workspaceStatus,
  triCore,
  helixLag,
  rebuildingHelix,
  onRebuildHelix,
  hasAuthToken,
  authError,
  onApplyAuthToken,
  onRefreshAll,
  children
}: MagiShellProps) {
  const [connOpen, setConnOpen] = useState(false);
  const [tokenDraft, setTokenDraft] = useState("");

  const connState = workspaceStatus.state === "ready"
    ? "green"
    : workspaceStatus.state === "unauthenticated" || workspaceStatus.state === "unavailable" || workspaceStatus.state === "unreachable"
      ? "red"
      : "amber";

  const connLabel = workspaceStatus.state === "ready"
    ? "LINK OK"
    : workspaceStatus.state === "unauthenticated"
      ? "AUTH REQ"
      : workspaceStatus.state === "checking"
        ? "SYNCING"
        : "OFFLINE";

  const kicker = workspaceStatus.label
    ? `${workspaceStatus.label}${workspaceStatus.workspaceId ? ` // ${workspaceStatus.workspaceId}` : ""}`
    : workspaceStatus.workspaceId
      ? `WORKSPACE // ${workspaceStatus.workspaceId}`
      : workspaceStatus.state === "unauthenticated"
        ? "SESSION AUTH REQUIRED"
        : "LOCAL RUNTIME CONSOLE";

  function handleSaveToken(event: React.FormEvent) {
    event.preventDefault();
    const cleaned = tokenDraft.trim();
    setTokenDraft("");
    void Promise.resolve(onApplyAuthToken(cleaned.length > 0 ? cleaned : undefined)).then((ok) => {
      if (ok !== false) {
        setConnOpen(false);
      }
    });
  }

  function handleClearToken() {
    setTokenDraft("");
    void onApplyAuthToken(undefined);
  }

  return (
    <div className="magi-shell">
      <header className="magi-top" aria-label="MAGI Matisse console header">
        <div className="magi-brand">
          <div className="matisse-wrap">
            <h1 className="matisse magi-wordmark">CESTUS</h1>
          </div>
          <div className="magi-kicker" title={kicker}>
            {kicker}
          </div>
        </div>

        <div className="magi-tricore" role="group" aria-label="MAGI tri-core live status">
          <button
            type="button"
            className="tricore-node"
            data-state={triCore.helixState}
            onClick={() => onSelectView("prr")}
            aria-label={`Helix watermark status: ${triCore.helixValue}`}
          >
            <span className="tricore-label">MELCHIOR // HELIX WATERMARK</span>
            <span className="tricore-val">{triCore.helixValue}</span>
          </button>

          <button
            type="button"
            className="tricore-node"
            data-state={triCore.specialistsState}
            onClick={() => onSelectView("specialists")}
            aria-label={`Specialists audit status: ${triCore.specialistsValue}`}
          >
            <span className="tricore-label">BALTHASAR // SPECIALISTS AUDIT</span>
            <span className="tricore-val">{triCore.specialistsValue}</span>
          </button>

          <button
            type="button"
            className="tricore-node"
            data-state={triCore.governanceState}
            onClick={() => onSelectView("corpus")}
            aria-label={`Governance and PRR alerts: ${triCore.governanceValue}`}
          >
            <span className="tricore-label">CASPER // GOVERNANCE & PRR</span>
            <span className="tricore-val">{triCore.governanceValue}</span>
          </button>
        </div>

        <div className="magi-nav-cluster">
          <nav className="magi-nav" aria-label="Primary console views">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="magi-nav-btn"
                aria-current={activeView === item.id ? "page" : undefined}
                onClick={() => onSelectView(item.id)}
              >
                <span>{item.code}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </nav>

          <button
            type="button"
            className="magi-conn-btn"
            data-state={connState}
            aria-expanded={connOpen}
            onClick={() => setConnOpen((open) => !open)}
          >
            {connLabel}
          </button>
        </div>
      </header>

      {connOpen ? (
        <section className="magi-conn-drawer" aria-label="Workspace and authentication controls">
          <div className="magi-conn-grid">
            <div className="field">
              <span className="field-label">RUNTIME STATUS</span>
              <span className="kv-val">
                {workspaceStatus.state.toUpperCase()}
                {workspaceStatus.operatorLabel ? ` · ${workspaceStatus.operatorLabel}` : ""}
                {workspaceStatus.storageLocation ? ` · ${workspaceStatus.storageLocation}` : ""}
              </span>
            </div>

            <form className="row-wrap" onSubmit={handleSaveToken}>
              <label className="field">
                <span className="field-label">IN-MEMORY BEARER TOKEN (AUTHORIZATION HEADER ONLY)</span>
                <input
                  type="password"
                  className="input"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                  placeholder={hasAuthToken ? "TOKEN LOADED IN MEMORY" : "PASTE LOCAL RUNTIME TOKEN"}
                  autoComplete="off"
                />
              </label>
              <button type="submit" className="btn btn-amber">
                APPLY TOKEN
              </button>
              {hasAuthToken || workspaceStatus.state === "ready" ? (
                <button type="button" className="btn btn-wire" onClick={handleClearToken}>
                  CLEAR TOKEN
                </button>
              ) : null}
            </form>
            {authError ? (
              <div role="alert" className="field">
                <span className="slab slab-red">AUTH ERROR</span>
                <span className="kv-val">{authError}</span>
              </div>
            ) : null}
          </div>

          <div className="row-wrap">
            <button type="button" className="btn btn-wire" onClick={onRefreshAll}>
              REFRESH ALL
            </button>
            <button type="button" className="btn btn-wire" onClick={() => setConnOpen(false)}>
              CLOSE
            </button>
          </div>
        </section>
      ) : null}

      {workspaceStatus.state === "unauthenticated" ? (
        <div role="alert" className="lag-banner" aria-label="Authentication required banner">
          <div className="lag-banner-left">
            <span className="slab slab-red">401 AUTH REQUIRED</span>
            <p className="lag-banner-msg">
              Open the local runtime session URL from Cestus startup output, or apply a bearer token in memory via AUTH REQ.
            </p>
          </div>
          <button type="button" className="btn btn-amber" onClick={() => setConnOpen(true)}>
            ENTER TOKEN
          </button>
        </div>
      ) : null}

      {workspaceStatus.state !== "unauthenticated" && helixLag?.lagging ? (
        <div role="alert" className="lag-banner" aria-label="Helix projection lag banner">
          <div className="lag-banner-left">
            <span className="slab slab-red">
              503 {helixLag.code ?? "HELIX_PROJECTION_LAG"}
            </span>
            <p className="lag-banner-msg">
              {helixLag.message ?? "Helix graph projection lags the authoritative ledger. Fail-closed reads are halted."}
              {helixLag.helixHighWaterMark !== undefined ? ` [HELIX HWM ${helixLag.helixHighWaterMark}` : ""}
              {helixLag.ledgerHighWaterMark !== undefined ? ` / LEDGER HWM ${helixLag.ledgerHighWaterMark}]` : helixLag.helixHighWaterMark !== undefined ? "]" : ""}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-amber"
            disabled={rebuildingHelix}
            onClick={onRebuildHelix}
          >
            {rebuildingHelix ? "REBUILDING PROJECTION..." : "REBUILD PROJECTION"}
          </button>
        </div>
      ) : null}

      {workspaceStatus.state !== "unauthenticated" && !helixLag?.lagging && rebuildingHelix ? (
        <div role="status" className="lag-banner" aria-label="Helix projection rebuild status banner">
          <div className="lag-banner-left">
            <span className="slab slab-amber">REBUILDING</span>
            <p className="lag-banner-msg">
              Helix graph projection rebuild is running from the authoritative ledger.
            </p>
          </div>
          <button type="button" className="btn btn-amber" disabled>
            REBUILDING PROJECTION...
          </button>
        </div>
      ) : null}

      <main className="magi-main">{children}</main>
    </div>
  );
}
