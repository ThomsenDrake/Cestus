# Draft — Document and diagnose indexed stable-key lookups

Internal draft only. Do not post this, quote it to HelixDB, or open an upstream issue/PR without Drake's approval of the exact text.

## Evidence

On HelixDB v3.10.0 / standalone v0.0.22, three check-b review traces each made one batched existence/endpoint preflight costing **469–503 ms**. The engine can already optimize this query shape when the relevant equality index is present. On an isolated local-disk graph with 43,871 synthetic nodes and edges, six repetitions per query gave these medians:

| Query | Without equality indexes | With non-unique stable-key equality indexes |
| --- | ---: | ---: |
| Existing node by label and stable key | 228.299 ms | 3.359 ms |
| Missing edge by label and stable key | 226.849 ms | 3.179 ms |
| Edge membership for two stable keys | 239.308 ms | 3.688 ms |

The synthetic comparisons kept the namespace filter and asserted the returned row counts; starting from a single endpoint with 43,871 outgoing edges instead took **537.761 ms** without an equality index. Installing the indexes cost **2.474 s** for nodes and **3.157 s** for edges in this fixture. This comparison disproves a fixed per-query Helix floor and is not a full review trial.

In the [edge access-filter rule](https://github.com/HelixDB/helix-db/blob/v3.10.0/crates/planner/src/rules/access/filter/index/edge.rs), the planner looks up an eligible equality index in the catalog by label and property and can derive an indexed source instead of a broad scan. There is no eligible stable-key index in the unindexed fixture. The measured index toggle supports a scan bottleneck for the synthetic shapes; the production-shaped batch combines multiple traversals, and the trace does not identify how much time each one contributes.

## Proposed upstream change

Document and test the indexed lookup path for `eWithLabel(...).has("_db", ...).has("stableKey", ...)` and the equivalent membership filter. Add a DSL diagnostics example that shows whether an eligible index was used, which predicates remain residual and how to distinguish that plan from a scan. Explain when a non-unique index suffices for reads, what guarantees a unique index adds, and the unique-edge storage format compatibility boundary. No planner change is warranted unless a correctly indexed repro still selects the broad scan.

Acceptance: exercise indexed/unindexed variants, present and absent keys, membership, multiple namespaces and duplicate keys. Verify the same result multiset and namespace isolation, demonstrate that indexed lookups do not scale with label population on the 43,871-row fixture, and report index build and mutation costs. In Cestus, separately evaluate the index lifecycle and end-to-end review/rebuild gates before enabling any stable-key index; indexes were used only in the synthetic probe here.
