# HelixDB upstream contribution audit

Report only. Nothing in this document was filed, commented, or opened on any
HelixDB repository. The TypeScript client `@helix-db/helix-db` is not a
separate repository: npm records its source as
[`HelixDB/helix-db`](https://github.com/HelixDB/helix-db) directory
`sdks/typescript`.

Checked on 2026-11-29 against:

- HelixDB `main` at
  [`76904050cc5d8ef925e182e518bc01c30208628f`](https://github.com/HelixDB/helix-db/commit/76904050cc5d8ef925e182e518bc01c30208628f)
  (`Default the CLI to Docker v0.0.19 (#1345)`, 2026-11-26), shallow clone.
- npm `@helix-db/helix-db`: published versions stop at `3.2.0` (Apache-2.0).
  `npm view @helix-db/helix-db@4.0.0` returns 404.
- Open and closed issues and pull requests on `HelixDB/helix-db`, searched by
  the terms below. GitHub search is lexical and can miss a thread whose title
  and body use different words.

Cestus sources for the candidates are `packages/helix-contrib` (Apache-2.0,
no Cestus domain types), the Helix adapter in
`packages/ontology/src/helix-adapter.ts`, the passage query in
`packages/ontology/src/helix-text-query.ts`, `ops/helix/docker-compose.yml`,
`docs/ops/helix-t5600.md`, and the earlier candidate list in
`docs/helix-refactor-plan.md`. Recent Cestus history that matters here is
[PR #52](https://github.com/ThomsenDrake/Cestus/pull/52) (deterministic
provenance and `supersedeNode`) and
[PR #53](https://github.com/ThomsenDrake/Cestus/pull/53) (contains-any read
helper).

## License and contribution fit

| Tree | License | What that means for a contribution |
| --- | --- | --- |
| `HelixDB/helix-db` | Apache-2.0 (`LICENSE`). There is no `CONTRIBUTING.md`. Contributor instructions are `AGENTS.md` (Rust encoding in `crates/db/src/encoding/v2`, clippy `-D warnings`, rustfmt, edition 2024) plus `CODE_OF_CONDUCT.md`. Docs live in `docs/` as MDX. SDK changes live in `sdks/typescript` (and the matching Rust, Python, and Go SDKs). | A contribution is submitted under Apache-2.0. Engine work has to follow `AGENTS.md`. The TypeScript SDK is a query DSL (`g()`, batches, `Predicate`, `IndexSpec`), not an application framework. |
| `packages/helix-contrib` | Apache-2.0, copyright line "Copyright 2026 HelixDB Contrib Contributors". | This package is license-compatible with HelixDB. Keep its copyright notice if the file is redistributed. |
| Rest of Cestus | No repository `LICENSE`. | Files outside `packages/helix-contrib` do not have a grant that can be submitted upstream. Replay planning, the passage-query join, the T5600 runbook, and ingestion events stay in Cestus. |

Strip before any upstream submission: Cestus labels and edges (`Agency`,
`Document`, `Passage`, `Production`, `PRODUCED`, `HAS_PASSAGE`, `BOUND_TO`),
ledger event names, `evidenceId` / `imp_` / `src_` / `ev_` grammar, tombstone
and quarantine policy, I-4 or agency names, Tailscale, the T5600, workspace
paths, and the SQLite ledger. Also strip the in-memory test double's Cestus
telemetry defaults only if the example is rewritten as a generic one; the
generic env check itself is covered below.

## Ranked candidates

Rank is value to a generic Helix user divided by how much of Helix would have
to change. No calendar estimates. "Already upstream" links are `main` at the
commit above.

### 1. Unique edge key

**Recommendation: file an issue first.** Replay-safe edge inserts are a real
engine gap, and the Cestus workaround is an application lookup, not an
implementation Helix can merge.

| | |
| --- | --- |
| What it is | Idempotent edge insert keyed by a caller-supplied `stableKey`. `HttpHelixGraphTransport.insertEdge` writes with `addE`, then reads the edge back with `eWithLabel(...).has("stableKey", ...)`. `AppendOnlyHelixWriter.appendEdge` skips the second insert when that key and its provenance and endpoints match. |
| Cestus paths | `packages/helix-contrib/src/client.ts` (`insertEdge`, `findEdge`), `packages/helix-contrib/src/append-only-writer.ts` (`appendEdge`), `packages/helix-contrib/README.md`. |
| Upstream home | Server index kind next to node unique equality, plus `IndexSpec` in `sdks/typescript/src/dsl.ts` and the Rust, Python, and Go SDKs. Docs: `docs/database/helix-db/query-guides/secondary-indexes.mdx` and `docs/database/helix-db/core-concepts/data-model.mdx`. |
| Already upstream? | The absence is documented, and no equivalent exists. [`data-model.mdx`](https://github.com/HelixDB/helix-db/blob/76904050cc5d8ef925e182e518bc01c30208628f/docs/database/helix-db/core-concepts/data-model.mdx) says uniqueness is node equality only. [`writing-data.mdx`](https://github.com/HelixDB/helix-db/blob/76904050cc5d8ef925e182e518bc01c30208628f/docs/database/helix-db/query-guides/writing-data.mdx) says edges are never deduplicated: the same `addE` twice creates parallel edges. `IndexSpec` on `main` has `nodeUniqueEquality` and `edgeEquality` (non-unique). `edgeEquality` has no `unique` field (`sdks/typescript/src/dsl.ts`). Issue and PR search for "unique edge", `edgeUnique`, and "edge uniqueness" returned nothing. |
| Fit | An `edgeUniqueEquality` index matches the existing node-unique design and the secondary-index docs. The client-side lookup does not: Helix's own upsert recipe is a unique index plus a conditional write (`writing-data.mdx`, "Create or update a node"; Cypher "Upsert without MERGE"), and that recipe exists for nodes only. |
| Strip | `_db`, `_fromStableKey`, `_toStableKey`, provenance fields, and the allowlist. Those are Cestus conventions on an untyped property bag. |
| License | The lookup lives in `packages/helix-contrib` (Apache-2.0). The index itself would be new Helix code, not a paste of that lookup. |

### 2. Append-only mode with an explicit rebuild

**Recommendation: file an issue first.** Any ledger-backed app needs the
server to reject quiet mutation. A client wrapper cannot, because another
client can still `drop`.

| | |
| --- | --- |
| What it is | `AppendOnlyHelixWriter` refuses `drop`, `setProperty`, and `removeProperty` on recorded elements. The one destruction path is `rebuild(databaseName, entries)`, which checks the database name, drops nodes whose `_db` property matches, replays a caller log, and returns a fingerprint that ignores engine ids. |
| Cestus paths | `packages/helix-contrib/src/append-only-writer.ts` (`drop`, `setProperty`, `removeProperty`, `rebuild`), `packages/helix-contrib/src/client.ts` (`dropDatabase`). Cestus calls `rebuild` from `rebuildHelixFromLedger` in `packages/ontology/src/helix-adapter.ts`. |
| Upstream home | A server open mode or label flag, not a method on the TypeScript DSL. Docs would be a short section beside `writing-data.mdx`. |
| Already upstream? | No append-only or audit open mode. `drop`, `setProperty`, and `removeProperty` are ordinary mutations (`writing-data.mdx`). Issue search for provenance, append-only, and supersede did not find this feature (hits were planner provenance, a range-index ordering bug, and unrelated memory and SDK-publish issues). |
| Fit | `AGENTS.md` would apply to the storage change. Dropping `packages/helix-contrib` into `sdks/typescript` would not: the SDK builds operation trees, and this writer is an application policy on top of properties named `stableKey` and `_db`. Helix Cloud database selection (`x-helix-database-id`) is a gateway header; the local server is one database (`docs/database/helix-db/query-guides/http-api.mdx`). `_db` is how Cestus isolates workspaces on that single database. |
| Strip | The entire replay log of Cestus events, watermark semantics tied to ledger event ids, tombstone-triggered full rebuild, and `Synthetic*` drop rules in `dropSyntheticNode`. |
| License | The writer is Apache-2.0. An issue can describe the behavior. A patch that copies the writer into the SDK should wait until maintainers ask for a client example. |

### 3. Type `addE` as an edge stream

**Recommendation: file an issue first.** The mistype is real and already
written down for Rust, TypeScript, and Python. A one-language pull request
would fight that shared contract.

| | |
| --- | --- |
| What it is | After `addE`, Cestus ignores the write result and reads the edge back by `stableKey`. The comment in `insertEdge` says SDK 3.2.0 types `addE` as a node stream. |
| Cestus paths | `packages/helix-contrib/src/client.ts` (`insertEdge`, around the `addE` call). |
| Upstream home | `Traversal.addE` in `sdks/typescript/src/dsl.ts` (return state `"nodes"`), and the same typing in the Rust and Python SDKs. Docs already describe the behavior. |
| Already upstream? | Yes, as a documented inconsistency, still present on `main` where `package.json` says SDK 4.0.0. [`writing-data.mdx`](https://github.com/HelixDB/helix-db/blob/76904050cc5d8ef925e182e518bc01c30208628f/docs/database/helix-db/query-guides/writing-data.mdx): "`addE` returns the new edges, so `count()` counts edges. Rust, TypeScript, and Python type the result as a node stream even though it holds edges." `addE` in `dsl.ts` still returns `Traversal<"nodes", "write">`. No open issue asks to change the type. Closed issue [#1109](https://github.com/HelixDB/helix-db/issues/1109) was a different bug (`drop()` on an edge stream was a silent no-op on image `v0.0.5` / SDK 3.1.0). It was closed completed. Current `writing-data.mdx` says `drop` deletes the current nodes or edges. Cestus drops nodes, which cascades incident edges, and does not depend on edge-stream `drop`. |
| Fit | A type change is small and matches the documented runtime. It is also a breaking change for callers who followed the node-stream type, so it needs a maintainer decision and a three-SDK change. The Cestus re-read would remain anyway until a unique edge key exists, because the returned engine id is not the idempotency key. |
| Strip | The stable-key re-read and provenance check. Those stay application code. |
| License | The one-line comment and re-read are Apache-2.0. The useful contribution is an issue, not that re-read. |

### 4. Provenance-chained node revision (`supersedeNode`)

**Recommendation: skip.** Upstream already has in-place property update.
Cestus adds an application gate around it and does not store a predecessor
link.

| | |
| --- | --- |
| What it is | `AppendOnlyHelixWriter.appendNode` accepts a second write to the same stable key when `sourceId` matches, `authorityId` changes, and `supersedesAuthorityIds` contains the authority id already stored on the node. `supersedeNode` then `setProperty`s the new payload and `removeProperty`s keys that the new payload dropped. The node id stays, so incident edges stay. The same provenance replay is a no-op. A mismatched source, a self-supersede, or a list that does not name the stored authority is refused with `HelixAppendOnlyError`. `supersedesAuthorityIds` is checked and then discarded. It is not written as a property or as an edge to a predecessor node. |
| Cestus paths | `packages/helix-contrib/src/client.ts` (`supersedeNode` on `HelixGraphTransport`, `HttpHelixGraphTransport`, `InMemoryHelixGraphTransport`), `packages/helix-contrib/src/append-only-writer.ts` (`appendNode`, `validateSupersedesAuthorityIds`). Cestus passes the chain from `ingestion.source.registered` plus `ingestion.source.label.updated` in `packages/ontology/src/helix-adapter.ts`. |
| Upstream home | If it were proposed: a docs recipe next to "Create or update a node" in `writing-data.mdx`. An engine feature would be a new mutation. |
| Already upstream? | In-place update is `setProperty` / `removeProperty`, including the conditional form `varAsIf` + `BatchCondition.varNotEmpty` (`writing-data.mdx`). Node identity is an engine-assigned u64 (`data-model.mdx`). Nothing records a predecessor. No issue or PR discusses this authority-chain gate. |
| Fit | The gate is policy on untyped properties (`sourceId`, `authorityId`). Helix has no schema (`cypher.mdx`: "The store has no schema"). Putting the gate in the SDK would invent an authority model the engine does not enforce. The public `writer.setProperty` still throws; only the transport helper calls `setProperty`. That split is the Cestus audit rule, and another client can bypass it. |
| Strip | `supersedesAuthorityIds` as a Cestus ledger-id list, `Agency.name` / `labelRevision` / `previousName`, and every ingestion event type. |
| License | The helper is Apache-2.0. There is no engine patch to submit. |

### 5. Contains-any read helper

**Recommendation: skip.** It is `Predicate.or` of `Predicate.contains`, which
the SDK and the filter docs already are.

| | |
| --- | --- |
| What it is | `buildPropertyContainsAnyBatch` / `readNodesContainingAny` in `packages/helix-contrib/src/read-query.ts` (PR #53). One term becomes a single `Predicate.contains`. Several terms become `Predicate.or` of `contains`. The batch is a read (`nWithLabel` + `has("_db")` + `where` + `valueMap`). Cestus passage search calls it from `packages/ontology/src/helix-text-query.ts` and then joins `Document` and `Agency` in process. |
| Upstream home | `sdks/typescript/src/dsl.ts` (`Predicate.contains`, `Predicate.or`) if a convenience were wanted. Docs: `docs/database/helix-db/query-guides/filtering.mdx`. |
| Already upstream? | Yes. [`filtering.mdx`](https://github.com/HelixDB/helix-db/blob/76904050cc5d8ef925e182e518bc01c30208628f/docs/database/helix-db/query-guides/filtering.mdx) lists `contains` and `or`. `Predicate.contains` and `Predicate.or` are on `main`. Text indexes OR tokenized terms (`text-indexes.mdx`); that is BM25, a different operator from a case-sensitive substring `contains`. |
| Fit | A 40-line helper would be a thin alias. Helix docs already show predicate composition. The passage join, agency filter, and snippet window are Cestus. |
| Strip | `Passage`, `Document`, `Agency`, `_db`, corridor terms, and `packages/ontology/src/helix-text-query.ts` entirely. |
| License | `read-query.ts` is Apache-2.0. The ontology join is outside that license. |

### 6. Deterministic projection rebuild fingerprint

**Recommendation: skip.** The generic half is "ignore engine ids and sort the
logical identity." The Cestus half is a ledger replay.

| | |
| --- | --- |
| What it is | `AppendOnlyHelixWriter.rebuild` sorts provenance lines (`kind`, label, stable key, source id, content hash, authority id, locator) and hashes them. Two rebuilds match while `engineId` changes (`packages/helix-contrib/test/helix-contrib.test.ts`). `planHelixReplayFromLedger` makes the log itself deterministic: sources and evidence ids are sorted, `Agency` provenance is a hash of `{sourceCollectionId, label, authorityId}`, and `Production` provenance is per `(sourceCollectionId, importBatchId)`. `packages/ontology/src/helix-adapter.ts` `rebuildHelixFromLedger` is the product entry. The runbook compares `projections/helix/projection.json` across two rebuilds (`docs/ops/helix-t5600.md`). |
| Upstream home | An application. Helix does not have projections or a ledger. |
| Already upstream? | Engine ids are documented as unsigned 64-bit sequences that start at zero (`data-model.mdx`). Dropping and recreating a node assigns a new id. There is no fingerprint API, and none is needed inside the engine. |
| Fit | A docs note that rebuild checks must ignore `$id` would restate `data-model.mdx`. The replay planner imports Cestus event contracts. |
| Strip | Every event type, governance hiding, blob verification, and the projection manifest path. |
| License | The fingerprint function is Apache-2.0. The planner that feeds it is unlicensed Cestus code. |

### 7. Provenance record, endpoint allowlist, and text-span helper

**Recommendation: skip.** These are application conventions on an untyped
property bag. The store has no schema and does not require citations.

| | |
| --- | --- |
| What it is | `ProvenanceRecord` (`sourceId`, `sha256:` + 64 hex `contentHash`, optional `locator`, `authorityId`) validated on every contrib write (`packages/helix-contrib/src/provenance.ts`). `EndpointAllowlist` checks `(fromLabel, edgeLabel, toLabel)` before an edge write (`allowlist.ts`). `prepareTextSpanNode` stores locator, text, and a span hash (`text-span.ts`). |
| Upstream home | A documented property convention, if maintainers wanted one. Foundry's citation story lives in the separate repo [`HelixDB/helix-foundry`](https://github.com/HelixDB/helix-foundry), which this audit did not propose changes to. |
| Already upstream? | Properties are an untyped bag. `cypher.mdx` says the store has no schema. Endpoint labels are not checked by the engine. Text can be a string property or a text index; a span-hash node type is not built in. |
| Fit | Helix's data-model guidance is "use separate edges for distinct events" and "keep indexed properties at the top level." It does not assign meaning to `sourceId` or `authorityId`. An allowlist in the SDK would be a second schema system. |
| Strip | Nothing here is Cestus-typed, which is why it lives in `helix-contrib`. The field names are still a Cestus choice. Submitting them as required engine fields would over-fit one app. |
| License | Apache-2.0. Compatible, and still not worth a pull request. |

### 8. Telemetry-off write precondition

**Recommendation: skip.** The server already honors the env vars. Changing
the default would reopen a product choice, and the Cestus check is stricter
than Helix's own rule.

| | |
| --- | --- |
| What it is | `assertTelemetryDisabled` refuses every write unless the process has `DO_NOT_TRACK` in `{1, true, yes, on}` and `HELIX_TELEMETRY_LEVEL=off` (`packages/helix-contrib/src/client.ts`). Writes also set `shouldAwaitDurability(true)`. Compose sets both variables (`ops/helix/docker-compose.yml`). The runbook tells the operator to confirm them before any document bytes move (`docs/ops/helix-t5600.md`). |
| Upstream home | `crates/metrics/src/cli/config.rs` for the default; `docs/database/helix-db/start-here/local-development/local-server.mdx` section "Telemetry" for the operator contract. |
| Already upstream? | Yes. Default level is `Basic` (`MetricsLevel::Basic`). `load_query_metrics_settings` applies `HELIX_TELEMETRY_LEVEL`, then `DO_NOT_TRACK` overrides it to off for any value other than empty, `0`, `false`, or `no`. [`local-server.mdx` Telemetry](https://github.com/HelixDB/helix-db/blob/76904050cc5d8ef925e182e518bc01c30208628f/docs/database/helix-db/start-here/local-development/local-server.mdx) documents `basic` as the default (query shape with values redacted), `HELIX_TELEMETRY_LEVEL=off`, and `DO_NOT_TRACK`. `crates/metrics/README.md` is more specific: query events can carry the canonical query AST, with values omitted when the event is too large. `helix start` forwards the CLI's level into the container (`crates/cli/src/local_runtime.rs` `telemetry_env`). Issue search for telemetry / `DO_NOT_TRACK` found [#1312](https://github.com/HelixDB/helix-db/issues/1312) (Server-Timing), closed completed, which is a different request. |
| Fit | A client that refuses writes is application policy for detention text. Helix's opt-out is one variable: `DO_NOT_TRACK` alone is enough. Requiring both is a Cestus belt-and-suspenders check. Default-off was not requested by an open issue, and the docs present `basic` as intentional. |
| Strip | The dual-variable rule, the write refusal, and every Cestus corpus reference. |
| License | The env helper is Apache-2.0. Upstream already has the behavior it wraps. |

### 9. Docker and runbook notes

**Recommendation: skip.** The generic operator facts are already the local
server guide. The rest is a Cestus machine runbook.

| | |
| --- | --- |
| What it is | `docs/ops/helix-t5600.md` and `ops/helix/docker-compose.yml`: image `ghcr.io/helixdb/helixdb:v0.0.19` pinned by digest, loopback publish `127.0.0.1:6969:8080`, `HELIX_DATA_DIR=/var/lib/helix`, telemetry off, `/healthz`, `/readyz`, `/v2/diagnostics`, nonroot image user, native extract of `/bin/helix-server`, and a note that `RepoDigests` is on the image object rather than the container. |
| Upstream home | `docs/database/helix-db/start-here/local-development/local-server.mdx`. Bind default: `crates/server/src/config.rs` (`HELIX_HTTP_ADDR` defaults to `0.0.0.0:8080`). |
| Already upstream? | Yes. The same page documents image `v0.0.19`, loopback `docker run -p 127.0.0.1:6969:8080`, no authentication and no TLS, `HELIX_DATA_DIR` with user `65532:65532`, memory as the default when that variable is unset, health and diagnostics routes, and the telemetry switches. `http-api.mdx` says the binary listens on every interface and `helix start` publishes host port 6969 on every interface. Issue [#1227](https://github.com/HelixDB/helix-db/issues/1227) asked `helix start` to stop publishing on all interfaces. A maintainer closed it `not_planned`: wide bind is intentional for local development, and self-hosting is expected to put its own network policy and auth in front. The docs now warn and show the loopback publish Cestus uses. |
| Fit | Digest pins and the binary SHA-256 go stale on every image rebuild. A docs patch that copies the T5600 runbook would duplicate `local-server.mdx` and add machine-specific steps. The `RepoDigests` inspect note is a Docker CLI fact. |
| Strip | T5600, Tailscale, workspace roots, ingestion commands, agency-label design, and the pinned digests and binary hash (record those in Cestus only). |
| License | The runbook is Cestus documentation and sits outside `packages/helix-contrib`. Leave it here. |

### 10. Value-map client decoder

**Recommendation: skip.** The SDK already preserves big integers. The Cestus
decoder additionally narrows values in a way that should stay local.

| | |
| --- | --- |
| What it is | `decodeStoredNode` / `decodeStoredEdge` / `storedNodesFromReadRows` turn a `valueMap` or `edgeProperties` row into a frozen record: `$id`, `$from`, and `$to` become strings (number, bigint, or string), `$…` keys are dropped, and scalar properties are kept. A bigint property is coerced with `Number(bigint)`. |
| Cestus paths | `packages/helix-contrib/src/client.ts` (decoder at the bottom of the file), used by reads and by `read-query.ts`. |
| Upstream home | `sdks/typescript/src/dsl.ts` `parseJson`, used by `Client` in `sdks/typescript/src/index.ts`. |
| Already upstream? | `parseJson` quotes integers outside `Number.MAX_SAFE_INTEGER` and revives them as `bigint`. `NodeId` and `EdgeId` are `number \| bigint`. Docs: `$id`, `$label`, `$from`, `$to` in `docs/database/helix-db/query-guides/projections.mdx`. There is no `StoredNode` helper, and the raw map is the SDK result. |
| Fit | A typed row helper would be a small SDK addition with little leverage, because callers still need their own property schema. Coercing bigint to `Number` drops precision past `2^53-1` and must not be contributed. |
| Strip | `_db`, `stableKey`, `_fromStableKey`, `_toStableKey`, and the `Number(bigint)` coercion. |
| License | Apache-2.0. Skip the submission. |

## Bugs and quirks upstream should hear about

These are separate from the feature ranking. Still do not open them from this
audit; the recommendation is what a later, explicit request could do.

### Docs install `@helix-db/helix-db@4.0.0`, and npm has no such version

**File an issue.** This is the one defect in current `main` that Cestus
already had to route around.

On commit `76904050`, `sdks/typescript/package.json` version is `4.0.0`, and
the docs tell readers to install that version:

- `docs/database/helix-db/start-here/quickstart.mdx`
- `docs/database/helix-db/start-here/sdk-setup/typescript-project-setup.mdx`
- `docs/cli/command-reference/query.mdx` (the CLI's first `helix query -e` run installs `@helix-db/helix-db@4.0.0`)

`npm view @helix-db/helix-db versions` on 2026-11-29 ends at `3.2.0`.
`npm view @helix-db/helix-db@4.0.0` is HTTP 404, "No match found for version
4.0.0". Other pages on the same commit still say "3.2.0 and later"
(`http-api.mdx`, `cypher.mdx`, `search-consistency.mdx`). Cestus pins
`@helix-db/helix-db` `3.2.0` in the root `package.json` and in
`packages/helix-contrib/package.json`, and says so in
`docs/ops/helix-t5600.md` and `docs/helix-refactor-plan.md`.

Issue search for `4.0.0` and `npm install` found no open or closed issue.
Closed issue [#992](https://github.com/HelixDB/helix-db/issues/992) ("Publish
SDKs only from clean, merged commits") was completed in August 2026 and does
not mention 4.0.0. An issue should ask which of the two is true: publish
`4.0.0` from this `main`, or point the docs and the CLI installer at `3.2.0`.
Cestus has no patch to send; the pin is the local workaround.

### `conflicting provenance` on a second import

**Do not file.** The error string is Cestus's, and PR #52 fixed the caller.

`AppendOnlyHelixWriter.appendNode` throws `Refusing to overwrite recorded node
(label:stableKey) with conflicting provenance.` That string is not a Helix
server error. Before PR #52, `Agency` (and `Production` / `PRODUCED`)
provenance was derived from whichever evidence id sorted first, so a second
import into the same source collection produced a different `contentHash` and
the writer refused the write. Helix then lagged the ledger
(`HELIX_PROJECTION_LAG`). The fix, in
`packages/ontology/src/helix-adapter.ts`, keys `Agency` provenance by
`sourceCollectionId` and the source-event chain, keys `Production` by
`(sourceCollectionId, importBatchId)`, and passes `supersedesAuthorityIds`
when a source label changes. Live confirmation is in the PR #52 description
(two loads into one source, then a label update, then two identical rebuild
digests) against image `v0.0.19`.

### Wide bind, telemetry default, and edge `drop()`

**Do not refile.**

- Wide bind: [#1227](https://github.com/HelixDB/helix-db/issues/1227) closed
  `not_planned`. Docs now show loopback publish for a direct `docker run`.
- Telemetry default `basic`, with `DO_NOT_TRACK` and
  `HELIX_TELEMETRY_LEVEL=off` as the opt-out: documented behavior, not a
  defect. See candidate 8.
- Edge-stream `drop()` no-op: [#1109](https://github.com/HelixDB/helix-db/issues/1109)
  closed completed against an old image. Current docs say `drop` deletes
  edges. Cestus did not hit that bug on `v0.0.19`.

### Decoder precision

**Do not file upstream.** `Number(bigint)` in `decodeStoredNode` /
`extractScalarProperties` is a Cestus narrowing. Upstream `parseJson` keeps
those integers as `bigint`. Leave the coercion out of any example taken from
`client.ts`.

## What was checked and is already upstream

Searches covered open and closed issues and pull requests for telemetry,
`DO_NOT_TRACK`, unique edge / dedupe, provenance, append-only, supersede,
bind / `HELIX_HTTP_ADDR`, `addE` node stream, and npm `4.0.0`. The feature
gaps that remain are the unique edge index and a server-enforced append-only
mode. Everything else Cestus built around Helix is either an application
policy on top of documented behavior, or a local bug already fixed in PR #52.

Also confirmed, so they are not contribution candidates:

- Predicate `not` exists (`filtering.mdx`). Cestus has no anti-join helper
  to upstream. The refactor plan's "missing-edge predicate" was never proved
  against `v0.0.19` and was not implemented in `packages/helix-contrib`.
- Node upsert via a unique index plus `varAsIf` is the documented substitute
  for `MERGE`.
- `shouldAwaitDurability(true)` matches the public durability header. Cestus
  uses it; it is not a workaround.
- Health and diagnostics parsing in `HelixClient.healthCheck` /
  `diagnostics` follows `/readyz` and `/v2/diagnostics` as documented,
  including the `storage.durability` check the runbook greps for.
