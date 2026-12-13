# Draft — Avoid duplicate text work in a quiescent, freshly replayed graph

Internal draft only. Do not post this, quote it to HelixDB, or open an upstream issue/PR without Drake's approval of the exact text.

## Problem

A rebuildable graph projection replays its source ledger, creates a partitioned node text index, waits for activation, and only then publishes a freshness watermark. Our check-b scratch corpus has 43,871 text-indexed passages. On the same T5600 host, post-replay activation took 32.189 s on v0.0.19 and 18.846 s on v0.0.22, with 0.284 s spent in client status RPCs on the latter. The bottleneck is not client-side polling.

The v3.10.0 [text build driver](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/index_lifecycle/text/driver.rs) describes the two source reads and why they exist. `ScanSource` reads graph rows and stages partition-qualified entity state and statistics. `ScanPartitions` rereads source rows to construct documents and reconciles differences before compaction, manifest validation and activation. Rereading makes live builds safe under concurrent changes. Phase wall times do not by themselves attribute the cost to those rereads rather than analysis, compaction, or durability.

## Proposed upstream change

First report disjoint per-stage durations and source bytes read, decoupled from status polling. Then prototype a bounded, partition-ordered source path for a provably quiescent fresh load, e.g. a generation-scoped staged analyzed-document stream. It must read from a consistent source boundary, respect existing memory and output limits, and reuse the current reconciliation path if writes can occur. Keep publication atomic and activation gated on verified manifests. If the optimization cannot establish the quiescence or snapshot invariant on retry, fall back before advertising the generation as active.

Acceptance: compare time, bytes read/written and memory before/after on a synthetic multi-partition corpus of 43,871 passages. Preserve exact stable result IDs, scores and order against the normal build, including after retry, restart, and changes during a normal online build. Extend the [text reconciliation contracts](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/index_lifecycle_testing/contracts/text_build_reconciliation.rs). On v0.0.19, preactivating an empty index reduced end-to-end rebuild time but changed one observed BM25 score by one float32 ULP and swapped two positions, so that is not an exact-parity fallback. We have not established that the score difference reproduces on v0.0.22.
