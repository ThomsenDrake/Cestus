import { useState } from "react";

export interface ReportExportAssessment {
  readonly status: "blocked" | "preview" | "publishable";
  readonly publishable: boolean;
  readonly reasons: readonly string[];
  readonly markdown?: string;
  readonly html?: string;
}

export interface ReportExportChecklistSignInput {
  readonly redactionAttested: true;
  readonly publicationApproved: true;
  readonly statement: string;
}

const idleAssessment: ReportExportAssessment = {
  status: "blocked",
  publishable: false,
  reasons: ["No report packet is loaded. Nothing is sent or published."]
};

export function ReportExportPreview({
  assessment,
  onSignChecklist,
  onDownload
}: {
  readonly assessment?: ReportExportAssessment;
  readonly onSignChecklist?: (input: ReportExportChecklistSignInput) => Promise<void> | void;
  readonly onDownload?: (format: "markdown" | "html", contents: string) => void;
}) {
  const [loaded, setLoaded] = useState<ReportExportAssessment | undefined>();
  const [packet, setPacket] = useState<unknown>();
  const [checklistId, setChecklistId] = useState("");
  const [redactionAttested, setRedactionAttested] = useState(false);
  const [publicationApproved, setPublicationApproved] = useState(false);
  const [statement, setStatement] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [signed, setSigned] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const view = loaded ?? assessment ?? idleAssessment;
  const publishable = view.status === "publishable" && view.publishable && view.markdown !== undefined && view.html !== undefined;
  const checklistReady = /^chk_[a-zA-Z0-9_-]+$/.test(checklistId.trim());
  const canSign = redactionAttested && publicationApproved && statement.trim().length > 0 && !submitting &&
    ((packet !== undefined && checklistReady) || (packet === undefined && onSignChecklist !== undefined));

  async function loadPacket(file: File | undefined) {
    setLoadError(undefined);
    setSigned(false);
    if (file === undefined) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      setPacket(parsed);
      setLoaded(await postReport("/api/reports/export/preview", { packet: parsed }));
    } catch {
      setPacket(undefined);
      setLoaded({ status: "blocked", publishable: false, reasons: ["The report packet could not be read."] });
    }
  }

  async function sign(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSign) return;
    setSubmitting(true);
    setLoadError(undefined);
    try {
      if (onSignChecklist !== undefined) {
        await onSignChecklist({
          redactionAttested: true,
          publicationApproved: true,
          statement: statement.trim()
        });
      }
      if (packet !== undefined) {
        const recorded = await postReport("/api/reports/export/checklist", {
          packet,
          checklistId: checklistId.trim(),
          statement: statement.trim(),
          redactionAttested: true,
          publicationApproved: true
        });
        const exported = await postReport("/api/reports/export", { packet, checklistId: checklistId.trim() });
        setLoaded(exported.markdown !== undefined || exported.status === "blocked" ? exported : recorded);
        setSigned(true);
      } else {
        setSigned(true);
      }
    } catch {
      setLoadError("The report export could not be completed.");
    } finally {
      setSubmitting(false);
    }
  }

  function download(format: "markdown" | "html") {
    if (!publishable || view.markdown === undefined || view.html === undefined) return;
    const contents = format === "markdown" ? view.markdown : view.html;
    if (onDownload !== undefined) {
      onDownload(format, contents);
      return;
    }
    const url = URL.createObjectURL(new Blob([contents], { type: format === "markdown" ? "text/markdown" : "text/html" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = format === "markdown" ? "report.md" : "report.html";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section aria-label="Report export" className="space-y-4 border border-[var(--console-line)] bg-[var(--console-void)]/72 p-4">
      <header className="border-b border-[var(--console-line-strong)] pb-4">
        <p className="font-mono text-base uppercase tracking-[0.14em] text-[var(--signal-red)] sm:text-sm">Report export</p>
        <h2 className="mt-2 text-xl font-semibold text-[var(--paper-light)]">Local preview</h2>
        <p className="mt-2 text-base text-[var(--signal-amber)] sm:text-sm">Nothing is sent or published from this screen.</p>
      </header>

      <label className="grid gap-1 text-base text-[var(--muted-amber)] sm:text-sm">
        Load report packet
        <input aria-label="Load report packet" type="file" accept="application/json,.json" onChange={(event) => void loadPacket(event.target.files?.[0])} className="text-base text-[var(--paper-light)] sm:text-sm" />
      </label>

      {view.status === "blocked" ? (
        <section aria-label="Report export blocked" className="border border-[var(--signal-red)] p-3">
          <h3 className="font-mono text-base text-[var(--signal-red)] sm:text-sm">Export blocked</h3>
          <ul role="list" className="mt-2 space-y-2">
            {view.reasons.map((reason) => <li key={reason} className="text-base text-[var(--paper-light)] sm:text-sm">{reason}</li>)}
          </ul>
        </section>
      ) : (
        <section aria-label="Report export preview" className="border border-[var(--console-line)] p-3">
          <h3 className="font-mono text-base text-[var(--signal-cyan)] sm:text-sm">{publishable ? "Publishable locally" : "Preview only"}</h3>
          <pre className="mt-3 overflow-x-auto whitespace-pre-wrap text-base text-[var(--paper-light)] sm:text-sm">{view.markdown}</pre>
        </section>
      )}

      <form aria-label="Redaction and publication checklist" onSubmit={(event) => void sign(event)} className="grid gap-3 border-t border-[var(--console-line)] pt-4">
        <label className="grid gap-1 text-base text-[var(--muted-amber)] sm:text-sm">
          Checklist id
          <input aria-label="Checklist id" value={checklistId} onChange={(event) => setChecklistId(event.target.value)} className="min-h-10 border border-[var(--console-line)] bg-[var(--console-panel)] px-3 py-2 text-base text-[var(--paper-light)] sm:text-sm" />
        </label>
        <label className="flex items-start gap-2 text-base text-[var(--paper-light)] sm:text-sm">
          <input aria-label="Redaction attested" type="checkbox" checked={redactionAttested} onChange={(event) => setRedactionAttested(event.target.checked)} />
          I attest the redaction review for this exact report.
        </label>
        <label className="flex items-start gap-2 text-base text-[var(--paper-light)] sm:text-sm">
          <input aria-label="Publication approved" type="checkbox" checked={publicationApproved} onChange={(event) => setPublicationApproved(event.target.checked)} />
          I approve publication of this exact report.
        </label>
        <label className="grid gap-1 text-base text-[var(--muted-amber)] sm:text-sm">
          Checklist statement
          <textarea aria-label="Checklist statement" value={statement} onChange={(event) => setStatement(event.target.value)} className="min-h-20 border border-[var(--console-line)] bg-[var(--console-panel)] px-3 py-2 text-base text-[var(--paper-light)] sm:text-sm" />
        </label>
        <button type="submit" disabled={!canSign} className="min-h-10 justify-self-start border border-[var(--signal-amber)] px-3 py-2 text-base text-[var(--signal-amber)] disabled:cursor-not-allowed disabled:border-[var(--console-line)] disabled:text-[var(--muted-amber)] sm:text-sm">
          {submitting ? "Recording checklist" : "Record checklist"}
        </button>
        {signed ? <p role="status" className="text-base text-[var(--signal-cyan)] sm:text-sm">Checklist recorded. Download stays closed until the ledger export is publishable.</p> : null}
        {loadError === undefined ? null : <p role="alert" className="text-base text-[var(--signal-red)] sm:text-sm">{loadError}</p>}
      </form>

      <div className="flex gap-3">
        <button type="button" disabled={!publishable} onClick={() => download("markdown")} className="min-h-10 border border-[var(--console-line)] px-3 py-2 text-base text-[var(--paper-light)] disabled:cursor-not-allowed disabled:text-[var(--muted-amber)] sm:text-sm">
          Download Markdown
        </button>
        <button type="button" disabled={!publishable} onClick={() => download("html")} className="min-h-10 border border-[var(--console-line)] px-3 py-2 text-base text-[var(--paper-light)] disabled:cursor-not-allowed disabled:text-[var(--muted-amber)] sm:text-sm">
          Download HTML
        </button>
      </div>
    </section>
  );
}

async function postReport(path: string, body: unknown): Promise<ReportExportAssessment> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const payload = await response.json() as Partial<ReportExportAssessment>;
  if (payload.status !== "blocked" && payload.status !== "preview" && payload.status !== "publishable") {
    return { status: "blocked", publishable: false, reasons: ["The report export could not be completed."] };
  }
  return {
    status: payload.status,
    publishable: payload.publishable === true,
    reasons: Array.isArray(payload.reasons) ? payload.reasons.filter((reason): reason is string => typeof reason === "string") : [],
    ...(typeof payload.markdown === "string" ? { markdown: payload.markdown } : {}),
    ...(typeof payload.html === "string" ? { html: payload.html } : {})
  };
}
