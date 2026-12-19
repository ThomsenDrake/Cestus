import type { CaseComparisonContext } from "../../ontology/src/case-comparison.js";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { KnowledgeService } from "../../ontology/src/knowledge-service.js";
import { createDocumentProcessingService, extractionJsonSchema } from "../src/document-processing.js";
import { handleDocumentProcessingHttpRoute } from "../src/document-processing-http-routes.js";
import { investigationVocabulary } from "../../ontology/src/knowledge-contracts.js";
import { documentProcessingFailureDiagnosticSchema } from "../../ontology/src/document-processing-contracts.js";
import type { CodexSubscriptionSnapshot, ResolvedDocumentSelection } from "../../ontology/src/document-processing-contracts.js";
import { frozenRequesterScope, frozenSourceGrounding } from "./fixtures/frozen-source-grounding.js";

const actor = { id: "actor_document_reviewer", kind: "human", label: "Document reviewer" } as const;
const selection = { evidenceId: "ev_synthetic_document", extractionId: "extract_synthetic_v1", passageIndexes: [0] };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

// The loopback endpoint is a protocol fixture, never live-provider acceptance.
function objectsMissingAdditionalPropertiesFalse(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => objectsMissingAdditionalPropertiesFalse(item, `${path}[${index}]`));
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const missing = record.type === "object" && record.additionalProperties !== false ? [path] : [];
  return missing.concat(Object.entries(record).flatMap(([key, child]) => key === "additionalProperties" ? [] : objectsMissingAdditionalPropertiesFalse(child, `${path}.${key}`)));
}

function objectsMissingRequiredProperties(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => objectsMissingRequiredProperties(item, `${path}[${index}]`));
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const missing: string[] = [];
  if (record.type === "object" && typeof record.properties === "object" && record.properties !== null) {
    const required = new Set(Array.isArray(record.required) ? record.required : []);
    for (const key of Object.keys(record.properties)) if (!required.has(key)) missing.push(`${path}.properties.${key}`);
  }
  return missing.concat(Object.entries(record).flatMap(([key, child]) => objectsMissingRequiredProperties(child, `${path}.${key}`)));
}

function untypedDiscriminators(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => untypedDiscriminators(item, `${path}[${index}]`));
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  return [...("const" in record && typeof record.type !== "string" ? [path] : []),
    ...Object.entries(record).flatMap(([key, child]) => untypedDiscriminators(child, `${path}.${key}`))];
}

async function fixture(options: { delay?: number; timeout?: number; providerTimeout?: true; content?: string; contents?: string[]; passage?: string; additionalPassages?: ResolvedDocumentSelection["passages"]; coverage?: ResolvedDocumentSelection["pdfCoverage"]; usage?: { prompt_tokens: number; completion_tokens: number }; respond?: (response: ServerResponse, requestIndex: number) => void } = {}) {
  let requests = 0;
  let lastBody = "";
  const server: Server = createServer((request, response) => {
    const requestIndex = requests++;
    request.on("data", (chunk: Buffer) => { lastBody += chunk.toString(); });
    request.on("end", () => {
      const send = () => {
        if (options.respond) { options.respond(response, requestIndex); return; }
        const content = options.contents?.[requestIndex] ?? options.content ?? JSON.stringify({ summary: "The violet bridge was closed.", citations: [{ passageIndex: 0, quote: "violet bridge" }] });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ choices: [{ message: { content } }], usage: options.usage ?? { prompt_tokens: 100, completion_tokens: 40 } }));
      };
      if (options.delay) { const timer = setTimeout(send, options.delay); timer.unref(); } else send();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Loopback fixture did not bind");
  const root = await mkdtemp(join(tmpdir(), "cestus-processing-test-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "events.sqlite");
  let ledger = new SQLiteEventLedger(ledgerPath);
  cleanup.push(async () => ledger.close());
  const derivativeStore = new FileBlobStore(root);
  let resolved: ResolvedDocumentSelection = {
    evidenceId: selection.evidenceId, extractionId: selection.extractionId,
    ...(options.coverage ? { pdfCoverage: options.coverage } : {}),
    sourceHash: `sha256:${"a".repeat(64)}`, extractionHash: `sha256:${"b".repeat(64)}`,
    provenanceEventIds: ["evt_source", "evt_extraction"], policyRevision: "policy_revision_1", classification: "public_safe",
    classificationEventId: "evt_classification", reviewEventId: "evt_review",
    passages: [{ index: 0, text: options.passage ?? "The violet bridge was closed in March.", locator: { kind: "text", block: 1, start: 0, end: 100 } }, ...(options.additionalPassages ?? [])]
  };
  let allowed = true;
  const env = {
    CESTUS_DOCUMENT_PROVIDER_ENDPOINT: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    CESTUS_DOCUMENT_PROVIDER_MODEL: "synthetic-protocol-model",
    CESTUS_DOCUMENT_PROVIDER_API_KEY: "synthetic-only-value",
    CESTUS_DOCUMENT_PROVIDER_INPUT_USD_PER_MILLION: "1",
    CESTUS_DOCUMENT_PROVIDER_OUTPUT_USD_PER_MILLION: "2"
  };
  const dependencies = { ledger, derivativeStore, env, workspaceId: "workspace_synthetic", ...(options.providerTimeout ? {} : { timeoutMs: options.timeout ?? 2000 }),
    resolveSelection: async (requested?: { passageIndexes: number[] }) => {
      if (!allowed) throw new Error("Denied");
      const indexes = requested?.passageIndexes ?? resolved.passages.map((passage) => passage.index);
      const passages = indexes.map((index) => resolved.passages.find((passage) => passage.index === index));
      if (passages.some((passage) => passage === undefined)) throw new Error("Denied");
      return structuredClone({ ...resolved, passages: passages as ResolvedDocumentSelection["passages"] });
    } };
  const service = createDocumentProcessingService(dependencies);
  return { service, ledger, ledgerPath, env, dependencies,
    reopenLedger: () => { ledger.close(); ledger = new SQLiteEventLedger(ledgerPath); dependencies.ledger = ledger; },
    requestCount: () => requests, requestBody: () => lastBody,
    revoke: () => { allowed = false; },
    change: () => { resolved = { ...resolved, policyRevision: "policy_revision_2" }; },
    approve: async () => { const preview = await service.preview({ selection, budgetUsd: 1 }, actor); await service.approve({ manifestHash: preview.manifestHash }, actor); return preview; }
  };
}

describe("bounded external document processing (synthetic loopback protocol tests)", () => {
  describe.each([false, true])("frozen source with US dates=%s", (usDates) => {
    it.each(frozenSourceGrounding)("$name", async (entry) => {
      const f = await fixture({ content: JSON.stringify(entry.output), passage: entry.passage });
      if (usDates) {
        const knowledge = new KnowledgeService({ ledger: f.ledger, workspaceId: f.dependencies.workspaceId, resolveCitation: async () => {} });
        await knowledge.execute({ action: "setNumericDateOrder", order: "month-day", rationale: "Synthetic US form", expectedRevision: 0, decisionId: "date_order" }, actor);
      }
      const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
      await f.service.approve({ manifestHash: preview.manifestHash }, actor);
      const result = await f.service.run(preview.invocationId, actor);
      const stored = result.state === "completed" ? await f.service.output(preview.invocationId, actor) as { output: { proposals: unknown[]; quarantined?: unknown[] } } : undefined;
      const kept = stored !== undefined && stored.output.proposals.length === entry.output.proposals.length && (stored.output.quarantined?.length ?? 0) === 0;
      expect(kept).toBe(usDates ? entry.on : entry.off);
      if (stored && !kept) expect(stored.output.quarantined?.length).toBeGreaterThan(0);
      if (entry.name === "unique typography and layout") {
        expect(result.appliedGroundingNormalizations).toEqual(expect.arrayContaining(["line-breaks", "curly-quotes"]));
        expect(await f.service.output(preview.invocationId, actor)).toMatchObject({
          output: { proposals: [{ evidence: [{ quote: "Search summary\nFiled by “Avery Stone”" }] }] }
        });
      }
      if (entry.name === "ambiguous date" && usDates) expect(result.appliedGroundingNormalizations).toEqual(["numeric-date-us"]);
    });
  });

  it("opts into requester scoping only in a separately bound v4 preview", async () => {
    const f = await fixture({ passage: frozenRequesterScope.passage });
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    const v3 = await f.service.preview({ ...input, promptVersion: "knowledge-extraction-prompt.v3" }, actor);
    const v4 = await f.service.preview({ ...input, promptVersion: "knowledge-extraction-prompt.v4" }, actor);
    expect(v3.manifest.systemPrompt).not.toContain("current requester");
    expect(v4.manifest.systemPrompt).toContain("current requester");
    for (const term of [...frozenRequesterScope.omit, frozenRequesterScope.preserve]) expect(v4.manifest.systemPrompt).toContain(term);
    expect(v4.manifest.systemPrompt).not.toContain(frozenRequesterScope.outOfScope.value.value);
    expect(v4.manifest.inputText).toContain(frozenRequesterScope.inScope.value.value);
    expect(v4.manifest.promptHash).not.toBe(v3.manifest.promptHash);
    await f.service.approve({ manifestHash: v4.manifestHash }, actor);
    expect(await f.service.get(v3.invocationId, actor)).toMatchObject({ state: "awaiting_approval" });
    expect(await f.service.get(v4.invocationId, actor)).toMatchObject({ state: "queued", promptVersion: "knowledge-extraction-prompt.v4", promptHash: v4.manifest.promptHash });
    expect(f.requestCount()).toBe(0);
  });

  it("requires a new preview if a human changes the date policy", async () => {
    const f = await fixture();
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const knowledge = new KnowledgeService({ ledger: f.ledger, workspaceId: f.dependencies.workspaceId, resolveCitation: async () => {} });
    await knowledge.execute({ action: "setNumericDateOrder", order: "month-day", rationale: "Synthetic US form", expectedRevision: 2, decisionId: "date_order" }, actor);
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/date order changed/);
    expect(f.requestCount()).toBe(0);
  });

  it("binds the default or focused extraction prompt to its exact preview and approval receipts", async () => {
    const f = await fixture();
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    const v4Default = await f.service.preview(input, actor);
    expect(v4Default.manifest.promptVersion).toBe("knowledge-extraction-prompt.v4");
    expect(v4Default.manifest.promptHash).toBe(`sha256:${createHash("sha256").update(v4Default.manifest.systemPrompt).digest("hex")}`);
    expect(v4Default.manifest.systemPrompt).toContain("current requester");
    expect("maxOutputTokens" in v4Default.manifest && v4Default.manifest.maxOutputTokens).toBe(32768);
    const v3 = await f.service.preview({ ...input, promptVersion: "knowledge-extraction-prompt.v3" }, actor);
    const binding = {
      promptVersion: "knowledge-extraction-prompt.v3",
      promptHash: "sha256:5bb8ee39719430b38f07d99984db88ec9aa3f4e27eedb7e84e02949119b604fd"
    };
    expect(v3.manifest).toMatchObject(binding);
    expect(`sha256:${createHash("sha256").update(v3.manifest.systemPrompt).digest("hex")}`).toBe(binding.promptHash);
    expect(v3.manifest.systemPrompt).toContain("at most 6 proposals total.");
    expect(v3.manifest.systemPrompt).toContain("Place entity proposals first");
    expect(v3.manifest.systemPrompt).toContain("using the shortest exact substring");
    expect(v3.manifest).toMatchObject({ inputTokenUpperBound: Buffer.byteLength(v3.manifest.systemPrompt) + Buffer.byteLength(v3.manifest.inputText) + 512 });
    await f.service.approve({ manifestHash: v3.manifestHash }, actor);
    expect((await f.service.get(v4Default.invocationId, actor)).state).toBe("awaiting_approval");
    f.reopenLedger();
    const reopened = createDocumentProcessingService(f.dependencies);
    expect(await reopened.previewDetails(v3.invocationId, actor)).toMatchObject({ manifest: binding, state: "queued" });
    expect((await f.dependencies.ledger.readStream(`document_processing_${v3.invocationId}`)).map(e => ({ type: e.type, payload: e.payload }))).toMatchObject([
      { type: "document.processing.previewed", payload: { manifestHash: v3.manifestHash, ...binding } },
      { type: "document.processing.approved", payload: { manifestHash: v3.manifestHash, approvedBy: actor.id, ...binding } }
    ]);
    expect(f.requestCount()).toBe(0);
  });

  it("does not queue a mismatched prompt approval even when the manifest hash matches", async () => {
    const f = await fixture();
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", promptVersion: "knowledge-extraction-prompt.v3", selection, budgetUsd: 1 }, actor);
    const streamId = `document_processing_${preview.invocationId}`;
    const [record] = await f.ledger.readStream(streamId);
    await f.ledger.append({ streamId, type: "document.processing.approved", version: 1, context: record!.context,
      payload: { invocationId: preview.invocationId, manifestHash: preview.manifestHash, approvedBy: actor.id,
        promptVersion: "knowledge-extraction-prompt.v3", promptHash: `sha256:${"c".repeat(64)}` }
    }, { expectedNextSequence: 2 });
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
    expect(f.requestCount()).toBe(0);
  });

  it("keeps the v3 prompt on a fresh history retry when the request omits the prompt version", async () => {
    const f = await fixture();
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    const original = await f.service.preview({ ...input, promptVersion: "knowledge-extraction-prompt.v3" }, actor);
    await f.service.cancel(original.invocationId, actor);
    const retryInput = { ...input, retryOf: original.invocationId };
    const retry = await f.service.preview(retryInput, actor);
    expect(retry.manifest).toMatchObject({
      promptVersion: "knowledge-extraction-prompt.v3",
      promptHash: original.manifest.promptHash,
      retryOf: original.invocationId
    });
    expect(retry.manifestHash).not.toBe(original.manifestHash);
    await expect(f.service.run(retry.invocationId, actor)).rejects.toThrow(/queued/);
    await expect(f.service.preview({ ...retryInput, promptVersion: "knowledge-extraction-prompt.v2" }, actor))
      .rejects.toThrow(/retry.*prompt version/i);
    expect(f.requestCount()).toBe(0);
  });

  it("rejects an extraction prompt version on non-extraction previews", async () => {
    const f = await fixture();
    await expect(f.service.preview({ selection, budgetUsd: 1, promptVersion: "knowledge-extraction-prompt.v3" }, actor)).rejects.toThrow(/only.*extraction/i);
    expect(await f.ledger.readAll()).toEqual([]);
    expect(f.requestCount()).toBe(0);
  });

  it("can still approve a legacy v2 extraction preview without prompt metadata in its receipt", async () => {
    const f = await fixture();
    const current = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    const [record] = await f.ledger.readStream(`document_processing_${current.invocationId}`);
    const invocationId = "inv_legacy_v2";
    const legacy = { ...current.manifest, invocationId, promptVersion: "knowledge-extraction-prompt.v2" as const, maxOutputTokens: 512, maxResponseBytes: 65536 };
    delete legacy.promptHash;
    const { contentHash: manifestHash } = await f.dependencies.derivativeStore.put(Buffer.from(JSON.stringify(legacy)));
    const streamId = `document_processing_${invocationId}`;
    await f.ledger.append({ streamId, type: "document.processing.previewed", version: 1, context: record!.context,
      payload: { invocationId, manifestHash, selection }
    }, { expectedNextSequence: 1 });
    expect(await f.service.approve({ manifestHash }, actor)).toMatchObject({ invocationId, state: "queued" });
    expect((await f.ledger.readStream(streamId)).at(-1)?.payload).toEqual({ invocationId, manifestHash, approvedBy: actor.id });
    expect(f.requestCount()).toBe(0);
  });

  it.each([undefined, `sha256:${"0".repeat(64)}`])("blocks a queued extraction with an absent or stale response schema binding", async responseSchemaHash => {
    const f = await fixture();
    const current = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    const approved = await f.service.approve({ manifestHash: current.manifestHash }, actor);
    const records = await f.ledger.readStream(`document_processing_${current.invocationId}`);
    const invocationId = "inv_stale_response_schema";
    const manifest = { ...current.manifest, invocationId, responseSchemaHash };
    const { contentHash: manifestHash } = await f.dependencies.derivativeStore.put(Buffer.from(JSON.stringify(manifest)));
    const streamId = `document_processing_${invocationId}`;
    for (const record of records) {
      if (record.type !== "document.processing.previewed" && record.type !== "document.processing.approved") throw new Error("Unexpected fixture event");
      await f.ledger.append({ streamId, version: 1, context: record.context, type: record.type,
        payload: { ...record.payload, invocationId, manifestHash } } as Parameters<typeof f.ledger.append>[0]);
    }
    expect(approved.state).toBe("queued");
    await expect(f.service.run(invocationId, actor)).rejects.toThrow(/schema changed/);
    expect(f.requestCount()).toBe(0);
  });

  it("classifies truncated generic chat output before parsing the cut-off JSON", async () => {
    const f = await fixture({ respond: response => response.end(JSON.stringify({
      choices: [{ finish_reason: "length", message: { content: '{"summary":"cut off' } }],
      usage: { prompt_tokens: 100, completion_tokens: 512 }
    })) });
    const preview = await f.approve();
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({
      state: "failed", reason: "invalid-output", failureDiagnostic: { code: "provider-truncated" }
    });
  });

  it.each(["openai-compatible", "mistral"] as const)("classifies an empty %s completion as missing content", async (transport) => {
    const f = await fixture();
    if (transport === "mistral") {
      Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-small-2603" });
    }
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      model: "mistral-small-2603", choices: [{ finish_reason: "stop", message: { content: "" } }],
      usage: { prompt_tokens: 100, completion_tokens: 0 }
    })));
    cleanup.push(async () => vi.unstubAllGlobals());
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({
      state: "failed", reason: "invalid-output", failureDiagnostic: { code: "provider-empty-content" }
    });
  });

  it("notifies the graph after durable preview and approval without sending", async () => {
    const f = await fixture();
    const revisions: number[] = [];
    const service = createDocumentProcessingService({
      ...f.dependencies,
      afterLedgerCommit: async () => { revisions.push((await f.ledger.readAll()).length); }
    });
    const preview = await service.preview({ selection, budgetUsd: 1 }, actor);
    await service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(revisions).toEqual([1, 2]);
    expect(f.requestCount()).toBe(0);
  });

  it("fails closed without explicit configuration and exposes no credential in readiness", async () => {
    const f = await fixture();
    expect(JSON.stringify(await f.service.readiness())).not.toContain(f.env.CESTUS_DOCUMENT_PROVIDER_API_KEY);
    f.env.CESTUS_DOCUMENT_PROVIDER_ENDPOINT = "https://example.test/v1?key=hidden";
    expect((await f.service.readiness()).ready).toBe(false);
    await expect(f.service.preview({ selection, budgetUsd: 1 }, actor)).rejects.toThrow();
    expect(f.requestCount()).toBe(0);
  });
  it("rejects unapproved and tampered approvals with zero requests and keeps selected text out of ledger", async () => {
    const f = await fixture();
    const preview = await f.service.preview({ selection, budgetUsd: 1 }, actor);
    expect(JSON.stringify(await f.ledger.readAll())).not.toContain("violet bridge");
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
    await expect(f.service.approve({ manifestHash: `sha256:${"c".repeat(64)}` }, actor)).rejects.toThrow();
    await expect(f.service.approve({ manifestHash: preview.manifestHash }, { ...actor, id: "actor_other" })).rejects.toThrow();
    expect(f.requestCount()).toBe(0);
  });
  it("revalidates changed policy and selection immediately before transfer with zero requests", async () => {
    const f = await fixture();
    const preview = await f.approve();
    f.change();
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/changed/);
    expect(f.requestCount()).toBe(0);
  });
  it("rejects a policy change at the final transport gate after claiming running", async () => {
    const f = await fixture();
    const preview = await f.approve();
    const resolve = f.dependencies.resolveSelection;
    let changed = false;
    f.dependencies.resolveSelection = async () => {
      if (!changed && (await f.ledger.readAll()).some(e => e.type === "document.processing.state.changed" && e.payload.state === "running")) { changed = true; f.change(); }
      return resolve();
    };
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed", reason: "selection-or-authority-changed" });
    expect(f.requestCount()).toBe(0);
  });
  it("produces one validated cited derivative and never runs the same approval twice", async () => {
    const f = await fixture();
    const preview = await f.approve();
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    expect(await f.service.output(preview.invocationId, actor)).toMatchObject({ proposalState: "unreviewed", output: { citations: [{ passageIndex: 0, quote: "violet bridge" }] } });
    expect(JSON.parse(f.requestBody())).toMatchObject({ model: "synthetic-protocol-model", max_tokens: 512 });
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow();
    expect(f.requestCount()).toBe(1);
    expect((await f.ledger.readAll()).filter((event) => event.type === "document.processing.state.changed" && event.payload.state === "completed")).toHaveLength(1);
    f.revoke();
    await expect(f.service.output(preview.invocationId, actor)).rejects.toThrow();
    expect(await f.service.list(actor)).toEqual([]);
  });
  it.each(["previewDetails", "output"] as const)("denies %s when authority is revoked during the derivative read", async (method) => {
    const f = await fixture();
    const preview = await f.approve();
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    expect(JSON.stringify(await f.service[method](preview.invocationId, actor))).toContain("violet bridge");
    const read = f.dependencies.derivativeStore.get.bind(f.dependencies.derivativeStore);
    let reads = 0;
    f.dependencies.derivativeStore.get = async (contentHash) => {
      const bytes = await read(contentHash);
      reads++;
      f.revoke();
      return bytes;
    };
    await expect(f.service[method](preview.invocationId, actor)).rejects.toThrow("Denied");
    expect(reads).toBe(1);
    expect(f.requestCount()).toBe(1);
  });
  it("preserves uncertain timeout and does not resubmit after service restart", async () => {
    const f = await fixture({ delay: 300, timeout: 50 });
    const preview = await f.approve();
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "uncertain" });
    f.reopenLedger();
    const restarted = createDocumentProcessingService(f.dependencies);
    await restarted.recoverInterrupted();
    await expect(restarted.run(preview.invocationId, actor)).rejects.toThrow();
    const retry = await restarted.preview({ selection, budgetUsd: 1, retryOf: preview.invocationId }, actor);
    expect(retry.warning).toContain("potentially billable");
    expect(retry.invocationId).not.toBe(preview.invocationId);
    expect(f.requestCount()).toBe(1);
    expect(await restarted.output(preview.invocationId, actor).catch(() => null)).toBeNull();
  });
  it("recovers a persisted running claim as uncertain, without a request", async () => {
    const f = await fixture();
    const preview = await f.approve();
    await f.ledger.append({ type: "document.processing.state.changed", version: 1, streamId: `document_processing_${preview.invocationId}`,
      payload: { invocationId: preview.invocationId, state: "running", reason: "submission-started" },
      context: { actor, occurredAt: new Date().toISOString(), correlationId: preview.invocationId, coreVersion: "0.1.0", packVersions: {} } });
    f.reopenLedger();
    const restarted = createDocumentProcessingService(f.dependencies);
    await restarted.recoverInterrupted();
    expect(await restarted.get(preview.invocationId, actor)).toMatchObject({ state: "uncertain", reason: "interrupted" });
    await restarted.recoverInterrupted();
    expect((await f.dependencies.ledger.readAll()).filter((event) => event.type === "document.processing.state.changed")).toHaveLength(2);
    expect(f.requestCount()).toBe(0);
  });
  it("cancels queued work without transfer and in-flight work without claiming provider cancellation", async () => {
    const f = await fixture({ delay: 300 });
    const queued = await f.approve();
    expect(await f.service.cancel(queued.invocationId, actor)).toMatchObject({ state: "canceled" });
    expect(f.requestCount()).toBe(0);
    const active = await f.approve();
    const running = f.service.run(active.invocationId, actor);
    await expect.poll(f.requestCount).toBe(1);
    expect(await f.service.cancel(active.invocationId, actor)).toMatchObject({ state: "uncertain" });
    expect(await running).toMatchObject({ state: "uncertain" });
  });
  it("enforces one concurrent running claim across service instances", async () => {
    const f = await fixture({ delay: 300 });
    const first = await f.approve();
    const second = await f.approve();
    const running = f.service.run(first.invocationId, actor);
    await expect.poll(f.requestCount).toBe(1);
    await expect(createDocumentProcessingService(f.dependencies).run(second.invocationId, actor)).rejects.toThrow(/Concurrency/);
    await f.service.cancel(first.invocationId, actor);
    await running;
    expect(f.requestCount()).toBe(1);
  });
  it.each([
    { name: "authorization rejection", status: 401, body: "private provider diagnostic", state: "failed" },
    { name: "rate rejection", status: 429, body: "private provider diagnostic", state: "failed" },
    { name: "malformed complete JSON", status: 200, body: "{broken", state: "failed" },
    { name: "invalid completed envelope", status: 200, body: "{}", state: "failed" },
    { name: "missing usage", status: 200, body: JSON.stringify({ choices: [{ message: { content: "output" } }] }), state: "failed" },
    { name: "server error", status: 500, body: "private provider diagnostic", state: "uncertain" },
    { name: "request timeout status", status: 408, body: "private provider diagnostic", state: "uncertain" },
    { name: "accepted async status", status: 202, body: "{}", state: "uncertain" },
    { name: "partial content status", status: 206, body: "{}", state: "uncertain" }
  ])("records $name honestly through the production service and HTTP transport", async ({ status, body, state }) => {
    const f = await fixture({ respond: (response) => { response.statusCode = status; response.end(body); } });
    const preview = await f.approve();
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state, reason: state === "uncertain" ? "submission-uncertain" : status === 200 ? "invalid-output" : "provider-rejected" });
    expect(JSON.stringify(await f.ledger.readAll())).not.toContain("private provider diagnostic");
    await expect(f.service.output(preview.invocationId, actor)).rejects.toThrow();
    f.reopenLedger();
    const restarted = createDocumentProcessingService(f.dependencies);
    await restarted.recoverInterrupted();
    expect(await restarted.get(preview.invocationId, actor)).toMatchObject({ state });
    await expect(restarted.run(preview.invocationId, actor)).rejects.toThrow();
    const retry = await restarted.preview({ selection, budgetUsd: 1, retryOf: preview.invocationId }, actor);
    expect(retry.warning).toContain("potentially billable");
    await expect(restarted.run(retry.invocationId, actor)).rejects.toThrow();
    expect(f.requestCount()).toBe(1);
  });
  it.each(["disconnect", "truncated-body", "oversized-body"] as const)("preserves unknown completion after %s", async (mode) => {
    const f = await fixture({ respond: (response) => {
      if (mode === "disconnect") { response.destroy(); return; }
      if (mode === "truncated-body") {
        response.setHeader("content-length", "2000");
        response.write("{broken");
        setTimeout(() => response.destroy(), 10).unref();
        return;
      }
      response.end("x".repeat(300_000));
    } });
    const preview = await f.approve();
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "uncertain", reason: "submission-uncertain" });
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow();
    expect(f.requestCount()).toBe(1);
  });
  it("rejects fabricated citations and excessive reported usage without publishing output", async () => {
    for (const options of [
      { content: JSON.stringify({ summary: "Invented", citations: [{ passageIndex: 9, quote: "invented" }] }) },
      { usage: { prompt_tokens: 100, completion_tokens: 50000 } }
    ]) {
      const f = await fixture(options);
      const preview = await f.approve();
      expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed" });
      await expect(f.service.output(preview.invocationId, actor)).rejects.toThrow();
      expect(f.requestCount()).toBe(1);
    }
  });
  it("rejects insufficient budget, duplicate selection and non-human approval before transfer", async () => {
    const f = await fixture();
    await expect(f.service.preview({ selection, budgetUsd: 0.000001 }, actor)).rejects.toThrow(/cap/);
    await expect(f.service.preview({ selection: { ...selection, passageIndexes: [0, 0] }, budgetUsd: 1 }, actor)).rejects.toThrow();
    await expect(f.service.preview({ selection, budgetUsd: 1 }, { ...actor, kind: "agent" })).rejects.toThrow(/human/);
    expect(f.requestCount()).toBe(0);
  });
});


describe("schema-aware knowledge extraction through synthetic loopback transport", () => {
  it("sends a strict extraction schema that closes every object", () => {
    expect(objectsMissingAdditionalPropertiesFalse(extractionJsonSchema.schema)).toEqual([]);
    expect(objectsMissingRequiredProperties(extractionJsonSchema.schema)).toEqual([]);
    expect(untypedDiscriminators(extractionJsonSchema.schema)).toEqual([]);
  });

  it("binds a repeated quote to the supplied passage-relative offset", async () => {
    const passage = "Violet Agency paid Violet Agency";
    const content = JSON.stringify({ proposals: [{ kind: "entity", predicate: "name", value: { type: "string", value: "Violet Agency" }, mentionId: "agency", entityType: "agency",
      citations: [{ passageIndex: 0, quote: "Violet Agency", startUtf16: passage.lastIndexOf("Violet Agency") }] }] });
    const f = await fixture({ passage, content });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    expect(await f.service.output(preview.invocationId, actor)).toMatchObject({ output: { proposals: [{ evidence: [{ quote: "Violet Agency", startUtf16: 19 }] }] } });
  });

  it("keeps a proposal when strict mode fills omitted fields with null", async () => {
    const absent = { subjectMentionId: null, occurrenceId: null, participants: null, attributes: null, occurredTime: null, publicationTime: null, modelScore: null };
    const content = JSON.stringify({ proposals: [
      { ...absent, kind: "entity", predicate: "name", value: { type: "string", value: "Violet Agency" }, citations: [{ passageIndex: 0, quote: "Violet Agency" }], mentionId: "actor", entityType: "agency" },
      { ...absent, kind: "fact", predicate: "amount", subjectMentionId: "actor", value: { type: "number", value: 12, unit: null }, citations: [{ passageIndex: 0, quote: "paid 12" }], mentionId: null, entityType: null }
    ] });
    const f = await fixture({ passage: "Violet Agency paid 12", content });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    const stored = await f.service.output(preview.invocationId, actor) as { output: { proposals: { kind: string }[] } };
    expect(stored.output.proposals.map((proposal) => proposal.kind)).toEqual(["entity", "fact"]);
  });

  it.each([
    ["an extra key", { proposals: [], unexpected: true }],
    ["more than 40 proposals", { proposals: Array.from({ length: 41 }, () => ({ kind: "note" })) }]
  ])("keeps the other windows' proposals when one envelope has %s", async (_label, bad) => {
    const good = { proposals: [{ kind: "entity", predicate: "name", value: { type: "string", value: "Violet Agency" }, mentionId: "actor", entityType: "agency", citations: [{ passageIndex: 0, quote: "Violet Agency" }] }] };
    const f = await fixture({
      passage: "Violet Agency",
      additionalPassages: [{ index: 1, text: "Unrelated window.", locator: { kind: "text", block: 2, start: 0, end: 18 } }],
      contents: [JSON.stringify(good), JSON.stringify(bad)]
    });
    const preview = await f.service.preview({
      operation: "knowledge-extraction.v1",
      selection,
      windowIndexes: [[0], [1]],
      budgetUsd: 1
    }, actor);
    expect(preview.manifest.windows).toHaveLength(2);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    expect(f.requestCount()).toBe(2);
    const stored = await f.service.output(preview.invocationId, actor) as { output: { proposals: { kind: string }[]; quarantined?: { code: string; proposalIndex?: number }[] } };
    expect(stored.output.proposals.some((proposal) => proposal.kind === "entity")).toBe(true);
    expect(stored.output.quarantined).toEqual(expect.arrayContaining([expect.objectContaining({ code: "output-schema", windowIndex: 1 })]));
  });

  const entity = { kind: "entity", predicate: "name", value: { type: "string", value: "Violet Agency" }, mentionId: "actor", entityType: "agency", citations: [{ passageIndex: 0, quote: "Violet Agency" }] };

  it("rejects a window over the token cap even when the invocation total fits", async () => {
    const f = await fixture({ additionalPassages: [{ index: 1, text: "Second window", locator: { kind: "text", block: 2, start: 0, end: 13 } }],
      respond: (response, index) => response.end(JSON.stringify({ choices: [{ message: { content: '{"proposals":[]}' } }],
        usage: { prompt_tokens: 100, completion_tokens: index === 0 ? 65 : 1 } })) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, windowIndexes: [[0], [1]], maxOutputTokens: 64, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({
      state: "failed", failureDiagnostic: { code: "approved-token-limit", windowIndex: expect.any(Number) }
    });
  });

  it("retries expanded OpenAI-compatible extraction with all original windows and fresh approval", async () => {
    const f = await fixture({ content: "not JSON", additionalPassages: [
      { index: 1, text: "Second window", locator: { kind: "text", block: 2, start: 0, end: 13 } }
    ] });
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    const preview = await f.service.preview({ ...input, windowIndexes: [[0], [1]], maxOutputTokens: 32768 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed" });
    const retry = await f.service.preview({ ...input, retryOf: preview.invocationId }, actor);
    expect(retry.manifest).toMatchObject({ maxOutputTokens: 32768, windows: [
      { selection: { passageIndexes: [0] } }, { selection: { passageIndexes: [1] } }
    ] });
    await expect(f.service.run(retry.invocationId, actor)).rejects.toThrow(/queued/);
  });

  it("stores the exact raw bytes referenced by every window's proposal provenance", async () => {
    const contents = [JSON.stringify({ proposals: [entity] }, null, 2),
      JSON.stringify({ proposals: [{ ...entity, citations: [{ ...entity.citations[0], passageIndex: 1 }] }] })];
    const f = await fixture({ passage: "Violet Agency", contents, additionalPassages: [
      { index: 1, text: "Violet Agency", locator: { kind: "text", block: 2, start: 0, end: 13 } }
    ] });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, windowIndexes: [[0], [1]], budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    const stored = await f.service.output(preview.invocationId, actor) as { output: { proposals: { provenance: { outputHash: `sha256:${string}` }; evidence: { passageIndex: number }[] }[] } };
    expect(stored.output.proposals).toHaveLength(2);
    for (const proposal of stored.output.proposals) {
      expect((await f.dependencies.derivativeStore.get(proposal.provenance.outputHash)).toString()).toBe(contents[proposal.evidence[0]!.passageIndex]);
    }
  });

  it("does not publish raw windows or proposals when a provider echoes its configured credential", async () => {
    const good = JSON.stringify({ proposals: [entity] });
    const bad = JSON.stringify({ rejected: "synthetic-only-value" });
    const f = await fixture({ passage: "Violet Agency", contents: [good, bad], additionalPassages: [
      { index: 1, text: "Second window", locator: { kind: "text", block: 2, start: 0, end: 13 } }
    ] });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, windowIndexes: [[0], [1]], budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed",
      failureDiagnostic: { code: "provider-sensitive-output" } });
    const rawHash = `sha256:${createHash("sha256").update(bad).digest("hex")}` as const;
    await expect(f.dependencies.derivativeStore.get(rawHash)).rejects.toThrow();
  });

  it("completes an empty extraction without a schema failure", async () => {
    const f = await fixture({ content: '{"proposals":[]}' });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    expect(await f.service.output(preview.invocationId, actor)).toMatchObject({ output: { proposals: [] } });
  });

  it("keeps the first valid mention and quarantines a duplicate without applying its normalization", async () => {
    const f = await fixture({ passage: "Violet Agency—paid", content: JSON.stringify({ proposals: [
      entity, { ...entity, citations: [{ passageIndex: 0, quote: "Violet Agency-paid" }] }
    ] }) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const job = await f.service.run(preview.invocationId, actor);
    expect(job.state).toBe("completed");
    expect(job.appliedGroundingNormalizations).toBeUndefined();
    expect(await f.service.output(preview.invocationId, actor)).toMatchObject({ output: {
      proposals: [expect.objectContaining({ kind: "entity" })],
      quarantined: [{ code: "entity-mention-duplicate", proposalIndex: 1, field: "mentionId" }]
    } });
  });
  it.each([
    ["numeric currency formatting", { type: "number", value: 1234.5 }, "$1,234.50", "completed"],
    ["explicit unit", { type: "number", value: 1234.5, unit: "USD" }, "USD $1,234.50", "completed"],
    ["dollar unit", { type: "number", value: 1234.5, unit: "USD" }, "$1,234.50", "completed", "dollar-usd"],
    ["dollar amount followed by a comma", { type: "number", value: 100, unit: "USD" }, "$100, including fees", "completed", "dollar-usd"],
    ["malformed digit grouping is not punctuation", { type: "number", value: 100, unit: "USD" }, "$100,12", "failed", "number-absent"],
    ["spaced digit grouping is not punctuation", { type: "number", value: 12, unit: "USD" }, "$12, 500.00", "failed", "number-absent"],
    ["signed dollar with spacing", { type: "number", value: -17.5, unit: "USD" }, "-$ 17.50", "completed", "dollar-usd"],
    ["positive amount cannot match signed dollar", { type: "number", value: 17.5, unit: "USD" }, "-$ 17.50", "failed", "number-absent"],
    ["different number and missing unit", { type: "number", value: 1234 }, "$1,234.50", "failed", "number-absent"],
    ["exact string", { type: "string", value: "Violet Agency" }, "Violet Agency", "completed"],
    ["line break", { type: "string", value: "Violet Agency" }, "Violet\r\n Agency", "completed", "line-breaks"],
    ["curly quotes", { type: "string", value: "Agency's \"notice\"" }, "Agency’s “notice”", "completed", "curly-quotes"],
    ["typographic dash", { type: "string", value: "Notice - North" }, "Notice – North", "completed", "dashes"],
    ["case", { type: "string", value: "Violet Agency" }, "VIOLET AGENCY", "completed", "case"],
    ["OCR substitution", { type: "string", value: "Violet Agency" }, "Vi0let Agency", "failed", "literal-not-found"]
  ] as const)("preserves literal grounding for %s", async (_label, value, quote, state, reason?) => {
    const additional = { index: 7, text: "USD is the reporting currency.", locator: { kind: "text", block: 2, start: 0, end: 30 } };
    const fact = { kind: "fact", predicate: value.type === "number" ? "amount" : "description",
      subjectMentionId: "actor", value, citations: [{ passageIndex: 0, quote },
        { passageIndex: 7, quote: "USD" }, { passageIndex: 7, quote: additional.text }] };
    const cited = { ...entity, value: { type: "string", value: "Case file" }, citations: [{ passageIndex: 0, quote: "Case file" }] };
    const f = await fixture({ passage: `Case file. ${quote}`, additionalPassages: [additional], content: JSON.stringify({ proposals: [cited, fact] }) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection: { ...selection, passageIndexes: [0, 7] }, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const result = await f.service.run(preview.invocationId, actor);
    const diagnostic = { code: "value-not-grounded", field: "value", proposalIndex: 1,
      grounding: { reason, passageIndexes: [0, 7] } };
    if (state === "failed") {
      expect(result.state).toBe("completed");
      expect(result.failureDiagnostic).toBeUndefined();
      const stored = await f.service.output(preview.invocationId, actor) as { output: { proposals: { kind: string; predicate: string }[]; quarantined: unknown[] } };
      expect(stored.output.proposals.some(proposal => proposal.kind === "entity")).toBe(true);
      expect(stored.output.proposals.some(proposal => proposal.predicate === fact.predicate && proposal.kind === "fact")).toBe(false);
      expect(stored.output.quarantined).toContainEqual(diagnostic);
    } else {
      expect(result.state).toBe("completed");
      expect(result.failureDiagnostic).toBeUndefined();
      expect(result.appliedGroundingNormalizations).toEqual(reason ? [reason] : undefined);
    }
  });

  it("keeps legacy grounding diagnostics readable and rejects unbounded detail", () => {
    const legacy = { code: "value-not-grounded", field: "value", proposalIndex: 0 };
    const grounding = { reason: "number-absent", passageIndexes: [0] };
    expect(documentProcessingFailureDiagnosticSchema.parse(legacy)).toEqual(legacy);
    for (const detail of [{ ...grounding, quote: "untrusted" }, { ...grounding, reason: "untrusted" },
      { ...grounding, passageIndexes: Array.from({ length: 25 }, (_, index) => index) }, { ...grounding, passageIndexes: [-1] }]) {
      expect(documentProcessingFailureDiagnosticSchema.safeParse({ ...legacy, grounding: detail }).success).toBe(false);
    }
    expect(documentProcessingFailureDiagnosticSchema.safeParse({ code: "output-schema", grounding }).success).toBe(false);
  });

  it.each([
    ["Cost: $100", "$100", "completed"],
    ["Cost: $12, 500.00", "$12", "failed"],
    ["Cost: $100 all-in", "$100", "failed"],
    ["Cost: $100 ALL", "$100", "failed"],
    ["Cost: $100\nCAD drawings", "$100", "completed"],
    ["CAD drawings\nCost: $100", "$100", "completed"],
    ["CAD\n$100", "$100", "completed"],
    ["Cost: $100 CADmium", "$100", "completed"],
    ["Cost: USD $100", "$100", "completed"],
    ["Cost: CAD $100", "$100", "failed"],
    ["Cost: Cad $100", "$100", "failed"],
    ["Cost: $100 cad", "$100", "failed"],
    ["Cost: CAD -$100", "-$100", "failed"],
    ["Cost: C$100", "$100", "failed"],
    ["Cost: A$100", "$100", "failed"],
    ["Cost: $100 CAD", "$100", "failed"],
    ["Cost: CAD $100 or $100", "$100", "failed"],
    ["Cost:\nCAD $100", "Cost: CAD $100", "failed"],
    ["Cost: -$100", "$100", "failed"]
  ])("checks currency around a citation in %s", async (source, quote, state) => {
    const fact = { kind: "fact", predicate: "amount", subjectMentionId: "actor",
      value: { type: "number", value: quote === "$12" ? 12 : quote.startsWith("-") ? -100 : 100, unit: "USD" }, citations: [{ passageIndex: 0, quote }] };
    const f = await fixture({ passage: `Violet Agency. ${source}`, content: JSON.stringify({ proposals: [entity, fact] }) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const job = await f.service.run(preview.invocationId, actor);
    expect(job.state).toBe("completed");
    if (state === "failed") {
      const stored = await f.service.output(preview.invocationId, actor) as { output: { proposals: { predicate: string }[]; quarantined?: unknown[] } };
      expect(stored.output.proposals.some(proposal => proposal.predicate === "amount")).toBe(false);
      expect(stored.output.quarantined?.length).toBeGreaterThan(0);
    }
  });

  it("snapshots schema and resolves trusted grounded proposals without accepting them", async () => {
    const f = await fixture({ passage: "Violet Agency paid 250 in 2024.", content: JSON.stringify({ proposals: [entity, { kind: "fact", predicate: "amount", subjectMentionId: "actor", value: { type: "number", value: 250 }, citations: [{ passageIndex: 0, quote: "paid 250" }] }] }) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    expect(preview.manifest).toMatchObject({ operation: "knowledge-extraction.v1", promptVersion: "knowledge-extraction-prompt.v4", schemaSnapshot: { schemaId: "investigation.v1" }, maxOutputTokens: 32768 });
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    expect(await f.service.output(preview.invocationId, actor)).toMatchObject({ schemaVersion: "knowledge-extraction.v1", output: { proposals: [
      { workspaceId: "workspace_synthetic", value: { value: "Violet Agency" }, evidence: [{ sourceContentHash: `sha256:${"a".repeat(64)}`, quote: "Violet Agency", locator: { kind: "text" } }], provenance: { kind: "provider", invocationId: preview.invocationId } },
      { value: { type: "number", value: 250 } }
    ] } });
    expect(JSON.parse(f.requestBody()).messages[0].content).toContain("known predicates");
    expect((await f.ledger.readAll()).some(event => event.type === "knowledge.reviewed")).toBe(false);
  });
  it.each([
    { ...entity, citations: [{ passageIndex: 0, quote: "fabricated" }] },
    { ...entity, value: { type: "number", value: 250 } },
    { ...entity, workspaceId: "forged" },
    { kind: "relationship", predicate: "paid", subjectMentionId: "missing", value: { type: "entity", mentionId: "missing" }, citations: entity.citations }
  ])("rejects forged citations, known-type mismatch, trusted fields and unresolved endpoints", async (proposal) => {
    const f = await fixture({ passage: "Violet Agency paid 250 in 2024.", content: JSON.stringify({ proposals: [proposal] }) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed", reason: "invalid-output" });
    await expect(f.service.output(preview.invocationId, actor)).rejects.toThrow();
  });
});

describe("pinned Mistral extraction with synthetic responses", () => {
  it.skipIf(process.platform === "win32")("retains a rejected answer only under its exact approval and current authority", async () => {
    const content = '{"proposals":[],"unexpected":"<script>untrusted model text</script>"}';
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-small-2603" });
    const fetch = vi.fn(async () => Response.json({
      model: "mistral-small-2603", usage: { prompt_tokens: 100, completion_tokens: 40 },
      choices: [{ finish_reason: "stop", message: { content } }]
    }));
    vi.stubGlobal("fetch", fetch);
    cleanup.push(async () => vi.unstubAllGlobals());
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    const preview = await f.service.preview({ ...input, retainRejectedOutput: true }, actor);
    expect(preview.manifest).toMatchObject({ retainRejectedOutput: true });
    expect(fetch).not.toHaveBeenCalled();
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/explicitly approved/);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const put = vi.spyOn(f.dependencies.derivativeStore, "put");
    const result = await f.service.run(preview.invocationId, actor);
    expect(result).toMatchObject({ state: "failed", failureDiagnostic: { code: "output-schema" }, rejectedOutputHash: expect.stringMatching(/^sha256:/) });
    expect(result).not.toHaveProperty("outputHash");
    expect(put.mock.calls[0]?.[1]).toEqual({ private: true });
    expect((await stat((await put.mock.results[0]!.value).path)).mode & 0o777).toBe(0o600);
    const events = await f.ledger.readAll();
    expect(events.filter(e => e.type === "document.processing.previewed" || e.type === "document.processing.approved")
      .map(e => e.payload)).toEqual([expect.objectContaining({ retainRejectedOutput: true }), expect.objectContaining({ retainRejectedOutput: true })]);
    expect(JSON.stringify(events)).not.toContain("untrusted model text");
    f.reopenLedger();
    const reopened = createDocumentProcessingService(f.dependencies);
    await expect(reopened.output(preview.invocationId, actor)).rejects.toThrow(/Validated output is unavailable/);
    await expect(reopened.rejectedOutput(preview.invocationId, { ...actor, id: "actor_other_human" })).rejects.toThrow();
    const request = { url: `/api/document-processing/jobs/${preview.invocationId}/rejected-output`, method: "GET", headers: {} };
    const response = await handleDocumentProcessingHttpRoute(request, reopened, actor);
    expect(response).toMatchObject({ status: 200, headers: { "cache-control": "no-store" }, body: JSON.stringify({ text: content }) });
    await expect(reopened.preview({ ...input, retryOf: preview.invocationId, retainRejectedOutput: false }, actor)).rejects.toThrow(/keep the original/);
    expect((await reopened.preview({ ...input, retryOf: preview.invocationId }, actor)).manifest).toMatchObject({ retainRejectedOutput: true });
    f.revoke();
    expect((await handleDocumentProcessingHttpRoute(request, reopened, actor)).status).toBe(409);
  });

  it.skipIf(process.platform === "win32").each([
    ["an escaped credential", '{"proposals":[],"unexpected":"synthetic-only-\\u0076alue"}'],
    ["an escaped credential in an overwritten JSON field", '{"proposals":[],"unexpected":"synthetic-only-\\u0076alue","unexpected":"safe"}']
  ])("does not retain %s despite opt-in", async (_name, content) => {
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-small-2603" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      model: "mistral-small-2603", usage: { prompt_tokens: 100, completion_tokens: 40 },
      choices: [{ finish_reason: "stop", message: { content } }]
    })));
    cleanup.push(async () => vi.unstubAllGlobals());
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1, retainRejectedOutput: true }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const put = vi.spyOn(f.dependencies.derivativeStore, "put");
    const result = await f.service.run(preview.invocationId, actor);
    expect(result).toMatchObject({ state: "failed", failureDiagnostic: { code: "output-schema" } });
    expect(result).not.toHaveProperty("rejectedOutputHash");
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    ["provider-truncated", { finish_reason: "length" }, '{"proposals":[]}', {}, {}],
    ["provider-finish-reason", { finish_reason: "tool_calls" }, '{"proposals":[]}', {}, {}],
    ["provider-envelope", {}, '{"proposals":[]}', { choices: [] }, {}],
    ["provider-model", {}, '{"proposals":[]}', { model: "synthetic-wrong-model" }, {}],
    ["provider-usage", {}, '{"proposals":[]}', { usage: { prompt_tokens: -1 } }, {}],
    ["approved-token-limit", {}, '{"proposals":[]}', { usage: { prompt_tokens: 100, completion_tokens: 32769 } }, {}],
    ["output-json", {}, "{synthetic-untrusted-text", {}, {}],
    ["output-schema", {}, '{"proposals":[{"synthetic-untrusted-text":true}]}', {}, { proposalIndex: 0, field: "kind", schemaIssue: "invalid_value" }],
    ["output-schema", {}, '{"proposals":[],"synthetic-untrusted-text":true}', {}, { schemaIssue: "unrecognized_keys" }],
    ["citation-not-selected", {}, '{"proposals":[{"kind":"entity","mentionId":"agency","entityType":"agency","predicate":"name","value":{"type":"string","value":"synthetic-untrusted-text"},"citations":[{"passageIndex":1,"quote":"synthetic-untrusted-text"}]}]}', {}, { proposalIndex: 0, field: "citations" }],
    ["value-not-grounded", {}, '{"proposals":[{"kind":"entity","mentionId":"agency","entityType":"agency","predicate":"name","value":{"type":"string","value":"synthetic-untrusted-text"},"citations":[{"passageIndex":0,"quote":"violet bridge"}]}]}', {}, { proposalIndex: 0, field: "value", grounding: { reason: "literal-not-found", passageIndexes: [0] } }]
  ] as const)("records only bounded diagnostics for %s and never retains its rejected response", async (code, choice, content, envelope, location) => {
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-small-2603" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      model: "mistral-small-2603", usage: { prompt_tokens: 100, completion_tokens: 40 },
      choices: [{ finish_reason: "stop", message: { content }, ...choice }], ...envelope
    })));
    cleanup.push(async () => vi.unstubAllGlobals());
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    expect(preview.manifest).not.toHaveProperty("retainRejectedOutput");
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const put = vi.spyOn(f.dependencies.derivativeStore, "put");
    const expected = { state: "failed", reason: "invalid-output", failureDiagnostic: { code, ...location } };
    const result = await f.service.run(preview.invocationId, actor);
    expect(result).toMatchObject(expected);
    expect(result.failureDiagnostic).toEqual(expected.failureDiagnostic);
    expect(result).not.toHaveProperty("outputHash");
    expect(result).not.toHaveProperty("rejectedOutputHash");
    expect(put).not.toHaveBeenCalled();
    expect(JSON.stringify(await f.ledger.readAll())).not.toContain("synthetic-untrusted-text");
    f.reopenLedger();
    expect(await createDocumentProcessingService(f.dependencies).get(preview.invocationId, actor)).toMatchObject(expected);
  });

  it.each([
    ["mistral-small-2603", "mistral-small-2603", 0.15, 0.60, "none"],
    ["mistral-medium-3-5", "mistral-medium-3-5", 1.50, 7.50, "none"],
    ["mistral-large-4-0", "mistral-large-4", 0.70, 2.10, "low"]
  ])("requires approval and pins the payload, terms and price for %s", async (model, returnedModel, inputUsdPerMillion, outputUsdPerMillion, reasoning_effort) => {
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: model });
    const fetch = vi.fn(async () => Response.json({ model: returnedModel,
      choices: [{ finish_reason: "stop", message: { content: [{ type: "thinking", thinking: [] }, { type: "text", text: '{"proposals":[{"kind":"entity","predicate":"name","mentionId":"bridge","entityType":"agency","value":{"type":"string","value":"violet bridge"},"citations":[{"passageIndex":0,"quote":"violet bridge"}]}]}' }] } }],
      usage: { prompt_tokens: 100, completion_tokens: 40 } }));
    vi.stubGlobal("fetch", fetch);
    cleanup.push(async () => vi.unstubAllGlobals());
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    const preview = await f.service.preview(input, actor);
    expect(preview.manifest).toMatchObject({ provider: "mistral-chat.v1", destination: {
      endpoint: "https://api.mistral.ai/v1/chat/completions", model, inputUsdPerMillion, outputUsdPerMillion,
      mistral: { processingLocation: expect.stringContaining("no processing-location commitment"), retention: expect.stringContaining("30 rolling days") }
    } });
    expect(preview.manifest).toMatchObject({ maxOutputTokens: 32768, maxResponseBytes: 1048576, timeoutMs: 2000 });
    expect(preview.manifest).not.toHaveProperty("reasoningEffort");
    expect(preview.manifestHash).toBe(`sha256:${createHash("sha256").update(JSON.stringify(preview.manifest)).digest("hex")}`);
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const receipts = await f.ledger.readStream(`document_processing_${preview.invocationId}`);
    expect(receipts).toHaveLength(2);
    for (const { payload } of receipts) {
      expect(payload).not.toHaveProperty("reasoningEffort");
      expect(payload).toMatchObject({ maxOutputTokens: 32768 });
    }
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed", usage: { inputTokens: 100, outputTokens: 40 } });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.mistral.ai/v1/chat/completions", expect.objectContaining({
      redirect: "error", method: "POST", body: expect.any(String)
    }));
    const [, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toMatchObject({ model, max_tokens: 32768, response_format: { type: "json_schema", json_schema: { name: "knowledge_extraction", strict: true } }, reasoning_effort,
      messages: [{ role: "system", content: preview.manifest.systemPrompt }, { role: "user", content: preview.manifest.inputText }] });
  });

  it.each([
    { model: "mistral-small-latest" },
    { usage: undefined },
    { usage: { prompt_tokens: 100, completion_tokens: 32769 } },
    { choices: [{ finish_reason: "length", message: { content: '{"proposals":[]}' } }] }
  ])("fails closed on invalid model identity, usage, or incomplete output", async (responseOverride) => {
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-small-2603" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ model: "mistral-small-2603",
      usage: { prompt_tokens: 100, completion_tokens: 40 },
      choices: [{ finish_reason: "stop", message: { content: '{"proposals":[]}' } }], ...responseOverride })));
    cleanup.push(async () => vi.unstubAllGlobals());
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed", reason: "invalid-output" });
  });

  it.each([
    ["mistral-small-2603", "low"],
    ["mistral-medium-3-5", "medium"],
    ["mistral-large-4-0", "none"]
  ] as const)("binds high reasoning and the expanded cap to the approved %s request and retry", async (model, unsupported) => {
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: model });
    const fetch = vi.fn(async (_url: string, _request: RequestInit) => Response.json({ model,
      usage: { prompt_tokens: 100, completion_tokens: 32768 },
      choices: [{ finish_reason: "length", message: { content: '{"proposals":[]}' } }]
    }));
    vi.stubGlobal("fetch", fetch);
    cleanup.push(async () => vi.unstubAllGlobals());
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    await expect(f.service.preview({ ...input, reasoningEffort: unsupported }, actor)).rejects.toThrow("does not support this reasoning effort");
    await expect(f.service.preview({ ...input, maxOutputTokens: 32769 }, actor)).rejects.toThrow();
    const preview = await f.service.preview({ ...input, reasoningEffort: "high", maxOutputTokens: 32768 }, actor);
    const binding = { reasoningEffort: "high", maxOutputTokens: 32768 };
    expect(preview.manifest).toMatchObject({ ...binding, destination: { mistral: { reasoningEffort: "high" } } });
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
    expect(fetch).not.toHaveBeenCalled();
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    const [previewed, approved] = await f.ledger.readStream(`document_processing_${preview.invocationId}`);
    for (const event of [previewed, approved]) expect(event?.payload).toMatchObject(binding);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({
      state: "failed", failureDiagnostic: { code: "provider-truncated" }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body))).toMatchObject({ model, max_tokens: 32768, reasoning_effort: "high" });
    f.reopenLedger();
    const service = createDocumentProcessingService(f.dependencies);
    const retryInput = { ...input, retryOf: preview.invocationId };
    await expect(service.preview({ ...retryInput, reasoningEffort: model === "mistral-large-4-0" ? "medium" : "none" }, actor)).rejects.toThrow(/retry.*reasoning effort/i);
    await expect(service.preview({ ...retryInput, maxOutputTokens: 2048 }, actor)).rejects.toThrow(/retry.*output cap/i);
    const retry = await service.preview(retryInput, actor);
    expect(retry.manifest).toMatchObject(binding);
    expect(retry.manifestHash).not.toBe(preview.manifestHash);
    await expect(service.run(retry.invocationId, actor)).rejects.toThrow(/queued/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects Mistral-only options for other providers and mismatched settings on approval replay", async () => {
    const f = await fixture();
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    await expect(f.service.preview({ ...input, reasoningEffort: "high" }, actor)).rejects.toThrow(/only supported for Mistral/);
    const capped = await f.service.preview({ ...input, maxOutputTokens: 32768 }, actor);
    expect("maxOutputTokens" in capped.manifest && capped.manifest.maxOutputTokens).toBe(32768);
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-large-4-0" });
    const preview = await f.service.preview({ ...input, reasoningEffort: "medium", maxOutputTokens: 32768 }, actor);
    const streamId = `document_processing_${preview.invocationId}`;
    const [record] = await f.ledger.readStream(streamId);
    await f.ledger.append({ streamId, type: "document.processing.approved", version: 1, context: record!.context,
      payload: { invocationId: preview.invocationId, manifestHash: preview.manifestHash, approvedBy: actor.id,
        promptVersion: "knowledge-extraction-prompt.v2", promptHash: preview.manifest.promptHash!,
        reasoningEffort: "medium", maxOutputTokens: 4096 }
    }, { expectedNextSequence: 2 });
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
    expect(f.requestCount()).toBe(0);
  });

  it("refuses aliases, a changed destination, an insufficient budget and revoked source authority before any transfer", async () => {
    const f = await fixture();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    cleanup.push(async () => vi.unstubAllGlobals());
    const profile = { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: "mistral-small-latest" };
    Object.assign(f.env, profile);
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    await expect(f.service.preview(input, actor)).rejects.toThrow("supported extraction model");
    f.env.CESTUS_DOCUMENT_PROVIDER_MODEL = "mistral-small-2603";
    await expect(f.service.preview({ ...input, operation: "document-summary.v1" }, actor)).rejects.toThrow("knowledge extraction only");
    await expect(f.service.preview({ ...input, budgetUsd: 0.00001 }, actor)).rejects.toThrow("monetary cap");
    const preview = await f.service.preview(input, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    f.env.CESTUS_DOCUMENT_PROVIDER_MODEL = "mistral-large-4-0";
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow("destination changed");
    f.env.CESTUS_DOCUMENT_PROVIDER_MODEL = "mistral-small-2603";
    f.revoke();
    await expect(f.service.run(preview.invocationId, actor)).rejects.toThrow("Denied");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["mistral-5-nano", "mistral-5-0-nano", 0.105, 0.30],
    ["mistral-5-flash", "mistral-5-0-flash", 0.21, 0.60]
  ] as const)("pins %s pricing, alias response ids, and max reasoning without falling back", async (model, alias, inputUsdPerMillion, outputUsdPerMillion) => {
    const f = await fixture();
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: model });
    const visible = '{"proposals":[{"kind":"entity","predicate":"name","mentionId":"bridge","entityType":"agency","value":{"type":"string","value":"violet bridge"},"citations":[{"passageIndex":0,"quote":"violet bridge"}]}]}';
    const fetch = vi.fn(async () => Response.json({
      model: alias,
      choices: [{ finish_reason: "stop", message: { content: [
        { type: "thinking", thinking: [{ type: "text", text: "PRIVATE_THINKING_SHOULD_NOT_LEAK" }] },
        { type: "text", text: visible }
      ] } }],
      usage: { prompt_tokens: 100, completion_tokens: 40 }
    }));
    vi.stubGlobal("fetch", fetch);
    cleanup.push(async () => vi.unstubAllGlobals());
    const input = { operation: "knowledge-extraction.v1", selection, budgetUsd: 1 } as const;
    await expect(f.service.preview({ ...input, reasoningEffort: "none" }, actor)).rejects.toThrow("does not support this reasoning effort");
    await expect(f.service.preview({ ...input, reasoningEffort: "medium" }, actor)).rejects.toThrow("does not support this reasoning effort");
    const preview = await f.service.preview({ ...input, reasoningEffort: "max", maxOutputTokens: 32768 }, actor);
    expect(preview.manifest).toMatchObject({
      reasoningEffort: "max",
      destination: {
        endpoint: "https://api.mistral.ai/v1/chat/completions", model, inputUsdPerMillion, outputUsdPerMillion,
        mistral: { reasoningEffort: "max", responseModelIds: [model, alias], pricingUrl: "https://docs.mistral.ai/inference/pricing" }
      }
    });
    expect(await f.service.readiness()).toMatchObject({ ready: true, mistralReasoningEfforts: ["low", "high", "max"] });
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed", usage: { inputTokens: 100, outputTokens: 40 } });
    const [, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request.body))).toMatchObject({ model, reasoning_effort: "max", max_tokens: 32768 });
    const stored = JSON.stringify(await f.service.output(preview.invocationId, actor));
    expect(stored).toContain("violet bridge");
    expect(stored).not.toContain("PRIVATE_THINKING_SHOULD_NOT_LEAK");
    expect(JSON.stringify(await f.ledger.readAll())).not.toContain("PRIVATE_THINKING_SHOULD_NOT_LEAK");
  });

  it.each(["mistral-5-nano", "mistral-5-flash"] as const)("refuses %s aliases as the selected extraction model", async (alias) => {
    const f = await fixture();
    Object.assign(f.env, {
      CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral",
      CESTUS_DOCUMENT_PROVIDER_MODEL: alias === "mistral-5-nano" ? "mistral-5-0-nano" : "mistral-5-0-flash"
    });
    await expect(f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor))
      .rejects.toThrow("supported extraction model");
    await expect(f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor))
      .rejects.toThrow("No fallback is permitted");
  });

  it.each([
    ["mistral-5-nano", "low", 300000],
    ["mistral-5-nano", "high", 600000],
    ["mistral-5-nano", "max", 600000],
    ["mistral-5-flash", "low", 300000],
    ["mistral-5-flash", "high", 600000],
    ["mistral-5-flash", "max", 600000],
    ["mistral-small-2603", "none", 300000],
    ["mistral-small-2603", "high", 600000],
    ["mistral-large-4-0", "low", 300000],
    ["mistral-large-4-0", "high", 600000]
  ] as const)("uses a finite timeout of %s reasoning %s as %s ms", async (model, reasoningEffort, timeoutMs) => {
    const f = await fixture({ providerTimeout: true });
    Object.assign(f.env, { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "mistral", CESTUS_DOCUMENT_PROVIDER_MODEL: model });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1, reasoningEffort, maxOutputTokens: 32768 }, actor);
    expect(preview.manifest.timeoutMs).toBe(timeoutMs);
    expect(Number.isFinite(preview.manifest.timeoutMs)).toBe(true);
  });
});


it("preserves partial coverage, all four proposal kinds and explicitly unknown vocabulary", async () => {
  const passage = "Violet Agency paid Azure Ltd 250 USD in 2024-03. The payment was provisional.";
  const citations = [{ passageIndex: 0, quote: passage }];
  const proposals = [
    { kind: "entity", predicate: "name", mentionId: "payer", entityType: "agency", value: { type: "string", value: "Violet Agency" }, citations },
    { kind: "entity", predicate: "name", mentionId: "payee", entityType: "organization", value: { type: "string", value: "Azure Ltd" }, citations },
    { kind: "relationship", predicate: "paid", subjectMentionId: "payer", value: { type: "entity", mentionId: "payee" }, citations },
    { kind: "occurrence", predicate: "payment", occurrenceId: "payment1", value: { type: "string", value: "payment" }, participants: [{ role: "payer", mentionId: "payer" }, { role: "payee", mentionId: "payee" }], attributes: [{ predicate: "amount", value: { type: "number", value: 250, unit: "USD" } }], occurredTime: { start: "2024-03", uncertain: true }, citations },
    { kind: "fact", predicate: "unreviewed_status", subjectMentionId: "payer", value: { type: "string", value: "provisional" }, citations }
  ];
  const coverage = { status: "partial" as const, pages: [{ page: 1, status: "text-extracted" as const }, { page: 2, status: "unextracted" as const }] };
  const f = await fixture({ passage, coverage, content: JSON.stringify({ proposals }) });
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  expect(JSON.parse(preview.manifest.inputText)).toMatchObject({ pdfCoverage: coverage, sourceHash: `sha256:${"a".repeat(64)}` });
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
  const output = await f.service.output(preview.invocationId, actor) as { output: { proposals: { mentionId?: string; value: { mentionId?: string }; evidence: unknown[]; occurredTime?: unknown; predicate: string }[] } };
  expect(output.output.proposals[2]!.value.mentionId).toBe(output.output.proposals[1]!.mentionId);
  expect(output.output.proposals[3]).toMatchObject({ occurredTime: { start: "2024-03", uncertain: true }, evidence: [{ pdfCoverage: coverage }] });
  expect(output.output.proposals[4]!.predicate).toBe("unreviewed_status");
  expect(JSON.stringify(await f.ledger.readAll())).not.toContain("knowledge.reviewed");
  f.reopenLedger();
  expect(await createDocumentProcessingService(f.dependencies).output(preview.invocationId, actor)).toEqual(output);
});

it.each([
  { value: { type: "number", value: 25 }, quote: "paid 250" },
  { value: { type: "string", value: "Invented Agency" }, quote: "Violet Agency" },
  { value: { type: "date", value: "2025-03" }, quote: "2024-03" }
])("does not present an ungrounded source value as validated output", async ({ value, quote }) => {
  const entity = { kind: "entity", predicate: "name", mentionId: "actor", entityType: "agency", value: { type: "string", value: "Violet Agency" }, citations: [{ passageIndex: 0, quote: "Violet Agency" }] };
  const fact = { kind: "fact", predicate: value.type === "number" ? "amount" : value.type === "date" ? "date" : "description", subjectMentionId: "actor", value, citations: [{ passageIndex: 0, quote }] };
  const f = await fixture({ passage: "Violet Agency paid 250 in 2024-03.", content: JSON.stringify({ proposals: [entity, fact] }) });
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  const result = await f.service.run(preview.invocationId, actor);
  expect(result.state).toBe("completed");
  const output = await f.service.output(preview.invocationId, actor) as { output: { proposals: { value: { value?: unknown } }[]; quarantined: unknown[] } };
  expect(output.output.proposals.some(proposal => proposal.value.value === value.value)).toBe(false);
  expect(output.output.quarantined.length).toBeGreaterThan(0);
});

it("passes changed source names, amounts and dates through to distinct provider proposals", async () => {
  const outputs: unknown[] = [];
  for (const [name, amount, date] of [["Violet Agency", 250, "2024-03"], ["Amber Agency", 900, "2025"]] as const) {
    const passage = `${name} paid ${amount} in ${date}.`;
    const citations = [{ passageIndex: 0, quote: passage }];
    const f = await fixture({ passage, content: JSON.stringify({ proposals: [
      { kind: "entity", predicate: "name", mentionId: "payer", entityType: "agency", value: { type: "string", value: name }, citations },
      { kind: "fact", predicate: "amount", subjectMentionId: "payer", value: { type: "number", value: amount }, citations },
      { kind: "fact", predicate: "date", subjectMentionId: "payer", value: { type: "date", value: date }, citations }
    ] }) });
    const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
    await f.service.approve({ manifestHash: preview.manifestHash }, actor);
    expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
    const result = await f.service.output(preview.invocationId, actor) as { output: { proposals: { value: { value: unknown } }[] } };
    expect(result.output.proposals.map(proposal => proposal.value.value)).toEqual([name, amount, date]);
    expect(JSON.parse(JSON.parse(f.requestBody()).messages[1].content).passages[0].text).toBe(passage);
    outputs.push(result);
  }
  expect(outputs[0]).not.toEqual(outputs[1]);
});

async function recordExtendedVocabulary(f: Awaited<ReturnType<typeof fixture>>, extraPredicates: typeof investigationVocabulary.predicates = []) {
  const schema = { ...structuredClone(investigationVocabulary), schemaId: "investigation.test-extension", entityTypes: [...investigationVocabulary.entityTypes, "vessel"], predicates: [...investigationVocabulary.predicates, { name: "registered_on", kind: "fact" as const, valueType: "date" as const, fromTypes: ["vessel"], toTypes: [] }, ...extraPredicates] };
  await f.ledger.append({ streamId: "knowledge_workspace", type: "knowledge.schema.recorded", version: 2, payload: schema, context: { actor, occurredAt: "2026-09-05T00:00:00Z", correlationId: "reviewed_extension", coreVersion: "0.1.0", packVersions: {} } });
  return schema;
}

it("snapshots the reviewed active vocabulary for extraction and keeps schema meaning across restart", async () => {
  const citations = [{ passageIndex: 0, quote: "Violet vessel registered 2026-09-05." }];
  const f = await fixture({ passage: citations[0]!.quote, content: JSON.stringify({ proposals: [
    { kind: "entity", predicate: "name", mentionId: "ship", entityType: "vessel", value: { type: "string", value: "Violet vessel" }, citations },
    { kind: "fact", predicate: "registered_on", subjectMentionId: "ship", value: { type: "date", value: "2026-09-05" }, citations }
  ] }) });
  const schema = await recordExtendedVocabulary(f);
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  expect(preview.manifest.schemaSnapshot).toEqual(schema);
  expect(preview.manifest.systemPrompt).toContain('"vessel"');
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
  const output = await f.service.output(preview.invocationId, actor);
  expect(output).toMatchObject({ schemaSnapshot: schema, output: { proposals: [{ schemaId: schema.schemaId }, { schemaId: schema.schemaId }] } });
  f.reopenLedger();
  expect(await createDocumentProcessingService(f.dependencies).output(preview.invocationId, actor)).toEqual(output);
});

it.each(["approval", "transfer"])("rejects a stale vocabulary at %s without transferring evidence", async (gate) => {
  const f = await fixture();
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  if (gate === "transfer") await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  await recordExtendedVocabulary(f);
  await expect(gate === "approval" ? f.service.approve({ manifestHash: preview.manifestHash }, actor) : f.service.run(preview.invocationId, actor)).rejects.toThrow(/schema|vocabulary/i);
  expect(f.requestCount()).toBe(0);
});

it("rejects a schema revision that changes at the final transport gate", async () => {
  const f = await fixture();
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  const resolve = f.dependencies.resolveSelection;
  let changed = false;
  f.dependencies.resolveSelection = async () => {
    if (!changed && (await f.ledger.readAll()).some(e => e.type === "document.processing.state.changed" && e.payload.state === "running")) { changed = true; await recordExtendedVocabulary(f); }
    return resolve();
  };
  expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "failed", reason: "selection-or-authority-changed" });
  expect(f.requestCount()).toBe(0);
});

it("preserves explicit written-date normalization in facts, occurrence/publication qualifiers and replay", async () => {
  const passage = "Violet Agency payment on September 5, 2026. Published September 2026.";
  const citations = [{ passageIndex: 0, quote: passage }];
  const day = { method: "written-date.v1", sourceExpression: "September 5, 2026", citationIndex: 0 };
  const month = { method: "written-date.v1", sourceExpression: "September 2026", citationIndex: 0 };
  const f = await fixture({ passage, coverage: { status: "unknown" }, content: JSON.stringify({ proposals: [
    { kind: "entity", predicate: "name", mentionId: "agency", entityType: "agency", value: { type: "string", value: "Violet Agency" }, citations },
    { kind: "fact", predicate: "date", subjectMentionId: "agency", value: { type: "date", value: "2026-09-05", normalization: day }, citations },
    { kind: "occurrence", predicate: "payment", occurrenceId: "payment", value: { type: "string", value: "payment" }, participants: [{ role: "payer", mentionId: "agency" }], occurredTime: { start: "2026-09-05", startNormalization: day, uncertain: false }, publicationTime: { start: "2026-09", startNormalization: month, uncertain: false }, citations }
  ] }) });
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  expect(await f.service.run(preview.invocationId, actor)).toMatchObject({ state: "completed" });
  const output = await f.service.output(preview.invocationId, actor);
  expect(output).toMatchObject({ output: { proposals: [{}, { value: { type: "date", value: "2026-09-05", normalization: day }, evidence: [{ quote: passage, pdfCoverage: { status: "unknown" } }] }, { occurredTime: { start: "2026-09-05", startNormalization: day }, publicationTime: { start: "2026-09", startNormalization: month } }] } });
  f.reopenLedger();
  expect(await createDocumentProcessingService(f.dependencies).output(preview.invocationId, actor)).toEqual(output);
});

it.each([
  { expression: "September 5, 2026", date: "2026-09-06", index: 0 },
  { expression: "September 5, 2026", date: "2026-09-05", index: 1 },
  { expression: "09/05/2026", date: "2026-09-05", index: 0 },
  { expression: "next Friday", date: "2026-09-05", index: 0 },
  { expression: "February 30, 2026", date: "2026-02-30", index: 0 },
  { expression: "September 5", date: "2026-09-05", index: 0 }
])("rejects unsupported or falsely cited provider normalization $expression -> $date index $index", async ({ expression, date, index }) => {
  const passage = `Violet Agency payment ${expression}. Unrelated year 2026.`;
  const citations = [{ passageIndex: 0, quote: passage }];
  const f = await fixture({ passage, content: JSON.stringify({ proposals: [
    { kind: "entity", predicate: "name", mentionId: "agency", entityType: "agency", value: { type: "string", value: "Violet Agency" }, citations },
    { kind: "fact", predicate: "date", subjectMentionId: "agency", value: { type: "date", value: date, normalization: { method: "written-date.v1", sourceExpression: expression, citationIndex: index } }, citations }
  ] }) });
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  expect((await f.service.run(preview.invocationId, actor)).state).toBe("completed");
  const output = await f.service.output(preview.invocationId, actor) as { output: { proposals: { predicate: string }[]; quarantined: unknown[] } };
  expect(output.output.proposals.some(proposal => proposal.predicate === "date")).toBe(false);
  expect(output.output.quarantined.length).toBeGreaterThan(0);
});

it.each(["value kind", "endpoint type"])("validates an additive predicate's %s using its manifest schema", async (invalid) => {
  const passage = "Violet vessel registered 2026-09-05.";
  const citations = [{ passageIndex: 0, quote: passage }];
  const f = await fixture({ passage, content: JSON.stringify({ proposals: [
    { kind: "entity", predicate: "name", mentionId: "ship", entityType: invalid === "endpoint type" ? "agency" : "vessel", value: { type: "string", value: "Violet vessel" }, citations },
    { kind: "fact", predicate: "registered_on", subjectMentionId: "ship", value: { type: invalid === "value kind" ? "string" : "date", value: "2026-09-05" }, citations }
  ] }) });
  await recordExtendedVocabulary(f);
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  expect((await f.service.run(preview.invocationId, actor)).state).toBe("completed");
  const output = await f.service.output(preview.invocationId, actor) as { output: { proposals: { predicate: string }[]; quarantined: unknown[] } };
  expect(output.output.proposals.some(proposal => proposal.predicate === "registered_on")).toBe(false);
  expect(output.output.quarantined.length).toBeGreaterThan(0);
});

it.each(["entity type", "participant type", "subject-scoped attribute", "non-fact attribute", "valid"])("validates entity, participant and attribute vocabulary constraints: %s", async (invalid) => {
  const passage = "Violet vessel voyage 2026-09-05.";
  const citations = [{ passageIndex: 0, quote: passage }];
  const entity = { kind: "entity", predicate: invalid === "entity type" || invalid === "valid" ? "vessel_name" : "name", mentionId: "ship", entityType: invalid === "entity type" || invalid === "participant type" ? "agency" : "vessel", value: { type: "string", value: "Violet vessel" }, citations };
  const occurrence = { kind: "occurrence", predicate: "voyage", occurrenceId: "trip", value: { type: "string", value: "voyage" }, participants: [{ role: "vessel", mentionId: "ship" }], citations,
    ...(invalid === "subject-scoped attribute" ? { attributes: [{ predicate: "registered_on", value: { type: "date", value: "2026-09-05" } }] } : {}),
    ...(invalid === "non-fact attribute" ? { attributes: [{ predicate: "name", value: { type: "string", value: "Violet vessel" } }] } : {}) };
  const f = await fixture({ passage, content: JSON.stringify({ proposals: [entity, occurrence] }) });
  await recordExtendedVocabulary(f, [
    { name: "vessel_name", kind: "entity", valueType: "string", fromTypes: ["vessel"], toTypes: [] },
    { name: "voyage", kind: "occurrence", valueType: "string", fromTypes: ["vessel"], toTypes: [] }
  ]);
  const preview = await f.service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  await f.service.approve({ manifestHash: preview.manifestHash }, actor);
  const result = await f.service.run(preview.invocationId, actor);
  if (invalid === "valid") expect(result.state).toBe("completed");
  else if (result.state === "failed") expect(result.reason).toBe("invalid-output");
  else {
    const output = await f.service.output(preview.invocationId, actor) as { output: { proposals: { kind: string; predicate: string; entityType?: string }[]; quarantined: unknown[] } };
    expect(output.output.quarantined.length).toBeGreaterThan(0);
    expect(output.output.proposals.some(proposal => invalid === "entity type" ? proposal.predicate === "vessel_name" && proposal.entityType === "agency" : proposal.kind === "occurrence")).toBe(false);
  }
});

function subscriptionSnapshot(overrides: Partial<CodexSubscriptionSnapshot> = {}): CodexSubscriptionSnapshot {
  return { transport: "codex-chatgpt.v1", model: "gpt-6-astra", cliVersion: "0.153.4", modelCatalogHash: "sha256:catalog",
    binaryHash: "qualified", mandatoryTools: [], authentication: "chatgpt", usageBasis: "ChatGPT subscription; quota applies; no API USD estimate", maxInvocations: 1, ...overrides };
}

it("uses an explicit subscription invocation cap without API pricing or automatic API fallback", async () => {
  const f = await fixture();
  const snapshot = subscriptionSnapshot();
  let calls = 0;
  const subscriptionProvider = { prepare: async () => snapshot, invoke: async (input: { beforeTransfer: () => void | Promise<void> }) => {
    await input.beforeTransfer(); calls++;
    return { model: "gpt-6-astra", outputText: JSON.stringify({ summary: "The violet bridge was closed.", citations: [{ passageIndex: 0, quote: "violet bridge" }] }), usage: { inputUnits: 100, outputUnits: 12 } };
  } };
  const service = createDocumentProcessingService({ ...f.dependencies, env: { ...f.env, CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "codex-chatgpt" }, subscriptionProvider });
  await expect(service.preview({ selection, operation: "knowledge-extraction.v1", subscriptionInvocations: 1 }, actor)).rejects.toThrow(/strict JSON Schema/);
  const preview = await service.preview({ selection, subscriptionInvocations: 1 }, actor);
  expect(preview.manifest.provider).toBe("codex-chatgpt.v1");
  expect(preview.manifest).not.toHaveProperty("budgetUsd");
  expect(preview.manifest).not.toHaveProperty("maximumEstimatedUsd");
  expect(preview.manifest).not.toHaveProperty("maxOutputTokens");
  expect(preview.manifest.destination).toEqual(snapshot);
  await expect(service.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
  expect(calls).toBe(0);
  await service.approve({ manifestHash: preview.manifestHash }, actor);
  expect((await service.run(preview.invocationId, actor)).state).toBe("completed");
  expect(calls).toBe(1); expect(f.requestCount()).toBe(0);
  await expect(service.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
  const reopened = createDocumentProcessingService({ ...f.dependencies, env: {} });
  expect((await reopened.previewDetails(preview.invocationId, actor)).manifest).toEqual(preview.manifest);
  expect(await reopened.output(preview.invocationId, actor)).toMatchObject({ provider: "codex-chatgpt.v1", model: "gpt-6-astra", proposalState: "unreviewed" });
});

it("blocks stale subscription profiles and changed governance before sending passages", async () => {
  const f = await fixture(); let calls = 0; let profile = "qualified";
  const subscriptionProvider = {
    prepare: async () => subscriptionSnapshot({ binaryHash: profile }),
    invoke: async (input: { beforeTransfer: () => void | Promise<void> }) => { f.change(); await input.beforeTransfer(); calls++; return { model: "gpt-6-astra", outputText: '{"proposals":[]}', usage: { inputUnits: 1, outputUnits: 1 } }; }
  };
  const service = createDocumentProcessingService({ ...f.dependencies, env: { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "codex-chatgpt" }, subscriptionProvider });
  const preview = await service.preview({ selection, subscriptionInvocations: 1 }, actor);
  profile = "changed";
  await expect(service.approve({ manifestHash: preview.manifestHash }, actor)).rejects.toThrow(/changed/);
  profile = "qualified";
  await service.approve({ manifestHash: preview.manifestHash }, actor);
  expect((await service.run(preview.invocationId, actor)).state).toBe("failed");
  expect(calls).toBe(0); expect(f.requestCount()).toBe(0);
});

it("keeps subscription unavailability explicit even when API credentials are configured", async () => {
  const f = await fixture();
  const subscriptionProvider = { prepare: async () => { throw new Error("GPT-6 Astra is unavailable for this Codex account; no fallback model was used."); }, invoke: async () => { throw new Error("must not run"); } };
  const service = createDocumentProcessingService({ ...f.dependencies, env: { ...f.env, CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "codex-chatgpt" }, subscriptionProvider });
  expect(await service.readiness()).toMatchObject({ ready: false, message: expect.stringContaining("GPT-6 Astra is unavailable") });
  await expect(service.preview({ selection, subscriptionInvocations: 1 }, actor)).rejects.toThrow(/unavailable/);
  expect(f.requestCount()).toBe(0);
  expect(await f.ledger.readAll()).toHaveLength(0);
});

it("records interrupted subscription completion as uncertain and requires a new explicit quota-consuming retry", async () => {
  const f = await fixture(); let calls = 0;
  const snapshot = subscriptionSnapshot();
  const subscriptionProvider = { prepare: async () => snapshot, invoke: async (input: { beforeTransfer: () => void | Promise<void> }) => { await input.beforeTransfer(); calls++; throw new Error("connection lost"); } };
  const service = createDocumentProcessingService({ ...f.dependencies, env: { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "codex-chatgpt" }, subscriptionProvider });
  const preview = await service.preview({ selection, subscriptionInvocations: 1 }, actor);
  await service.approve({ manifestHash: preview.manifestHash }, actor);
  expect((await service.run(preview.invocationId, actor)).state).toBe("uncertain");
  const restarted = createDocumentProcessingService({ ...f.dependencies, env: { CESTUS_DOCUMENT_PROVIDER_TRANSPORT: "codex-chatgpt" }, subscriptionProvider });
  await restarted.recoverInterrupted();
  await expect(restarted.run(preview.invocationId, actor)).rejects.toThrow(/queued/);
  const retry = await restarted.preview({ selection, subscriptionInvocations: 1, retryOf: preview.invocationId }, actor);
  expect(retry.warning).toContain("subscription quota"); expect(calls).toBe(1);
  await expect(restarted.run(retry.invocationId, actor)).rejects.toThrow(/queued/);
  expect(f.requestCount()).toBe(0);
});

// Comparison uses the same durable approval/job path, never an alternate provider.
describe("cross-case approval boundary", () => {
  it("refuses a comparison without the exact subscription transport", async () => {
    const f = await fixture();
    await expect(f.service.previewComparison({ caseIds: ["case_a", "case_b"], question: "Find patterns across cases" }, actor)).rejects.toThrow(/subscription|comparison/i);
    expect(f.requestCount()).toBe(0);
  });
});

async function comparisonFixture() {
  const f = await fixture();
  const resolved = await f.dependencies.resolveSelection();
  let revoked = false, revision = "initial", transmitted = 0;
  let result: unknown = {answer:"Insufficient evidence to infer coordination.",citations:[{passageIndex:0,quote:"violet bridge"}],unresolvedQuestions:["Are origins independent?"],findings:[]};
  const citation = {workspaceId:"workspace_synthetic",evidenceId:selection.evidenceId,extractionId:selection.extractionId,sourceContentHash:resolved.sourceHash,extractionContentHash:resolved.extractionHash,provenanceEventIds:["evt_source","evt_extraction"],locator:{kind:"text" as const,block:1,start:0,end:100},quote:"The violet bridge was closed in March.",passageIndex:0};
  const context = () => ({version:"case-comparison.v1",fingerprint:revision,
    scope:{selection:"all",comparedCaseIds:["case_a","case_b"],unexaminedEligibleCaseIds:[],uniquePassageCount:2,limits:{cases:12,assertions:100,uniquePassages:24,passageTextBytes:32768,candidates:100},coverageLimits:["Synthetic boundary fixture"]},
    cases:["case_a","case_b"].map(caseId=>({caseId,title:caseId,assertionIds:[],entityIds:[],relationshipAssertionIds:[],occurrenceAssertionIds:[]})),assertions:[],entities:[],candidates:[],
    passages:[{index:0,citation,lineage:null,duplicateGroup:"one"},{index:1,citation:{...citation,evidenceId:"ev_second"},lineage:null,duplicateGroup:"two"}]
  }) as CaseComparisonContext;
  const dependencies = {...f.dependencies,env:{CESTUS_DOCUMENT_PROVIDER_TRANSPORT:"codex-chatgpt"},
    resolveComparison:async()=>context(),
    resolveSelection:async(s:typeof selection)=>{if(revoked&&s.evidenceId==="ev_second")throw new Error("Denied second source");return {...resolved,evidenceId:s.evidenceId,passages:s.passageIndexes.map(index=>({...resolved.passages[0]!,index}))};},
    subscriptionProvider:{prepare:async()=>subscriptionSnapshot(),invoke:async(input:{beforeTransfer:()=>void|Promise<void>})=>{await input.beforeTransfer();transmitted++;return{model:"gpt-6-astra",outputText:JSON.stringify(result),usage:{inputUnits:100,outputUnits:40}}}}
  };
  return {...f,service:createDocumentProcessingService(dependencies),dependencies,change:()=>{revision="corrected";},revokeSecond:()=>{revoked=true;},transmitted:()=>transmitted,setResult:(r:unknown)=>{result=r;}};
}
it("binds comparisons to all source authority, correction revisions and exact approvals through replay",async()=>{
  const f=await comparisonFixture();
  const p=await f.service.previewComparison({question:"Find patterns across cases"},actor);
  expect(p.manifest.operation).toBe("case-comparison.v1");
  expect(p.manifest.comparison!.resolvedSelections).toHaveLength(2);
  expect(p.manifest.inputText).toContain("case_b");
  await expect(f.service.run(p.invocationId,actor)).rejects.toThrow(/queued/);
  await f.service.approve({manifestHash:p.manifestHash},actor);
  f.change();await expect(f.service.run(p.invocationId,actor)).rejects.toThrow(/changed/);expect(f.transmitted()).toBe(0);
  const rerun=await f.service.previewComparison({question:"Find patterns across cases"},actor);
  await f.service.approve({manifestHash:rerun.manifestHash},actor);
  expect((await f.service.run(rerun.invocationId,actor)).state).toBe("completed");
  expect(await f.service.output(rerun.invocationId,actor)).toMatchObject({stale:false,model:"gpt-6-astra"});
  const reopened=createDocumentProcessingService(f.dependencies);
  expect(await reopened.output(rerun.invocationId,actor)).toMatchObject({stale:false});
  f.revokeSecond();expect(await reopened.list(actor)).toEqual([]);
  await expect(reopened.previewDetails(rerun.invocationId,actor)).rejects.toThrow(/Denied/);
  await expect(reopened.output(rerun.invocationId,actor)).rejects.toThrow(/Denied/);
  expect(f.transmitted()).toBe(1);expect(f.requestCount()).toBe(0);
});
it("rejects comparison citations outside approved passages without publishing a result",async()=>{
  const f=await comparisonFixture();f.setResult({answer:"Unsupported claim",citations:[{passageIndex:8,quote:"excluded secret"}],unresolvedQuestions:[],findings:[]});
  const p=await f.service.previewComparison({question:"Find patterns across cases"},actor);await f.service.approve({manifestHash:p.manifestHash},actor);
  expect((await f.service.run(p.invocationId,actor)).state).toBe("failed");await expect(f.service.output(p.invocationId,actor)).rejects.toThrow();
});

it("reports a timeout before submission without claiming that evidence authority changed", async () => {
 const f=await fixture({timeout:10});
 const service=createDocumentProcessingService({...f.dependencies,env:{CESTUS_DOCUMENT_PROVIDER_TRANSPORT:"codex-chatgpt"},subscriptionProvider:{prepare:async()=>subscriptionSnapshot(),invoke:async()=>new Promise(()=>{})}});
 const preview=await service.preview({selection,subscriptionInvocations:1},actor);
 await service.approve({manifestHash:preview.manifestHash},actor);
 expect(await service.run(preview.invocationId,actor)).toMatchObject({state:"failed",reason:"timeout-before-submission"});
 expect(f.requestCount()).toBe(0);
});

it("plans one approved corpus large enough for 2621 passages without raising the transfer window", async () => {
  const f = await fixture();
  const passages = Array.from({ length: 2621 }, (_, index) => ({ index, text: `Row ${index}`, locator: { kind: "text" as const, block: 1, start: 0, end: 8 } }));
  const document = {
    evidenceId: selection.evidenceId, extractionId: selection.extractionId,
    sourceHash: `sha256:${"a".repeat(64)}` as const, extractionHash: `sha256:${"b".repeat(64)}` as const,
    provenanceEventIds: ["evt_source", "evt_extraction"], policyRevision: "policy_revision_1", classification: "public_safe" as const,
    classificationEventId: "evt_classification", reviewEventId: "evt_review", passages
  };
  const service = createDocumentProcessingService({
    ...f.dependencies,
    resolveSelection: async (requested) => ({ ...document, passages: requested.passageIndexes.map(index => document.passages[index]!) }),
    resolveCorpus: async () => document,
    resolveExportableEntityContext: async () => [{ label: "Ada Morales", entityType: "person", authorityHash: "synthetic-review" }]
  });
  const preview = await service.previewCorpus({ evidenceId: selection.evidenceId, extractionId: selection.extractionId, budgetUsd: 40 }, actor);
  expect(preview.manifest.windows?.length).toBeGreaterThan(100);
  expect(preview.manifest.windows?.every(window => window.selection.passageIndexes.length <= 24 && Buffer.byteLength(window.inputText) <= 32768)).toBe(true);
  expect(preview.manifest.systemPrompt).toContain("Ada Morales");
  expect(preview.manifest.promptVersion).toBe("knowledge-extraction-prompt.v4");
  expect("maxOutputTokens" in preview.manifest && preview.manifest.maxOutputTokens).toBe(32768);
});

it("charges repeated workbook locator bytes to the approved corpus windows", async () => {
  const f = await fixture();
  const base = await f.dependencies.resolveSelection(selection);
  const passages = Array.from({ length: 24 }, (_, index) => ({
    index, text: `Row ${index}`, locator: {
      kind: "spreadsheet-row", headers: Array.from({ length: 20 }, (_, column) => `Column ${column} ${"h".repeat(60)}`),
      cells: Array.from({ length: 20 }, () => "v".repeat(30))
    }
  }));
  const service = createDocumentProcessingService({
    ...f.dependencies,
    resolveSelection: async requested => ({ ...base, passages: requested.passageIndexes.map(index => passages[index]!) }),
    resolveCorpus: async () => ({ ...base, passages })
  });
  const preview = await service.previewCorpus({ evidenceId: selection.evidenceId, extractionId: selection.extractionId, budgetUsd: 40 }, actor);
  const windows = preview.manifest.windows!;
  expect(windows.length).toBeGreaterThan(1);
  expect(windows.flatMap(window => window.selection.passageIndexes)).toEqual(passages.map(passage => passage.index));
  expect(windows.every(window => Buffer.byteLength(JSON.stringify(window.resolved.passages)) <= 32768)).toBe(true);
});

it("does not dispatch approved context when an accepted entity is no longer export eligible", async () => {
  const f = await fixture();
  let eligible = true;
  const service = createDocumentProcessingService({
    ...f.dependencies,
    resolveExportableEntityContext: async () => eligible ? [{ label: "Synthetic Agency", entityType: "agency", authorityHash: "synthetic-review" }] : []
  });
  const preview = await service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  expect(preview.manifest.systemPrompt).toContain("Synthetic Agency");
  await service.approve({ manifestHash: preview.manifestHash }, actor);
  eligible = false;
  await expect(service.run(preview.invocationId, actor)).rejects.toThrow(/entity context/i);
  expect(f.requestCount()).toBe(0);
});

it("bounds exportable entity context by UTF-8 bytes and count", async () => {
  const f = await fixture();
  const service = createDocumentProcessingService({
    ...f.dependencies,
    resolveExportableEntityContext: async () => [
      { label: "界".repeat(1400), entityType: "agency", authorityHash: "0" },
      ...Array.from({ length: 51 }, (_, index) => ({ label: `Agency ${index}`, entityType: "agency", authorityHash: String(index + 1) }))
    ]
  });
  const preview = await service.preview({ operation: "knowledge-extraction.v1", selection, budgetUsd: 1 }, actor);
  expect(preview.manifest.acceptedEntities).toHaveLength(50);
  expect(preview.manifest.systemPrompt).not.toContain("界");
  expect(preview.manifest.systemPrompt).not.toContain("Agency 50");
});
