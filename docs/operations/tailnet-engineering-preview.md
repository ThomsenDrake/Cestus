# Tailnet Engineering Preview

This runbook prepares an authenticated local Cestus runtime for a separately
gated engineering preview on one concrete Tailscale-range address. It does not
authorize starting that runtime, creating or inspecting credentials, calling a
provider, development seeding, sending a PRR, legal action, export, or
publication.

## Prepare without listening

Build the static UI; do not use Vite development serving or `vite preview`.

```bash
npm run ui:build
```

Choose one concrete local address in either `100.64.0.0/10` or
`fd7a:115c:a1e0::/48`. Do not use `0.0.0.0`, `::`, loopback, RFC1918 LAN, or a
public address. Configure durable storage outside the repository. For example,
an operator may use an app-data directory:

```bash
npm run local:runtime:configure -- --bind tailnet --host <tailscale-address> --storage app-data --app-data-dir <durable-app-data-directory> --log-dir <durable-log-directory>
```

Alternatively, use a portable workspace that is outside the repository. The
configuration command creates its local authentication material; do not print,
copy, inspect, or share it.

Run the non-listening readiness check:

```bash
npm run local:preview:check
```

It returns only the bind mode, host, port, whether authentication is configured,
development-seed-disabled status, storage strategy, resolved static UI path,
and `ready`. It neither listens nor changes product or configuration state.

## Human verification before a separately gated live preview

An address inside a Tailscale allocation and observed on a local interface is
not proof that the address belongs to the intended Tailscale interface or that
tailnet ACLs permit only the intended peers. Before the separately authorized
live preview, the human operator must verify the selected interface/address in
their Tailscale administration and verify the applicable ACL posture.

Keep the runtime bound only to the selected concrete tailnet address. Do not
fall back to wildcard, LAN, public, or loopback binding for this preview. Do
not run Vite development serving, invoke a provider, enable development seed,
send a PRR, take legal action, export data, or publish from this flow.

## Loopback runtime behind Tailscale Serve (HTTPS)

When hosting the MAGI Matisse Console over HTTPS on a tailnet without binding
`local-runtime` directly to a non-loopback interface, keep `local-runtime`
strictly on loopback (`127.0.0.1:8790`) and front it with `tailscale serve` on
a dedicated HTTPS port (for example `:8443` when `:443` serves another local
service).

Build the static UI first:

```bash
npm run ui:build
```

Configure `local-runtime` in `loopback` mode with a strict `https://`
`publicOrigin` (either in `runtime.config.json` via `--public-origin` or at
runtime via `CESTUS_LOCAL_PUBLIC_ORIGIN`):

```bash
npm run local:runtime:configure -- \
  --bind loopback \
  --host 127.0.0.1 \
  --port 8790 \
  --public-origin https://<host>.<tailnet>.ts.net:8443 \
  --storage portable-workspace \
  --workspace <durable-workspace-directory> \
  --log-dir <durable-log-directory>
```

Or pass `CESTUS_LOCAL_PUBLIC_ORIGIN=https://<host>.<tailnet>.ts.net:8443` when
starting `local-runtime` on `127.0.0.1:8790`.

Expose only the loopback `local-runtime` port through Tailscale Serve:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:8790
```

Security invariants for this pattern:

- `publicOrigin` is accepted only when `bindMode` is `loopback` with a loopback
  bind host, and must be an exact `https://` origin with no path, query, hash,
  credentials, whitespace, or wildcards.
- `local-runtime` ignores `X-Forwarded-*` headers and enforces fail-closed
  `Host`, `Origin`, and `Sec-Fetch-Site` validation.
- When `publicOrigin` is set, session cookies add `; Secure` alongside
  `HttpOnly; SameSite=Strict; Path=/`.
- In the browser, open `https://<host>.<tailnet>.ts.net:8443`, open `AUTH REQ`
  / `ENTER TOKEN`, and submit the configured local bearer token. The console
  calls `POST /api/local-session` with `Authorization: Bearer` only to mint the
  `HttpOnly; SameSite=Strict; Secure` session cookie without storing tokens in
  browser storage or URLs. Clicking `CLEAR TOKEN` revokes the server-side
  session and expires the browser cookie via `DELETE /api/local-session`.
- Hostname isolation for cookies (RFC 6265): browsers scope cookies by hostname
  rather than port, so any other HTTPS service served on the same
  `<host>.<tailnet>.ts.net` hostname on another port (such as `:443`) will
  receive `cestus_local_runtime_session` from the browser. Only share a tailnet
  hostname across HTTPS ports when every service on that hostname is
  operator-trusted at the same privilege boundary; otherwise dedicate a separate
  tailnet hostname (for example a dedicated node or Tailscale Services hostname)
  to Cestus.
- For long-running `systemd` daemon deployments, set
  `CESTUS_LOCAL_DISABLE_BOOTSTRAP_SESSION=1` (or configure
  `--disable-bootstrap-session` / `http.disableBootstrapSession: true` in
  `runtime.config.json`, or pass `--disable-bootstrap-session` to `serve`).
  This prevents `local-runtime` from generating a single-use bootstrap code,
  printing `/api/local-session?code=...` into stdout/`journalctl`, or accepting
  query-string login on `GET /api/local-session` (which fails closed with HTTP
  `403`), while keeping `POST /api/local-session`, `DELETE /api/local-session`,
  and `Authorization: Bearer` authentication working normally.
- Keep HelixDB (`127.0.0.1:6969`) and TEI (`127.0.0.1:8082`) strictly
  loopback-only. Do not expose HelixDB or TEI through `tailscale serve` or
  non-loopback bindings.
