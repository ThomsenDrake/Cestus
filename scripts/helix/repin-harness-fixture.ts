import { pathToFileURL } from "node:url";
import { runRepinFromArgv } from "../../packages/agent/src/repin-harness-fixture.js";

const entrypoint = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

if (import.meta.url === entrypoint) {
  process.exitCode = await runRepinFromArgv(process.argv.slice(2));
}
