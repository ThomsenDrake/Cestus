import { createHash } from "node:crypto";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import {
  extractionArtifactSchema,
  mistralOcrEndpoint,
  mistralOcrModel,
  mistralOcrParserIdentity
} from "../../ontology/src/extraction-contracts.js";
import type { AppendableKnowledgeEvent, KnowledgeEvent, KnowledgeEventOf } from "../../ontology/src/contracts.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { extractionFailureMessages } from "./extraction.js";
import type { WorkspaceBlobStore } from "./mount-contract.js";
import { hasOcrRejectionAfter, mistralOcrParseJobId, mistralOcrVersionedResumeJobId } from "./ocr-approval.js";
import {
  assessOcrAdmission,
  composeMistralOcrArtifact,
  createPopplerPdfPageRenderer,
  imageBytesMatch,
  mistralOcrLimits,
  MistralOcrResponseError,
  pagesInWindow,
  validateMistralOcrPageImageResponse,
  validateMistralOcrResponse,
  valueContainsSecret,
  windowIdFor,
  type CreatePdfPageRenderer,
  type MistralOcrCall,
  type MistralOcrTransport,
  type OcrTransportMode,
  type OcrWindowPlan,
  type PdfPageRenderer,
  type RenderedPdfPageImage,
  type ValidatedOcrWindow
} from "./mistral-ocr.js";
import { LocalParseService } from "./parser.js";
import { latestParseEngine, type ParseEngineEvent } from "./parse-engine.js";
import { buildIngestionProjection, type IngestionParseJobSummary } from "./projection.js";

const parserActor = { id: "actor_local_parser", kind: "system" as const, label: "Local Parser" };
type HumanActor = { readonly id: string; readonly kind: "human"; readonly label: string };
type ContentHash = `sha256:${string}`;

export interface MistralOcrJobDependencies {
  readonly ledger: EventLedger;
  readonly blobStore: WorkspaceBlobStore;
  readonly derivativeStore: WorkspaceBlobStore;
  readonly human: HumanActor;
  readonly transport: MistralOcrTransport;
  readonly countPdfPages: (content: Buffer) => Promise<number>;
  readonly createPdfPageRenderer?: CreatePdfPageRenderer;
  readonly now?: () => string;
}

export interface ApproveMistralOcrInput {
  readonly evidenceId: string;
  readonly contentHash: string;
  readonly approvedBy: string;
  readonly regionRetention: string;
}

export interface MistralOcrPlan {
  readonly byteCount: number;
  readonly pageCount: number;
  readonly callCount: number;
  readonly windows: readonly OcrWindowPlan[];
  readonly repeatedTransferBytes: number | null;
  readonly maxImageTransferBytes?: number;
  readonly transportMode: OcrTransportMode;
}

export type MistralOcrRefusal = "approval" | "blocked" | "limit" | "invalid-pdf" | "timeout" | "unavailable" | "unconfigured" | "storage" | "invalid" | "uncertain";

export async function approveMistralOcr(dependencies: MistralOcrJobDependencies, input: ApproveMistralOcrInput): Promise<
  | { readonly ok: true; readonly event: KnowledgeEventOf<"ingestion.ocr.approved">; readonly plan: MistralOcrPlan }
  | { readonly ok: false; readonly error: MistralOcrRefusal }
> {
  if (dependencies.human.kind !== "human" || input.approvedBy !== dependencies.human.id) return { ok: false, error: "approval" };
  const located = await locateEvidence(dependencies, input.evidenceId, input.contentHash);
  if (!located.ok) return located;
  const admission = await admit(dependencies, located.content, located.evidence.mediaType);
  if (!admission.ok) return admission;
  const plan = planFor(located.content.length, admission.pageCount, admission.windows, admission.transportMode);
  const payload = {
    evidenceId: input.evidenceId,
    contentHash: located.evidence.contentHash,
    approvedBy: input.approvedBy,
    approvedAt: (dependencies.now ?? (() => new Date().toISOString()))(),
    endpoint: mistralOcrEndpoint,
    modelAlias: mistralOcrModel,
    regionRetention: input.regionRetention,
    mediaType: admission.mediaType,
    byteCount: plan.byteCount,
    pageCount: plan.pageCount,
    callCount: plan.callCount,
    windows: plan.windows.map((window) => ({ firstPage: window.firstPage, lastPage: window.lastPage }))
  };
  const streamId = `ingestion_ocr_${input.evidenceId}`;
  const existing = await dependencies.ledger.readStream(streamId);
  const match = existing.findLast((event): event is KnowledgeEventOf<"ingestion.ocr.approved"> =>
    event.type === "ingestion.ocr.approved" && sameApproval(event.payload, payload));
  if (match !== undefined && !hasOcrRejectionAfter(await dependencies.ledger.readAll(), match)) {
    return { ok: true, event: match, plan };
  }
  try {
    const appended = await dependencies.ledger.append({
      type: "ingestion.ocr.approved",
      version: 1,
      streamId,
      context: contextFor(dependencies, `corr_ocr_${input.evidenceId}`),
      payload
    } as AppendableKnowledgeEvent<"ingestion.ocr.approved">, { expectedNextSequence: existing.length + 1 });
    if (appended.type !== "ingestion.ocr.approved") return { ok: false, error: "blocked" };
    return { ok: true, event: appended, plan };
  } catch {
    return { ok: false, error: "blocked" };
  }
}

export async function runApprovedMistralOcr(dependencies: MistralOcrJobDependencies, input: {
  readonly evidenceId: string;
  readonly approvalEventId: string;
  readonly acknowledgedCallCount: number;
  readonly workspaceApproval?: ParseEngineEvent;
}): Promise<
  | { readonly ok: true; readonly job: IngestionParseJobSummary; readonly networkCalls: number; readonly eventIds: readonly string[] }
  | { readonly ok: false; readonly error: MistralOcrRefusal }
> {
  if (dependencies.human.kind !== "human") return { ok: false, error: "approval" };
  const perFile = input.workspaceApproval === undefined
    ? (await dependencies.ledger.readStream(`ingestion_ocr_${input.evidenceId}`))
      .find((event): event is KnowledgeEventOf<"ingestion.ocr.approved"> => event.type === "ingestion.ocr.approved" && event.id === input.approvalEventId)
    : undefined;
  if (input.workspaceApproval === undefined && (perFile === undefined || perFile.payload.evidenceId !== input.evidenceId || perFile.context.actor.kind !== "human" || perFile.payload.approvedBy !== perFile.context.actor.id)) {
    return { ok: false, error: "approval" };
  }
  const contentHash = input.workspaceApproval === undefined ? perFile!.payload.contentHash : (await dependencies.ledger.readAll()).find((event): event is KnowledgeEventOf<"evidence.ingested"> => event.type === "evidence.ingested" && event.payload.evidenceId === input.evidenceId)?.payload.contentHash;
  if (contentHash === undefined) return { ok: false, error: "blocked" };
  const located = await locateEvidence(dependencies, input.evidenceId, contentHash);
  if (!located.ok) return located;
  if (governanceBlocks(await dependencies.ledger.readAll(), input.evidenceId)) return { ok: false, error: "blocked" };
  const admission = await admit(dependencies, located.content, located.evidence.mediaType);
  if (!admission.ok) return admission;
  if (!imageBytesMatch(admission.mediaType, located.content)) return { ok: false, error: "blocked" };
  const plan = planFor(located.content.length, admission.pageCount, admission.windows, admission.transportMode);
  if (input.workspaceApproval === undefined) {
    if (perFile === undefined || admission.mediaType !== perFile.payload.mediaType) return { ok: false, error: "blocked" };
    if (
      input.acknowledgedCallCount !== perFile.payload.callCount ||
      perFile.payload.endpoint !== mistralOcrEndpoint ||
      perFile.payload.regionRetention.trim().length === 0 ||
      perFile.payload.byteCount !== plan.byteCount ||
      perFile.payload.pageCount !== plan.pageCount ||
      perFile.payload.callCount !== plan.callCount ||
      JSON.stringify(perFile.payload.windows) !== JSON.stringify(plan.windows)
    ) return { ok: false, error: "blocked" };
  } else if (
    input.workspaceApproval.payload.endpoint !== mistralOcrEndpoint ||
    input.workspaceApproval.payload.regionRetention === undefined ||
    input.workspaceApproval.payload.regionRetention.trim().length === 0
  ) return { ok: false, error: "approval" };

  const approvalId = input.workspaceApproval?.id ?? perFile!.id;
  const baseParseJobId = mistralOcrParseJobId(input.evidenceId, approvalId);
  const initialProjection = buildIngestionProjection(await dependencies.ledger.readAll());
  const baseJob = initialProjection.parseJobs.get(baseParseJobId);
  if (baseJob?.state === "failed" && baseJob.retryable === false) return { ok: false, error: "invalid" };
  if (baseJob?.state === "succeeded") return { ok: true, job: baseJob, networkCalls: 0, eventIds: [] };
  const useVersionedSuccessor =
    baseJob !== undefined &&
    baseJob.parser.name === mistralOcrParserIdentity.name &&
    baseJob.parser.version !== mistralOcrParserIdentity.version;
  const parseJobId = useVersionedSuccessor
    ? mistralOcrVersionedResumeJobId(baseParseJobId, mistralOcrParserIdentity.version)
    : baseParseJobId;
  const parserInput = {
    parseJobId,
    sourceCollectionId: located.link.sourceCollectionId,
    importBatchId: located.link.importBatchId,
    evidenceId: input.evidenceId,
    parser: { ...mistralOcrParserIdentity }
  };
  const parser = new LocalParseService({ ledger: dependencies.ledger, derivativeStore: dependencies.derivativeStore, actor: parserActor });
  const current = useVersionedSuccessor ? initialProjection.parseJobs.get(parseJobId) : baseJob;
  if (current?.state === "failed" && current.retryable === false) return { ok: false, error: "invalid" };
  if (current?.state === "succeeded") return { ok: true, job: current, networkCalls: 0, eventIds: [] };
  if ((input.workspaceApproval ?? perFile)?.payload.modelAlias !== mistralOcrModel) return { ok: false, error: "blocked" };
  const windows = plan.windows.map((window) => ({ window, windowId: windowIdFor(window), pages: pagesInWindow(window) }));
  const preflightEvents = await dependencies.ledger.readAll();
  const prepared: Array<{ readonly windowId: string; readonly validated: ValidatedOcrWindow }> = [];
  for (const window of windows) {
    let stored: ValidatedOcrWindow | "pending" | "uncertain";
    try {
      stored = await readStoredWindowFromEvents(dependencies, preflightEvents, located.evidence.contentHash, window.windowId, window.pages, approvalId, admission.transportMode);
    } catch {
      if (current === undefined) await parser.createLocalParseJob(parserInput);
      await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrInvalid);
      return { ok: false, error: "invalid" };
    }
    if (stored === "uncertain") {
      if (current === undefined) await parser.createLocalParseJob(parserInput);
      await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrUncertain);
      return { ok: false, error: "uncertain" };
    }
    if (stored !== "pending") prepared.push({ windowId: window.windowId, validated: stored });
  }
  const hasPendingWindows = prepared.length !== windows.length;
  if (hasPendingWindows && !dependencies.transport.ready()) return { ok: false, error: "unconfigured" };
  let pageRenderer: PdfPageRenderer | undefined;
  if (hasPendingWindows && admission.transportMode === "pdf-page-images") {
    try {
      pageRenderer = await (dependencies.createPdfPageRenderer ?? createPopplerPdfPageRenderer)(located.content);
    } catch (error) {
      return { ok: false, error: mapRendererError(error) };
    }
  }
  const eventIds: string[] = [];
  let networkCalls = 0;
  const validated = [...prepared];
  try {
    if (current === undefined) eventIds.push((await parser.createLocalParseJob(parserInput)).id);
    if (current === undefined || current.state === "queued" || current.state === "failed") {
      await parser.startParseJob(parserInput);
    }
    for (const window of windows) {
      if (validated.some((item) => item.windowId === window.windowId)) continue;
      const preRenderAuth = recheckAuthorizationBeforeWindow(await dependencies.ledger.readAll(), input, perFile);
      if (preRenderAuth !== "ok") {
        await failJob(
          dependencies,
          parser,
          parserInput,
          preRenderAuth === "blocked" ? extractionFailureMessages.policy : extractionFailureMessages.ocrWorkspaceApproval,
          false
        );
        return { ok: false, error: preRenderAuth };
      }
      let call: MistralOcrCall;
      if (admission.transportMode === "pdf-page-images") {
        let rendered: RenderedPdfPageImage;
        try {
          rendered = await pageRenderer!.renderPage(window.window.firstPage);
        } catch (error) {
          const mapped = mapRendererError(error);
          await failJob(dependencies, parser, parserInput, rendererFailureMessage(mapped), mapped === "unavailable" || mapped === "timeout");
          return { ok: false, error: mapped };
        }
        if (rendered.bytes.length < 1 || rendered.bytes.length > mistralOcrLimits.maxImageBytes) {
          await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrLimit, false);
          return { ok: false, error: "limit" };
        }
        if (!imageBytesMatch(rendered.mediaType, rendered.bytes)) {
          await failJob(dependencies, parser, parserInput, extractionFailureMessages.invalidPdf, false);
          return { ok: false, error: "invalid-pdf" };
        }
        call = { mediaType: rendered.mediaType, bytes: rendered.bytes };
      } else {
        call = {
          mediaType: admission.mediaType,
          bytes: located.content,
          ...(admission.mediaType === "application/pdf" ? { pages: window.pages } : {})
        };
      }
      const preDispatchEvents = await dependencies.ledger.readAll();
      const preDispatchAuth = recheckAuthorizationBeforeWindow(preDispatchEvents, input, perFile);
      if (preDispatchAuth !== "ok") {
        await failJob(
          dependencies,
          parser,
          parserInput,
          preDispatchAuth === "blocked" ? extractionFailureMessages.policy : extractionFailureMessages.ocrWorkspaceApproval,
          false
        );
        return { ok: false, error: preDispatchAuth };
      }
      const streamId = `ingestion_ocr_window_${parseJobId}_${window.windowId}`;
      const prior = await dependencies.ledger.readStream(streamId);
      const hasNewWindowEvents = preDispatchEvents.slice(preflightEvents.length).some((event) =>
        (event.type === "ingestion.ocr.window.dispatched" || event.type === "ingestion.ocr.window.stored")
        && event.payload.contentHash === located.evidence.contentHash
        && event.payload.windowId === window.windowId);
      if (hasNewWindowEvents || prior.length > 0) {
        let currentWindowState: ValidatedOcrWindow | "pending" | "uncertain";
        try {
          currentWindowState = await readStoredWindowFromEvents(
            dependencies,
            preDispatchEvents,
            located.evidence.contentHash,
            window.windowId,
            window.pages,
            approvalId,
            admission.transportMode
          );
        } catch {
          await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrInvalid, false);
          return { ok: false, error: "invalid" };
        }
        if (currentWindowState === "uncertain") {
          if (prior.length === 0) {
            await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrUncertain, false);
          }
          return { ok: false, error: "uncertain" };
        }
        if (currentWindowState !== "pending") {
          validated.push({ windowId: window.windowId, validated: currentWindowState });
          continue;
        }
        if (prior.length > 0) {
          return { ok: false, error: "uncertain" };
        }
      }
      let dispatched: KnowledgeEvent;
      try {
        dispatched = await dependencies.ledger.append({
          type: "ingestion.ocr.window.dispatched",
          version: 1,
          streamId,
          context: contextFor(dependencies, `corr_${parseJobId}`, parserActor),
          payload: {
            evidenceId: input.evidenceId,
            contentHash: located.evidence.contentHash,
            approvalEventId: approvalId,
            parseJobId,
            windowId: window.windowId,
            invocationId: parseJobId,
            dispatchedAt: (dependencies.now ?? (() => new Date().toISOString()))()
          }
        } as AppendableKnowledgeEvent<"ingestion.ocr.window.dispatched">, { expectedNextSequence: 1 });
      } catch {
        let raced: ValidatedOcrWindow | "pending" | "uncertain";
        try {
          raced = await readStoredWindow(dependencies, located.evidence.contentHash, window.windowId, window.pages, approvalId, admission.transportMode);
        } catch {
          await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrInvalid, false);
          return { ok: false, error: "invalid" };
        }
        if (raced !== "pending" && raced !== "uncertain") {
          validated.push({ windowId: window.windowId, validated: raced });
          continue;
        }
        return { ok: false, error: "uncertain" };
      }
      eventIds.push(dispatched.id);
      networkCalls += 1;
      let raw: unknown;
      try {
        raw = await dependencies.transport.recognize(call);
      } catch {
        await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrUncertain);
        return { ok: false, error: "uncertain" };
      }
      let windowResult: ValidatedOcrWindow;
      try {
        windowResult = validateWindowResponse(raw, window.pages, admission.transportMode);
      } catch (error) {
        if (!(error instanceof MistralOcrResponseError)) throw error;
        await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrInvalid);
        return { ok: false, error: "invalid" };
      }
      const storedBytes = Buffer.from(JSON.stringify(raw), "utf8");
      const apiKey = process.env.MISTRAL_API_KEY;
      if (typeof apiKey === "string" && apiKey.length > 0 && (valueContainsSecret(raw, apiKey) || storedBytes.includes(apiKey))) {
        await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrInvalid);
        return { ok: false, error: "invalid" };
      }
      const stored = await dependencies.derivativeStore.put(storedBytes);
      const recorded = await dependencies.ledger.append({
        type: "ingestion.ocr.window.stored",
        version: 1,
        streamId,
        context: contextFor(dependencies, `corr_${parseJobId}`, parserActor, dispatched.id),
        payload: {
          evidenceId: input.evidenceId,
          contentHash: located.evidence.contentHash,
          approvalEventId: approvalId,
          parseJobId,
          windowId: window.windowId,
          invocationId: parseJobId,
          responseHash: stored.contentHash,
          concreteModel: windowResult.model,
          pagesProcessed: window.pages.length,
          storedAt: (dependencies.now ?? (() => new Date().toISOString()))()
        }
      } as AppendableKnowledgeEvent<"ingestion.ocr.window.stored">, { expectedNextSequence: 2 });
      eventIds.push(recorded.id);
      validated.push({ windowId: window.windowId, validated: windowResult });
    }
  } finally {
    if (pageRenderer !== undefined) await pageRenderer.close();
  }
  try {
    const artifact = composeMistralOcrArtifact({
      evidenceId: input.evidenceId,
      extractionId: parseJobId,
      sourceContentHash: located.evidence.contentHash,
      kind: admission.mediaType === "application/pdf" ? "pdf" : "image",
      invocationId: parseJobId,
      windows: windows.map((window) => validated.find((item) => item.windowId === window.windowId)!)
    });
    eventIds.push((await parser.completeExtraction(parserInput, artifact)).id);
  } catch {
    await failJob(dependencies, parser, parserInput, extractionFailureMessages.ocrInvalid);
    return { ok: false, error: "invalid" };
  }
  const job = buildIngestionProjection(await dependencies.ledger.readAll()).parseJobs.get(parseJobId);
  if (job === undefined) return { ok: false, error: "storage" };
  return { ok: true, job, networkCalls, eventIds };
}

async function locateEvidence(dependencies: MistralOcrJobDependencies, evidenceId: string, contentHash: string): Promise<
  | {
      readonly ok: true;
      readonly evidence: { readonly contentHash: ContentHash; readonly mediaType: string };
      readonly link: { readonly sourceCollectionId: string; readonly importBatchId: string };
      readonly content: Buffer;
    }
  | { readonly ok: false; readonly error: MistralOcrRefusal }
> {
  const events = await dependencies.ledger.readAll();
  const evidence = events.find((event): event is KnowledgeEventOf<"evidence.ingested"> => event.type === "evidence.ingested" && event.payload.evidenceId === evidenceId);
  const link = events.find((event): event is KnowledgeEventOf<"ingestion.evidence.linked"> => event.type === "ingestion.evidence.linked" && event.payload.evidenceId === evidenceId);
  if (evidence === undefined || link === undefined || evidence.payload.contentHash !== contentHash || link.payload.contentHash !== contentHash) return { ok: false, error: "blocked" };
  let content: Buffer;
  try {
    content = await dependencies.blobStore.get(evidence.payload.contentHash as ContentHash);
  } catch {
    return { ok: false, error: "storage" };
  }
  if (sha256(content) !== evidence.payload.contentHash) return { ok: false, error: "storage" };
  return {
    ok: true,
    evidence: { contentHash: evidence.payload.contentHash as ContentHash, mediaType: evidence.payload.mediaType },
    link: { sourceCollectionId: link.payload.sourceCollectionId, importBatchId: link.payload.importBatchId },
    content
  };
}

export async function runWorkspaceMistralOcr(dependencies: MistralOcrJobDependencies, input: {
  readonly workspaceId: string;
  readonly evidenceId: string;
}): Promise<
  | { readonly ok: true; readonly job: IngestionParseJobSummary; readonly networkCalls: number; readonly eventIds: readonly string[] }
  | { readonly ok: false; readonly error: MistralOcrRefusal }
> {
  const events = await dependencies.ledger.readAll();
  const engine = latestParseEngine(events, input.workspaceId);
  if (engine.mode !== "mistral-ocr" || !engine.approved || engine.event === undefined) return { ok: false, error: "approval" };
  const link = events.find((event): event is KnowledgeEventOf<"ingestion.evidence.linked"> => event.type === "ingestion.evidence.linked" && event.payload.evidenceId === input.evidenceId);
  if (link === undefined) return { ok: false, error: "blocked" };
  return runApprovedMistralOcr(dependencies, {
    evidenceId: input.evidenceId,
    approvalEventId: engine.event.id,
    acknowledgedCallCount: 1,
    workspaceApproval: engine.event
  });
}

async function admit(dependencies: MistralOcrJobDependencies, content: Buffer, mediaType: string): Promise<
  | {
      readonly ok: true;
      readonly mediaType: "application/pdf" | "image/png" | "image/jpeg" | "image/webp" | "image/tiff";
      readonly transportMode: OcrTransportMode;
      readonly pageCount: number;
      readonly windows: readonly OcrWindowPlan[];
    }
  | { readonly ok: false; readonly error: MistralOcrRefusal }
> {
  let pageCount = 1;
  if (mediaType === "application/pdf") {
    try {
      pageCount = await dependencies.countPdfPages(content);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "timeout") return { ok: false, error: "timeout" };
      if (reason === "unavailable") return { ok: false, error: "unavailable" };
      return { ok: false, error: "invalid-pdf" };
    }
  }
  const admission = assessOcrAdmission({ byteLength: content.length, pageCount, mediaType });
  if (!admission.ok) return { ok: false, error: admission.reason === "limit" ? "limit" : "blocked" };
  return { ok: true, mediaType: admission.mediaType, transportMode: admission.transportMode, pageCount, windows: admission.windows };
}

function planFor(byteCount: number, pageCount: number, windows: readonly OcrWindowPlan[], transportMode: OcrTransportMode): MistralOcrPlan {
  if (transportMode === "pdf-page-images") {
    return {
      byteCount,
      pageCount,
      callCount: windows.length,
      windows,
      repeatedTransferBytes: null,
      maxImageTransferBytes: pageCount * mistralOcrLimits.maxImageBytes,
      transportMode
    };
  }
  return { byteCount, pageCount, callCount: windows.length, windows, repeatedTransferBytes: byteCount * windows.length, transportMode };
}

function recheckAuthorizationBeforeWindow(
  events: readonly KnowledgeEvent[],
  input: { readonly evidenceId: string; readonly workspaceApproval?: ParseEngineEvent },
  perFile: KnowledgeEventOf<"ingestion.ocr.approved"> | undefined
): "ok" | "blocked" | "approval" {
  if (governanceBlocks(events, input.evidenceId)) return "blocked";
  if (input.workspaceApproval !== undefined) {
    const engine = latestParseEngine(events, input.workspaceApproval.payload.workspaceId);
    if (engine.mode !== "mistral-ocr" || !engine.approved || engine.event?.id !== input.workspaceApproval.id) {
      return "approval";
    }
    return "ok";
  }
  if (perFile !== undefined && hasOcrRejectionAfter(events, perFile)) {
    return "approval";
  }
  return "ok";
}

function validateWindowResponse(raw: unknown, pages: readonly number[], transportMode: OcrTransportMode): ValidatedOcrWindow {
  if (transportMode === "pdf-page-images") {
    if (pages.length !== 1) throw new MistralOcrResponseError("pages");
    return validateMistralOcrPageImageResponse(raw, pages[0]!);
  }
  return validateMistralOcrResponse(raw, pages);
}

function mapRendererError(error: unknown): "timeout" | "unavailable" | "limit" | "invalid-pdf" {
  const reason = error instanceof Error ? error.message : "";
  if (reason === "timeout") return "timeout";
  if (reason === "unavailable") return "unavailable";
  if (reason === "limit") return "limit";
  return "invalid-pdf";
}

function rendererFailureMessage(error: "timeout" | "unavailable" | "limit" | "invalid-pdf"): string {
  if (error === "timeout") return extractionFailureMessages.timeout;
  if (error === "unavailable") return extractionFailureMessages.unavailable;
  if (error === "limit") return extractionFailureMessages.ocrLimit;
  return extractionFailureMessages.invalidPdf;
}

function sameApproval(existing: KnowledgeEventOf<"ingestion.ocr.approved">["payload"], next: KnowledgeEventOf<"ingestion.ocr.approved">["payload"]): boolean {
  const { approvedAt: _existingAt, ...left } = existing;
  const { approvedAt: _nextAt, ...right } = next;
  return JSON.stringify(left) === JSON.stringify(right);
}

async function readStoredWindow(
  dependencies: MistralOcrJobDependencies,
  contentHash: string,
  windowId: string,
  pages: readonly number[],
  approvalId: string,
  transportMode: OcrTransportMode
): Promise<ValidatedOcrWindow | "pending" | "uncertain"> {
  return readStoredWindowFromEvents(
    dependencies,
    await dependencies.ledger.readAll(),
    contentHash,
    windowId,
    pages,
    approvalId,
    transportMode
  );
}

async function readStoredWindowFromEvents(
  dependencies: MistralOcrJobDependencies,
  events: readonly KnowledgeEvent[],
  contentHash: string,
  windowId: string,
  pages: readonly number[],
  approvalId: string,
  transportMode: OcrTransportMode
): Promise<ValidatedOcrWindow | "pending" | "uncertain"> {
  const storedIndex = events.findLastIndex((event) =>
    event.type === "ingestion.ocr.window.stored" && event.payload.contentHash === contentHash && event.payload.windowId === windowId);
  const stored = events[storedIndex];
  if (stored?.type === "ingestion.ocr.window.stored") {
    const bytes = await dependencies.derivativeStore.get(stored.payload.responseHash as ContentHash);
    try {
      if (sha256(bytes) !== stored.payload.responseHash) throw new Error("storage");
      const validated = validateWindowResponse(JSON.parse(bytes.toString("utf8")) as unknown, pages, transportMode);
      if (validated.model === mistralOcrModel) return validated;
    } catch (error) {
      const wasRejected = events.slice(storedIndex + 1).some((event) =>
        event.type === "ingestion.parse.failed" && event.payload.parseJobId === stored.payload.parseJobId && event.payload.message === extractionFailureMessages.ocrInvalid);
      if (!wasRejected) throw error;
    }
  }
  const approvalIndex = events.findIndex((event) => event.id === approvalId);
  const rejectedJobs = new Set<string>();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (index < approvalIndex && event.type === "ingestion.parse.failed" && event.payload.message === extractionFailureMessages.ocrInvalid) {
      rejectedJobs.add(event.payload.parseJobId);
    }
    if (event.type === "ingestion.ocr.window.dispatched" && event.payload.contentHash === contentHash && event.payload.windowId === windowId && !rejectedJobs.has(event.payload.parseJobId)) {
      return "uncertain";
    }
  }
  return "pending";
}

async function failJob(
  dependencies: MistralOcrJobDependencies,
  parser: LocalParseService,
  input: Parameters<LocalParseService["createLocalParseJob"]>[0],
  message: string,
  retryable = false
): Promise<IngestionParseJobSummary> {
  const existing = buildIngestionProjection(await dependencies.ledger.readAll()).parseJobs.get(input.parseJobId);
  if (existing?.state !== "failed" || existing.retryable !== false) {
    try {
      await parser.failParseJob({ ...input, message, retryable });
    } catch {
      return existing ?? (() => { throw new Error("OCR parse job was not recorded."); })();
    }
  }
  const job = buildIngestionProjection(await dependencies.ledger.readAll()).parseJobs.get(input.parseJobId);
  if (job === undefined) throw new Error("OCR parse job was not recorded.");
  return job;
}

function governanceBlocks(events: readonly KnowledgeEvent[], evidenceId: string): boolean {
  const governance = buildGovernanceProjection(events).evidenceGovernance.get(evidenceId);
  return governance?.tombstoned === true || governance?.quarantined === true;
}

function contextFor(dependencies: MistralOcrJobDependencies, correlationId: string, actor: HumanActor | typeof parserActor = dependencies.human, causationId?: string): AppendableKnowledgeEvent["context"] {
  return {
    actor,
    occurredAt: (dependencies.now ?? (() => new Date().toISOString()))(),
    ...(causationId === undefined ? {} : { causationId }),
    correlationId,
    coreVersion: "0.1.0",
    packVersions: { core: "0.1.0", ingestion: "0.1.0" }
  };
}

function sha256(content: Buffer): ContentHash {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

export function isOcrApprovalEvent(event: KnowledgeEvent): event is KnowledgeEventOf<"ingestion.ocr.approved"> {
  return event.type === "ingestion.ocr.approved";
}

export interface RecomposeMistralOcrDependencies {
  readonly ledger: EventLedger;
  readonly blobStore: WorkspaceBlobStore;
  readonly derivativeStore: WorkspaceBlobStore;
}

export type RecomposeMistralOcrFailureReason =
  | "hash-mismatch"
  | "storage"
  | "missing-window"
  | "invalid"
  | "approval";

export type RecomposeMistralOcrSkipReason =
  | "no-ocr-job"
  | "already-current"
  | "governance-blocked"
  | "approval-revoked"
  | "non-retryable-failure";

export type RecomposeMistralOcrEvidenceResult =
  | {
      readonly ok: true;
      readonly status: "recomposed";
      readonly job: IngestionParseJobSummary;
      readonly originalParseJobId: string;
      readonly windowsReused: number;
      readonly eventIds: readonly string[];
    }
  | {
      readonly ok: true;
      readonly status: "skipped";
      readonly reason: RecomposeMistralOcrSkipReason;
    }
  | {
      readonly ok: false;
      readonly reason: RecomposeMistralOcrFailureReason;
    };

export function mistralOcrRecomposeParseJobId(originalParseJobId: string, parserVersion: string): string {
  const versionToken = parserVersion.replace(/[^a-zA-Z0-9]+/g, "_");
  const digest = createHash("sha256").update(`${originalParseJobId}\n${parserVersion}`).digest("hex").slice(0, 24);
  return `parse_ocr_recompose_v${versionToken}_${digest}`;
}

function findAuthoritativeStoredWindow(
  eventsUpToCompletion: readonly KnowledgeEvent[],
  originalParseJobId: string,
  contentHash: string,
  windowId: string
): KnowledgeEventOf<"ingestion.ocr.window.stored"> | undefined {
  for (let index = eventsUpToCompletion.length - 1; index >= 0; index -= 1) {
    const event = eventsUpToCompletion[index]!;
    if (
      event.type === "ingestion.ocr.window.stored" &&
      event.payload.parseJobId === originalParseJobId &&
      event.payload.contentHash === contentHash &&
      event.payload.windowId === windowId
    ) {
      return event;
    }
  }
  for (let index = eventsUpToCompletion.length - 1; index >= 0; index -= 1) {
    const event = eventsUpToCompletion[index]!;
    if (
      event.type === "ingestion.ocr.window.stored" &&
      event.payload.contentHash === contentHash &&
      event.payload.windowId === windowId
    ) {
      return event;
    }
  }
  return undefined;
}

function findJobApprovalEvent(
  events: readonly KnowledgeEvent[],
  evidenceId: string,
  contentHash: string,
  parseJobId: string
): KnowledgeEventOf<"ingestion.ocr.approved"> | KnowledgeEventOf<"ingestion.parse-engine.configured"> | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (
      (event.type === "ingestion.ocr.approved" && event.payload.evidenceId === evidenceId && event.payload.contentHash === contentHash) ||
      (event.type === "ingestion.parse-engine.configured" && event.payload.engine === "mistral-ocr")
    ) {
      if (mistralOcrParseJobId(evidenceId, event.id) === parseJobId) {
        return event;
      }
    }
  }
  return undefined;
}

function verifyStoredWindowApproval(
  events: readonly KnowledgeEvent[],
  stored: KnowledgeEventOf<"ingestion.ocr.window.stored">,
  originalParseJobId: string,
  evidenceId: string,
  contentHash: string,
  workspaceId?: string
): "ok" | "revoked" | "invalid" {
  const approvalEvent = events.find((event) => event.id === stored.payload.approvalEventId);
  if (approvalEvent === undefined) return "invalid";
  if (approvalEvent.type === "ingestion.ocr.approved") {
    if (
      approvalEvent.payload.evidenceId !== stored.payload.evidenceId ||
      approvalEvent.payload.contentHash !== contentHash ||
      approvalEvent.payload.endpoint !== mistralOcrEndpoint ||
      approvalEvent.context.actor.kind !== "human" ||
      approvalEvent.payload.approvedBy !== approvalEvent.context.actor.id
    ) {
      return "invalid";
    }
    if (stored.payload.parseJobId === originalParseJobId && hasOcrRejectionAfter(events, approvalEvent)) {
      return "revoked";
    }
  } else if (approvalEvent.type === "ingestion.parse-engine.configured") {
    if (
      (workspaceId !== undefined && approvalEvent.payload.workspaceId !== workspaceId) ||
      approvalEvent.payload.engine !== "mistral-ocr" ||
      approvalEvent.payload.endpoint !== mistralOcrEndpoint ||
      approvalEvent.context.actor.kind !== "human" ||
      approvalEvent.payload.regionRetention === undefined ||
      approvalEvent.payload.regionRetention.trim().length === 0
    ) {
      return "invalid";
    }
  } else {
    return "invalid";
  }
  if (stored.payload.parseJobId !== originalParseJobId) {
    const jobApproval = findJobApprovalEvent(events, evidenceId, contentHash, originalParseJobId);
    if (jobApproval === undefined) return "invalid";
    if (jobApproval.type === "ingestion.ocr.approved") {
      if (
        jobApproval.payload.endpoint !== mistralOcrEndpoint ||
        jobApproval.context.actor.kind !== "human" ||
        jobApproval.payload.approvedBy !== jobApproval.context.actor.id
      ) {
        return "invalid";
      }
      if (hasOcrRejectionAfter(events, jobApproval)) return "revoked";
    } else if (
      (workspaceId !== undefined && jobApproval.payload.workspaceId !== workspaceId) ||
      jobApproval.payload.endpoint !== mistralOcrEndpoint ||
      jobApproval.context.actor.kind !== "human" ||
      jobApproval.payload.regionRetention === undefined ||
      jobApproval.payload.regionRetention.trim().length === 0
    ) {
      return "invalid";
    }
  }
  return "ok";
}

export async function recomposeMistralOcrEvidence(
  dependencies: RecomposeMistralOcrDependencies,
  input: { readonly evidenceId: string; readonly workspaceId?: string }
): Promise<RecomposeMistralOcrEvidenceResult> {
  const events = await dependencies.ledger.readAll();
  const completedEvents = events.filter(
    (event): event is KnowledgeEventOf<"ingestion.parse.completed"> =>
      event.type === "ingestion.parse.completed" &&
      event.payload.evidenceId === input.evidenceId &&
      event.payload.lane === "local" &&
      event.payload.parser.name === mistralOcrParserIdentity.name
  );
  if (completedEvents.length === 0) {
    return { ok: true, status: "skipped", reason: "no-ocr-job" };
  }
  if (governanceBlocks(events, input.evidenceId)) {
    return { ok: true, status: "skipped", reason: "governance-blocked" };
  }
  if (completedEvents.some((event) => event.payload.parser.version === mistralOcrParserIdentity.version)) {
    return { ok: true, status: "skipped", reason: "already-current" };
  }
  const projection = buildIngestionProjection(events);
  const latestCompleted = completedEvents.at(-1)!;
  const latestCompletedIndex = events.lastIndexOf(latestCompleted);
  const eventsUpToCompletion = latestCompletedIndex >= 0 ? events.slice(0, latestCompletedIndex + 1) : events;
  const originalJob = projection.parseJobs.get(latestCompleted.payload.parseJobId);
  if (originalJob === undefined || originalJob.state !== "succeeded" || originalJob.outputHash === undefined) {
    return { ok: false, reason: "storage" };
  }
  const recomposeJobId = mistralOcrRecomposeParseJobId(originalJob.parseJobId, mistralOcrParserIdentity.version);
  const existingRecompose = projection.parseJobs.get(recomposeJobId);
  if (existingRecompose?.state === "succeeded") {
    return { ok: true, status: "skipped", reason: "already-current" };
  }
  if (existingRecompose?.state === "failed" && !existingRecompose.retryable) {
    return { ok: true, status: "skipped", reason: "non-retryable-failure" };
  }
  const evidenceEvent = events.find(
    (event): event is KnowledgeEventOf<"evidence.ingested"> =>
      event.type === "evidence.ingested" && event.payload.evidenceId === input.evidenceId
  );
  if (evidenceEvent === undefined) {
    return { ok: false, reason: "storage" };
  }
  let sourceBytes: Buffer;
  try {
    sourceBytes = await dependencies.blobStore.get(evidenceEvent.payload.contentHash as ContentHash);
  } catch {
    return { ok: false, reason: "storage" };
  }
  if (sha256(sourceBytes) !== evidenceEvent.payload.contentHash || sourceBytes.length !== evidenceEvent.payload.sizeBytes) {
    return { ok: false, reason: "hash-mismatch" };
  }
  let originalArtifactBytes: Buffer;
  try {
    originalArtifactBytes = await dependencies.derivativeStore.get(originalJob.outputHash as ContentHash);
  } catch {
    return { ok: false, reason: "storage" };
  }
  if (sha256(originalArtifactBytes) !== originalJob.outputHash) {
    return { ok: false, reason: "hash-mismatch" };
  }
  let originalArtifact: ReturnType<typeof extractionArtifactSchema.parse>;
  try {
    originalArtifact = extractionArtifactSchema.parse(JSON.parse(originalArtifactBytes.toString("utf8")));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (
    originalArtifact.evidenceId !== input.evidenceId ||
    originalArtifact.sourceContentHash !== evidenceEvent.payload.contentHash ||
    originalArtifact.extractionId !== originalJob.parseJobId
  ) {
    return { ok: false, reason: "invalid" };
  }
  const pageCount = originalArtifact.pageConfidence?.length ?? originalArtifact.pdfCoverage?.pages.length;
  if (pageCount === undefined || pageCount < 1) {
    return { ok: false, reason: "invalid" };
  }
  const admission = assessOcrAdmission({
    byteLength: sourceBytes.length,
    pageCount,
    mediaType: evidenceEvent.payload.mediaType
  });
  if (!admission.ok) {
    return { ok: false, reason: "invalid" };
  }
  const expectedWindows = admission.windows.map((window) => ({
    windowId: windowIdFor(window),
    pages: pagesInWindow(window)
  }));
  const validatedWindows: Array<{ readonly windowId: string; readonly validated: ValidatedOcrWindow }> = [];
  const apiKey = process.env.MISTRAL_API_KEY;
  for (const expectedWindow of expectedWindows) {
    const storedEvent = findAuthoritativeStoredWindow(
      eventsUpToCompletion,
      originalJob.parseJobId,
      evidenceEvent.payload.contentHash,
      expectedWindow.windowId
    );
    if (storedEvent === undefined) {
      return { ok: false, reason: "missing-window" };
    }
    if (storedEvent.payload.pagesProcessed !== expectedWindow.pages.length) {
      return { ok: false, reason: "invalid" };
    }
    const approvalStatus = verifyStoredWindowApproval(
      events,
      storedEvent,
      originalJob.parseJobId,
      input.evidenceId,
      evidenceEvent.payload.contentHash,
      input.workspaceId
    );
    if (approvalStatus === "revoked") {
      return { ok: true, status: "skipped", reason: "approval-revoked" };
    }
    if (approvalStatus !== "ok") {
      return { ok: false, reason: "approval" };
    }
    let rawBytes: Buffer;
    try {
      rawBytes = await dependencies.derivativeStore.get(storedEvent.payload.responseHash as ContentHash);
    } catch {
      return { ok: false, reason: "storage" };
    }
    if (sha256(rawBytes) !== storedEvent.payload.responseHash) {
      return { ok: false, reason: "hash-mismatch" };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawBytes.toString("utf8")) as unknown;
    } catch {
      return { ok: false, reason: "invalid" };
    }
    if (typeof apiKey === "string" && apiKey.length > 0 && (rawBytes.includes(apiKey) || valueContainsSecret(raw, apiKey))) {
      return { ok: false, reason: "invalid" };
    }
    let validated: ValidatedOcrWindow;
    try {
      validated = validateWindowResponse(raw, expectedWindow.pages, admission.transportMode);
    } catch {
      return { ok: false, reason: "invalid" };
    }
    if (validated.model !== storedEvent.payload.concreteModel) {
      return { ok: false, reason: "invalid" };
    }
    validatedWindows.push({ windowId: expectedWindow.windowId, validated });
  }
  let artifact: ReturnType<typeof composeMistralOcrArtifact>;
  try {
    artifact = composeMistralOcrArtifact({
      evidenceId: input.evidenceId,
      extractionId: recomposeJobId,
      sourceContentHash: evidenceEvent.payload.contentHash,
      kind: admission.mediaType === "application/pdf" ? "pdf" : "image",
      invocationId: originalJob.parseJobId,
      windows: validatedWindows
    });
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (typeof apiKey === "string" && apiKey.length > 0 && JSON.stringify(artifact).includes(apiKey)) {
    return { ok: false, reason: "invalid" };
  }
  if (governanceBlocks(await dependencies.ledger.readAll(), input.evidenceId)) {
    return { ok: true, status: "skipped", reason: "governance-blocked" };
  }
  const parser = new LocalParseService({
    ledger: dependencies.ledger,
    derivativeStore: dependencies.derivativeStore,
    actor: parserActor
  });
  const parserInput = {
    parseJobId: recomposeJobId,
    sourceCollectionId: originalJob.sourceCollectionId,
    importBatchId: originalJob.importBatchId,
    evidenceId: input.evidenceId,
    parser: { ...mistralOcrParserIdentity }
  };
  const eventIds: string[] = [];
  try {
    if (existingRecompose === undefined) {
      eventIds.push((await parser.createLocalParseJob(parserInput)).id);
    }
    if (existingRecompose === undefined || existingRecompose.state !== "running") {
      await parser.startParseJob(parserInput);
    }
    eventIds.push((await parser.completeExtraction(parserInput, artifact)).id);
  } catch (error) {
    const latestAfterRace = buildIngestionProjection(await dependencies.ledger.readAll()).parseJobs.get(recomposeJobId);
    if (latestAfterRace?.state === "succeeded") {
      return { ok: true, status: "skipped", reason: "already-current" };
    }
    throw error;
  }
  const job = buildIngestionProjection(await dependencies.ledger.readAll()).parseJobs.get(recomposeJobId);
  if (job === undefined) {
    return { ok: false, reason: "storage" };
  }
  return {
    ok: true,
    status: "recomposed",
    job,
    originalParseJobId: originalJob.parseJobId,
    windowsReused: validatedWindows.length,
    eventIds
  };
}
