const secretValuePattern =
  /(?:^|[^a-z0-9])(?:access[\s._-]*bearer|api[\s._-]*key|authorization|bearer|password|client[\s._-]*secret|refresh[\s._-]*secret|session[\s._-]*secret|oauth|credential)(?:\s*[:=]\s*|\s+)(?=[a-z0-9._~+/=-]{3,})[a-z0-9][a-z0-9._~+/=-]*/i;
const secretPhrasePattern = /\b(?:auth[\s._-]*bearer|bearer|password)\b/i;
const privateKeyValuePattern = /\bprivate[\s._-]*key["']?\s*[:=]\s*["']?[a-z0-9][a-z0-9._~+/=-]{2,}/i;
const privateKeyBlockPattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const privateKeyIdentifierPattern = /(?:^|[._-])private[_-]key(?:$|[._-])/i;
const secretIdFragmentPattern =
  /(?:^|[._-])(?:sk[._-](?:live|test|proj)|gh[pousr]_|github[._-]?pat|glpat|xox[baprs]?[._-]|akia|asia|aiza|ya29|hf[._-]|rk[._-]live|pk[._-]live|sg[._-])[\w._~+/=-]*/i;
const uppercaseEnvVarNamePattern = /\b[A-Z][A-Z0-9_]{2,}\b/g;
const credentialEnvVarMarkerPattern =
  /(?:^|_)(?:api_key|token|secret|password|private_key|client_secret|refresh_token|session_token|credential|credentials|access_key|secret_access_key)(?:_|$)/i;

export function isAgentSecretSafeText(value: string): boolean {
  return !secretValuePattern.test(value) &&
    !secretPhrasePattern.test(value) &&
    !privateKeyValuePattern.test(value) &&
    !privateKeyBlockPattern.test(value) &&
    !privateKeyIdentifierPattern.test(value) &&
    !secretIdFragmentPattern.test(value) &&
    !hasCredentialEnvironmentVariableName(value);
}

export function assertAgentSecretSafeText(value: string, label: string): void {
  if (!isAgentSecretSafeText(value)) {
    throw new Error(`${label} must be secret-safe`);
  }
}

function hasCredentialEnvironmentVariableName(value: string): boolean {
  const matches = value.match(uppercaseEnvVarNamePattern) ?? [];
  return matches.some((name) => credentialEnvVarMarkerPattern.test(name));
}
