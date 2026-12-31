import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { assertPublicOriginLoopbackOnly, parsePublicOrigin } from "./public-origin.js";
import { assertTailnetAddress } from "./tailnet-address.js";

export interface LocalRuntimeConfigFile {
  readonly operator?: { readonly id: string; readonly label: string };
  readonly storage?: {
    readonly strategy?: "repo-local" | "explicit-path" | "app-data" | "portable-workspace";
    readonly sqlitePath?: string;
    readonly appDataDir?: string;
    readonly workspaceRoot?: string;
    readonly expectedWorkspaceId?: string;
  };
  readonly http?: {
    readonly host?: string;
    readonly port?: number;
    readonly bindMode?: "loopback" | "tailnet" | "lan";
    readonly publicOrigin?: string;
    readonly authToken?: string;
    readonly devSeedEnabled?: boolean;
    readonly disableBootstrapSession?: boolean;
  };
  readonly staticUi?: {
    readonly distDir?: string;
  };
  readonly logs?: {
    readonly dir?: string;
  };
  readonly helix?: {
    readonly url?: string;
    readonly databaseName?: string;
  };
}

export interface WriteLocalRuntimeOnboardingConfigInput {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly bindMode: "loopback" | "tailnet" | "lan";
  readonly host?: string;
  readonly port?: number;
  readonly publicOrigin?: string;
  readonly storageStrategy?: "repo-local" | "explicit-path" | "app-data" | "portable-workspace";
  readonly sqlitePath?: string;
  readonly appDataDir?: string;
  readonly workspaceRoot?: string;
  readonly expectedWorkspaceId?: string;
  readonly distDir?: string;
  readonly logDir?: string;
  readonly devSeedEnabled?: boolean;
  readonly disableBootstrapSession?: boolean;
  readonly rotateAuthToken?: boolean;
  readonly operatorLabel?: string;
}

export interface LocalRuntimeConfigFileInput {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly repairSecretPermissions?: boolean;
}

export interface WrittenLocalRuntimeOnboardingConfig {
  readonly path: string;
  readonly config: LocalRuntimeConfigFile;
}

export function resolveLocalRuntimeConfigFilePath(input: LocalRuntimeConfigFileInput = {}): string {
  const cwd = resolve(input.cwd ?? process.cwd());
  const env = input.env ?? process.env;
  const explicitPath = normalizeOptional(env.CESTUS_LOCAL_CONFIG_PATH);
  return explicitPath === undefined ? resolve(cwd, ".cestus/local/runtime.config.json") : resolvePath(cwd, explicitPath);
}

export function readLocalRuntimeConfigFile(
  input: LocalRuntimeConfigFileInput = {}
): LocalRuntimeConfigFile | undefined {
  const path = resolveLocalRuntimeConfigFilePath(input);
  if (!existsSync(path)) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Invalid local runtime config JSON. Repair the configured file without sharing its contents.");
  }

  const config = parseLocalRuntimeConfigFile(parsed, path);
  if (input.repairSecretPermissions !== false) {
    repairSecretConfigPermissions(path, config);
  }
  return config;
}

export function writeLocalRuntimeOnboardingConfig(
  input: WriteLocalRuntimeOnboardingConfigInput
): WrittenLocalRuntimeOnboardingConfig {
  validateOnboardingInput(input);
  const path = resolveLocalRuntimeConfigFilePath(input);
  const existing = readLocalRuntimeConfigFile(input) ?? {};
  const config = mergeOnboardingConfig(existing, input);
  validateWritableConfig(config);
  parseLocalRuntimeConfigFile(config, path);

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);

  return Object.freeze({
    path,
    config
  });
}

export function redactLocalRuntimeConfigFile(
  config: LocalRuntimeConfigFile | undefined
): LocalRuntimeConfigFile | undefined {
  if (config === undefined) {
    return undefined;
  }

  return Object.freeze({
    ...(config.operator === undefined ? {} : { operator: Object.freeze({ ...config.operator }) }),
    ...(config.storage === undefined ? {} : { storage: Object.freeze({ ...config.storage }) }),
    ...(config.http === undefined
      ? {}
      : {
          http: Object.freeze({
            ...config.http,
            ...(config.http.authToken === undefined ? {} : { authToken: "[redacted]" })
          })
        }),
    ...(config.staticUi === undefined ? {} : { staticUi: Object.freeze({ ...config.staticUi }) }),
    ...(config.logs === undefined ? {} : { logs: Object.freeze({ ...config.logs }) }),
    ...(config.helix === undefined ? {} : { helix: Object.freeze({ ...config.helix }) })
  });
}

function mergeOnboardingConfig(
  existing: LocalRuntimeConfigFile,
  input: WriteLocalRuntimeOnboardingConfigInput
): LocalRuntimeConfigFile {
  const storage = mergeStorageConfig(existing, input);
  const http = mergeHttpConfig(existing, input);
  const staticUi = {
    ...(existing.staticUi ?? {}),
    ...(input.distDir === undefined ? {} : { distDir: input.distDir })
  };
  const logs = {
    ...(existing.logs ?? {}),
    ...(input.logDir === undefined ? {} : { dir: input.logDir })
  };

  return Object.freeze({
    operator: Object.freeze({
      id: existing.operator?.id ?? `operator_${randomUUID()}`,
      label: input.operatorLabel?.trim() || existing.operator?.label || "Local operator"
    }),
    ...(storage === undefined ? {} : { storage: Object.freeze(storage) }),
    http: Object.freeze(http),
    ...(Object.keys(staticUi).length === 0 ? {} : { staticUi: Object.freeze(staticUi) }),
    ...(Object.keys(logs).length === 0 ? {} : { logs: Object.freeze(logs) })
  });
}

function mergeStorageConfig(
  existing: LocalRuntimeConfigFile,
  input: WriteLocalRuntimeOnboardingConfigInput
): LocalRuntimeConfigFile["storage"] {
  const workspaceRootChanged = workspaceRootChangedFor(existing.storage ?? {}, input);
  if (input.storageStrategy !== undefined) {
    return storageConfigForStrategy(existing.storage ?? {}, input.storageStrategy, input, workspaceRootChanged);
  }

  const { expectedWorkspaceId: _staleExpectedWorkspaceId, ...existingStorageWithoutExpectedId } =
    existing.storage ?? {};
  const baseStorage = workspaceRootChanged ? existingStorageWithoutExpectedId : existing.storage ?? {};
  const storage = {
    ...baseStorage,
    ...(input.sqlitePath === undefined ? {} : { sqlitePath: input.sqlitePath }),
    ...(input.appDataDir === undefined ? {} : { appDataDir: input.appDataDir }),
    ...(input.workspaceRoot === undefined ? {} : { workspaceRoot: input.workspaceRoot }),
    ...(input.expectedWorkspaceId === undefined ? {} : { expectedWorkspaceId: input.expectedWorkspaceId })
  };

  return Object.keys(storage).length === 0 ? undefined : storage;
}

function storageConfigForStrategy(
  existing: NonNullable<LocalRuntimeConfigFile["storage"]>,
  strategy: NonNullable<WriteLocalRuntimeOnboardingConfigInput["storageStrategy"]>,
  input: WriteLocalRuntimeOnboardingConfigInput,
  workspaceRootChanged: boolean
): NonNullable<LocalRuntimeConfigFile["storage"]> {
  if (strategy === "repo-local") {
    return { strategy };
  }

  if (strategy === "explicit-path") {
    const sqlitePath = input.sqlitePath ?? existing.sqlitePath;
    return {
      strategy,
      ...(sqlitePath === undefined ? {} : { sqlitePath })
    };
  }

  if (strategy === "app-data") {
    const appDataDir = input.appDataDir ?? existing.appDataDir;
    return {
      strategy,
      ...(appDataDir === undefined ? {} : { appDataDir })
    };
  }

  const workspaceRoot = input.workspaceRoot ?? existing.workspaceRoot;
  const expectedWorkspaceId =
    input.expectedWorkspaceId ?? (workspaceRootChanged ? undefined : existing.expectedWorkspaceId);
  return {
    strategy,
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(expectedWorkspaceId === undefined ? {} : { expectedWorkspaceId })
  };
}

function workspaceRootChangedFor(
  existing: NonNullable<LocalRuntimeConfigFile["storage"]>,
  input: WriteLocalRuntimeOnboardingConfigInput
): boolean {
  return (
    input.workspaceRoot !== undefined &&
    existing.workspaceRoot !== undefined &&
    input.workspaceRoot !== existing.workspaceRoot
  );
}

function mergeHttpConfig(
  existing: LocalRuntimeConfigFile,
  input: WriteLocalRuntimeOnboardingConfigInput
): NonNullable<LocalRuntimeConfigFile["http"]> {
  const { publicOrigin: existingPublicOrigin, ...existingHttpWithoutPublicOrigin } = existing.http ?? {};
  const publicOrigin =
    input.publicOrigin !== undefined
      ? parsePublicOrigin(input.publicOrigin)
      : input.bindMode === "loopback"
        ? existingPublicOrigin
        : undefined;
  const http: {
    host?: string;
    port?: number;
    bindMode: "loopback" | "tailnet" | "lan";
    publicOrigin?: string;
    authToken?: string;
    devSeedEnabled?: boolean;
    disableBootstrapSession?: boolean;
  } = {
    ...existingHttpWithoutPublicOrigin,
    bindMode: input.bindMode,
    ...(input.host === undefined ? {} : { host: input.host }),
    ...(input.port === undefined ? {} : { port: input.port }),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    ...(input.devSeedEnabled === undefined ? {} : { devSeedEnabled: input.devSeedEnabled }),
    ...(input.disableBootstrapSession === undefined
      ? {}
      : { disableBootstrapSession: input.disableBootstrapSession })
  };

  return {
    ...http,
    ...(input.bindMode === "loopback" ? { host: input.host ?? "127.0.0.1" } : {}),
    authToken:
      input.rotateAuthToken === true || http.authToken === undefined ? generateAuthToken() : http.authToken
  };
}

function parseLocalRuntimeConfigFile(value: unknown, path: string): LocalRuntimeConfigFile {
  const root = expectObject(value, "local runtime config");
  assertAllowedKeys(root, ["storage", "http", "staticUi", "logs", "operator", "helix"], "local runtime config");

  const operator = parseOptionalSection(root, "operator", path, (record, path) => {
    assertAllowedKeys(record, ["id", "label"], "operator");
    const id = parseOptionalString(record, "id", path).id;
    const label = parseOptionalString(record, "label", path).label;
    if (typeof id !== "string" || typeof label !== "string" || !/^operator_[A-Za-z0-9_-]{1,100}$/.test(id) || label.length > 100 || /[\x00-\x1f\x7f]/.test(label)) {
      throw new Error("Local operator configuration is invalid; run configure.");
    }
    return Object.freeze({ id, label });
  });
  const storage = parseOptionalSection(root, "storage", path, parseStorageConfig);
  const http = parseOptionalSection(root, "http", path, parseHttpConfig);
  const staticUi = parseOptionalSection(root, "staticUi", path, parseStaticUiConfig);
  const logs = parseOptionalSection(root, "logs", path, parseLogsConfig);
  const helix = parseOptionalSection(root, "helix", path, parseHelixConfig);

  return Object.freeze({
    ...(operator === undefined ? {} : { operator }),
    ...(storage === undefined ? {} : { storage }),
    ...(http === undefined ? {} : { http }),
    ...(staticUi === undefined ? {} : { staticUi }),
    ...(logs === undefined ? {} : { logs }),
    ...(helix === undefined ? {} : { helix })
  });
}

function parseStorageConfig(
  record: Record<string, unknown>,
  path: string
): NonNullable<LocalRuntimeConfigFile["storage"]> {
  assertAllowedKeys(
    record,
    ["strategy", "sqlitePath", "appDataDir", "workspaceRoot", "expectedWorkspaceId"],
    "storage"
  );
  return Object.freeze({
    ...parseOptionalEnum(record, "strategy", path, [
      "repo-local",
      "explicit-path",
      "app-data",
      "portable-workspace"
    ]),
    ...parseOptionalString(record, "sqlitePath", path),
    ...parseOptionalString(record, "appDataDir", path),
    ...parseOptionalString(record, "workspaceRoot", path),
    ...parseOptionalString(record, "expectedWorkspaceId", path)
  });
}

function parseHttpConfig(
  record: Record<string, unknown>,
  path: string
): NonNullable<LocalRuntimeConfigFile["http"]> {
  assertAllowedKeys(
    record,
    ["host", "port", "bindMode", "publicOrigin", "authToken", "devSeedEnabled", "disableBootstrapSession"],
    "http"
  );
  const rawPublicOrigin = parseOptionalString(record, "publicOrigin", path).publicOrigin;
  const publicOrigin = rawPublicOrigin === undefined ? undefined : parsePublicOrigin(rawPublicOrigin);
  return Object.freeze({
    ...parseOptionalString(record, "host", path),
    ...parseOptionalPort(record, "port", path),
    ...parseOptionalEnum(record, "bindMode", path, ["loopback", "tailnet", "lan"]),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    ...parseOptionalString(record, "authToken", path),
    ...parseOptionalBoolean(record, "devSeedEnabled", path),
    ...parseOptionalBoolean(record, "disableBootstrapSession", path)
  });
}

function parseStaticUiConfig(
  record: Record<string, unknown>,
  path: string
): NonNullable<LocalRuntimeConfigFile["staticUi"]> {
  assertAllowedKeys(record, ["distDir"], "staticUi");
  return Object.freeze({
    ...parseOptionalString(record, "distDir", path)
  });
}

function parseLogsConfig(
  record: Record<string, unknown>,
  path: string
): NonNullable<LocalRuntimeConfigFile["logs"]> {
  assertAllowedKeys(record, ["dir"], "logs");
  return Object.freeze({
    ...parseOptionalString(record, "dir", path)
  });
}

function parseHelixConfig(
  record: Record<string, unknown>,
  path: string
): NonNullable<LocalRuntimeConfigFile["helix"]> {
  assertAllowedKeys(record, ["url", "databaseName"], "helix");
  return Object.freeze({
    ...parseOptionalString(record, "url", path),
    ...parseOptionalString(record, "databaseName", path)
  });
}

function parseOptionalSection<T>(
  root: Record<string, unknown>,
  key: string,
  path: string,
  parse: (record: Record<string, unknown>, path: string) => T
): T | undefined {
  if (!Object.prototype.hasOwnProperty.call(root, key)) {
    return undefined;
  }
  return parse(expectObject(root[key], `${key} in ${path}`), path);
}

function parseOptionalString(
  record: Record<string, unknown>,
  key: string,
  path: string
): Record<string, string> {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return {};
  }
  const value = record[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid local runtime config at ${path}: ${key} must be a non-empty string`);
  }
  return { [key]: value };
}

function parseOptionalBoolean(
  record: Record<string, unknown>,
  key: string,
  path: string
): Record<string, boolean> {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return {};
  }
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new Error(`Invalid local runtime config at ${path}: ${key} must be a boolean`);
  }
  return { [key]: value };
}

function parseOptionalPort(
  record: Record<string, unknown>,
  key: string,
  path: string
): Record<string, number> {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return {};
  }
  const value = record[key];
  if (!Number.isInteger(value) || typeof value !== "number" || value < 1 || value > 65535) {
    throw new Error(`Invalid local runtime config at ${path}: ${key} must be an integer port`);
  }
  return { [key]: value };
}

function parseOptionalEnum<T extends string>(
  record: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[]
): Record<string, T> {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return {};
  }
  const value = record[key];
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(
      `Invalid local runtime config at ${path}: ${key} must be one of ${allowed.join(", ")}`
    );
  }
  return { [key]: value as T };
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${label}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new Error(`Invalid ${label}: unsupported key ${key}`);
    }
  }
}

function generateAuthToken(): string {
  return randomBytes(32).toString("base64url");
}

function repairSecretConfigPermissions(path: string, config: LocalRuntimeConfigFile): void {
  if (config.http?.authToken === undefined) {
    return;
  }

  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) === 0) {
    return;
  }

  try {
    chmodSync(path, 0o600);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Local runtime config at ${path} contains auth material but permissions could not be restricted: ${reason}`
    );
  }
}

function validateWritableConfig(config: LocalRuntimeConfigFile): void {
  if (
    config.http?.bindMode === "loopback" &&
    config.http.host !== undefined &&
    !isLoopbackHost(config.http.host)
  ) {
    throw new Error("Loopback local runtime config cannot use a non-loopback host");
  }

  if (config.storage?.strategy === "explicit-path" && config.storage.sqlitePath === undefined) {
    throw new Error("explicit-path storage requires a sqlitePath");
  }

  if (config.storage?.strategy === "portable-workspace" && config.storage.workspaceRoot === undefined) {
    throw new Error("portable-workspace storage requires a workspaceRoot");
  }

  if (config.http?.bindMode === "tailnet") {
    assertTailnetAddress(config.http.host);
  }

  if (config.http?.publicOrigin !== undefined) {
    parsePublicOrigin(config.http.publicOrigin);
    assertPublicOriginLoopbackOnly(config.http.bindMode ?? "loopback", config.http.host ?? "127.0.0.1");
  }
}

function validateOnboardingInput(input: WriteLocalRuntimeOnboardingConfigInput): void {
  if (input.bindMode === "tailnet") {
    assertTailnetAddress(input.host);
  }
  if (input.publicOrigin !== undefined) {
    parsePublicOrigin(input.publicOrigin);
    assertPublicOriginLoopbackOnly(
      input.bindMode,
      input.host ?? (input.bindMode === "loopback" ? "127.0.0.1" : "0.0.0.0")
    );
  }
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost") {
    return true;
  }
  if (isIP(normalized) === 4) {
    return normalized.startsWith("127.");
  }
  return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}

function resolvePath(cwd: string, path: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function normalizeOptional(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}
