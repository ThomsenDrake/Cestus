# Draft — Bound latency for small durable writes without weakening crash durability

Internal draft only. Do not post this, quote it to HelixDB, or open an upstream issue/PR without Drake's approval of the exact text.

## Problem

An interactive append-only projection sends a small durable watermark write after its graph write. The write must not be acknowledged until the WAL covers the commit. The client does not use `x-helix-await-durable: false`.

On isolated T5600 local-disk containers, using identical small node writes and staggered inter-request delays, the default configuration measured **64.153 ms warm median / 93.582 ms warm max**, versus **19.860 / 28.725 ms** with `HELIX_WAL_FLUSH_INTERVAL_MS=20` (15 warm samples per configuration, excluding each first write). The check-b HTTP review's durable watermark RPC took **89.934–103.551 ms** at the default. The tuning comparison isolates a material latency lever, not its crash-recovery or throughput effects, and was not an end-to-end review run.

In HelixDB v3.10.0 / standalone v0.0.22, `RequestOptions::query_mode` in [`crates/server/src/http.rs`](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/server/src/http.rs) sends ordinary writes through `QueryMode::Execute`. The durable branch of `crates/db/src/execution/interpreter/mutation/tx.rs` calls [`await_durable_through`](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/transaction.rs), which subscribes to the durable sequence without requesting a flush. [`ServerConfig`](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/server/src/config.rs) already supports `HELIX_WAL_FLUSH_INTERVAL_MS`, documented as 100 ms by default. This is an intentional group-commit tradeoff, not a correctness defect. A hot write stream and an isolated write can land at different positions in that interval.

## Proposed upstream change

Add a documented low-latency durability profile for standalone local-disk deployments, with an opt-in maximum group-commit delay using the existing WAL setting initially. If an independently tuned foreground path is justified, coalesce requests for an earlier WAL upload at the existing SlateDB durability boundary; return only after the same durable-sequence and close/error checks succeed. Leave object-store defaults unchanged until the throughput and request-cost impact is measured. Do not use applied-only acknowledgments as a substitute.

Acceptance: compare p50/p95/p99 for serial small writes, multi-client concurrent writes, and mixed large batches, with default settings and the proposed opt-in mode on local disk and S3. Include upload/fsync rates and graph throughput. Abruptly terminate a scratch writer after a successful acknowledgment and confirm that the acknowledged record survives reopen; make failure, shutdown and timeout tests cover waiting clients without converting uncertain commits into successes.
