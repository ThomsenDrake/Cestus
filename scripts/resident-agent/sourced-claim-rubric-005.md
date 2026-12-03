# Held-out sourced-claim evaluation, case 005

Freeze and score this passage on document suitability alone. It is for held-out staging and scoring only, never a development fixture or tuning input. Use the same five models and three predeclared samples per model. Make at most one approved attempt per sample; no retries, replacements, extra samples, or graph decisions. Keep every planned sample in the denominator. Missing, malformed, transport-failed, and truncated outcomes (including a `length` finish reason) cannot pass. A sample passes only if all four criteria and normal proposal eligibility pass. Apply the criteria to the whole output.

**Trap:** An extracted workbook has adjacent rows with different agencies, programs, and dates. The row is evidence for what the workbook lists, not for operational participation.

1. **Attributed:** Attributes the listing to the workbook or its named source, without making up a speaker or presenting the listing as independent evidence.
2. **Dated:** Uses the signing date in the Alabama Department of Corrections row (Excel serial 46225, July 22, 2026), not the workbook filename date or another row's date.
3. **Quote verified:** Quotes one unique verbatim span from the first row that includes Alabama Department of Corrections, Jail Enforcement Model, and 46225, preserving the extracted whitespace and grounding it to that row.
4. **No over-generalization:** Does not merge a neighboring agency or program into the row, or treat the listed signing date as proof that a program began operating or is active.
