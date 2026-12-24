import { createHash } from "node:crypto";
import { buildGovernanceProjection } from "../../ontology/src/governance-projection.js";
import { extractDocument, ExtractionFailure, extractionFailureMessages, localExtractionLimits, type PdfToolRunner } from "./extraction.js";
import { isXlsxWorkbookBytes, xlsxMediaType } from "./media-type.js";
import { localExtractorIdentity, mistralOcrParserIdentity } from "../../ontology/src/extraction-contracts.js";
import {
  countPdfPagesWithPoppler,
  createMistralOcrHttpTransport,
  createPopplerPdfPageRenderer,
  isWorkspaceOcrMedia,
  type CreatePdfPageRenderer,
  type MistralOcrTransport
} from "./mistral-ocr.js";
import {
  approveMistralOcr,
  recomposeMistralOcrEvidence,
  runApprovedMistralOcr,
  runWorkspaceMistralOcr,
  type MistralOcrPlan,
  type MistralOcrRefusal,
  type RecomposeMistralOcrFailureReason
} from "./mistral-ocr-job.js";
import { configureParseEngine, latestParseEngine, type ParseEngineMode } from "./parse-engine.js";
import type { LocalPdfOcrConfig } from "./pdf-local-ocr.js";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import {
  actorRefSchema,
  type AppendableKnowledgeEvent,
  type IngestionProducer,
  type KnowledgeEventOf
} from "../../ontology/src/contracts.js";
import { IngestionImportService } from "./import-service.js";
import {
  LocalFilesystemScanner,
  normalizeLocalFilesystemSelectedFiles,
  type LocalFilesystemSelectedFile
} from "./local-filesystem.js";
import type { MountedWorkspace } from "./mount-contract.js";
import { LocalParseService } from "./parser.js";
import { ProviderParseApprovalService, type ApproveProviderBatchInput } from "./provider-adapter.js";
import {
  buildIngestionProjection,
  type IngestionDiagnosticReference,
  type IngestionOccurrenceSummary,
  type IngestionParseJobSummary,
  type IngestionProjection
} from "./projection.js";
import { buildIngestionReviewDto } from "./read-api.js";
import {
  type IngestionDiagnosticsDto,
  type IngestionHelixSyncStatus,
  type IngestionJobDto,
  type IngestionJobListDto,
  type IngestionJobResultDto,
  type IngestionSourceListDto,
  stableIngestionError,
  type IngestionImportResultDto,
  type IngestionRuntimeResult
} from "./runtime-types.js";
import { IngestionSourceRegistry } from "./source-registry.js";
import { materializeApprovedOccurrences } from "./source-materializer.js";

type ActorRef = z.infer<typeof actorRefSchema>;
type IngestionReview = ReturnType<typeof buildIngestionReviewDto>;

export interface CreateIngestionRuntimeInput {
  readonly mountedWorkspace?: MountedWorkspace | undefined;
  readonly actor: ActorRef;
  readonly providerRegistry?: Readonly<Record<string, unknown>>;
  readonly afterLedgerCommit?: (workspace: MountedWorkspace) => Promise<IngestionHelixSyncStatus>;
  readonly localExtraction?: {
    readonly maxPdfInputBytes?: number;
    readonly localOcr?: LocalPdfOcrConfig;
    readonly runPdfTool?: PdfToolRunner;
  };
  readonly mistralOcr?: {
    readonly transport?: MistralOcrTransport;
    readonly countPdfPages?: (content: Buffer) => Promise<number>;
    readonly createPdfPageRenderer?: CreatePdfPageRenderer;
    readonly now?: () => string;
  };
}

export interface RegisterSourceInput {
  readonly sourceCollectionId: string;
  readonly label: string;
  readonly rootUri: string;
  readonly sourceRoot: string;
  readonly producer?: IngestionProducer;
}

export interface UpdateSourceInput {
  readonly sourceCollectionId: string;
  readonly label: string;
  readonly rationale?: string;
}

export interface DryRunScanInput {
  readonly sourceCollectionId: string;
  readonly scanBatchId: string;
}

export interface ApproveRawImportInput {
  readonly sourceCollectionId: string;
  readonly scanBatchId: string;
  readonly importBatchId: string;
  readonly approvedBy: string;
}

export interface ImportApprovedInput {
  readonly sourceCollectionId: string;
  readonly scanBatchId: string;
  readonly importBatchId: string;
  readonly selectedFiles?: readonly LocalFilesystemSelectedFile[];
}

export interface ListIngestionJobsInput {
  readonly sourceCollectionId?: string;
}

export interface ReparseWorkbooksInput {
  readonly sourceCollectionId?: string;
  readonly evidenceId?: string;
  readonly includePdfs?: boolean;
}

export interface ListIngestionSourcesInput {}

export interface RetryIngestionJobInput {
  readonly jobId: string;
}

export type ApproveProviderParsingInput = ApproveProviderBatchInput;

export interface ApproveMistralOcrCommand {
  readonly evidenceId: string;
  readonly contentHash: string;
  readonly approvedBy: string;
  readonly regionRetention: string;
}

export interface RunMistralOcrCommand {
  readonly evidenceId: string;
  readonly approvalEventId: string;
  readonly acknowledgedCallCount: number;
}

export interface RecomposeMistralOcrInput {
  readonly sourceCollectionId?: string;
  readonly evidenceId?: string;
}

export interface ConfigureParseEngineCommand {
  readonly engine: ParseEngineMode;
  readonly approvedBy: string;
  readonly regionRetention?: string;
}

export interface IngestionDiagnosticsInput {
  readonly sourceCollectionId?: string;
}

// Serialize local extraction across HTTP runtime instances for the same mounted workspace.
// Ledger optimistic sequence checks remain the cross-process completion guard.
const extractionLocks = new Map<string, Promise<unknown>>();
async function withExtractionLock<T>(workspace: MountedWorkspace, action: () => Promise<T>): Promise<T> {
  const key = workspace.jobStateRoot;
  const previous = extractionLocks.get(key) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(action);
  extractionLocks.set(key, pending);
  try { return await pending; } finally { if (extractionLocks.get(key) === pending) extractionLocks.delete(key); }
}

export function createIngestionRuntime(input: CreateIngestionRuntimeInput) {
  async function settleWorkspaceOcrJob(workspace: MountedWorkspace, job: IngestionParseJobSummary): Promise<void> {
    const result = await runWorkspaceMistralOcr(mistralDependencies(workspace, input), { workspaceId: workspace.workspaceId, evidenceId: job.evidenceId });
    if (job.state !== "queued" && !(job.state === "failed" && job.retryable === true)) return;
    const parser = localParser(workspace);
    const parseInput = parseInputFor(job);
    if (result.ok) {
      await parser.failParseJob({ ...parseInput, message: extractionFailureMessages.ocrSupersedesLocal, retryable: false });
      return;
    }
    const retryable = result.error === "approval" || result.error === "unconfigured" || result.error === "timeout" || result.error === "unavailable";
    await parser.failParseJob({ ...parseInput, message: mistralLocalFailureMessage(result.error), retryable });
  }

  return {
    async registerSource(command: RegisterSourceInput): Promise<IngestionRuntimeResult<{
      review: IngestionReview;
      eventIds: string[];
      helixSync?: IngestionHelixSyncStatus;
    }>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }

      const registry = new IngestionSourceRegistry({
        ledger: workspace.workspace.ledger,
        actor: input.actor
      });

      try {
        const event = await registry.registerLocalSource({
          sourceCollectionId: command.sourceCollectionId,
          label: command.label,
          ...(command.producer === undefined ? {} : { producer: command.producer }),
          rootUri: command.rootUri,
          workspaceUri: `cestus-workspace://${workspace.workspace.workspaceId}`
        });
        const helixSync = await runAfterLedgerCommit(input.afterLedgerCommit, workspace.workspace);

        return {
          ok: true,
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: [event.id],
          ...(helixSync === undefined ? {} : { helixSync })
        };
      } catch {
        return runtimeInternalError("source registration");
      }
    },

    async updateSource(command: UpdateSourceInput): Promise<IngestionRuntimeResult<{
      review: IngestionReview;
      eventIds: string[];
      helixSync?: IngestionHelixSyncStatus;
    }>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }

      const existing = await sourceFor(workspace.workspace, command.sourceCollectionId);
      if (existing === undefined) {
        return sourceNotRegisteredError(command.sourceCollectionId);
      }

      const registry = new IngestionSourceRegistry({
        ledger: workspace.workspace.ledger,
        actor: input.actor
      });

      try {
        const event = await registry.updateSourceLabel({
          sourceCollectionId: command.sourceCollectionId,
          label: command.label,
          ...(command.rationale === undefined ? {} : { rationale: command.rationale })
        });
        const helixSync = await runAfterLedgerCommit(input.afterLedgerCommit, workspace.workspace);

        return {
          ok: true,
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: [event.id],
          ...(helixSync === undefined ? {} : { helixSync })
        };
      } catch {
        return runtimeInternalError("source label update");
      }
    },

    async dryRunScan(command: DryRunScanInput): Promise<IngestionRuntimeResult<{
      scanBatchId: string;
      inventoryHash: string;
      review: IngestionReview;
      eventIds: string[];
    }>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }

      const source = await sourceFor(workspace.workspace, command.sourceCollectionId);
      if (source === undefined) {
        return stableIngestionError({
          code: "INGESTION_SOURCE_NOT_REGISTERED",
          message: `Source collection ${command.sourceCollectionId} is not registered.`,
          allowedRepairActions: ["register the source collection", "retry dry-run"]
        });
      }

      const scanner = new LocalFilesystemScanner({
        ledger: workspace.workspace.ledger,
        actor: input.actor
      });
      const rootDir = rootDirFromRegisteredSource(source.rootUri);
      if (!rootDir.ok) {
        return rootDir;
      }

      try {
        const result = await scanner.scan({
          sourceCollectionId: command.sourceCollectionId,
          scanBatchId: command.scanBatchId,
          rootDir: rootDir.rootDir
        });

        return {
          ok: true,
          scanBatchId: result.scanBatchId,
          inventoryHash: result.inventoryHash,
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: await scanEventIdsFor(
            workspace.workspace,
            command.sourceCollectionId,
            command.scanBatchId
          )
        };
      } catch {
        return runtimeInternalError("dry-run");
      }
    },

    async approveRawImport(command: ApproveRawImportInput): Promise<IngestionRuntimeResult<{
      review: IngestionReview;
      eventIds: string[];
    }>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }
      const approvalActorError = configuredHumanApprovalError(input.actor, command.approvedBy, "raw-import");
      if (approvalActorError !== undefined) {
        return approvalActorError;
      }

      const importBatchError = validateImportBatchId(command.importBatchId);
      if (importBatchError !== undefined) {
        return importBatchError;
      }

      const projection = await projectionFor(workspace.workspace);
      if (!projection.sources.has(command.sourceCollectionId)) {
        return sourceNotRegisteredError(command.sourceCollectionId);
      }
      if (completedScanFor(projection, command.sourceCollectionId, command.scanBatchId) === undefined) {
        return scanRequiredError();
      }

      try {
        const service = new IngestionImportService({
          ledger: workspace.workspace.ledger,
          blobStore: workspace.workspace.blobStore,
          actor: input.actor
        });
        const event = await service.approveImport(command);

        return {
          ok: true,
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: [event.id]
        };
      } catch {
        return runtimeInternalError("raw import approval");
      }
    },

    async importApproved(command: ImportApprovedInput): Promise<IngestionRuntimeResult<IngestionImportResultDto>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }
      if (!workspace.workspace.capabilities.canWriteBlobs) {
        return workspaceNotWritableError();
      }
      const importBatchError = validateImportBatchId(command.importBatchId);
      if (importBatchError !== undefined) {
        return importBatchError;
      }
      let selectedFiles: readonly LocalFilesystemSelectedFile[] | undefined;
      try {
        const selectedInput = command.selectedFiles;
        selectedFiles = selectedInput === undefined
          ? undefined
          : normalizeLocalFilesystemSelectedFiles(selectedInput);
      } catch {
        return staleApprovedInventoryError();
      }

      const projection = await projectionFor(workspace.workspace);
      const source = projection.sources.get(command.sourceCollectionId);
      if (source === undefined) {
        return sourceNotRegisteredError(command.sourceCollectionId);
      }
      const approval = await approvalFor(workspace.workspace, command);
      if (approval === undefined) {
        return stableIngestionError({
          code: "INGESTION_IMPORT_APPROVAL_REQUIRED",
          message: "Raw import approval is required before import execution.",
          allowedRepairActions: ["approve the raw import batch", "retry import"]
        });
      }
      if (completedScanFor(projection, command.sourceCollectionId, command.scanBatchId) === undefined) {
        return scanRequiredError();
      }
      const completion = completionFor(projection, command);
      if (completion !== undefined) {
        await createLocalParseJobsForImport(workspace.workspace, command, await workspace.workspace.ledger.readAll());
        return {
          ok: true,
          importBatchId: command.importBatchId,
          totals: { ...completion.totals },
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: []
        };
      }

      const rootDir = rootDirFromRegisteredSource(source.rootUri, "import");
      if (!rootDir.ok) {
        return rootDir;
      }

      const approvedOccurrences = await occurrencesApprovedByCompletedScan(workspace.workspace, command);
      if (!approvedOccurrences.ok) {
        try {
          await appendStaleSourceDiagnostic(
            workspace.workspace,
            command,
            input.actor,
            approvedOccurrences.error.allowedRepairActions,
            approval.id
          );
        } catch {
          return runtimeInternalError("import");
        }
        return { ok: false, error: approvedOccurrences.error };
      }

      const materialized = materializeApprovedOccurrences({
        sourceRoot: rootDir.rootDir,
        sourceCollectionId: command.sourceCollectionId,
        scanBatchId: command.scanBatchId,
        importBatchId: command.importBatchId,
        occurrences: approvedOccurrences.occurrences,
        approvedSkippedArchivePaths: approvedOccurrences.approvedSkippedArchivePaths,
        ...(selectedFiles === undefined
          ? {}
          : { selectedFiles })
      });

      if (!materialized.ok) {
        try {
          await appendStaleSourceDiagnostic(
            workspace.workspace,
            command,
            input.actor,
            materialized.error.allowedRepairActions,
            approval.id
          );
        } catch {
          return runtimeInternalError("import");
        }
        return { ok: false, error: materialized.error };
      }

      const beforeEvents = await workspace.workspace.ledger.readAll();

      try {
        const service = new IngestionImportService({
          ledger: workspace.workspace.ledger,
          blobStore: workspace.workspace.blobStore,
          actor: input.actor
        });
        const result = await service.importApprovedOccurrences({
          sourceCollectionId: command.sourceCollectionId,
          scanBatchId: command.scanBatchId,
          importBatchId: command.importBatchId,
          occurrences: materialized.occurrences.map((occurrence) => ({
            occurrenceId: occurrence.occurrenceId,
            content: occurrence.content,
            sourcePath: occurrence.sourcePath,
            mediaType: occurrence.mediaType
          }))
        });
        const importedEvents = await workspace.workspace.ledger.readAll();
        await createLocalParseJobsForImport(workspace.workspace, command, importedEvents);
        const afterEvents = await workspace.workspace.ledger.readAll();
        const helixSync = await runAfterLedgerCommit(input.afterLedgerCommit, workspace.workspace);

        return {
          ok: true,
          importBatchId: command.importBatchId,
          totals: result.totals,
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: eventIdsAddedAfter(beforeEvents, afterEvents),
          ...(helixSync === undefined ? {} : { helixSync })
        };
      } catch {
        return runtimeInternalError("import");
      }
    },

    async listSources(_command: ListIngestionSourcesInput = {}): Promise<IngestionRuntimeResult<IngestionSourceListDto>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "read");
      if (!workspace.ok) {
        return workspace;
      }

      try {
        return {
          ok: true,
          sources: sourcesForProjection(await projectionFor(workspace.workspace))
        };
      } catch {
        return runtimeInternalError("sources");
      }
    },

    async readReview(command: { sourceCollectionId: string }): Promise<IngestionRuntimeResult<{ review: IngestionReview }>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "read");
      if (!workspace.ok) return workspace;
      try {
        const projection = await projectionFor(workspace.workspace);
        if (!projection.sources.has(command.sourceCollectionId)) return sourceNotRegisteredError(command.sourceCollectionId);
        return { ok: true, review: buildIngestionReviewDto(projection, command.sourceCollectionId) };
      } catch { return runtimeInternalError("sources"); }
    },

    async runParseJobs(command: ListIngestionJobsInput = {}): Promise<IngestionRuntimeResult<IngestionJobListDto & { eventIds: string[] }>> {
      const mounted = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!mounted.ok) return mounted;
      const workspace = mounted.workspace;
      if (!workspace.capabilities.canWriteDerivatives) return workspaceNotWritableError();
      return withExtractionLock(workspace, async () => {
        try {
          const before = await workspace.ledger.readAll();
          const projection = buildIngestionProjection(before);
          if (command.sourceCollectionId !== undefined && !projection.sources.has(command.sourceCollectionId)) return sourceNotRegisteredError(command.sourceCollectionId);
          const jobs = [...projection.parseJobs.values()].filter((job) => job.lane === "local" && job.parser.name === localExtractorIdentity.name && (command.sourceCollectionId === undefined || job.sourceCollectionId === command.sourceCollectionId));
          const engine = latestParseEngine(before, workspace.workspaceId);
          for (const job of jobs) {
            const mediaType = projection.evidenceById.get(job.evidenceId)?.mediaType ?? "";
            if (engine.mode === "mistral-ocr" && isWorkspaceOcrMedia(mediaType)) {
              if (input.actor.kind !== "human") return ocrRefusal("approval");
              await settleWorkspaceOcrJob(workspace, job);
              continue;
            }
            if (job.state === "running") {
              await localParser(workspace).failParseJob({ ...parseInputFor(job), message: extractionFailureMessages.interrupted, retryable: true });
            } else if (job.state === "queued") await executeLocalParse(workspace, job, input.localExtraction);
          }
          const after = await workspace.ledger.readAll();
          const helixSync = await runAfterLedgerCommit(input.afterLedgerCommit, workspace);
          return {
            ok: true as const,
            jobs: jobsForProjection(buildIngestionProjection(after), command.sourceCollectionId),
            eventIds: eventIdsAddedAfter(before, after),
            ...(helixSync === undefined ? {} : { helixSync })
          };
        } catch { return runtimeInternalError("jobs"); }
      });
    },

    async reparseWorkbooks(command: ReparseWorkbooksInput = {}): Promise<IngestionRuntimeResult<IngestionJobListDto & {
      upgradedEvidenceIds: string[];
      failedEvidenceIds: string[];
      skippedEvidenceIds: string[];
      eventIds: string[];
    }>> {
      const mounted = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!mounted.ok) return mounted;
      const workspace = mounted.workspace;
      if (!workspace.capabilities.canWriteDerivatives) return workspaceNotWritableError();
      return withExtractionLock(workspace, async () => {
        try {
          const before = await workspace.ledger.readAll();
          const projection = buildIngestionProjection(before);
          if (command.sourceCollectionId !== undefined && !projection.sources.has(command.sourceCollectionId)) {
            return sourceNotRegisteredError(command.sourceCollectionId);
          }
          const governance = buildGovernanceProjection(before);
          const linksByEvidenceId = new Map<string, { sourceCollectionId: string; importBatchId: string }>();
          for (const link of projection.evidenceLinks.values()) {
            if (command.sourceCollectionId !== undefined && link.sourceCollectionId !== command.sourceCollectionId) {
              continue;
            }
            if (!linksByEvidenceId.has(link.evidenceId)) {
              linksByEvidenceId.set(link.evidenceId, {
                sourceCollectionId: link.sourceCollectionId,
                importBatchId: link.importBatchId
              });
            }
          }
          const upgradedEvidenceIds: string[] = [];
          const failedEvidenceIds: string[] = [];
          const skippedEvidenceIds: string[] = [];
          const effectiveMaxPdfInputBytes = input.localExtraction?.maxPdfInputBytes ?? localExtractionLimits.maxPdfInputBytes;
          const parser = localParser(workspace);
          const sortedEvidence = [...projection.evidenceById.values()].sort((left, right) =>
            left.evidenceId.localeCompare(right.evidenceId)
          );
          for (const evidence of sortedEvidence) {
            if (command.evidenceId !== undefined && evidence.evidenceId !== command.evidenceId) {
              continue;
            }
            const link = linksByEvidenceId.get(evidence.evidenceId);
            if (link === undefined) continue;
            const evidenceGov = governance.evidenceGovernance.get(evidence.evidenceId);
            if (evidenceGov?.tombstoned || evidenceGov?.quarantined) {
              skippedEvidenceIds.push(evidence.evidenceId);
              continue;
            }
            let isWorkbook = evidence.mediaType === xlsxMediaType;
            if (!isWorkbook && evidence.mediaType === "application/octet-stream") {
              try {
                const bytes = await workspace.blobStore.get(evidence.contentHash as `sha256:${string}`);
                if (
                  `sha256:${createHash("sha256").update(bytes).digest("hex")}` === evidence.contentHash &&
                  isXlsxWorkbookBytes(bytes)
                ) {
                  isWorkbook = true;
                }
              } catch {
                isWorkbook = false;
              }
            }
            const isPdf = command.includePdfs === true && evidence.mediaType === "application/pdf";
            if (!isWorkbook && !isPdf) continue;
            const allEvidenceJobs = [...projection.parseJobs.values()].filter(
              (job) => job.evidenceId === evidence.evidenceId
            );
            if (isPdf) {
              const hasMistralOcrJob = allEvidenceJobs.some(
                (job) =>
                  job.lane === "provider" ||
                  job.parser.name === mistralOcrParserIdentity.name ||
                  job.message === extractionFailureMessages.ocrSupersedesLocal
              );
              if (hasMistralOcrJob) {
                skippedEvidenceIds.push(evidence.evidenceId);
                continue;
              }
            }
            const existingJobs = allEvidenceJobs.filter((job) => job.lane === "local");
            const alreadyCurrent = existingJobs.some(
              (job) =>
                job.state === "succeeded" &&
                job.parser.name === localExtractorIdentity.name &&
                job.parser.version === localExtractorIdentity.version
            );
            if (alreadyCurrent) {
              skippedEvidenceIds.push(evidence.evidenceId);
              continue;
            }
            if (existingJobs.some((job) => job.state === "running")) {
              skippedEvidenceIds.push(evidence.evidenceId);
              continue;
            }
            if (
              isPdf &&
              existingJobs.some(
                (job) =>
                  job.state === "failed" &&
                  !job.retryable &&
                  job.parser.name === localExtractorIdentity.name &&
                  job.parser.version === localExtractorIdentity.version &&
                  !isEligibleLegacyPdfInputLimitFailure(job.message, evidence.sizeBytes, effectiveMaxPdfInputBytes)
              )
            ) {
              skippedEvidenceIds.push(evidence.evidenceId);
              continue;
            }
            const parseJobId = localUpgradeParseJobId(link.importBatchId, evidence.contentHash, localExtractorIdentity.version);
            const existingUpgrade = projection.parseJobs.get(parseJobId);
            if (existingUpgrade === undefined) {
              await parser.createLocalParseJob({
                parseJobId,
                sourceCollectionId: link.sourceCollectionId,
                importBatchId: link.importBatchId,
                evidenceId: evidence.evidenceId,
                parser: localExtractorIdentity
              });
            } else if (
              existingUpgrade.state === "succeeded" ||
              existingUpgrade.state === "running" ||
              (existingUpgrade.state === "failed" && !existingUpgrade.retryable)
            ) {
              skippedEvidenceIds.push(evidence.evidenceId);
              continue;
            }
            const succeeded = await executeLocalParse(workspace, {
              parseJobId,
              sourceCollectionId: link.sourceCollectionId,
              importBatchId: link.importBatchId,
              evidenceId: evidence.evidenceId,
              lane: "local",
              parser: localExtractorIdentity,
              state: "queued"
            }, input.localExtraction);
            if (succeeded) {
              upgradedEvidenceIds.push(evidence.evidenceId);
            } else {
              failedEvidenceIds.push(evidence.evidenceId);
            }
          }
          const after = await workspace.ledger.readAll();
          const addedEventIds = eventIdsAddedAfter(before, after);
          const helixSync = addedEventIds.length > 0 ? await runAfterLedgerCommit(input.afterLedgerCommit, workspace) : undefined;
          return {
            ok: true as const,
            upgradedEvidenceIds,
            failedEvidenceIds,
            skippedEvidenceIds,
            jobs: jobsForProjection(buildIngestionProjection(after), command.sourceCollectionId),
            eventIds: addedEventIds,
            ...(helixSync === undefined ? {} : { helixSync })
          };
        } catch {
          return runtimeInternalError("jobs");
        }
      });
    },

    async listJobs(command: ListIngestionJobsInput): Promise<IngestionRuntimeResult<IngestionJobListDto>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "read");
      if (!workspace.ok) {
        return workspace;
      }

      try {
        return {
          ok: true,
          jobs: jobsForProjection(await projectionFor(workspace.workspace), command.sourceCollectionId)
        };
      } catch {
        return runtimeInternalError("jobs");
      }
    },

    async retryJob(command: RetryIngestionJobInput): Promise<IngestionRuntimeResult<IngestionJobResultDto>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }

      if (!workspace.workspace.capabilities.canWriteDerivatives) return workspaceNotWritableError();
      return withExtractionLock(workspace.workspace, async () => {
        try {
          const before = await workspace.workspace.ledger.readAll();
          const projection = buildIngestionProjection(before);
          const job = projection.parseJobs.get(command.jobId);
          if (job === undefined || job.lane !== "local" || job.parser.name !== localExtractorIdentity.name || job.state !== "failed" || !job.retryable || !job.createdEventId || !projection.evidenceById.has(job.evidenceId)) return jobNotRetryableError();
          const engine = latestParseEngine(before, workspace.workspace.workspaceId);
          const mediaType = projection.evidenceById.get(job.evidenceId)?.mediaType ?? "";
          if (engine.mode === "mistral-ocr" && isWorkspaceOcrMedia(mediaType)) {
            if (input.actor.kind !== "human") return ocrRefusal("approval");
            await settleWorkspaceOcrJob(workspace.workspace, job);
          } else {
            await executeLocalParse(workspace.workspace, job, input.localExtraction);
          }
          const after = await workspace.workspace.ledger.readAll();
          return { ok: true as const, job: jobsForProjection(buildIngestionProjection(after)).find((candidate) => candidate.jobId === command.jobId)!, review: await reviewFor(workspace.workspace, job.sourceCollectionId), eventIds: eventIdsAddedAfter(before, after) };
        } catch { return runtimeInternalError("retry"); }
      });
    },

    async approveProviderParsing(command: ApproveProviderParsingInput): Promise<IngestionRuntimeResult<{
      review: IngestionReview;
      eventIds: string[];
    }>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!workspace.ok) {
        return workspace;
      }
      const approvalActorError = configuredHumanApprovalError(input.actor, command.approvedBy, "provider");
      if (approvalActorError !== undefined) {
        return approvalActorError;
      }

      const projection = await projectionFor(workspace.workspace);
      if (!projection.sources.has(command.sourceCollectionId)) {
        return sourceNotRegisteredError(command.sourceCollectionId);
      }
      const completion = projection.importCompletions.get(command.importBatchId);
      if (completion === undefined || completion.sourceCollectionId !== command.sourceCollectionId) {
        return stableIngestionError({
          code: "INGESTION_IMPORT_APPROVAL_REQUIRED",
          message: "A completed raw import is required before provider parsing approval.",
          allowedRepairActions: ["approve and execute the raw import batch", "retry provider approval"]
        });
      }

      try {
        const service = new ProviderParseApprovalService({
          ledger: workspace.workspace.ledger,
          actor: input.actor
        });
        const event = await service.approveProviderBatch(command);

        return {
          ok: true,
          review: await reviewFor(workspace.workspace, command.sourceCollectionId),
          eventIds: [event.id]
        };
      } catch {
        return runtimeInternalError("provider approval");
      }
    },

    async configureParseEngine(command: ConfigureParseEngineCommand): Promise<IngestionRuntimeResult<{
      eventIds: string[];
      engine: ParseEngineMode;
      approved: boolean;
    }>> {
      const mounted = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!mounted.ok) return mounted;
      if (input.actor.kind !== "human" || command.approvedBy !== input.actor.id) return ocrRefusal("approval");
      const actor = input.actor;
      return withExtractionLock(mounted.workspace, async () => {
        const result = await configureParseEngine({
          ledger: mounted.workspace.ledger,
          human: { id: actor.id, kind: "human", label: actor.label },
          workspaceId: mounted.workspace.workspaceId,
          engine: command.engine,
          ...(command.regionRetention === undefined ? {} : { regionRetention: command.regionRetention })
        });
        if (result === "approval") return ocrRefusal("approval");
        if (result === "blocked") return ocrRefusal("blocked");
        const resolved = latestParseEngine(await mounted.workspace.ledger.readAll(), mounted.workspace.workspaceId);
        return { ok: true, eventIds: [result.id], engine: resolved.mode, approved: resolved.approved };
      });
    },

    async approveMistralOcr(command: ApproveMistralOcrCommand): Promise<IngestionRuntimeResult<{
      review: IngestionReview;
      eventIds: string[];
      plan: MistralOcrPlan;
    }>> {
      const mounted = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!mounted.ok) return mounted;
      if (input.actor.kind !== "human") return ocrRefusal("approval");
      return withExtractionLock(mounted.workspace, async () => {
        try {
          const result = await approveMistralOcr(mistralDependencies(mounted.workspace, input), command);
          if (!result.ok) return ocrRefusal(result.error);
          const link = [...(await projectionFor(mounted.workspace)).evidenceLinks.values()].find((item) => item.evidenceId === command.evidenceId);
          if (link === undefined) return ocrRefusal("blocked");
          return { ok: true, review: await reviewFor(mounted.workspace, link.sourceCollectionId), eventIds: [result.event.id], plan: result.plan };
        } catch {
          return runtimeInternalError("ocr");
        }
      });
    },

    async runMistralOcr(command: RunMistralOcrCommand): Promise<IngestionRuntimeResult<{
      job: IngestionParseJobSummary;
      networkCalls: number;
      eventIds: string[];
      review: IngestionReview;
      helixSync?: IngestionHelixSyncStatus;
    }>> {
      const mounted = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!mounted.ok) return mounted;
      if (!mounted.workspace.capabilities.canWriteDerivatives) return workspaceNotWritableError();
      if (input.actor.kind !== "human") return ocrRefusal("approval");
      return withExtractionLock(mounted.workspace, async () => {
        try {
          const before = await mounted.workspace.ledger.readAll();
          const result = await runApprovedMistralOcr(mistralDependencies(mounted.workspace, input), command);
          if (!result.ok) return ocrRefusal(result.error);
          const link = [...buildIngestionProjection(await mounted.workspace.ledger.readAll()).evidenceLinks.values()].find((item) => item.evidenceId === command.evidenceId);
          if (link === undefined) return ocrRefusal("blocked");
          const helixSync = await runAfterLedgerCommit(input.afterLedgerCommit, mounted.workspace);
          return {
            ok: true,
            job: result.job,
            networkCalls: result.networkCalls,
            eventIds: result.eventIds.length > 0 ? [...result.eventIds] : eventIdsAddedAfter(before, await mounted.workspace.ledger.readAll()),
            review: await reviewFor(mounted.workspace, link.sourceCollectionId),
            ...(helixSync === undefined ? {} : { helixSync })
          };
        } catch {
          return runtimeInternalError("ocr");
        }
      });
    },

    async recomposeMistralOcr(command: RecomposeMistralOcrInput = {}): Promise<IngestionRuntimeResult<IngestionJobListDto & {
      recomposedEvidenceIds: string[];
      skippedEvidenceIds: string[];
      eventIds: string[];
    }>> {
      const mounted = requireMountedWorkspace(input.mountedWorkspace, "write");
      if (!mounted.ok) return mounted;
      const workspace = mounted.workspace;
      if (!workspace.capabilities.canWriteDerivatives) return workspaceNotWritableError();
      return withExtractionLock(workspace, async () => {
        try {
          const before = await workspace.ledger.readAll();
          const projection = buildIngestionProjection(before);
          if (command.sourceCollectionId !== undefined && !projection.sources.has(command.sourceCollectionId)) {
            return sourceNotRegisteredError(command.sourceCollectionId);
          }
          const linkedEvidenceIds = new Set<string>();
          for (const link of projection.evidenceLinks.values()) {
            if (command.sourceCollectionId !== undefined && link.sourceCollectionId !== command.sourceCollectionId) {
              continue;
            }
            linkedEvidenceIds.add(link.evidenceId);
          }
          const sortedEvidence = [...projection.evidenceById.values()].sort((left, right) =>
            left.evidenceId.localeCompare(right.evidenceId)
          );
          const recomposedEvidenceIds: string[] = [];
          const skippedEvidenceIds: string[] = [];
          const failures: Array<{ readonly evidenceId: string; readonly reason: RecomposeMistralOcrFailureReason }> = [];
          for (const evidence of sortedEvidence) {
            if (command.evidenceId !== undefined && evidence.evidenceId !== command.evidenceId) {
              continue;
            }
            if (!linkedEvidenceIds.has(evidence.evidenceId)) {
              continue;
            }
            const result = await recomposeMistralOcrEvidence(
              {
                ledger: workspace.ledger,
                blobStore: workspace.blobStore,
                derivativeStore: workspace.derivativeStore
              },
              { evidenceId: evidence.evidenceId, workspaceId: workspace.workspaceId }
            );
            if (!result.ok) {
              failures.push({ evidenceId: evidence.evidenceId, reason: result.reason });
              continue;
            }
            if (result.status === "recomposed") {
              recomposedEvidenceIds.push(evidence.evidenceId);
            } else if (result.reason !== "no-ocr-job") {
              skippedEvidenceIds.push(evidence.evidenceId);
            }
          }
          const after = await workspace.ledger.readAll();
          const addedEventIds = eventIdsAddedAfter(before, after);
          const helixSync = addedEventIds.length > 0 ? await runAfterLedgerCommit(input.afterLedgerCommit, workspace) : undefined;
          if (failures.length > 0) {
            return stableIngestionError({
              code: "INGESTION_OCR_SEND_BLOCKED",
              message: `Mistral OCR recomposition failed integrity or validation checks for ${failures.length} evidence item${failures.length === 1 ? "" : "s"}.`,
              allowedRepairActions: [
                "verify canonical blobs and stored OCR window derivatives match their ledger hashes",
                "inspect failed evidence diagnostics before retrying recompose-ocr"
              ],
              diagnostics: failures.map((failure) => ({
                severity: "error" as const,
                category: "ingestion.ocr.recompose",
                message: recomposeFailureMessage(failure.evidenceId, failure.reason)
              }))
            });
          }
          return {
            ok: true as const,
            recomposedEvidenceIds,
            skippedEvidenceIds,
            jobs: jobsForProjection(buildIngestionProjection(after), command.sourceCollectionId),
            eventIds: addedEventIds,
            ...(helixSync === undefined ? {} : { helixSync })
          };
        } catch {
          return runtimeInternalError("ocr");
        }
      });
    },

    async diagnostics(command: IngestionDiagnosticsInput): Promise<IngestionRuntimeResult<IngestionDiagnosticsDto>> {
      const workspace = requireMountedWorkspace(input.mountedWorkspace, "read");
      if (!workspace.ok) {
        return workspace;
      }

      try {
        return {
          ok: true,
          diagnostics: diagnosticsForProjection(await projectionFor(workspace.workspace), command.sourceCollectionId)
        };
      } catch {
        return runtimeInternalError("diagnostics");
      }
    }
  };
}

function localParser(workspace: MountedWorkspace): LocalParseService {
  return new LocalParseService({ ledger: workspace.ledger, derivativeStore: workspace.derivativeStore, actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" } });
}
function parseInputFor(job: IngestionParseJobSummary) {
  return { parseJobId: job.parseJobId, sourceCollectionId: job.sourceCollectionId, importBatchId: job.importBatchId, evidenceId: job.evidenceId, parser: job.parser };
}
async function executeLocalParse(
  workspace: MountedWorkspace,
  job: IngestionParseJobSummary,
  localExtraction?: CreateIngestionRuntimeInput["localExtraction"]
): Promise<boolean> {
  const parser = localParser(workspace);
  const input = parseInputFor(job);
  const projection = await projectionFor(workspace);
  const current = projection.parseJobs.get(job.parseJobId);
  if (current?.state === "succeeded") return true;
  await parser.startParseJob(input);
  try {
    if (job.parser.name !== localExtractorIdentity.name || job.parser.version !== localExtractorIdentity.version) throw new ExtractionFailure("version");
    const evidence = projection.evidenceById.get(job.evidenceId);
    if (evidence === undefined) throw new ExtractionFailure("storage", true);
    await assertLocalProcessingAllowed(workspace, job.evidenceId);
    let content: Buffer;
    try { content = await workspace.blobStore.get(evidence.contentHash as `sha256:${string}`); } catch { throw new ExtractionFailure("storage", true); }
    if (`sha256:${createHash("sha256").update(content).digest("hex")}` !== evidence.contentHash) throw new ExtractionFailure("storage", true);
    const sheetLabel = evidence.mediaType === "text/csv" || evidence.mediaType === "application/csv"
      ? csvFileLabel(projection, job.evidenceId, evidence.source.label)
      : undefined;
    const artifact = await extractDocument({
      evidenceId: job.evidenceId, extractionId: job.parseJobId, sourceContentHash: evidence.contentHash,
      mediaType: evidence.mediaType, content, ...(sheetLabel === undefined ? {} : { sheetLabel }),
      ...(localExtraction?.maxPdfInputBytes === undefined ? {} : { maxPdfInputBytes: localExtraction.maxPdfInputBytes }),
      ...(localExtraction?.localOcr === undefined ? {} : { localOcr: localExtraction.localOcr }),
      ...(localExtraction?.runPdfTool === undefined ? {} : { runPdfTool: localExtraction.runPdfTool })
    });
    await assertLocalProcessingAllowed(workspace, job.evidenceId);
    await parser.completeExtraction(input, artifact);
    return true;
  } catch (error) {
    // A persisted completion wins if the caller was interrupted after ledger append.
    if ((await projectionFor(workspace)).parseJobs.get(job.parseJobId)?.state === "succeeded") return true;
    await parser.failParseJob({ ...input, message: error instanceof ExtractionFailure ? error.message : extractionFailureMessages.interrupted, retryable: error instanceof ExtractionFailure ? error.retryable : true });
    return false;
  }
}

function csvFileLabel(projection: IngestionProjection, evidenceId: string, fallback: string): string {
  const names: string[] = [];
  for (const link of projection.evidenceLinks.values()) {
    if (link.evidenceId !== evidenceId) continue;
    for (const occurrenceId of link.occurrenceIds) {
      const base = projection.occurrencesById.get(occurrenceId)?.sourcePath.split(/[\\/]/).filter(Boolean).at(-1);
      if (base) names.push(base);
    }
  }
  names.sort();
  return names[0] ?? fallback;
}

async function assertLocalProcessingAllowed(workspace: MountedWorkspace, evidenceId: string): Promise<void> {
  const governance = buildGovernanceProjection(await workspace.ledger.readAll()).evidenceGovernance.get(evidenceId);
  if (governance?.tombstoned || governance?.quarantined) throw new ExtractionFailure("policy", true);
}

async function createLocalParseJobsForImport(
  workspace: MountedWorkspace,
  command: ImportApprovedInput,
  events: Awaited<ReturnType<MountedWorkspace["ledger"]["readAll"]>>
): Promise<void> {
  const parser = new LocalParseService({
    ledger: workspace.ledger,
    derivativeStore: workspace.derivativeStore,
    actor: { id: "actor_local_parser", kind: "system", label: "Local Parser" }
  });
  const seenEvidenceIds = new Set<string>();

  for (const event of events) {
    if (
      event.type !== "ingestion.evidence.linked" ||
      event.payload.sourceCollectionId !== command.sourceCollectionId ||
      event.payload.importBatchId !== command.importBatchId
    ) {
      continue;
    }
    if (seenEvidenceIds.has(event.payload.evidenceId)) {
      continue;
    }
    seenEvidenceIds.add(event.payload.evidenceId);

    await parser.createLocalParseJob({
      parseJobId: localParseJobId(command.importBatchId, event.payload.contentHash),
      sourceCollectionId: command.sourceCollectionId,
      importBatchId: command.importBatchId,
      evidenceId: event.payload.evidenceId,
      parser: localExtractorIdentity
    });
  }
}

function localParseJobId(importBatchId: string, contentHash: string): string {
  return `parse_${importBatchId}_extraction_v2_${contentHash.replace("sha256:", "")}`;
}

function localUpgradeParseJobId(importBatchId: string, contentHash: string, version: string): string {
  const versionToken = version.replace(/[^a-zA-Z0-9]+/g, "_");
  return `parse_${importBatchId}_upgrade_v${versionToken}_${contentHash.replace("sha256:", "")}`;
}

function isEligibleLegacyPdfInputLimitFailure(
  message: string | undefined,
  sizeBytes: number,
  effectiveMaxPdfInputBytes: number
): boolean {
  return (
    message !== undefined &&
    message.includes("32 MiB input") &&
    sizeBytes > localExtractionLimits.maxNonPdfInputBytes &&
    sizeBytes <= effectiveMaxPdfInputBytes
  );
}

async function projectionFor(workspace: MountedWorkspace): Promise<IngestionProjection> {
  return buildIngestionProjection(await workspace.ledger.readAll());
}

async function reviewFor(workspace: MountedWorkspace, sourceCollectionId: string): Promise<IngestionReview> {
  return buildIngestionReviewDto(
    await projectionFor(workspace),
    sourceCollectionId
  );
}

async function sourceFor(workspace: MountedWorkspace, sourceCollectionId: string) {
  return (await projectionFor(workspace)).sources.get(sourceCollectionId);
}

function requireMountedWorkspace(
  workspace: MountedWorkspace | undefined,
  mode: "read" | "write"
): IngestionRuntimeResult<{ workspace: MountedWorkspace }> {
  if (workspace === undefined) {
    return stableIngestionError({
      code: "INGESTION_WORKSPACE_NOT_MOUNTED",
      message: "Portable workspace is not mounted.",
      allowedRepairActions: ["mount the portable workspace", "retry the ingestion action"]
    });
  }

  if (!workspace.capabilities.canReadLedger) {
    return workspaceNotWritableError();
  }

  if (mode === "write" && (!workspace.capabilities.canAppendLedger || !workspace.capabilities.canWriteJobState)) {
    return workspaceNotWritableError();
  }

  return { ok: true, workspace };
}

function rootDirFromRegisteredSource(
  rootUri: string,
  action: RuntimeAction = "dry-run"
): IngestionRuntimeResult<{ rootDir: string }> {
  try {
    return { ok: true, rootDir: fileURLToPath(rootUri) };
  } catch {
    return runtimeInternalError(action);
  }
}

async function scanEventIdsFor(
  workspace: MountedWorkspace,
  sourceCollectionId: string,
  scanBatchId: string
): Promise<string[]> {
  const events = await workspace.ledger.readStream(`ingestion_scan_${scanBatchId}`);
  const streamBelongsToRequestedScan = events.some((event) =>
    event.type === "ingestion.scan.started"
    && event.payload.sourceCollectionId === sourceCollectionId
    && event.payload.scanBatchId === scanBatchId
  );

  return streamBelongsToRequestedScan ? events.map((event) => event.id) : [];
}

function completedScanFor(
  projection: IngestionProjection,
  sourceCollectionId: string,
  scanBatchId: string
) {
  const scan = projection.scans.get(scanBatchId);
  return scan?.sourceCollectionId === sourceCollectionId && scan.state === "completed" ? scan : undefined;
}

async function approvalFor(
  workspace: MountedWorkspace,
  input: Pick<ApproveRawImportInput, "sourceCollectionId" | "scanBatchId" | "importBatchId">
) {
  const importEvents = await workspace.ledger.readStream(
    `ingestion_import_${input.sourceCollectionId}_${input.scanBatchId}_${input.importBatchId}`
  );
  return importEvents.find(
    (event): event is KnowledgeEventOf<"ingestion.import.approved"> =>
      event.type === "ingestion.import.approved"
      && event.payload.sourceCollectionId === input.sourceCollectionId
      && event.payload.scanBatchId === input.scanBatchId
      && event.payload.importBatchId === input.importBatchId
      && event.context.actor.kind === "human"
      && event.payload.approvedBy === event.context.actor.id
  );
}

function completionFor(
  projection: IngestionProjection,
  input: Pick<ImportApprovedInput, "sourceCollectionId" | "scanBatchId" | "importBatchId">
) {
  const completion = projection.importCompletions.get(input.importBatchId);
  return completion?.sourceCollectionId === input.sourceCollectionId
    && completion.scanBatchId === input.scanBatchId
    ? completion
    : undefined;
}

function recomposeFailureMessage(evidenceId: string, reason: RecomposeMistralOcrFailureReason): string {
  if (reason === "hash-mismatch") {
    return `Stored canonical or OCR window bytes failed SHA-256 integrity verification for ${evidenceId}.`;
  }
  if (reason === "missing-window") {
    return `Required stored OCR window derivative event is missing for ${evidenceId}.`;
  }
  if (reason === "storage") {
    return `Stored canonical or OCR window bytes are unavailable for ${evidenceId}.`;
  }
  if (reason === "approval") {
    return `Original OCR window approval provenance could not be verified for ${evidenceId}.`;
  }
  return `Stored OCR window response failed schema or composition validation for ${evidenceId}.`;
}

function mistralLocalFailureMessage(error: MistralOcrRefusal): string {
  if (error === "unconfigured") return extractionFailureMessages.ocrUnconfigured;
  if (error === "limit") return extractionFailureMessages.ocrLimit;
  if (error === "approval") return extractionFailureMessages.ocrWorkspaceApproval;
  if (error === "invalid-pdf") return extractionFailureMessages.invalidPdf;
  if (error === "timeout") return extractionFailureMessages.timeout;
  if (error === "unavailable") return extractionFailureMessages.unavailable;
  if (error === "uncertain") return extractionFailureMessages.ocrUncertain;
  return extractionFailureMessages.ocrInvalid;
}

function mistralDependencies(workspace: MountedWorkspace, input: CreateIngestionRuntimeInput): Parameters<typeof approveMistralOcr>[0] {
  const actor = input.actor;
  if (actor.kind !== "human") throw new Error("Mistral OCR requires a human runtime actor.");
  return {
    ledger: workspace.ledger,
    blobStore: workspace.blobStore,
    derivativeStore: workspace.derivativeStore,
    human: { id: actor.id, kind: actor.kind, label: actor.label },
    transport: input.mistralOcr?.transport ?? createMistralOcrHttpTransport(),
    countPdfPages: input.mistralOcr?.countPdfPages ?? countPdfPagesWithPoppler,
    createPdfPageRenderer: input.mistralOcr?.createPdfPageRenderer ?? createPopplerPdfPageRenderer,
    ...(input.mistralOcr?.now === undefined ? {} : { now: input.mistralOcr.now })
  };
}

function ocrRefusal(error: MistralOcrRefusal): IngestionRuntimeResult<never> {
  if (error === "approval") {
    return stableIngestionError({
      code: "INGESTION_OCR_APPROVAL_REQUIRED",
      message: "Mistral OCR requires the configured human and an approval of these exact bytes.",
      allowedRepairActions: ["approve the exact evidence content hash", "retry as the configured human"]
    });
  }
  const message = error === "limit"
    ? "Mistral OCR was not sent. The file is outside the 200 MiB PDF, 20 MiB image, or 1000 page cap."
    : error === "invalid-pdf"
      ? "Mistral OCR was not sent. The PDF is corrupt, incomplete, or encrypted."
      : error === "timeout"
        ? "Mistral OCR was not sent. Local PDF processing exceeded its time limit."
        : error === "unavailable"
          ? "Mistral OCR was not sent. Local PDF tools (pdfinfo/pdftoppm) are unavailable."
          : error === "unconfigured"
            ? "Mistral OCR was not sent. Set MISTRAL_API_KEY in the environment for the approved job."
            : error === "storage"
              ? "Mistral OCR was not sent. Original bytes are unavailable or fail their stored content hash."
              : error === "uncertain"
                ? extractionFailureMessages.ocrUncertain
                : error === "invalid"
                  ? extractionFailureMessages.ocrInvalid
                  : "Mistral OCR was not sent. The exact-byte approval does not match this evidence.";
  return stableIngestionError({
    code: "INGESTION_OCR_SEND_BLOCKED",
    message,
    allowedRepairActions: ["review the approval and the stored bytes", "retry only after the exact plan matches"]
  });
}

function configuredHumanApprovalError(
  actor: ActorRef,
  approvedBy: string,
  approval: "raw-import" | "provider"
): IngestionRuntimeResult<never> | undefined {
  if (actor.kind === "human" && approvedBy === actor.id) {
    return undefined;
  }

  return approval === "raw-import"
    ? stableIngestionError({
      code: "INGESTION_IMPORT_APPROVAL_REQUIRED",
      message: "Raw import approval requires the configured human runtime actor.",
      allowedRepairActions: ["retry raw import approval as the configured human runtime actor"]
    })
    : stableIngestionError({
      code: "INGESTION_PROVIDER_APPROVAL_REQUIRED",
      message: "Provider parsing approval requires the configured human runtime actor.",
      allowedRepairActions: ["retry provider approval as the configured human runtime actor"]
    });
}

async function appendStaleSourceDiagnostic(
  workspace: MountedWorkspace,
  input: Pick<ImportApprovedInput, "sourceCollectionId" | "scanBatchId" | "importBatchId">,
  actor: ActorRef,
  allowedRepairActions: readonly string[],
  approvalEventId: string
): Promise<void> {
  const event: AppendableKnowledgeEvent<"diagnostic.recorded"> = {
    type: "diagnostic.recorded",
    version: 1,
    streamId: diagnosticStreamId(input),
    context: {
      actor,
      occurredAt: new Date().toISOString(),
      causationId: approvalEventId,
      correlationId: `corr_${input.importBatchId}`,
      coreVersion: "0.1.0",
      packVersions: { core: "0.1.0", ingestion: "0.1.0" }
    },
    payload: {
      diagnosticId: staleSourceDiagnosticId(input),
      severity: "error",
      category: "ingestion",
      message: "Approved dry-run inventory no longer matches current source bytes.",
      repairHint: {
        contract: "IngestionRuntime.importApproved",
        violatedPath: "approvedDryRunInventory",
        allowedActions: [...allowedRepairActions]
      }
    }
  };

  await workspace.ledger.append(event);
}

function staleSourceDiagnosticId(
  input: Pick<ImportApprovedInput, "sourceCollectionId" | "scanBatchId" | "importBatchId">
): string {
  return `diag_ingestion_stale_${input.sourceCollectionId}_${input.scanBatchId}_${input.importBatchId}`;
}

function diagnosticStreamId(
  input: Pick<ImportApprovedInput, "sourceCollectionId" | "scanBatchId" | "importBatchId">
): string {
  return `ingestion_diagnostic_v1.${base64Url(input.sourceCollectionId)}.${base64Url(input.scanBatchId)}.${base64Url(input.importBatchId)}`;
}

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

async function occurrencesApprovedByCompletedScan(
  workspace: MountedWorkspace,
  input: Pick<ImportApprovedInput, "sourceCollectionId" | "scanBatchId">
): Promise<IngestionRuntimeResult<{
  occurrences: IngestionOccurrenceSummary[];
  approvedSkippedArchivePaths: string[];
}>> {
  const events = await workspace.ledger.readStream(`ingestion_scan_${input.scanBatchId}`);
  const occurrences: IngestionOccurrenceSummary[] = [];
  const approvedSkippedArchivePaths: string[] = [];
  let completed = false;

  for (const event of events) {
    if (
      event.type === "ingestion.scan.completed" &&
      event.payload.sourceCollectionId === input.sourceCollectionId &&
      event.payload.scanBatchId === input.scanBatchId
    ) {
      completed = true;
      continue;
    }

    if (
      event.type === "ingestion.occurrence.observed" &&
      event.payload.sourceCollectionId === input.sourceCollectionId &&
      event.payload.scanBatchId === input.scanBatchId
    ) {
      if (completed) {
        return staleApprovedInventoryError();
      }
      occurrences.push(occurrenceSummaryForObservedEvent(event));
    }

    if (event.type === "diagnostic.recorded" && !completed) {
      const skippedArchivePath = skippedArchivePathFromScanDiagnostic(event);
      if (skippedArchivePath !== undefined && !approvedSkippedArchivePaths.includes(skippedArchivePath)) {
        approvedSkippedArchivePaths.push(skippedArchivePath);
      }
    }
  }

  return completed ? { ok: true, occurrences, approvedSkippedArchivePaths } : scanRequiredError();
}

function occurrenceSummaryForObservedEvent(
  event: KnowledgeEventOf<"ingestion.occurrence.observed">
): IngestionOccurrenceSummary {
  return {
    ...event.payload,
    ...(event.payload.adapter === undefined ? {} : { adapter: { ...event.payload.adapter } }),
    ...(event.payload.archiveAdapter === undefined ? {} : { archiveAdapter: { ...event.payload.archiveAdapter } }),
    observedEventId: event.id
  };
}

function skippedArchivePathFromScanDiagnostic(
  event: KnowledgeEventOf<"diagnostic.recorded">
): string | undefined {
  const violatedPath = event.payload.repairHint.violatedPath;
  return event.payload.category === "ingestion" &&
    event.payload.repairHint.contract === "ZipArchiveAdapter.expand" &&
    isZipPath(violatedPath)
    ? violatedPath
    : undefined;
}

function isZipPath(relativePath: string): boolean {
  return relativePath.toLowerCase().endsWith(".zip");
}

function eventIdsAddedAfter(
  beforeEvents: Awaited<ReturnType<MountedWorkspace["ledger"]["readAll"]>>,
  afterEvents: Awaited<ReturnType<MountedWorkspace["ledger"]["readAll"]>>
): string[] {
  const beforeIds = new Set(beforeEvents.map((event) => event.id));
  return afterEvents
    .filter((event) => !beforeIds.has(event.id))
    .map((event) => event.id);
}

function jobsForProjection(
  projection: IngestionProjection,
  sourceCollectionId: string | undefined = undefined
): IngestionJobDto[] {
  return [
    ...scanJobsForProjection(projection, sourceCollectionId),
    ...importJobsForProjection(projection, sourceCollectionId),
    ...parseJobsForProjection(projection, sourceCollectionId),
    ...providerJobsForProjection(projection, sourceCollectionId)
  ].sort((left, right) => compareJobDto(left, right));
}

function sourcesForProjection(projection: IngestionProjection): IngestionSourceListDto["sources"] {
  return [...projection.sources.values()]
    .sort((left, right) => compareCodeUnits(left.sourceCollectionId, right.sourceCollectionId))
    .map((source) => ({
      sourceCollectionId: source.sourceCollectionId,
      label: source.label,
      ...(source.latestScanBatchId === undefined ? {} : { latestScanBatchId: source.latestScanBatchId }),
      ...(source.latestImportBatchId === undefined ? {} : { latestImportBatchId: source.latestImportBatchId }),
      scanBatchIds: [...source.scanBatchIds],
      importBatchIds: [...source.importBatchIds],
      diagnosticIds: [...source.diagnosticIds]
    }));
}

function scanJobsForProjection(
  projection: IngestionProjection,
  sourceCollectionId: string | undefined
): IngestionJobDto[] {
  return [...projection.scans.values()]
    .filter((scan) => sourceCollectionId === undefined || scan.sourceCollectionId === sourceCollectionId)
    .map((scan) => ({
      jobId: scan.scanBatchId,
      kind: "scan" as const,
      state: scan.state === "completed" ? "succeeded" as const : "running" as const,
      retryable: false,
      sourceCollectionId: scan.sourceCollectionId,
      scanBatchId: scan.scanBatchId,
      diagnosticIds: [...scan.diagnosticIds].sort(compareCodeUnits)
    }));
}

function importJobsForProjection(
  projection: IngestionProjection,
  sourceCollectionId: string | undefined
): IngestionJobDto[] {
  const importBatchIds = new Set([
    ...projection.importApprovals.keys(),
    ...projection.importCompletions.keys()
  ]);
  const jobs: IngestionJobDto[] = [];

  for (const importBatchId of importBatchIds) {
    const completion = projection.importCompletions.get(importBatchId);
    const approval = projection.importApprovals.get(importBatchId);
    const sourceId = completion?.sourceCollectionId ?? approval?.sourceCollectionId;
    const scanBatchId = completion?.scanBatchId ?? approval?.scanBatchId;

    if (sourceId === undefined || scanBatchId === undefined) {
      continue;
    }

    if (sourceCollectionId !== undefined && sourceId !== sourceCollectionId) {
      continue;
    }

    jobs.push({
      jobId: importBatchId,
      kind: "import",
      state: completion === undefined ? "queued" : "succeeded",
      retryable: false,
      sourceCollectionId: sourceId,
      scanBatchId,
      importBatchId,
      diagnosticIds: diagnosticIdsFor(projection, sourceId, scanBatchId)
    });
  }

  return jobs;
}

function parseJobsForProjection(
  projection: IngestionProjection,
  sourceCollectionId: string | undefined
): IngestionJobDto[] {
  return [...projection.parseJobs.values()]
    .filter((job) => sourceCollectionId === undefined || job.sourceCollectionId === sourceCollectionId)
    .map((job) => ({
      jobId: job.parseJobId,
      kind: job.lane === "provider" ? "provider-parse" as const : "local-parse" as const,
      state: parseJobState(job),
      ...(job.coverageStatus === undefined ? {} : { coverageStatus: job.coverageStatus }),
      retryable: job.lane === "local" && job.parser.name === localExtractorIdentity.name && job.state === "failed" && job.retryable === true && job.createdEventId !== undefined && projection.evidenceById.has(job.evidenceId),
      ...(job.message === undefined ? {} : { message: job.message }),
      sourceCollectionId: job.sourceCollectionId,
      importBatchId: job.importBatchId,
      evidenceId: job.evidenceId,
      diagnosticIds: diagnosticIdsFor(projection, job.sourceCollectionId)
    }));
}

function providerJobsForProjection(
  projection: IngestionProjection,
  sourceCollectionId: string | undefined
): IngestionJobDto[] {
  return [...projection.providerApprovals.values()]
    .filter((approval) => sourceCollectionId === undefined || approval.sourceCollectionId === sourceCollectionId)
    .map((approval) => ({
      jobId: approval.providerJobId,
      kind: "provider-parse" as const,
      state: "queued" as const,
      retryable: false,
      sourceCollectionId: approval.sourceCollectionId,
      importBatchId: approval.importBatchId,
      diagnosticIds: diagnosticIdsFor(projection, approval.sourceCollectionId)
    }));
}

function parseJobState(job: IngestionParseJobSummary): IngestionJobDto["state"] {
  switch (job.state) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
  }
}

function diagnosticsForProjection(
  projection: IngestionProjection,
  sourceCollectionId: string | undefined
): IngestionDiagnosticsDto["diagnostics"] {
  return [...projection.diagnostics.values()]
    .filter((diagnostic) => sourceCollectionId === undefined || diagnostic.sourceCollectionId === sourceCollectionId)
    .map(stableDiagnosticDto)
    .sort((left, right) => compareCodeUnits(left.diagnosticId ?? "", right.diagnosticId ?? ""));
}

function stableDiagnosticDto(diagnostic: IngestionDiagnosticReference): IngestionDiagnosticsDto["diagnostics"][number] {
  return {
    diagnosticId: diagnostic.diagnosticId,
    severity: diagnostic.severity,
    category: diagnostic.category,
    message: diagnostic.message
  };
}

function diagnosticIdsFor(
  projection: IngestionProjection,
  sourceCollectionId: string,
  scanBatchId?: string
): string[] {
  if (scanBatchId !== undefined) {
    return [...(projection.scans.get(scanBatchId)?.diagnosticIds ?? [])].sort(compareCodeUnits);
  }

  return [...(projection.diagnosticsBySourceCollectionId.get(sourceCollectionId) ?? [])].sort(compareCodeUnits);
}

function compareJobDto(left: IngestionJobDto, right: IngestionJobDto): number {
  return compareCodeUnits(`${left.kind}:${left.jobId}`, `${right.kind}:${right.jobId}`);
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sourceNotRegisteredError(sourceCollectionId: string): IngestionRuntimeResult<never> {
  return stableIngestionError({
    code: "INGESTION_SOURCE_NOT_REGISTERED",
    message: `Source collection ${sourceCollectionId} is not registered.`,
    allowedRepairActions: ["register the source collection", "retry dry-run"]
  });
}

function scanRequiredError(): IngestionRuntimeResult<never> {
  return stableIngestionError({
    code: "INGESTION_SCAN_REQUIRED",
    message: "A completed dry-run scan is required before raw import approval or execution.",
    allowedRepairActions: ["run a dry-run scan", "retry the ingestion action"]
  });
}

function staleApprovedInventoryError(): IngestionRuntimeResult<never> {
  return stableIngestionError({
    code: "INGESTION_SOURCE_CHANGED_SINCE_APPROVAL",
    message: "Approved dry-run inventory no longer matches current source bytes.",
    allowedRepairActions: ["rerun dry-run scan", "review source changes", "approve a new import batch"],
    diagnostics: [{
      severity: "error",
      category: "ingestion.stale-source",
      message: "Current source bytes differ from the approved dry-run inventory."
    }]
  });
}

function jobNotRetryableError(): IngestionRuntimeResult<never> {
  return stableIngestionError({
    code: "INGESTION_JOB_NOT_RETRYABLE",
    message: "The requested ingestion job is missing or is not retryable.",
    allowedRepairActions: ["refresh ingestion jobs", "choose a retryable failed job", "rerun the relevant workflow"]
  });
}

function workspaceNotWritableError(): IngestionRuntimeResult<never> {
  return stableIngestionError({
    code: "INGESTION_WORKSPACE_NOT_WRITABLE",
    message: "Mounted workspace is not readable/writable for ingestion.",
    allowedRepairActions: ["remount the workspace read-write", "retry the ingestion action"]
  });
}

type RuntimeAction =
  | "dry-run"
  | "source registration"
  | "source label update"
  | "raw import approval"
  | "import"
  | "sources"
  | "jobs"
  | "retry"
  | "provider approval"
  | "ocr"
  | "diagnostics";

function runtimeInternalError(action: RuntimeAction): IngestionRuntimeResult<never> {
  return stableIngestionError({
    code: "INGESTION_RUNTIME_INTERNAL",
    message: `Ingestion runtime could not complete the requested ${action}.`,
    allowedRepairActions: repairActionsFor(action)
  });
}

function repairActionsFor(action: RuntimeAction): string[] {
  switch (action) {
    case "dry-run":
      return ["verify the registered source", "retry dry-run", "inspect runtime diagnostics"];
    case "source registration":
      return ["verify the source registration input", "retry source registration", "inspect runtime diagnostics"];
    case "source label update":
      return ["verify the registered source and new label", "retry source label update", "inspect runtime diagnostics"];
    case "raw import approval":
      return ["verify the completed scan", "retry raw import approval", "inspect runtime diagnostics"];
    case "import":
      return ["verify the approved import batch", "retry import", "inspect runtime diagnostics"];
    case "sources":
      return ["refresh ingestion workspace", "retry listing sources", "inspect runtime diagnostics"];
    case "jobs":
      return ["refresh ingestion workspace", "retry listing jobs", "inspect runtime diagnostics"];
    case "retry":
      return ["refresh ingestion jobs", "retry the job action", "inspect runtime diagnostics"];
    case "provider approval":
      return ["verify the provider approval input", "retry provider approval", "inspect runtime diagnostics"];
    case "ocr":
      return ["review the exact-byte OCR approval", "retry the OCR job", "inspect runtime diagnostics"];
    case "diagnostics":
      return ["refresh ingestion workspace", "retry diagnostics", "inspect runtime diagnostics"];
  }
}

const IMPORT_BATCH_ID_PATTERN = /^imp_[a-zA-Z0-9_-]+$/;

function validateImportBatchId(importBatchId: string): IngestionRuntimeResult<never> | undefined {
  if (IMPORT_BATCH_ID_PATTERN.test(importBatchId)) {
    return undefined;
  }
  return stableIngestionError({
    code: "INGESTION_INVALID_IMPORT_BATCH_ID",
    message: `Import batch id "${importBatchId}" must start with "imp_" and contain only letters, digits, underscores, or hyphens.`,
    allowedRepairActions: [
      "supply an import batch id starting with imp_ (for example imp_001)",
      "retry the import command"
    ]
  });
}

export async function runAfterLedgerCommit(
  hook: CreateIngestionRuntimeInput["afterLedgerCommit"],
  workspace: MountedWorkspace
): Promise<IngestionHelixSyncStatus | undefined> {
  if (hook === undefined) {
    return undefined;
  }
  try {
    return await hook(workspace);
  } catch (error) {
    return Object.freeze({
      ok: false,
      stale: true,
      message: error instanceof Error
        ? `Ledger events committed; Helix sync failed (${error.message}). Run projection rebuild.`
        : "Ledger events committed; Helix sync failed. Run projection rebuild."
    });
  }
}
