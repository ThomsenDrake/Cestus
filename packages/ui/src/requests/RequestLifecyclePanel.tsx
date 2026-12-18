import { useState } from "react";
import type { PrrLifecycleActionResult, PrrReviewPacket } from "../../../prr/src/recorded-lifecycle.js";
import type { PrrWorkspaceDto } from "../../../prr/src/read-api.js";

type RecordedStatus = "sent" | "acknowledged" | "inNegotiation" | "awaitingProduction" | "denied" | "appealed" | "closed";
type ClosedReason = "fulfilled" | "withdrawn" | "abandoned" | "denied-final" | "merged";
type CorrespondenceProvider = "gmail" | "imap-smtp" | "himalaya";

interface RequestLifecyclePanelProps {
  readonly prrRequestId: string;
  readonly recordAgencyResponse: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly recordFeeEstimate: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly linkRequestEvidence: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly recordStatusTransition: (input: unknown) => Promise<PrrLifecycleActionResult>;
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
  recordAgencyResponse,
  recordFeeEstimate,
  linkRequestEvidence,
  recordStatusTransition,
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
  const [responseSubject, setResponseSubject] = useState("");
  const [responseFrom, setResponseFrom] = useState("");
  const [responseDate, setResponseDate] = useState("");
  const [responseEvidence, setResponseEvidence] = useState("");
  const [responseCorrespondenceId, setResponseCorrespondenceId] = useState("");
  const [responseProviderMessageId, setResponseProviderMessageId] = useState("");
  const [feeAmount, setFeeAmount] = useState("");
  const [feeSearchHours, setFeeSearchHours] = useState("");
  const [feeBasis, setFeeBasis] = useState<"statutory" | "line-item">("statutory");
  const [feeEvidence, setFeeEvidence] = useState("");
  const [linkLabel, setLinkLabel] = useState("");
  const [linkDate, setLinkDate] = useState("");
  const [linkEvidence, setLinkEvidence] = useState("");
  const [productionId, setProductionId] = useState("");
  const [status, setStatus] = useState<RecordedStatus>("closed");
  const [closedReason, setClosedReason] = useState<ClosedReason | "">("");
  const [closedDate, setClosedDate] = useState("");
  const [appealConfirmed, setAppealConfirmed] = useState(false);
  const [appealId, setAppealId] = useState("");
  const [appealCorrespondenceId, setAppealCorrespondenceId] = useState("");
  const [appealFiledAt, setAppealFiledAt] = useState("");
  const [denialId, setDenialId] = useState("");
  const [denialDate, setDenialDate] = useState("");
  const [denialReason, setDenialReason] = useState("");
  const [sentProvider, setSentProvider] = useState<CorrespondenceProvider>("himalaya");
  const [sentTrackingId, setSentTrackingId] = useState("");
  const [sentDate, setSentDate] = useState("");

  async function run(action: () => Promise<PrrLifecycleActionResult>, nextPacket: boolean, onSuccess?: () => void) {
    setBusy(true);
    try {
      const result = await action();
      onWorkspace(result.workspace);
      setMessage(result.diagnostic?.message ?? (result.ok ? "Recorded locally. Nothing was sent." : "The lifecycle action was not recorded."));
      if (result.ok) onSuccess?.();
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

  function resetResponse() {
    setResponseSubject("");
    setResponseFrom("");
    setResponseDate("");
    setResponseEvidence("");
    setResponseCorrespondenceId("");
    setResponseProviderMessageId("");
  }

  function resetLink() {
    setLinkLabel("");
    setLinkDate("");
    setLinkEvidence("");
    setProductionId("");
  }

  function resetStatus() {
    setClosedDate("");
    setClosedReason("");
    setAppealConfirmed(false);
    setAppealId("");
    setAppealCorrespondenceId("");
    setAppealFiledAt("");
    setDenialId("");
    setDenialDate("");
    setDenialReason("");
    setSentTrackingId("");
    setSentDate("");
  }

  function responsePayload() {
    return {
      prrRequestId,
      correspondenceId: chosenId(responseCorrespondenceId, freshRecordId("corr", prrRequestId)),
      provider: "himalaya" as const,
      providerMessageId: chosenId(responseProviderMessageId, freshProviderMessageId(prrRequestId)),
      subject: responseSubject,
      from: { name: responseFrom },
      receivedAt: responseDate,
      evidenceIds: splitIds(responseEvidence)
    };
  }

  function feePayload() {
    return {
      prrRequestId,
      amountDollars: feeAmount,
      basis: feeBasis,
      currency: "USD",
      evidenceIds: splitIds(feeEvidence),
      ...lineItemFields(feeSearchHours)
    };
  }

  function linkPayload() {
    return {
      prrRequestId,
      productionId: chosenId(productionId, freshRecordId("prod", prrRequestId)),
      label: linkLabel,
      receivedAt: linkDate,
      evidenceIds: splitIds(linkEvidence)
    };
  }

  function statusPayload(): unknown {
    if (status === "sent") {
      return { prrRequestId, to: status, provider: sentProvider, trackingId: sentTrackingId, submissionDate: sentDate };
    }
    if (status === "acknowledged") return { prrRequestId, to: status, response: responsePayload() };
    if (status === "inNegotiation") return { prrRequestId, to: status, fee: feePayload() };
    if (status === "awaitingProduction") return { prrRequestId, to: status, production: linkPayload() };
    if (status === "denied") {
      return {
        prrRequestId,
        to: status,
        denial: {
          denialId: chosenId(denialId, freshRecordId("denial", prrRequestId)),
          receivedAt: denialDate,
          reason: denialReason
        }
      };
    }
    if (status === "appealed") {
      return {
        prrRequestId,
        to: status,
        confirmHumanRecord: true,
        appeal: {
          appealId: chosenId(appealId, freshRecordId("appeal", prrRequestId)),
          correspondenceId: chosenId(appealCorrespondenceId, freshRecordId("corr", prrRequestId)),
          filedAt: appealFiledAt
        }
      };
    }
    if (closedReason === "") return { prrRequestId, to: status };
    return { prrRequestId, to: status, closed: { closedAt: closedDate, reason: closedReason } };
  }

  return (
    <section aria-label="PRR lifecycle drafts" className="grid gap-3 border border-[var(--console-line)] p-3">
      <p className="font-mono text-base text-[var(--signal-amber)] sm:text-sm">Records and local drafts for {prrRequestId}</p>
      <p className="text-base text-pretty text-[var(--muted-amber)] sm:text-sm">
        Responses, fees, evidence links, status records, and packets stay on this machine. Approval records a decision and does not send it.
      </p>
      <div className="grid gap-2">
        <input aria-label="Response subject" value={responseSubject} onChange={(event) => setResponseSubject(event.target.value)} className={fieldClass} />
        <input aria-label="Response from" value={responseFrom} onChange={(event) => setResponseFrom(event.target.value)} className={fieldClass} />
        <input aria-label="Response date" value={responseDate} onChange={(event) => setResponseDate(event.target.value)} className={fieldClass} />
        <input aria-label="Response evidence ids" value={responseEvidence} onChange={(event) => setResponseEvidence(event.target.value)} className={fieldClass} />
        <input aria-label="Response correspondence id" value={responseCorrespondenceId} onChange={(event) => setResponseCorrespondenceId(event.target.value)} placeholder="Fresh correspondence id" className={fieldClass} />
        <input aria-label="Response provider message id" value={responseProviderMessageId} onChange={(event) => setResponseProviderMessageId(event.target.value)} placeholder="Fresh provider message id" className={fieldClass} />
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => recordAgencyResponse(responsePayload()), false, resetResponse)}>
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
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => recordFeeEstimate(feePayload()), false)}>
          Record fee estimate
        </button>
      </div>
      <div className="grid gap-2">
        <input aria-label="Evidence link label" value={linkLabel} onChange={(event) => setLinkLabel(event.target.value)} className={fieldClass} />
        <input aria-label="Evidence link date" value={linkDate} onChange={(event) => setLinkDate(event.target.value)} className={fieldClass} />
        <input aria-label="Linked evidence ids" value={linkEvidence} onChange={(event) => setLinkEvidence(event.target.value)} className={fieldClass} />
        <input aria-label="Production id" value={productionId} onChange={(event) => setProductionId(event.target.value)} placeholder="Fresh production id" className={fieldClass} />
        <button type="button" disabled={busy} className={buttonClass} onClick={() => void run(() => linkRequestEvidence(linkPayload()), false, resetLink)}>
          Link evidence
        </button>
      </div>
      <div className="grid gap-2">
        <p className="text-base text-pretty text-[var(--muted-amber)] sm:text-sm">
          Record a status the projection assigns. Draft, produced, and partially produced are not choices. Nothing is sent.
        </p>
        <select aria-label="Status transition" value={status} onChange={(event) => setStatus(readRecordedStatus(event.target.value))} className={fieldClass}>
          <option value="sent">Sent</option>
          <option value="acknowledged">Acknowledged</option>
          <option value="inNegotiation">In negotiation</option>
          <option value="awaitingProduction">Awaiting production</option>
          <option value="denied">Denied</option>
          <option value="appealed">Appealed</option>
          <option value="closed">Closed</option>
        </select>
        {status === "sent" ? (
          <>
            <select aria-label="Sent provider" value={sentProvider} onChange={(event) => setSentProvider(readProvider(event.target.value))} className={fieldClass}>
              <option value="himalaya">Himalaya</option>
              <option value="gmail">Gmail</option>
              <option value="imap-smtp">IMAP/SMTP</option>
            </select>
            <input aria-label="Sent tracking id" value={sentTrackingId} onChange={(event) => setSentTrackingId(event.target.value)} className={fieldClass} />
            <input aria-label="Sent submission date" value={sentDate} onChange={(event) => setSentDate(event.target.value)} className={fieldClass} />
          </>
        ) : null}
        {status === "acknowledged" || status === "inNegotiation" || status === "awaitingProduction" ? (
          <p className="text-base text-pretty text-[var(--muted-amber)] sm:text-sm">
            This status uses the response, fee, or evidence fields above.
          </p>
        ) : null}
        {status === "denied" ? (
          <>
            <input aria-label="Denial id" value={denialId} onChange={(event) => setDenialId(event.target.value)} placeholder="Fresh denial id" className={fieldClass} />
            <input aria-label="Denial date" value={denialDate} onChange={(event) => setDenialDate(event.target.value)} className={fieldClass} />
            <input aria-label="Denial reason" value={denialReason} onChange={(event) => setDenialReason(event.target.value)} className={fieldClass} />
          </>
        ) : null}
        {status === "appealed" ? (
          <>
            <input aria-label="Appeal id" value={appealId} onChange={(event) => setAppealId(event.target.value)} placeholder="Fresh appeal id" className={fieldClass} />
            <input aria-label="Appeal correspondence id" value={appealCorrespondenceId} onChange={(event) => setAppealCorrespondenceId(event.target.value)} placeholder="Fresh correspondence id" className={fieldClass} />
            <input aria-label="Appeal filed date" value={appealFiledAt} onChange={(event) => setAppealFiledAt(event.target.value)} className={fieldClass} />
            <label className="flex min-h-10 items-center gap-2 text-base text-[var(--paper-light)] sm:text-sm">
              <input type="checkbox" checked={appealConfirmed} onChange={(event) => setAppealConfirmed(event.target.checked)} />
              I confirm this appeal record. It will be recorded and not sent.
            </label>
          </>
        ) : null}
        {status === "closed" ? (
          <>
            <select aria-label="Closed reason" value={closedReason} onChange={(event) => setClosedReason(readClosedReason(event.target.value))} className={fieldClass}>
              <option value="">Choose a closed reason</option>
              <option value="fulfilled">Fulfilled</option>
              <option value="withdrawn">Withdrawn</option>
              <option value="abandoned">Abandoned</option>
              <option value="denied-final">Denied final</option>
              <option value="merged">Merged</option>
            </select>
            <input aria-label="Closed date" value={closedDate} onChange={(event) => setClosedDate(event.target.value)} className={fieldClass} />
          </>
        ) : null}
        <button
          type="button"
          disabled={busy || (status === "appealed" && !appealConfirmed) || (status === "closed" && closedReason === "")}
          className={buttonClass}
          onClick={() => {
            if (status === "appealed" && !appealConfirmed) return;
            if (status === "closed" && closedReason === "") return;
            void run(() => recordStatusTransition(statusPayload()), false, resetStatus);
          }}
        >
          Record status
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

function splitIds(value: string): string[] {
  return value.split(/[\s,]+/).map((item) => item.trim()).filter((item) => item.length > 0);
}

function chosenId(override: string, generated: string): string {
  const trimmed = override.trim();
  return trimmed.length > 0 ? trimmed : generated;
}

function freshRecordId(prefix: "corr" | "prod" | "appeal" | "denial", prrRequestId: string): string {
  return `${prefix}_${requestSuffix(prrRequestId)}_${freshToken()}`;
}

function freshProviderMessageId(prrRequestId: string): string {
  return `${requestSuffix(prrRequestId)}-${freshToken()}`;
}

function requestSuffix(prrRequestId: string): string {
  const suffix = prrRequestId.replace(/^prr_/, "").replace(/[^a-zA-Z0-9_-]/g, "");
  return suffix.length > 0 ? suffix : "request";
}

function freshToken(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (randomUUID !== undefined) return randomUUID.call(globalThis.crypto).replaceAll("-", "");
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function readRecordedStatus(value: string): RecordedStatus {
  if (
    value === "sent" ||
    value === "acknowledged" ||
    value === "inNegotiation" ||
    value === "awaitingProduction" ||
    value === "denied" ||
    value === "appealed" ||
    value === "closed"
  ) {
    return value;
  }
  return "closed";
}

function readClosedReason(value: string): ClosedReason | "" {
  if (value === "fulfilled" || value === "withdrawn" || value === "abandoned" || value === "denied-final" || value === "merged") {
    return value;
  }
  return "";
}

function readProvider(value: string): CorrespondenceProvider {
  if (value === "gmail" || value === "imap-smtp" || value === "himalaya") return value;
  return "himalaya";
}
