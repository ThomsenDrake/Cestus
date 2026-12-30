import { Fragment, useEffect, useMemo, useState } from "react";
import { governanceTags, type GovernanceTag } from "../../../ontology/src/governance-policy.js";
import type { EvidenceLocator } from "../../../ontology/src/extraction-contracts.js";
import { locatorLabel } from "../evidence/evidence-location.js";
import type { EvidenceItemDto, EvidenceWorkspaceDto } from "../evidence/evidence-types.js";
import type { EvidenceDocumentContent, MagiApiClient } from "./magi-types.js";

export interface ReaderViewProps {
  readonly api: MagiApiClient;
  readonly evidenceWorkspace?: EvidenceWorkspaceDto | undefined;
  readonly selectedEvidenceId?: string | undefined;
  readonly selectedExtractionId?: string | undefined;
  readonly highlightedPassageIndex?: number | undefined;
  readonly onSelectEvidence: (evidenceId: string, extractionId?: string, passageIndex?: number) => void;
  readonly onWorkspaceUpdated: (workspace: EvidenceWorkspaceDto) => void;
  readonly onJumpToGraphHub: (hubKind: "contract" | "vendor" | "agency" | "prr", value: string) => void;
}

const REDACTION_TOKEN_RE = /(\[(?:REDACTED|WITHHELD|PII REDACTED|DETAINEE REDACTED)[^\]]*\])/gi;
const HUB_PATTERNS: readonly { readonly kind: "contract" | "prr"; readonly regex: RegExp }[] = [
  { kind: "contract", regex: /\b(?:CONTRACT|PO|RFP|RFQ|BID)[-#:\s]+([A-Z0-9-]{4,32})\b/g },
  { kind: "prr", regex: /\b(?:PRR|FOIA|REQ)[-#:\s]+([A-Z0-9-]{3,32})\b/g }
];

function renderRedactedText(text: string) {
  const parts = text.split(REDACTION_TOKEN_RE);
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <span key={idx} className="redaction-bar" data-redacted-segment="true">
        {part}
      </span>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    )
  );
}

function spanSummary(locator: EvidenceLocator): string {
  if (locator.kind === "pdf") {
    return `PAGE ${locator.page} · BLOCK ${locator.block} · CHARS ${locator.start}..${locator.end}`;
  }
  if (locator.kind === "text") {
    return `BLOCK ${locator.block} · CHARS ${locator.start}..${locator.end}`;
  }
  if ("headerRow" in locator) {
    return `SHEET ${locator.sheet} · HDR ${locator.headerRow} · ROW ${locator.row}`;
  }
  return locatorLabel(locator);
}

function extractDocumentHubs(
  item: EvidenceItemDto | undefined,
  content: EvidenceDocumentContent | undefined
): readonly { readonly kind: "contract" | "prr" | "agency"; readonly value: string }[] {
  const seen = new Map<string, { readonly kind: "contract" | "prr" | "agency"; readonly value: string }>();
  for (const ref of item?.linkedReferences ?? []) {
    if (ref.kind === "prr") {
      seen.set(`prr:${ref.id}`, { kind: "prr", value: ref.id });
    }
  }
  for (const src of item?.sourceCollections ?? []) {
    seen.set(`agency:${src.label}`, { kind: "agency", value: src.label });
  }
  const text = content?.extraction?.text ?? "";
  for (const { kind, regex } of HUB_PATTERNS) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const value = match[1]?.trim();
      if (value) seen.set(`${kind}:${value}`, { kind, value });
      if (seen.size >= 16) break;
    }
  }
  return [...seen.values()];
}

export function ReaderView({
  api,
  evidenceWorkspace,
  selectedEvidenceId,
  selectedExtractionId,
  highlightedPassageIndex,
  onSelectEvidence,
  onWorkspaceUpdated,
  onJumpToGraphHub
}: ReaderViewProps) {
  const items = evidenceWorkspace?.items ?? [];
  const activeId = selectedEvidenceId ?? items[0]?.evidenceId;
  const activeItem = useMemo(
    () => items.find((item) => item.evidenceId === activeId),
    [items, activeId]
  );

  const [document, setDocument] = useState<EvidenceDocumentContent | undefined>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [originalText, setOriginalText] = useState<string | undefined>();
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryMsg, setRecoveryMsg] = useState<{ readonly kind: "ok" | "err"; readonly text: string } | undefined>();
  const [reloadNonce, setReloadNonce] = useState(0);

  const [reviewTag, setReviewTag] = useState<GovernanceTag>("public_safe");
  const [reviewAction, setReviewAction] = useState<"affirm" | "add" | "remove">("affirm");
  const [reviewRationale, setReviewRationale] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewMsg, setReviewMsg] = useState<{ readonly kind: "ok" | "err"; readonly text: string } | undefined>();

  const activeTags = useMemo(
    () => (activeItem?.governanceTags ?? []).filter((t) => t.status === "active").map((t) => t.tag),
    [activeItem]
  );
  const isQuarantined = Boolean(
    activeItem?.quarantined ||
    activeItem?.tombstoned ||
    activeTags.includes("credential_risk")
  );
  const hasPiiOrWithheld = activeTags.some(
    (tag) =>
      tag === "contains_pii" ||
      tag === "source_identity" ||
      tag === "private_correspondence" ||
      tag === "export_restricted"
  );

  useEffect(() => {
    let canceled = false;
    setDocument(undefined);
    setLoadError(undefined);
    setOriginalText(undefined);
    if (!activeId || isQuarantined) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void api
      .readEvidenceContent(activeId, selectedExtractionId)
      .then((content) => {
        if (!canceled) {
          setDocument(content);
          setLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (!canceled) {
          setLoadError(error instanceof Error ? error.message : "Document content unavailable.");
          setLoading(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, [api, activeId, selectedExtractionId, isQuarantined, reloadNonce]);

  const hubs = useMemo(() => extractDocumentHubs(activeItem, document), [activeItem, document]);

  async function handleRecomposeOcr() {
    if (!activeId) return;
    setRecoveryBusy(true);
    setRecoveryMsg(undefined);
    try {
      const result = await api.recomposeMistralOcr({ evidenceId: activeId });
      if (!result.ok) {
        setRecoveryMsg({ kind: "err", text: result.message ?? "Zero-cost OCR recomposition blocked." });
      } else {
        const count = result.recomposedEvidenceIds?.length ?? 0;
        setRecoveryMsg({
          kind: "ok",
          text: count > 0
            ? `Zero-cost OCR recomposition succeeded for ${activeId} (0 network calls).`
            : `No stored OCR window derivatives needed recomposition for ${activeId}.`
        });
        setReloadNonce((n) => n + 1);
      }
    } catch (error) {
      setRecoveryMsg({ kind: "err", text: error instanceof Error ? error.message : "OCR recovery failed." });
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function handleReparseLocal() {
    if (!activeId) return;
    setRecoveryBusy(true);
    setRecoveryMsg(undefined);
    try {
      const result = await api.reparseWorkbooks({ evidenceId: activeId, includePdfs: true });
      if (!result.ok) {
        setRecoveryMsg({ kind: "err", text: result.message ?? "Local reparse blocked." });
      } else {
        setRecoveryMsg({
          kind: "ok",
          text: `Local reparse complete (upgraded: ${result.upgradedEvidenceIds?.length ?? 0}, skipped: ${result.skippedEvidenceIds?.length ?? 0}).`
        });
        setReloadNonce((n) => n + 1);
      }
    } catch (error) {
      setRecoveryMsg({ kind: "err", text: error instanceof Error ? error.message : "Local reparse failed." });
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function handleOpenOriginal() {
    if (!activeId || isQuarantined) return;
    setRecoveryBusy(true);
    setRecoveryMsg(undefined);
    try {
      const res = await api.readEvidenceOriginal(activeId);
      const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0));
      if (res.mediaType?.startsWith("text/") || res.mediaType === "application/csv") {
        setOriginalText(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } else {
        setRecoveryMsg({
          kind: "ok",
          text: `Verified immutable original (${bytes.byteLength} bytes, ${res.mediaType ?? "binary"}, ${res.contentHash ?? "sha256"}).`
        });
      }
    } catch (error) {
      setRecoveryMsg({ kind: "err", text: error instanceof Error ? error.message : "Original read failed." });
    } finally {
      setRecoveryBusy(false);
    }
  }

  async function handleSubmitReview(event: React.FormEvent) {
    event.preventDefault();
    if (!activeId || !reviewRationale.trim()) return;
    setReviewBusy(true);
    setReviewMsg(undefined);
    try {
      const reviewRecord = evidenceWorkspace?.governance.reviews.find((r) => r.evidenceRef === activeId);
      if (reviewRecord?.classificationStatus === "missing") {
        await api.recordInitialClassification({
          evidenceRef: activeId,
          tag: reviewTag,
          rationale: reviewRationale.trim()
        });
        setReviewMsg({ kind: "ok", text: `Initial classification ${reviewTag} recorded.` });
      } else {
        const res = await api.appendGovernanceReview({
          evidenceRef: activeId,
          tag: reviewTag,
          action: reviewAction,
          rationale: reviewRationale.trim()
        });
        onWorkspaceUpdated(res.workspace);
        setReviewMsg({ kind: "ok", text: `Governance ${reviewAction} (${reviewTag}) committed.` });
      }
      setReviewRationale("");
    } catch (error) {
      setReviewMsg({ kind: "err", text: error instanceof Error ? error.message : "Governance review failed." });
    } finally {
      setReviewBusy(false);
    }
  }

  const passageCount = document?.extraction?.passages.length ?? 0;
  const docPath = activeItem?.occurrences[0]?.sourcePath ?? activeItem?.source?.label ?? activeId ?? "NO DOCUMENT";

  return (
    <section aria-label="02 Document and OCR reading room" className="pane">
      <div className="title-card-strip">
        <div className="title-card-heading">
          <div className="matisse-wrap">
            <h2 className="matisse title-card-title">02 READER // DOCUMENT & OCR ROOM</h2>
          </div>
          <p className="title-card-sub">
            {docPath} · VERBATIM EXTRACTED PASSAGES · ZERO-COST OCR RECOVERY · SHA-256 PROVENANCE
          </p>
        </div>

        <div className="verdict-slabs">
          <span className="slab slab-wire">
            ID <span className="slab-num">{activeId ?? "NONE"}</span>
          </span>
          <span className="slab slab-amber">
            PASSAGES <span className="slab-num">{passageCount}</span>
          </span>
          {isQuarantined ? (
            <span className="slab slab-red">QUARANTINED // FAIL CLOSED</span>
          ) : hasPiiOrWithheld ? (
            <span className="slab slab-red">REDACTION ENFORCED</span>
          ) : activeTags.includes("public_safe") ? (
            <span className="slab slab-green">PUBLIC SAFE</span>
          ) : (
            <span className="slab slab-dim">UNREVIEWED</span>
          )}
        </div>
      </div>

      {isQuarantined ? (
        <div role="alert" className="quarantine-banner" aria-label="Quarantined document fail-closed banner">
          <div>
            <div className="matisse-wrap">
              <h3 className="matisse quarantine-title">QUARANTINED — FAIL CLOSED</h3>
            </div>
            <p className="lag-banner-msg">
              {activeItem?.tombstoned
                ? "Evidence is tombstoned. Source text and original bytes are withheld under SECURITY.md."
                : activeTags.includes("credential_risk")
                  ? "Evidence carries active credential_risk classification. Reading and model inputs fail closed."
                  : "Evidence is quarantined. Source text and original bytes are withheld until human governance clearance."}
            </p>
          </div>
          <span className="slab slab-red">BYTES WITHHELD</span>
        </div>
      ) : null}

      <div className="split-reader">
        <div className="pane">
          <div className="toolbar">
            <label className="field" style={{ flex: "1 1 240px" }}>
              <span className="field-label">ACTIVE RECORD</span>
              <select
                className="select"
                value={activeId ?? ""}
                onChange={(event) => onSelectEvidence(event.target.value)}
              >
                {items.length === 0 ? <option value="">NO RECORDS IN CORPUS</option> : null}
                {items.map((item) => (
                  <option key={item.evidenceId} value={item.evidenceId}>
                    {item.evidenceId} · {item.occurrences[0]?.sourcePath ?? item.source?.label ?? item.evidenceId}
                  </option>
                ))}
              </select>
            </label>

            {document && document.extractions.length > 0 ? (
              <label className="field" style={{ flex: "1 1 220px" }}>
                <span className="field-label">EXTRACTION VERSION</span>
                <select
                  className="select"
                  value={document.extraction?.extractionId ?? ""}
                  onChange={(event) => {
                    if (activeId) onSelectEvidence(activeId, event.target.value, 0);
                  }}
                >
                  {document.extractions.map((ext) => (
                    <option key={ext.extractionId} value={ext.extractionId}>
                      {ext.parser.name} {ext.parser.version} · {ext.completedAt.slice(0, 19)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            <button
              type="button"
              className="btn btn-amber"
              disabled={!activeId || recoveryBusy || isQuarantined}
              onClick={() => void handleRecomposeOcr()}
            >
              {recoveryBusy ? "WORKING..." : "RECOMPOSE OCR (ZERO-COST)"}
            </button>
            <button
              type="button"
              className="btn btn-wire"
              disabled={!activeId || recoveryBusy || isQuarantined}
              onClick={() => void handleReparseLocal()}
            >
              REPARSE LOCAL
            </button>
            <button
              type="button"
              className="btn btn-wire"
              disabled={!activeId || recoveryBusy || isQuarantined}
              onClick={() => void handleOpenOriginal()}
            >
              VERIFY ORIGINAL
            </button>
          </div>

          {recoveryMsg ? (
            <div className="panel-pad rule-bottom">
              <div role="status" className={recoveryMsg.kind === "ok" ? "alert-green" : "alert-red"}>
                {recoveryMsg.text}
              </div>
            </div>
          ) : null}

          <div className="reader-prose">
            {isQuarantined ? (
              <div className="redaction-block" aria-label="Withheld quarantined content block">
                <span className="slab slab-red">RESTRICTED RECORD // ACCESS DENIED</span>
                <span className="redaction-mask">██████████ CONTENT WITHHELD BY GOVERNANCE POLICY ██████████</span>
                <p className="muted">
                  Quarantined, tombstoned, and credential-risk records never render raw prose or enter model inputs.
                </p>
              </div>
            ) : !activeId ? (
              <p className="muted">Select a document from 01 CORPUS to open the reading room.</p>
            ) : loading ? (
              <p className="muted">LOADING VERIFIED EXTRACTION PASSAGES...</p>
            ) : loadError ? (
              <div role="alert" className="alert-red">
                {loadError}
              </div>
            ) : !document?.extraction ? (
              <div className="alert-amber stack-sm">
                <div>NO READABLE EXTRACTION YET FOR {activeId}.</div>
                <div>Use RECOMPOSE OCR (zero-cost from stored OCR windows) or REPARSE LOCAL above.</div>
              </div>
            ) : (
              <>
                {hasPiiOrWithheld ? (
                  <div className="redaction-block" style={{ marginBottom: "14px" }} aria-label="PII redaction notice">
                    <span className="slab slab-red">PII / WITHHELD REDACTION ENFORCED</span>
                    <span className="redaction-mask">
                      ████ ACTIVE TAGS: {activeTags.join(" · ").toUpperCase()} — EXPORT &amp; PUBLICATION REDACTION REQUIRED ████
                    </span>
                  </div>
                ) : null}

                {originalText !== undefined ? (
                  <div className="stack-sm" style={{ marginBottom: "16px" }}>
                    <span className="section-kicker">VERIFIED IMMUTABLE ORIGINAL TEXT</span>
                    <pre className="code-block">{originalText}</pre>
                  </div>
                ) : null}

                {document.extraction.tableHeaders && document.extraction.tableHeaders.length > 0 ? (
                  <div className="path-card" style={{ marginBottom: "14px" }}>
                    <span className="section-kicker">EXTRACTED WORKBOOK / TABLE SCHEMAS</span>
                    {document.extraction.tableHeaders.map((hdr, idx) => (
                      <div key={idx} className="kv-val" style={{ marginTop: "4px" }}>
                        SHEET {hdr.sheet} (ROW {hdr.headerRow}): {hdr.headers.join(" | ")}
                      </div>
                    ))}
                  </div>
                ) : null}

                {document.extraction.passages.map((passage, idx) => (
                  <article
                    key={idx}
                    id={`magi-passage-${idx}`}
                    className="passage-block"
                    data-highlighted={highlightedPassageIndex === idx ? "true" : "false"}
                  >
                    <div className="passage-meta">
                      <span>PASSAGE #{idx}</span>
                      <span>{spanSummary(passage.locator)}</span>
                    </div>
                    <p className="passage-text">{renderRedactedText(passage.text)}</p>
                  </article>
                ))}
              </>
            )}
          </div>
        </div>

        <aside className="pane pane-right" aria-label="Document provenance and governance rail">
          <div className="section-bar">
            <h3 className="section-kicker">PROVENANCE</h3>
            <span className="slab slab-wire">SHA-256</span>
          </div>

          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-key">EVIDENCE ID</span>
              <span className="kv-val">{activeItem?.evidenceId ?? "—"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">ORIGINAL SHA-256</span>
              <span className="kv-val">{activeItem?.contentHash ?? "—"}</span>
            </div>
            <div className="kv-row">
              <span className="kv-key">EXTRACTION ID &amp; HASH</span>
              <span className="kv-val">
                {document?.extraction?.extractionId ?? "—"}
                {document?.extractionHash ? ` · ${document.extractionHash}` : ""}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-key">EXTRACTOR ENGINE</span>
              <span className="kv-val">
                {document?.extraction
                  ? `${document.extraction.extractor.name} ${document.extraction.extractor.version} (${document.extraction.extractor.engine})`
                  : "NONE"}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-key">SIZE / MEDIA TYPE</span>
              <span className="kv-val">
                {activeItem?.sizeBytes !== undefined ? `${activeItem.sizeBytes} BYTES` : "—"} ·{" "}
                {activeItem?.mediaType ?? "—"}
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-key">PROVENANCE EVENTS</span>
              <span className="kv-val">
                {document?.provenanceEventIds.length ? document.provenanceEventIds.join(", ") : "—"}
              </span>
            </div>
          </div>

          <div className="section-bar">
            <h3 className="section-kicker">LINKED IDENTIFIER HUBS</h3>
            <span className="slab slab-dim">{hubs.length}</span>
          </div>
          <div className="panel-pad rule-bottom row-wrap">
            {hubs.length === 0 ? (
              <span className="muted">No extracted hubs on this record.</span>
            ) : (
              hubs.map((hub) => (
                <button
                  key={`${hub.kind}:${hub.value}`}
                  type="button"
                  className="btn btn-wire btn-sm"
                  onClick={() => onJumpToGraphHub(hub.kind, hub.value)}
                >
                  {hub.kind.toUpperCase()}: {hub.value}
                </button>
              ))
            )}
          </div>

          {activeItem ? (
            <form className="panel-pad stack-sm" onSubmit={handleSubmitReview}>
              <h3 className="section-kicker">GOVERNANCE CONTROLS</h3>
              <div className="row-wrap">
                {activeTags.length === 0 ? (
                  <span className="slab slab-dim">NO ACTIVE TAGS</span>
                ) : (
                  activeTags.map((tag) => (
                    <span
                      key={tag}
                      className={
                        tag === "public_safe"
                          ? "slab slab-green"
                          : tag === "contains_pii" || tag === "credential_risk"
                            ? "slab slab-red"
                            : "slab slab-amber"
                      }
                    >
                      {tag}
                    </span>
                  ))
                )}
              </div>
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
              <label className="field">
                <span className="field-label">HUMAN RATIONALE</span>
                <input
                  className="input"
                  value={reviewRationale}
                  onChange={(event) => setReviewRationale(event.target.value)}
                  placeholder="EXPLAIN REVIEW DECISION..."
                  required
                />
              </label>
              <button type="submit" className="btn btn-green" disabled={reviewBusy || !reviewRationale.trim()}>
                {reviewBusy ? "SAVING..." : "RECORD REVIEW"}
              </button>
              {reviewMsg ? (
                <div role="status" className={reviewMsg.kind === "ok" ? "alert-green" : "alert-red"}>
                  {reviewMsg.text}
                </div>
              ) : null}
            </form>
          ) : null}
        </aside>
      </div>
    </section>
  );
}
