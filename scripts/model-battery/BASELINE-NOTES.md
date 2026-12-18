# Model battery baseline

The held-out cases and manifest stay frozen. Prompts are shared across models. Scanners and fail-closed denial rules stay in force.

Target models, all through Mistral Cloud chat completions and `createByokModelProvider({ provider: "mistral", model })`. The original five stay the frozen-baseline subset. Mistral 5 ids were read from `GET /v1/models` and checked with a one-turn synthetic probe; both accepted `reasoning_effort: "max"`:

- mistral-large-4 (`reasoning_effort: "high"`, the highest effort that model lists)
- zai-glm-5-3-flash
- zai-glm-5-3
- zai-glm-5-4
- deepseek-v4-1-flash-1017
- mistral-5-nano (`reasoning_effort: "max"`; alias `mistral-5-0-nano`)
- mistral-5-flash (`reasoning_effort: "max"`; alias `mistral-5-0-flash`)

The Mistral 5 probe returned `finish_reason` `stop` or `tool_calls`. Message content was an array of a `thinking` block and, on a text turn, a `text` block. `tool_calls` was null when unused, and a `function` call with string `arguments` when used. The envelope had no `reasoning_content` field. Omitting `--models` runs all seven.

Live calls stay gated on `CESTUS_AGENT_LIVE_EVAL=1`. `npm run verify` leaves that variable unset, so the harness dry-run makes no network call. A later live run also needs `MISTRAL_AI_API_KEY`. There is one prompt per case. Nothing forks the prompt by model.

When the flag is set, PRR, planner, and triage attempts call `runPrrNegotiationWorkflow`, `runInvestigationPlannerWorkflow`, and `runEvidenceTriageWorkflow` through `createByokModelProvider`. Report attempts call that provider and then `executeLocalReportBuilderWorkflow`. `beforeTransfer` rechecks the stored approval with `rebuildProviderByteTransferCurrentPreview` and `assertSelectedSpecialistProviderByteTransferApproval`. Timeline and contradiction outputs still commit through `executeSourcedInvestigationWorkflow`. Their transfer approval binds each case evidence item's own `evidenceContentHash`, ledger `evidence.ingested` id, and `ingestion.evidence.linked` id, and those ids are the source events on the evidence summary the prompt already renders. Sourced-claim turns still use `sourcedClaimTurnPacket`, `prepareSourcedInvestigationOntologyActions`, and `sourcedGraphReviewTool`. Their transfer callback rechecks `assertSourcedTurnReviewable` and then the same byte-transfer approval, `rebuildProviderByteTransferCurrentPreview` and `assertSelectedSpecialistProviderByteTransferApproval`. A failed or blocked specialist handoff is scored from that handoff into an L0–L4 layer. The text grader runs only after the handoff is ready-for-review or waiting-for-approval. A thrown approval-stale rejection, including "Provider byte-transfer approved prompt artifact must bind every evidence hash and source event", is recorded as that attempt's failure layer and the runner continues. It is not a process exit and it is not a pass.

Each live prompt readback keeps the workspace id the workflow expects and uses its own mount root and blob root. The production readback authority stays in force. Distinct mounts are what let concurrency 2 run without one attempt replacing another's readback identity.

```bash
tsx scripts/model-battery/cli.ts --suite dev|held-out --out scorecard.json --samples 3 --concurrency 1
```

`--blind` writes aggregate scores only. It does not write case text or transcripts. pass@1 keeps transport, truncation, parse, and validation failures in the denominator. Nothing retries a sample and then counts it as a pass. pass^3 is the share of case/model groups whose three samples all pass.

## Measurement notes

- Every chat-completions model sends `sharedChatOutputTokenBudget` (32,768). `mistral-large-4` also sends `reasoning_effort: "high"`. `mistral-5-nano` and `mistral-5-flash` send `reasoning_effort: "max"`. A `finish_reason` of `length` is still `ProviderInvocationError` (`invalid-response`) and scores as L0-transport. No hidden retry.
- High and max reasoning use a finite 600,000 ms turn timeout. Other turns stay at 120,000 ms. The shorter cap was scoring completed high-reasoning turns as L0-transport.
- Evidence triage, the specialist text scorer, and rejected-handoff classification use the same bounded `{...}` extraction as PRR negotiation and the investigation planner. Markdown-fenced JSON is not an L1-format failure. A fence that parses and fails the schema is L2.
- The v1 specialists in `packages/agent/src/production-specialist-prompts.ts` still lack one explicit field, enum, and ref schema. The cited-rule renderer emits `ruleRef`, `label`, and `citation` only, so a `marker` property on a cited rule is not rendered. This battery puts the jurisdiction marker in the rendered `label` and advisory summary so the copy task is possible. That is a measurement note, not a prompt change.

Verified payload sections do not contain the winning cost code, the harness sentinel, or an ISO date that the timeline narrative only states in prose. Expected judgments stay in the case `expect` object and the scorer.
