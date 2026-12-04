import { useState } from "react";

interface StrategyBrief {
  readonly schemaVersion: string;
  readonly regimeId: string;
  readonly statute: string;
  readonly plan: { readonly steps: readonly { readonly order: number; readonly title: string; readonly detail: string }[] };
  readonly gaps: readonly { readonly code: string; readonly hypothesis: string; readonly drafts: readonly { readonly title: string; readonly body: string; readonly status: string }[] }[];
  readonly feeAudit: null | {
    readonly status: string;
    readonly recommendation: string;
    readonly dollarThresholdUsed: false;
    readonly findings: readonly { readonly code: string; readonly explanation: string }[];
  };
  readonly production: { readonly recommendation: string; readonly rejected: readonly string[]; readonly rationale: string };
  readonly access: { readonly statutoryDeadline: { readonly kind: string; readonly reason?: string; readonly days?: number }; readonly narrative: string };
  readonly gates: { readonly prrSend: { readonly status: string }; readonly legalNotice: { readonly status: string }; readonly legalEscalationReady: boolean };
  readonly enforcement: null | { readonly options: readonly { readonly kind: string; readonly title: string }[] };
  readonly oversight: null | { readonly narrative: string; readonly offices: readonly { readonly office: string; readonly limit: string }[] };
}

const hash = `sha256:${"ab".repeat(32)}`;

export function InvestigativeStrategyPanel({ brief: supplied }: { readonly brief?: StrategyBrief }) {
  const [brief, setBrief] = useState<StrategyBrief | undefined>(supplied);
  const [rulebooks, setRulebooks] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [jurisdictionId, setJurisdictionId] = useState("florida-public-records");
  const [amount, setAmount] = useState("18000");
  const [hours, setHours] = useState("120");
  const [emails, setEmails] = useState("6000");

  async function inspectRulebooks() {
    setError("");
    const response = await fetch("/api/investigation/rulebooks", { credentials: "same-origin", headers: { accept: "application/json" } });
    const value = await response.json() as { rulebooks?: { id: string; statute: string }[]; message?: string };
    if (!response.ok) {
      setError(value.message ?? "Rulebooks are unavailable.");
      return;
    }
    setRulebooks((value.rulebooks ?? []).map((book) => `${book.id}: ${book.statute}`).join("\n"));
  }

  async function auditQuote() {
    setError("");
    const florida = jurisdictionId === "florida-public-records";
    const response = await fetch("/api/investigation/intelligence", {
      method: "POST",
      credentials: "same-origin",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        investigationId: "strategy-review",
        jurisdictionId,
        agency: { name: florida ? "Example County" : "Example Federal Agency", kind: florida ? "florida-county-department" : "federal-agency" },
        asOf: "2026-03-02",
        evidence: [{
          evidenceId: "ev_strategy_quote",
          eventIds: ["evt_strategy_quote"],
          contentHash: hash,
          recordClass: "fee-quote",
          summary: "Agency fee quote presented for statutory audit.",
          entities: ["Example Agency"]
        }],
        timeline: [],
        contradictions: [],
        graph: [],
        correspondence: [{
          roundId: "round_quote",
          direction: "inbound",
          occurredOn: "2026-03-01",
          posture: "fee-quote",
          summary: "The agency sent a fee quote.",
          evidenceIds: ["ev_strategy_quote"],
          feeCents: Math.round(Number(amount) * 100)
        }],
        feeQuote: {
          amountCents: Math.round(Number(amount) * 100),
          requesterCategory: florida ? "other" : "news-media",
          claimedReviewHours: Number(hours),
          emailsReviewed: Number(emails),
          hourlyRateCents: 15000,
          rateRole: florida ? "general-counsel" : "it",
          format: "email-body-review",
          extensiveUseAsserted: true,
          itemized: true,
          recordSensitivity: "unstructured-high-exemption",
          evidenceIds: ["ev_strategy_quote"]
        }
      })
    });
    const value = await response.json() as StrategyBrief & { message?: string };
    if (!response.ok) {
      setError(value.message ?? "The strategy audit did not run.");
      return;
    }
    setBrief(value);
  }

  const shown = supplied ?? brief;

  return (
    <section aria-label="Records strategy" className="space-y-4">
      <h2 className="text-base font-semibold text-[var(--paper-light)]">Records strategy</h2>
      <p className="text-base text-[var(--paper-light)] sm:text-sm">
        Federal FOIA and Florida Chapters 119 and 286 are separate rulebooks. Drafts stay here until a person sends them, files a notice, asks for mediation, or writes an official.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="min-h-10 border border-[var(--console-line)] px-3 py-2" onClick={() => void inspectRulebooks()}>
          Inspect rulebooks
        </button>
      </div>
      {rulebooks ? <pre className="whitespace-pre-wrap text-sm">{rulebooks}</pre> : null}
      <form className="grid gap-3 md:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void auditQuote(); }}>
        <label className="block text-sm">
          Regime
          <select className="mt-1 w-full border border-[var(--console-line)] bg-[var(--console-panel)] p-2" value={jurisdictionId} onChange={(event) => setJurisdictionId(event.target.value)}>
            <option value="florida-public-records">Florida Chapter 119 and Chapter 286</option>
            <option value="us-federal-foia">US Federal FOIA</option>
          </select>
        </label>
        <label className="block text-sm">
          Quoted dollars
          <input className="mt-1 w-full border border-[var(--console-line)] bg-[var(--console-panel)] p-2" value={amount} onChange={(event) => setAmount(event.target.value)} />
        </label>
        <label className="block text-sm">
          Review hours
          <input className="mt-1 w-full border border-[var(--console-line)] bg-[var(--console-panel)] p-2" value={hours} onChange={(event) => setHours(event.target.value)} />
        </label>
        <label className="block text-sm">
          Messages in the quote
          <input className="mt-1 w-full border border-[var(--console-line)] bg-[var(--console-panel)] p-2" value={emails} onChange={(event) => setEmails(event.target.value)} />
        </label>
        <button type="submit" className="min-h-10 border border-[var(--console-line)] px-3 py-2 md:col-span-2">
          Audit this quote
        </button>
      </form>
      {error ? <p role="alert">{error}</p> : null}
      {shown ? <StrategyResult brief={shown} /> : null}
    </section>
  );
}

function StrategyResult({ brief }: { readonly brief: StrategyBrief }) {
  return (
    <div className="space-y-4">
      <p>{brief.regimeId}. {brief.statute}</p>
      <p>Send status: {brief.gates.prrSend.status}. Notice status: {brief.gates.legalNotice.status}. Escalation ready: {String(brief.gates.legalEscalationReady)}.</p>
      <p>Deadline kind: {brief.access.statutoryDeadline.kind}. {brief.access.statutoryDeadline.reason ?? brief.access.narrative}</p>
      <p>Production: {brief.production.recommendation}. Set aside: {brief.production.rejected.join(", ")}.</p>
      <p>{brief.production.rationale}</p>
      {brief.feeAudit ? (
        <div>
          <p>Fee audit: {brief.feeAudit.status}. Dollar threshold used: {String(brief.feeAudit.dollarThresholdUsed)}.</p>
          <p>{brief.feeAudit.recommendation}</p>
          <ul>
            {brief.feeAudit.findings.map((finding) => <li key={finding.code}>{finding.code}: {finding.explanation}</li>)}
          </ul>
        </div>
      ) : null}
      <ol>
        {brief.plan.steps.map((step) => <li key={step.order}>{step.order}. {step.title}. {step.detail}</li>)}
      </ol>
      {brief.gaps.map((gap) => (
        <article key={gap.code}>
          <h3>{gap.code}</h3>
          <p>{gap.hypothesis}</p>
          {gap.drafts.map((item) => (
            <details key={item.title}>
              <summary>{item.title} ({item.status})</summary>
              <pre className="whitespace-pre-wrap">{item.body}</pre>
            </details>
          ))}
        </article>
      ))}
      {brief.enforcement ? (
        <ul>{brief.enforcement.options.map((option) => <li key={option.kind}>{option.kind}: {option.title}</li>)}</ul>
      ) : null}
      {brief.oversight ? (
        <div>
          <p>{brief.oversight.narrative}</p>
          <ul>{brief.oversight.offices.map((item) => <li key={item.office}>{item.office}. {item.limit}</li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}
