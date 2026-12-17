/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ReportExportPreview } from "../src/governance/ReportExportPreview.js";

const markdown = "# Report\n\nThe public agenda records the meeting date. [1]\n";
const html = "<!DOCTYPE html><html><body><p>The public agenda records the meeting date.</p></body></html>";

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

describe("ReportExportPreview", () => {
  it("loads a packet from the governance screen and reaches preview, checklist, and download", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      calls.push(String(path));
      if (String(path).endsWith("/preview")) {
        return jsonResponse({ ok: true, status: "blocked", publishable: false, reasons: ["Cited evidence is quarantined, tombstoned, or otherwise unavailable for export."], packetHash: `sha256:${"ab".repeat(32)}` });
      }
      if (String(path).endsWith("/checklist")) {
        return jsonResponse({ ok: true, status: "preview", publishable: false, reasons: [], packetHash: `sha256:${"ab".repeat(32)}`, checklistEventId: "evt_checklist_ui_001" });
      }
      return jsonResponse({
        ok: true, status: "publishable", publishable: true, reasons: [],
        packetHash: `sha256:${"ab".repeat(32)}`, markdown, html
      });
    }));
    render(<ReportExportPreview />);
    const file = new File([JSON.stringify({ schemaVersion: "local-report-packet.v1" })], "packet.json", { type: "application/json" });
    fireEvent.change(screen.getByLabelText("Load report packet"), { target: { files: [file] } });
    expect(await screen.findByText(/quarantined, tombstoned, or otherwise unavailable/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Markdown" })).toBeDisabled();
    expect(calls.some((path) => path.endsWith("/api/reports/export/preview"))).toBe(true);

    fireEvent.change(screen.getByLabelText("Checklist id"), { target: { value: "chk_ui_packet_001" } });
    fireEvent.click(screen.getByLabelText("Redaction attested"));
    fireEvent.click(screen.getByLabelText("Publication approved"));
    fireEvent.change(screen.getByLabelText("Checklist statement"), { target: { value: "I attest the redaction review and approve publication of this exact report packet." } });
    fireEvent.click(screen.getByRole("button", { name: "Record checklist" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Download Markdown" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Download HTML" }));
    expect(calls.some((path) => path.endsWith("/api/reports/export/checklist"))).toBe(true);
    expect(calls.some((path) => path === "/api/reports/export")).toBe(true);
  });

  it("shows a blocked state without a downloadable body", () => {
    render(<ReportExportPreview assessment={{
      status: "blocked",
      publishable: false,
      reasons: ["Cited evidence is quarantined, tombstoned, or otherwise unavailable for export."]
    }} />);

    expect(screen.getByText("Nothing is sent or published from this screen.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Report export blocked" })).toBeInTheDocument();
    expect(screen.queryByText(markdown)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Markdown" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Download HTML" })).toBeDisabled();
  });

  it("keeps download closed on preview and opens it only for a publishable export", () => {
    const onDownload = vi.fn();
    const onSignChecklist = vi.fn();
    const { rerender } = render(<ReportExportPreview
      assessment={{ status: "preview", publishable: false, reasons: [], markdown, html }}
      onDownload={onDownload}
      onSignChecklist={onSignChecklist}
    />);

    expect(screen.getByText("Preview only")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Markdown" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Download Markdown" }));
    expect(onDownload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Redaction attested"));
    fireEvent.click(screen.getByLabelText("Publication approved"));
    fireEvent.change(screen.getByLabelText("Checklist statement"), {
      target: { value: "I attest the redaction review and approve publication of this exact report packet." }
    });
    fireEvent.click(screen.getByRole("button", { name: "Record checklist" }));
    expect(onSignChecklist).toHaveBeenCalledWith({
      redactionAttested: true,
      publicationApproved: true,
      statement: "I attest the redaction review and approve publication of this exact report packet."
    });
    expect(onDownload).not.toHaveBeenCalled();

    rerender(<ReportExportPreview
      assessment={{ status: "publishable", publishable: true, reasons: [], markdown, html }}
      onDownload={onDownload}
      onSignChecklist={onSignChecklist}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Download HTML" }));
    expect(onDownload).toHaveBeenCalledWith("html", html);
  });
});
