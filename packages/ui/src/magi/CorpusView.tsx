import { useMemo, useState } from "react";
import { governanceTags, type GovernanceTag } from "../../../ontology/src/governance-policy.js";
import { locatorLabel } from "../evidence/evidence-location.js";
import type { EvidenceItemDto, EvidenceWorkspaceDto } from "../evidence/evidence-types.js";
import type { IngestionJobDto, IngestionSourceDto, IngestionWorkspaceDto } from "../ingestion/ingestion-types.js";
import type { EvidenceSearchResponse, MagiApiClient } from "./magi-types.js";

export interface CorpusViewProps {
  readonly api: MagiApiClient;
  readonly evidenceWorkspace?: EvidenceWorkspaceDto | undefined;
  readonly evidenceLoading: boolean;
  readonly evidenceError?: string | undefined;
  readonly ingestionWorkspace?: IngestionWorkspaceDto | undefined;
  readonly ingestionSources: readonly IngestionSourceDto[];
  readonly ingestionJobs: readonly IngestionJobDto[];
  readonly onOpenInReader: (evidenceId: string, extractionId?: string, passageIndex?: number) => void;
  readonly onWorkspaceUpdated: (workspace: EvidenceWorkspaceDto) => void;
  readonly onReloadCorpus: () => void;
}

type GovernanceFilter = "all" | "public_safe" | "quarantined" | "restricted" | "unreviewed";

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function shortHash(hash: string | undefined): string {
  if (!hash) return "—";
  return hash.replace(/^sha256:/, "").slice(0, 10);
}

function docTitle(item: EvidenceItemDto): string {
  const path = item.occurrences[0]?.sourcePath;
  if (path) return path;
  return item.source?.label ?? item.evidenceId;
}

function activeTagNames(item: EvidenceItemDto): readonly GovernanceTag[] {
  return item.governanceTags
    .filter((tag) => tag.status === "active")
    .map((tag) => tag.tag);
}

function latestParseState(item: EvidenceItemDto): string {
  const job = item.parseJobs.at(-1);
  if (!job) return "UNPARSED";
  if (job.state === "succeeded" && job.coverageStatus === "partial") return "PARTIAL";
  return job.state.toUpperCase();
}

export function CorpusView({
  api,
  evidenceWorkspace,
  evidenceLoading,
  evidenceError,
  ingestionWorkspace,
  ingestionSources,
  ingestionJobs,
  onOpenInReader,
  onWorkspaceUpdated,
  onReloadCorpus
}: CorpusViewProps) {
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [filterText, setFilterText] = useState("");
  const [govFilter, setGovFilter] = useState<GovernanceFilter>("all");
  const [sourceFilter, setSourceFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFormat, setSearchFormat] = useState("");
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchResult, setSearchResult] = useState<EvidenceSearchResponse | undefined>();
  const [searchError, setSearchError] = useState<string | undefined>();

  const [reviewTag, setReviewTag] = useState<GovernanceTag>("public_safe");
  const [reviewAction, setReviewAction] = useState<"affirm" | "add" | "remove">("affirm");
  const [reviewRationale, setReviewRationale] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionStatus, setActionStatus] = useState<{ readonly kind: "ok" | "err"; readonly text: string } | undefined>();

  const [ingestOpen, setIngestOpen] = useState(false);
  const [newSourceId, setNewSourceId] = useState("");
  const [newSourceLabel, setNewSourceLabel] = useState("");
  const [newSourcePath, setNewSourcePath] = useState("");
  const [activeSourceId, setActiveSourceId] = useState("");

  const items = evidenceWorkspace?.items ?? [];

  const filteredItems = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return items.filter((item) => {
      if (sourceFilter && !item.sourceCollections.some((src) => src.sourceCollectionId === sourceFilter)) {
        return false;
      }
      const tags = activeTagNames(item);
      if (govFilter === "quarantined" && !item.quarantined && !item.tombstoned) return false;
      if (govFilter === "public_safe" && !tags.includes("public_safe")) return false;
      if (
        govFilter === "restricted" &&
        !tags.some((t) =>
          t === "contains_pii" ||
          t === "credential_risk" ||
          t === "source_identity" ||
          t === "export_restricted" ||
          t === "legal_risk" ||
          t === "law_enforcement_sensitive" ||
          t === "private_correspondence"
        )
      ) {
        return false;
      }
      if (govFilter === "unreviewed" && item.governanceTags.length > 0) return false;
      if (!q) return true;
      return (
        item.evidenceId.toLowerCase().includes(q) ||
        docTitle(item).toLowerCase().includes(q) ||
        (item.contentHash ?? "").toLowerCase().includes(q) ||
        item.sourceCollections.some((s) => s.label.toLowerCase().includes(q))
      );
    });
  }, [items, filterText, govFilter, sourceFilter]);

  const selectedItem = useMemo(() => {
    return filteredItems.find((item) => item.evidenceId === selectedId) ?? filteredItems[0];
  }, [filteredItems, selectedId]);

  const selectedReview = useMemo(() => {
    if (!selectedItem || !evidenceWorkspace) return undefined;
    return evidenceWorkspace.governance.reviews.find((r) => r.evidenceRef === selectedItem.evidenceId);
  }, [evidenceWorkspace, selectedItem]);

  const metrics = useMemo(() => {
    const total = items.length;
    const extracted = items.filter((i) => i.parseJobs.some((j) => j.state === "succeeded")).length;
    const quarantined = items.filter((i) => i.quarantined || i.tombstoned).length;
    const unreviewed = items.filter((i) => i.governanceTags.length === 0).length;
    return { total, extracted, quarantined, unreviewed };
  }, [items]);

  const allSources = useMemo(() => {
    const map = new Map<string, string>();
    for (const src of ingestionSources) {
      map.set(src.sourceCollectionId, src.label);
    }
    for (const item of items) {
      for (const src of item.sourceCollections) {
        if (!map.has(src.sourceCollectionId)) {
          map.set(src.sourceCollectionId, src.label);
        }
      }
    }
    return [...map.entries()];
  }, [ingestionSources, items]);

  async function runPassageSearch(offset = 0) {
    if (!searchQuery.trim()) return;
    setSearchBusy(true);
    setSearchError(undefined);
    try {
      const res = await api.searchEvidence({
        q: searchQuery.trim(),
        limit: 20,
        offset,
        ...(sourceFilter ? { sourceCollectionId: sourceFilter } : {}),
        ...(searchFormat ? { format: searchFormat } : {})
      });
      setSearchResult(res);
    } catch (error) {
      setSearchResult(undefined);
      setSearchError(error instanceof Error ? error.message : "Passage search unavailable.");
    } finally {
      setSearchBusy(false);
    }
  }

  async function handleSubmitGovernanceReview(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedItem || !reviewRationale.trim()) return;
    setActionBusy(true);
    setActionStatus(undefined);
    try {
      if (selectedReview?.classificationStatus === "missing") {
        await api.recordInitialClassification({
          evidenceRef: selectedItem.evidenceId,
          tag: reviewTag,
          rationale: reviewRationale.trim()
        });
        onReloadCorpus();
        setActionStatus({ kind: "ok", text: `Initial classification ${reviewTag} recorded for ${selectedItem.evidenceId}.` });
      } else {
        const res = await api.appendGovernanceReview({
          evidenceRef: selectedItem.evidenceId,
          tag: reviewTag,
          action: reviewAction,
          rationale: reviewRationale.trim()
        });
        onWorkspaceUpdated(res.workspace);
        setActionStatus({ kind: "ok", text: `Governance ${reviewAction} (${reviewTag}) committed to ledger.` });
      }
      setReviewRationale("");
    } catch (error) {
      setActionStatus({ kind: "err", text: error instanceof Error ? error.message : "Governance review blocked." });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRegisterSource(event: React.FormEvent) {
    event.preventDefault();
    if (!newSourceId.trim() || !newSourceLabel.trim() || !newSourcePath.trim()) return;
    setActionBusy(true);
    setActionStatus(undefined);
    try {
      const normalizedPath = newSourcePath.trim();
      const res = await api.registerSource({
        sourceCollectionId: newSourceId.trim(),
        label: newSourceLabel.trim(),
        rootUri: normalizedPath.startsWith("file://") ? normalizedPath : `file://${normalizedPath}`,
        sourceRoot: normalizedPath
      });
      if (!res.ok) {
        setActionStatus({ kind: "err", text: res.error.message });
      } else {
        setActiveSourceId(res.review.sourceCollectionId);
        setActionStatus({ kind: "ok", text: `Source ${res.review.sourceCollectionId} registered.` });
        onReloadCorpus();
      }
    } catch (error) {
      setActionStatus({ kind: "err", text: error instanceof Error ? error.message : "Source registration failed." });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRunLocalParse() {
    setActionBusy(true);
    setActionStatus(undefined);
    try {
      const res = await api.runLocalParsing(activeSourceId || undefined);
      setActionStatus({ kind: "ok", text: `Local parsing executed (${res.jobs.length} tracked jobs).` });
      onReloadCorpus();
    } catch (error) {
      setActionStatus({ kind: "err", text: error instanceof Error ? error.message : "Local parsing failed." });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRetryJob(jobId: string) {
    setActionBusy(true);
    setActionStatus(undefined);
    try {
      const res = await api.retryIngestionJob({ jobId });
      if (!res.ok) {
        setActionStatus({ kind: "err", text: res.error.message });
      } else {
        setActionStatus({ kind: "ok", text: `Retried job ${jobId}.` });
        onReloadCorpus();
      }
    } catch (error) {
      setActionStatus({ kind: "err", text: error instanceof Error ? error.message : "Job retry failed." });
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <section aria-label="01 Corpus evidence index" className="pane">
      <div className="title-card-strip">
        <div className="title-card-heading">
          <div className="matisse-wrap">
            <h2 className="matisse title-card-title">01 CORPUS // EVIDENCE LEDGER INDEX</h2>
          </div>
          <p className="title-card-sub">
            CANONICAL EVIDENCE PROVENANCE · PASSAGE SEARCH (FTS5 BM25) · GOVERNANCE & INGESTION PIPELINE
          </p>
        </div>

        <div className="verdict-slabs" aria-label="Corpus live metrics">
          <span className="slab slab-wire">
            DOCS <span className="slab-num">{metrics.total}</span>
          </span>
          <span className="slab slab-green">
            EXTRACTED <span className="slab-num">{metrics.extracted}</span>
          </span>
          <span className={metrics.quarantined > 0 ? "slab slab-red" : "slab slab-dim"}>
            QUARANTINED <span className="slab-num">{metrics.quarantined}</span>
          </span>
          <span className={metrics.unreviewed > 0 ? "slab slab-amber" : "slab slab-dim"}>
            UNREVIEWED <span className="slab-num">{metrics.unreviewed}</span>
          </span>
        </div>
      </div>

      <div className="split-corpus">
        <div className="pane">
          <div className="toolbar">
            <form
              className="row-wrap"
              style={{ flex: "2 1 340px" }}
              onSubmit={(event) => {
                event.preventDefault();
                void runPassageSearch(0);
              }}
            >
              <label className="field" style={{ flex: "1 1 200px" }}>
                <span className="field-label">PASSAGE SEARCH (BM25 / FTS5)</span>
                <input
                  className="input"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="SEARCH EXTRACTED PASSAGES..."
                  maxLength={500}
                />
              </label>
              <label className="field" style={{ width: "92px" }}>
                <span className="field-label">FORMAT</span>
                <select className="select" value={searchFormat} onChange={(event) => setSearchFormat(event.target.value)}>
                  <option value="">ALL</option>
                  <option value="pdf">PDF</option>
                  <option value="xlsx">XLSX</option>
                  <option value="csv">CSV</option>
                  <option value="text">TEXT</option>
                </select>
              </label>
              <button type="submit" className="btn btn-amber" disabled={searchBusy || !searchQuery.trim()}>
                {searchBusy ? "SEARCHING..." : "SEARCH"}
              </button>
              {searchResult ? (
                <button type="button" className="btn btn-wire" onClick={() => setSearchResult(undefined)}>
                  CLEAR
                </button>
              ) : null}
            </form>

            <label className="field" style={{ flex: "1 1 160px" }}>
              <span className="field-label">FILTER INDEX</span>
              <input
                className="input"
                value={filterText}
                onChange={(event) => setFilterText(event.target.value)}
                placeholder="ID, PATH, HASH..."
              />
            </label>

            <label className="field" style={{ width: "130px" }}>
              <span className="field-label">GOVERNANCE</span>
              <select
                className="select"
                value={govFilter}
                onChange={(event) => setGovFilter(event.target.value as GovernanceFilter)}
              >
                <option value="all">ALL RECORDS</option>
                <option value="public_safe">PUBLIC SAFE</option>
                <option value="restricted">RESTRICTED</option>
                <option value="quarantined">QUARANTINED</option>
                <option value="unreviewed">UNREVIEWED</option>
              </select>
            </label>

            <label className="field" style={{ width: "130px" }}>
              <span className="field-label">SOURCE</span>
              <select className="select" value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)}>
                <option value="">ALL SOURCES</option>
                {allSources.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {searchError ? (
            <div role="alert" className="alert-red">
              {searchError}
            </div>
          ) : null}

          {searchResult ? (
            <section aria-label="Passage search results" className="rule-bottom panel-pad stack-sm">
              <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                <span className="section-kicker">
                  PASSAGE HITS: {searchResult.total} MATCHING SEGMENTS (EXTRACTED TEXT ONLY)
                </span>
                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-wire btn-sm"
                    disabled={searchBusy || searchResult.offset === 0}
                    onClick={() => void runPassageSearch(Math.max(0, searchResult.offset - searchResult.limit))}
                  >
                    PREV
                  </button>
                  <button
                    type="button"
                    className="btn btn-wire btn-sm"
                    disabled={searchBusy || searchResult.offset + searchResult.limit >= searchResult.total}
                    onClick={() => void runPassageSearch(searchResult.offset + searchResult.limit)}
                  >
                    NEXT
                  </button>
                </div>
              </div>
              {searchResult.results.length === 0 ? (
                <p className="muted">No extracted passages matched. Unextracted pages and images are not indexed.</p>
              ) : (
                searchResult.results.map((hit) => (
                  <div
                    key={`${hit.evidenceId}-${hit.extractionId}-${hit.passageIndex}`}
                    className="path-card row-wrap"
                    style={{ justifyContent: "space-between" }}
                  >
                    <div style={{ minWidth: 0, flex: "1 1 300px" }}>
                      <div className="text-amber">
                        {hit.evidenceId} · {hit.label} · {locatorLabel(hit.locator)}
                      </div>
                      <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", marginTop: "3px" }}>
                        {hit.snippet}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-amber btn-sm"
                      onClick={() => onOpenInReader(hit.evidenceId, hit.extractionId, hit.passageIndex)}
                    >
                      OPEN IN READER
                    </button>
                  </div>
                ))
              )}
            </section>
          ) : null}

          {evidenceError ? (
            <div role="alert" className="panel-pad">
              <div className="alert-red stack-sm">
                <div>{evidenceError}</div>
                <button type="button" className="btn btn-wire btn-sm" onClick={onReloadCorpus}>
                  RETRY LOAD
                </button>
              </div>
            </div>
          ) : evidenceLoading && !evidenceWorkspace ? (
            <div className="panel-pad muted">LOADING CORPUS PROJECTION FROM LOCAL LEDGER...</div>
          ) : filteredItems.length === 0 ? (
            <div className="panel-pad muted">
              {items.length === 0
                ? "NO EVIDENCE INGESTED YET. OPEN INGESTION PIPELINE IN THE RIGHT RAIL TO REGISTER AND IMPORT RECORDS."
                : "NO DOCUMENTS MATCH CURRENT FILTERS."}
            </div>
          ) : (
            <div className="corpus-table-wrap">
              <table className="corpus-table" aria-label="Evidence corpus index">
                <thead>
                  <tr>
                    <th className="col-id">ID</th>
                    <th className="col-title">DOCUMENT / PATH</th>
                    <th className="col-source">SOURCE</th>
                    <th className="col-type">TYPE</th>
                    <th className="col-size">SIZE</th>
                    <th className="col-hash">SHA-256</th>
                    <th className="col-parse">PARSE</th>
                    <th className="col-gov">GOVERNANCE</th>
                    <th className="col-links">LINKS</th>
                    <th className="col-act">READER</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.map((item) => {
                    const tags = activeTagNames(item);
                    const parseStatus = latestParseState(item);
                    const isQuarantined = item.quarantined || item.tombstoned;
                    const govLabel = isQuarantined
                      ? item.tombstoned
                        ? "TOMBSTONED"
                        : "QUARANTINED"
                      : tags.length > 0
                        ? tags.join(",")
                        : "UNREVIEWED";
                    return (
                      <tr
                        key={item.evidenceId}
                        data-selected={selectedItem?.evidenceId === item.evidenceId ? "true" : "false"}
                        data-quarantined={isQuarantined ? "true" : "false"}
                        onClick={() => setSelectedId(item.evidenceId)}
                      >
                        <td title={item.evidenceId}>{item.evidenceId}</td>
                        <td title={docTitle(item)}>{docTitle(item)}</td>
                        <td title={item.sourceCollections.map((s) => s.label).join(", ")}>
                          {item.sourceCollections[0]?.label ?? "—"}
                        </td>
                        <td title={item.mediaType}>{item.mediaType?.split("/").at(-1)?.toUpperCase() ?? "—"}</td>
                        <td>{formatBytes(item.sizeBytes)}</td>
                        <td title={item.contentHash}>{shortHash(item.contentHash)}</td>
                        <td
                          className={
                            parseStatus === "SUCCEEDED"
                              ? "text-green"
                              : parseStatus === "FAILED"
                                ? "text-red"
                                : "text-amber"
                          }
                        >
                          {parseStatus}
                        </td>
                        <td
                          title={govLabel}
                          className={
                            isQuarantined
                              ? "text-red"
                              : tags.includes("public_safe")
                                ? "text-green"
                                : "text-amber"
                          }
                        >
                          {govLabel}
                        </td>
                        <td>{item.linkedReferences.length}</td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-amber btn-sm"
                            onClick={(event) => {
                              event.stopPropagation();
                              onOpenInReader(item.evidenceId);
                            }}
                          >
                            OPEN
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <aside className="pane pane-right" aria-label="Corpus dossier and ingestion rail">
          <div className="section-bar">
            <h3 className="section-kicker">DOSSIER RAIL</h3>
            {selectedItem ? (
              <button
                type="button"
                className="btn btn-amber btn-sm"
                onClick={() => onOpenInReader(selectedItem.evidenceId)}
              >
                OPEN IN READER
              </button>
            ) : null}
          </div>

          {selectedItem ? (
            <div className="kv-list">
              <div className="kv-row">
                <span className="kv-key">EVIDENCE ID</span>
                <span className="kv-val">{selectedItem.evidenceId}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">SOURCE PATH</span>
                <span className="kv-val">{docTitle(selectedItem)}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">CONTENT SHA-256</span>
                <span className="kv-val">{selectedItem.contentHash ?? "UNAVAILABLE"}</span>
              </div>
              <div className="kv-row">
                <span className="kv-key">PROVENANCE / ASSERTION ELIGIBILITY</span>
                <span className="kv-val">
                  {selectedItem.provenanceComplete ? "PROVENANCE COMPLETE" : "PROVENANCE INCOMPLETE"} ·{" "}
                  {selectedItem.selectableForAssertionCandidate ? "SELECTABLE" : "BLOCKED"}
                </span>
              </div>
              {selectedItem.blockingReasons.length > 0 ? (
                <div className="kv-row">
                  <span className="kv-key">BLOCKING REASONS</span>
                  <span className="kv-val text-red">{selectedItem.blockingReasons.join(" | ")}</span>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="panel-pad muted">Select a record to inspect provenance and governance.</div>
          )}

          {selectedItem ? (
            <form className="panel-pad rule-bottom stack-sm" onSubmit={handleSubmitGovernanceReview}>
              <h4 className="section-kicker">GOVERNANCE REVIEW</h4>
              <label className="field">
                <span className="field-label">TAG</span>
                <select
                  className="select"
                  value={reviewTag}
                  onChange={(event) => setReviewTag(event.target.value as GovernanceTag)}
                >
                  {governanceTags.map((tag) => (
                    <option key={tag} value={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
              </label>
              {selectedReview?.classificationStatus !== "missing" ? (
                <label className="field">
                  <span className="field-label">ACTION</span>
                  <select
                    className="select"
                    value={reviewAction}
                    onChange={(event) => setReviewAction(event.target.value as "affirm" | "add" | "remove")}
                  >
                    <option value="affirm">AFFIRM</option>
                    <option value="add">ADD</option>
                    <option value="remove">REMOVE</option>
                  </select>
                </label>
              ) : null}
              <label className="field">
                <span className="field-label">RATIONALE (SECRET-SAFE)</span>
                <input
                  className="input"
                  value={reviewRationale}
                  onChange={(event) => setReviewRationale(event.target.value)}
                  placeholder="HUMAN REVIEW RATIONALE..."
                  required
                />
              </label>
              <button type="submit" className="btn btn-green" disabled={actionBusy || !reviewRationale.trim()}>
                {selectedReview?.classificationStatus === "missing" ? "RECORD CLASSIFICATION" : "COMMIT REVIEW"}
              </button>
            </form>
          ) : null}

          <div className="section-bar">
            <h3 className="section-kicker">INGESTION PIPELINE</h3>
            <button type="button" className="btn btn-wire btn-sm" onClick={() => setIngestOpen((v) => !v)}>
              {ingestOpen ? "HIDE" : "EXPAND"}
            </button>
          </div>

          {actionStatus ? (
            <div className="panel-pad">
              <div role="status" className={actionStatus.kind === "ok" ? "alert-green" : "alert-red"}>
                {actionStatus.text}
              </div>
            </div>
          ) : null}

          {ingestOpen ? (
            <div className="panel-pad stack-md">
              <div className="kv-val muted">
                MOUNT: {ingestionWorkspace?.mounted ? `MOUNTED (${ingestionSources.length} SOURCES, ${ingestionJobs.length} JOBS)` : "NOT MOUNTED"}
              </div>
              <form className="stack-sm" onSubmit={handleRegisterSource}>
                <label className="field">
                  <span className="field-label">SOURCE ID</span>
                  <input
                    className="input"
                    value={newSourceId}
                    onChange={(event) => setNewSourceId(event.target.value)}
                    placeholder="src_agency_prod_01"
                  />
                </label>
                <label className="field">
                  <span className="field-label">LABEL</span>
                  <input
                    className="input"
                    value={newSourceLabel}
                    onChange={(event) => setNewSourceLabel(event.target.value)}
                    placeholder="Agency Production Batch"
                  />
                </label>
                <label className="field">
                  <span className="field-label">ROOT PATH</span>
                  <input
                    className="input"
                    value={newSourcePath}
                    onChange={(event) => setNewSourcePath(event.target.value)}
                    placeholder="/mnt/productions/batch01"
                  />
                </label>
                <button type="submit" className="btn btn-amber" disabled={actionBusy}>
                  REGISTER SOURCE
                </button>
              </form>

              <div className="row-wrap">
                <button type="button" className="btn btn-wire btn-sm" disabled={actionBusy} onClick={() => void handleRunLocalParse()}>
                  RUN LOCAL PARSING
                </button>
                <button type="button" className="btn btn-wire btn-sm" disabled={actionBusy} onClick={onReloadCorpus}>
                  SYNC INDEX
                </button>
              </div>

              {ingestionJobs.filter((j) => j.state === "failed" && j.retryable).length > 0 ? (
                <div className="stack-sm">
                  <span className="field-label">RETRYABLE PARSE FAILURES</span>
                  {ingestionJobs
                    .filter((j) => j.state === "failed" && j.retryable)
                    .slice(0, 5)
                    .map((job) => (
                      <div key={job.jobId} className="row-wrap" style={{ justifyContent: "space-between" }}>
                        <span className="kv-val">{job.jobId}</span>
                        <button
                          type="button"
                          className="btn btn-amber btn-sm"
                          disabled={actionBusy}
                          onClick={() => void handleRetryJob(job.jobId)}
                        >
                          RETRY
                        </button>
                      </div>
                    ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </aside>
      </div>
    </section>
  );
}
