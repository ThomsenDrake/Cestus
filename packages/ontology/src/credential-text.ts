const commonSecretValuePattern = /(?:^|[^a-z0-9])(?:sk[_-](?:live|test|proj)[_-]?|gh[pousr]_|github[_-]?pat[_-]|glpat[_-]|xox[baprs]?[_-]|AKIA|ASIA|AIza|ya29|eyJ|hf[_-]|rk[_-]live|pk[_-]live|sg[._-])[a-z0-9._-]{3,}/i;
const credentialKeyword = /(?:api[\s._-]*key|access[\s._-]*token|refresh[\s._-]*token|client[\s._-]*secret|password|(?<![\w.-])bearer|(?<![\w.-])token|(?<![\w.-])secret|(?<![\w.-])oauth)(?![\w.-])/gi;
const valuedKeyword = /^(?:api[\s._-]*key|access[\s._-]*token|refresh[\s._-]*token|client[\s._-]*secret|password)$/i;
const cookieOrSessionPattern = /(?<![\w.-])(?:(?:(?:x|set)-)?cookie["']?\s*:|session["']?\s*=\s*["']?\S+)/gi;
const envSecretKeyPattern = /(?<![A-Za-z0-9])(?:[A-Z][A-Z0-9]*_(?:SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|SECRET|TOKEN)|SECRET_KEY|PRIVATE_KEY)["']?\s*[:=]\s*["']?\S+/gi;
const authorizationSchemePattern = /(?<![\w.-])(?:authorization|credential)(?![\w.-])[ \t]*:?[ \t]*(?:bearer|basic|token|digest|negotiate|ntlm|aws4-hmac-sha256)[ \t]+(\S+)/gi;
const explicitAuthorizationPattern = /(?<![\w.-])(?:(["'])authorization\1[ \t]*:[ \t]*(["'])|authorization[ \t]*:[ \t]*)(bearer|basic)[ \t]+([^\s"']+)/gi;
const bearerTokenPattern = /(?<![\w.-])bearer(?![\w.-])[ \t]+(\S+)/gi;

/** A scheme word followed by ordinary prose is not a credential. A secret-shaped token is. */
function secretShapedToken({ value, quoted }: ReturnType<typeof normalizeSchemeToken>): boolean {
  if (value.length < 8) return false;
  if (quoted) return true;
  if (/^[A-Z][a-z]+$/.test(value)) return false;
  if (/[\d_./+=-]/.test(value)) return true;
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) return true;
  return /^[A-Za-z]+$/.test(value) && value.length >= 12;
}

function normalizeSchemeToken(token: string): { value: string; quoted: boolean } {
  const unpunctuated = token.replace(/[.,;:!?]+$/u, "");
  const unquoted = unpunctuated.replace(/^['"]|['"]$/gu, "");
  return { value: unquoted.replace(/[.,;:!?]+$/u, ""), quoted: unquoted !== unpunctuated };
}

function theBearerProse(value: string, index: number, token: ReturnType<typeof normalizeSchemeToken>): boolean {
  return !token.quoted && /^[a-z]+$/.test(token.value) && /\bthe[ \t]+$/i.test(value.slice(0, index));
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
  for (const match of value.matchAll(explicitAuthorizationPattern)) {
    const end = lineEnd(value, match.index + match[0].length);
    const text = value.slice(match.index, end);
    if (!match[1] && (match[3]?.toLowerCase() === "basic" ||
      /^authorization[ \t]*:[ \t]*bearer[ \t]+of the records\.?\s*$/i.test(text))) continue;
    regions.push({ start: match.index, end });
  }
  for (const match of value.matchAll(authorizationSchemePattern)) {
    if (!secretShapedToken(normalizeSchemeToken(match[1] ?? ""))) continue;
    regions.push({ start: match.index, end: lineEnd(value, match.index + match[0].length) });
  }
  for (const match of value.matchAll(bearerTokenPattern)) {
    const token = normalizeSchemeToken(match[1] ?? "");
    if (theBearerProse(value, match.index, token) || !secretShapedToken(token)) continue;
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
