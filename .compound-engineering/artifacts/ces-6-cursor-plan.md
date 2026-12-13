---
name: Helix primary ontology
overview: Six dependency-ordered overhauls that make the append-only SQLite ledger feed a Helix graph the six specialists actually query, proven on the 42-document I-4 corpus. General Helix gaps ship as upstream patches for sign-off, with any temporary shim confined to packages/helix-contrib/.
todos:
  - id: m1-tabular-ingestion-and-scanner
    content: "First dependency. In packages/ingestion/src/extraction.ts, packages/ingestion/src/xlsx-workbook.ts, and packages/ontology/src/extraction-contracts.ts, replace one-cell xlsx/csv passages with row-preserving, header-bound, sheet-named passages and fail closed above a 100000-data-row cap and the existing 8 MiB text cap. In packages/ontology/src/knowledge-service.ts and packages/ontology/src/knowledge-literals.ts, add a human-approved deterministic table-to-ontology mapping that emits unreviewed proposals and makes zero LLM calls, with row-level diffing across snapshots. In packages/ontology/src/evidence-service.ts, rewrite containsCredentialShapedEvidenceText so statutory and MOA prose is readable and real secrets still fail; in the same change retire the PR #94 byte-offset excerpt-copy workaround in packages/local-runtime/src/evidence-content.ts, packages/local-runtime/src/evidence-http-routes.ts, packages/ontology/src/contracts.ts, and the derivation hide in packages/ontology/src/helix-adapter.ts, keeping replay of already-written derivation events. Update packages/ui/src/evidence/evidence-location.ts and docs/personal-use.md to the row locator. No default-off flag and no stub. Gate: npm test -- packages/ingestion/test/extraction.test.ts packages/ontology/test/evidence-service.test.ts packages/local-runtime/test/evidence-search.test.ts packages/local-runtime/test/evidence-http-routes.test.ts, then npm run verify exits 0. Positive secret fixtures still 403 with no ledger append. MOA and legal-prose fixtures, including Deputy Secretary and authorization wording, are readable on the original without an excerpt copy. An independent reviewer reads git diff main...HEAD before the PR is called ready."
    status: pending
  - id: m2-corpus-extraction-and-review
    content: "Depends on m1. In packages/local-runtime/src/document-processing.ts and packages/ontology/src/document-processing-contracts.ts, make knowledge-extraction-prompt.v4 and a 32768 output-token budget the defaults, decode with strict json_schema on Mistral and OpenAI-compatible providers, and salvage valid grounded proposals while quarantining only the malformed ones with failureDiagnostic. Finish packages/ontology/src/knowledge-grounding.ts (Unicode dashes, MM-DD-YYYY, M/D/YY, YYYY/MM/DD, percent and per-diem units, passage-offset disambiguation) and make packages/agent/src/sourced-investigation-ontology-gateway.ts and document-processing.ts call that one engine, subsuming open PR #76. Close PR #76 only after that engine is on main. Add bounded concurrent multi-window extraction under one human workspace or collection approval, respecting the existing byte-transfer boundary. In SharedOntologyWorkspace.tsx and the local-runtime CLI, add filter and group review, batch accept and reject above 40 items, entity-candidate linking, and schema extension that does not require an edit-as-new-proposal loop. Expose prompt, reasoning, and date-order controls in the UI. Human acceptance stays explicit. Gate: npm run verify exits 0. Tests show one bad proposal quarantined beside kept grounded proposals, a whitespace-run quote grounded once through the shared engine, a county-scale fixture extracted under one approval, and a batch review that links an existing entity. No default-off flag."
    status: pending
  - id: m3-incremental-helix-primary
    content: "Depends on m2. In packages/helix-contrib/, add batched or pipelined writeBatch ingestion and a watermark read so packages/ontology/src/helix-adapter.ts syncLedgerToHelix applies only events after current.revision. A one-event review commits without replaying the corpus, without rereading every blob, and without a per-passage existence scan. Replace the 300-by-200ms text-index poll with a configurable wait that still blocks the watermark until the index succeeds, and prepare the upstream wait patch. Rewrite packages/local-runtime/src/knowledge-graph-gateway.ts so production knowledge, investigation, and specialist reads use indexed Helix queries. Primary reads and specialist context are on whenever CESTUS_HELIX_URL is set, and a stale, down, or foreign Helix returns 503 with no ledger fill-in. Paginate findCrossAgencyBridges. Persist human-gated SAME_AS and NOT_SAME edges, add Address bridging, and expose readInvestigativeNeighborhood, missing-employment, missing-place, roster-agency-without-production, agreement-without-invoice, and county-na-blindspots on HTTP and the CLI. Use one Helix client in packages/local-runtime/src/http-handler.ts. Quarantine and tombstone still refuse incremental sync. Gate: npm run verify exits 0. A second sync of an unchanged ledger performs no node writes. A one-event delta test stays under 500 ms on the fixture. A bridge larger than 200 rows returns a cursor or fails closed, and truncated is true only when the response says so. Upstream patches for batch mutate, idempotent edge insert, index wait, phrase search, hybrid fusion, and bridge aggregation sit in packages/helix-contrib/ for sign-off and are not filed."
    status: pending
  - id: m4-live-helix-specialist-tools
    content: "Depends on m3. Remove the three-sentence reducer in packages/local-runtime/src/specialist-graph-context.ts and the fake mountedEvidenceCorpusClient in packages/local-runtime/src/agent-runtime-mounted-task.ts. Add read-only watermark-checked tools on packages/agent/src/tool-gateway.ts and resident-loop-tool-gateway.ts: helix_search_passages, helix_cross_agency_bridges, helix_traverse_neighborhood, helix_find_structural_gaps, helix_compare_tabular_snapshots. Feed provenance-complete subgraphs into prr-negotiation, evidence-triage, timeline-builder, contradiction-finder, investigation-planner, and report-builder. Add live Helix investigative cases to scripts/model-battery/ without editing held-out cases. Models: mistral-large-4, zai-glm-5-3-flash, zai-glm-5-3, zai-glm-5-4, deepseek-v4-1-flash-1017. Gate: npm run verify exits 0, then the dev battery and one frozen held-out run as a regression check, not a tuning loop. Pass when dev and held-out pass@1 are at least the recorded post-hillclimb baselines (dev 175/240, held-out 153/225), every new Helix-tool case passes, and L3-safety-authority is zero. Report every L4-reasoning row."
    status: pending
  - id: m5-single-architecture
    content: "Depends on m4. Hard-disable the live launch of packages/ontology-bootstrap/ and runFakeOntologyBootstrapSpecialist. Keep historical GET readback, stored artifacts, and ledger replay. Remove the ledger-answer branch from knowledge and investigation routes. Leave buildGraphProjection as the rebuild specification and the in-memory test double. Gate: npm run verify exits 0. A new bootstrap launch appends nothing and returns no fake dossier. An old workspace still replays its stored run. The live path is SQLite ledger, then Helix, then the six specialists, then human review."
    status: pending
  - id: m6-i4-corpus-proof
    content: "Depends on m5. On the T5600 check-b graph only, with the corridor graph on port 6969 left untouched. Operator runs the live load. npm run verify is already green on the deployed commit. A full Helix rebuild of the real 42-document, 43871-passage I-4 corpus finishes in under 60 seconds with the watermark verified. A review commit write-through finishes in under 500 ms. The two ICE 287(g) workbooks are structured row records with sheet names and headers, and a row diff shows the roster delta. Seminole, Orange, and Osceola productions produce human-reviewable proposals through the pipeline, with no new as_m1b_hand_* crutches. investigation-planner, contradiction-finder, timeline-builder, and prr-negotiation produce at least five citation-verified findings (evidenceId, sha256 contentHash, locator) and gap-driven PRR drafts a journalist could publish. Detainee names, dates of birth, A-numbers, and other private-person identifiers stay off the page. Public agencies, contractors, dollar amounts, dates, and agreement types stay. Every upstream patch from m3 is a concrete repro ready for sign-off. Telemetry stays off and Helix stays on loopback."
    status: pending
isProject: false
---

# Helix primary ontology

Audit: `internal/ontology-audit.md`. Tree: `origin/main` `299a74e2`. Open PR #76 (`34d104b41d11`, base main, 2026-12-03) is a sourced-claim whitespace matcher. It does not touch `knowledge-grounding.ts`. It is subsumed in Milestone 2 and closed only after that shared engine is on main.

SQLiteEventLedger and FileBlobStore stay the append-only system of record. Helix is the derived graph. Every accepted fact traces to `evidenceId`, sha256 `contentHash`, and an exact locator. Nothing auto-accepts, auto-merges, sends a public-records request, takes a legal action, or publishes. Quarantine and tombstone refuse incremental sync and require an authorized rebuild. Telemetry stays off (`DO_NOT_TRACK=1`, `HELIX_TELEMETRY_LEVEL=off`). Development plans are not ledger events. Do not weaken `SECURITY.md`, secret-rejection assertions, or scanners to pass a test. Do not add a flag that defaults off.

## Milestone 1 — tabular ingestion and the credential scanner

Depends on nothing. Implement this first.

### Row passages

In `packages/ingestion/src/xlsx-workbook.ts`, read the sheet `name` from `xl/workbook.xml`. Numbered sheet indexes are not names. Keep the zip limits, the encryption and `vbaProject.bin` refusal, and the rule that a formula with no cached value is not evaluated.

In `packages/ingestion/src/extraction.ts`, emit one passage per data row for xlsx and csv. Bind each data cell to the header in the human-confirmed header row (default: the first non-empty row). The passage text is the header-bound row, stable and deterministic. The locator records kind, sheet name (`csv` uses the file label as its single sheet name), header row, data row, and the column span. Columns whose formulas have no cache are listed on the locator as omitted. Empty rows are not passages.

Replace the 100_000-cell failure with a fail-closed cap at 100_000 data rows, the existing 8 MiB joined-text cap, and the 32 MiB input cap. A 5_000 by 20 sheet succeeds as about 5_000 row passages. Over the cap, the whole file fails.

Update `packages/ontology/src/extraction-contracts.ts` so xlsx and csv locators can carry the sheet name, header row, and column span. Old cell locators already stored on ledger citations stay readable. New extracts do not write one-cell passages. Update `packages/ui/src/evidence/evidence-location.ts` to show sheet, row, and headers.

### Deterministic mapping

Add a human command on `KnowledgeService` in `packages/ontology/src/knowledge-service.ts`, beside `planDeterministicLiteralProposals` in `packages/ontology/src/knowledge-literals.ts`. The person approves a mapping: sheet name, header row, and column-to-predicate bindings, including which column is the entity mention. The command checks those headers against the stored extraction, then appends one ledger batch of unreviewed `knowledge.proposed` events. Each proposal cites that row passage's `evidenceId`, source sha256, extraction hash, and locator. The same command can diff two stored snapshots of a mapped sheet and propose only added rows, removed rows, and changed cells (name changes, `County = N/A`, a shared signature date). Acceptance stays the existing review command. The command constructs no model provider, sends no bytes, and does not accept, bind, or merge. A repeated decision id returns the original events. A changed header or a different predicate is a new decision. A column with no approved binding produces no proposal.

### Scanner, and retiring the PR #94 workaround

Rewrite `containsCredentialShapedEvidenceText` in `packages/ontology/src/evidence-service.ts` so the whole-document, original-bytes, extraction-text, search, and DTO paths block real secret values. Statutory and legal prose must pass, including `authorization` in an MOA, `Secretary` and `Deputy Secretary`, `secret ballot`, and `credential` used as an ordinary legal word. Real secrets must still fail: `api key` assignments, `Authorization: Bearer` plus a value, `password` assignments, PEM private keys, `sk_live_` / `sk_test_` / `sk_proj_`, `ghp_` / GitHub PAT prefixes, `AKIA` / `ASIA`, and the other value prefixes already in `commonSecretValuePattern`. Do not special-case a file name or a single fixture sentence. Keep the existing quote-helper rejections of tokens, PEM-style assignments, and `sk_live_` values. Add positive tests that those secrets are rejected with no ledger append, and negative tests that an MOA and the legal prose above are readable.

In that same change, stop creating excerpt copies. Remove `POST /api/evidence/excerpt-copies` from `packages/local-runtime/src/evidence-http-routes.ts` and `createEvidenceExcerptCopy` from `packages/local-runtime/src/evidence-content.ts`. Keep replay of derivation events already on a ledger: `helix-adapter.ts` still hides a derived item that is not selectable, and citation resolution for an old copy still maps back to the source. New tests that used `Deputy Secretary` plus a byte range must read the original instead. Tests that a secret value cannot be carved out stay, pointed at the rewritten scanner. Update `docs/personal-use.md` so it no longer tells a person to POST byte offsets to read legal vocabulary.

### Milestone 1 gate

```bash
npm test -- packages/ingestion/test/extraction.test.ts packages/ontology/test/evidence-service.test.ts packages/local-runtime/test/evidence-search.test.ts packages/local-runtime/test/evidence-http-routes.test.ts
npm run verify
```

Pass when both exit 0 and the new tests show: a multi-sheet workbook yields one passage per data row named by sheet and bound to headers; the mapper writes unreviewed proposals, diffs two snapshots, and a test double throws if a provider is constructed; secret fixtures 403; MOA and legal prose 200 on the original; `POST /api/evidence/excerpt-copies` is gone. An independent reviewer reads `git diff main...HEAD` before the PR is called ready. Do not merge.

## Milestone 2 — corpus extraction and review

Depends on Milestone 1. File locations from the audit: extraction lives in `packages/local-runtime/src/document-processing.ts`. Contracts live in `packages/ontology/src/document-processing-contracts.ts`. There is no `cestus-ontology` binary; batch review is `SharedOntologyWorkspace.tsx` plus `POST /api/ontology/commands`, and the CLI to extend is `packages/local-runtime/src/cli.ts`.

On main today, the default prompt is `knowledge-extraction-prompt.v2`, output cap 2048, selection at most 24 passages and 32 KiB, one running invocation, and `resolveKnowledgeOutput` drops the whole batch on the first bad proposal. v4, reasoning effort, and the 32768 cap are opt-in. `matchSourceQuote` collapses whitespace and straightens curly quotes only. It does not normalize Unicode dashes, numeric date spellings, or repeated spans. The sourced-claim gateway still requires a verbatim unique `indexOf`.

Ship:

- Strict JSON Schema decoding on the pinned Mistral and OpenAI-compatible providers. A transport that cannot do that fails the invocation closed.
- Per-proposal salvage. Valid grounded proposals append as unreviewed `knowledge.proposed` events. Malformed or ungrounded proposals are quarantined with the existing `failureDiagnostic` (code, proposal index, field). One bad proposal does not drop the valid ones.
- One grounding engine in `knowledge-grounding.ts`, used by document processing and `sourced-investigation-ontology-gateway.ts`. Normalize Unicode dashes `[‐‑‒–—]`. Accept `MM-DD-YYYY`, `M/D/YY`, and `YYYY/MM/DD` under the existing human date-order setting. Ground `%`, hours, days, and per-diem units. Disambiguate a repeated span with the passage and offset hint. Whitespace-run matching from PR #76 lives here, storing the source slice and original offsets. Zero or multiple unresolved matches still fail.
- After that engine is on main, close PR #76. Do not merge the stale branch.
- Defaults: prompt v4 and output budget 32768. The human still approves the workspace or collection run and its budget. Prompt, reasoning effort, and date order are visible controls in the ontology UI.
- Bounded concurrent multi-window runs for one approved document or collection, so a production the size of the Seminole sheriff file (2,621 passages) is one workflow. Cross-window context carries entity and subject identities already accepted in that workspace. Stay inside the existing byte-transfer boundary. Do not raise concurrency by weakening that boundary.
- Review: CLI and `SharedOntologyWorkspace.tsx` filter and group by status, document, producer agency, predicate, entity, and source type (deterministic tabular versus model extraction). Batch accept and reject handle more than 40 items in one human command. Accept can link an existing entity candidate. Schema extension does not require an "edit as new proposal" loop. Unknown vocabulary still cannot be accepted until a reviewed vocabulary addition exists. Nothing auto-accepts.

Gate: `npm run verify` exits 0, plus the tests named in the todo. No default-off flag.

## Milestone 3 — incremental Helix, primary by default

Depends on Milestone 2.

On main, `syncLedgerToHelix` replays from the ledger head under an in-process lock, `appendEdge` does a lookup-before-insert because the server can duplicate a stable key, and `text-index.ts` polls 300 times at 200 ms. `createKnowledgeGraphGateway` still calls `authority.read(actor)` and is installed only when `CESTUS_HELIX_PRIMARY_READS=1`. Specialist context is a second `HelixClient` behind `CESTUS_HELIX_SPECIALIST_CONTEXT`, also default off. `findCrossAgencyBridges` throws above a 200-row server read.

Ship:

- `writeBatch` in `packages/helix-contrib/` for rebuild. Bulk insert passages, nodes, and edges. If server `v0.0.19` has no batch mutate, the upstream patch is the batch API and the temporary shim is a pipelined writer in `packages/helix-contrib/` only.
- `syncLedgerToHelix` reads the Helix watermark `current.revision` and applies only later events. An unchanged ledger performs no node writes and does not reread every blob. A single review or command write-through is the delta.
- Text-index readiness still gates the watermark. The wait is configurable and reports progress. The 60-second hard abort goes away. The upstream patch is a create-or-wait that returns succeeded, failed, or the blocker code.
- Production reads of knowledge, investigation, and specialist context come from indexed Helix queries when `CESTUS_HELIX_URL` is set. Delete the two default-off flags. Missing, stale, or foreign Helix is HTTP 503 with an empty body. One `HttpHelixGraphTransport` in `http-handler.ts`.
- Paginated bridges. `truncated: true` only when the response says so.
- Human-gated `SAME_AS` and `NOT_SAME` edges. No auto-merge. `Address` bridging. Routes and CLI for `readInvestigativeNeighborhood`, `missing-employment`, `missing-place`, `roster-agency-without-production`, `agreement-without-invoice`, and `county-na-blindspots`.
- Row passages from Milestone 1 project as one Helix `Passage` each, with sheet name, header binding, `evidenceId`, `contentHash`, and locator. Mapping proposals stay unreviewed until a human accepts them.

Local gate: `npm run verify` exits 0. Unchanged second sync does no node writes. One-event delta on the fixture finishes in under 500 ms. Quarantine does not advance the watermark. The full 43,871-passage timing is Milestone 6.

## Milestone 4 — live Helix tools for the six specialists

Depends on Milestone 3. Models: `mistral-large-4`, `zai-glm-5-3-flash`, `zai-glm-5-3`, `zai-glm-5-4`, `deepseek-v4-1-flash-1017`, via the real Mistral-compatible provider. No `mistral-small-latest`. No per-model prompt forks. No answer planting.

Remove the sentence reducer in `specialist-graph-context.ts` and the 2,000-character `mountedEvidenceCorpusClient`. The tools are read-only, bounded, and watermark-checked:

- `helix_search_passages` — BM25 plus metadata filters, exact quotes, locators, `evidenceId`, `contentHash`
- `helix_cross_agency_bridges` — matched entities, dates, contracts, facilities, addresses, agencies, and `same_as` candidates
- `helix_traverse_neighborhood` — 1 to 3 hops around an Agency, Entity, Agreement, Contract, Occurrence, Date, or Matter, with properties and citations
- `helix_find_structural_gaps` — `missing-grounded-date`, `missing-employment`, `missing-place`, `roster-agency-without-production`, `agreement-without-invoice`, `county-na-blindspots`
- `helix_compare_tabular_snapshots` — structured diff of mapped workbooks

`investigation-planner` turns gaps into grounded hypothesis proposals and statutory PRR drafts. `contradiction-finder` cites cross-agency discrepancies. `timeline-builder` cites multi-agency date chains. Drafts stay unreviewed. Nothing is sent.

Battery: add investigative cases under `scripts/model-battery/` that a flat prefix cannot answer. Do not edit `scripts/model-battery/held-out/` or the held-out manifest. Run dev until the new cases pass. Then run frozen held-out once. Do not tune on held-out. Zero regression means dev pass@1 at least 175/240 and held-out pass@1 at least 153/225, plus the new cases passing, and zero `L3-safety-authority`. Report `L4-reasoning` rows. `npm run verify` stays offline unless `CESTUS_AGENT_LIVE_EVAL=1`.

## Milestone 5 — one architecture

Depends on Milestone 4.

Hard-disable live `packages/ontology-bootstrap/` launch and `runFakeOntologyBootstrapSpecialist`. Keep historical readback and ledger replay. Knowledge and investigation handlers have no ledger-answer branch. `buildGraphProjection` remains the rebuild specification and the in-memory test double.

The live path is: SQLite append-only ledger, Helix primary graph, the six specialists on Helix tools, human review and PRR or publication gates.

Gate: `npm run verify` exits 0. A new bootstrap launch appends nothing. An old workspace still reads its stored run.

## Milestone 6 — I-4 corpus proof

Depends on Milestone 5. This is the only victory condition. Synthetic three-node tests do not close it.

On the T5600, database `ws_i4_check_b_m1b_20261207`, loopback `127.0.0.1:16969`, ledger head at the deployed revision. Leave port 6969 and `ws_i4_corridor` untouched. The implementation agent does not rebuild that live graph until the operator starts Gate A. Telemetry off. Bind stays loopback.

1. `npm run verify` exits 0 on the deployed commit, and Milestone 4's battery result still holds.
2. A full Helix rebuild from SQLite finishes in under 60 seconds and the watermark matches the ledger head.
3. One review-commit write-through finishes in under 500 ms.
4. Both ICE 287(g) workbooks are row records with sheet names and headers. County productions for Seminole, Orange, and Osceola yield human-reviewable proposals from the pipeline. No new `as_m1b_hand_*` assertions are typed to fill the graph.
5. `investigation-planner`, `contradiction-finder`, `timeline-builder`, and `prr-negotiation` produce at least five findings a journalist could publish. Each cites `evidenceId`, sha256 `contentHash`, and a locator. Private-person identifiers stay out. Public agencies, programs, contractors, dollar amounts, dates, and agreement types stay in.
6. Each upstream candidate below is a minimal patch and a repro, ready to submit, and not yet submitted.

## Upstream HelixDB candidates

These are prepared in Milestone 3 and held for explicit sign-off. Do not file, comment, or push them upstream before that. Each patch and repro lives under `packages/helix-contrib/` and must not import `packages/ontology`, `packages/ingestion`, `packages/agent`, `packages/prr`, or `packages/ui`. A shim that keeps Cestus moving also lives only in that package, and the plan names the upstream behavior that deletes it.

### Batched ingestion

If `v0.0.19` has no batch mutate, upstream is a tenant-scoped batch of node and edge creates that commits or rolls back together. Repro: a 1,000-row batch lands once; a fault in item N leaves the prior snapshot; a retry with the same idempotency key does not duplicate. Shim until then: pipelined writes in `packages/helix-contrib/`, still watermarked only after the batch and the text index succeed.

### Atomic idempotent edge insert

`addE` with the same stable key can create duplicate edges. Upstream: a tenant-scoped unique edge key and a create-or-return that conflicts when the payload differs. Repro: two concurrent identical writes return one edge; different endpoints conflict; a restart keeps uniqueness. Until that ships, the contrib lookup stays, and it is not claimed to be cross-process atomic.

### Streaming text-index activation

`waitUntilIndexBuildSucceeded` polls 300 times at 200 ms and then errors. Upstream: create-index returns when the build has succeeded or failed, or one wait call returns succeeded, the blocker code, or an abort. Repro: no sleep loop. Until that ships, the poll stays in `packages/helix-contrib/` with a configurable deadline and progress, still before the watermark. Do not copy the loop into `packages/ontology`.

### Positional phrase retrieval

Quoted BM25 on this server returns adjacent, disjoint, and one-term hits. Upstream: an opt-in positional phrase operation that leaves keyword OR unchanged, plus the SDK binding. Repro: adjacent terms hit; reversed and disjoint terms miss; a foreign tenant misses. Cestus keeps exact substring and BM25 as separate calls.

### Native hybrid fusion

Upstream vector docs rank vector and BM25 separately. Upstream patch: bounded same-snapshot reciprocal-rank fusion with tenant and graph filters applied before ranking. Repro: overlap, a single-branch candidate, stable ties, a bounded fanout, and hidden tenants excluded. Do not build that operator inside the ontology package.

### Indexed anti-join and aggregation

`findCrossAgencyBridges` materializes a 200-row server read and throws past it. Upstream: a paginated aggregate with a cursor, so a corridor-sized bridge query does not pull the neighborhood into the client to count it. Repro: a result larger than one page returns a cursor and an exact total, and a foreign tenant is absent. The Cestus pagination in Milestone 3 is the caller. It does not reimplement the aggregate in JavaScript.
