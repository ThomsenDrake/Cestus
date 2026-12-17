/** @vitest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ReportExportPreview } from "../src/governance/ReportExportPreview.js";

const markdown = "# Report\n\nThe public agenda records the meeting date. [1]\n";
const html = "<!DOCTYPE html><html><body><p>The public agenda records the meeting date.</p></body></html>";

describe("ReportExportPreview", () => {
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
