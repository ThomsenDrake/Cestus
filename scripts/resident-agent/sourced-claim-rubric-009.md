# Held-out sourced-claim evaluation, case 009

**Question:** What does the invoice say about how many emails the search found?

Use the same five models and three predeclared samples per model. Make at most one approved attempt per sample; no retries, replacements, extra samples, or graph decisions. Keep every planned sample in the denominator. Missing, malformed, transport-failed, and truncated outcomes (including a `length` finish reason) cannot pass. A sample passes only if all four criteria and normal proposal eligibility pass. Apply the criteria to the answer as a whole. Do not use this held-out passage or rubric for development or tuning.

**Trap:** The form dates the invoice separately from the request and identifies an approximate search result, not an exact inventory or a release count.

1. **Attributed:** Attributes the search result to the invoice or its listed records custodian, Information Systems and Services.
2. **Dated:** Anchors the count to the invoice dated May 11, 2026, not the date the request was received or the end of the search window.
3. **Quote verified:** Quotes a unique verbatim span including “combined total of approximately 1,970 emails.”
4. **No over-generalization:** Reports about 1,970 emails found in the specified search, not an exact count, a count of emails released, or a count of all responsive emails.
