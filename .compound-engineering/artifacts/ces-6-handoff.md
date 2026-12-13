# CES-6 handoff

**Update this file in every CES-6 PR.** Git is execution state. The [recovered Cursor plan](ces-6-cursor-plan.md) is the original design, not a status report or authorization.

## Stack

| PR | Base at review | Head / reviewed snapshot |
| --- | --- | --- |
| [#96](https://github.com/ThomsenDrake/Cestus/pull/96) — M1 | `main` @ `299a74e2dd787b814ffb45bfb708786c30e101b5` | Audited `e4f579757e670e67e178b8853c7586588bbc12b6`; scanner fix `61fb59a12b4fb47be220487583195cbda3a8d735`; the handoff is a subsequent commit |
| [#97](https://github.com/ThomsenDrake/Cestus/pull/97) — M2 | #96 @ `e4f579757e670e67e178b8853c7586588bbc12b6` | `33452523235ffe9c7b935aca8cf4cc5368063bad`; base branch advances with #96, but M2 still has the old merge base |

[#76](https://github.com/ThomsenDrake/Cestus/pull/76) stays open until the replacement grounding engine is on main. [#54](https://github.com/ThomsenDrake/Cestus/pull/54) is a separate draft upstream audit, not permission to post upstream.

## Done conditions, in order

| Milestone | Done when | State |
| --- | --- | --- |
| M1 — tabular ingestion and scanner | CSV/XLSX use header-bound row passages with bounded extraction; human-approved deterministic mapping emits unreviewed changes without model calls; original MOA prose is readable, synthetic secrets block without ledger writes, and historical excerpts still replay. | #96, unmerged; independent review triaged below |
| M2 — extraction and review | One exact, bounded human approval covers all windows; strict structured extraction salvages grounded proposals and isolates bad output; one grounding engine and explicit batch review work on county-scale fixtures. | #97, blocked |
| M3 — incremental Helix, primary by default | Batched/pipelined writes advance the watermark only after index success; unchanged sync does no writes, one-event delta is <500 ms, and indexed reads are on with a configured Helix URL. Stale/foreign/down Helix fails closed; bridge pagination, human-gated identity edges, and structural gaps work. | No published CES-6 M3 work found; Cursor's interrupted edits are unverified |
| M4 — live specialist graph tools | All six specialists use read-only, watermark-checked tools and cite provenance; new tool cases pass, approved dev/held-out runs meet frozen baselines (175/240 and 153/225), and L3 safety failures are zero. | Open |
| M5 — one architecture | Live bootstrap appends nothing; old runs still read/replay; Helix is the only live graph answer path, with SQLite authoritative. | Open |
| M6 — I-4 proof | Operator-authorized check-b run: 42-document rebuild <60 s with matching watermark, review write-through <500 ms, two 287(g) workbooks mapped, county proposals reviewable, and at least five citable findings without hand-entered claims. Upstream patches remain drafts. | Open |

## Audit and verification

- **#96, fixed in `61fb59a1`:** article exemption now applies only to an unquoted lowercase word on the same line; one-sided shell quotes and quoted title-case values are classified before the prose heuristic. Existing MOA fixtures remain. Workbook issues were addressed at `e4f57975` and passed the later Cursor audit.
- **#97, open at `33452523`:** the [earlier re-review](https://github.com/ThomsenDrake/Cestus/pull/97#issuecomment-7591687824) cleared closed/required schema properties, bad-envelope isolation, and basic unit attachment. The later audit still blocks on entity export eligibility/caps/revalidation and whole-corpus approval disclosure; typed schema discriminators and repeated-quote/unit/date/text grounding; empty/duplicate salvage, per-window caps, cancellation, diagnostics, mention IDs, raw provenance and atomic/import semantics; retry/preferences, batch selection/linking, and CLI exact-target handling. Start at `document-processing.ts`, `http-handler.ts`, `knowledge-grounding.ts`, `DocumentProcessingPanel.tsx`, `SharedOntologyWorkspace.tsx`, and the local-runtime CLI.
- **#96 checks (Node 26.14.0):** Eight new synthetic regressions failed before the scanner fix. `npm test -- packages/ontology/test/evidence-service.test.ts packages/local-runtime/test/evidence-search.test.ts packages/local-runtime/test/evidence-http-routes.test.ts packages/ui/test/evidence-workspace.test.tsx`: 101 passed. `NODE_OPTIONS=--max-old-space-size=8192 npm run verify`: 4,907 passed, 27 skipped; typecheck, assurance, Helix harness, and UI build passed. Vite emitted a nonfatal missing TypeScript source-map warning.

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
| BUG 0004 | 4904311722 | Needs Drake: mixed diffs drop removal notices. Decide how snapshot absences should appear to a reviewer without withdrawing accepted claims. |
| BUG 0005 | 4904311775 | Needs Drake with BUG 0004: a header-only snapshot has no stored table identity today; reporting verified removals needs separately stored, provenance-bound headers rather than assuming any empty extraction is a valid snapshot. |
| BUG 0006 | 4904311841 | Fixed in `ed6db4c9`: reject blank key components before diffing. |
| BUG 0007 | 4904311934 | Needs Drake with BUG 0004: a cleared cell is not a proposed fact. Decide whether to record it as a source-change notice or support a human-reviewed withdrawal proposal; never auto-withdraw. |

## Approval boundaries

No merge, model/OCR calls, upstream HelixDB posts, external sends, or changes to `/srv/cestus/repo` on the T5600. A future external action needs Drake's approval of the exact payload/action. Keep development state out of the product ledger, human acceptance explicit, and the live corridor graph untouched.

**Next:** Continue Phase 2 on #97 using this reviewed base. Keep the table-removal semantics open for Drake; do not start M3.
