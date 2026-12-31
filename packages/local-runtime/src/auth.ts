import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ResolvedLocalRuntimeConfig } from "./config.js";

export const LOCAL_RUNTIME_SESSION_COOKIE_NAME = "cestus_local_runtime_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const BOOTSTRAP_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 16;

export function createLocalRuntimeSessions(config: ResolvedLocalRuntimeConfig, now = Date.now) {
  const bootstrapDisabled = config.http.disableBootstrapSession === true;
  let bootstrapCode: string | undefined = bootstrapDisabled
    ? undefined
    : randomBytes(32).toString("base64url");
  const bootstrapExpiresAt = now() + BOOTSTRAP_TTL_MS;
  const activeSessions = new Map<string, number>();

  function pruneExpired(currentTime: number): void {
    for (const [value, expiresAt] of activeSessions) {
      if (currentTime >= expiresAt) {
        activeSessions.delete(value);
      }
    }
  }

  function secureAttribute(): string {
    return config.http.publicOrigin !== undefined ? "; Secure" : "";
  }

  function issueSessionCookie(): string {
    const currentTime = now();
    pruneExpired(currentTime);
    while (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestKey = activeSessions.keys().next().value;
      if (oldestKey === undefined) break;
      activeSessions.delete(oldestKey);
    }
    const value = randomBytes(32).toString("base64url");
    activeSessions.set(value, currentTime + SESSION_TTL_MS);
    return `${LOCAL_RUNTIME_SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict${secureAttribute()}; Max-Age=${SESSION_TTL_MS / 1000}`;
  }

  function findActiveSession(candidate: string | undefined): string | undefined {
    if (candidate === undefined || candidate.length === 0) return undefined;
    const currentTime = now();
    pruneExpired(currentTime);
    let matched: string | undefined;
    for (const value of activeSessions.keys()) {
      if (safeEqual(candidate, value)) {
        matched = value;
      }
    }
    return matched;
  }

  return {
    bootstrapCode,
    establish(code: string | undefined): string | undefined {
      if (bootstrapDisabled || !bootstrapCode || now() >= bootstrapExpiresAt || !safeEqual(code, bootstrapCode)) {
        return undefined;
      }
      bootstrapCode = undefined;
      return issueSessionCookie();
    },
    establishFromBearer(headers: Record<string, string | undefined>): string | undefined {
      if (!authorizedLocalRuntimeRequest(config, headers)) return undefined;
      return issueSessionCookie();
    },
    revoke(headers: Record<string, string | undefined>): string {
      const matched = findActiveSession(cookieValue(headers, LOCAL_RUNTIME_SESSION_COOKIE_NAME));
      if (matched !== undefined) {
        activeSessions.delete(matched);
      }
      return `${LOCAL_RUNTIME_SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict${secureAttribute()}; Max-Age=0`;
    },
    authorized(headers: Record<string, string | undefined>): boolean {
      if (authorizedLocalRuntimeRequest(config, headers)) return true;
      return findActiveSession(cookieValue(headers, LOCAL_RUNTIME_SESSION_COOKIE_NAME)) !== undefined;
    }
  };
}

/** Trusted internal HTTP callers and non-browser clients must present a bearer. */
export function authorizedLocalRuntimeRequest(
  config: ResolvedLocalRuntimeConfig,
  headers: Record<string, string | undefined>
): boolean {
  const expectedBearer = config.http.authToken;
  return expectedBearer !== undefined && expectedBearer.trim().length > 0 &&
    safeEqual(headerValue(headers, "authorization"), `Bearer ${expectedBearer}`);
}

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

function cookieValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const part of (headerValue(headers, "cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function safeEqual(left: string | undefined, right: string): boolean {
  if (left === undefined) return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
