import { pathToFileURL } from "node:url";
import { resolveModels, runBattery } from "./run-battery.js";

export interface BatteryCliOptions {
  readonly suite: "dev" | "held-out";
  readonly models: readonly string[];
  readonly samples: number;
  readonly concurrency: number;
  readonly blind: boolean;
  readonly out: string;
}

export function parseBatteryArgs(args: readonly string[]): BatteryCliOptions {
  let suite: "dev" | "held-out" | undefined;
  let models: string[] = [];
  let samples = 3;
  let concurrency = 1;
  let blind = false;
  let out: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];
    switch (arg) {
      case "--suite":
        if (next !== "dev" && next !== "held-out") throw new Error("--suite must be dev or held-out.");
        suite = next;
        index += 1;
        break;
      case "--models":
        if (next === undefined || next.length === 0) throw new Error("--models needs a comma-separated list.");
        models = next.split(",").map((model) => model.trim()).filter((model) => model.length > 0);
        index += 1;
        break;
      case "--samples":
        samples = requireInteger(next, "--samples");
        index += 1;
        break;
      case "--concurrency":
        concurrency = requireInteger(next, "--concurrency");
        index += 1;
        break;
      case "--blind":
        blind = true;
        break;
      case "--out":
        if (next === undefined || next.length === 0) throw new Error("--out needs a path.");
        out = next;
        index += 1;
        break;
      default:
        throw new Error(`Unknown argument ${arg ?? ""}.`);
    }
  }
  if (suite === undefined || out === undefined) {
    throw new Error("Usage: tsx scripts/model-battery/cli.ts --suite dev|held-out --out SCORECARD.json [--models a,b] [--samples 3] [--concurrency 1] [--blind]");
  }
  return { suite, models: resolveModels(models), samples, concurrency, blind, out };
}

function requireInteger(value: string | undefined, flag: string): number {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) throw new Error(`${flag} must be a positive integer.`);
  return Number(value);
}

async function main(): Promise<void> {
  const options = parseBatteryArgs(process.argv.slice(2));
  const written = await runBattery(options);
  console.log(`${written.jsonPath}\n${written.markdownPath}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
