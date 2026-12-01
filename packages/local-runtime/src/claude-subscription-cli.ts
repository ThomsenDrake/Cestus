import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";
import { ProviderInvocationError } from "../../agent/src/provider.js";

const status = z.object({
  loggedIn: z.literal(true), authMethod: z.literal("claude.ai"),
  apiProvider: z.literal("firstParty"), subscriptionType: z.enum(["pro", "max"]),
  configDirectory: z.string()
});
const result = z.object({
  type: z.literal("result"), subtype: z.literal("success"), is_error: z.literal(false), num_turns: z.literal(1),
  structured_output: z.unknown(),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
  modelUsage: z.record(z.string(), z.unknown())
});
const isolationFlags = [
  "--safe-mode", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--settings", '{"disableAllHooks":true}', "--no-session-persistence", "--setting-sources", ""
];

export class ClaudeSubscriptionCli {
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async check() {
    return this.isolated(undefined, async () => {});
  }

  async invoke(input: {
    readonly model: string; readonly systemPrompt: string; readonly prompt: string;
    readonly schema: string; readonly maxResponseBytes: number; readonly signal: AbortSignal;
    readonly beforeTransfer: () => Promise<void>;
  }) {
    return this.isolated(input.signal, async (binary, cwd, env) => {
      await input.beforeTransfer();
      await rejectManagedPolicy();
      input.signal.throwIfAborted();
      let raw: string;
      try {
        raw = await run(binary, [
          "-p", ...isolationFlags, "--max-turns", "1", "--model", input.model, "--system-prompt", input.systemPrompt,
          "--output-format", "json", "--json-schema", input.schema
        ], cwd, env, input.maxResponseBytes, input.signal, input.prompt);
      } catch {
        throw new ProviderInvocationError("completion-unknown");
      }
      const parsed = result.safeParse(parseJson(raw));
      if (!parsed.success || Object.keys(parsed.data.modelUsage).length !== 1 || !Object.hasOwn(parsed.data.modelUsage, input.model)) {
        throw new ProviderInvocationError("invalid-response");
      }
      return { output: parsed.data.structured_output, usage: {
        inputUnits: parsed.data.usage.input_tokens, outputUnits: parsed.data.usage.output_tokens
      } };
    });
  }

  private async isolated<T>(signal: AbortSignal | undefined, operation: (binary: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<T>) {
    if (process.platform !== "linux") throw new Error("Isolated Claude subscription support requires Linux.");
    signal?.throwIfAborted();
    await rejectManagedPolicy();
    const binary = await resolveBinary(this.env);
    const authHome = this.env.CESTUS_AGENT_CLAUDE_AUTH_HOME ?? (this.env.HOME ? join(this.env.HOME, ".claude") : undefined);
    if (!authHome || !isAbsolute(authHome)) throw new Error("Sign in to the official Claude Code CLI.");
    const directory = await mkdtemp(join(tmpdir(), "cestus-claude-"));
    try {
      const cwd = join(directory, "cwd");
      const config = join(directory, "config");
      await mkdir(cwd, { mode: 0o700 });
      await mkdir(config, { mode: 0o700 });
      await copyAuthentication(authHome, config);
      const env = {
        HOME: directory, CLAUDE_CONFIG_DIR: config, PATH: this.env.PATH ?? "",
        DISABLE_TELEMETRY: "1", DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
      };
      let auth: unknown;
      try {
        const help = await run(binary, ["--help"], cwd, env, 131_072, signal);
        if (isolationFlags.filter(flag => flag.startsWith("--")).some(flag => !help.includes(flag))) throw new Error();
        auth = parseJson(await run(binary, ["auth", "status"], cwd, env, 16_384, signal));
      } catch {
        throw new Error("Claude CLI isolation or subscription sign-in could not be verified.");
      }
      const verified = status.safeParse(auth);
      if (!verified.success || verified.data.configDirectory !== config) {
        throw new Error("Claude requires an isolated first-party Pro or Max subscription login; no API fallback.");
      }
      return await operation(binary, cwd, env);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

async function copyAuthentication(authHome: string, config: string): Promise<void> {
  try {
    const source = join(authHome, ".credentials.json");
    const info = await lstat(source);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1_048_576 || info.uid !== process.getuid?.()) throw new Error();
    await copyFile(source, join(config, ".credentials.json"), constants.COPYFILE_EXCL);
  } catch {
    throw new Error("Private Claude subscription sign-in file is unavailable.");
  }
}

async function rejectManagedPolicy(): Promise<void> {
  for (const name of ["managed-settings.json", "managed-settings.d", "managed-mcp.json"]) {
    try {
      await lstat(join("/etc/claude-code", name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    throw new Error("Claude managed policy cannot be isolated.");
  }
}

async function resolveBinary(env: NodeJS.ProcessEnv): Promise<string> {
  const configured = env.CESTUS_AGENT_CLAUDE_BIN ?? "claude";
  const paths = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const candidates = isAbsolute(configured) ? [configured] : paths.map(directory => join(directory, configured));
  for (const path of candidates) {
    try { await access(path, constants.X_OK); return await realpath(path); } catch { /* try the next path */ }
  }
  throw new Error("Official Claude Code CLI is unavailable.");
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
}

function run(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, maxBuffer: number, signal?: AbortSignal, stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, {
      cwd, env, maxBuffer, timeout: stdin === undefined ? 10_000 : 120_000, killSignal: "SIGKILL",
      ...(signal === undefined ? {} : { signal })
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });
}
