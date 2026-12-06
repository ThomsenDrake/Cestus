import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, type NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLocalRuntimeConfig, type ResolvedLocalRuntimeConfig } from "../src/config.js";
import { browserHostsFor, startLocalRuntimeServer, type LocalRuntimeServerHandle } from "../src/server.js";
import { SQLiteEventLedger } from "../../ontology/src/sqlite-event-ledger.js";
import { createPortableWorkspace } from "../../workspace/src/index.js";
import { operatorStatusDtoSchema } from "../../operator-status/src/contracts.js";

const tempDirs: string[] = [];
const handles: LocalRuntimeServerHandle[] = [];

afterEach(async () => {
  try {
    for (const handle of handles.splice(0)) {
      await handle.close();
    }
  } finally {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("startLocalRuntimeServer", () => {
  it("serves the bootstrap launch deprecation header alongside HTTP security headers", async () => {
    const workspaceRoot = tempDir();
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId: "ws_bootstrap_deprecation_server",
      label: "Bootstrap deprecation server",
      createdBy: "server-test",
      createdAt: "2026-07-07T00:20:00.000Z"
    });
    const handle = await startTestServer(portableWorkspaceConfig(workspaceRoot));

    const response = await fetch(`http://127.0.0.1:${serverPort(handle)}/api/agent/specialists/ontology-bootstrap/runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-local-token",
        "content-type": "application/json"
      },
      body: "{}"
    });

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("deprecation")).toBe("@1796515200");
  });

  it("accepts browser-normalized IPv6 loopback origins", async () => {
    const base = authRequiredConfig();
    const handle = await startTestServer({ ...base, http: { ...base.http, host: "0:0:0:0:0:0:0:1" } });
    const origin = `http://[::1]:${serverPort(handle)}`;
    const session = await fetch(handle.sessionBootstrapUrl!, { redirect: "manual", headers: { origin } });
    expect(session.status).toBe(303);
    const response = await fetch(origin + "/api/requests/workspace", { headers: { origin, cookie: cookieHeaderFromSetCookie(session.headers.get("set-cookie")!) } });
    expect(response.status).toBe(200);
  });
  it("rejects unauthenticated protected requests before the body completes", async () => {
    const handle = await startTestServer(authRequiredConfig());
    const request = httpRequest({
      method: "POST",
      hostname: "127.0.0.1",
      port: serverPort(handle),
      path: "/api/requests/drafts",
      headers: {
        "content-length": "10485760",
        "content-type": "application/json"
      }
    });
    request.on("error", () => undefined);

    request.write("{");
    let response: Awaited<ReturnType<typeof responseFrom>>;
    try {
      response = await within(responseFrom(request), 1000, "timed out waiting for auth rejection");
    } finally {
      request.destroy();
    }

    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain("secret-local-token");
  });

  it("rejects oversized authenticated request bodies", async () => {
    const handle = await startTestServer(authRequiredConfig());
    const response = await fetch(`http://127.0.0.1:${serverPort(handle)}/api/requests/drafts`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret-local-token",
        "content-type": "application/json"
      },
      body: "x".repeat(1_048_577)
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      ok: false,
      diagnostic: {
        message: "Request body is too large.",
        allowedRepairActions: ["send a smaller JSON request body"]
      }
    });
  });

  it("establishes an HttpOnly browser session for auth-required served clients", async () => {
    const handle = await startTestServer(authRequiredConfig());
    expect(handle.sessionBootstrapUrl).toBeDefined();
    expect(handle.sessionBootstrapUrl).not.toContain("secret-local-token");

    const unauthenticated = await fetch(`http://127.0.0.1:${serverPort(handle)}/api/requests/workspace`);
    expect(unauthenticated.status).toBe(401);

    const session = await fetch(handle.sessionBootstrapUrl ?? "", { redirect: "manual" });
    expect(session.status).toBe(303);
    expect(session.headers.get("location")).toBe("/");
    const setCookie = session.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("cestus_local_runtime_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toContain("secret-local-token");

    const authenticated = await fetch(`http://127.0.0.1:${serverPort(handle)}/api/requests/workspace`, {
      headers: { cookie: cookieHeaderFromSetCookie(setCookie) }
    });
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toMatchObject({ cards: [] });
  });

  it("serves operator status from production workspace, ingestion, legacy, and PRR providers", async () => {
    const workspaceRoot = tempDir();
    createPortableWorkspace({
      rootDir: workspaceRoot,
      workspaceId: "ws_operator_status_server",
      label: "Operator status server",
      createdBy: "server-test",
      createdAt: "2026-07-07T00:20:00.000Z"
    });
    const handle = await startTestServer(portableWorkspaceConfig(workspaceRoot));

    const response = await fetch(`http://127.0.0.1:${serverPort(handle)}/api/operator/status`, { headers: { authorization: "Bearer secret-local-token" } });
    const body = operatorStatusDtoSchema.parse(await response.json());

    expect(response.status).toBe(200);
    expect(body.sections.map((section) => [section.sectionId, section.state])).toEqual([
      ["workspace", "ready"],
      ["ingestion", "ready"],
      ["legacy-import", "action-required"],
      ["prr", "ready"],
      ["agent", "ready"]
    ]);
    expect(body.summary).toEqual({
      overallState: "action-required",
      blockedCount: 0,
      actionRequiredCount: 1,
      degradedCount: 0,
      nextSafeActionId: "action_show_legacy_import_help"
    });
  });

  it("selects a non-loopback browser host for wildcard LAN binds without listening", () => {
    expect(browserHostsFor(authRequiredWildcardLanConfig(), () => fakeLanInterfaces("192.0.2.42"))).toEqual([
      "192.0.2.42"
    ]);
  });

  it("rejects unassigned tailnet hosts before creating ledger or log paths", async () => {
    const base = configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
    const config: ResolvedLocalRuntimeConfig = {
      ...base,
      http: {
        ...base.http,
        bindMode: "tailnet",
        host: "100.99.12.34",
        authRequired: true,
        authToken: "secret-local-token"
      }
    };

    await expect(
      startLocalRuntimeServer({
        config,
        networkInterfaces: () => fakeLanInterfaces("100.99.12.35")
      })
    ).rejects.toThrow("Tailnet local runtime host must be assigned to a local network interface");
    expect(existsSync(config.storage.sqlitePath)).toBe(false);
    expect(existsSync(config.logs.dir)).toBe(false);
  });

  it("rejects out-of-range tailnet hosts before creating ledger or log paths", async () => {
    const base = configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
    const config: ResolvedLocalRuntimeConfig = {
      ...base,
      http: {
        ...base.http,
        bindMode: "tailnet",
        host: "192.168.1.20",
        authRequired: true,
        authToken: "secret-local-token"
      }
    };

    await expect(
      startLocalRuntimeServer({
        config,
        networkInterfaces: () => fakeLanInterfaces("192.168.1.20")
      })
    ).rejects.toThrow("Tailnet local runtime host must be an explicit address in the Tailscale IPv4 or IPv6 ranges");
    expect(existsSync(config.storage.sqlitePath)).toBe(false);
    expect(existsSync(config.logs.dir)).toBe(false);
  });

  it("rejects scoped IPv6 tailnet hosts before interface observation or runtime effects", async () => {
    const base = configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
    const config: ResolvedLocalRuntimeConfig = {
      ...base,
      http: {
        ...base.http,
        bindMode: "tailnet",
        host: "fd7a:115c:a1e0::1%tailscale0",
        authRequired: true,
        authToken: "secret-local-token"
      }
    };

    await expect(
      startLocalRuntimeServer({
        config,
        networkInterfaces: () => {
          throw new Error("interface observation must not occur before scoped IPv6 rejection");
        }
      })
    ).rejects.toThrow("Tailnet local runtime host must be an explicit address in the Tailscale IPv4 or IPv6 ranges");
    expect(existsSync(config.storage.sqlitePath)).toBe(false);
    expect(existsSync(config.logs.dir)).toBe(false);
  });

  it.each([
    { authRequired: false, authToken: "secret-local-token" },
    { authRequired: true, authToken: undefined },
    { authRequired: true, authToken: "" },
    { authRequired: true, authToken: "   " }
  ])("rejects tailnet config without enforced nonempty authentication before runtime effects", async ({ authRequired, authToken }) => {
    const base = configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
    const config: ResolvedLocalRuntimeConfig = {
      ...base,
      http: {
        ...base.http,
        bindMode: "tailnet",
        host: "100.99.12.34",
        authRequired,
        authToken: authToken ?? ""
      }
    };

    await expect(
      startLocalRuntimeServer({
        config,
        networkInterfaces: () => {
          throw new Error("interface observation must not occur before auth rejection");
        }
      })
    ).rejects.toThrow("Tailnet local runtime requires authentication");
    expect(existsSync(config.storage.sqlitePath)).toBe(false);
    expect(existsSync(config.logs.dir)).toBe(false);
  });

  it("can be closed more than once without closing the runtime twice", async () => {
    const handle = await startTestServer(loopbackConfig());
    handles.splice(handles.indexOf(handle), 1);

    await expect(handle.close()).resolves.toBeUndefined();
    await expect(handle.close()).resolves.toBeUndefined();
  });
});

function loopbackConfig(): ResolvedLocalRuntimeConfig {
  return configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
}

function authRequiredConfig(): ResolvedLocalRuntimeConfig {
  return configWithPortZero(
    resolveLocalRuntimeConfig({
      cwd: tempDir(),
      env: {
        CESTUS_LOCAL_BIND: "lan",
        CESTUS_LOCAL_HOST: "127.0.0.1",
        CESTUS_LOCAL_AUTH_TOKEN: "secret-local-token"
      }
    })
  );
}

function authRequiredWildcardLanConfig(): ResolvedLocalRuntimeConfig {
  return configWithPortZero(
    resolveLocalRuntimeConfig({
      cwd: tempDir(),
      env: {
        CESTUS_LOCAL_BIND: "lan",
        CESTUS_LOCAL_AUTH_TOKEN: "secret-local-token"
      }
    })
  );
}

function portableWorkspaceConfig(workspaceRoot: string): ResolvedLocalRuntimeConfig {
  return configWithPortZero(
    resolveLocalRuntimeConfig({
      cwd: tempDir(),
      env: {
        CESTUS_LOCAL_STORAGE: "portable-workspace",
        CESTUS_WORKSPACE_ROOT: workspaceRoot
      }
    })
  );
}

function configWithPortZero(config: ResolvedLocalRuntimeConfig): ResolvedLocalRuntimeConfig {
  const distDir = join(config.cwd, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "<main>Cestus</main>");
  return {
    ...config,
    operator: { id: "operator_server_test", kind: "human", label: "Server test" },
    http: {
      ...config.http,
      authToken: config.http.authToken ?? "secret-local-token",
      port: 0
    },
    staticUi: {
      distDir
    }
  };
}

async function startTestServer(config: ResolvedLocalRuntimeConfig): Promise<LocalRuntimeServerHandle> {
  if (config.storage.strategy === "portable-workspace") new SQLiteEventLedger(config.storage.sqlitePath).close();
  const handle = await startLocalRuntimeServer({ config });
  handles.push(handle);
  return handle;
}

function serverPort(handle: LocalRuntimeServerHandle): number {
  const address = handle.server.address();
  if (typeof address === "string" || address === null) {
    throw new Error("Test server did not expose a TCP address");
  }
  return (address as AddressInfo).port;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cestus-local-server-"));
  tempDirs.push(dir);
  return dir;
}

function cookieHeaderFromSetCookie(setCookie: string): string {
  return setCookie.split(";")[0] ?? "";
}

function fakeLanInterfaces(...addresses: readonly string[]): NodeJS.Dict<NetworkInterfaceInfo[]> {
  return {
    eth0: addresses.map((address) => ({
      address,
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: false,
        cidr: `${address}/24`
    }))
  };
}

function responseFrom(request: ReturnType<typeof httpRequest>): Promise<{
  readonly statusCode: number | undefined;
  readonly body: string;
}> {
  return new Promise((resolve) => {
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        resolve({
          statusCode: response.statusCode,
          body: Buffer.concat(chunks).toString("utf8")
        });
      });
    });
  });
}

async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), ms);
      })
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}
