import { useState } from "react";
import type { PrrLifecycleActionResult, PrrReviewPacket } from "../../../prr/src/recorded-lifecycle.js";
import type { PrrWorkspaceDto } from "../../../prr/src/read-api.js";

interface RequestLifecyclePanelProps {
  readonly prrRequestId: string;
  readonly importSubmittedRequests: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly recordAgencyResponse: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly recordFeeEstimate: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly linkRequestEvidence: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly draftFeeChallenge: () => Promise<PrrLifecycleActionResult>;
  readonly draftElectedOfficialEscalation: () => Promise<PrrLifecycleActionResult>;
  readonly approveFeeChallenge: (draftId: string) => Promise<PrrLifecycleActionResult>;
  readonly approveElectedOfficialEscalation: (draftId: string) => Promise<PrrLifecycleActionResult>;
  readonly onWorkspace: (workspace: PrrWorkspaceDto) => void;
}

const fieldClass = "min-h-10 border border-[var(--console-line)] bg-[var(--console-void)] px-3 py-2 text-base text-[var(--paper-light)] sm:text-sm";
const buttonClass = "min-h-10 border border-[var(--console-line)] px-3 py-2 text-base text-[var(--signal-amber)] hover:border-[var(--signal-amber)] sm:text-sm";

export function RequestLifecyclePanel({
  prrRequestId,
  importSubmittedRequests,
  recordAgencyResponse,
  recordFeeEstimate,
  linkRequestEvidence,
  draftFeeChallenge,
  draftElectedOfficialEscalation,
  approveFeeChallenge,
  approveElectedOfficialEscalation,
  onWorkspace
}: RequestLifecyclePanelProps) {
  const [packet, setPacket] = useState<PrrReviewPacket | undefined>();
  const [message, setMessage] = useState<string | undefined>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importText, setImportText] = useState("");
  const [responseSubject, setResponseSubject] = useState("");
  const [responseFrom, setResponseFrom] = useState("");
  const [responseDate, setResponseDate] = useState("");
  const [responseEvidence, setResponseEvidence] = useState("");
  const [feeAmount, setFeeAmount] = useState("");
  const [feeSearchHours, setFeeSearchHours] = useState("");
  const [feeBasis, setFeeBasis] = useState<"statutory" | "line-item">("statutory");
  const [feeEvidence, setFeeEvidence] = useState("");
  const [linkLabel, setLinkLabel] = useState("");
  const [linkDate, setLinkDate] = useState("");
  const [linkEvidence, setLinkEvidence] = useState("");

  async function run(action: () => Promise<PrrLifecycleActionResult>, nextPacket: boolean) {
    setBusy(true);
    try {
      const result = await action();
      onWorkspace(result.workspace);
      setMessage(result.diagnostic?.message ?? (result.ok ? "Recorded locally. Nothing was sent." : "The lifecycle action was not recorded."));
      if (nextPacket) {
        setPacket(result.packet);
        setConfirmed(false);
      } else if (result.ok) {
        setPacket(undefined);
        setConfirmed(false);
      }
    } catch {
      setMessage("The lifecycle action could not be completed. Reload Requests and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="PRR lifecycle drafts" className="grid gap-3 border border-[var(--console-line)] p-3">
      <p className="font-mono text-base text-[var(--signal-amber)] sm:text-sm">Records and local drafts for {prrRequestId}</p>
      <p className="text-base text-pretty text-[var(--muted-amber)] sm:text-sm">
        Imports, responses, fees, evidence links, and packets stay on this machine. Approval records a decision and does not send it.
      </p>
      <label className="grid gap-2 text-base text-[var(--muted-amber)] sm:text-sm">
        Bulk import JSON
        <textarea
          aria-label="Bulk import requests"
          value={importText}
          onChange={(event) => setImportText(event.target.value)}
          className={`${fieldClass} min-h-24`}
        />
      </label>
      <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => importSubmittedRequests(importPayload(importText)), false)}>
        Import requests
      </button>
      <div className="grid gap-2">
        <input aria-label="Response subject" value={responseSubject} onChange={(event) => setResponseSubject(event.target.value)} className={fieldClass} />
        <input aria-label="Response from" value={responseFrom} onChange={(event) => setResponseFrom(event.target.value)} className={fieldClass} />
        <input aria-label="Response date" value={responseDate} onChange={(event) => setResponseDate(event.target.value)} className={fieldClass} />
        <input aria-label="Response evidence ids" value={responseEvidence} onChange={(event) => setResponseEvidence(event.target.value)} className={fieldClass} />
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => recordAgencyResponse({
          prrRequestId,
          correspondenceId: `corr_${prrRequestId.replace(/^prr_/, "")}_response`,
          provider: "himalaya",
          providerMessageId: `${prrRequestId}-response`,
          subject: responseSubject,
          from: { name: responseFrom },
          receivedAt: responseDate,
          evidenceIds: splitIds(responseEvidence)
        }), false)}>
          Record agency response
        </button>
      </div>
      <div className="grid gap-2">
        <input aria-label="Fee amount" value={feeAmount} onChange={(event) => setFeeAmount(event.target.value)} className={fieldClass} />
        <select aria-label="Fee basis" value={feeBasis} onChange={(event) => setFeeBasis(event.target.value === "line-item" ? "line-item" : "statutory")} className={fieldClass}>
          <option value="statutory">Statutory</option>
          <option value="line-item">Line item</option>
        </select>
        <input aria-label="Fee search hours" value={feeSearchHours} onChange={(event) => setFeeSearchHours(event.target.value)} className={fieldClass} />
        <input aria-label="Fee evidence ids" value={feeEvidence} onChange={(event) => setFeeEvidence(event.target.value)} className={fieldClass} />
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => recordFeeEstimate({
          prrRequestId,
          amountDollars: feeAmount,
          basis: feeBasis,
          currency: "USD",
          evidenceIds: splitIds(feeEvidence),
          ...lineItemFields(feeSearchHours)
        }), false)}>
          Record fee estimate
        </button>
      </div>
      <div className="grid gap-2">
        <input aria-label="Evidence link label" value={linkLabel} onChange={(event) => setLinkLabel(event.target.value)} className={fieldClass} />
        <input aria-label="Evidence link date" value={linkDate} onChange={(event) => setLinkDate(event.target.value)} className={fieldClass} />
        <input aria-label="Linked evidence ids" value={linkEvidence} onChange={(event) => setLinkEvidence(event.target.value)} className={fieldClass} />
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => linkRequestEvidence({
          prrRequestId,
          productionId: `prod_${prrRequestId.replace(/^prr_/, "")}`,
          label: linkLabel,
          receivedAt: linkDate,
          evidenceIds: splitIds(linkEvidence)
        }), false)}>
          Link evidence
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => void run(draftFeeChallenge, true)} className={buttonClass}>
          Draft fee challenge
        </button>
        <button type="button" disabled={busy} onClick={() => void run(draftElectedOfficialEscalation, true)} className="min-h-10 border border-[var(--console-line)] px-3 py-2 text-base text-[var(--signal-cyan)] hover:border-[var(--signal-cyan)] sm:text-sm">
          Draft elected-official note
        </button>
      </div>
      {packet === undefined ? null : (
        <div className="grid gap-3">
          <p className="text-base text-[var(--paper-light)] sm:text-sm">{packet.title}</p>
          <p className="text-base text-[var(--muted-amber)] sm:text-sm">{packet.addressee}</p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap border border-[var(--console-line)] p-3 text-base text-[var(--paper-light)] sm:text-sm">{packet.body}</pre>
          <label className="flex min-h-10 items-center gap-2 text-base text-[var(--paper-light)] sm:text-sm">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            I approve this local draft. It will be recorded and not sent.
          </label>
          <button
            type="button"
            disabled={busy || !confirmed}
            onClick={() => void run(
              () => packet.packetKind === "fee-challenge"
                ? approveFeeChallenge(packet.draftId)
                : approveElectedOfficialEscalation(packet.draftId),
              false
            )}
            className="min-h-10 w-fit border border-[var(--console-line)] px-3 py-2 text-base text-[var(--signal-green)] hover:border-[var(--signal-green)] disabled:text-[var(--muted-amber)] sm:text-sm"
          >
            Approve local draft
          </button>
        </div>
      )}
      {message === undefined ? null : <p className="text-base text-[var(--signal-amber)] sm:text-sm">{message}</p>}
    </section>
  );
}

function lineItemFields(searchHours: string): { searchHours?: number } {
  if (searchHours.trim() === "") return {};
  const parsed = Number(searchHours);
  return Number.isFinite(parsed) ? { searchHours: parsed } : {};
}

function importPayload(text: string): unknown {
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) return { requests: parsed };
  return parsed;
}

function splitIds(value: string): string[] {
  return value.split(/[\s,]+/).map((item) => item.trim()).filter((item) => item.length > 0);
}
