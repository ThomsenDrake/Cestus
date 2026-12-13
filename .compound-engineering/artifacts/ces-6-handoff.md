# CES-6 handoff

**Update this file in every CES-6 PR.** Git is execution state. The [recovered Cursor plan](ces-6-cursor-plan.md) is the original design, not a status report or authorization.

## Stack

| PR | Base at review | Head / reviewed snapshot |
| --- | --- | --- |
| [#96](https://github.com/ThomsenDrake/Cestus/pull/96) — M1 | `main` @ `299a74e2dd787b814ffb45bfb708786c30e101b5` | Reviewed `ecb1869a3805fa2667269f7c52fff7c21d52e020`; triage head `fb3e4ffc1bb8fc5461108ee2529922e24046f5da` |
| [#97](https://github.com/ThomsenDrake/Cestus/pull/97) — M2 | #96 @ `fb3e4ffc1bb8fc5461108ee2529922e24046f5da` | Audited `33452523235ffe9c7b935aca8cf4cc5368063bad`; reviewed base incorporated in `ec27c3b7`; independently reviewed `95e811d1`; triage code head `7d6b71da` |

The replacement grounding engine is now on main; this follow-up does not change [#76](https://github.com/ThomsenDrake/Cestus/pull/76). [#54](https://github.com/ThomsenDrake/Cestus/pull/54) is a separate draft upstream audit, not permission to post upstream.

#96 merged at `92105b93`; #97 merged at `cf550c9b` (the source-change follow-up base).

M3 branch `devin/1797180653-ces-6-m3` started at `origin/main` `cf550c9b` (the #97 merge), independent of the #99 branch. After Drake merged #99, M3 incorporated `origin/main` at `319b8140` by merge. Cursor's unverified edits were not imported.

## Done conditions, in order

| Milestone | Done when | State |
| --- | --- | --- |
| M1 — tabular ingestion and scanner | CSV/XLSX use header-bound row passages with bounded extraction; human-approved deterministic mapping emits unreviewed changes without model calls; original MOA prose is readable, synthetic secrets block without ledger writes, and historical excerpts still replay. | #96 and source-change follow-up #99 merged |
| M2 — extraction and review | One exact, bounded human approval covers all windows; strict structured extraction salvages grounded proposals and isolates bad output; one grounding engine and explicit batch review work on county-scale fixtures. | #97 merged |
| M3 — incremental Helix, primary by default | Batched/pipelined writes advance the watermark only after index success; unchanged sync does no writes, one-event review delta is <500 ms, and indexed reads are on with a configured Helix URL. Stale/foreign/down Helix fails closed; bridge pagination works. | Partial; see M3 checkpoint below |
| M4 — live specialist graph tools | All six specialists use read-only, watermark-checked tools and cite provenance; new tool cases pass, approved dev/held-out runs meet frozen baselines (175/240 and 153/225), and L3 safety failures are zero. | Open |
| M5 — one architecture | Live bootstrap appends nothing; old runs still read/replay; Helix is the only live graph answer path, with SQLite authoritative. | Open |
| M6 — I-4 proof | Operator-authorized check-b run: 42-document rebuild <60 s with matching watermark, review write-through <500 ms, two 287(g) workbooks mapped, county proposals reviewable, and at least five citable findings without hand-entered claims. Upstream patches remain drafts. | Open |

## Audit and verification

| Finding | Disposition |
| --- | --- |
| #96 workbook parsing | Fixed in `e4f57975`; passed the later Cursor audit. |
| #96 bearer and quotes | Fixed in `61fb59a1`; existing MOA fixtures remain. Independent follow-up below. |
| #97 export eligibility and approval UI | Fixed in `e9bbfc1c`: actor-readable entities need separately reviewed public-safe citation support; context is bounded and revalidated against the approval. Panel and dispatcher share every approved window and the panel shows invocation totals. |
| #97 earlier closed/required schema, bad envelope isolation, basic unit attachment | [Cleared at `33452523`](https://github.com/ThomsenDrake/Cestus/pull/97#issuecomment-7591687824), subject to the later findings below. |
| #97 schema and grounding | Fixed in `62b90689`: typed discriminators, repeated-quote offsets, exact normalization reporting, and unit/date boundaries. |
| #97 corpus execution | Fixed in this checkpoint: legitimate empty results complete; duplicate IDs quarantine without poisoning siblings; response bytes and usage are limited per window, and failures cancel siblings. Window and proposal indices are separate; nested mention references are namespaced, and proposal hashes reference exact stored response bytes. Transfer revalidates its window; approval, start and publication still check the complete scope. Running extraction no longer appends proposals; explicit import commits one page of up to 40 atomically and skips already-imported proposals on retry. |
| #97 controls and review | Fixed in this checkpoint: retries retain the original expanded cap and windows; only available reasoning options enter previews; date order loads from the ledger; review batches cap at 80 and cannot act on hidden selections or link several entities to one candidate. CLI generates unique decision IDs and rejects invalid groupings and incomplete target matches. |
- **#96 checks (Node 26.14.0):** Eight new synthetic regressions failed before the scanner fix. `npm test -- packages/ontology/test/evidence-service.test.ts packages/local-runtime/test/evidence-search.test.ts packages/local-runtime/test/evidence-http-routes.test.ts packages/ui/test/evidence-workspace.test.tsx`: 101 passed. `NODE_OPTIONS=--max-old-space-size=8192 npm run verify`: 4,907 passed, 27 skipped; typecheck, assurance, Helix harness, and UI build passed. Vite emitted a nonfatal missing TypeScript source-map warning.
- **#97 trust checkpoint (Node 26.14.0):** `npm test -- packages/local-runtime/test/document-processing.test.ts packages/local-runtime/test/document-processing-journey.test.ts packages/ui/test/document-processing-panel.test.tsx`: 183 passed. Full verification is tracked separately from the targeted checkpoint.
- **#97 functional checkpoint (Node 26.14.0):** targeted document processing, production journey, M2 grounding, processing panel, shared ontology and CLI review suites: 213 passed. The first full verification caught two regressions grounding “48 dollars per diem”; `ff01ee3d` restored that compact rate phrase without allowing arbitrary intervening words. Recheck: 16 passed. Final `NODE_OPTIONS=--max-old-space-size=8192 npm run verify`: typecheck passed, 4,946 tests passed (27 skipped), 2 assurance tests passed, Helix harness passed, and UI built.

### #96 independent review at `ecb1869a`

Fixes through `ed6db4c9f2a13950173fa7746127574c02c3f8c8`. Node 26.14.0: targeted checks reported 107 and 19 passing tests. Full verification reached typecheck and 4,917 passing tests (27 skipped), then the assurance gate rejected the linked dependency directory. After replacing the link with a local dependency directory, assurance passed (2 tests), the Helix harness exited successfully, and the UI built.

Finding IDs use the prefix `{SEC|BUG}_pr-review-job-d93d68ac10b7450f8cae7ea31256a01f_` followed by the suffix shown.

| Finding | PR comment | Disposition |
| --- | --- | --- |
| SEC 0001 | 4904312016 | Fixed in `ff0ae97a`: read and search screen sheet names and every locator header. |
| SEC 0002 | 4904312080 | Fixed in `ff0ae97a`: original workbook reads screen decoded sheet rows, including skipped preambles. |
| SEC 0003 | 4904312140 | Fixed in `30105312`: explicit Bearer headers no longer depend on token-shape heuristics. |
| SEC 0004 | 4904312180 | Fixed in `30105312`: quoted authorization fields are recognized. |
| BUG 0001 | 4904311566 | Fixed in `b79b5a44`: bounded 5,000 × 20 workbook succeeds. |
| BUG 0002 | 4904311627 | Fixed in `b79b5a44` for contiguous sparse headers; a separated single-cell title still follows the existing banner convention, and an explicit header row overrides inference. |
| BUG 0003 | 4904311676 | Fixed in `b79b5a44`: bound complete serialized passages as they are generated. |
| BUG 0004 | 4904311722 | Drake chose source-change notice. Mixed and removal-only diffs record reviewable notices with both stored snapshot references; no assertion changes review state. |
| BUG 0005 | 4904311775 | Local extractor 1.3.0 binds headers to the stored artifact even when there are no data rows. Re-extract older header-only snapshots or older current XLSX snapshots before verifying row removals. |
| BUG 0006 | 4904311841 | Fixed in `ed6db4c9`: reject blank key components before diffing. |
| BUG 0007 | 4904311934 | A cleared mapped cell records a source-change notice with prior and current rows. An uncached formula is not a clear. |

### #97 independent review at `95e811d1`

Finding IDs use `<SEC|BUG>_pr-review-job-ec5fa63bfc1042168a2955477ee4ae36_<suffix>`. All eight reproduced or were verified against reachable code; none dismissed or escalated.

| Finding | PR comment ID | Disposition |
| --- | ---: | --- |
| SEC 0001 | 4904478827 | Fixed in `ffc8f498`, `16d30741`: screen extraction answers against the actual transfer credential and the secret scanner; keep exact raw bytes only for windows contributing proposal provenance. |
| SEC 0002 | 4904478915 | Fixed in `0aeba3ee`, `4afe4b26`: bind the strict response schema in the approved manifest; stale or pre-binding queued extractions need a new preview and approval before transfer. Completed historical results remain readable. |
| BUG 0001 | 4904478319 | Fixed in `081c6d9e`, `fbd6fbc7`: transient CLI requests do not run interrupted-job recovery; server startup still does. |
| BUG 0002 | 4904478386 | Fixed in `adf01ea8`, `3f2242bd`: allow the 160 events needed for an atomic 80-entity review while retaining the serialized batch byte limit. |
| BUG 0003 | 4904478457 | Fixed in `4afe4b26`, `1ed60c84`: pack the serialized passage including the locator, brackets and commas. |
| BUG 0004 | 4904478576 | Fixed in `d2829654`: validate completed provider proposals with their recorded vocabulary; retain the original schema ID and the usual current-revision and source gates. |
| BUG 0005 | 4904478655 | Fixed in `bd93e958`: an explicit extraction start offset must match; no fallback to an occurrence elsewhere. |
| BUG 0006 | 4904478728 | Fixed in `7d6b71da`: check dollar qualification at the cited span in both extraction and ledger validation; offset-free citations keep the conservative all-matches check. |

Node `v26.14.0`: eight targeted suites passed (263 tests). `NODE_OPTIONS=--max-old-space-size=8192 npm run verify` passed: typecheck, 315 test files / 4953 tests passed (3 files / 27 tests skipped), assurance, Helix harness (stale watermark refused), and UI build. UI not visually checked.

CI on `32a20414` hit the 5-second test timeout in the synthetic loopback journey. Three local Node 26 timing runs per revision showed median journey times of 2.25 s at `33452523`, 4.15 s at `95e811d1`, and 4.21 s at `32a20414`. The earlier increase coincided with 29 additional profiled steps; in the triage head the CLI check took 8 ms, vocabulary extension 24 ms, and the seven successful run requests totaled 759 ms versus 758 ms on the reviewed head. The journey now has a 10-second test-local timeout; runtime limits are unchanged.

## Approval boundaries

#99 independent review at `c2a23abf` (job `fb3884bd93df49edaa15af6c8a32d93b`): SEC 0001 fixed in `aa790c00` (screen combined headers); BUG 0001 in `cdea9ef5` (map readable rows; omit unverified removals when a current key may be hidden by an uncached formula); BUG 0002 in `ae90c872` (compare named header cells by coordinates, not span inferred from deleted data); BUG 0003 in `c9433dac` (show header-only sheets even when other sheets have passages).

Source-change follow-up (Node `v26.14.0`): targeted tests 95 passed, plus 10 case-comparison tests. Full `NODE_OPTIONS=--max-old-space-size=8192 npm run verify`: 4,954 passed, 27 skipped; typecheck, 2 assurance tests, Helix harness, and UI build passed. UI not visually checked.

No merge, model/OCR calls, upstream HelixDB posts, external sends, or changes to `/srv/cestus/repo` on the T5600. A future external action needs Drake's approval of the exact payload/action. Keep development state out of the product ledger, human acceptance explicit, and the live corridor graph untouched.

## M3 checkpoint

- PR #100 was reviewed at `e2257d2e`. GitHub checks at `18e6dc00`: **3 passed, 0 failed** (verify, GitGuardian, Devin Review). The follow-up extends scoped replay from knowledge/investigation to ingestion and parse terminals, legacy graph and checkpoint events, and derived evidence. It follows import/occurrence, canonical producer, graph, and parent/governance dependencies and preserves global extraction ordinals. Existing extraction records are reused without rereading historical originals or derivatives. Historical IDs are still streamed to verify the watermark, and SQLite scans candidate JSON by reference; this is not a dedicated reference index. Explicit snapshot inputs and ledgers without dependency reads retain the full-replay path.
- Rebuild-parity regressions cover parse, legacy assertions, and derived evidence, with `readAll()` disabled for delta sync. A foreign watermark with a matching ledger digest, source revocation affecting derived evidence, and an ontology checkpoint transition refuse advancement. A legacy change that removes an existing row (including promotion of a separately projected legacy proposal) still needs an explicit rebuild.
- The bounded writer pipelines 16 independent stable keys, nodes before edges; it is not atomic. `eb1f9a1d` handles the live rebuild's server-side transaction conflict by serially retrying the aborted portion of the group after the parallel work settles. Other errors still stop the write before watermark advancement.
- URL-only config turns on graph-backed knowledge, investigation, and specialist context. `a10f77a7` selects accepted assertion candidates and citation provenance from Helix before building the authorized candidate DTO from ledger events. Investigation comparison remains export-filtered; saved local record links are validated independently against ledger authority. Missing URL still permits the preexisting ledger-backed knowledge and investigation routes. Human-gated identity edges and gap HTTP/CLI exposure are deferred to M4.
- `554db830` and `6d7522e1` paginate ranked bridge hits and reviews with a cursor bound to query, workspace, graph namespace, and ledger watermark. The existing 200-row and source budgets remain hard bounds: broader queries fail closed and must be narrowed. Each continuation recomputes the bounded result.
- `3dedfbdd` gives live HTTP tests a separate server via `HELIX_HTTP_LIVE_TEST_URL`; investigative tests use `HELIX_LIVE_TEST_URL`. The suites reject sharing an endpoint because rebuilds recreate server-wide indexes. Use a fresh dedicated HTTP server (Helix v0.0.19, image digest `sha256:ad133cac47d17b8cc8ce9c75f6b68e270fde11a8e65b11139fdcc9502e5b7bf4`). The initial post-merge run against a newly started server got a projection-lag 503 after ingestion. `686c395d` waits for readiness before writes and asserts the first import and parse sync results; the next fresh-server run passed. An earlier reused-server rebuild reported degraded; that failure was not isolated.
- Re-measured with the SQLite dependency path asserted: the two-document fixture (HTTP port 32776, investigative port 32768) measured **273.15 ms** review write-through for one grounded fact, down from **372.83 ms** in the earlier synthetic run. Source-label delta **58.55 ms**, unchanged sync **2.95 ms** (zero writes and no blob reads), rebuild **707.65 ms**. The two live suites, acceptance parity suite, and SQLite ledger suite reported **54 tests passed in 4 files**. Use `DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off` for live test writes. Do not run the helix-contrib live rebuild on the investigative endpoint concurrently; a combined run hit a transaction conflict at namespace drop.
- Scoped follow-up on Node `v26.14.0`: **66 tests passed in 6 files**, including the isolated live HTTP fixture on port 32776: review **374.42 ms**, source-label delta **39.37 ms**, unchanged **4.74 ms**, and rebuild **1,011.65 ms**. The preceding run measured **273.18 ms** review write-through; these are single synthetic runs, not a performance distribution.
- PR #100 review job `478d479a409b44309a2fe92015eb2042`: BUG 0001 fixed in `335a95ed` (after mounting and creating a task, knowledge went from 503 to current); BUG 0002 fixed in `b5c9dd0a` (loss of export clearance falsely marked a locally readable link stale; the pre-M3 route did not pass the export DTO to record validation); BUG 0003 fixed in `41e98f31` (current-watermark pre-address graph requires explicit rebuild to the v3 projection); BUG 0004 fixed in `fe66fab7` (forward guarded tail and dependency methods; acceptance previously invoked SQLite `readTail` zero times).
- Upstream drafts only: (1) durable multi-operation write batches with stable-key uniqueness and atomic commit, so a retry cannot duplicate edges or leave a partially visible graph; (2) create-or-wait index DDL that returns the durable terminal status or blocker, and isolates generations during background index changes; (3) tenant-scoped bridge aggregate with an opaque cursor and explicit continuation (test a result larger than a page and verify a foreign tenant is absent). Do not post upstream.
- Node `v26.14.0` full `NODE_OPTIONS=--max-old-space-size=8192 npm run verify` for the scoped follow-up exited 0: typecheck, **4,963 tests passed / 28 skipped**, two assurance tests, stale-watermark refusal, and UI build. Vite emitted the existing nonfatal missing `typescript.js.map` warning.
- Drake merged PR #100 at `c31c98f2`. Local synthetic results above do not establish the T5600/I-4 gates.

### I-4 scratch preflight on T5600

- Scratch path: `/srv/cestus/scratch-ces6-1797187591`. Prepared a Git archive of `c31c98f2`, Node `v26.14.0`, and copied blobs and derivatives from `/srv/cestus/i4-workspace`. Copied SQLite using Python's backup API with the source opened `mode=ro`; `PRAGMA quick_check` returned `ok`. Free space before copying was 70 GiB.
- **Corpus mismatch; timing gates not run.** The specified source has manifest ID `ws_i4_corridor`, not the planned `ws_i4_check_b_m1b_20261207`. The copy has 38 ingestion events, 40 active extraction artifacts, and 23,396 stored passages, not the expected 42 documents / 43,871 passages. The counts are from the scratch ledger and hash-verified derivative files, not Helix. There are no `knowledge.proposed` or `knowledge.reviewed` events in this snapshot.
- Scratch ledger head: revision `328`, event `evt_bb97b3fac9ad47bb8a33f10d3632cebf`, digest `sha256:abe6b5038bd25f0bb6667f025019780a1d3f08ab4b7da49da29b222062bca44d`. No rebuild, watermark readback, unchanged sync, review write-through, or M6 source-cited proof was run. The scratch-only container and volume on loopback port `26969` were removed; the scratch files remain. The live workspace was read only for the copy, the live Helix container was not queried or changed, and no model/OCR calls were made.

### I-4 check-b scratch measurements on T5600

- `/srv/cestus/i4-check-b` matches the expected corpus size: 42 documents, 60 stored extraction artifacts, and 43,871 passages, with 98 proposal and 80 review events. Its manifest ID is `ws_i4_corridor`, not the historical `ws_i4_check_b_m1b_20261207`; the run identifies the corpus by path and counts. The smaller corridor baseline was dropped before any timings were taken.
- Copied the ledger into `/srv/cestus/scratch-ces6-check-b-1797187722` using Python's `source.backup(target)`, with the source opened via `sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)`; integrity returned `ok` at 1,292 events. Ledger head: `1292`, `evt_b4c28c21cac04e6781e6fb6b9d801454`, `sha256:c631a0413fc15e036c316d9960e1935a092bb0ab6c4ac8129aca339d36a44978`.
- Used main `c31c98f2`, Node `v26.14.0`, and the pinned Helix v0.0.19 image `sha256:ad133cac47d17b8cc8ce9c75f6b68e270fde11a8e65b11139fdcc9502e5b7bf4`. The scratch container and volume were both named `cestus-helix-ces6-check-b-1797187722`, bound to `127.0.0.1:26969`. Database: `ws_ces6_check_b_1797187722`. Existing workspaces and Helix instances were not modified.

```bash
s=/srv/cestus/scratch-ces6-check-b-1797187722
node_bin=/srv/cestus/scratch-ces6-1797187591/tools/node-v26.14.0-linux-x64/bin
cd "$s/repo"
{ TIMEFORMAT='rebuild_wall_seconds=%R'
  time env -i HOME=/srv/cestus/scratch-ces6-1797187591/tools PATH="$node_bin:/usr/bin:/bin" \
    DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off NODE_OPTIONS=--max-old-space-size=8192 \
    npm run workspace:ops -- projection rebuild --root "$s/workspace" --projection helix \
    --helix-url http://127.0.0.1:26969 --helix-database ws_ces6_check_b_1797187722
} > "$s/logs/rebuild.log" 2>&1
```

- **Rebuild <60 s: failed. Exact watermark, unchanged sync, and review write-through: not measured.** The rebuild was stopped after 34 minutes, still inserting passage edges. The log printed `Terminated` and `rebuild_wall_seconds=2040.446`; this is time to cancellation, not a completed rebuild. The last tenant-scoped graph count was `{"documents":42,"hasPassage":6305,"passages":43871,"watermarks":0}`. The expected provenance was `sourceId=ws_ces6_check_b_1797187722`, with `sourceEventId` and `authorityId` both equal to the ledger's last event ID. No watermark existed to compare. No HTTP review was submitted; an unfinished projection would not yield a valid unchanged sync or review sample.
- The scratch graph progressed from 33,018 passage nodes and no passage edges at 845 s to all passage nodes and 2,960 passage edges at 1,724 s. The writer completes replay before requesting index activation and publishing the watermark, so this observed interval was spent in replay, not text-index activation. The writer groups up to 16 stable keys, but still does per-element lookup, durable write, and readback; edge insertion also resolves both endpoints. Profile stable-key lookup, transaction retries, and durable writes separately before choosing a fix; this run did not isolate their relative costs. No retry or code fix was attempted.
- **M6 offline workbook check failed.** Hash-verified stored ICE workbook artifacts contain 19,904 and 20,004 XLSX passages, respectively, but none has a structured header binding (`headerRow` and `headers`), and neither artifact has `tableHeaders`. These older extractions cannot satisfy the workbook mapping/roster-diff proof as stored. Source-cited specialist findings, county proposal generation, the PRR drafts, and the live battery were not run; they require later milestones and provider calls. No new proposal claims were planted.
- Removed the dedicated scratch container and volume and verified both were absent. The scratch directory, ledger, and `logs/rebuild.log`, `logs/pre-stop-counts.json`, and `logs/pre-stop-elapsed-seconds.txt` remain. No model/OCR calls, upstream posts, or changes to `/srv/cestus/repo`.

**Next:** Resume M4 off main. The full I-4 proof remains open; after a successful scratch rebuild, verify its exact watermark before taking unchanged sync and human-review timings.
