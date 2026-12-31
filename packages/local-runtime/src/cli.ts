import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  resolveLocalRuntimeConfig,
  type LocalRuntimeConfigInput,
  type ResolvedLocalRuntimeConfig
} from "./config.js";
import {
  readLocalRuntimeConfigFile,
  redactLocalRuntimeConfigFile,
  writeLocalRuntimeOnboardingConfig,
  type WriteLocalRuntimeOnboardingConfigInput
} from "./config-file.js";
import { createLocalRuntimeHttpHandler } from "./http-handler.js";
import { startLocalRuntimeServer } from "./server.js";
import { checkTailnetPreviewReadiness } from "./tailnet-preview-readiness.js";
import { assertTailnetAddress } from "./tailnet-address.js";
import { createPortableWorkspace, portableWorkspacePaths, readPortableWorkspaceManifest } from "../../workspace/src/index.js";
import { recordDefaultParseEngine } from "../../ingestion/src/parse-engine.js";
import { ensureDefaultResidentIdentity, type ResidentIdentityLifecycleDto } from "../../agent/src/identity-bootstrap.js";
import type { ActorRef } from "../../ontology/src/contracts.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { agentProviderSmokeResultSchema, runLiveNousProviderSmoke } from "./agent-provider-smoke.js";
import { filterReviewCandidates, groupReviewCandidates, type ReviewCandidate, type ReviewFacet } from "./ontology-review.js";

export interface LocalRuntimeCliDependencies {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly serve?: () => Promise<void>;
  readonly seedPrr?: () => Promise<unknown>;
  readonly agentStatus?: () => Promise<unknown>;
  readonly agentCreateTask?: (input: {
    readonly taskId: string;
    readonly title: string;
    readonly priority?: string;
    readonly evidenceIds?: readonly string[];
  }) => Promise<unknown>;
  readonly ontologyKnowledge?: () => Promise<unknown>;
  readonly ontologyCommand?: (body: unknown) => Promise<unknown>;
  readonly residentIdentityBootstrapForTest?: (input: {
    readonly ledger: SQLiteEventLedger;
    readonly workspaceId: string;
    readonly actor: ActorRef;
    readonly now: () => string;
  }) => Promise<ResidentIdentityLifecycleDto>;
}

export function parseOntologyReviewArgs(argv: readonly string[]) {
  const facet: { status?: string; document?: string; producer?: string; predicate?: string; entity?: string; source?: string } = {};
  let group: keyof ReviewFacet = "status";
  let decision: "accept" | "reject" | undefined;
  let rationale = "";
  let decisionId = `ontology_review_${randomUUID()}`;
  let entityId: string | undefined;
  const assertionIds: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = argv[index + 1];
    const take = () => {
      if (next === undefined || !next.trim() || next.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      index += 1;
      return next;
    };
    if (arg === "--status") facet.status = take();
    else if (arg === "--document") facet.document = take();
    else if (arg === "--producer") facet.producer = take();
    else if (arg === "--predicate") facet.predicate = take();
    else if (arg === "--entity") facet.entity = take();
    else if (arg === "--source") facet.source = take();
    else if (arg === "--group") {
      const value = take();
      if (!["status", "document", "producer", "predicate", "entity", "source"].includes(value)) throw new Error("Invalid review grouping.");
      group = value as keyof ReviewFacet;
    }
    else if (arg === "--accept") decision = "accept";
    else if (arg === "--reject") decision = "reject";
    else if (arg === "--rationale") rationale = take();
    else if (arg === "--decision-id") decisionId = take();
    else if (arg === "--entity-id") entityId = take();
    else if (arg === "--assertion") assertionIds.push(take());
    else throw new Error(`Unknown ontology-review argument: ${arg}`);
  }
  if (decision && !rationale.trim()) throw new Error("A review decision requires a rationale.");
  if (decision && !assertionIds.length) throw new Error("A review decision requires at least one --assertion.");
  if (new Set(assertionIds).size !== assertionIds.length) throw new Error("Review assertions must be distinct.");
  if (assertionIds.length > 80) throw new Error("Review at most 80 assertions per decision.");
  if (entityId && (decision !== "accept" || assertionIds.length !== 1)) throw new Error("--entity-id requires accepting exactly one entity proposal.");
  return { facet: facet as Partial<ReviewFacet>, group, decision, rationale, decisionId, entityId, assertionIds };
}

export function knowledgeCandidates(body: unknown): ReviewCandidate[] {
  const proposals = typeof body === "object" && body !== null && "proposals" in body && Array.isArray(body.proposals) ? body.proposals : [];
  return proposals.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const proposal = item as { assertionId?: string; proposalEventId?: string; reviewState?: string; predicate?: string; kind?: string; entityType?: string; subjectEntityId?: string; provenance?: { kind?: string; provider?: string }; evidence?: { evidenceId?: string }[] };
    if (!proposal.assertionId || !proposal.proposalEventId || !proposal.predicate || !proposal.kind) return [];
    return [{
      assertionId: proposal.assertionId,
      proposalEventId: proposal.proposalEventId,
      reviewState: proposal.reviewState ?? "proposed",
      predicate: proposal.predicate,
      kind: proposal.kind,
      ...(proposal.entityType === undefined ? {} : { entityType: proposal.entityType }),
      ...(proposal.subjectEntityId === undefined ? {} : { subjectEntityId: proposal.subjectEntityId }),
      provenanceKind: proposal.provenance?.kind ?? "manual",
      evidenceId: proposal.evidence?.[0]?.evidenceId ?? "unknown",
      producer: proposal.provenance?.kind === "provider" ? proposal.provenance.provider ?? "unknown" : "unknown"
    }];
  });
}

export async function runLocalRuntimeCli(
  argv: readonly string[],
  dependencies: LocalRuntimeCliDependencies = {}
): Promise<number> {
  const command = argv[0] ?? "serve";
  const stdout = dependencies.stdout ?? ((line: string) => console.log(line));
  const stderr = dependencies.stderr ?? ((line: string) => console.error(line));

  try {
    if (command === "configure") {
      const written = writeLocalRuntimeOnboardingConfig({
        ...configInputFrom(dependencies),
        ...resolveConfigureFlags(parseConfigureArgs(argv.slice(1)), dependencies)
      });
      stdout(
        JSON.stringify(
          {
            ok: true,
            configPath: written.path,
            config: redactLocalRuntimeConfigFile(written.config)
          },
          null,
          2
        )
      );
      return 0;
    }

    if (command === "create-workspace") {
      const createWorkspaceInput = parseCreateWorkspaceArgs(argv.slice(1));
      const workspace = createPortableWorkspace({
        ...createWorkspaceInput,
        rootDir: resolve(dependencies.cwd ?? process.cwd(), createWorkspaceInput.rootDir)
      });
      const ledger = new SQLiteEventLedger(workspace.paths.ledgerPath);
      try {
        const lifecycle = await (dependencies.residentIdentityBootstrapForTest ?? ensureDefaultResidentIdentity)({
          ledger,
          workspaceId: workspace.workspaceId,
          actor: { id: "actor_local_workspace_bootstrap", kind: "system", label: "Local Workspace Bootstrap" },
          now: () => new Date().toISOString()
        });
        if (lifecycle.state !== "ready") {
          throw new Error("Resident identity bootstrap failed.");
        }
        await recordDefaultParseEngine(ledger, workspace.workspaceId);
      } finally {
        ledger.close();
      }
      stdout(
        JSON.stringify(
          {
            ok: true,
            workspace
          },
          null,
          2
        )
      );
      return 0;
    }

    if (command === "config") {
      stdout(JSON.stringify(redactedConfig(dependencies), null, 2));
      return 0;
    }

    if (command === "tailnet-preview-check") {
      stdout(JSON.stringify(checkTailnetPreviewReadiness(configInputFrom(dependencies)), null, 2));
      return 0;
    }

    if (command === "seed-prr") {
      const result =
        dependencies.seedPrr === undefined ? await seedLocalPrr(dependencies) : await dependencies.seedPrr();
      stdout(JSON.stringify(result, null, 2));
      return 0;
    }

    if (command === "agent-status") {
      const result =
        dependencies.agentStatus === undefined
          ? await requestLocalAgent(dependencies, { method: "GET", url: "/api/agent/status" })
          : await dependencies.agentStatus();
      stdout(agentCliJson(result));
      return 0;
    }

    if (command === "agent-create-task") {
      const taskInput = parseAgentCreateTaskArgs(argv.slice(1));
      const result =
        dependencies.agentCreateTask === undefined
          ? await requestLocalAgent(dependencies, {
              method: "POST",
              url: "/api/agent/tasks",
              body: JSON.stringify(taskInput)
            })
          : await dependencies.agentCreateTask(taskInput);
      stdout(agentCliJson(result));
      return 0;
    }

    if (command === "agent-provider-smoke") {
      parseAgentProviderSmokeArgs(argv.slice(1));
      const result = agentProviderSmokeResultSchema.parse(await runLiveNousProviderSmoke({
        ...(dependencies.cwd === undefined ? { cwd: process.cwd() } : { cwd: dependencies.cwd }),
        ...(dependencies.env === undefined ? {} : { env: dependencies.env })
      }));
      stdout(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }

    if (command === "health") {
      const config = resolveLocalRuntimeConfig(configInputFrom(dependencies));
      const probeHost = config.http.host === "0.0.0.0" ? "127.0.0.1" : config.http.host === "::" ? "::1" : config.http.host;
      const host = probeHost.includes(":") ? `[${probeHost}]` : probeHost;
      try {
        const response = await fetch(`http://${host}:${config.http.port}/api/health`, {
          signal: AbortSignal.timeout(2500), redirect: "error"
        });
        const body = await response.json() as { backend?: unknown; ok?: unknown };
        if (body.backend !== "running" || typeof body.ok !== "boolean") throw new Error("Invalid health response");
        stdout(JSON.stringify(body, null, 2));
        return response.ok && body.ok ? 0 : 1;
      } catch {
        stdout(JSON.stringify({ ok: false, backend: "unreachable", diagnostic: {
          message: "Cestus did not answer its health check. Start the local runtime and check the configured host and port."
        } }, null, 2));
        return 1;
      }
    }

    if (command === "ontology-review") {
      const filters = parseOntologyReviewArgs(argv.slice(1));
      const readKnowledge = () => dependencies.ontologyKnowledge === undefined
        ? requestLocalAgent(dependencies, { method: "GET", url: "/api/ontology/knowledge" })
        : dependencies.ontologyKnowledge();
      const knowledge = await readKnowledge();
      const requested = new Set(filters.assertionIds);
      const filtered = filterReviewCandidates(knowledgeCandidates(knowledge), filters.facet)
        .filter(proposal => !requested.size || requested.has(proposal.assertionId));
      if (filters.decision) {
        const reviews = filtered.filter(proposal => proposal.reviewState === "proposed").map(proposal => ({
          assertionId: proposal.assertionId, proposalEventId: proposal.proposalEventId, action: filters.decision, rationale: filters.rationale,
          ...(filters.entityId && proposal.kind === "entity" ? { entityId: filters.entityId } : {})
        }));
        if (reviews.length !== filters.assertionIds.length) throw new Error("Not all selected proposals matched the review filters.");
        if (filters.entityId && !reviews[0]?.entityId) throw new Error("--entity-id requires an entity proposal.");
        const revision = typeof knowledge === "object" && knowledge !== null && "revision" in knowledge ? Number(knowledge.revision) : 0;
        const commandBody = { action: "review", decisionId: filters.decisionId, expectedRevision: revision, reviews };
        if (dependencies.ontologyCommand === undefined) await requestLocalAgent(dependencies, { method: "POST", url: "/api/ontology/commands", body: JSON.stringify(commandBody) });
        else await dependencies.ontologyCommand(commandBody);
      }
      stdout(JSON.stringify({ count: filtered.length, groups: groupReviewCandidates(filtered, filters.group), proposals: filtered }, null, 2));
      return 0;
    }

    if (command === "serve") {
      const serveFlags = parseServeArgs(argv.slice(1));
      if (dependencies.serve !== undefined) {
        await dependencies.serve();
        return 0;
      }

      const serveEnv = serveFlags.disableBootstrapSession
        ? { ...(dependencies.env ?? process.env), CESTUS_LOCAL_DISABLE_BOOTSTRAP_SESSION: "1" }
        : dependencies.env;
      const started = await startLocalRuntimeServer({
        ...(dependencies.cwd === undefined ? {} : { cwd: dependencies.cwd }),
        ...(serveEnv === undefined ? {} : { env: serveEnv })
      });
      stdout(
        `Cestus local runtime listening on http://${started.config.http.host}:${started.config.http.port}`
      );
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => { void started.close().then(() => process.exit(0)); });
      }
      for (const sessionUrl of started.sessionBootstrapUrls ?? []) {
        stdout(`Cestus browser session URL: ${sessionUrl}`);
      }
      return 0;
    }

    stderr("Unknown local runtime command.");
    return 1;
  } catch (error) {
    stderr(redactDiagnosticText(error instanceof Error ? error.message : String(error)));
    return 1;
  }
}

async function seedLocalPrr(dependencies: LocalRuntimeCliDependencies): Promise<unknown> {
  const config = resolveLocalRuntimeConfig({
    ...(dependencies.cwd === undefined ? {} : { cwd: dependencies.cwd }),
    env: {
      ...(dependencies.env ?? process.env),
      CESTUS_DEV_SEED_PRR: "true"
    }
  });
  const handler = createLocalRuntimeHttpHandler({
    config,
    actor: { id: "actor_local_seed", kind: "system", label: "Local Seed CLI" }
  });

  try {
    const response = await handler({
      method: "POST",
      url: "/api/dev/seed-prr",
      ...(config.http.authToken === undefined
        ? {}
        : { headers: { authorization: `Bearer ${config.http.authToken}` } })
    });
    return JSON.parse(response.body) as unknown;
  } finally {
    await handler.close();
  }
}

async function requestLocalAgent(
  dependencies: LocalRuntimeCliDependencies,
  request: { readonly method: string; readonly url: string; readonly body?: string }
): Promise<unknown> {
  const config = resolveLocalRuntimeConfig(configInputFrom(dependencies));
  const handler = createLocalRuntimeHttpHandler({
    config,
    actor: requireConfiguredOperator(config),
    recoverInterruptedDocumentProcessing: false
  });

  try {
    const response = await handler({
      ...request,
      ...(config.http.authToken === undefined
        ? {}
        : { headers: { authorization: `Bearer ${config.http.authToken}` } })
    });
    const body = JSON.parse(response.body) as unknown;
    if (response.status >= 400) {
      throw new Error(messageFromLocalRuntimeBody(body));
    }
    return body;
  } finally {
    await handler.close();
  }
}

function requireConfiguredOperator(config: ResolvedLocalRuntimeConfig): NonNullable<ResolvedLocalRuntimeConfig["operator"]> {
  if (!config.operator || !config.http.authToken) throw new Error("Run local:runtime:configure to establish the local operator first.");
  return config.operator;
}

function messageFromLocalRuntimeBody(body: unknown): string {
  if (typeof body !== "object" || body === null) {
    return "Local agent runtime request failed.";
  }

  const diagnostic = (body as { readonly diagnostic?: unknown }).diagnostic;
  if (typeof diagnostic === "object" && diagnostic !== null) {
    const message = (diagnostic as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }
  }

  return "Local agent runtime request failed.";
}

function redactedConfig(dependencies: LocalRuntimeCliDependencies): RedactedLocalRuntimeConfig {
  const config = resolveLocalRuntimeConfig(configInputFrom(dependencies));
  const { authToken: _authToken, ...http } = config.http;

  return {
    ...config,
    http:
      config.http.authToken === undefined
        ? http
        : {
            ...http,
            authToken: "[redacted]"
          }
  };
}

function configInputFrom(dependencies: LocalRuntimeCliDependencies): LocalRuntimeConfigInput {
  return {
    ...(dependencies.cwd === undefined ? {} : { cwd: dependencies.cwd }),
    ...(dependencies.env === undefined ? {} : { env: dependencies.env })
  };
}

type ConfigureFlags = Omit<WriteLocalRuntimeOnboardingConfigInput, "cwd" | "env">;

function parseConfigureArgs(argv: readonly string[]): ConfigureFlags {
  const options: {
    bindMode: ConfigureFlags["bindMode"];
    host?: string;
    port?: number;
    publicOrigin?: string;
    storageStrategy?: ConfigureFlags["storageStrategy"];
    sqlitePath?: string;
    appDataDir?: string;
    workspaceRoot?: string;
    expectedWorkspaceId?: string;
    distDir?: string;
    logDir?: string;
    devSeedEnabled?: boolean;
    disableBootstrapSession?: boolean;
    rotateAuthToken?: boolean;
    operatorLabel?: string;
  } = {
    bindMode: "loopback"
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--dev-seed") {
      options.devSeedEnabled = true;
      continue;
    }
    if (arg === "--no-dev-seed") {
      options.devSeedEnabled = false;
      continue;
    }
    if (arg === "--disable-bootstrap-session") {
      options.disableBootstrapSession = true;
      continue;
    }
    if (arg === "--no-disable-bootstrap-session") {
      options.disableBootstrapSession = false;
      continue;
    }
    if (arg === "--rotate-auth-token") {
      options.rotateAuthToken = true;
      continue;
    }

    if (arg === "--operator-label") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.operatorLabel = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--bind") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.bindMode = parseConfigureBindMode(value);
      index = nextIndex;
      continue;
    }
    if (arg === "--host") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.host = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--port") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.port = parseConfigurePort(value);
      index = nextIndex;
      continue;
    }
    if (arg === "--public-origin") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.publicOrigin = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--storage") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.storageStrategy = parseConfigureStorageStrategy(value);
      index = nextIndex;
      continue;
    }
    if (arg === "--sqlite-path") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.sqlitePath = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--app-data-dir") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.appDataDir = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--workspace") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.workspaceRoot = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--workspace-id") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.expectedWorkspaceId = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--ui-dist-dir") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.distDir = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--log-dir") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.logDir = value;
      index = nextIndex;
      continue;
    }

    throw new Error(
      arg.startsWith("--") ? `Unknown configure flag: ${arg}` : `Unexpected configure argument: ${arg}`
    );
  }

  return {
    bindMode: options.bindMode,
    ...(options.operatorLabel === undefined ? {} : { operatorLabel: options.operatorLabel }),
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.publicOrigin === undefined ? {} : { publicOrigin: options.publicOrigin }),
    ...(options.storageStrategy === undefined ? {} : { storageStrategy: options.storageStrategy }),
    ...(options.sqlitePath === undefined ? {} : { sqlitePath: options.sqlitePath }),
    ...(options.appDataDir === undefined ? {} : { appDataDir: options.appDataDir }),
    ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
    ...(options.expectedWorkspaceId === undefined ? {} : { expectedWorkspaceId: options.expectedWorkspaceId }),
    ...(options.distDir === undefined ? {} : { distDir: options.distDir }),
    ...(options.logDir === undefined ? {} : { logDir: options.logDir }),
    ...(options.devSeedEnabled === undefined ? {} : { devSeedEnabled: options.devSeedEnabled }),
    ...(options.disableBootstrapSession === undefined
      ? {}
      : { disableBootstrapSession: options.disableBootstrapSession }),
    ...(options.rotateAuthToken === undefined ? {} : { rotateAuthToken: options.rotateAuthToken })
  };
}

function parseServeArgs(argv: readonly string[]): { readonly disableBootstrapSession: boolean } {
  let disableBootstrapSession = false;
  for (const arg of argv) {
    if (arg === "--disable-bootstrap-session") {
      disableBootstrapSession = true;
      continue;
    }
    throw new Error(
      arg.startsWith("--") ? `Unknown serve flag: ${arg}` : `Unexpected serve argument: ${arg}`
    );
  }
  return { disableBootstrapSession };
}

function resolveConfigureFlags(
  flags: ConfigureFlags,
  dependencies: LocalRuntimeCliDependencies
): ConfigureFlags {
  if (flags.bindMode === "tailnet") {
    assertTailnetAddress(flags.host);
  }
  if (flags.expectedWorkspaceId !== undefined) {
    return flags;
  }

  const existing = readLocalRuntimeConfigFile(configInputFrom(dependencies));
  const effectiveStorageStrategy = flags.storageStrategy ?? existing?.storage?.strategy;
  if (effectiveStorageStrategy !== "portable-workspace") {
    return flags;
  }

  const effectiveWorkspaceRoot = flags.workspaceRoot ?? existing?.storage?.workspaceRoot;
  if (effectiveWorkspaceRoot === undefined) {
    return flags;
  }

  if (
    existing?.storage?.strategy === "portable-workspace" &&
    existing.storage.expectedWorkspaceId !== undefined &&
    workspaceRootsMatch(effectiveWorkspaceRoot, existing.storage.workspaceRoot, dependencies)
  ) {
    return {
      ...flags,
      expectedWorkspaceId: existing.storage.expectedWorkspaceId
    };
  }

  const rootDir = resolve(dependencies.cwd ?? process.cwd(), effectiveWorkspaceRoot);
  try {
    const manifest = readPortableWorkspaceManifest({
      manifestPath: portableWorkspacePaths(rootDir).manifestPath
    });
    return {
      ...flags,
      expectedWorkspaceId: manifest.workspaceId
    };
  } catch {
    throw new Error(
      "portable-workspace configure requires --workspace-id or a readable workspace manifest"
    );
  }
}

function workspaceRootsMatch(
  effectiveWorkspaceRoot: string,
  existingWorkspaceRoot: string | undefined,
  dependencies: LocalRuntimeCliDependencies
): boolean {
  if (existingWorkspaceRoot === undefined) {
    return false;
  }
  const cwd = dependencies.cwd ?? process.cwd();
  return resolve(cwd, effectiveWorkspaceRoot) === resolve(cwd, existingWorkspaceRoot);
}

function parseCreateWorkspaceArgs(argv: readonly string[]) {
  const options: {
    rootDir?: string;
    workspaceId?: string;
    label?: string;
    createdAt?: string;
    createdBy?: string;
    coreVersion?: string;
    description?: string;
  } = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--workspace") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.rootDir = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--workspace-id") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.workspaceId = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--label") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.label = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--created-at") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.createdAt = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--created-by") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.createdBy = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--core-version") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.coreVersion = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--description") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.description = value;
      index = nextIndex;
      continue;
    }
    throw new Error(
      arg.startsWith("--") ? `Unknown create-workspace flag: ${arg}` : `Unexpected create-workspace argument: ${arg}`
    );
  }

  if (options.rootDir === undefined) {
    throw new Error("create-workspace requires --workspace <root>");
  }
  if (options.label === undefined) {
    throw new Error("create-workspace requires --label <label>");
  }

  const workspaceId = options.workspaceId ?? generatedWorkspaceId();
  return {
    rootDir: options.rootDir,
    workspaceId,
    label: options.label,
    createdBy: options.createdBy ?? "cestus-local-runtime",
    ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
    ...(options.coreVersion === undefined ? {} : { coreVersion: options.coreVersion }),
    ...(options.description === undefined ? {} : { description: options.description })
  };
}

function parseAgentCreateTaskArgs(argv: readonly string[]): {
  readonly taskId: string;
  readonly title: string;
  readonly priority?: string;
  readonly evidenceIds?: readonly string[];
} {
  const options: {
    taskId?: string;
    title?: string;
    priority?: string;
    evidenceIds: string[];
  } = { evidenceIds: [] };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--task-id") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.taskId = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--title") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.title = value;
      index = nextIndex;
      continue;
    }
    if (arg === "--priority") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.priority = parseAgentTaskPriority(value);
      index = nextIndex;
      continue;
    }
    if (arg === "--evidence") {
      const { value, nextIndex } = readFlagValue(argv, index, arg);
      options.evidenceIds.push(value);
      index = nextIndex;
      continue;
    }

    throw new Error(
      arg.startsWith("--") ? "Unknown agent-create-task flag." : "Unexpected agent-create-task argument."
    );
  }

  if (options.taskId === undefined) {
    throw new Error("agent-create-task requires --task-id <id>");
  }
  if (options.title === undefined) {
    throw new Error("agent-create-task requires --title <title>");
  }

  if (options.evidenceIds.length > 0 && new Set(options.evidenceIds).size !== options.evidenceIds.length) {
    throw new Error("agent-create-task --evidence values must be unique");
  }

  return {
    taskId: options.taskId,
    title: options.title,
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.evidenceIds.length === 0 ? {} : { evidenceIds: options.evidenceIds })
  };
}

function parseAgentTaskPriority(value: string): string {
  if (value === "normal" || value === "high" || value === "low") {
    return value;
  }
  throw new Error("agent-create-task --priority must be one of normal, high, or low");
}

function parseAgentProviderSmokeArgs(argv: readonly string[]): void {
  for (const arg of argv) {
    if (arg !== "--json") {
      throw new Error("Unknown agent-provider-smoke flag.");
    }
  }
}

function generatedWorkspaceId(): string {
  return `ws_${randomUUID().replaceAll("-", "_")}`;
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  flag: string
): { readonly value: string; readonly nextIndex: number } {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value, nextIndex: index + 1 };
}

function parseConfigureBindMode(value: string): ConfigureFlags["bindMode"] {
  if (value === "loopback" || value === "tailnet" || value === "lan") {
    return value;
  }
  throw new Error("Configure --bind must be one of loopback, tailnet, or lan");
}

function parseConfigureStorageStrategy(value: string): ConfigureFlags["storageStrategy"] {
  if (
    value === "repo-local" ||
    value === "explicit-path" ||
    value === "app-data" ||
    value === "portable-workspace"
  ) {
    return value;
  }
  throw new Error(
    "Configure --storage must be one of repo-local, explicit-path, app-data, or portable-workspace"
  );
}

function parseConfigurePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid configure port: ${value}`);
  }
  return port;
}

function agentCliJson(value: unknown): string {
  return JSON.stringify(sanitizeAgentCliOutput(value), null, 2);
}

function sanitizeAgentCliOutput(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactSecretText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[redacted]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAgentCliOutput(item, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable) {
      continue;
    }

    const sanitizedKey = redactSecretText(key);
    sanitized[sanitizedKey] = "value" in descriptor
      ? sanitizeAgentCliOutput(descriptor.value, seen)
      : "[redacted]";
  }
  return sanitized;
}

function redactSecretText(value: string): string {
  const redacted = value
    .replace(/(?:^|[^a-z0-9])sk[._-](?:live|test|proj)[\w._~+/=-]*/gi, (match) =>
      match.startsWith("s") || match.startsWith("S") ? "[redacted]" : `${match.slice(0, 1)}[redacted]`
    )
    .replace(
      /\b[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|PRIVATE_KEY)[A-Z0-9_]*\b(?:=[^\s,;]+)?/g,
      "[redacted]"
    )
    .replace(
      /\b(?:access[\s._-]*bearer|api[\s._-]*key|authorization|bearer|password|private[\s._-]*key|client[\s._-]*secret|refresh[\s._-]*secret|session[\s._-]*secret|oauth|credential)(?:\s*[:=]\s*|\s+)[^\s,;]+/gi,
      "[redacted]"
    );

  if (redacted !== value) {
    return redacted;
  }

  if (/\b(?:bearer|password|private[\s._-]*key|access[\s._-]*token|api[\s._-]*key)\b/i.test(redacted)) {
    return "[redacted]";
  }

  return redacted;
}

function redactDiagnosticText(value: string): string {
  const redacted = redactSecretText(value);
  if (redacted !== value) {
    return redacted;
  }

  if (/\b(?:bearer|password|private[\s._-]*key)\b/i.test(redacted)) {
    return "Local runtime command failed with a redacted diagnostic.";
  }

  return redacted;
}

type RedactedLocalRuntimeConfig = Omit<ResolvedLocalRuntimeConfig, "http"> & {
  readonly http: Omit<ResolvedLocalRuntimeConfig["http"], "authToken"> & {
    readonly authToken?: "[redacted]";
  };
};

const entrypoint = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

if (import.meta.url === entrypoint) {
  const exitCode = await runLocalRuntimeCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
