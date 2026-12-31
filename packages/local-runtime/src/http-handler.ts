import { randomUUID } from "node:crypto";
import {
  HelixAppendOnlyError,
  HelixClient,
  HttpHelixGraphTransport,
  type HelixGraphTransport
} from "../../helix-contrib/src/index.js";
import {
  HelixProjectionLagError,
  HelixUnavailableError,
  readOntologyWorkspaceFromHelix,
  rebuildHelixFromLedger,
  syncLedgerToHelix
} from "../../ontology/src/helix-adapter.js";
import { acquireWorkspaceHelixWriteLock } from "../../ontology/src/helix-workspace-lock.js";
import { assertSecretSafeText } from "../../ontology/src/governance-policy.js";
import {
  resolveEmbeddingCacheFromEnv,
  resolveLocalEmbeddingProviderFromEnv
} from "../../ontology/src/helix-embeddings.js";
import type { OntologyWorkspaceReadDto } from "../../ontology/src/ontology-workspace-read.js";
import type { EventLedger } from "../../ontology/src/event-ledger.js";
import { createIngestionRuntime, runAfterLedgerCommit, type CreateIngestionRuntimeInput } from "../../ingestion/src/runtime.js";
import { handleInvestigationHttpRoute, resolveCaseComparison } from "./investigation-http-routes.js";
import { createKnowledgeGraphGateway } from "./knowledge-graph-gateway.js";
import type { KnowledgeEvent } from "../../ontology/src/contracts.js";
import { type ActorRef, type CreateDraftRequestInput } from "../../prr/src/draft-events.js";
import type { DeadlineCalculator, PrrRuntimeNow } from "../../prr/src/runtime.js";
import { prrWorkspaceSeedEvents } from "../../prr/src/workspace-seed.js";
import type { IngestionWorkspaceMountResolver } from "../../ingestion/src/mount-contract.js";
import { mountedWorkspaceCapabilities, type MountedWorkspace } from "../../ingestion/src/mount-contract.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import {
  acquireMountedEvidenceTriageHandoffForLocalAgentRuntimeFactory,
  bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory,
  bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory,
  contextFreeLocalAgentRuntimeFactory,
  type LocalAgentRuntimeFactory
} from "./agent-runtime-factory.js";
import { handleAgentHttpRoute } from "./agent-http-routes.js";
import {
  createMountedEvidenceTriageBackgroundExecutionPort,
  createMountedSourcedInvestigationExecutionPort,
  type MountedTaskBackgroundExecutionObservation
} from "./agent-runtime-mounted-task.js";
import {
  createResidentSupervisionRuntime,
  inspectPortableWorkspaceCurrentness,
  type ResidentBackgroundExecutionPort
} from "./wake-supervisor-runtime.js";
import { authorizedLocalRuntimeRequest } from "./auth.js";
import type { ResolvedLocalRuntimeConfig } from "./config.js";
import { handleEvidenceHttpRoute } from "./evidence-http-routes.js";
import { handleIngestionHttpRoute } from "./ingestion-http-routes.js";
import { humanIngestionMountResolver } from "./human-ingestion-mount.js";
import { createDocumentProcessingService } from "./document-processing.js";
import { handleDocumentProcessingHttpRoute } from "./document-processing-http-routes.js";
import { resolveCorpusDocument, resolveExternalDocumentSelection } from "./evidence-content.js";
import type { LocalIngestionRuntimeFactory } from "./ingestion-runtime-factory.js";
import { createDefaultOperatorStatusProviders } from "./operator-status-providers.js";
import {
  handleKnowledgeHttpRoute,
  resolveExportableEntityContext,
  type HelixRebuildJobStatus,
  type WorkspaceProjectionRebuilder
} from "./knowledge-http-routes.js";
import { handleOntologyHttpRoute } from "./ontology-http-routes.js";
import { handleOperatorStatusRoute } from "./operator-status-routes.js";
import type { OperatorStatusProviderSet } from "./operator-status.js";
import {
  createSqlitePrrRuntime,
  type ResidentIdentityBootstrapExecutor
} from "./runtime-factory.js";
// report-export-routes:start
import { registerReportExportRoutes } from "./report-export-http-routes.js";
// report-export-routes:end
// prr-lifecycle-routes:start
import { handlePrrLifecycleRoute } from "./prr-lifecycle-routes.js";
// prr-lifecycle-routes:end

export interface LocalRuntimeRequest {
  readonly method: string;
  readonly url: string;
  readonly headers?: Record<string, string | undefined>;
  readonly body?: string;
}

export interface LocalRuntimeResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

export interface LocalRuntimeHttpHandler {
  (request: LocalRuntimeRequest): Promise<LocalRuntimeResponse>;
  close(): Promise<void>;
}

export type OntologyReaderForTest = (input: {
  readonly ledger: EventLedger;
  readonly workspace?: MountedWorkspace;
  readonly actor: ActorRef;
}) => Promise<OntologyWorkspaceReadDto>;

export interface CreateLocalRuntimeHttpHandlerInput {
  readonly config: ResolvedLocalRuntimeConfig;
  readonly actor: ActorRef;
  readonly recoverInterruptedDocumentProcessing?: boolean;
  readonly now?: PrrRuntimeNow;
  readonly requestIdFactory?: () => string;
  readonly deadlineCalculator?: DeadlineCalculator;
  readonly seedEvents?: readonly KnowledgeEvent[];
  readonly ingestionMountResolver?: IngestionWorkspaceMountResolver;
  readonly ingestionRuntimeFactory?: LocalIngestionRuntimeFactory;
  readonly operatorStatusProviders?: OperatorStatusProviderSet;
  readonly agentRuntimeFactory?: LocalAgentRuntimeFactory;
  readonly ontologyReaderForTest?: OntologyReaderForTest;
  readonly helixTransportForTest?: HelixGraphTransport;
  readonly residentIdentityBootstrapForTest?: ResidentIdentityBootstrapExecutor;
  readonly legacySourcedTurnApprovalForTest?: boolean;
  readonly mountedTaskAdmissionPrecommitForTest?: (() => void) | undefined;
  readonly residentBackgroundExecutionForTest?: ResidentBackgroundExecutionPort | undefined;
  readonly mountedTaskBeforeCompletionMemoryForTest?: (() => void | Promise<void>) | undefined;
  readonly mountedTaskBeforeLocalEffectForTest?: (() => void | Promise<void>) | undefined;
  readonly mountedTaskBeforeRunStartSnapshotForTest?: (() => void | Promise<void>) | undefined;
  readonly mountedTaskBeforeTaskRunningForTest?: (() => void | Promise<void>) | undefined;
  readonly mountedTaskAfterBackgroundExecutionForTest?: ((
    observation: MountedTaskBackgroundExecutionObservation
  ) => void) | undefined;
  readonly mountedTaskBackgroundScanForTest?: ((taskCount: number) => void) | undefined;
}

export function createLocalRuntimeHttpHandler(
  input: CreateLocalRuntimeHttpHandlerInput
): LocalRuntimeHttpHandler {
  const handle = createSqlitePrrRuntime({
    config: input.config,
    actor: input.actor,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.requestIdFactory === undefined ? {} : { requestIdFactory: input.requestIdFactory }),
    ...(input.deadlineCalculator === undefined ? {} : { deadlineCalculator: input.deadlineCalculator }),
    ...(input.residentIdentityBootstrapForTest === undefined
      ? {}
      : { residentIdentityBootstrapForTest: input.residentIdentityBootstrapForTest })
  });
  const humanMountResolver = humanIngestionMountResolver(handle, input.actor);
  const seedEvents = input.seedEvents ?? prrWorkspaceSeedEvents;
  const runtimeNow = localRuntimeNow(input.now);
  const helixClient = input.config.helix ? new HelixClient({ url: input.config.helix.url }) : undefined;
  const specialistGraph = helixClient && input.config.helix && handle.mountedWorkspace ? {
    client: helixClient,
    databaseName: input.config.helix.databaseName
  } : undefined;
  const sourcedInvestigationExecution = createMountedSourcedInvestigationExecutionPort({
    handle, now: runtimeNow, operator: input.actor, specialistGraph,
    ...(input.legacySourcedTurnApprovalForTest === true ? { legacySourcedTurnApprovalForTest: true } : {})
  });
  const residentSupervision = createResidentSupervisionRuntime({
    runtimeHandle: handle,
    actor: Object.freeze({ id: "agent_wake_resident", kind: "agent", label: "Cestus Resident Wake Service" }),
    now: runtimeNow,
    issueMountedEvidenceTriageHandoff: async (wakeRuntime, task) =>
      await acquireMountedEvidenceTriageHandoffForLocalAgentRuntimeFactory({
        wakeRuntime,
        taskId: task.taskId,
        runId: task.runId
      }),
    issueMountedSourcedInvestigationHandoff: async (wakeRuntime, task) => {
      if (task.runType === "investigation-planner") {
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: task.runType,
          investigationId: task.investigationId
        });
      }
      if (task.runType === "prr-negotiation") {
        return await bindMountedAdvisoryHandoffForLocalAgentRuntimeFactory({
          wakeRuntime,
          taskId: task.taskId,
          runId: task.runId,
          runType: task.runType
        });
      }
      return await bindMountedSourcedInvestigationHandoffForLocalAgentRuntimeFactory({
        wakeRuntime,
        taskId: task.taskId,
        runId: task.runId,
        runType: task.runType,
        ...(task.investigationId === undefined ? {} : { investigationId: task.investigationId })
      });
    },
    sourcedInvestigationExecution,
    backgroundExecution: input.residentBackgroundExecutionForTest ??
      createMountedEvidenceTriageBackgroundExecutionPort({
        handle,
        specialistGraph,
        now: runtimeNow,
        ...(input.mountedTaskBeforeCompletionMemoryForTest === undefined
          ? {}
          : { beforeCompletionMemoryForTest: input.mountedTaskBeforeCompletionMemoryForTest }),
        ...(input.mountedTaskBeforeLocalEffectForTest === undefined
          ? {}
          : { beforeLocalEffectForTest: input.mountedTaskBeforeLocalEffectForTest }),
        ...(input.mountedTaskBeforeRunStartSnapshotForTest === undefined
          ? {}
          : { beforeRunStartSnapshotForTest: input.mountedTaskBeforeRunStartSnapshotForTest }),
        ...(input.mountedTaskBeforeTaskRunningForTest === undefined
          ? {}
          : { beforeTaskRunningForTest: input.mountedTaskBeforeTaskRunningForTest }),
        ...(input.mountedTaskAfterBackgroundExecutionForTest === undefined
          ? {}
          : { afterExecutionSettledForTest: input.mountedTaskAfterBackgroundExecutionForTest }),
        ...(input.mountedTaskBackgroundScanForTest === undefined
          ? {}
          : {
              afterPendingScanForTest: (
                tasks: readonly { readonly taskId: string; readonly runId: string }[]
              ) => input.mountedTaskBackgroundScanForTest?.(tasks.length)
            })
      })
  });
  const ownedHelixTransport =
    input.helixTransportForTest === undefined && helixClient
      ? new HttpHelixGraphTransport(helixClient)
      : undefined;
  const helixTransport = input.helixTransportForTest ?? ownedHelixTransport;
  const resolveHelixDatabaseName = (workspace?: MountedWorkspace): string =>
    input.config.helix?.databaseName ?? workspace?.workspaceId ?? handle.mountedWorkspace?.workspaceId ?? "cestus";
  const readKnowledge = input.config.helix && helixTransport
    ? createKnowledgeGraphGateway(helixTransport, resolveHelixDatabaseName) : undefined;
  const syncProjection = helixTransport === undefined ? undefined :
    async (workspace: MountedWorkspace, incrementalOnly: boolean) => {
      const embeddingProvider = resolveLocalEmbeddingProviderFromEnv(process.env);
      const embeddingCache = embeddingProvider === undefined
        ? undefined
        : resolveEmbeddingCacheFromEnv(workspace.projectionCacheRoot, process.env);
      const synced = await syncLedgerToHelix({
        transport: helixTransport,
        databaseName: resolveHelixDatabaseName(workspace),
        ledger: workspace.ledger,
        ...(workspace.projectionCacheRoot === undefined ? {} : { projectionRoot: workspace.projectionCacheRoot }),
        blobStore: workspace.blobStore,
        derivativeStore: workspace.derivativeStore,
        incrementalOnly,
        ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
        ...(embeddingCache === undefined ? {} : { embeddingCache })
      });
      return {
        ok: true as const, stale: false as const, databaseName: synced.databaseName,
        endpoint: synced.endpoint, ledgerEventCount: synced.ledgerEventCount
      };
    };
  const afterLedgerCommit: CreateIngestionRuntimeInput["afterLedgerCommit"] =
    syncProjection && ((workspace) => syncProjection(workspace, false));
  const syncWorkspace = syncProjection === undefined ? undefined :
    (workspace: MountedWorkspace) => runAfterLedgerCommit(mount => syncProjection(mount, true), workspace);
  const rebuildStates = new Map<string, HelixRebuildJobStatus>();
  const rebuildWorkspace: WorkspaceProjectionRebuilder | undefined =
    helixTransport === undefined
      ? undefined
      : {
          getStatus(workspace) {
            const key = JSON.stringify([workspace.workspaceId, resolveHelixDatabaseName(workspace)]);
            return rebuildStates.get(key) ?? Object.freeze({ status: "idle" as const });
          },
          start(workspace) {
            const databaseName = resolveHelixDatabaseName(workspace);
            const key = JSON.stringify([workspace.workspaceId, databaseName]);
            const current = rebuildStates.get(key);
            if (current?.status === "running") {
              return current;
            }
            const jobId = `rb_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
            const startedAt = runtimeNow();
            const running: HelixRebuildJobStatus = Object.freeze({
              status: "running",
              jobId,
              startedAt
            });
            rebuildStates.set(key, running);
            void (async () => {
              let releaseLock: (() => Promise<void>) | undefined;
              try {
                if (workspace.projectionCacheRoot !== undefined) {
                  try {
                    releaseLock = await acquireWorkspaceHelixWriteLock(workspace.projectionCacheRoot);
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                      throw Object.assign(
                        new Error("Another Helix projection write holds this workspace lock. Retry after it finishes."),
                        { rebuildErrorCode: "HELIX_LOCK_CONTENTION" }
                      );
                    }
                    throw new Error("Projection root is not available for a Helix rebuild.", { cause: error });
                  }
                }
                const embeddingProvider = resolveLocalEmbeddingProviderFromEnv(process.env);
                const embeddingCache =
                  embeddingProvider === undefined
                    ? undefined
                    : resolveEmbeddingCacheFromEnv(workspace.projectionCacheRoot, process.env);
                const events = await workspace.ledger.readAll();
                const rebuilt = await rebuildHelixFromLedger({
                  transport: helixTransport,
                  databaseName,
                  events,
                  blobStore: workspace.blobStore,
                  derivativeStore: workspace.derivativeStore,
                  ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
                  ...(embeddingCache === undefined ? {} : { embeddingCache })
                });
                rebuildStates.set(
                  key,
                  Object.freeze({
                    status: "succeeded",
                    jobId,
                    startedAt,
                    completedAt: runtimeNow(),
                    revision: rebuilt.ledgerEventCount,
                    message: `Helix projection rebuilt to revision ${rebuilt.ledgerEventCount}.`
                  })
                );
              } catch (error) {
                rebuildStates.set(
                  key,
                  Object.freeze({
                    status: "failed",
                    jobId,
                    startedAt,
                    completedAt: runtimeNow(),
                    message: safeRebuildErrorMessage(error),
                    errorCode: rebuildErrorCodeFor(error)
                  })
                );
              } finally {
                await releaseLock?.().catch(() => undefined);
              }
            })();
            return running;
          }
        };
  const documentProcessing = humanMountResolver?.resolve({}).then(async mount => {
    if (!mount.ok) return undefined;
    const service = createDocumentProcessingService({
      ledger: mount.workspace.ledger, derivativeStore: mount.workspace.derivativeStore, workspaceId: mount.workspace.workspaceId,
      resolveComparison: (caseIds, actor) => resolveCaseComparison(mount.workspace, actor, caseIds, readKnowledge),
      resolveSelection: (selection, actor) => resolveExternalDocumentSelection(mount.workspace, actor, selection),
      resolveCorpus: (input, actor) => resolveCorpusDocument(mount.workspace, actor, input),
      ...(readKnowledge ? { resolveExportableEntityContext: (actor: ActorRef) =>
        resolveExportableEntityContext(mount.workspace, actor, readKnowledge) } : {}),
      ...((readKnowledge || specialistGraph) && syncWorkspace ? { afterLedgerCommit: () => syncWorkspace(mount.workspace) } : {})
    });
    if (input.recoverInterruptedDocumentProcessing !== false) await service.recoverInterrupted();
    return service;
  }).catch(() => undefined);
  const effectiveIngestionRuntimeFactory: LocalIngestionRuntimeFactory | undefined =
    input.ingestionRuntimeFactory ??
    (afterLedgerCommit === undefined
      ? undefined
      : ({ mountedWorkspace, actor }) =>
          createIngestionRuntime({
            mountedWorkspace,
            actor,
            afterLedgerCommit
          }));

  const defaultOperatorStatusProviders = createDefaultOperatorStatusProviders({
    config: input.config,
    actor: input.actor,
    handle,
    now: localRuntimeNow(input.now),
    ...(effectiveIngestionRuntimeFactory === undefined
      ? {}
      : { ingestionRuntimeFactory: effectiveIngestionRuntimeFactory }),
    ...(input.agentRuntimeFactory === undefined
      ? {}
      : { agentRuntimeFactory: input.agentRuntimeFactory })
  });

  const handler = (async (request: LocalRuntimeRequest): Promise<LocalRuntimeResponse> => {
    const path = new URL(request.url, "http://localhost").pathname;

    if (request.method === "GET" && path === "/api/health") {
      return json(200, {
        ok: true,
        storageStrategy: input.config.storage.strategy,
        bindMode: input.config.http.bindMode,
        authRequired: input.config.http.authRequired,
        devSeedEnabled: input.config.http.devSeedEnabled,
        workspaceMounted: handle.mountedWorkspace !== undefined,
        ...(handle.mountedWorkspace === undefined
          ? {}
          : { workspaceId: handle.mountedWorkspace.workspaceId })
      });
    }

    if (path.startsWith("/api/") && !authorized(input.config, request)) {
      return json(
        401,
        diagnostic("Authentication is required for this local runtime route.", [
          "provide the configured local runtime auth token"
        ])
      );
    }

    const operatorStatusResponse = await handleOperatorStatusRoute({
      request,
      config: input.config,
      runtime: { workspaceMounted: handle.mountedWorkspace !== undefined },
      now: localRuntimeNow(input.now),
      providers: {
        ...defaultOperatorStatusProviders,
        ...(input.operatorStatusProviders ?? {})
      }
    });
    if (operatorStatusResponse !== undefined) {
      return operatorStatusResponse;
    }

    if (path.startsWith("/api/agent/")) {
      const response = await handleAgentHttpRoute({
        request,
        handle,
        actor: input.actor,
        now: localRuntimeNow(input.now),
        supervision: residentSupervision,
        specialistGraph,
        sourcedTurnApproval: sourcedInvestigationExecution.sourcedTurnApproval,
        resumeApprovedSourcedTurns: sourcedInvestigationExecution.resumeApprovedSourcedTurns,
        sourcedGraphApproval: sourcedInvestigationExecution.sourcedGraphApproval,
        agentRuntimeFactory: input.agentRuntimeFactory ?? contextFreeLocalAgentRuntimeFactory,
        ...(syncWorkspace && humanMountResolver ? { syncAfterTaskCommit: async () => {
          const mount = await humanMountResolver.resolve({});
          return mount.ok ? syncWorkspace(mount.workspace) : undefined;
        } } : {}),
        ...(input.mountedTaskAdmissionPrecommitForTest === undefined
          ? {}
          : { mountedTaskAdmissionPrecommitForTest: input.mountedTaskAdmissionPrecommitForTest })
      });
      if (response !== undefined) {
        return response;
      }
    }

    if (path.startsWith("/api/ingestion/")) {
      const ingestionMountResolver = input.ingestionMountResolver ?? (
        path.startsWith("/api/ingestion/resident-source-boundaries/")
          ? mountedBoundaryIngestionResolver(handle)
          : humanMountResolver
      );
      const response = await handleIngestionHttpRoute({
        request,
        actor: input.actor,
        syncWorkspace,
        ...(ingestionMountResolver === undefined ? {} : { ingestionMountResolver }),
        ...(effectiveIngestionRuntimeFactory === undefined
          ? {}
          : { ingestionRuntimeFactory: effectiveIngestionRuntimeFactory })
      });
      if (response !== undefined) {
        return response;
      }
    }

    if (path === "/api/investigation" || path.startsWith("/api/investigation/")) {
      const mount = await humanMountResolver?.resolve({});
      return handleInvestigationHttpRoute({request, actor: input.actor, workspace: mount?.ok ? mount.workspace : undefined, processing: await documentProcessing, syncWorkspace, readKnowledge});
    }

    if (path.startsWith("/api/document-processing/")) {
      return handleDocumentProcessingHttpRoute(request, await documentProcessing, input.actor);
    }

    if (path.startsWith("/api/evidence/")) {
      const evidenceMount = await humanMountResolver?.resolve({});
      const response = await handleEvidenceHttpRoute({
        request,
        ledger: handle.ledger,
        actor: input.actor,
        mountedWorkspace: evidenceMount?.ok ? evidenceMount.workspace : undefined,
        syncWorkspace,
        now: localRuntimeNow(input.now)
      });
      if (response !== undefined) {
        return response;
      }
    }

    if (path.startsWith("/api/ontology/")) {
      const knowledgeMount = await humanMountResolver?.resolve({});
      const knowledgeResponse = await handleKnowledgeHttpRoute({
        request,
        actor: input.actor,
        workspace: knowledgeMount?.ok ? knowledgeMount.workspace : undefined,
        processing: await documentProcessing,
        syncWorkspace,
        rebuildWorkspace,
        readKnowledge,
        helixClient,
        helixTransport,
        resolveHelixDatabaseName,
        helixEndpointUrl: input.config.helix?.url
      });
      if (knowledgeResponse) return knowledgeResponse;
      const readAuthorized = input.ontologyReaderForTest !== undefined
        ? () => input.ontologyReaderForTest!({
            ledger: handle.ledger,
            ...(knowledgeMount?.ok ? { workspace: knowledgeMount.workspace } : {}),
            actor: input.actor
          })
        : helixTransport !== undefined
          ? () => readOntologyWorkspaceFromHelix({
              transport: helixTransport,
              databaseName: resolveHelixDatabaseName(knowledgeMount?.ok ? knowledgeMount.workspace : undefined),
              ledger: handle.ledger
            })
          : undefined;
      const response = await handleOntologyHttpRoute({
        request,
        ledger: handle.ledger,
        ...(readAuthorized === undefined ? {} : { readAuthorized })
      });
      if (response !== undefined) {
        return response;
      }
    }

    if (request.method === "GET" && path === "/api/requests/workspace") {
      return json(200, await handle.runtime.loadWorkspace());
    }

    if (request.method === "POST" && path === "/api/requests/drafts") {
      const parsed = parseJsonBody(request.body);
      if (!parsed.ok) {
        return json(400, parsed.body);
      }

      const draftInput = draftRequestInputFromBody(parsed.value);
      if (draftInput === undefined) {
        return json(400, invalidDraftRequestBodyDiagnostic());
      }

      const result = await handle.runtime.createDraftRequest(draftInput);
      const mount = syncWorkspace && result.committedEventIds.length ? await humanMountResolver?.resolve({}) : undefined;
      const helixSync = mount?.ok ? await syncWorkspace?.(mount.workspace) : undefined;
      return json(200, helixSync === undefined ? result : { ...result, helixSync });
    }

    if (request.method === "POST" && path === "/api/dev/seed-prr") {
      if (!input.config.http.devSeedEnabled) {
        return json(
          404,
          diagnostic("PRR seed endpoint is disabled.", [
            "enable CESTUS_DEV_SEED_PRR for local development"
          ])
        );
      }

      const seed = await handle.runtime.seedIfEmpty(seedEvents);
      return json(200, {
        ok: true,
        seed,
        workspace: await handle.runtime.loadWorkspace()
      });
    }

    // report-export-routes:start
    const reportExportResponse = await registerReportExportRoutes({
      ledger: handle.ledger,
      actor: input.actor,
      syncAfterCommit: syncWorkspace === undefined || humanMountResolver === undefined
        ? undefined
        : async () => {
          const mount = await humanMountResolver.resolve({});
          return mount.ok ? syncWorkspace(mount.workspace) : undefined;
        }
    })(request);
    if (reportExportResponse !== undefined) {
      return reportExportResponse;
    }
    // report-export-routes:end
    // prr-lifecycle-routes:start
    const prrLifecycleResponse = await handlePrrLifecycleRoute({
      request,
      runtime: handle.runtime,
      syncWorkspace,
      resolveMount: humanMountResolver === undefined ? undefined : (request) => humanMountResolver.resolve(request)
    });
    if (prrLifecycleResponse !== undefined) {
      return prrLifecycleResponse;
    }
    // prr-lifecycle-routes:end

    return json(
      404,
      diagnostic("Local runtime route was not found.", ["check the request path and method"])
    );
  }) as LocalRuntimeHttpHandler;

  let closePromise: Promise<void> | undefined;
  handler.close = () => {
    closePromise ??= (async () => {
      (await documentProcessing)?.close();
      await residentSupervision.stop();
      await ownedHelixTransport?.close();
    })().finally(() => handle.close());
    return closePromise;
  };
  return handler;
}

function mountedBoundaryIngestionResolver(handle: ReturnType<typeof createSqlitePrrRuntime>): IngestionWorkspaceMountResolver | undefined {
  if (handle.mountedWorkspace === undefined) return undefined;
  return {
    resolve: async () => {
      if (!inspectPortableWorkspaceCurrentness(handle).ok) {
        return {
          ok: false as const,
          error: {
            code: "INGESTION_WORKSPACE_NOT_MOUNTED" as const,
            message: "Portable workspace is unavailable or no longer current.",
            allowedRepairActions: ["mount the portable workspace", "retry the ingestion action"]
          }
        };
      }
      const mounted = handle.mountedWorkspace;
      if (mounted === undefined) {
        return {
          ok: false as const,
          error: {
            code: "INGESTION_WORKSPACE_NOT_MOUNTED" as const,
            message: "Portable workspace is unavailable or no longer current.",
            allowedRepairActions: ["mount the portable workspace", "retry the ingestion action"]
          }
        };
      }
      const workspace: MountedWorkspace = {
        workspaceId: mounted.workspaceId,
        label: mounted.label,
        ledger: handle.ledger,
        blobStore: new FileBlobStore(mounted.paths.blobRoot),
        derivativeStore: new FileBlobStore(mounted.paths.derivativeRoot),
        jobStateRoot: mounted.paths.jobRoot,
        capabilities: mountedWorkspaceCapabilities({
          canReadLedger: true,
          canAppendLedger: true,
          canWriteBlobs: false,
          canWriteDerivatives: true,
          canWriteJobState: false
        })
      };
      return { ok: true as const, workspace };
    }
  };
}

function draftRequestInputFromBody(value: unknown): CreateDraftRequestInput | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }

  const jurisdictionPack = jurisdictionPackRefFromBody(value.jurisdictionPack);
  const agency = contactRefFromBody(value.agency);
  const requester = contactRefFromBody(value.requester);
  const deadlineEstimateKind = value.deadlineEstimateKind;

  if (
    jurisdictionPack === undefined ||
    agency === undefined ||
    requester === undefined ||
    !isNonEmptyString(value.requestText) ||
    (Object.hasOwn(value, "receivedAt") && !isValidReceivedAt(value.receivedAt)) ||
    (Object.hasOwn(value, "deadlineEstimateKind") && !isDeadlineEstimateKind(deadlineEstimateKind))
  ) {
    return undefined;
  }

  const draftInput = {
    jurisdictionPack,
    agency,
    requester,
    requestText: value.requestText,
    ...(value.receivedAt === undefined ? {} : { receivedAt: value.receivedAt as string })
  };

  if (Object.hasOwn(value, "deadlineEstimateKind")) {
    return {
      ...draftInput,
      deadlineEstimateKind: deadlineEstimateKind as NonNullable<
        CreateDraftRequestInput["deadlineEstimateKind"]
      >
    };
  }

  return draftInput;
}

function jurisdictionPackRefFromBody(
  value: unknown
): CreateDraftRequestInput["jurisdictionPack"] | undefined {
  if (!isJsonObject(value) || !isNonEmptyString(value.name) || !isNonEmptyString(value.version)) {
    return undefined;
  }

  return {
    name: value.name,
    version: value.version
  };
}

function contactRefFromBody(value: unknown): CreateDraftRequestInput["agency"] | undefined {
  if (
    !isJsonObject(value) ||
    !isNonEmptyString(value.name) ||
    (value.email !== undefined && !isPlausibleEmail(value.email)) ||
    (value.phone !== undefined && !isValidPhone(value.phone))
  ) {
    return undefined;
  }

  return {
    name: value.name,
    ...(value.email === undefined ? {} : { email: value.email }),
    ...(value.phone === undefined ? {} : { phone: value.phone })
  };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDeadlineEstimateKind(
  value: unknown
): value is NonNullable<CreateDraftRequestInput["deadlineEstimateKind"]> {
  return value === "acknowledgement" || value === "productionReview";
}

function isPlausibleEmail(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) &&
    !/[<>]/.test(value)
  );
}

function isValidPhone(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3;
}

function isValidReceivedAt(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/
  );
  if (match === null) {
    return false;
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const date = new Date(value);
  return (
    Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() === Number(yearText) &&
    date.getUTCMonth() === Number(monthText) - 1 &&
    date.getUTCDate() === Number(dayText) &&
    date.getUTCHours() === Number(hourText) &&
    date.getUTCMinutes() === Number(minuteText) &&
    date.getUTCSeconds() === Number(secondText)
  );
}

function invalidDraftRequestBodyDiagnostic(): {
  readonly ok: false;
  readonly diagnostic: {
    readonly message: string;
    readonly allowedRepairActions: readonly string[];
  };
} {
  return diagnostic("Draft request body is invalid.", [
    "send agency, requester, jurisdiction, and request text; any supplied received timestamp must be a valid UTC datetime"
  ]);
}

function parseJsonBody(
  body: string | undefined
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly body: unknown } {
  try {
    return {
      ok: true,
      value: body === undefined || body.trim() === "" ? {} : JSON.parse(body)
    };
  } catch {
    return {
      ok: false,
      body: diagnostic("Request body must be valid JSON.", ["send a valid JSON request body"])
    };
  }
}

function authorized(config: ResolvedLocalRuntimeConfig, request: LocalRuntimeRequest): boolean {
  return authorizedLocalRuntimeRequest(config, request.headers ?? {});
}

function localRuntimeNow(now: PrrRuntimeNow | undefined): () => string {
  if (typeof now === "function") {
    return now;
  }
  if (now !== undefined) {
    return () => now;
  }
  return () => new Date().toISOString();
}

function diagnostic(message: string, allowedRepairActions: readonly string[]): {
  readonly ok: false;
  readonly diagnostic: {
    readonly message: string;
    readonly allowedRepairActions: readonly string[];
  };
} {
  return Object.freeze({
    ok: false,
    diagnostic: Object.freeze({
      message,
      allowedRepairActions: Object.freeze([...allowedRepairActions])
    })
  });
}

function rebuildErrorCodeFor(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "rebuildErrorCode" in error &&
    typeof (error as { rebuildErrorCode?: unknown }).rebuildErrorCode === "string"
  ) {
    return (error as { rebuildErrorCode: string }).rebuildErrorCode;
  }
  if (error instanceof HelixUnavailableError) return "HELIX_UNAVAILABLE";
  if (error instanceof HelixProjectionLagError) return "HELIX_PROJECTION_LAG";
  if (error instanceof HelixAppendOnlyError) return "HELIX_APPEND_ONLY_ERROR";
  return "HELIX_REBUILD_FAILED";
}

function safeRebuildErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : "Helix projection rebuild failed.";
  const redacted = raw
    .replaceAll(/bearer\s+[a-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replaceAll(
      /(token|secret|password|authorization|api_key|oauth|credential|private_key|session)(["'\s:=]+)[^\s"',;}]*/gi,
      "$1$2[redacted]"
    )
    .replaceAll(/[\x00-\x1f\x7f]+/g, " ")
    .slice(0, 500);
  try {
    assertSecretSafeText(redacted);
    return redacted;
  } catch {
    return "Helix projection rebuild failed (diagnostic redacted).";
  }
}

function json(status: number, body: unknown): LocalRuntimeResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({ "content-type": "application/json; charset=utf-8" }),
    body: JSON.stringify(body)
  });
}
