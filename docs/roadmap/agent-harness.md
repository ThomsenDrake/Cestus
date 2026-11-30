# From an evidence store to an investigation harness

The harness retrieves I-4 evidence and checks claims without writing to the ledger. SQLite remains authoritative; Helix is rebuilt from ledger events and stored derivatives. [SECURITY.md](../../SECURITY.md) still applies: public-records sends, legal actions, and publication remain human decisions.

## Landed

- [#56](https://github.com/ThomsenDrake/Cestus/pull/56) added the CLI watermark check. [#57](https://github.com/ThomsenDrake/Cestus/pull/57) added workspace-scoped BM25 for recall alongside exact substring search for terms like `287(g)`. Rebuild recreates the text index; a missing index fails the BM25 query rather than returning no hits.
- [#58](https://github.com/ThomsenDrake/Cestus/pull/58) added Helix citations from accepted knowledge back to source passages and a separate, workspace-authorized local-only path for proposing quoted numbers and dates. Proposals still require human acceptance.
- [#59](https://github.com/ThomsenDrake/Cestus/pull/59) added the read-only harness and fixture eval. The harness checks the watermark and grounds claims in full passages, not snippets. [#62](https://github.com/ThomsenDrake/Cestus/pull/62) made the live T5600 pin the default eval fixture. It has **three queries and 21 claims**: 14 verified, 1 wrong, 4 unverifiable, and 2 unsupported. The wrong claim is the Osceola “48 hours” hit; the harness flags it as out of context and does not state it as verified.
- [#60](https://github.com/ThomsenDrake/Cestus/pull/60) added approved Mistral OCR and local parsing of cached `.xlsx` values without evaluating formulas. Projection rebuild reads stored OCR derivatives without calling Mistral again.

## Decisions and defaults

- **OCR engine:** Follow #60 over older Tesseract, `ocrmypdf`, or blanket no-cloud guidance. Mistral is the default for new workspaces once the operator records the workspace’s region and retention approval. Poppler remains the local PDF text-layer parser in `poppler-with-approval`, which requires per-file exact-byte approval before sending to Mistral. If Mistral fails, do not silently fall back.
- **`public_safe` and I-4 detention evidence:** Keep the human-reviewed `public_safe` gate for external knowledge extraction; never relabel detention evidence to unlock it. Use the authorized local-only path for quoted numbers and dates where it suffices. That authorization does not allow external sends; Mistral OCR has its own approval boundary.
- **`helix:query` freshness:** Use the portable workspace root and keep the watermark check fail-closed. A lagging projection or a database ID without a ledger root is rejected by default. Reserve `--allow-stale` for explicitly marked diagnostics, never claim verification.

## Remaining, only if an I-4 question is blocked

- If a needed source has no searchable passage, inspect its current ledger status and original. Use the existing approved OCR or local spreadsheet path where appropriate; the repin alone does not establish that earlier parse failures or scan-only gaps were resolved.
- Use the existing `organization` and `contract` types for facilities and agreements where they fit. Extend the vocabulary only if it cannot express a needed distinction.
- Defer resident integration, vector search, and upstream phrase indexing unless the current read-only harness and exact/BM25 retrieval cannot answer a specific investigation question.
