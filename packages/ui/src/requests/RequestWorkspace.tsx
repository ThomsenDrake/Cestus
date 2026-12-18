import { useEffect, useMemo, useState } from "react";
import type { PrrLifecycleActionResult } from "../../../prr/src/recorded-lifecycle.js";
import { buildPrrWorkspaceViewModel } from "./request-model.js";
import type { PrrViewMode, PrrWorkspaceData, PrrWorkspaceViewContext } from "./request-types.js";
import { RequestBoard } from "./RequestBoard.js";
import { RequestCommandBar } from "./RequestCommandBar.js";
import { RequestSignalMap } from "./RequestSignalMap.js";

interface RequestWorkspaceProps {
  readonly workspace: PrrWorkspaceData;
  readonly onOpenBuilder: () => void;
  readonly onOpenRequestDetail: () => void;
  readonly selectedRequestId: string | undefined;
  readonly onSelectRequest: (prrRequestId: string) => void;
  readonly onActiveViewChange?: (context: PrrWorkspaceViewContext) => void;
  readonly importSubmittedRequests?: (input: unknown) => Promise<PrrLifecycleActionResult>;
  readonly onImportedWorkspace?: (workspace: PrrWorkspaceData) => void;
}

const headerButtonClass = "relative min-h-10 w-fit border border-[var(--console-line)] px-3 py-2 text-base text-[var(--signal-amber)] hover:border-[var(--signal-amber)] hover:bg-[var(--console-panel)] hover:text-[var(--paper-light)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--signal-cyan)] sm:text-sm";
const fieldClass = "min-h-10 border border-[var(--console-line)] bg-[var(--console-void)] px-3 py-2 text-base text-[var(--paper-light)] sm:text-sm";

export function RequestWorkspace({
  workspace,
  onOpenBuilder,
  onOpenRequestDetail,
  selectedRequestId,
  onSelectRequest,
  onActiveViewChange,
  importSubmittedRequests,
  onImportedWorkspace
}: RequestWorkspaceProps) {
  const [savedViewId, setSavedViewId] = useState("all-active");
  const [viewMode, setViewMode] = useState<PrrViewMode | undefined>(undefined);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importMessage, setImportMessage] = useState<string | undefined>();
  const [importBusy, setImportBusy] = useState(false);
  const model = useMemo(
    () => buildPrrWorkspaceViewModel(workspace, { savedViewId, selectedRequestId, viewMode }),
    [workspace, savedViewId, selectedRequestId, viewMode]
  );

  useEffect(() => {
    onActiveViewChange?.({ savedViewId: model.activeView.id, viewMode: model.viewMode });
  }, [model.activeView.id, model.viewMode, onActiveViewChange]);

  function handleSavedViewChange(nextSavedViewId: string) {
    setSavedViewId(nextSavedViewId);
    setViewMode(undefined);
  }

  function handleSelectRequest(prrRequestId: string) {
    onSelectRequest(prrRequestId);
    onOpenRequestDetail();
  }

  async function loadImportFile(file: File | undefined) {
    if (file === undefined) return;
    if (!file.name.toLowerCase().endsWith(".json") && file.type !== "application/json") {
      setImportMessage("Choose a .json file.");
      return;
    }
    try {
      setImportText(await file.text());
      setImportMessage(undefined);
    } catch {
      setImportMessage("The JSON file could not be read.");
    }
  }

  async function submitImport() {
    if (importSubmittedRequests === undefined || onImportedWorkspace === undefined) {
      setImportMessage("This Requests adapter cannot import submitted requests.");
      return;
    }
    let payload: unknown;
    try {
      payload = importPayload(importText);
    } catch (error) {
      setImportMessage(error instanceof Error ? error.message : "Import JSON could not be parsed.");
      return;
    }
    setImportBusy(true);
    try {
      const result = await importSubmittedRequests(payload);
      if (!result.ok) {
        setImportMessage(result.diagnostic?.message ?? "The import was not recorded.");
        return;
      }
      onImportedWorkspace(result.workspace);
      setImportText("");
      setImportMessage("Recorded locally. Nothing was sent.");
    } catch {
      setImportMessage("The import could not be completed. Reload Requests and try again.");
    } finally {
      setImportBusy(false);
    }
  }

  return (
    <section aria-label="Requests workspace" className="space-y-5">
      <div className="flex flex-col gap-3 border-b border-[var(--console-line)] pb-4 md:flex-row md:items-start md:justify-between">
        <div>
          <p className="font-mono text-base text-[var(--signal-amber)] sm:text-sm">Signal operations board</p>
          <h1 className="mt-1 text-2xl font-semibold text-balance text-[var(--paper-light)]">Requests</h1>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setImportOpen(true)} className={headerButtonClass}>
            <span
              aria-hidden="true"
              className="pointer-fine:hidden absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2"
            />
            Import requests
          </button>
          <button type="button" onClick={onOpenBuilder} className={headerButtonClass}>
            <span
              aria-hidden="true"
              className="pointer-fine:hidden absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2"
            />
            Open guided builder
          </button>
        </div>
      </div>
      {importOpen ? (
        <form
          aria-label="Import requests"
          className="grid gap-3 border border-[var(--console-line)] p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submitImport();
          }}
        >
          <p className="text-base text-pretty text-[var(--muted-amber)] sm:text-sm">
            Paste submitted-request JSON or choose a .json file. A refused import is not applied.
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
          <input
            aria-label="Bulk import JSON file"
            type="file"
            accept=".json,application/json"
            className={fieldClass}
            onChange={(event) => void loadImportFile(event.target.files?.[0])}
          />
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={importBusy} className={headerButtonClass}>
              Import submitted requests
            </button>
            <button type="button" onClick={() => setImportOpen(false)} className={headerButtonClass}>
              Close import
            </button>
          </div>
          {importMessage === undefined ? null : <p className="text-base text-[var(--signal-amber)] sm:text-sm">{importMessage}</p>}
        </form>
      ) : null}
      <RequestCommandBar
        savedViews={model.savedViews}
        activeViewId={model.activeView.id}
        viewMode={model.viewMode}
        onSavedViewChange={handleSavedViewChange}
        onViewModeChange={setViewMode}
      />
      {model.viewMode === "signal-map" ? (
        <RequestSignalMap map={model.signalMap} />
      ) : (
        <RequestBoard lanes={model.lanes} selectedRequestId={selectedRequestId} onSelectRequest={handleSelectRequest} />
      )}
    </section>
  );
}

function importPayload(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Import JSON could not be parsed.");
  }
  if (Array.isArray(parsed)) return { requests: parsed };
  return parsed;
}
