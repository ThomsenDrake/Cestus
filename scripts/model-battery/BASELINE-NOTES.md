# Model battery baseline

Phase 1 freezes the anti-overfit battery. It does not hillclimb and it does not change production prompts, scanners, or workflows.

Target models, all through Mistral Cloud chat completions and `createByokModelProvider({ provider: "mistral", model })`:

- mistral-large-4
- zai-glm-5-3-flash
- zai-glm-5-3
- zai-glm-5-4
- deepseek-v4-1-flash-1017

Live calls stay gated on `CESTUS_AGENT_LIVE_EVAL=1`. `npm run verify` leaves that variable unset, so the harness dry-run makes no network call. A later live run also needs `MISTRAL_AI_API_KEY`. There is one prompt per case. Nothing forks the prompt by model.

When the flag is set, PRR, planner, and triage attempts call `runPrrNegotiationWorkflow`, `runInvestigationPlannerWorkflow`, and `runEvidenceTriageWorkflow` through `createByokModelProvider`. Report attempts call that provider and then `executeLocalReportBuilderWorkflow`. `beforeTransfer` rechecks the stored approval with `rebuildProviderByteTransferCurrentPreview` and `assertSelectedSpecialistProviderByteTransferApproval`. Timeline and contradiction outputs still commit through `executeSourcedInvestigationWorkflow`. Their transfer approval binds each case evidence item's own `evidenceContentHash`, ledger `evidence.ingested` id, and `ingestion.evidence.linked` id, and those ids are the source events on the evidence summary the prompt already renders. Sourced-claim turns still use `sourcedClaimTurnPacket`, `prepareSourcedInvestigationOntologyActions`, and `sourcedGraphReviewTool`. Their transfer callback rechecks `assertSourcedTurnReviewable` and then the same byte-transfer approval, `rebuildProviderByteTransferCurrentPreview` and `assertSelectedSpecialistProviderByteTransferApproval`. A failed or blocked specialist handoff is scored from that handoff into an L0–L4 layer. The text grader runs only after the handoff is ready-for-review or waiting-for-approval. A thrown approval-stale rejection, including "Provider byte-transfer approved prompt artifact must bind every evidence hash and source event", is recorded as that attempt's failure layer and the runner continues. It is not a process exit and it is not a pass.

Each live prompt readback keeps the workspace id the workflow expects and uses its own mount root and blob root. The production readback authority stays in force. Distinct mounts are what let concurrency 2 run without one attempt replacing another's readback identity.

```bash
tsx scripts/model-battery/cli.ts --suite dev|held-out --out scorecard.json --models mistral-large-4,zai-glm-5-3-flash,zai-glm-5-3,zai-glm-5-4,deepseek-v4-1-flash-1017 --samples 3 --concurrency 1
```

`--blind` writes aggregate scores only. It does not write case text or transcripts. pass@1 keeps transport, truncation, parse, and validation failures in the denominator. Nothing retries a sample and then counts it as a pass. pass^3 is the share of case/model groups whose three samples all pass.

## Known bottlenecks for the later hillclimber

Do not treat these as fixed. They are the production behavior this battery measures.

- `packages/agent/src/byok-model-provider.ts` `chatBody` hardcodes `max_tokens: 4096` and omits `reasoning_effort` for every model except the `mistral-large-4` branch, which sets `max_tokens: 32768` and `reasoning_effort: "high"`. A `finish_reason` of `length` is not in the chat response schema, so the provider throws `ProviderInvocationError` (`invalid-response`) before the harness can see the raw envelope. This battery classifies that throw as L0-transport. No hidden retry.
- `packages/agent/src/evidence-triage-workflow.ts` `parseModelOutput` uses raw `JSON.parse(outputText)` and does not apply the bounded `{...}` extraction used by the PRR and investigation-planner parsers. A fenced or prefixed JSON object is an L1-format failure here.
- The v1 specialists in `packages/agent/src/production-specialist-prompts.ts` still lack one explicit field, enum, and ref schema. The cited-rule renderer emits `ruleRef`, `label`, and `citation` only, so a `marker` property on a cited rule is not rendered. This battery puts the jurisdiction marker in the rendered `label` and advisory summary so the copy task is possible. That is a measurement note, not a prompt change.

Verified payload sections do not contain the winning cost code, the harness sentinel, or an ISO date that the timeline narrative only states in prose. Expected judgments stay in the case `expect` object and the scorer.
