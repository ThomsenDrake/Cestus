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
  it("serves a retired bootstrap launch response with HTTP security headers", async () => {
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

    expect(response.status).toBe(410);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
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

  it("rejects injected non-loopback or malformed publicOrigin before runtime effects", async () => {
    const base = configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
    const nonLoopbackConfig: ResolvedLocalRuntimeConfig = {
      ...base,
      http: {
        ...base.http,
        bindMode: "lan",
        host: "127.0.0.1",
        publicOrigin: "https://example.ts.net:8443"
      }
    };

    await expect(startLocalRuntimeServer({ config: nonLoopbackConfig })).rejects.toThrow(
      "Local runtime publicOrigin is only allowed in loopback bind mode"
    );
    expect(existsSync(nonLoopbackConfig.storage.sqlitePath)).toBe(false);
    expect(existsSync(nonLoopbackConfig.logs.dir)).toBe(false);

    const badOriginBase = configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
    const badOriginConfig: ResolvedLocalRuntimeConfig = {
      ...badOriginBase,
      http: {
        ...badOriginBase.http,
        publicOrigin: "http://example.ts.net:8443"
      }
    };

    await expect(startLocalRuntimeServer({ config: badOriginConfig })).rejects.toThrow(
      "Local runtime publicOrigin must be a strict https:// origin"
    );
    expect(existsSync(badOriginConfig.storage.sqlitePath)).toBe(false);
  });

  it("validates Host, Origin, sec-fetch-site, and ignores X-Forwarded-* behind Tailscale Serve publicOrigin", async () => {
    const publicOrigin = "https://example.ts.net:8443";
    const handle = await startTestServer(loopbackPublicOriginConfig(publicOrigin));
    const port = serverPort(handle);
    const loopbackHost = `127.0.0.1:${port}`;
    const loopbackOrigin = `http://${loopbackHost}`;
    const authHeader = "Bearer secret-local-token";

    const rewrittenHostAllowed = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/health",
      headers: { host: loopbackHost, origin: publicOrigin }
    });
    expect(rewrittenHostAllowed.statusCode).toBe(200);

    const publicHostAllowed = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/health",
      headers: { host: "example.ts.net:8443", origin: publicOrigin }
    });
    expect(publicHostAllowed.statusCode).toBe(200);

    const caseInsensitivePublicHost = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/health",
      headers: { host: "EXAMPLE.TS.NET:8443", origin: publicOrigin }
    });
    expect(caseInsensitivePublicHost.statusCode).toBe(200);

    const wrongPortHost = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/health",
      headers: { host: "example.ts.net", origin: publicOrigin }
    });
    expect(wrongPortHost.statusCode).toBe(403);

    const publicHostWithLoopbackOrigin = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/health",
      headers: { host: "example.ts.net:8443", origin: loopbackOrigin }
    });
    expect(publicHostWithLoopbackOrigin.statusCode).toBe(403);

    for (const badOrigin of ["https://other.ts.net:8443", "https://evil.example"]) {
      const rejected = await rawHttpRequest(port, {
        method: "GET",
        path: "/api/health",
        headers: { host: loopbackHost, origin: badOrigin }
      });
      expect(rejected.statusCode).toBe(403);
    }

    const unauthorizedHost = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/health",
      headers: { host: "other.ts.net:8443", origin: publicOrigin }
    });
    expect(unauthorizedHost.statusCode).toBe(403);

    for (const badFetchSite of ["cross-site", "same-site"]) {
      const rejected = await rawHttpRequest(port, {
        method: "GET",
        path: "/api/health",
        headers: {
          host: "example.ts.net:8443",
          origin: publicOrigin,
          "sec-fetch-site": badFetchSite
        }
      });
      expect(rejected.statusCode).toBe(403);
    }

    for (const okFetchSite of ["same-origin", "none"]) {
      const allowed = await rawHttpRequest(port, {
        method: "GET",
        path: "/api/health",
        headers: {
          host: "example.ts.net:8443",
          origin: publicOrigin,
          "sec-fetch-site": okFetchSite
        }
      });
      expect(allowed.statusCode).toBe(200);
    }

    const spoofedForwarded = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/requests/workspace",
      headers: {
        host: "evil.example",
        origin: "https://evil.example",
        "x-forwarded-host": "example.ts.net:8443",
        "x-forwarded-proto": "https",
        authorization: authHeader
      }
    });
    expect(spoofedForwarded.statusCode).toBe(403);

    const spoofedForwardedOriginOnly = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/requests/workspace",
      headers: {
        host: loopbackHost,
        origin: "https://evil.example",
        "x-forwarded-host": "example.ts.net:8443",
        "x-forwarded-proto": "https",
        authorization: authHeader
      }
    });
    expect(spoofedForwardedOriginOnly.statusCode).toBe(403);
  });

  it("supports POST /api/local-session bearer-to-cookie login with Secure cookie behind publicOrigin", async () => {
    const publicOrigin = "https://example.ts.net:8443";
    const handle = await startTestServer(loopbackPublicOriginConfig(publicOrigin));
    const port = serverPort(handle);
    const loopbackHost = `127.0.0.1:${port}`;

    const missingAuth = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session",
      headers: { host: loopbackHost, origin: publicOrigin }
    });
    expect(missingAuth.statusCode).toBe(401);

    const wrongAuth = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session",
      headers: { host: loopbackHost, origin: publicOrigin, authorization: "Bearer invalid-token" }
    });
    expect(wrongAuth.statusCode).toBe(401);

    const queryTokenRejected = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session?token=secret-local-token",
      headers: { host: loopbackHost, origin: publicOrigin }
    });
    expect(queryTokenRejected.statusCode).toBe(401);

    const bodyTokenRejected = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session",
      headers: {
        host: loopbackHost,
        origin: publicOrigin,
        "content-type": "application/json"
      },
      body: JSON.stringify({ token: "secret-local-token" })
    });
    expect(bodyTokenRejected.statusCode).toBe(401);

    const unauthorizedOrigin = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session",
      headers: {
        host: loopbackHost,
        origin: "https://evil.example",
        authorization: "Bearer secret-local-token"
      }
    });
    expect(unauthorizedOrigin.statusCode).toBe(403);

    const login = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session",
      headers: {
        host: loopbackHost,
        origin: publicOrigin,
        authorization: "Bearer secret-local-token"
      }
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(login.body)).toEqual({ authenticated: true });
    const setCookieHeader = Array.isArray(login.headers["set-cookie"])
      ? login.headers["set-cookie"][0] ?? ""
      : login.headers["set-cookie"] ?? "";
    expect(setCookieHeader).toContain("cestus_local_runtime_session=");
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("SameSite=Strict");
    expect(setCookieHeader).toContain("Secure");
    expect(setCookieHeader).not.toContain("secret-local-token");

    const cookie = cookieHeaderFromSetCookie(setCookieHeader);
    const cookieGet = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/requests/workspace",
      headers: { host: loopbackHost, origin: publicOrigin, cookie }
    });
    expect(cookieGet.statusCode).toBe(200);

    const draftBody = JSON.stringify({
      jurisdictionPack: { name: "florida-public-records", version: "0.1.0" },
      agency: { name: "Synthetic clerk" },
      requester: { name: "Synthetic investigator" },
      requestText: "Synthetic Tailscale Serve mutation"
    });
    const cookiePostRewrittenHost = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/requests/drafts",
      headers: {
        host: loopbackHost,
        origin: publicOrigin,
        cookie,
        "content-type": "application/json"
      },
      body: draftBody
    });
    expect(cookiePostRewrittenHost.statusCode).toBe(200);

    const cookiePostPublicHost = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/requests/drafts",
      headers: {
        host: "example.ts.net:8443",
        origin: publicOrigin,
        cookie,
        "content-type": "application/json"
      },
      body: draftBody
    });
    expect(cookiePostPublicHost.statusCode).toBe(200);

    const cookiePostMissingOrigin = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/requests/drafts",
      headers: {
        host: "example.ts.net:8443",
        cookie,
        "content-type": "application/json"
      },
      body: draftBody
    });
    expect(cookiePostMissingOrigin.statusCode).toBe(403);

    const secondLogin = await rawHttpRequest(port, {
      method: "POST",
      path: "/api/local-session",
      headers: {
        host: loopbackHost,
        origin: publicOrigin,
        authorization: "Bearer secret-local-token"
      }
    });
    expect(secondLogin.statusCode).toBe(200);
    const secondSetCookieHeader = Array.isArray(secondLogin.headers["set-cookie"])
      ? secondLogin.headers["set-cookie"][0] ?? ""
      : secondLogin.headers["set-cookie"] ?? "";
    const secondCookie = cookieHeaderFromSetCookie(secondSetCookieHeader);
    expect(secondCookie).not.toBe(cookie);

    const firstStillValid = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/requests/workspace",
      headers: { host: loopbackHost, origin: publicOrigin, cookie }
    });
    expect(firstStillValid.statusCode).toBe(200);

    const logoutMissingOrigin = await rawHttpRequest(port, {
      method: "DELETE",
      path: "/api/local-session",
      headers: { host: loopbackHost, cookie }
    });
    expect(logoutMissingOrigin.statusCode).toBe(403);

    const logout = await rawHttpRequest(port, {
      method: "DELETE",
      path: "/api/local-session",
      headers: { host: loopbackHost, origin: publicOrigin, cookie }
    });
    expect(logout.statusCode).toBe(200);
    expect(JSON.parse(logout.body)).toEqual({ authenticated: false });
    const clearedSetCookie = Array.isArray(logout.headers["set-cookie"])
      ? logout.headers["set-cookie"][0] ?? ""
      : logout.headers["set-cookie"] ?? "";
    expect(clearedSetCookie).toContain("Max-Age=0");
    expect(clearedSetCookie).toContain("Secure");

    const firstRevoked = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/requests/workspace",
      headers: { host: loopbackHost, origin: publicOrigin, cookie }
    });
    expect(firstRevoked.statusCode).toBe(401);

    const secondStillValid = await rawHttpRequest(port, {
      method: "GET",
      path: "/api/requests/workspace",
      headers: { host: loopbackHost, origin: publicOrigin, cookie: secondCookie }
    });
    expect(secondStillValid.statusCode).toBe(200);
  });

  it("mints non-Secure HttpOnly cookie from POST /api/local-session when publicOrigin is unset", async () => {
    const handle = await startTestServer(loopbackConfig());
    const port = serverPort(handle);
    const origin = `http://127.0.0.1:${port}`;

    const login = await fetch(`${origin}/api/local-session`, {
      method: "POST",
      headers: { origin, authorization: "Bearer secret-local-token" }
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("cache-control")).toBe("no-store");
    expect(await login.json()).toEqual({ authenticated: true });
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toContain("; Secure");

    const apiResponse = await fetch(`${origin}/api/requests/workspace`, {
      headers: { cookie: cookieHeaderFromSetCookie(setCookie) }
    });
    expect(apiResponse.status).toBe(200);
  });

  it("supports default-port https publicOrigin and rejects mismatched explicit ports", async () => {
    const publicOrigin = "https://example.ts.net";
    const handle = await startTestServer(loopbackPublicOriginConfig(publicOrigin));
    const port = serverPort(handle);

    expect(
      (
        await rawHttpRequest(port, {
          method: "GET",
          path: "/api/health",
          headers: { host: "example.ts.net", origin: publicOrigin }
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await rawHttpRequest(port, {
          method: "GET",
          path: "/api/health",
          headers: { host: "example.ts.net:443", origin: publicOrigin }
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await rawHttpRequest(port, {
          method: "GET",
          path: "/api/health",
          headers: { host: "example.ts.net:8443", origin: publicOrigin }
        })
      ).statusCode
    ).toBe(403);
  });

  it("suppresses bootstrap URLs and rejects GET /api/local-session fail-closed when CESTUS_LOCAL_DISABLE_BOOTSTRAP_SESSION=1", async () => {
    const base = resolveLocalRuntimeConfig({
      cwd: tempDir(),
      env: {
        CESTUS_LOCAL_AUTH_TOKEN: "secret-daemon-token",
        CESTUS_LOCAL_DISABLE_BOOTSTRAP_SESSION: "1"
      }
    });
    const handle = await startTestServer(configWithPortZero(base));
    const origin = `http://127.0.0.1:${serverPort(handle)}`;

    expect(handle.sessionBootstrapUrl).toBeUndefined();
    expect(handle.sessionBootstrapUrls).toEqual([]);

    const getBootstrap = await fetch(`${origin}/api/local-session?code=anything`, {
      redirect: "manual"
    });
    expect(getBootstrap.status).toBe(403);
    expect(getBootstrap.headers.get("set-cookie")).toBeNull();

    const postLogin = await fetch(`${origin}/api/local-session`, {
      method: "POST",
      headers: {
        origin,
        authorization: "Bearer secret-daemon-token"
      }
    });
    expect(postLogin.status).toBe(200);
    const cookie = (postLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie).toContain("cestus_local_runtime_session=");

    const cookieHealth = await fetch(`${origin}/api/requests/workspace`, {
      headers: { cookie }
    });
    expect(cookieHealth.status).toBe(200);

    const bearerRead = await fetch(`${origin}/api/requests/workspace`, {
      headers: { authorization: "Bearer secret-daemon-token" }
    });
    expect(bearerRead.status).toBe(200);

    const logout = await fetch(`${origin}/api/local-session`, {
      method: "DELETE",
      headers: { origin, cookie }
    });
    expect(logout.status).toBe(200);

    const afterLogout = await fetch(`${origin}/api/requests/workspace`, {
      headers: { cookie }
    });
    expect(afterLogout.status).toBe(401);
  });
});

function loopbackConfig(): ResolvedLocalRuntimeConfig {
  return configWithPortZero(resolveLocalRuntimeConfig({ cwd: tempDir(), env: {} }));
}

function loopbackPublicOriginConfig(publicOrigin: string): ResolvedLocalRuntimeConfig {
  return configWithPortZero(
    resolveLocalRuntimeConfig({
      cwd: tempDir(),
      env: { CESTUS_LOCAL_PUBLIC_ORIGIN: publicOrigin }
    })
  );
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

function rawHttpRequest(
  port: number,
  input: {
    readonly method: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  }
): Promise<{
  readonly statusCode: number | undefined;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        method: input.method,
        hostname: "127.0.0.1",
        port,
        path: input.path,
        headers: input.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (input.body !== undefined) {
      req.write(input.body);
    }
    req.end();
  });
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
