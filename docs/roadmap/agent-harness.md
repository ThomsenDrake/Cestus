# From an evidence store to an investigation harness

Draft roadmap. It records how Cestus gets from a ledger-backed Helix projection to a tool that can retrieve evidence and check claims. It authorizes no implementation by itself. `SECURITY.md` stays in force: the ledger is append-only, projections rebuild from ledger events and canonical bytes, and a public-records send, a legal act, or publication stays a human action.

Corpus figures below that are not computed from this repository are the operator's T5600 check on 2026-11-28. They are labeled as that check. This tree does not contain the I-4 files, the ledger, or the hand-scored claim list.

## What this tree does

The SQLite ledger is the authority. `packages/ontology/src/sqlite-event-ledger.ts` inserts events. Helix is the projection: `rebuildHelixFromLedger` in `packages/ontology/src/helix-adapter.ts` plans a replay and `AppendOnlyHelixWriter.rebuild` in `packages/helix-contrib/src/append-only-writer.ts` drops that database and writes the plan again. `readOntologyWorkspaceFromHelix` throws `HelixProjectionLagError` when the watermark is behind the ledger and `HelixUnavailableError` when Helix is down. `handleOntologyHttpRoute` in `packages/local-runtime/src/ontology-http-routes.ts` maps both to HTTP 503, and it returns 503 when no reader is wired. It does not scan the ledger into a second answer.

A document becomes `Document`, `Passage`, `Agency`, and `Production` nodes from `evidence.ingested`, `ingestion.evidence.linked`, `ingestion.source.registered`, and the latest `ingestion.parse.completed` whose ledger ordinal is at least the latest `ingestion.parse.failed`. Passage text is read from the stored derivative (`application/vnd.cestus.extraction+json`). Rebuild does not run Poppler again. Passage stable keys are `passage:<evidenceId>:<parseJobId>:<passageIndex>`.

Local extraction is `extractDocument` in `packages/ingestion/src/extraction.ts`. PDF input goes to Poppler `pdfinfo` and `pdftotext -enc UTF-8 -layout`. The artifact records `extractor.engine` `poppler-pdftotext` and the `pdftotext` version. Limits are 32 MiB input, 8 MiB text, 500 pages, 100000 passages, and a 30 second tool timeout. A page with no text is `pdfCoverage` `unextracted`. The file still completes. `executeLocalParse` in `packages/ingestion/src/runtime.ts` stores that artifact and appends `ingestion.parse.completed`. Helix then sets `extractionStatus` to `unextracted` and `passageCount` to 0 when the artifact has no passages. The string `extractionFailureMessages.scan` is never thrown.

`npm run helix:query` (`scripts/helix/query.ts`) calls `queryHelixPassages`, which calls `buildPropertyContainsAnyBatch`. That batch is `Predicate.contains` on `Passage.text`, OR-ed for repeated `--contains` terms, case-sensitive. The hit snippet is 80 characters of context (`SNIPPET_CONTEXT` in `packages/ontology/src/helix-text-query.ts`). The command does not read the ledger and does not compare the Helix watermark.

`searchEvidence` in `packages/local-runtime/src/evidence-content.ts` builds a per-request SQLite FTS5 table from ledger extraction derivatives and runs a phrase `MATCH`. It does not query Helix.

`investigationVocabulary` in `packages/ontology/src/knowledge-contracts.ts` is `investigation.v1`: entity types `person`, `organization`, `agency`, `contract`, `address`; fact predicates `name`, `identifier`, `address`, `description`, `amount`, `date`; relationship predicates `paid`, `awarded`, `employed_by`, `owns`, `associated_with`. Nothing in ingestion writes those proposals. `KnowledgeService` appends `knowledge.proposed` only after `isKnowledgeValueGrounded` (and `isGroundedDate`) accepts the quote. Acceptance is `knowledge.reviewed`. Identity is `knowledge.mention.bound`. `planHelixReplayFromLedger` does not read those events. It writes `Entity`, `Assertion`, and `RELATES_TO` from the version-1 graph (`assertion.proposed`, `assertion.accepted`, `entity.resolved`, `relationship.accepted`) via `buildOntologyWorkspaceReadDto`. The allowlist also names `Mention -BOUND_TO→ Entity` and the typed relationship edges. The adapter never emits those edges.

`GET /api/ontology/workspace` is fail-closed without a Helix reader. Starting the server also requires `local:runtime:configure`: `startLocalRuntimeServer` refuses to listen without an auth token and a human operator. A configured server still leaves the route at 503 when `CESTUS_HELIX_URL` (or the config file's Helix URL) is absent, because `resolveHelixConfig` then sets no transport.

The pinned server is `ghcr.io/helixdb/helixdb:v0.0.19` by digest in `ops/helix/docker-compose.yml`. The image config has no git revision label. Its create time is 2026-11-26T11:45:16Z, and the successful publish job is HelixDB workflow run [45812014262](https://github.com/HelixDB/helix-db/actions/runs/45812014262) on commit `76904050cc5d8ef925e182e518bc01c30208628f`. That commit is HelixDB `main` at the time this roadmap was written. The npm client in `package.json` is `@helix-db/helix-db` `3.2.0`. HelixDB `main` declares the TypeScript package as `4.0.0` in `sdks/typescript/package.json` and does not publish that version to npm.

HelixDB at that commit already has the retrieval features Cestus does not call:

- BM25 text indexes. `crates/db/src/search/mod.rs` and `crates/db/src/search/text/mod.rs` (Tantivy, `k1` 1.2, `b` 0.75). `docs/database/helix-db/query-guides/text-indexes.mdx` describes the analyzer: lowercase runs of letters and digits; punctuation and hyphens split tokens; no stemming, stopwords, phrases, prefixes, wildcards, or fuzzy match; query terms are deduplicated and ORed. A whole-index search returns at most 800 hits. SDK `3.2.0` already exposes `createTextIndexNodes` and `textSearchNodes`.
- Vector indexes (HNSW) over a numeric-array property the caller stored. `docs/database/helix-db/query-guides/vector-indexes.mdx` requires the caller to supply the embedding and a dimension. The server does not run an embedding model. SDK `3.2.0` already exposes `createVectorIndexNodes` and `vectorSearchNodes`. Docker v0.0.19 adds an opt-in in-memory bulk build (`HELIX_VECTOR_BULK_BUILD_MEMORY_BYTES`), off by default.
- Equality, unique, and range indexes (`IndexSpec` on the `3.2.0` client). `Predicate.contains` is a property filter, not a text index.
- Cypher (`POST /v2/cypher`) and SQL (`POST /v2/sql`) on the server. Neither can create or search a text or vector index. The `3.2.0` client has no `Client.cypher` or `Client.sql`. Those methods, and `QueryOptions.searchConsistency`, are on the unpublished `4.0.0` sources. Server default search consistency is strong (unpublished index work is included). Cestus speaks `POST /v2/query` through `packages/helix-contrib`.

`packages/helix-contrib` must stay free of Cestus types. Domain labels stay in `packages/ontology`.

## Operator check, and where it meets the code

The T5600 check reported 31 documents, 1336 passages, 5 agencies, 8 productions, about 18 documents with no extracted text, 3 parse failures (two large Seminole detainer PDFs and one `.xlsx`), and three cross-agency queries scored 14 verified, 1 wrong, 6 unverifiable. The wrong claim was an out-of-context hit on "48 hours". Nothing in `queryHelixPassages` marks that. The claim list and the three query strings are not in this repository. `docs/ops/helix-t5600.md` shows one contains-query shape (`287(g)`, `287g`, `WSO`, `Task Force Model`) and labels the sample JSON as a contract, not a scored run.

These briefing statements do not match the tree, and the milestones below follow the tree:

- A zero-text PDF is a successful `ingestion.parse.completed` with `coverageStatus: "partial"` and an `ExtractionRecord` of `unextracted`. It is not `ingestion.parse.failed`. The code never calls `pdfimages` and does not record "image-only". A blank page and a scan are the same coverage gap (`extraction.ts`: "No text is a coverage gap, not proof that a page is blank or scanned.").
- `.xlsx` is not a PDF failure. `ingestionMediaTypeForPath` has no spreadsheet case, so the file is `application/octet-stream`, and `extractDocument` throws `unsupported`. Mistral OCR, as specified for images and PDFs, is the wrong engine for it.
- The two detainer failures are not classified here. Local PDF failures are `limit` (over 32 MiB or 500 pages; not retryable), `timeout` (30 seconds; retryable), or `invalidPdf` (encrypted, corrupt, or a page-count mismatch). The message is on `ingestion.parse.failed`. Those events are on the T5600 ledger, not in git.
- `docs/helix-refactor-plan.md` milestone 3 defines a different trio (shared person mention, shared facility or organization, shared grounded date) and says cloud OCR is out. `docs/v1-plan.md` assigns scanned pages to local `ocrmypdf` or `tesseract` and says no cloud OCR. The operator decision recorded here is Mistral OCR, under `docs/agentic/specifications/23-automatic-mistral-ocr.md`. That specification is not implemented: the repository has no Mistral module, and the tests it names are absent. It also forbids a local-OCR fallback and forbids changing local parser semantics.
- `docs/helix-refactor-plan.md` maps entity types onto Helix labels `Person`, `Organization`, and so on. The adapter uses one label, `Entity`, plus `entityType`. Version-2 knowledge is not in the projection.
- `local:runtime:configure` is required to start the server. It does not by itself attach Helix. The workspace route stays 503 until a Helix URL is configured.
- `packages/ingestion/src/provider-adapter.ts` records `ingestion.provider.approved` with policy `send-all-technically-eligible`. That is not Specification 23's exact-byte approval. `DocumentProcessingService.resolve` and `resolveExternalDocumentSelection` require `public_safe` before a model sees passage text. Detention records must not be marked `public_safe` to unlock that path.
- Specification 22's `ocr-page-block` and `xlsx-cell` locators are not in `evidenceLocatorSchema`, which allows `text`, `pdf`, and `csv` only. Specification 26's assertion bundles are not the implemented review path. The implemented path is `KnowledgeService`.

## Milestone 1 — OCR and the three failed files

Mistral OCR is a second parse, not a change to `extractDocument`. Poppler remains the local parser for text-bearing PDFs (`cestus-local-extraction` `1.1.0`). Specification 23 is the authority for the call: human approval of the exact bytes, `POST https://api.mistral.ai/v1/ocr`, concrete model identity, no local-OCR fallback, and replay from the stored response.

Plug-in:

- A new runner beside `executeLocalParse`. `runParseJobs` only executes `lane: "local"` jobs, and `executeLocalParse` rejects any parser other than `localExtractorIdentity`. The OCR job uses a new parser ref and must not be sent through `executeLocalParse`.
- Approval is a new ledger event naming `evidenceId` and the source `contentHash`. Do not call `ProviderParseApprovalService.approveProviderBatch`.
- Success goes through `LocalParseService.completeExtraction`: one new `parse_*` job, one derivative blob, one `ingestion.parse.completed`. Completion of an existing job is immutable, so OCR cannot overwrite the Poppler job. The ledger event stores `parser` (name and version), `outputHash`, and `coverageStatus`. Engine, page, and confidence live in the derivative that hash names. `extractor.engine` and `extractor.engineVersion` hold the concrete model, not the alias `mistral-ocr-latest`. Extend `extractionArtifactSchema` with optional per-page confidence so old Poppler artifacts still parse. Keep passage locators as the existing 1-based `pdf` locator so citations and `queryHelixPassages` keep working; store Specification 22's 0-based block fields in the same derivative and test the page mapping.
- `planHelixReplayFromLedger` already projects the latest completion. A completed OCR job becomes the `Passage` nodes on the next sync and on `projection rebuild`. Rebuild reads the derivative. It does not call Mistral. The Poppler event stays in the ledger.

The `.xlsx` gets a local reader, not Mistral. `ingestionMediaTypeForPath` learns the spreadsheet type. The reader emits cached cell values only and does not evaluate formulas (Specification 22). `evidenceLocatorSchema` gains a sheet, row, and column locator because `csv` has no sheet. A cell with no cached value is an explicit empty value, not a computed one. A file that is not a workbook stays `ingestion.parse.failed` with the unsupported message.

A PDF that failed the local 32 MiB or 500-page cap can still enter the OCR lane inside Specification 23's caps (50_000_000 bytes, 1_000 pages, windows of at most 50). A file outside those caps stays on its `ExtractionRecord` of `parse-failed`. The same is true of `invalidPdf`. The operator reads the stored `message` before choosing the lane.

**Done when:** for every I-4 evidence id whose latest local result is zero passages or `ingestion.parse.failed`, the ledger shows either a completed OCR or xlsx derivative or a still-current `ingestion.parse.failed` whose message is one of the limit, timeout, invalid-PDF, or unsupported strings. Each new derivative's `extractor.engine`, `extractor.engineVersion`, page, and confidence round-trip through `outputHash`. A second run of the same job performs no network call. `projection rebuild` reproduces the same passage stable keys, locators, and span hashes, and the SQLite event count is unchanged. A text-bearing PDF still completes through `extractDocument` with `poppler-pdftotext`.

**Touches:** `packages/ingestion/src/extraction.ts`, `packages/ingestion/src/runtime.ts` (`executeLocalParse`, `runParseJobs`), `packages/ingestion/src/parser.ts` (`completeExtraction`), `packages/ingestion/src/media-type.ts`, `packages/ingestion/src/provider-adapter.ts` (left unused for this approval), `packages/ontology/src/extraction-contracts.ts`, `packages/ontology/src/contracts.ts` (`ingestion.parse.completed`, plus the approval payload), `packages/ontology/src/helix-adapter.ts` (`planHelixReplayFromLedger`), `packages/local-runtime/src/ingestion-http-routes.ts` only if the new job is exposed over HTTP. Specification 23 names the modules it allows; this milestone does not add a second OCR stack beside that list.

## Milestone 2 — Entities and facts with citations

Proposals use `investigation.v1` as it exists. There is no `facility` type and no `agreement` type. A facility or an agreement is a `knowledge.schema.extended` entity type, or the existing `organization` / `contract` type. `amount` is a number; `unit` is grounded only when the quote contains that unit string. `date` is grounded by `isGroundedDate`.

Deterministic work is the passage split, the hashes, the locators, `isKnowledgeValueGrounded`, and the Helix replay. A deterministic pass may emit `knowledge.proposed` for a number or a date that already appears in the quote. That proposal is still unaccepted. The choice that a number is a housing per-diem rate, or that two strings are the same person, is model-produced or human-produced. Model output is stored as a derivative whose hash is `provenance.outputHash`, with `provenance.kind` `provider`, `provider`, `model`, and `promptVersion`, then appended as `knowledge.proposed` only when grounding succeeds. `KnowledgeService` review (`accept`, `reject`, `withdraw`, `supersede`, `dispute`) and `knowledge.mention.bound` are the human record. The model does not write Helix and does not append `knowledge.reviewed`.

`DocumentProcessingService` already runs `knowledge-extraction.v1`, and it refuses a selection that is not `public_safe`. I-4 extraction does not use that gate and does not mark evidence `public_safe`. The investigation lane is a separate human-approved invocation that still ends in `knowledge.proposed`.

Helix projection, in `planHelixReplayFromLedger`: an accepted entity becomes the existing `Entity` node (`entityType`, `canonicalLabel`, `reviewState`). An accepted fact stays on that node as citation-bearing properties. A new allowlist edge, owned by `packages/ontology`, links the entity or the mention to `Passage` with stable key `passage:<evidenceId>:<parseJobId>:<passageIndex>`, `authorityId` of the review or bind event, and the quote hash. `packages/helix-contrib` does not learn `person` or `contract`. Version-1 `Entity` / `RELATES_TO` replay stays for old ledgers. A proposal with `reviewState` other than accepted is absent from the graph.

**Done when:** a fixture quote that contains a person, an agency, a contract, a date, and an amount can be proposed, rejected when the literal is not in the quote, and accepted by a human decision. After acceptance, Helix has the `Entity` node and the citation edge, and a second `projection rebuild` returns the same entity id, evidence id, content hash, and passage stable key. A provider proposal whose raw JSON is stored is readable as unreviewed and creates no accepted node. An I-4 evidence id that is not `public_safe` cannot be selected by `DocumentProcessingService`.

**Touches:** `packages/ontology/src/knowledge-contracts.ts`, `packages/ontology/src/knowledge-dates.ts`, `packages/ontology/src/knowledge-service.ts`, `packages/ontology/src/knowledge-projection.ts`, `packages/ontology/src/helix-adapter.ts` (`CESTUS_HELIX_ALLOWLIST` and the replay), `packages/local-runtime/src/document-processing.ts`, `packages/local-runtime/src/evidence-content.ts` (`resolveExternalDocumentSelection`).

## Milestone 3 — Retrieval

Use both native mechanisms, for different jobs.

- Exact citation and the current corridor terms stay on `Predicate.contains` (`buildPropertyContainsAnyBatch`). The analyzer would split `287(g)` into `287` and `g` and OR them, and it would OR `48` with `hours`. Contains is case-sensitive and substring-exact. It is the check that a hit is actually in the passage.
- Recall of ordinary words uses a Helix text index: `createTextIndexNodes("Passage", "text", "_db")` and `textSearchNodes`, through a generic helper in `packages/helix-contrib` (label, property, tenant, query, `k`). The ontology query passes the workspace id as the tenant value. `k` stays at or below the server's 800-hit whole-index cap. An empty top-k is not proof of absence; exhaustive absence checks use contains. `index_not_found` fails the BM25 call closed. It does not return an empty hit list and does not fall through to a different corpus.
- `rebuild` drops the database, so it drops indexes. The replay log does not contain index definitions. After every rebuild the same helper creates the text index again. The Cestus fingerprint stays evidence ids, content hashes, and authority ids. BM25 scores are not part of it.
- Vectors stay out of this milestone. Helix will rank a vector the caller stored. It will not embed. A later embedding is a derived numeric property plus a ledger event naming the embedder and the input hash, rebuilt by running that embedder again or by storing the vector bytes as a derivative. It is not evidence.
- `searchEvidence` stays the FTS view over ledger extracts. The investigation tool does not read it.
- Stay on `@helix-db/helix-db` `3.2.0` and `POST /v2/query`. Do not switch the core path to Cypher or to the unpublished `4.0.0` client. Strong consistency is the server default; `3.2.0` cannot set `searchConsistency`.

**Done when:** on the I-4 database, a contains query for a punctuation token returns only passages whose stored `text` includes that substring, and a BM25 query for an ordinary multi-word term returns `Passage` stable keys restricted to that `_db`. Dropping the database, running `projection rebuild`, and creating the text index again yields the same stable keys for that BM25 query. A search issued before the index activates fails visibly. `npm run helix:query` still performs no write and still uses contains.

**Touches:** `packages/helix-contrib/src/read-query.ts` (contains stays), a new generic text-index helper under `packages/helix-contrib/src/`, `packages/ontology/src/helix-text-query.ts`, `scripts/helix/query.ts`, `packages/helix-contrib/src/append-only-writer.ts` (`rebuild` only, so the index step has a place to run after it), `packages/workspace-ops/src/projection-rebuild.ts`.

## Milestone 4 — The harness and the eval

The harness is a read-only tool on the existing agent gateway (`packages/agent/src/tool-gateway.ts`; `read-only` is already an automatic class in `packages/agent/src/resident-plan-candidate-provider.ts`). It is not a second resident and it is not `report-builder-workflow.ts`. That workflow may cite only an accepted assertion or a human `claim.created`, and publication stays human-gated.

The tool plans one or more queries, runs them through the contains path and, when the index exists, the BM25 helper, and checks the Helix watermark the same way `readOntologyWorkspaceFromHelix` does before it answers. `helix:query` does not do that check today. For each claim it loads the full `Passage.text` (the snippet is not the record) and runs `isKnowledgeValueGrounded` on every literal, including the subject and the unit.

A claim is **verified** when every literal is grounded in the cited passage and the eval fixture agrees. It is **unsupported** when the cited passage does not contain a required literal. It is **out-of-context** when an isolated literal is grounded and the claim's other required literals are not all in that same passage. It is **unverifiable** when the cited passage is missing, the document is `unextracted` or `parse-failed`, or the claim has no citation. The answer states only verified claims. The other three are returned as flags. The tool appends nothing: no `knowledge.reviewed`, no PRR send, no report.

The hand baseline is the T5600 score: three queries, 21 claims, 14 verified, 1 wrong, 6 unverifiable. The wrong claim is the out-of-context "48 hours" hit. Those rows are not in git. `docs/helix-refactor-plan.md` does not supply them.

**Done when:** a fixture of 21 rows (claim id, query id, verdict, `evidenceId`, passage locator, extraction id, quote hash) is readable by an eval command, and a run against the I-4 workspace prints counts 14 / 1 / 6. The "48 hours" row is in the wrong bucket. A harness answer that states that row as verified fails the eval. The command uses the read-only path, leaves the ledger event count unchanged, and refuses to answer when the watermark is behind the ledger. Quote text of detention records stays out of the fixture; the hash plus the locator is the join key.

**Touches:** a new read-only tool under `packages/agent/src/` registered with the gateway, `packages/ontology/src/helix-text-query.ts`, `packages/ontology/src/knowledge-contracts.ts` (`isKnowledgeValueGrounded`), `packages/ontology/src/helix-adapter.ts` (`readOntologyWorkspaceFromHelix`), and a fixture plus command under `scripts/helix/` or `packages/agent/test/`. `packages/agent/src/report-builder-workflow.ts` stays the publication gate.

## Dependencies

- Milestone 1 before the scanned agreement terms and per-diem rates can appear as passages. Milestone 2 can propose facts from the 1336 passages that already exist.
- Milestone 2's Helix citation edge depends on the adapter change. Ledger proposals and human review do not.
- Milestone 3's contains path depends on nothing new. Its BM25 index depends on `Passage.text` and must be recreated after every rebuild, including a rebuild caused by milestone 1.
- Milestone 4's baseline eval uses the current passages and the fixture. It does not wait for OCR. An OCR completion changes which passages Helix serves, so the fixture pins `extractionId` and the quote hash. Questions about text that exists only on the scans wait on milestones 1 and 2.
- Milestone 4's answer step depends on the watermark check. It does not depend on vectors.

## Open questions

- The `ingestion.parse.failed` messages for the two detainer PDFs and the `.xlsx`, and the byte size and page count of those PDFs. They decide which files are OCR-eligible.
- Whether each zero-passage PDF is a scan. The product will not infer it. The operator's "about 18" remains an observation until the OCR lane records a concrete model and a page count.
- The three query strings and the 21 claim rows. They have to be exported from the T5600 notes into the fixture before milestone 4 can pass.
- The Mistral region and retention disclosure the operator will bind into the approval, and the concrete model the provider returns. Specification 23 blocks the call until both are known.
- Whether a facility is `organization` or a `knowledge.schema.extended` type. The same question for an agreement versus `contract`.
- The longest `Passage.text` against Helix's per-document text-index admission limit. A passage that the server rejects as `oversized_entity` cannot be in the BM25 index; contains can still read it.
- Whether any later client bump past `3.2.0` is required. It is not required for contains, BM25, or vector search. It is required only to set `searchConsistency` or to call Cypher from the SDK.

## Risks

- A Mistral call sends evidence bytes off the machine. Specification 23's exact approval is the gate. Reusing `send-all-technically-eligible` would approve more than the selected file.
- Classifying a detention record `public_safe` to reach `knowledge-extraction.v1` makes it eligible for external document processing.
- BM25 used as the answer, rather than as a candidate generator, will manufacture out-of-context hits. The "48 hours" failure is the kind contains-plus-grounding has to catch, and BM25's OR of tokens makes that class larger.
- The 800-hit cap means a busy term is truncated. The harness must not treat a short BM25 result as the full set.
- The latest `ingestion.parse.completed` replaces Helix passages. Scoring the fixture against a later OCR extraction without checking the quote hash will not reproduce 14 / 1 / 6.
- Helix can drop what it stored. A claim that exists only as a Helix property is not a record. Accepted claims stay ledger events; Helix is the projection.
- `helix:query` against a stale graph currently succeeds. The harness has to grow the watermark check or it will answer from a projection the workspace route would reject.
- Specification 23 rules out a silent Tesseract fallback. A file Mistral refuses stays failed.

## Upstream boundary

No HelixDB change is required for these four milestones. Text indexes, vector indexes, and tenant properties are already in v0.0.19. Generic gaps already listed in `docs/helix-refactor-plan.md` (append-only server mode, idempotent edges, typed provenance on a value, a missing-edge predicate) stay upstream candidates and stay out of `packages/ontology`.

One further generic gap, only if a milestone cannot be done with contains: the text index has no phrase or exact-substring query. `287(g)` and "48 hours" need that, and Cestus covers it with `Predicate.contains` until Helix grows a phrase query. A phrase query would be a HelixDB change worth contributing. A Cestus entity label, an `ev_` id, or an I-4 agency name would not.
