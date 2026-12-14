import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { InMemoryHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { readHelixWatermark } from "../../ontology/src/helix-watermark.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { runLocalRuntimeCli } from "../src/cli.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";
import { startLocalRuntimeServer, type LocalRuntimeServerHandle } from "../src/server.js";

const directories: string[] = [];
const runtimes: LocalRuntimeServerHandle[] = [];
const upstreams: Server[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const upstream of upstreams.splice(0)) {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it("gates real production document transfer, preserves exact approval, and reopens its result after restart (synthetic loopback protocol)", async () => {
  const bodies: string[] = [];
  let responseOverride: { status: number; body: string } | undefined;
  let holdResponse: ((send: () => void) => void) | undefined;
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      response.setHeader("content-type", "application/json");
      if (responseOverride) { response.statusCode = responseOverride.status; response.end(responseOverride.body); return; }
      const send = () => response.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          summary: "The synthetic record links the two incidents.",
          citations: [{ passageIndex: 0, quote: "cobalt lantern" }]
        }) } }],
        usage: { prompt_tokens: 100, completion_tokens: 45 }
      }));
      if (holdResponse) holdResponse(send);
      else send();
    });
  });
  upstreams.push(upstream);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamAddress = upstream.address();
  if (!upstreamAddress || typeof upstreamAddress === "string") throw new Error("Synthetic upstream failed to bind");
  const endpoint = `http://127.0.0.1:${upstreamAddress.port}/v1/chat/completions`;
  vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_ENDPOINT", endpoint);
  vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_MODEL", "synthetic-http-protocol-model");
  vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_API_KEY", "synthetic-http-protocol-value");
  vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_INPUT_USD_PER_MILLION", "1");
  vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_OUTPUT_USD_PER_MILLION", "2");

  const cwd = mkdtempSync(join(tmpdir(), "cestus-processing-journey-"));
  directories.push(cwd);
  const rootDir = join(cwd, "workspace");
  createPortableWorkspace({ rootDir, workspaceId: "ws_processing_journey", label: "Synthetic document protocol", createdBy: "test", createdAt: "2026-09-05T00:00:00.000Z" });
  new SQLiteEventLedger(join(rootDir, "ledger/ontology.sqlite")).close();
  const sourceRoot = join(cwd, "selected");
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, "record.txt"), "The cobalt lantern connects the two incidents.\n");
  const base = resolveLocalRuntimeConfig({ cwd, env: {
    CESTUS_LOCAL_STORAGE: "portable-workspace", CESTUS_WORKSPACE_ROOT: rootDir,
    CESTUS_LOCAL_AUTH_TOKEN: "synthetic-http-session-value",
    CESTUS_HELIX_URL: "http://127.0.0.1:6969",
    CESTUS_HELIX_SPECIALIST_CONTEXT: "1"
  } });
  const transport = new InMemoryHelixGraphTransport();
  const config = { ...base, operator: { id: "operator_processing_test", kind: "human" as const, label: "Synthetic reviewer" }, http: { ...base.http, port: 0 } };
  async function start() {
    const runtime = await startLocalRuntimeServer({ config, helixTransportForTest: transport });
    runtimes.push(runtime);
    const address = runtime.server.address();
    if (!address || typeof address === "string") throw new Error("Production runtime failed to bind");
    const origin = `http://127.0.0.1:${address.port}`;
    async function request(path: string, body?: unknown, status = 200) {
      const response = await fetch(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${config.http.authToken}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(status);
      return result;
    }
    return { runtime, origin, request };
  }
  const active = await start();
  expect(await active.request("/api/document-processing/readiness")).toMatchObject({ ready: true, destination: { endpoint, model: "synthetic-http-protocol-model" } });
  await active.request("/api/ingestion/sources", { sourceCollectionId: "src_processing", label: "Selected synthetic records", rootUri: pathToFileURL(sourceRoot).href, sourceRoot });
  await active.request("/api/ingestion/scans/dry-run", { sourceCollectionId: "src_processing", scanBatchId: "scan_processing" });
  const batch = { sourceCollectionId: "src_processing", scanBatchId: "scan_processing", importBatchId: "imp_processing" };
  await active.request("/api/ingestion/imports/approve", batch);
  await active.request("/api/ingestion/imports/run", batch);
  await active.request("/api/ingestion/parse/run", { sourceCollectionId: "src_processing" });
  const evidence = await active.request("/api/evidence/workspace");
  expect(evidence.items).toHaveLength(1);
  const evidenceId: string = evidence.items[0].evidenceId;
  const content = await active.request(`/api/evidence/${evidenceId}/content`);
  const selection = { evidenceId, extractionId: content.extraction.extractionId as string, passageIndexes: [0] };
  const previewInput = { selection, budgetUsd: 0.01 };
  await active.request("/api/document-processing/preview", previewInput, 409);
  expect(bodies).toHaveLength(0);
  await active.request("/api/evidence/initial-classification", { evidenceRef: evidenceId, tag: "public_safe", rationale: "Human-reviewed synthetic evidence for explicit protocol evaluation" }, 201);
  const first = await active.request("/api/document-processing/preview", previewInput);
  const ledger = new SQLiteEventLedger(join(rootDir, "ledger/ontology.sqlite"));
  try {
    const events = await ledger.readAll();
    expect(events.at(-1)?.type).toBe("document.processing.previewed");
    expect(await readHelixWatermark(transport, "ws_processing_journey")).toMatchObject({
      revision: events.length, lastAuthorityId: events.at(-1)?.id
    });
  } finally {
    ledger.close();
  }
  expect(first.manifest.resolved.passages[0].text).toContain("cobalt lantern");
  await active.request(`/api/document-processing/jobs/${first.invocationId}/run`, {}, 409);
  expect(bodies).toHaveLength(0);
  await active.request("/api/document-processing/approve", { manifestHash: first.manifestHash });
  await active.request("/api/evidence/governance-reviews", { evidenceRef: evidenceId, tag: "export_restricted", action: "add", rationale: "Synthetic review exercises transfer revocation" }, 201);
  await active.request(`/api/document-processing/jobs/${first.invocationId}/run`, {}, 409);
  expect(bodies).toHaveLength(0);
  await active.request("/api/evidence/governance-reviews", { evidenceRef: evidenceId, tag: "export_restricted", action: "remove", rationale: "Synthetic restriction resolved after human review" }, 201);
  // Removing a restriction does not make the earlier approval current again.
  await active.request(`/api/document-processing/jobs/${first.invocationId}/run`, {}, 409);
  expect(bodies).toHaveLength(0);
  const fresh = await active.request("/api/document-processing/preview", previewInput);
  expect(fresh.manifestHash).not.toBe(first.manifestHash);
  await active.request("/api/document-processing/approve", { manifestHash: fresh.manifestHash });
  const cliConfig = join(cwd, "review-cli.json");
  writeFileSync(cliConfig, JSON.stringify({ operator: { id: config.operator.id, label: config.operator.label }, storage: { strategy: "portable-workspace", workspaceRoot: rootDir },
    http: { authToken: config.http.authToken } }), { mode: 0o600 });
  let release!: () => void;
  const providerReached = new Promise<void>(resolve => {
    holdResponse = send => { release = send; resolve(); };
  });
  const running = active.request(`/api/document-processing/jobs/${fresh.invocationId}/run`, {});
  await providerReached;
  try {
    const errors: string[] = [];
    expect(await runLocalRuntimeCli(["ontology-review"], { cwd, env: { CESTUS_LOCAL_CONFIG_PATH: cliConfig },
      stdout: () => {}, stderr: line => errors.push(line) }), errors.join("\n")).toBe(1);
    expect(errors).not.toEqual([]);
  } finally {
    holdResponse = undefined;
    release();
  }
  expect(await running).toMatchObject({ state: "completed" });
  const outputPath = `/api/document-processing/jobs/${fresh.invocationId}/output`;
  const output = await active.request(outputPath);
  expect(output).toMatchObject({ invocationId: fresh.invocationId, evidenceId, proposalState: "unreviewed", output: { citations: [{ passageIndex: 0, quote: "cobalt lantern" }] } });
  expect(bodies).toHaveLength(1);
  expect(JSON.parse(bodies[0]!)).toMatchObject({ model: "synthetic-http-protocol-model", max_tokens: 512 });
  expect(bodies[0]).toContain("cobalt lantern");
  await active.request(`/api/document-processing/jobs/${fresh.invocationId}/run`, {}, 409);
  expect(bodies).toHaveLength(1);
  await active.runtime.close();
  const restarted = await start();
  expect(await restarted.request(outputPath)).toEqual(output);
  expect(await restarted.request(`/api/document-processing/jobs/${fresh.invocationId}/preview`)).toMatchObject({ invocationId: fresh.invocationId, manifestHash: fresh.manifestHash });
  expect((await restarted.request("/api/document-processing/jobs")).jobs).toEqual(expect.arrayContaining([expect.objectContaining({ invocationId: fresh.invocationId, state: "completed" })]));
  await restarted.request(`/api/document-processing/jobs/${fresh.invocationId}/run`, {}, 409);
  expect(bodies).toHaveLength(1);
  expect((await fetch(restarted.origin + outputPath)).status).toBe(401);
  const stopped: { invocationId: string; state: string; reason: string }[] = [];
  for (const [status, body, state, reason] of [
    [401, "private provider response", "failed", "provider-rejected"],
    [200, "{broken", "failed", "invalid-output"],
    [200, JSON.stringify({ choices: [{ message: { content: "output without usage" } }] }), "failed", "invalid-output"],
    [503, "private provider response", "uncertain", "submission-uncertain"]
  ] as const) {
    responseOverride = { status, body };
    const preview = await restarted.request("/api/document-processing/preview", previewInput);
    await restarted.request("/api/document-processing/approve", { manifestHash: preview.manifestHash });
    const result = await restarted.request(`/api/document-processing/jobs/${preview.invocationId}/run`, {});
    expect(result).toMatchObject({ state, reason });
    expect(JSON.stringify(result)).not.toContain("private provider response");
    stopped.push({ invocationId: preview.invocationId, state, reason });
  }
  expect(bodies).toHaveLength(5);
  await restarted.runtime.close();
  const recovered = await start();
  for (const job of stopped) {
    expect((await recovered.request("/api/document-processing/jobs")).jobs).toContainEqual(expect.objectContaining(job));
    await recovered.request(`/api/document-processing/jobs/${job.invocationId}/run`, {}, 409);
    await recovered.request(`/api/document-processing/jobs/${job.invocationId}/output`, undefined, 409);
    const retry = await recovered.request("/api/document-processing/preview", { ...previewInput, retryOf: job.invocationId });
    expect(retry.warning).toContain("potentially billable");
    await recovered.request(`/api/document-processing/jobs/${retry.invocationId}/run`, {}, 409);
  }
  expect(bodies).toHaveLength(5);

  const entityRoot = join(cwd, "entity-source");
  mkdirSync(entityRoot);
  writeFileSync(join(entityRoot, "entity.txt"), "The Synthetic Civic Agency is named in this record.\n");
  const entitySource = { sourceCollectionId: "src_processing_entity" };
  await recovered.request("/api/ingestion/sources", { ...entitySource, label: "Synthetic entity evidence", rootUri: pathToFileURL(entityRoot).href, sourceRoot: entityRoot });
  await recovered.request("/api/ingestion/scans/dry-run", { ...entitySource, scanBatchId: "scan_processing_entity" });
  const entityBatch = { ...entitySource, scanBatchId: "scan_processing_entity", importBatchId: "imp_processing_entity" };
  await recovered.request("/api/ingestion/imports/approve", entityBatch);
  await recovered.request("/api/ingestion/imports/run", entityBatch);
  await recovered.request("/api/ingestion/parse/run", entitySource);
  const entityEvidence = (await recovered.request("/api/evidence/workspace")).items.find((item: { evidenceId: string }) => item.evidenceId !== evidenceId);
  const entityContent = await recovered.request(`/api/evidence/${entityEvidence.evidenceId}/content`);
  const knowledgePath = "/api/ontology/knowledge";
  const commandsPath = "/api/ontology/commands";
  await recovered.request(commandsPath, {
    action: "propose", decisionId: "processing_context_propose", expectedRevision: (await recovered.request(knowledgePath)).revision,
    proposals: [{ assertionId: "as_processing_context", workspaceId: "ws_processing_journey", kind: "entity", predicate: "name",
      value: { type: "string", value: "Synthetic Civic Agency" }, mentionId: "mention_processing_context", entityType: "agency",
      evidence: entityContent.citations, schemaId: "investigation.v1", provenance: { kind: "manual" } }]
  });
  const proposed = await recovered.request(knowledgePath);
  await recovered.request(commandsPath, {
    action: "review", decisionId: "processing_context_accept", expectedRevision: proposed.revision,
    reviews: [{ assertionId: "as_processing_context", proposalEventId: proposed.proposals[0].proposalEventId, action: "accept", rationale: "Checked the synthetic source" }]
  });
  expect((await recovered.request(knowledgePath)).entities).toMatchObject([{ canonicalLabel: "Synthetic Civic Agency" }]);
  const extractionPreview = { ...previewInput, operation: "knowledge-extraction.v1", budgetUsd: 1 };
  expect((await recovered.request("/api/document-processing/preview", extractionPreview)).manifest.systemPrompt).not.toContain("Synthetic Civic Agency");
  await recovered.request("/api/evidence/initial-classification", { evidenceRef: entityEvidence.evidenceId, tag: "public_safe", rationale: "Synthetic classification for export context" }, 201);
  const exportable = await recovered.request("/api/document-processing/preview", extractionPreview);
  expect(exportable.manifest.systemPrompt).toContain("Synthetic Civic Agency");
  await recovered.request("/api/document-processing/approve", { manifestHash: exportable.manifestHash });
  await recovered.request("/api/evidence/governance-reviews", { evidenceRef: entityEvidence.evidenceId, tag: "export_restricted", action: "add", rationale: "Revoke export of the synthetic entity context" }, 201);
  expect((await recovered.request(knowledgePath)).entities).toMatchObject([{ canonicalLabel: "Synthetic Civic Agency" }]);
  await recovered.request(`/api/document-processing/jobs/${exportable.invocationId}/run`, {}, 409);
  await recovered.request(`/api/document-processing/jobs/${exportable.invocationId}/preview`, undefined, 409);
  expect((await recovered.request("/api/document-processing/preview", extractionPreview)).manifest.systemPrompt).not.toContain("Synthetic Civic Agency");
  expect(bodies).toHaveLength(5);

  const importable = await recovered.request("/api/document-processing/preview", extractionPreview);
  await recovered.request("/api/document-processing/approve", { manifestHash: importable.manifestHash });
  responseOverride = { status: 200, body: JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ proposals: [{ kind: "entity", predicate: "name",
      value: { type: "string", value: "cobalt lantern" }, mentionId: "lantern", entityType: "object",
      citations: [{ passageIndex: 0, quote: "cobalt lantern" }] }] }) } }],
    usage: { prompt_tokens: 100, completion_tokens: 45 }
  }) };
  expect(await recovered.request(`/api/document-processing/jobs/${importable.invocationId}/run`, {})).toMatchObject({ state: "completed" });
  responseOverride = undefined;
  const beforeImport = await recovered.request(knowledgePath);
  expect(beforeImport.proposals).toHaveLength(1);
  await recovered.request(commandsPath, { action: "extendSchema", decisionId: "processing_context_schema_extension",
    expectedRevision: beforeImport.revision, baseSchemaId: beforeImport.schema.schemaId,
    addition: { kind: "entityType", name: "cooperative" }, rationale: "Add a reviewed entity type before importing a completed extraction" });
  const extended = await recovered.request(knowledgePath);
  const importInput = { invocationId: importable.invocationId, decisionId: "import_fixture", expectedRevision: extended.revision };
  await recovered.request("/api/ontology/import-provider", importInput);
  const afterImport = await recovered.request(knowledgePath);
  expect(afterImport.proposals).toHaveLength(2);
  expect(afterImport.proposals).toContainEqual(expect.objectContaining({ reviewState: "proposed",
    schemaId: beforeImport.schema.schemaId,
    provenance: expect.objectContaining({ invocationId: importable.invocationId }) }));
  await recovered.request("/api/ontology/import-provider", importInput);
  expect((await recovered.request(knowledgePath)).revision).toBe(afterImport.revision);

  if (process.platform !== "win32") {
    vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_TRANSPORT", "mistral");
    vi.stubEnv("CESTUS_DOCUMENT_PROVIDER_MODEL", "mistral-small-2603");
    const rejectedAnswer = '{"proposals":[],"unexpected":"synthetic rejected answer"}';
    const realFetch = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
      String(url) === "https://api.mistral.ai/v1/chat/completions"
        ? Promise.resolve(Response.json({ model: "mistral-small-2603", usage: { prompt_tokens: 100, completion_tokens: 40 },
          choices: [{ finish_reason: "stop", message: { content: rejectedAnswer } }] }))
        : realFetch(url, init));
    try {
      const preview = await recovered.request("/api/document-processing/preview",
        { ...previewInput, operation: "knowledge-extraction.v1", budgetUsd: 1, retainRejectedOutput: true });
      await recovered.request("/api/document-processing/approve", { manifestHash: preview.manifestHash });
      const result = await recovered.request(`/api/document-processing/jobs/${preview.invocationId}/run`, {});
      expect(result).toMatchObject({ state: "failed", rejectedOutputHash: expect.stringMatching(/^sha256:/) });
      const digest = result.rejectedOutputHash.slice(7);
      expect(statSync(join(rootDir, "derivatives", "sha256", digest.slice(0, 2), digest)).mode & 0o777).toBe(0o600);
      const rejectedPath = `/api/document-processing/jobs/${preview.invocationId}/rejected-output`;
      expect((await realFetch(recovered.origin + rejectedPath)).status).toBe(401);
      expect(await recovered.request(rejectedPath)).toEqual({ text: rejectedAnswer });
    } finally {
      fetch.mockRestore();
    }
  }

  await recovered.request("/api/evidence/governance-reviews", {
    evidenceRef: entityEvidence.evidenceId, tag: "export_restricted", action: "remove", rationale: "Restore export for the synthetic agency"
  }, 201);
  const withHints = await recovered.request("/api/document-processing/preview", extractionPreview);
  expect(withHints.manifest.systemPrompt).toContain("Synthetic Civic Agency");
  await recovered.request("/api/document-processing/approve", { manifestHash: withHints.manifestHash });
  const beforeWithdrawal = await recovered.request(knowledgePath);
  const grounded = beforeWithdrawal.proposals.find((proposal: { assertionId: string }) => proposal.assertionId === "as_processing_context");
  expect(await recovered.request(commandsPath, {
    action: "review", decisionId: "processing_context_withdraw", expectedRevision: beforeWithdrawal.revision,
    reviews: [{ assertionId: grounded.assertionId, proposalEventId: grounded.proposalEventId, action: "withdraw", rationale: "Withdraw the unrelated synthetic agency" }]
  })).toMatchObject({ helixSync: { ok: false } });
  await recovered.request(knowledgePath, undefined, 503);
  const callsBefore = bodies.length;
  await recovered.request(`/api/document-processing/jobs/${withHints.invocationId}/run`, {}, 409);
  expect(bodies).toHaveLength(callsBefore);
  const withoutHints = await recovered.request("/api/document-processing/preview", extractionPreview);
  expect(withoutHints.manifest).not.toHaveProperty("acceptedEntities");
  await recovered.request("/api/document-processing/approve", { manifestHash: withoutHints.manifestHash });

}, 10_000);
