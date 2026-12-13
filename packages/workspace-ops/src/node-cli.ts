import { pathToFileURL } from "node:url";
import { finishHelixCliWriteOnInterrupt } from "../../ontology/src/helix-adapter.js";
import { runWorkspaceOpsCli } from "./cli.js";
import { runNodeWorkspaceOperation } from "./node-runner.js";

const operations = {
  verifyWorkspace: runNodeWorkspaceOperation,
  diskUsage: runNodeWorkspaceOperation,
  detectDrive: runNodeWorkspaceOperation,
  projectionRebuildReadiness: runNodeWorkspaceOperation,
  projectionRebuild: (context: Parameters<typeof runNodeWorkspaceOperation>[0]) =>
    finishHelixCliWriteOnInterrupt(() => runNodeWorkspaceOperation(context)),
  diagnosticsInspect: runNodeWorkspaceOperation,
  manifestExport: runNodeWorkspaceOperation,
  backupCheck: runNodeWorkspaceOperation
};

const entrypoint = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

if (import.meta.url === entrypoint) {
  const exitCode = await runWorkspaceOpsCli(process.argv.slice(2), { operations });
  process.exitCode = exitCode;
}
