import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { HttpHelixGraphTransport, type HelixGraphTransport } from "../../helix-contrib/src/index.js";
import { FileBlobStore } from "../../ontology/src/blob-store.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import {
  resolveEmbeddingCacheFromEnv,
  resolveLocalEmbeddingProviderFromEnv
} from "../../ontology/src/helix-embeddings.js";
import {
  approveElectedOfficialEscalation,
  approveFeeChallenge,
  draftElectedOfficialEscalation,
  draftFeeChallenge,
  importSubmittedRequests,
  linkRequestEvidence,
  recordAgencyResponse,
  recordFeeEstimate,
  recordStatusTransition
} from "../../prr/src/recorded-lifecycle.js";
import { validateKnowledgeEvent, type KnowledgeEvent } from "../../ontology/src/contracts.js";
import { acquireWorkspaceHelixWriteLock } from "../../ontology/src/helix-workspace-lock.js";
import {
  checkBackupManifest,
  createHelixProjectionBuilder,
  createWorkspaceOpsEnvelope,
  exportWorkspaceManifest,
  inspectWorkspaceDiagnostics,
  rebuildProjection,
  rebuildProjectionReadiness,
  reportDiskUsage,
  resolveWorkspaceLayout,
  verifyWorkspace,
  type BackupManifestInput,
  type ManifestExportDto,
  type ProjectionBuilder,
  type ResolvedWorkspaceLayout,
  type WorkspaceOpsCliCommand,
  type WorkspaceOpsCliOperationContext,
  type WorkspaceOpsEnvelope
} from "./index.js";
import { NodeWorkspaceFileSystem } from "./filesystem.js";
import { executeWorkspaceReportExport } from "./report-export-command.js";

interface WorkspaceOpsNodeOptions {
  readonly root: string;
  readonly workspaceId?: string;
  readonly manifestPath?: string;
  readonly projectionName?: string;
  readonly rebuildId?: string;
  readonly helixUrl?: string;
  readonly helixDatabase?: string;
  readonly inputPath?: string;
  readonly packetPath?: string;
  readonly outDir?: string;
  readonly checklistId?: string;
  readonly statement?: string;
  readonly actorId?: string;
  readonly actorLabel?: string;
  readonly optInsPath?: string;
  readonly attestRedaction?: boolean;
  readonly approvePublication?: boolean;
  readonly overwrite?: boolean;
}

interface StoredEventRow {
  readonly id: string;
  readonly type: string;
  readonly version: number | bigint;
  readonly stream_id: string;
  readonly stream_sequence: number | bigint;
  readonly context_json: string;
  readonly payload_json: string;
}

export async function runNodeWorkspaceOperation(
  context: WorkspaceOpsCliOperationContext
): Promise<WorkspaceOpsEnvelope> {
  const options = parseWorkspaceOpsFlags(context.argv);
  const fileSystem = new NodeWorkspaceFileSystem();
  const layout = await resolveWorkspaceLayout(
    {
      rootPath: options.root,
      ...(options.workspaceId === undefined ? {} : { expectedWorkspaceId: options.workspaceId })
    },
    fileSystem
  );

  if (context.command === "detect drive") {
    return layout.envelope;
  }

  if (layout.layout === undefined) {
    if (context.command !== "verify workspace") {
      return blockedLayoutEnvelope(context.command, layout);
    }
    return verifyWorkspace({
      layout,
      fileSystem,
      eventReader: missingEventReader()
    });
  }

  if (layout.workspace === undefined) {
    throw new Error("Resolved workspace layout is missing a safe workspace identity.");
  }

  const eventReader = sqliteEventReader();
  switch (context.command) {
    case "verify workspace":
      return verifyWorkspace({ layout, fileSystem, eventReader });
    case "disk usage":
      return reportDiskUsage({ layout: layout.layout, fileSystem });
    case "projection rebuild-readiness":
      return rebuildProjectionReadiness({
        layout: layout.layout,
        projectionName: options.projectionName ?? "workspace",
        fileSystem: new NodeProjectionArtifactFileSystem(layout.layout),
        eventReader
      });
    case "projection rebuild": {
      const projectionName = options.projectionName ?? "workspace";
      const needsLock = projectionName === "helix" || projectionName === "ontology-helix";
      const { projectionRoot } = layout.layout;
      let releaseLock: (() => Promise<void>) | undefined;
      try {
        const resolvedBuilder = resolveProjectionBuilder({
          projectionName,
          layout: layout.layout,
          workspaceId: layout.workspace.workspaceId,
          ...(options.helixUrl === undefined ? {} : { helixUrl: options.helixUrl }),
          ...(options.helixDatabase === undefined ? {} : { helixDatabase: options.helixDatabase })
        });
        try {
          return await rebuildProjection({
            layout: layout.layout,
            projectionName,
            fileSystem: new NodeProjectionArtifactFileSystem(layout.layout),
            eventReader,
            builder: resolvedBuilder.builder,
            rebuildId: options.rebuildId ?? generatedRebuildId(),
            ...(needsLock ? {
              acquireLock: async () => {
                try {
                  releaseLock = await acquireWorkspaceHelixWriteLock(projectionRoot);
                } catch (error) {
                  const code = (error as NodeJS.ErrnoException).code;
                  if (code !== "EEXIST" && code !== "ENOENT") throw error;
                  return {
                    diagnosticId: code === "EEXIST" ? "diag_helix_rebuild_locked" : "diag_projection_root_unavailable",
                    severity: "error",
                    category: "projection",
                    message: code === "EEXIST"
                      ? "Another Helix projection write holds this workspace lock. If interrupted, verify the writer has stopped before removing projections/.helix-rebuild.lock."
                      : "Projection root is not available.",
                    durable: false,
                    repairHint: { allowedNextCommands: ["projection rebuild-readiness"], requiresHumanApproval: true }
                  };
                }
              }
            } : {})
          });
        } finally {
          await resolvedBuilder.close?.();
        }
      } finally {
        await releaseLock?.();
      }
    }
    case "diagnostics inspect": {
      const durableEvents = await safeReadDurableEventsForCommand(context.command, layout.layout, layout.workspace);
      if ("envelope" in durableEvents) {
        return durableEvents.envelope;
      }
      return inspectWorkspaceDiagnostics({
        durableEvents: durableEvents.events,
        derivedDiagnostics: layout.diagnostics
      });
    }
    case "manifest export": {
      const diskUsage = await reportDiskUsage({ layout: layout.layout, fileSystem });
      const events = await safeReadDurableEventsForCommand(context.command, layout.layout, layout.workspace);
      if ("envelope" in events) {
        return events.envelope;
      }
      return exportWorkspaceManifest({
        workspace: layout.workspace,
        layout: layout.layout,
        ledgerEventCount: events.events.length,
        ledgerHighWaterMark: events.events.length,
        categoryBytes: diskUsage.payload?.categories ?? [],
        createdAt: new Date().toISOString()
      });
    }
    case "backup check": {
      const events = await safeReadDurableEventsForCommand(context.command, layout.layout, layout.workspace);
      if ("envelope" in events) {
        return events.envelope;
      }
      return checkBackupManifest({
        workspace: layout.workspace,
        currentLedgerHighWaterMark: events.events.length,
        backupManifest: await readBackupManifestIfProvided(options, fileSystem)
      });
    }
    case "report export": {
      return executeWorkspaceReportExport({
        ledgerPath: layout.layout.ledgerPath,
        workspace: layout.workspace,
        attestRedaction: options.attestRedaction === true,
        approvePublication: options.approvePublication === true,
        ...(options.packetPath === undefined ? {} : { packetPath: options.packetPath }),
        ...(options.outDir === undefined ? {} : { outDir: options.outDir }),
        ...(options.checklistId === undefined ? {} : { checklistId: options.checklistId }),
        ...(options.statement === undefined ? {} : { statement: options.statement }),
        ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
        ...(options.actorLabel === undefined ? {} : { actorLabel: options.actorLabel }),
        ...(options.optInsPath === undefined ? {} : { optInsPath: options.optInsPath }),
        ...(options.overwrite === true ? { overwrite: true } : {})
      });
    }
    case "prr lifecycle":
      return runPrrLifecycleCommand(options, layout.layout, layout.workspace, context.helixTransport);
    default:
      throw new Error(`Workspace ops command ${context.command} is not wired in the node runner.`);
  }
}

function parseWorkspaceOpsFlags(argv: readonly string[]): WorkspaceOpsNodeOptions {
  let root: string | undefined;
  let workspaceId: string | undefined;
  let manifestPath: string | undefined;
  let projectionName: string | undefined;
  let rebuildId: string | undefined;
  let helixUrl: string | undefined;
  let helixDatabase: string | undefined;
  let inputPath: string | undefined;
  let packetPath: string | undefined;
  let outDir: string | undefined;
  let checklistId: string | undefined;
  let statement: string | undefined;
  let actorId: string | undefined;
  let actorLabel: string | undefined;
  let optInsPath: string | undefined;
  let attestRedaction = false;
  let approvePublication = false;
  let overwrite = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--root") {
      root = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--workspace-id") {
      workspaceId = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--manifest") {
      manifestPath = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--projection") {
      projectionName = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--rebuild-id") {
      rebuildId = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--helix-url") {
      helixUrl = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--helix-database") {
      helixDatabase = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--input") {
      inputPath = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--packet") {
      packetPath = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--out") {
      outDir = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--checklist-id") {
      checklistId = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--statement") {
      statement = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--actor-id") {
      actorId = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--actor-label") {
      actorLabel = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--opt-ins") {
      optInsPath = requiredValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--attest-redaction") {
      attestRedaction = true;
      continue;
    }
    if (arg === "--approve-publication") {
      approvePublication = true;
      continue;
    }
    if (arg === "--overwrite") {
      overwrite = true;
      continue;
    }
  }
  if (root === undefined) {
    throw new Error("Workspace ops commands require --root <workspace-root>.");
  }
  return {
    root,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(manifestPath === undefined ? {} : { manifestPath }),
    ...(projectionName === undefined ? {} : { projectionName }),
    ...(rebuildId === undefined ? {} : { rebuildId }),
    ...(helixUrl === undefined ? {} : { helixUrl }),
    ...(helixDatabase === undefined ? {} : { helixDatabase }),
    ...(inputPath === undefined ? {} : { inputPath }),
    ...(packetPath === undefined ? {} : { packetPath }),
    ...(outDir === undefined ? {} : { outDir }),
    ...(checklistId === undefined ? {} : { checklistId }),
    ...(statement === undefined ? {} : { statement }),
    ...(actorId === undefined ? {} : { actorId }),
    ...(actorLabel === undefined ? {} : { actorLabel }),
    ...(optInsPath === undefined ? {} : { optInsPath }),
    ...(attestRedaction ? { attestRedaction } : {}),
    ...(approvePublication ? { approvePublication } : {}),
    ...(overwrite ? { overwrite } : {})
  };
}

async function runPrrLifecycleCommand(
  options: WorkspaceOpsNodeOptions,
  layout: ResolvedWorkspaceLayout,
  workspace: NonNullable<Awaited<ReturnType<typeof resolveWorkspaceLayout>>["workspace"]>,
  helixTransport?: HelixGraphTransport
): Promise<WorkspaceOpsEnvelope> {
  if (options.inputPath === undefined || options.actorId === undefined || options.actorLabel === undefined) {
    return prrLifecycleBlocked(workspace, "PRR lifecycle needs an input file, actor id, and actor label.");
  }
  let body: unknown;
  try {
    const text = await readFile(options.inputPath, "utf8");
    if (text.length > 1_000_000) {
      return prrLifecycleBlocked(workspace, "PRR lifecycle input is too large.");
    }
    body = JSON.parse(text) as unknown;
  } catch {
    return prrLifecycleBlocked(workspace, "PRR lifecycle input could not be read.");
  }
  const ledger = new SQLiteEventLedger(layout.ledgerPath);
  const helixUrl = options.helixUrl ?? process.env.CESTUS_HELIX_URL?.trim();
  const ownedTransport = helixTransport === undefined && helixUrl !== undefined && helixUrl.length > 0
    ? new HttpHelixGraphTransport({ url: helixUrl, env: process.env })
    : undefined;
  const transport = helixTransport ?? ownedTransport;
  try {
    const result = await dispatchPrrLifecycle({
      ledger,
      actor: { id: options.actorId, kind: "human", label: options.actorLabel },
      now: new Date().toISOString()
    }, body);
    let projectionStale = false;
    if (transport !== undefined && result.ok && result.committedEventIds.length > 0) {
      try {
        const embeddingProvider = resolveLocalEmbeddingProviderFromEnv(process.env);
        const embeddingCache = embeddingProvider === undefined
          ? undefined
          : resolveEmbeddingCacheFromEnv(layout.projectionRoot, process.env);
        await syncLedgerToHelix({
          transport,
          databaseName: options.helixDatabase ?? process.env.CESTUS_HELIX_DATABASE?.trim() ?? workspace.workspaceId,
          ledger,
          blobStore: new FileBlobStore(layout.blobRoot),
          derivativeStore: new FileBlobStore(layout.derivativeRoot),
          projectionRoot: layout.projectionRoot,
          incrementalOnly: true,
          ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
          ...(embeddingCache === undefined ? {} : { embeddingCache })
        });
      } catch {
        projectionStale = true;
      }
    }
    const detail = JSON.parse(JSON.stringify({
      projectedStatus: result.projectedStatus ?? null,
      packet: result.packet ?? null,
      results: result.results ?? null,
      diagnostic: projectionStale
        ? { message: "The request was recorded, but the Helix projection is stale.", allowedRepairActions: ["retry the Helix sync"] }
        : result.diagnostic ?? null
    })) as unknown;
    return createWorkspaceOpsEnvelope({
      command: "prr lifecycle",
      status: projectionStale ? "degraded" : result.ok ? "ready" : "blocked",
      workspace,
      payload: {
        schemaVersion: "workspace-ops.v1",
        action: result.action,
        externalEffect: "none",
        autonomousSend: false,
        approvalRequired: result.approvalRequired,
        committedEventIds: result.committedEventIds,
        detail
      }
    });
  } catch {
    return prrLifecycleBlocked(workspace, "PRR lifecycle record could not be saved.");
  } finally {
    await ownedTransport?.close();
    ledger.close();
  }
}

async function dispatchPrrLifecycle(
  dependencies: {
    readonly ledger: SQLiteEventLedger;
    readonly actor: { readonly id: string; readonly kind: "human"; readonly label: string };
    readonly now: string;
  },
  body: unknown
) {
  const action = typeof body === "object" && body !== null && "action" in body ? body.action : undefined;
  switch (action) {
    case "import":
      return importSubmittedRequests(dependencies, body);
    case "response":
      return recordAgencyResponse(dependencies, body);
    case "fee":
      return recordFeeEstimate(dependencies, body);
    case "link-evidence":
      return linkRequestEvidence(dependencies, body);
    case "transition":
      return recordStatusTransition(dependencies, body);
    case "draft-fee-challenge":
      return draftFeeChallenge(dependencies, body);
    case "draft-escalation":
      return draftElectedOfficialEscalation(dependencies, body);
    case "approve-fee-challenge":
      return approveFeeChallenge(dependencies, body);
    case "approve-escalation":
      return approveElectedOfficialEscalation(dependencies, body);
    default:
      throw new Error("Unsupported PRR lifecycle action.");
  }
}

function prrLifecycleBlocked(
  workspace: NonNullable<Awaited<ReturnType<typeof resolveWorkspaceLayout>>["workspace"]>,
  message: string
): WorkspaceOpsEnvelope {
  return createWorkspaceOpsEnvelope({
    command: "prr lifecycle",
    status: "blocked",
    workspace,
    diagnostics: [{
      diagnosticId: "diag_prr_lifecycle_input",
      severity: "error",
      category: "ledger",
      message,
      durable: false,
      relatedIds: [],
      repairHint: {
        allowedNextCommands: ["prr lifecycle"],
        requiresHumanApproval: true
      }
    }]
  });
}

function requiredValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function sqliteEventReader() {
  return {
    async readAll(layout: { readonly ledgerPath: string }) {
      return readDurableEventsIfPresent(layout.ledgerPath);
    }
  };
}

function missingEventReader() {
  return {
    async readAll() {
      return [];
    }
  };
}

async function readDurableEventsIfPresent(ledgerPath: string) {
  if (!existsSync(ledgerPath)) {
    return [];
  }
  const { DatabaseSync } = await import("node:sqlite");
  const ledger = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const rows = ledger
      .prepare(`
        SELECT id, type, version, stream_id, stream_sequence, context_json, payload_json
        FROM ontology_events
        ORDER BY global_sequence ASC
      `)
      .all() as unknown as StoredEventRow[];
    return rows.map(eventFromRow);
  } finally {
    ledger.close();
  }
}

async function readBackupManifestIfProvided(
  options: WorkspaceOpsNodeOptions,
  fileSystem: NodeWorkspaceFileSystem
): Promise<BackupManifestInput | ManifestExportDto | undefined> {
  if (options.manifestPath === undefined) {
    return undefined;
  }
  return JSON.parse(await fileSystem.readText(options.manifestPath)) as BackupManifestInput | ManifestExportDto;
}

function eventFromRow(row: StoredEventRow): KnowledgeEvent {
  let context: unknown;
  let payload: unknown;
  try {
    context = JSON.parse(row.context_json);
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new Error("Stored workspace ledger event is invalid JSON.");
  }

  const result = validateKnowledgeEvent({
    id: row.id,
    type: row.type,
    version: Number(row.version),
    streamId: row.stream_id,
    sequence: Number(row.stream_sequence),
    context,
    payload
  });
  if (!result.success) {
    throw new Error("Stored workspace ledger event failed contract validation.");
  }
  return structuredClone(result.data);
}

async function safeReadDurableEventsForCommand(
  command: WorkspaceOpsCliCommand,
  layout: ResolvedWorkspaceLayout,
  workspace: NonNullable<Awaited<ReturnType<typeof resolveWorkspaceLayout>>["workspace"]>
): Promise<{ readonly events: readonly KnowledgeEvent[] } | { readonly envelope: WorkspaceOpsEnvelope }> {
  try {
    return { events: await readDurableEventsIfPresent(layout.ledgerPath) };
  } catch {
    return { envelope: ledgerReadBlockedEnvelope(command, workspace) };
  }
}

function blockedLayoutEnvelope(
  command: WorkspaceOpsCliCommand,
  layout: Awaited<ReturnType<typeof resolveWorkspaceLayout>>
): WorkspaceOpsEnvelope {
  return createWorkspaceOpsEnvelope({
    command,
    status: "blocked",
    diagnostics: layout.diagnostics,
    proposedActions: layout.proposedActions
  });
}

function ledgerReadBlockedEnvelope(
  command: WorkspaceOpsCliCommand,
  workspace: NonNullable<Awaited<ReturnType<typeof resolveWorkspaceLayout>>["workspace"]>
): WorkspaceOpsEnvelope {
  return createWorkspaceOpsEnvelope({
    command,
    status: "blocked",
    workspace,
    diagnostics: [
      {
        diagnosticId: "diag_workspace_ledger_read_failed",
        severity: "error",
        category: "ledger",
        message: "Workspace ledger could not be read safely.",
        durable: false,
        relatedIds: [],
        repairHint: {
          allowedNextCommands: ["diagnostics inspect"],
          requiresHumanApproval: true
        }
      }
    ],
    proposedActions: [
      {
        actionId: "repair_workspace_ledger_read_failed",
        kind: "append-repair-event-required",
        title: "Record a human-approved canonical ledger repair event.",
        severity: "error",
        requiresHumanApproval: true,
        mutatesCanonicalState: true,
        allowedNextCommands: ["diagnostics inspect"]
      }
    ]
  });
}

class NodeProjectionArtifactFileSystem {
  constructor(private readonly layout: ResolvedWorkspaceLayout) {}

  async exists(path: string): Promise<boolean> {
    this.assertProjectionPath(path);
    return new NodeWorkspaceFileSystem().exists(path);
  }

  async writeText(path: string, content: string): Promise<void> {
    this.assertProjectionPath(path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { encoding: "utf8", flag: "wx" });
  }

  async remove(path: string): Promise<void> {
    this.assertProjectionPath(path);
    await rm(path, { recursive: true, force: true });
  }

  async promoteDirectory(from: string, to: string): Promise<void> {
    this.assertProjectionPath(from);
    this.assertProjectionPath(to);
    if (!existsSync(to)) {
      await rename(from, to);
      return;
    }
    const backup = `${to}.prev-${randomUUID()}`;
    this.assertProjectionPath(backup);
    await rename(to, backup);
    try {
      await rename(from, to);
    } catch (error) {
      await rename(backup, to).catch(() => undefined);
      throw error;
    }
    await rm(backup, { recursive: true, force: true });
  }

  async availableBytes(path: string): Promise<number | undefined> {
    this.assertProjectionPath(path);
    return new NodeWorkspaceFileSystem().availableBytes(path);
  }

  private assertProjectionPath(path: string): void {
    const relativePath = relative(this.layout.projectionRoot, path);
    if (relativePath !== "" && (relativePath.startsWith("..") || isAbsolute(relativePath))) {
      throw new Error("Projection artifact path escaped projection root.");
    }
  }
}

function resolveProjectionBuilder(input: {
  readonly projectionName: string;
  readonly layout: ResolvedWorkspaceLayout;
  readonly workspaceId: string;
  readonly helixUrl?: string;
  readonly helixDatabase?: string;
}): { readonly builder: ProjectionBuilder; readonly close?: () => Promise<void> } {
  if (input.projectionName === "helix" || input.projectionName === "ontology-helix") {
    const helixUrl = input.helixUrl ?? process.env.CESTUS_HELIX_URL?.trim();
    if (!helixUrl) {
      return {
        builder: {
          projectionName: input.projectionName,
          async build() {
            throw new Error(
              "Helix projection rebuild requires --helix-url or CESTUS_HELIX_URL."
            );
          }
        }
      };
    }
    const databaseName = input.helixDatabase ?? process.env.CESTUS_HELIX_DATABASE?.trim() ?? input.workspaceId;
    const transport = new HttpHelixGraphTransport({ url: helixUrl, env: process.env });
    const embeddingProvider = resolveLocalEmbeddingProviderFromEnv(process.env);
    const embeddingCache = embeddingProvider === undefined
      ? undefined
      : resolveEmbeddingCacheFromEnv(input.layout.projectionRoot, process.env);
    return {
      builder: createHelixProjectionBuilder({
        projectionName: input.projectionName,
        databaseName,
        transport,
        blobStore: new FileBlobStore(input.layout.blobRoot),
        derivativeStore: new FileBlobStore(input.layout.derivativeRoot),
        ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
        ...(embeddingCache === undefined ? {} : { embeddingCache })
      }),
      close: () => transport.close()
    };
  }
  return { builder: defaultProjectionBuilder(input.projectionName) };
}

function defaultProjectionBuilder(projectionName: string): ProjectionBuilder {
  return {
    projectionName,
    async build(events) {
      return {
        "projection.json": JSON.stringify({
          schemaVersion: "workspace-ops.projection-placeholder.v1",
          projectionName,
          eventCount: events.length
        })
      };
    }
  };
}

function generatedRebuildId(): string {
  return `rb_${randomUUID().replaceAll("-", "_")}`;
}
