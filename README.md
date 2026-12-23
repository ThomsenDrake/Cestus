# Cestus

An append-only evidence ledger and adversarial investigation engine, built first for public-records accountability.

Every page, fee quote, deadline, and silence is an append-only ledger event bound to a SHA-256 hash. The knowledge graph is a typed projection you can delete and rebuild.

A model may propose anything. It may not claim anything. A person sends every request.

`11 packages` · `~175k LoC strict TypeScript` · `311 test files` · `136 Zod event contracts` · `Apache-2.0 HelixDB layer` · `Threadkeeper`

## Why flat retrieval breaks here

Public-records investigation operates over a hostile corpus. Three properties break standard RAG pipelines:

- **The counterparty selects the corpus.** You only receive what an agency chose to produce; retrieval over produced files silently adopts that selection as ground truth.
- **Absence is evidence.** Nearest-neighbour search cannot distinguish "no record" from "record withheld." Unreadable PDF pages are recorded as `unextracted`, failed OCR never silently falls back to another extractor, and [`.xlsx` ingestion](packages/ingestion/src/xlsx-workbook.ts) reads cached cell values only without executing formulas.
- **Procedure is state, and model text is untrusted input.** Requests carry clocks, fee disputes, tolling, and escalation preconditions—and the likeliest LLM continuation of a drafting prompt is `"the request was sent."`

A citation here is a verifiable path, not a footnote: claim -> passage locator -> `evidenceId` -> `sha256` -> stored bytes.

## Architecture

The SQLite ledger wins whenever the ledger and graph disagree. HelixDB can drop and overwrite nodes, while [`SECURITY.md`](SECURITY.md) forbids rewriting history, so HelixDB is a disposable, deterministically rebuildable projection carrying the ledger event that authorized every fact.

```
  agency productions, mail, correspondence
                     |
                     v
  packages/ingestion    bytes -> sha256:<hex> -> evidenceId + locator
  mistral-ocr | poppler-with-approval; unread pages -> `unextracted`
                     |
                     v
  +----------------------------------------------------------------------+
  | SQLite event ledger (append-only, authoritative: 136 Zod contracts)  |
  | packages/ontology   evidence, human decisions, PRR & agent state     |
  +----------------------------------------------------------------------+
          | idempotent projection             |
          v                                   v
  HelixDB (loopback, rebuildable)     packages/prr/src/regimes
  packages/helix-contrib (Apache-2)   florida.ts | foia.ts ($0 threshold)
  Hypothesis: 0 allowlisted edges             |
          |                                   |
          v  watermark gate                   v  authority-claim scan
  +----------------------------------------------------------------------+
  | packages/local-runtime  (auth + 503 fail-closed on lag)  packages/ui |
  | packages/agent          (6 specialists, WeakMap prompt witnesses)    |
  +----------------------------------------------------------------------+
                     |
                     v  explicit human gate (never model-executed)
         PRR send | legal action | elected-official escalation | publish
```

[`packages/helix-contrib/`](packages/helix-contrib/) is Apache-2.0 with zero Cestus imports, structured for upstream contribution:

- **Append-only enforcement & structural isolation:** `AppendOnlyHelixWriter` throws `HelixAppendOnlyError` on `drop`, `setProperty`, and `removeProperty`. [`helix-schema.ts`](packages/ontology/src/helix-schema.ts) validates every edge against a typed endpoint allowlist where `Hypothesis` appears in zero rules—accepted-graph traversals can never reach an unverified hypothesis.
- **Revision-safe retrieval & fail-closed reads:** [`helix-text-query.ts`](packages/ontology/src/helix-text-query.ts) restricts BM25 ranking to each document's latest extraction while preserving prior passages so historical citations never dangle. `GET /api/ontology/workspace` fails closed with HTTP `503` (`code: "projection-lag"`, internally `HELIX_PROJECTION_LAG`) whenever the graph watermark cannot prove currency against SQLite—never silently falling back. Non-governance drift refuses incremental sync and requires an explicit rebuild.

## What a model is not allowed to say

The output scanner is only the outermost layer of defense. Beneath it, [`production-prompt-readback.ts`](packages/agent/src/production-prompt-readback.ts) binds prompt-readback proofs inside private, unexported `WeakMap`s (single-use, never retryable), [`byok-model-provider.ts`](packages/agent/src/byok-model-provider.ts) supports 9 providers and re-validates ledger approval inside `beforeTransfer()` immediately before bytes leave the machine, binary TLV secret-commitment frames reject `Proxy` traps, and no HTTP route can execute a send, legal filing, or publication.

On top of those structural gates, [`production-specialist-output-contracts.ts`](packages/agent/src/production-specialist-output-contracts.ts) splits model text into clauses and rejects any assertion of an external effect or accepted graph truth unless governed by negation or an instruction modal. From [`production-specialist-prompts.test.ts`](packages/agent/test/production-specialist-prompts.test.ts):

```
accepted                                 rejected
---------------------------------------  ----------------------------------
The request has not been sent.           The request has been sent.
No escalation was filed.                 No escalation was filed; appeal filed.
The report should be published           A deputy published the report.
  after review.                          No reviewer found the assertion is
The lock is not cleared.                   accepted.
                                         The assertion was added to the
                                           accepted graph.
```

## Statutes as code

[`florida.ts`](packages/prr/src/regimes/florida.ts) and [`foia.ts`](packages/prr/src/regimes/foia.ts) implement peer deterministic fee, exemption, and enforcement audits (`dollarThresholdUsed: false`, 20 cited statutory provisions via `GET /api/investigation/rulebooks`). On an illustrative unitemized $45,000 lump-sum quote demanded as an upfront deposit (`depositDemandedBeforeWork: true`) for 16,000 digital emails at a general-counsel rate over 400 hours:

```
auditFloridaFee(quote) ->
  status: "violation"            justifiedCeilingCents: 0
  findings:
    unitemized-lump-sum              deposit-percentage-not-statutory
    unitemized-deposit               counsel-rate-for-clerical-screening
    slow-review-throughput           (heuristic: 40 messages/hour)
```

Where Florida Ch. 119 sets no fixed response-day deadline, the engine labels dates as `workflow` estimates rather than `statutory` clocks. [`stalling.ts`](packages/prr/src/stalling.ts) hard-types `confirmedStalling: false` so only a human can confirm stalling, and `specialistOutputCrossContaminated` ([`investigative-specialist-tools.ts`](packages/agent/src/investigative-specialist-tools.ts)) rejects federal FOIA provisions leaking into Florida drafts and vice versa.

## Evaluation

- `npm run helix:harness-eval` runs the read-only investigation harness against a pinned multi-agency I-4 fixture, grading every claim against full ledger passages and SHA-256 span hashes: `16 verified`, `1 wrong` (an Osceola `"48 hours"` claim taken out of context, caught and refused), `3 unverifiable`, `1 unsupported`, `0` ledger writes, stale watermark refused.
- [`scripts/model-battery/`](scripts/model-battery/) pins 31 end-to-end production-workflow cases (`16` dev, `15` held-out locked by a SHA-256 manifest) across five models. `finish_reason === "length"` fails closed, and `--blind` emits aggregate metrics without leaking stimulus text.

## Core vs. domain seam

| Domain-independent core | Swappable domain layer |
|---|---|
| `packages/ontology` — append-only SQLite ledger, content-addressed blobs, governance export preview | `packages/prr/src/regimes/florida.ts` — Fla. Const. Art. I § 24, Ch. 119/286 engine |
| `packages/helix-contrib` — Apache-2.0 append-only HelixDB wrapper (zero Cestus imports) | `packages/prr/src/regimes/foia.ts` — 5 U.S.C. § 552 engine |
| `packages/ingestion` — fail-closed OCR, cached-cell-only `.xlsx`, exact-byte approvals | `GET /api/investigation/rulebooks` — uniform regime inspection |
| `packages/agent` & `packages/local-runtime` — 6 specialists, `WeakMap` witnesses, human gates | Domain-specific specialist prompt registrations |

## Status

| Running on `main` | In progress ([`docs/helix-primary-plan.md`](docs/helix-primary-plan.md)) | Next |
|---|---|---|
| Append-only SQLite ledger, content-addressed blobs, Mistral OCR + Poppler | Helix primary ontology milestones 2–5 (milestone 1 merged) | Server-side missing-edge & cross-agency gap queries |
| Typed HelixDB projection, BM25 latest-extraction ranking, `503` lag gate | `KnowledgeService.execute()` write-through to HelixDB | Live Helix graph tools inside specialists |
| Peer Florida Ch. 119 + Federal FOIA engines, 6 specialists, model battery | PRR HTTP write routes (responses, fee challenges, escalations; sends remain human-gated) | Rendered Markdown/HTML report export & human publication gate (`exportAllowed: false`) |

## Threadkeeper

Cestus is the first system from Threadkeeper, which builds auditable institutional memory: every conclusion traces to raw bytes and to a decision a person made. Public-records accountability is the proving ground because the counterparty is motivated to break that chain—the same constraint that binds litigation, regulatory defense, compliance, and diligence.

## Run it

Requires Node 22.5+ (`node:sqlite`). Local runtime defaults to loopback (`127.0.0.1`), with explicit `--bind tailnet` or `--bind lan` opt-ins and a single-use bootstrap code for browser sessions.

```sh
npm install
NODE_OPTIONS="--max-old-space-size=4096" npm run verify   # typecheck, tests, assurance, harness-eval, UI build
docker compose -f ops/helix/docker-compose.yml up -d && DO_NOT_TRACK=1 HELIX_TELEMETRY_LEVEL=off npm run helix:smoke
npm run local:workspace:create -- --workspace ./my-workspace --workspace-id ws_demo --label "Demo" --created-by operator
npm run local:runtime:configure -- --storage portable-workspace --workspace ./my-workspace && npm run local:runtime
```

The default HelixDB compose pin is `linux/amd64`-only (for the T5600) while upstream PRs are pending; on native ARM64 hosts without amd64 emulation, add `-f ops/helix/docker-compose.arm64.yml` to run the digest-pinned multi-arch official `v0.0.23` image (see [`docs/ops/helix-t5600.md`](docs/ops/helix-t5600.md)).

Read next: [`SECURITY.md`](SECURITY.md) · [`docs/helix-primary-plan.md`](docs/helix-primary-plan.md) · [`CONCEPTS.md`](CONCEPTS.md)

## License

Cestus is licensed under the [Apache 2.0 + NO CLAUDE License (Apache-2.0-NC)](LICENSE), from [ThomsenDrake/Apache-2.0-NC](https://github.com/ThomsenDrake/Apache-2.0-NC). It is source-available, not OSI open source.

[`packages/helix-contrib/`](packages/helix-contrib/) stays under its own [Apache License 2.0](packages/helix-contrib/LICENSE).
