import { describe, expect, it } from "vitest";
import { createLocalRuntimeSessions } from "../src/auth.js";
import { resolveLocalRuntimeConfig } from "../src/config.js";

const config = resolveLocalRuntimeConfig({ cwd: "/tmp/cestus-session-unit", env: { CESTUS_LOCAL_AUTH_TOKEN: "disposable-session-test" } });
describe("local browser session lifetime", () => {
  it("consumes bootstrap once and enforces expiry independently of the browser cookie", () => {
    let now = 0;
    const sessions = createLocalRuntimeSessions(config, () => now);
    expect(sessions.establish("wrong")).toBeUndefined();
    const cookie = sessions.establish(sessions.bootstrapCode)!.split(";")[0]!;
    expect(sessions.establish(sessions.bootstrapCode)).toBeUndefined();
    expect(sessions.authorized({ cookie })).toBe(true);
    now = 8 * 60 * 60 * 1000;
    expect(sessions.authorized({ cookie })).toBe(false);
    expect(createLocalRuntimeSessions(config).authorized({ cookie })).toBe(false);
  });
  it("expires an unused bootstrap link after ten minutes", () => {
    let now = 0;
    const sessions = createLocalRuntimeSessions(config, () => now);
    now = 10 * 60 * 1000;
    expect(sessions.establish(sessions.bootstrapCode)).toBeUndefined();
  });
  it("exchanges a valid bearer token for an 8-hour cookie and adds Secure only when publicOrigin is set", () => {
    let now = 0;
    const plainSessions = createLocalRuntimeSessions(config, () => now);
    expect(plainSessions.establishFromBearer({})).toBeUndefined();
    expect(plainSessions.establishFromBearer({ authorization: "Bearer wrong" })).toBeUndefined();
    const plainSetCookie = plainSessions.establishFromBearer({
      authorization: "Bearer disposable-session-test"
    });
    expect(plainSetCookie).toContain("HttpOnly; SameSite=Strict; Max-Age=28800");
    expect(plainSetCookie).not.toContain("; Secure");

    const httpsConfig = resolveLocalRuntimeConfig({
      cwd: "/tmp/cestus-session-unit",
      env: {
        CESTUS_LOCAL_AUTH_TOKEN: "disposable-session-test",
        CESTUS_LOCAL_PUBLIC_ORIGIN: "https://example.ts.net:8443"
      }
    });
    const httpsSessions = createLocalRuntimeSessions(httpsConfig, () => now);
    const httpsSetCookie = httpsSessions.establishFromBearer({
      authorization: "Bearer disposable-session-test"
    });
    expect(httpsSetCookie).toContain("HttpOnly; SameSite=Strict; Secure; Max-Age=28800");
    const cookie = httpsSetCookie!.split(";")[0]!;
    expect(httpsSessions.authorized({ cookie })).toBe(true);

    now = 60 * 1000;
    const secondSetCookie = httpsSessions.establishFromBearer({
      authorization: "Bearer disposable-session-test"
    });
    const secondCookie = secondSetCookie!.split(";")[0]!;
    expect(secondCookie).not.toBe(cookie);
    expect(httpsSessions.authorized({ cookie })).toBe(true);
    expect(httpsSessions.authorized({ cookie: secondCookie })).toBe(true);

    const revokedHeader = httpsSessions.revoke({ cookie });
    expect(revokedHeader).toContain("Max-Age=0");
    expect(revokedHeader).toContain("; Secure");
    expect(httpsSessions.authorized({ cookie })).toBe(false);
    expect(httpsSessions.authorized({ cookie: secondCookie })).toBe(true);

    now = 8 * 60 * 60 * 1000 + 60 * 1000;
    expect(httpsSessions.authorized({ cookie: secondCookie })).toBe(false);
  });
  it("suppresses bootstrap code generation when disableBootstrapSession is enabled while keeping bearer login intact", () => {
    const daemonConfig = resolveLocalRuntimeConfig({
      cwd: "/tmp/cestus-session-unit",
      env: {
        CESTUS_LOCAL_AUTH_TOKEN: "disposable-session-test",
        CESTUS_LOCAL_DISABLE_BOOTSTRAP_SESSION: "1"
      }
    });
    const sessions = createLocalRuntimeSessions(daemonConfig);
    expect(sessions.bootstrapCode).toBeUndefined();
    expect(sessions.establish(undefined)).toBeUndefined();
    expect(sessions.establish("anything")).toBeUndefined();

    const setCookie = sessions.establishFromBearer({
      authorization: "Bearer disposable-session-test"
    });
    expect(setCookie).toContain("HttpOnly; SameSite=Strict");
    const cookie = setCookie!.split(";")[0]!;
    expect(sessions.authorized({ cookie })).toBe(true);
    sessions.revoke({ cookie });
    expect(sessions.authorized({ cookie })).toBe(false);
  });
});
