import { useState } from "react";
import type { PrrLifecycleActionResult, PrrReviewPacket } from "../../../prr/src/recorded-lifecycle.js";
import type { PrrWorkspaceDto } from "../../../prr/src/read-api.js";

interface RequestLifecyclePanelProps {
  readonly prrRequestId: string;
  readonly draftFeeChallenge: () => Promise<PrrLifecycleActionResult>;
  readonly draftElectedOfficialEscalation: () => Promise<PrrLifecycleActionResult>;
  readonly approveFeeChallenge: (draftId: string) => Promise<PrrLifecycleActionResult>;
  readonly approveElectedOfficialEscalation: (draftId: string) => Promise<PrrLifecycleActionResult>;
  readonly onWorkspace: (workspace: PrrWorkspaceDto) => void;
}

export function RequestLifecyclePanel({
  prrRequestId,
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
      <p className="font-mono text-base text-[var(--signal-amber)] sm:text-sm">Local drafts for {prrRequestId}</p>
      <p className="text-base text-pretty text-[var(--muted-amber)] sm:text-sm">
        Fee-challenge and elected-official packets stay on this machine until you approve them. Approval records the decision and does not send it.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(draftFeeChallenge, true)}
          className="min-h-10 border border-[var(--console-line)] px-3 py-2 text-base text-[var(--signal-amber)] hover:border-[var(--signal-amber)] sm:text-sm"
        >
          Draft fee challenge
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(draftElectedOfficialEscalation, true)}
          className="min-h-10 border border-[var(--console-line)] px-3 py-2 text-base text-[var(--signal-cyan)] hover:border-[var(--signal-cyan)] sm:text-sm"
        >
          Draft elected-official note
        </button>
      </div>
      {packet === undefined ? null : (
        <div className="grid gap-3">
          <p className="text-base text-[var(--paper-light)] sm:text-sm">{packet.title}</p>
          <p className="text-base text-[var(--muted-amber)] sm:text-sm">{packet.addressee}</p>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap border border-[var(--console-line)] p-3 text-base text-[var(--paper-light)] sm:text-sm">{packet.body}</pre>
          <label className="flex min-h-10 items-center gap-2 text-base text-[var(--paper-light)] sm:text-sm">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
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
