# HelixDB issues for approval

**Not submitted.** Each title and its corresponding fenced Markdown body below are the exact text proposed for submission. Do not post without Drake's approval of that text.

## 1. Equality lookup diagnostics

**Title:** Document and diagnose indexed stable-key lookups in the traversal DSL

````markdown
### Problem

On HelixDB v3.10.0 (standalone v0.0.22, TypeScript SDK 4.1.0), adding non-unique equality indexes on `stableKey` made a large difference for traversals that scope a label by namespace and look up one or more stable keys. It wasn't obvious from the query shape alone whether the planner would use an index or scan the label.

On an isolated local-disk graph with 43,871 synthetic nodes and 43,871 edges, six runs per query gave these medians:

| Lookup | Without equality index | With non-unique equality index |
| --- | ---: | ---: |
| Existing node by label and key | 228.299 ms | 3.359 ms |
| Missing edge by label and key | 226.849 ms | 3.179 ms |
| Edge membership for two keys | 239.308 ms | 3.688 ms |

The namespace filter and expected row counts stayed the same. Building the node and edge indexes took 2.474 s and 3.157 s respectively. In a separate application-shaped test with 43,871 passages, the batched preflight took 469–503 ms without indexes and 5–8 ms in indexed runs. Creating 16 node and eight edge indexes after replay added a 10.5–10.8 s index-build phase. The [edge access-filter rule](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/planner/src/rules/access/filter/index/edge.rs) can derive an indexed source when an eligible index exists.

### Request

Document indexed lookup for `eWithLabel(...).has("namespace", ...).has("stableKey", ...)` and the equivalent membership filter. Show how to tell an indexed plan from a scan and which predicates remain residual. Explain when a non-unique index is sufficient, what uniqueness guarantees, and the storage compatibility boundary for unique edge indexes. If existing diagnostics can't show this, expose the access choice and residual predicates.

An example or regression should compare indexed and unindexed results for present and absent keys, membership, duplicate keys, and multiple namespaces. Check that the result multiset and namespace isolation are unchanged, and report lookup scaling, index build time, and mutation cost. A planner change is only needed if a correctly indexed repro still scans.
````

## 2. Durable write latency

**Title:** Provide an opt-in low-latency profile for small durable writes

````markdown
### Problem

A rebuildable graph projection acknowledges interactive writes only once the WAL covers the commit. It does not use `x-helix-await-durable: false`. On HelixDB v3.10.0 (standalone v0.0.22, TypeScript SDK 4.1.0), identical serial node writes on isolated local disk gave these results over 15 warm samples per setting, excluding the first write:

| WAL setting | Warm median | Warm maximum |
| --- | ---: | ---: |
| Default | 64.153 ms | 93.582 ms |
| `HELIX_WAL_FLUSH_INTERVAL_MS=20` | 19.860 ms | 28.725 ms |

In a separate application-shaped test, the durable watermark RPC took 92–105 ms on the unindexed default configuration and 15–21 ms across both indexed and unindexed runs with a 20 ms interval. End-to-end review medians were 1,195.901 ms with neither tuning, 977.747 ms with only the WAL change, and 533.055 ms with both the WAL change and non-unique equality indexes. These are latency measurements, not crash-recovery or write-throughput results.

[The HTTP request handling](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/server/src/http.rs) routes ordinary writes through `QueryMode::Execute`. The [transaction mutation](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/execution/interpreter/mutation/tx.rs) waits via [`await_durable_through`](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/transaction.rs), which observes the durable sequence rather than requesting a flush. [Server configuration](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/server/src/config.rs) supports the WAL interval, with a 100 ms default. This is a group-commit trade-off, not a correctness defect.

### Request

Document an opt-in low-latency local-disk profile using the existing WAL setting. If measurements justify a separate foreground path, consider coalescing requests for an earlier flush at the existing durability boundary. Keep the durable-sequence and close/error checks; an applied-only acknowledgment is not a substitute. Keep object-store defaults unchanged unless the trade-off is measured there as well.

Compare p50/p95/p99 for serial small writes, concurrent clients, and mixed large batches on local disk and S3. Include throughput and upload/fsync rates. Verify that an acknowledged write survives abrupt process termination and reopen, and that failure, shutdown, and timeout never turn an uncertain commit into a success.
````

## 3. Text-index backfill

**Title:** Measure and reduce text-index backfill work after a quiescent bulk load

````markdown
### Problem

A rebuildable projection replays a graph, waits for a partitioned node text index to activate, and only then publishes a freshness watermark. On the same local-disk host with 43,871 indexed passages, post-replay index build and activation took 32.189 s on standalone v0.0.19 and 18.846 s on v0.0.22 (HelixDB v3.10.0, TypeScript SDK 4.1.0). The v0.0.22 client spent 0.284 s in index status RPCs. In separate v0.0.22 scratch runs, the phase took 18.604 s with a 20 ms WAL interval, 21.466 s with equality indexes, and 21.715 s with both. These timings do not isolate the source-scan cost.

In the [text build driver](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/index_lifecycle/text/driver.rs), `ScanSource` stages partition-qualified entity state and statistics. `ScanPartitions` reads source rows again to build documents and reconcile changes before compaction, manifest validation, and activation. Reconciliation is necessary when writes can overlap an online build. The current measurements do not distinguish rereads from analysis, compaction, or durability costs.

### Request

Expose non-overlapping per-stage durations and source bytes read so operators can identify the expensive phase independently of polling. If the data supports it, test a bounded, partition-ordered source path for a provably quiescent bulk load, such as a generation-scoped stream of staged analyzed documents. Require a consistent source boundary and existing memory/output limits, and fall back to normal reconciliation if quiescence or the snapshot invariant can't be established on retry. Keep publication atomic and activation gated on verified manifests.

Measure elapsed time, bytes read/written, and peak memory on a synthetic multi-partition corpus of 43,871 passages. Check exact result IDs, scores, and order against the normal build, including retries, restart, and the normal online build with concurrent changes. The [text reconciliation contracts](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/db/src/index_lifecycle_testing/contracts/text_build_reconciliation.rs) are a starting point. In a v0.0.19 test, activating an empty index before replay changed a sampled BM25 score by one float32 ULP and swapped two result positions; that is not an exact-parity substitute. We haven't tested whether that difference reproduces on v0.0.22.
````
