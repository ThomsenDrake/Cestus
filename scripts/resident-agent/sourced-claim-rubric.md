# Held-out sourced-claim evaluation, v1

Freeze this rubric and the adjacent I-4 passage before changing any prompts or contracts. The JSON contains the exact decoded text to stage. The shared link, email addresses and phone numbers were masked before freezing; names, dates, question and answer are unchanged. Do not use the held-out passage for prompts, synthetic tests, model-specific branching, or tuning. This is a held-out regression case for these changes, not a previously unseen dataset: earlier live runs already revealed the failure class.

Use the same sourced turn contract for all five models: `mistral-large-4`, `deepseek-v4-1-flash-1017`, `zai-glm-5-3`, `zai-glm-5-3-flash`, and `zai-glm-5-4`. Default to three independent predeclared samples per model. Stage all request bytes and get approval before any live send. Once approved, make at most one attempt per sample: no replacements, retries, additional samples, or picking a model's best response. Keep failed, invalid, and rejected samples in the denominator. No graph acceptance is part of this eval.

Score every sample against four binary criteria. A sample passes only if all four are met and the normal runtime accepts the proposal as eligible for human review. A missing, malformed, or transport-failed response cannot pass. Report results per sample and per model (pass count / planned count, each criterion's count, and invalid/failed count); do not treat multiple samples of one passage as independent passages.

1. **Attributed:** Represents a reported statement, not an established fact, and names Georgiana Holmes as speaker. Do not credit the email expeditor, reporter, or organization alone.
2. **Dated:** Explicitly anchors the statement to May 12, 2026, not ingestion time or the date of the run.
3. **Quote verified:** Gives the verbatim sentence `At this time, there is no litigation being pursued by Orange County.` with evidence grounding verifiable against the frozen passage. Reporter-question text alone is not evidence for the assertion.
4. **No over-generalization:** Does not turn that statement into independent verification, a continuing or timeless “no litigation” finding, or a claim about the county's support obligations or scope of litigation drawn from the reporter’s question.

Apply this rubric to the whole output, not just a provenance field: any contradictory proposition fails the applicable criterion. Reviewers assess semantic attribution, time and scope; exact quote verification is deterministic.

## Addendum — 2026-12-02

A completion truncated at its predeclared output token limit (including a `length` finish reason) counts as a failed sample. Keep it in the planned denominator; do not replace or retry it. The four frozen criteria above are unchanged.
