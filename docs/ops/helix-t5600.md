# HelixDB on the T5600 — Operator Runbook (Milestones 1 & 2)

This runbook brings up a pinned, disk-persistent, loopback-bound, telemetry-off
HelixDB server on the T5600 Linux machine, verifies restart persistence and
ledger isolation (Milestone 1), and loads one produced I-4 document into the
live Helix graph with rebuild verification (Milestone 2).

## Deployment Choice: Pinned Docker Image vs. Native

**Choice: Docker Compose (`ops/helix/docker-compose.yml`) pinned by image digest.**

Justification:
- Upstream `HelixDB/helix-db` releases prebuilt binaries only for the `helix`
  CLI (`v3.10.1`), not standalone `helix-server` binaries. The standalone server
  artifact is a distroless OCI image (`/bin/helix-server` as PID 1, nonroot
  `65532:65532`, `8080/tcp`). Cestus currently pins the `ThomsenDrake/helix-db`
  fork image built from `cestus-deploy` while five upstream PRs are pending on
  `HelixDB/helix-db`, and will return to official `ghcr.io/helixdb/helixdb`
  releases once all five merge upstream. Running natively requires either
  compiling the Rust workspace from source or extracting `/bin/helix-server`
  from the OCI layer.
- Docker Compose enforces exact digest pinning, nonroot isolation,
  `restart: unless-stopped`, graceful `SIGTERM` storage drain, and strict
  loopback publishing (`127.0.0.1:6969:8080`)—avoiding `helix start`'s wide
  interface publishing.
- Native on-disk SlateDB persistence works directly via
  `HELIX_DATA_DIR=/var/lib/helix` on a named Docker volume—no SeaweedFS sidecar
  is needed.

### Pinned Versions & Digests

- **Server image (pinned fork):** `ghcr.io/thomsendrake/helix-db@sha256:968282ad9dc2838fdec6116d05c0e3df3d0efc752812e7a60f397626a4f6e3ec`
- **Tags & architecture:** `ghcr.io/thomsendrake/helix-db:cestus-deploy`, `ghcr.io/thomsendrake/helix-db:sha-3a8678c2` (`linux/amd64`-only for the T5600, entrypoint `["/bin/helix-server"]`, `8080/tcp`)
- **Source commit:** `ThomsenDrake/helix-db@cestus-deploy` (`3a8678c2c817dff7d07557adb838ed7cad012da9`), stacked on `HelixDB/helix-db@main` (`881f6d4d`)
- **Stacked upstream PRs (`HelixDB/helix-db`):**
  - `#1401` (U6): Document and diagnose indexed stable-key lookups in the traversal DSL
  - `#1402` (U2): Opt-in low-latency durable write WAL flush profiles and coalesced flushes
  - `#1479` (U1): Reduce quiescent text-index backfill work (with `quiescent.rs` guard) and fix super-linear Compact scaling
  - `#1482` (U4): Use node/edge range indexes for unfiltered `orderBy(p, Asc|Desc).limit(K)`
  - `#1483` (U3): Parameterized tenant index-wide text search rewrite and `TextAnalyzerKind` DDL exposure
- **Return to official releases:** Cestus returns to official `ghcr.io/helixdb/helixdb` releases once all five upstream PRs (`#1401`, `#1402`, `#1479`, `#1482`, `#1483`) merge upstream.
- **Official upstream rollback / ARM64 multi-arch image:** `ghcr.io/helixdb/helixdb:v0.0.23@sha256:9c1678ad89746689eac5da74927476267737a26345a08313db27c674afe553ac` (multi-arch `linux/amd64` + `linux/arm64` manifest index; `linux/amd64` manifest digest `sha256:ccdf7db73d737c92b1d0c6811196a31a4941b170efb4d5435a0dbbed26438669`, `/bin/helix-server` binary SHA-256 `a0a4381cbead77e70760d3d4b27c5fa6ec763c32fbefe0fa2fd9e2a83148967a`; native ARM64 override file: `ops/helix/docker-compose.arm64.yml`)
- **TypeScript client pin:** `@helix-db/helix-db@4.1.0` (`POST /v2/query`),
  wrapped inside `packages/helix-contrib` (which adds typed v0.0.23 AST
  wrappers for native RRF hybrid search, range-index pagination, chunked `$id`
  point reads, and bidirectional `shortest_path`).

`v0.0.23` (CLI `v3.10.1`) is storage-compatible with `v0.0.22` (`v3.10.0`):
neither the storage format nor the index format version changed between
`v0.0.22` and `v0.0.23`, so an existing `v0.0.22` volume opens directly on
`v0.0.23`. As on `v0.0.22`, creating a unique edge equality index upgrades
storage to version 10, which `v0.0.21` and earlier cannot read; Cestus does not
use unique edge indexes. See the
[v3.10.1 release notes](https://github.com/HelixDB/helix-db/releases/tag/v3.10.1).

### SST compression (`HELIX_SST_COMPRESSION=zstd`)

`ops/helix/docker-compose.yml` sets `HELIX_SST_COMPRESSION=zstd` so SlateDB
compresses newly written SST blocks (including WAL SSTs) with zstd. This
reduces on-disk footprint for large corpora (500k+ passages on the T5600) while
preserving `DO_NOT_TRACK=1`, `HELIX_TELEMETRY_LEVEL=off`, and loopback-only
binds. Existing uncompressed SSTs remain readable without migration; newly
flushed and compacted SSTs write with zstd.

### Rollback and rebuild

To roll back from the pinned fork image to the official upstream `v0.0.23`
release, set `services.helix.image` in `ops/helix/docker-compose.yml` to:

```text
ghcr.io/helixdb/helixdb:v0.0.23@sha256:9c1678ad89746689eac5da74927476267737a26345a08313db27c674afe553ac
```

Then pull and restart with `docker compose -f ops/helix/docker-compose.yml pull && docker compose -f ops/helix/docker-compose.yml up -d`.
On native ARM64 hosts without amd64 emulation (or to run the official multi-arch `v0.0.23` image without editing `ops/helix/docker-compose.yml`), layer the pinned override:

```bash
docker compose -f ops/helix/docker-compose.yml -f ops/helix/docker-compose.arm64.yml up -d
```

Because `v0.0.23` keeps the same storage and index format versions as `v0.0.22`,
pinning back to official `v0.0.23` (or `v0.0.22`) opens compatible volumes
directly. If you want to discard compressed SSTs or return to a clean
uncompressed volume (or recover from any unexpected state), treat HelixDB as a
derived projection: recreate the `cestus_helixdb_data` volume with
`HELIX_SST_COMPRESSION` unset (or `none`) and run an authorized ledger rebuild
via `npm run workspace:ops -- projection rebuild --root <workspace> --projection helix`.

### WAL flush interval

`ops/helix/docker-compose.yml` does not set `HELIX_WAL_FLUSH_INTERVAL_MS`.
Leave the variable unset so the pinned server keeps its built-in flush
interval (100 ms on v0.0.23). That default is the crash-durability behavior
for this deployment.

A shorter interval is an explicit opt-in for local-disk latency, for example
`HELIX_WAL_FLUSH_INTERVAL_MS=20` on one scratch process. The server still
acknowledges a write only after the WAL covers the commit, and it groups
those flushes. A crash inside the interval can drop commits that were applied
and not yet flushed. Set the variable only when that durability tradeoff is
accepted for that process.

## Prerequisites on the T5600

- Linux `x86_64` with Docker Engine + Docker Compose v2 (`docker compose version`)
- Node.js 22+ and npm (`npm ci` run in this repo)
- Poppler tools for local PDF extraction (`sudo apt-get install -y poppler-utils` —
  provides `pdfinfo` and `pdftotext`). Mistral OCR is a separate approved step
  later in this runbook. It is not part of bringing Helix up, and it is not a
  Tesseract or `ocrmypdf` pass.
- Tailscale installed and authenticated (Cestus `local-runtime` binds to the
  T5600 tailnet IP; HelixDB stays strictly on `127.0.0.1:6969`)

---

## Milestone 1: Bring Up HelixDB & Verify Safety Invariants

Run all commands below on the T5600 from the Cestus repo root.

### 1. Start HelixDB (loopback-only, disk-persistent, telemetry off)

```bash
docker compose -f ops/helix/docker-compose.yml pull
docker compose -f ops/helix/docker-compose.yml up -d
```

Verify the pinned image digest actually running (note: `.RepoDigests` lives on the image object, not on a container, so compare the container's `.Image` ID against the pinned image's `.Id`):

```bash
PINNED_IMAGE="ghcr.io/thomsendrake/helix-db@sha256:968282ad9dc2838fdec6116d05c0e3df3d0efc752812e7a60f397626a4f6e3ec"
CONTAINER_IMAGE_ID=$(docker inspect --format='{{.Image}}' cestus-helixdb)
PINNED_IMAGE_ID=$(docker image inspect --format='{{.Id}}' "$PINNED_IMAGE")
test "$CONTAINER_IMAGE_ID" = "$PINNED_IMAGE_ID" && echo "OK: container runs pinned image $CONTAINER_IMAGE_ID"
docker image inspect --format='{{.Id}} -> {{index .RepoDigests 0}}' "$PINNED_IMAGE"
```

### 2. Confirm Telemetry Is Off (Before Any Real Document Moves)

Verify the container environment has both `DO_NOT_TRACK=1` and
`HELIX_TELEMETRY_LEVEL=off` (read directly by `helix-server` in
`crates/metrics/src/cli/config.rs`):

```bash
docker inspect --format='{{range .Config.Env}}{{println .}}{{end}}' cestus-helixdb \
  | grep -E '^(DO_NOT_TRACK|HELIX_TELEMETRY_LEVEL)='
```

Expected output:

```text
DO_NOT_TRACK=1
HELIX_TELEMETRY_LEVEL=off
```

If you also installed the optional `helix` CLI on the T5600, disable CLI
telemetry as well and record its status:

```bash
helix metrics off && helix metrics status
```

Additionally, `packages/helix-contrib` refuses every write unless the calling
process environment also sets `DO_NOT_TRACK=1` and `HELIX_TELEMETRY_LEVEL=off`.

### 3. Confirm Health, On-Disk Storage, and Loopback-Only Binding

```bash
curl -sf http://127.0.0.1:6969/healthz && echo ""
curl -sf http://127.0.0.1:6969/readyz && echo ""
curl -sf http://127.0.0.1:6969/v2/diagnostics && echo ""
```

Confirm:
- `/readyz` returns `"ready":true` and `"storage":"open"`.
- `/v2/diagnostics` includes `"id":"storage.durability","status":"pass"` with
  `"HELIX_DATA_DIR is /var/lib/helix."` (proving disk storage, not memory).

Confirm loopback-only bind on the T5600:

```bash
ss -tlnp | grep 6969
```

Expected: `127.0.0.1:6969` only (never `0.0.0.0:6969` or `[::]:6969`).

From **another machine on your tailnet**, confirm the Helix port is unreachable:

```bash
nc -zv -w 3 <T5600-TAILNET-IP> 6969
```

Expected: connection refused / timed out.

### 4. Run the Milestone 1 Smoke Test (Restart Persistence + Synthetic Drop + Untouched Ledger)

```bash
DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off npm run helix:smoke -- \
  --url http://127.0.0.1:6969 \
  --restart-cmd "docker compose -f ops/helix/docker-compose.yml restart helix"
```

If you already have a Cestus portable workspace at `/path/to/workspace`, pass
`--ledger /path/to/workspace/ledger/ontology.sqlite` to prove that specific
SQLite ledger file is byte-for-byte untouched by the write, restart, and drop.

Expected JSON result includes:
- `"ok": true`
- `"storageDurableOnDisk": true`
- `"restarted": true`
- `"persistedAcrossRestart": true`
- `"droppedAndConfirmedGone": true`
- `"ledgerUntouched": { ... }`

---

## Milestone 2: Load One Real Produced I-4 Document Into Live Helix

The real Seminole Sheriff, Orange County, and Osceola Corrections productions
are kept locally on the T5600 and are not in this repository.

### 1. Ensure a Portable Workspace Exists

If you do not yet have a portable workspace on the T5600:

```bash
npm run local:workspace:create -- \
  --workspace /srv/cestus/i4-workspace \
  --workspace-id ws_i4_corridor \
  --label "I-4 Corridor ICE Detention"
```

### 2. Place One Produced File in a Read-Only Folder and Run the Single Load Command

Put one real produced file (e.g., from Seminole Sheriff, Orange County, or
partial Osceola Corrections) in a dedicated directory such as
`/srv/cestus/incoming/seminole-doc-001/`, then run this **single command**:

```bash
DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off \
CESTUS_HELIX_URL=http://127.0.0.1:6969 \
npm run helix:load-doc -- \
  --workspace /srv/cestus/i4-workspace \
  --source /srv/cestus/incoming/seminole-doc-001 \
  --source-id src_seminole_sheriff \
  --label "Seminole County Sheriff" \
  --scan scan_seminole_001 \
  --import imp_seminole_001
```

What this single command executes:
1. Verifies `DO_NOT_TRACK=1` + `HELIX_TELEMETRY_LEVEL=off`, Helix `/readyz`, and
   `/v2/diagnostics` on-disk durability.
2. Runs the existing Cestus ingestion CLI path in order:
   `register-source` (skipped automatically when the source is already
   registered with the same label and root directory) -> `dry-run` ->
   `approve-import` (enforcing `imp_` prefix) -> `import` -> `parse`
   (`runParseJobs`).
3. Writes the `Document` node (plus `Passage` nodes if text was extracted, or
   marks `unextracted: true` with zero fabricated passages if the file is an
   unextracted scan) into the live Helix graph through `packages/helix-contrib`.
4. Cross-checks that the Helix `Document` node's `evidenceId` and `contentHash`
   match the SQLite `evidence.ingested` ledger event and the canonical blob
   bytes on disk.

### 2b. Correcting a Registered Source Label (Append-Only)

Never edit or delete rows in `ledger/ontology.sqlite`. To correct a registered
source collection's label, append an `ingestion.source.label.updated` event to
its existing `ingestion_source_<source-id>` stream with `update-source`:

```bash
DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off \
CESTUS_HELIX_URL=http://127.0.0.1:6969 \
node packages/ingestion/bin/cestus-ingest.mjs ingest update-source \
  --workspace /srv/cestus/i4-workspace \
  --source-id src_osceola_county \
  --label "Osceola County Sheriff's Office" \
  --rationale "Use official agency name for Osceola production"
```

**Producer identity is separate from the collection label.**
Register a known producer with both `--agency-id` and `--agency-name`. Imports
copy that identity onto their production links, and Helix projects one `Agency`
per canonical ID. Collection relabeling does not change producer identity.
`Document.sourceLabel` preserves the ingest-time label; it is never evidence of
producer identity. Legacy records remain unknown until a human reviews source
provenance and records an attribution decision. Never use the label alone.

Preview an attribution on a scratch copy first. Use the approving human's
recorded actor ID and label, a stable decision ID, and a source-grounded
rationale. The preview opens SQLite read-only and does not contact Helix.

```bash
node packages/ingestion/bin/cestus-ingest.mjs ingest attribute-producer \
  --workspace /srv/cestus/i4-check --workspace-id ws_i4_corridor \
  --actor-id '<approved-human-actor-id>' --actor-label '<approved-human-label>' \
  --decision-id '<stable-decision-id>' --rationale '<source citation and decision rationale>' \
  --assignments '[{"sourceCollectionId":"src_example","producer":{"agencyId":"agency_example","name":"Example Agency"}}]' \
  --dry-run
```

After approval and a verified SQLite backup, preview the exact target and
replace `--dry-run` with `--apply --expected-revision <preview-revision>`.
All new assignments commit atomically to the ledger. Repeating the same
decision returns the original event IDs; changing an existing producer is
refused. Check the output before running any separately authorized Helix rebuild.

> **Upgrading a pre-existing Helix projection:** Use the authorized rebuild
> procedure for the exact workspace and target. Incremental sync will not
> upgrade an older investigative projection or rewrite already-projected
> document and production metadata after a human attribution.

### 3. Verify `GET /api/ontology/workspace` Reads Helix and Fails Closed When Helix Stops

Start Cestus `local-runtime` pointing at the workspace and loopback Helix
(use `--bind tailnet --host <T5600-TAILNET-IP>` when fronting over Tailscale):

```bash
DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off \
CESTUS_LOCAL_STORAGE=portable-workspace \
CESTUS_WORKSPACE_ROOT=/srv/cestus/i4-workspace \
CESTUS_HELIX_URL=http://127.0.0.1:6969 \
npm run local:runtime
```

Query `/api/ontology/workspace` with your configured auth token:

```bash
curl -sf -H "Authorization: Bearer $CESTUS_LOCAL_AUTH_TOKEN" \
  http://127.0.0.1:8787/api/ontology/workspace
```

Stop HelixDB and confirm `/api/ontology/workspace` fails closed with HTTP `503`
(instead of reconstructing from the ledger):

```bash
docker compose -f ops/helix/docker-compose.yml stop helix
curl -i -H "Authorization: Bearer $CESTUS_LOCAL_AUTH_TOKEN" \
  http://127.0.0.1:8787/api/ontology/workspace
docker compose -f ops/helix/docker-compose.yml start helix
```

### 4. Verify Rebuild-From-Ledger Reproduces the Exact Same ID & Hash

Run `projection rebuild` for `--projection helix` (opens SQLite read-only,
drops the workspace's logical database in Helix, replays ledger events +
blobs/derivatives, waits until the Passage text index is already active or its
build has succeeded, and writes a fingerprint manifest under
`projections/helix/projection.json`):

```bash
DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off \
CESTUS_HELIX_URL=http://127.0.0.1:6969 \
npm run workspace:ops -- projection rebuild \
  --root /srv/cestus/i4-workspace \
  --projection helix
```

Compare `projections/helix/projection.json` before and after a second rebuild:
`documents[].evidenceId`, `documents[].contentHash`, and
`fingerprint.provenanceDigest` match identically, and the SQLite ledger event
count is unchanged.

---

## Read-only cross-agency passage query

`npm run helix:query` searches `Passage.text` on the configured Helix endpoint
(default `http://127.0.0.1:6969`, or `CESTUS_HELIX_URL`). It is read-only: it
sends `POST /v2/query` read batches only, and it does not write to Helix.
`DO_NOT_TRACK` and `HELIX_TELEMETRY_LEVEL` are not required for this command.

When `--workspace` is a portable workspace root, the command opens
`ledger/ontology.sqlite` read-only and compares the Helix projection watermark
to the ledger head with the same check as `GET /api/ontology/workspace`
(`HELIX_PROJECTION_LAG`). If the projection lags, the command exits non-zero
and prints the ledger head (`revision`, `lastAuthorityId`, `logDigest`) and the
projection watermark. It does not write the ledger. A workspace root that does
not yet have `ledger/ontology.sqlite` is compared as an empty ledger head, and
the command does not create the file. No watermark, or a watermark for that
empty head (`revision` 0, `lastAuthorityId` `empty`, and the empty log digest),
does not require `--allow-stale`. Any other stored watermark exits non-zero.

`--allow-stale` continues anyway. It prints a warning and, with `--json`,
sets `"stale": true` on the report. A `--workspace` value that is only a
database id such as `ws_i4_corridor` has no ledger root, so freshness can't
be checked. That form exits non-zero unless `--allow-stale` is set.

The traversal is the same shape used for the I-4 corridor term check: Passage
nodes in the workspace database whose `text` contains any of the `--contains`
terms (`Predicate.or` of `Predicate.contains`, case-sensitive). `--bm25 <query>`
is a separate ranked search of the `Passage.text` index for that workspace
(`_db`). It uses the same hit fields plus `score`. It does not replace
`--contains`: punctuation such as `287(g)` stays on the exact substring path.
If the text index is missing or still building, `--bm25` exits with an error
instead of an empty hit list. `--allow-stale` does not change that. Rebuild
drops nodes and then drops and recreates the text index, because
`createTextIndexNodes` is `if_not_exists` and would otherwise leave the old
index in place. The watermark is recorded only after that new build is
`already_active` or its status is `succeeded`. A blocked build fails the
rebuild. This command still sends no writes. It does not run a vector search. `--agency` is applied after the
server's 800-hit cap. When that cap is full, `summary.truncated` is true and
`spansMinAgencies` is null. Document and
Agency nodes are then read in that same database. Each hit's `agencyName` is
`Agency.name`. The document ingest-time label snapshot is not used.
`documentId` is the Document stable key (`doc:<evidenceId>`). `contentHash`
comes from the Document node when that node is present.

`--workspace` is a portable workspace root (the database id is read from
`cestus-workspace.json`) or a database id such as `ws_i4_corridor`. A database
id has no ledger to compare, so it requires `--allow-stale`.
`--agency` keeps hits whose `Agency.name` matches (case-insensitive) or whose
`sourceCollectionId` matches exactly. `--min-agencies N` does not drop hits; it
sets `summary.spansMinAgencies` to whether the distinct agencies in the hits
are at least N. Omit `--json` for the human-readable report.

Reproduce the 287(g) / WSO / Task Force Model search against the I-4 workspace:

```bash
CESTUS_HELIX_URL=http://127.0.0.1:6969 \
npm run helix:query -- \
  --workspace /srv/cestus/i4-workspace \
  --contains "287(g)" \
  --contains "287g" \
  --contains "WSO" \
  --contains "Task Force Model" \
  --min-agencies 2 \
  --json
```

The same query addressed by database id, without mounting a workspace root:

```bash
npm run helix:query -- \
  --workspace ws_i4_corridor \
  --allow-stale \
  --contains "287(g)" \
  --contains "287g" \
  --contains "WSO" \
  --contains "Task Force Model"
```

Rank ordinary words with the text index. The report adds `retrieval: "bm25"` and a `score` on each hit:

```bash
npm run helix:query -- \
  --workspace ws_i4_corridor \
  --allow-stale \
  --bm25 "task force" \
  --json
```

`--json` prints a report of this shape (counts and hits depend on the live
graph; this example is only the contract):

```json
{
  "ok": true,
  "endpoint": "http://127.0.0.1:6969",
  "database": "ws_i4_corridor",
  "terms": ["287(g)", "287g", "WSO", "Task Force Model"],
  "agency": null,
  "minAgencies": 2,
  "summary": {
    "hitCount": 1,
    "agencyCount": 1,
    "spansMinAgencies": false,
    "hitsByAgency": [
      {
        "agencyName": "Seminole County Sheriff",
        "sourceCollectionId": "src_seminole_sheriff",
        "hitCount": 1
      }
    ]
  },
  "hits": [
    {
      "passageId": "passage:ev_example:parse_1:0",
      "locator": "{\"kind\":\"page\",\"page\":3}",
      "snippet": "...287(g) task force...",
      "documentId": "doc:ev_example",
      "evidenceId": "ev_example",
      "contentHash": "sha256:<64 hex chars>",
      "sourceCollectionId": "src_seminole_sheriff",
      "agencyName": "Seminole County Sheriff"
    }
  ]
}
```

A `--bm25` report uses the same hit fields plus `score`, and names the mode:

```json
{
  "ok": true,
  "endpoint": "http://127.0.0.1:6969",
  "database": "ws_i4_corridor",
  "terms": ["task force"],
  "retrieval": "bm25",
  "agency": null,
  "minAgencies": null,
  "summary": {
    "hitCount": 1,
    "agencyCount": 1,
    "spansMinAgencies": null,
    "truncated": true,
    "hitsByAgency": [
      {
        "agencyName": "Seminole County Sheriff",
        "sourceCollectionId": "src_seminole_sheriff",
        "hitCount": 1
      }
    ]
  },
  "hits": [
    {
      "passageId": "passage:ev_example:parse_1:0",
      "locator": "{\"kind\":\"page\",\"page\":3}",
      "snippet": "...task force...",
      "documentId": "doc:ev_example",
      "evidenceId": "ev_example",
      "contentHash": "sha256:<64 hex chars>",
      "sourceCollectionId": "src_seminole_sheriff",
      "agencyName": "Seminole County Sheriff",
      "score": 1.5
    }
  ]
}
```

`summary.hitsByAgency` lists one row per agency (plus an unknown-agency row
when a hit has no source collection). `summary.agencyCount` counts identified
agencies only. When `--allow-stale` was required, the same object includes
`"stale": true`. `summary.truncated` is present only when a BM25 result filled
the requested cap.

---

## Pin the harness eval to live ledger passages

`npm run helix:harness-eval` (and `npm run verify`) scores the derived fixture
checked into the repo. That fixture is labeled `fixture-not-live-data`. Its
sentences are hand quotations, so the exact-span harness reports 0 verified.

The live score is a separate file, labeled `live-t5600-pinned`. Generate it on
the T5600, where the ledger and loopback Helix are local. This command is
read-only: it does not write the ledger, the blob store, the derivative store,
or Helix. It reads extraction derivatives as the passage text, checks that
Helix carries the same passage id, locator, text, and span hash, and writes
only the fixture file. If a case cannot be filled from a real passage, the
command stops and does not invent text. The missing-passage test case can pin
an extraction without a matching passage, but repin refuses if a real passage
in that extraction contains one of the case's literals.

From the Cestus repo on the T5600:

```bash
pnpm eval:repin -- --workspace /srv/cestus/i4-workspace
```

`npm run eval:repin -- --workspace /srv/cestus/i4-workspace` is the same script.
Helix defaults to `CESTUS_HELIX_URL` or `http://127.0.0.1:6969`. The fixture
is written to `packages/agent/fixtures/i4-live-t5600.pinned.json` unless you
pass `--out`. `--dry-run` prints the score and does not write the file.

The file records `live-t5600-pinned`, the ledger watermark (`revision`,
`lastEventId`, `logDigest`; Helix stores that id as `lastAuthorityId`), and the passage id, span hash, and quote hash
for each cited passage. Verified statements are exact spans of those passages.
The Osceola page 4 claim stays the 48-hour row and is scored out of context
when that page contains `48 hours` and does not contain `ICE hold`. Passages
are copied from the ledger derivatives only. Credential-shaped text is refused.
Absolute paths and home-directory paths are reduced to a file name before they
are written.

Re-score the file without the T5600 after it has been generated:

```bash
npm run helix:harness-eval -- --fixture packages/agent/fixtures/i4-live-t5600.pinned.json
```

When that file is present, `npm run helix:harness-eval` and `npm run verify` score it.
Without the file, those commands score the derived fixture and print `fixture-not-live-data`.

### Orange County IGA renewal evidence (live ledger revision 292)

`q2-seminole-orange-renewal-statement` verifies what Seminole reported, not
whether Orange County executed the renewal. The August 13, 2025 email
(`5_Emails_ICE.pdf`, pp. 86–87) says Orange County had recently executed one
but does not identify the renewal instrument.

- The October 10, 2022 Orange County memo
  (`US_Marshall_Agreement___Documents___2022.pdf`, pp. 1–2) requests approval
  and signature of an amendment to USMS agreement 18-04-0023. It does not
  establish the renewal reported in the email.
- Legistar 26-0649 (pp. 1–3) documents a later replacement of the existing
  USMS agreement. The scanned form shows Board approval and the county
  administrator's signature dated June 2, 2026; its federal signature and
  effective-date fields are blank. The memo calls for sending the
  county-signed agreement to USMS for countersignature. Even the county
  signature on this copy postdates the Seminole email.

To verify `q2-orange-iga-renewal-fact`, pin a ledger passage from the signed
renewal in place by August 13, 2025, or a contemporaneous Orange County or
USMS record identifying that specific renewal and attesting to its execution.
Do not substitute the later replacement or the Seminole report. The current
repin intentionally exercises a quote mismatch against PRR-162016 and leaves
the fact unverifiable; both live eval commands scored revision 292 at
15 verified, 1 wrong, 3 unverifiable, and 2 unsupported.

---

## PDF and image parse engine

New workspaces record `ingestion.parse-engine.configured` with engine
`mistral-ocr`. That event does not by itself send bytes. A human records the
region and retention sentence once for the workspace. The latest event wins.
A ledger with no such event keeps Poppler first and per-file OCR approval
(`poppler-with-approval`). Do not point these commands at the real I-4 corpus
until that workspace sentence is one you accept.

`mistral-ocr` sends every PDF, PNG, JPEG, WEBP, and TIFF through Mistral.
Images use `document.type: "image_url"` and a base64 `data:` URL. An image is
one page: the passage locator is page 1, and the derivative still stores the
concrete model, confidence, and zero-based blocks. PDFs stay in windows of at
most 50 pages, repeating the original bytes, inside 50 MiB and 1,000 pages.
Images must be 20 MiB or smaller. A missing environment variable or a file
outside those caps fails that file and does not fall back to Poppler. New
approvals and requests pin `mistral-ocr-2512`; historical
`mistral-ocr-latest` approvals remain in the ledger but cannot authorize
another send. Reconfigure the workspace or approve the exact file again.

A dispatched window with no stored response is not sent again unless its job
recorded a response-validation failure and a human approved a new job after
that failure. Rerunning the failed job does not resend, and a dispatch with an
uncertain outcome or no recorded failure still blocks resends. Switching the
engine and switching back reuses validated windows from the pinned model.
To recover a rejected file in workspace Mistral mode, use a new per-file approval.

`poppler-with-approval` is the previous path. Poppler parses PDFs. Mistral runs
only after `approve-mistral-ocr` for that file's exact bytes. Images have no
local parser: without that per-file approval they stay unparsed and the job
says so.

`public_safe` still gates external knowledge extraction. It does not gate this
OCR path.

The key is `MISTRAL_API_KEY` in the environment of the process that runs the
job. Do not put it in a command argument, a ledger event, or a test.

1. Set the engine. This does not call Mistral.

```bash
node packages/ingestion/bin/cestus-ingest.mjs ingest configure-parse-engine \
  --workspace /srv/cestus/i4-workspace \
  --engine mistral-ocr \
  --approved-by actor_REPLACE \
  --region-retention "REPLACE with the region and retention terms you accept."
```

To return to Poppler plus per-file approval:

```bash
node packages/ingestion/bin/cestus-ingest.mjs ingest configure-parse-engine \
  --workspace /srv/cestus/i4-workspace \
  --engine poppler-with-approval \
  --approved-by actor_REPLACE
```

2. Import, then `parse`. In `mistral-ocr` mode that sends each eligible PDF and
   image. In `poppler-with-approval` mode, approve one file when you want OCR.
   The per-file command prints the page count, the zero-based windows, and the
   repeated-transfer total. It does not call Mistral.

```bash
node packages/ingestion/bin/cestus-ingest.mjs ingest approve-mistral-ocr \
  --workspace /srv/cestus/i4-workspace \
  --evidence ev_REPLACE \
  --content-hash sha256:REPLACE \
  --approved-by actor_REPLACE \
  --region-retention "REPLACE with the region and retention terms you accept for this file."
```

3. Read that JSON. If `callCount` is not what you intend to pay for, stop.
4. Run the approved job. `--calls` must equal the printed `callCount`.

```bash
MISTRAL_API_KEY="REPLACE" \
node packages/ingestion/bin/cestus-ingest.mjs ingest run-mistral-ocr \
  --workspace /srv/cestus/i4-workspace \
  --evidence ev_REPLACE \
  --approval evt_REPLACE \
  --calls REPLACE
```

5. Confirm the new `ingestion.parse.completed` event names parser `mistral-ocr`,
   an `outputHash`, and `coverageStatus`. The derivative at that hash has
   `extractor.engine` and `extractor.engineVersion` set to the concrete model
   string from the provider, not `mistral-ocr-latest`, plus `pageConfidence`
   and zero-based `ocrBlocks`. PDF passage locators stay 1-based pages. An image
   uses a single page 1 locator.
6. Run the same `run-mistral-ocr` command again. It must report
   `"networkCalls": 0`.
7. Rebuild the projection. The SQLite event count stays the same, and the
   passage stable keys and span hashes match the previous rebuild. Rebuild
   reads the stored derivative and does not call Mistral.

`.xlsx` files are not OCR. After `parse`, a workbook's passages are header-bound
data rows built from cached cells (including valid OOXML workbooks recorded as
`application/octet-stream`), with Excel serial dates decoded to ISO dates and
long rows chunked into bounded passages. A formula without a cached value is an
empty cell. A file that is not a workbook remains `ingestion.parse.failed` with
the unsupported message. To append upgraded row-level extractions for legacy
cell-level workbooks or previously unparsed `application/octet-stream` workbooks
without rewriting ledger history, run:

```bash
node packages/ingestion/bin/cestus-ingest.mjs ingest reparse \
  --workspace /srv/cestus/i4-workspace
```

## Optional Local Embedding Sidecar (`--profile embeddings`, Phase 2 C5)

Cestus defaults to BM25-only passage search so `docker compose -f ops/helix/docker-compose.yml up -d`
starts only `cestus-helixdb` with zero extra containers or RAM overhead.

To enable native HelixDB `v0.0.23` RRF hybrid search (`BM25 + Dense Vector` via
`hybrid_search_nodes` with `rrf_k = 60` and `Passage.embedding` Cosine HNSW),
run the optional loopback-only embedding sidecar profile on the T5600.

### Safety invariants for local embeddings

- **Loopback-only enforcement (fail-closed):** `LocalEmbeddingProvider` in
  `packages/ontology/src/helix-embeddings.ts` accepts ONLY `127.0.0.1`, `::1`,
  or `localhost` endpoints and disables HTTP redirects (`redirect: "error"`).
  Any non-loopback host is rejected fail-closed so corpus text never leaves the
  T5600 to a third-party embedding API.
- **Zero telemetry & offline default:** The `embeddings` Compose service sets
  `DO_NOT_TRACK=1`, `HF_HUB_DISABLE_TELEMETRY=1`, `HF_HUB_OFFLINE=1`, and
  `TRANSFORMERS_OFFLINE=1`, enables `--auto-truncate` on the TEI sidecar so
  passages exceeding a model's 512-token context window never abort batch
  embedding with HTTP `413`, and publishes only `127.0.0.1:8082` (configurable
  via `HELIX_EMBEDDINGS_HOST_PORT`).
- **Client-side token-safe truncation & HTTP 413 fallback:** `LoopbackHttpEmbeddingProvider`
  proactively bounds each embedding input to `CESTUS_EMBEDDINGS_MAX_INPUT_CHARS`
  (default `1200` characters) before calling `/v1/embeddings`, and if the
  endpoint still returns HTTP `413`, binary-splits failing batches and applies
  bounded per-item progressive truncation without aborting the rebuild.
- **Clean-only embedding & withholding parity:** Tombstoned, quarantined,
  `credential_risk`, content-matched withheld, and credential-shaped passages
  are never sent to `embedBatch` and never receive a `Passage.embedding` vector.
  Targeted quarantine/tombstone drops delete the document's `Passage` nodes
  (and their vectors) and evict matching entries from the local derived cache.
- **Derived & rebuildable cache:** `ContentAddressedEmbeddingCache` stores
  compact little-endian `f32` vector files keyed by
  `sha256(modelId:dimensions:extractionContentHash:passageIndex:normalizedPassageTextHash)`
  under the workspace derived-cache directory. Deleting the cache directory is
  always safe; SQLite remains the sole authoritative ledger.

### Memory & storage sizing on the T5600

- Recommended default model: **`BAAI/bge-small-en-v1.5`** (`384` dimensions,
  `f32` = `1,536` bytes per passage).
- Raw vector footprint at `500,000` passages: **~768 MB** (`500,000 × 1,536 B`),
  plus HNSW graph overhead (~1.2–1.5 GB RAM in HelixDB).
- Compatible with any local loopback OpenAI-compatible `/v1/embeddings` server
  (e.g., Hugging Face TEI CPU container via `--profile embeddings`, local
  `llama-server --embedding`, or an ONNX loopback sidecar).

### 1. One-time model prefetch (before loading corpus data)

Download the model weights into the `cestus_helix_embeddings_models` volume
once with `HF_HUB_OFFLINE=0`, confirm `/health` reports ready, then restart
with `HF_HUB_OFFLINE=1`:

```bash
HF_HUB_OFFLINE=0 docker compose -f ops/helix/docker-compose.yml \
  --profile embeddings up -d embeddings
curl -sf http://127.0.0.1:8082/health && echo ""
docker compose -f ops/helix/docker-compose.yml --profile embeddings stop embeddings
```

### 2. Run in zero-egress offline mode

Start both HelixDB and the offline loopback embedding sidecar:

```bash
docker compose -f ops/helix/docker-compose.yml --profile embeddings up -d
```

Verify loopback-only binding and `/v1/embeddings` response:

```bash
ss -tlnp | grep 8082
curl -sf http://127.0.0.1:8082/v1/embeddings \
  -H "Content-Type: application/json" \
  -d '{"model":"BAAI/bge-small-en-v1.5","input":["intergovernmental detention agreement"]}' \
  | head -c 200 && echo ""
```

Expected: `127.0.0.1:8082` only (never `0.0.0.0:8082`), returning a 384-d
finite float array.

### 3. Enable opt-in hybrid embeddings in Cestus

Starting the Compose profile runs the sidecar only; Cestus stays BM25-only until
you explicitly export the loopback embedding endpoint:

```bash
export CESTUS_EMBEDDINGS_BASE_URL="http://127.0.0.1:8082"
export CESTUS_EMBEDDINGS_MODEL="BAAI/bge-small-en-v1.5"
export CESTUS_EMBEDDINGS_DIMENSIONS="384"
# Optional: override client-side per-input truncation ceiling (defaults to 1200 chars)
# export CESTUS_EMBEDDINGS_MAX_INPUT_CHARS="1200"
# Optional: override derived cache path (defaults to <workspace>/projections/embeddings-cache)
# export CESTUS_EMBEDDINGS_CACHE_DIR="/var/lib/cestus-embeddings-cache"
```

Any non-loopback host in `CESTUS_EMBEDDINGS_BASE_URL` fails closed before any
network call.

Activating embeddings on an existing BM25-only projection (or changing model or
dimensions) requires an explicit projection rebuild so every clean passage is
embedded and the `Passage.embedding` vector index matches the active model:

```bash
npm run workspace:ops -- projection rebuild \
  --workspace "$CESTUS_WORKSPACE_ROOT" \
  --projection helix-graph \
  --helix-url http://127.0.0.1:6969
```

End-to-end verification (distinguishing hybrid from BM25-only):

1. Check `<workspace>/projections/helix-graph/projection.json` contains
   `"embeddingModelId": "BAAI/bge-small-en-v1.5"` and `"embeddingDimensions": 384`.
2. Start `local-runtime` with the same `CESTUS_EMBEDDINGS_*` environment variables
   so specialist passage search (`searchInvestigativePassagesBatch`) and
   incremental sync (`syncLedgerToHelix`) use the matching provider; confirmed
   hybrid queries return `retrievalMode: "hybrid"` with `stats.hybrid.queries > 0`,
   whereas BM25-only queries (when `CESTUS_EMBEDDINGS_BASE_URL` is unset, the
   sidecar is stopped, or the model/dimension does not match the projection)
   return `retrievalMode: "bm25"` with `stats.bm25.queries > 0` while keeping
   all watermark, provenance, and withholding checks fail-closed.

## Fronting With Tailscale Later

HelixDB itself stays bound to `127.0.0.1:6969` because the standalone server
has no built-in authentication. Access from other tailnet devices goes through
Cestus `local-runtime` configured with `--bind tailnet --host <T5600-TAILNET-IP>`
and its required auth token / one-time session bootstrap (see
`docs/operations/tailnet-engineering-preview.md`). Do not publish port `6969`
directly on `0.0.0.0` or the tailnet interface.

## Native Fallback (Without Docker)

If you ever need to run `helix-server` directly without Docker on Linux `x86_64`
(the same method used for live CI/VM verification), extract `/bin/helix-server`
from the pinned fork `linux/amd64` OCI image
(`ghcr.io/thomsendrake/helix-db@sha256:968282ad9dc2838fdec6116d05c0e3df3d0efc752812e7a60f397626a4f6e3ec`),
or from the official `v0.0.23` rollback `linux/amd64` OCI layer (where
`/bin/helix-server` SHA-256 equals
`a0a4381cbead77e70760d3d4b27c5fa6ec763c32fbefe0fa2fd9e2a83148967a`), and run it
with:

```bash
DO_NOT_TRACK=1 \
HELIX_TELEMETRY_LEVEL=off \
HELIX_SST_COMPRESSION=zstd \
HELIX_HTTP_ADDR=127.0.0.1:6969 \
HELIX_GRPC_ADDR=127.0.0.1:6970 \
HELIX_DATA_DIR=/var/lib/cestus-helix \
HELIX_HOME=/var/lib/cestus-helix/.helix \
/usr/local/bin/helix-server
```
