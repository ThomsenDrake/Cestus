import { HttpHelixGraphTransport } from "../../helix-contrib/src/index.js";
import { syncLedgerToHelix } from "../../ontology/src/helix-adapter.js";
import {
  resolveEmbeddingCacheFromEnv,
  resolveLocalEmbeddingProviderFromEnv
} from "../../ontology/src/helix-embeddings.js";
import {
  formatIngestionCliUsage,
  handleIngestionCommand,
  normalizeIngestionCliArgs
} from "./cli.js";
import { runProducerAttributionCli } from "./producer-attribution-cli.js";
import { ProducerAttributionError } from "./producer-attribution.js";

export async function runIngestionCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const normalized = normalizeIngestionCliArgs(argv);
  if (normalized.kind === "help") {
    await writeOutput(`${formatIngestionCliUsage("cestus-ingest")}\n`);
    return 0;
  }

  if (normalized.command === "attribute-producer") {
    let output: string;
    let exitCode = 0;
    try {
      output = `${JSON.stringify(await runProducerAttributionCli(normalized.argv), null, 2)}\n`;
    } catch (error) {
      const message = error instanceof ProducerAttributionError ? error.message
        : "Producer attribution failed. Check the command arguments or ledger, then rerun --dry-run.";
      output = `${JSON.stringify({ ok: false, error: { code: "INGESTION_PRODUCER_ATTRIBUTION_REFUSED", message } }, null, 2)}\n`;
      exitCode = 1;
    }
    await writeOutput(output);
    return exitCode;
  }

  if (isPureCliCommand(normalized.command)) {
    const output = await handleIngestionCommand({
      command: normalized.command,
      argv: normalized.argv
    });
    await writeOutput(output);
    return JSON.parse(output).ok === true ? 0 : 1;
  }

  const {
    createIngestionRuntime,
    createLegacyImportRuntime,
    createPortableIngestionMountResolver
  } = await import("./index.js");

  const helixUrl = process.env.CESTUS_HELIX_URL?.trim();
  const helixDatabaseOverride = process.env.CESTUS_HELIX_DATABASE?.trim();

  const output = await handleIngestionCommand({
    command: normalized.command,
    argv: normalized.argv,
    mountResolver: createPortableIngestionMountResolver(),
    runtimeFactory: ({ mountedWorkspace }) => createIngestionRuntime({
      mountedWorkspace,
      actor: { id: "actor_ingestion_cli", kind: "human", label: "Ingestion CLI" },
      ...(helixUrl
        ? {
            afterLedgerCommit: async (workspace) => {
              const databaseName = helixDatabaseOverride || workspace.workspaceId;
              const transport = new HttpHelixGraphTransport({ url: helixUrl, env: process.env });
              const embeddingProvider = resolveLocalEmbeddingProviderFromEnv(process.env);
              const embeddingCache = embeddingProvider === undefined
                ? undefined
                : resolveEmbeddingCacheFromEnv(workspace.projectionCacheRoot, process.env);
              try {
                const synced = await syncLedgerToHelix({
                  transport,
                  databaseName,
                  ledger: workspace.ledger,
                  ...(workspace.projectionCacheRoot === undefined ? {} : { projectionRoot: workspace.projectionCacheRoot }),
                  blobStore: workspace.blobStore,
                  derivativeStore: workspace.derivativeStore,
                  ...(embeddingProvider === undefined ? {} : { embeddingProvider }),
                  ...(embeddingCache === undefined ? {} : { embeddingCache })
                });
                return {
                  ok: true,
                  stale: false,
                  databaseName: synced.databaseName,
                  endpoint: synced.endpoint,
                  ledgerEventCount: synced.ledgerEventCount
                };
              } finally {
                await transport.close();
              }
            }
          }
        : {})
    }),
    legacyRuntimeFactory: ({ mountedWorkspace }) => createLegacyImportRuntime({
      mountedWorkspace,
      actor: { id: "actor_legacy_cli", kind: "human", label: "Legacy CLI" }
    })
  });
  await writeOutput(output);
  return JSON.parse(output).ok === true ? 0 : 1;
}

function writeOutput(output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(output, error => error ? reject(error) : resolve());
  });
}

function isPureCliCommand(command: string): boolean {
  return command === "summary-json" ||
    command === "legacy-artifact-ask-json" ||
    command === "legacy artifact-ask";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runIngestionCli().then((code) => { process.exitCode = code; });
}
