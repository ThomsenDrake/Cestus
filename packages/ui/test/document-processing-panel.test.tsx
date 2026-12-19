/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtractionArtifact } from "../../ontology/src/extraction-contracts.js";
import type { DocumentProcessingJob, DocumentProcessingManifest } from "../../ontology/src/document-processing-contracts.js";
import { DocumentProcessingPanel } from "../src/evidence/DocumentProcessingPanel.js";

const evidenceId = "ev_processing";
const extractionHash = `sha256:${"a".repeat(64)}`;
const extraction: ExtractionArtifact = {
  schemaVersion: "evidence-extraction.v1", evidenceId, extractionId: "extract_1", sourceContentHash: `sha256:${"b".repeat(64)}`,
  extractor: { name: "local", version: "1" }, format: "text", text: "first second",
  passages: ["first", "second"].map((text, index) => ({ text, locator: { kind: "text", block: index + 1, start: 0, end: text.length } }))
};
const selection = { evidenceId, extractionId: extraction.extractionId, passageIndexes: [1] };
const manifest: DocumentProcessingManifest = {
  schemaVersion: "document-processing-manifest.v1", invocationId: "inv_test", actorId: "human_test", selection,
  resolved: { evidenceId, extractionId: extraction.extractionId, sourceHash: extraction.sourceContentHash, extractionHash,
    policyRevision: "policy1", classification: "public_safe", classificationEventId: "classification1", reviewEventId: "review1",
    passages: [{ index: 1, text: "second", locator: extraction.passages[1]!.locator }] },
  destination: { endpoint: "https://provider.example/v1/chat/completions", model: "example-model", inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
  operation: "document-summary.v1", provider: "openai-compatible-chat.v1", inputText: '{"passages":[{"index":1,"text":"second"}]}',
  systemPrompt: "Summarize only this evidence.", inputBytes: 123, inputTokenUpperBound: 635, maxOutputTokens: 512,
  maxResponseBytes: 65536, maximumEstimatedUsd: 0.001659, budgetUsd: 0.01, timeoutMs: 30000
};
const preview = { invocationId: "inv_test", manifestHash: "sha256:manifest", manifest };
const job = (state: DocumentProcessingJob["state"]): DocumentProcessingJob => ({ invocationId: "inv_test", manifestHash: preview.manifestHash, selection, state, createdAt: "2026-09-05T12:00:00Z" });

function backend(options: { ready?: boolean; transport?: "codex-chatgpt"; initialState?: DocumentProcessingJob["state"]; failureDiagnostic?: DocumentProcessingJob["failureDiagnostic"]; deferRun?: boolean; manifest?: DocumentProcessingManifest; output?: unknown; mistralReasoningEfforts?: readonly string[]; canRetainRejectedOutput?: true; rejectedAnswer?: string } = {}) {
  let jobs = options.initialState ? [{ ...job(options.initialState), ...(options.failureDiagnostic ? { failureDiagnostic: options.failureDiagnostic } : {}),
    ...(options.rejectedAnswer ? { rejectedOutputHash: "sha256:rejected" } : {}) }] : [];
  let finishRun: (() => void) | undefined;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const route = path.replace("/api/document-processing", "");
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    let value: unknown;
    if (path === "/api/ontology/knowledge") value = { revision: 9 };
    else if (path === "/api/ontology/import-provider") value = { ok: true };
    else if (route === "/readiness") value = { ready: options.ready ?? true, transport: options.transport, destination: options.manifest?.destination,
      mistralReasoningEfforts: options.mistralReasoningEfforts, canRetainRejectedOutput: options.canRetainRejectedOutput,
      message: options.ready === false ? "Provider missing. No fallback provider is selected." : "Provider configured. No request sent." };
    else if (route === "/jobs") value = { jobs };
    else if (route === "/preview") {
      jobs = [job("awaiting_approval")];
      value = { ...preview, manifest: { ...(options.manifest ?? manifest), ...(body.retryOf ? { retryOf: body.retryOf } : {}),
        ...(body.retainRejectedOutput ? { retainRejectedOutput: true } : {}) } };
    } else if (route === "/approve") { jobs = [job("queued")]; value = jobs[0]; }
    else if (route.endsWith("/run")) {
      jobs = [job("running")];
      if (options.deferRun) await new Promise<void>(resolve => { finishRun = resolve; });
      if (jobs[0]?.state === "running") jobs = [job("completed")];
      value = jobs[0];
    } else if (route.endsWith("/cancel")) { jobs = [job("uncertain")]; value = jobs[0]; }
    else if (route.endsWith("/preview")) value = { ...preview, manifest: options.manifest ?? manifest };
    else if (route.endsWith("/rejected-output")) value = { text: options.rejectedAnswer };
    else if (route.endsWith("/output")) value = options.output ?? { invocationId: "inv_test", model: "example-model", proposalState: "unreviewed", output: {
      summary: '<img src=x onerror="alert(1)">', citations: [{ passageIndex: 1, quote: "second" }]
    } };
    else throw new Error(`Unexpected request ${route}`);
    return { ok: true, json: async () => value } as Response;
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, finishRun: () => finishRun?.(), mutations: () => fetch.mock.calls.filter(([, init]) => init?.method === "POST") };
}
function mount() { return render(<DocumentProcessingPanel evidenceId={evidenceId} extraction={extraction} extractionHash={extractionHash} />); }
async function selectAndPreview() {
  await screen.findByText("Provider configured. No request sent.");
  fireEvent.click(screen.getByRole("checkbox", { name: /Send passage 2/ }));
  fireEvent.change(screen.getByLabelText("Maximum budget (USD)"), { target: { value: "0.01" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview exact transfer" }));
  await screen.findByRole("button", { name: "Approve this transfer" });
}
afterEach(() => vi.unstubAllGlobals());

describe("DocumentProcessingPanel", () => {
  it("shows every outgoing window and the full approval limits", async () => {
    const next = { ...manifest.resolved, passages: [{ ...manifest.resolved.passages[0]!, index: 0, text: "first" }] };
    backend({ manifest: { ...manifest, operation: "knowledge-extraction.v1", windows: [
      { selection, resolved: manifest.resolved, inputText: manifest.inputText },
      { selection: { ...selection, passageIndexes: [0] }, resolved: next, inputText: '{"passages":[{"index":0,"text":"first"}]}' }
    ] } });
    mount();
    await selectAndPreview();
    const approval = within(screen.getByRole("region", { name: "Exact transfer approval" }));
    expect(approval.getByText(/2 passages across 2 windows/)).toHaveTextContent(/1270 input tokens and 1024 output tokens/);
    expect(approval.getByText(manifest.inputText)).toBeInTheDocument();
    expect(approval.getByText('{"passages":[{"index":0,"text":"first"}]}')).toBeInTheDocument();
  });

  it("keeps the prompt and reasoning controls when localStorage is unavailable", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", { configurable: true, get: () => undefined });
    try {
      backend({ mistralReasoningEfforts: ["none", "high"] });
      mount();
      expect(screen.getByLabelText("Extraction prompt")).toHaveValue("knowledge-extraction-prompt.v4");
      expect(await screen.findByRole("combobox", { name: "Mistral reasoning effort" })).toHaveValue("");
    } finally {
      if (descriptor) Object.defineProperty(window, "localStorage", descriptor);
    }
  });

  it("shows bounded validation diagnostics for a rejected job", async () => {
    backend({ initialState: "failed", failureDiagnostic: { code: "output-schema", proposalIndex: 0, field: "value", schemaIssue: "invalid_union" } });
    mount();
    expect(await screen.findByText("Validation failure: output-schema · proposal index 0 · value · invalid_union")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Read result/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Read rejected answer/ })).not.toBeInTheDocument();
  });

  it("views the retained rejected answer as inert text without sending or importing", async () => {
    const text = '<img src=x onerror="alert(1)">';
    const api = backend({ initialState: "failed", rejectedAnswer: text });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Read rejected answer inv_test" }));
    const answer = await screen.findByRole("region", { name: "Rejected model answer" });
    expect(answer).toHaveTextContent(text);
    expect(answer.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: /Import proposals/ })).not.toBeInTheDocument();
    expect(api.mutations()).toHaveLength(0);
  });

  it("shows the opt-in in the exact transfer preview", async () => {
    const api = backend({ canRetainRejectedOutput: true });
    mount();
    const checkbox = await screen.findByRole("checkbox", { name: /Keep rejected model answers/ });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    await selectAndPreview();
    expect(screen.getByRole("region", { name: "Exact transfer approval" })).toHaveTextContent(/Retain rejected model answer locally/);
    expect(api.mutations()).toEqual([[expect.stringMatching(/\/preview$/), expect.objectContaining({ body: expect.stringContaining('"retainRejectedOutput":true') })]]);
  });

  it("shows the grounding reason and cited passage indexes for a rejected job", async () => {
    backend({ initialState: "failed", failureDiagnostic: { code: "value-not-grounded", proposalIndex: 1, field: "value",
      grounding: { reason: "unit-absent", passageIndexes: [0, 7] } } });
    mount();
    expect(await screen.findByText("Validation failure: value-not-grounded · proposal index 1 · value · unit-absent · cited passages: 0, 7")).toBeInTheDocument();
  });

  it("shows the pinned Mistral handling terms before approving the transfer", async () => {
    backend({ manifest: { ...manifest, provider: "mistral-chat.v1", operation: "knowledge-extraction.v1", destination: {
      endpoint: "https://api.mistral.ai/v1/chat/completions", model: "mistral-small-2603",
      inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.60,
      mistral: { processingLocation: "Mistral global inference: no processing-location commitment.",
        retention: "Mistral default API retention: 30 rolling days.", pricingUrl: "https://docs.mistral.ai/inference/pricing",
        reasoningEffort: "none", responseModelIds: ["mistral-small-2603"] }
    } } });
    mount();
    await selectAndPreview();
    const approval = screen.getByRole("region", { name: "Exact transfer approval" });
    expect(approval).toHaveTextContent("https://api.mistral.ai/v1/chat/completions");
    expect(approval).toHaveTextContent("no processing-location commitment");
    expect(approval).toHaveTextContent("30 rolling days");
    expect(approval).toHaveTextContent("Published prices");
  });

  it("requires exact selection, a user budget, approval and a separate run action", async () => {
    const api = backend(); mount();
    expect(screen.getByRole("button", { name: "Preview exact transfer" })).toBeDisabled();
    await selectAndPreview();
    expect(api.mutations()).toHaveLength(1);
    expect(JSON.parse(api.mutations()[0]![1]!.body as string)).toEqual({ operation: "knowledge-extraction.v1", selection, budgetUsd: 0.01, maxOutputTokens: 32768, promptVersion: "knowledge-extraction-prompt.v4" });
    expect(screen.getByRole("region", { name: "Exact transfer approval" })).toHaveTextContent("https://provider.example/v1/chat/completions");
    expect(screen.getByText(manifest.inputText)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run approved operation" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Approve this transfer" }));
    await screen.findByRole("button", { name: "Run approved operation" });
    expect(api.mutations()).toHaveLength(2);
    expect(JSON.parse(api.mutations()[1]![1]!.body as string)).toEqual({ manifestHash: preview.manifestHash });
    fireEvent.click(screen.getByRole("button", { name: "Run approved operation" }));
    await screen.findByRole("button", { name: /Read result/ });
    expect(api.mutations().filter(([path]) => path.endsWith("/run"))).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Read result/ }));
    const result = await screen.findByRole("region", { name: "Unreviewed provider result" });
    expect(result).toHaveTextContent('<img src=x onerror="alert(1)">');
    expect(result.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "Supporting passage 2" })).toHaveAttribute("href", "#evidence/ev_processing/extract_1/1");
  });

  it("offers the model's reasoning choices and sends the opted-in effort and cap in the preview only", async () => {
    const api = backend({ mistralReasoningEfforts: ["none", "high"] });
    mount();
    const effort = await screen.findByRole("combobox", { name: "Mistral reasoning effort" });
    expect(effort).toHaveValue("");
    expect(within(effort).getAllByRole("option").map(option => option.textContent)).toEqual(["Use model default", "none", "high"]);
    fireEvent.change(effort, { target: { value: "high" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Maximum output tokens" }), { target: { value: "32768" } });
    await selectAndPreview();
    expect(api.mutations().map(([path]) => path)).toEqual(["/api/document-processing/preview"]);
    expect(JSON.parse(api.mutations()[0]![1]!.body as string)).toMatchObject({ reasoningEffort: "high", maxOutputTokens: 32768 });
  });

  it("offers max reasoning for Mistral 5 and sends that effort in the preview only", async () => {
    try { window.localStorage?.removeItem("cestus.extraction.reasoning"); } catch { /* The selector still starts at the model default when storage is unavailable. */ }
    const api = backend({ mistralReasoningEfforts: ["low", "high", "max"] });
    mount();
    const effort = await screen.findByRole("combobox", { name: "Mistral reasoning effort" });
    expect(effort).toHaveValue("");
    expect(within(effort).getAllByRole("option").map(option => option.textContent)).toEqual(["Use model default", "low", "high", "max"]);
    fireEvent.change(effort, { target: { value: "max" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Maximum output tokens" }), { target: { value: "32768" } });
    await selectAndPreview();
    expect(api.mutations().map(([path]) => path)).toEqual(["/api/document-processing/preview"]);
    expect(JSON.parse(api.mutations()[0]![1]!.body as string)).toMatchObject({ reasoningEffort: "max", maxOutputTokens: 32768 });
  });

  it("reopens a queued transfer without automatically submitting and invalidates the visible approval after changing selection", async () => {
    const api = backend({ initialState: "queued" }); mount();
    fireEvent.click(await screen.findByRole("button", { name: /Review saved transfer/ }));
    await screen.findByRole("button", { name: "Run approved operation" });
    expect(api.mutations()).toHaveLength(0);
    fireEvent.click(screen.getByRole("checkbox", { name: /Send passage 1/ }));
    expect(screen.queryByRole("button", { name: "Run approved operation" })).not.toBeInTheDocument();
    expect(api.mutations()).toHaveLength(0);
  });

  it.each(["uncertain", "failed"] as const)("requires a new budget and fresh approval for an explicitly billable %s retry", async initialState => {
    const api = backend({ initialState }); mount();
    const retry = await screen.findByRole("button", { name: /Prepare potentially billable retry/ });
    expect(retry).toBeDisabled();
    if (initialState === "failed") expect(screen.getByText(/Failed does not mean unbilled/)).toBeInTheDocument();
    expect(api.mutations()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Maximum budget (USD)"), { target: { value: "0.01" } });
    fireEvent.click(retry);
    await screen.findByRole("button", { name: "Approve this transfer" });
    expect(JSON.parse(api.mutations()[0]![1]!.body as string)).toEqual({ operation: "document-summary.v1", selection, budgetUsd: 0.01, maxOutputTokens: 2048, retryOf: "inv_test" });
    expect(screen.getByRole("alert")).toHaveTextContent("new potentially billable invocation");
    expect(api.mutations()).toHaveLength(1);
  });

  it("keeps configuration absence honest and makes no processing mutation", async () => {
    const api = backend({ ready: false }); mount();
    await screen.findByText("Provider missing. No fallback provider is selected.");
    expect(screen.getByRole("checkbox", { name: /Send passage 1/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Preview exact transfer" })).toBeDisabled();
    expect(api.mutations()).toHaveLength(0);
  });

  it("keeps cancellation accessible while a submitted operation is pending", async () => {
    const api = backend({ initialState: "queued", deferRun: true }); mount();
    fireEvent.click(await screen.findByRole("button", { name: /Review saved transfer/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Run approved operation" }));
    const cancel = screen.getByRole("button", { name: /Cancel inv_test/ });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    await waitFor(() => expect(api.mutations().some(([path]) => path.endsWith("/cancel"))).toBe(true));
    await screen.findByText("uncertain", { exact: true });
    api.finishRun();
    await waitFor(() => expect(screen.getByRole("button", { name: /Review saved transfer/ })).toBeEnabled());
    expect(screen.queryByRole("button", { name: /Read result/ })).not.toBeInTheDocument();
  });

  it("shows the exact saved transfer coverage rather than inventing it from the open document", async () => {
    backend({ initialState: "queued", manifest: { ...manifest, resolved: { ...manifest.resolved,
      pdfCoverage: { status: "partial", pages: [{ page: 1, status: "text-extracted" }, { page: 2, status: "unextracted" }] }
    } } });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /Review saved transfer/ }));
    const approval = await screen.findByRole("region", { name: "Exact transfer approval" });
    expect(within(approval).getByText("Partial PDF text extraction: text from 1 of 2 pages.")).toBeInTheDocument();
    expect(within(approval).getByText("Pages without extracted text: 2.")).toBeInTheDocument();
    expect(within(approval).getByText(/Only the selected extracted passages/)).toBeInTheDocument();
  });

  it("imports canonical knowledge by invocation identity without accepting model output", async () => {
    const api = backend({ initialState: "completed", output: { schemaVersion: "knowledge-extraction.v1", invocationId: "inv_test", model: "example-model", promptVersion: "knowledge-prompt.v1", output: { proposals: [{ assertionId: "as_name", kind: "entity", predicate: "name", value: { type: "string", value: "Synthetic River" }, evidence: [{ evidenceId, extractionId: extraction.extractionId, passageIndex: 1, quote: "second" }], modelScore: 0.6 }] } } });
    mount(); fireEvent.click(await screen.findByRole("button", { name: /Read result/ }));
    await screen.findByText("entity · name: Synthetic River");
    expect(api.mutations()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Import proposals for human review" }));
    await screen.findByText(/Proposals imported. Open Ontology/);
    const imports = api.mutations().filter(([path]) => path === "/api/ontology/import-provider");
    expect(imports).toHaveLength(1);
    const body = JSON.parse(imports[0]![1]!.body as string);
    expect(body).toEqual({ invocationId: "inv_test", expectedRevision: 9, decisionId: expect.any(String) });
    expect(screen.getByRole("button", { name: "Import proposals for human review" })).toBeDisabled();
  });

});

it("discloses subscription usage and mandatory Codex instructions without fabricated dollar or token caps", async () => {
  const { inputTokenUpperBound: _input, maxOutputTokens: _output, maximumEstimatedUsd: _estimate, budgetUsd: _budget, ...common } = manifest;
  const subscription: DocumentProcessingManifest = { ...common, schemaVersion: "document-processing-manifest.v2", provider: "codex-chatgpt.v1", subscriptionInvocations: 1,
    destination: { transport: "codex-chatgpt.v1", model: "gpt-6-astra", cliVersion: "0.153.4", modelCatalogHash: "sha256:catalog", binaryHash: "sha256:fixture", authentication: "chatgpt", usageBasis: "ChatGPT subscription; quota applies; no API USD estimate", maxInvocations: 1, mandatoryTools: [{ type: "namespace", name: "functions", tools: [{ name: "exec", description: "Execution is disabled in this qualified profile." }] }] } };
  const api = backend({ manifest: subscription }); mount();
  await screen.findByText("Provider configured. No request sent.");
  expect(screen.queryByLabelText("Maximum budget (USD)")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Maximum output tokens")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("checkbox", { name: /Send passage 2/ }));
  fireEvent.click(screen.getByRole("button", { name: "Preview exact transfer" }));
  const approval = await screen.findByRole("region", { name: "Exact transfer approval" });
  expect(approval).toHaveTextContent("gpt-6-astra");
  expect(approval).toHaveTextContent("quota");
  expect(approval).toHaveTextContent("Execution is disabled");
  expect(approval).not.toHaveTextContent("USD cap");
  expect(JSON.parse(api.mutations()[0]![1]!.body as string)).toEqual({ operation: "knowledge-extraction.v1", selection, subscriptionInvocations: 1, promptVersion: "knowledge-extraction-prompt.v4" });
  expect(api.mutations()).toHaveLength(1);
});

it("keeps subscription usage honest when readiness fails before a destination can be qualified", async () => {
  backend({ ready: false, transport: "codex-chatgpt" }); mount();
  await screen.findByText("Provider missing. No fallback provider is selected.");
  expect(screen.queryByLabelText("Maximum budget (USD)")).not.toBeInTheDocument();
  expect(screen.getByText(/One Codex turn per approval/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Preview exact transfer" })).toBeDisabled();
});
