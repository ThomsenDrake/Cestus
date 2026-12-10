const commonSecretValuePattern = /(?:^|[^a-z0-9])(?:sk[_-](?:live|test|proj)[_-]?|gh[pousr]_|github[_-]?pat[_-]|glpat[_-]|xox[baprs]?[_-]|AKIA|ASIA|AIza|ya29|eyJ|hf[_-]|rk[_-]live|pk[_-]live|sg[._-])[a-z0-9._-]{3,}/i;
const credentialKeyword = /(?:api[\s._-]*key|access[\s._-]*token|refresh[\s._-]*token|client[\s._-]*secret|password|(?<![\w.-])bearer|(?<![\w.-])token|(?<![\w.-])secret|(?<![\w.-])oauth)(?![\w.-])/gi;
const valuedKeyword = /^(?:api[\s._-]*key|access[\s._-]*token|refresh[\s._-]*token|client[\s._-]*secret|password)$/i;
const cookieOrSessionPattern = /(?:^|[\s;])((?:(?:x|set)-)?cookie\s*:|session\s*=\s*\S+)/gi;
const envSecretKeyPattern = /(?:^|[^A-Za-z0-9])(?:AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|JWT_SECRET|SESSION_SECRET|SECRET_KEY|AUTH_TOKEN|PRIVATE_KEY)\s*=\s*\S+/gi;
const authorizationSchemePattern = /(?<![\w.-])(?:authorization|credential)(?![\w.-])[ \t]*:?[ \t]*(?:bearer|basic|token|digest|negotiate|ntlm|aws4-hmac-sha256)[ \t]+(\S+)/gi;
const bearerTokenPattern = /(?<![\w.-])bearer(?![\w.-])[ \t]+(\S+)/gi;

/** A scheme word followed by ordinary prose is not a credential. A secret-shaped token is. */
function secretShapedToken(token: string): boolean {
  if (token.length < 8) return false;
  if (/[\d_./+=-]/.test(token)) return true;
  if (/[a-z]/.test(token) && /[A-Z]/.test(token)) return true;
  return /^[A-Za-z]+$/.test(token) && token.length >= 12;
}

function lineEnd(value: string, start: number): number {
  let end = start;
  while (end < value.length && !/[\r\n\u0085\u2028\u2029]/u.test(value[end]!)) end += 1;
  return end;
}

function credentialAssignments(value: string): { start: number; end: number }[] {
  const regions: { start: number; end: number }[] = [];
  for (const match of value.matchAll(credentialKeyword)) {
    const after = value.slice(match.index + match[0].length);
    const assigned = /^["']?\s*[:=]/.test(after);
    const token = /^\s+(\S+)/.exec(after)?.[1] ?? "";
    const valued = valuedKeyword.test(match[0]) && token.length >= 8 && /[\d_./+=-]/.test(token);
    if (!assigned && !valued) continue;
    regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  }
  for (const match of value.matchAll(cookieOrSessionPattern)) regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  for (const match of value.matchAll(envSecretKeyPattern)) regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  for (const match of value.matchAll(authorizationSchemePattern)) {
    if (!secretShapedToken(match[1] ?? "")) continue;
    regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  }
  for (const match of value.matchAll(bearerTokenPattern)) {
    if (!secretShapedToken(match[1] ?? "")) continue;
    regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  }
  return regions;
}

/** Shared by stored evidence, supporting quotes, and browser DTOs. No Node built-ins. */
export function credentialShapedEvidenceRegions(value: string): { start: number; end: number }[] {
  const regions = credentialAssignments(value);
  for (const match of value.matchAll(new RegExp(commonSecretValuePattern.source, "gi"))) {
    regions.push({ start: match.index, end: match.index + match[0].length });
  }
  for (const match of value.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----/gi)) {
    regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  }
  return regions;
}

export function containsCredentialShapedEvidenceText(value: string): boolean {
  return credentialShapedEvidenceRegions(value).length > 0;
}

export function containsCredentialShapedQuote(quote: string): boolean {
  return containsCredentialShapedEvidenceText(quote);
}
