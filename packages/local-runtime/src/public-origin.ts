import { isIP } from "node:net";

const publicOriginError =
  "Local runtime publicOrigin must be a strict https:// origin with no path, query, hash, credentials, whitespace, or wildcards";

export function parsePublicOrigin(raw: string): string {
  if (
    raw.length === 0 ||
    /[\s\x00-\x1f\x7f]/.test(raw) ||
    raw.includes("*") ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.includes("@") ||
    raw.includes("\\")
  ) {
    throw new Error(publicOriginError);
  }

  if (!raw.toLowerCase().startsWith("https://")) {
    throw new Error(publicOriginError);
  }

  const authority = raw.slice("https://".length);
  if (authority.length === 0 || authority.includes("/") || authority.endsWith(":")) {
    throw new Error(publicOriginError);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(publicOriginError);
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin === "null" ||
    parsed.hostname.length === 0
  ) {
    throw new Error(publicOriginError);
  }

  const rawPort = extractRawPort(authority);
  if (rawPort !== undefined) {
    if (!/^[1-9]\d*$/.test(rawPort)) {
      throw new Error(publicOriginError);
    }
    const expectedPort = parsed.port === "" ? "443" : parsed.port;
    if (rawPort !== expectedPort) {
      throw new Error(publicOriginError);
    }
  }

  return parsed.origin;
}

export function assertPublicOriginLoopbackOnly(
  bindMode: "loopback" | "tailnet" | "lan",
  host: string
): void {
  if (bindMode !== "loopback") {
    throw new Error("Local runtime publicOrigin is only allowed in loopback bind mode");
  }
  if (!isLoopbackAddress(host)) {
    throw new Error("Local runtime publicOrigin requires a loopback bind host");
  }
}

function extractRawPort(authority: string): string | undefined {
  if (authority.startsWith("[")) {
    const closingBracket = authority.indexOf("]");
    if (closingBracket === -1 || closingBracket === authority.length - 1) {
      return undefined;
    }
    return authority[closingBracket + 1] === ":" ? authority.slice(closingBracket + 2) : undefined;
  }
  const colonIndex = authority.lastIndexOf(":");
  return colonIndex === -1 ? undefined : authority.slice(colonIndex + 1);
}

function isLoopbackAddress(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost") {
    return true;
  }
  if (isIP(normalized) === 4) {
    return normalized.startsWith("127.");
  }
  return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}
