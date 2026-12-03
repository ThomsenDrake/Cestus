# Held-out sourced-claim battery

Stage the whitespace evaluation (cases 014–018) with:

```sh
npx tsx scripts/resident-agent/stage-sourced-claim-battery.ts NEW_OUTPUT_DIRECTORY 3 whitespace-set
```

The manifest records a default pause of 30 seconds after each completed attempt
before the next serial send. Pacing is applied only by the approved sender; it
does not change the request bytes or authorize a transfer. This set's rubrics
treat whitespace runs as equal but still require exact non-whitespace characters.

Verify the manifest and exact wire bodies without sending:

```sh
npx tsx scripts/resident-agent/send-sourced-claim-battery.ts STAGED_DIRECTORY MANIFEST_SHA256 --verify-only
```

Only after explicit approval of that manifest fingerprint, the sender accepts
`--send NEW_RESULTS_DIRECTORY [DELAY_MS]` instead of `--verify-only`. A delay
override can increase the staged default, not lower it. The sender saves each
attempt and raw response (when available); it does not retry or decide any graph action.

Stage the question-led five-case set locally without sending:

```sh
npx tsx scripts/resident-agent/stage-sourced-claim-battery.ts NEW_OUTPUT_DIRECTORY 3 question-set
```

The `question-set` selector stages cases 009 through 013 with three planned
samples per model (75 requests). Each case's frozen question is included in
the request data and in the manifest. The original `set` selector still
stages cases 003, 004, 005, 007, and 008 without a question. Select a single
case with `001` through `005` or `007` through `018`. Review the staged
manifest and wire bodies before requesting approval to send; staging grants no
transfer or graph approval. Do not use these passages or rubrics for tuning.

Case 006 is **withdrawn**. Its fixture and rubric are unchanged, but the
credential gate falsely flags “authorization for staff”; nothing was sent.
The original set manifest records the withdrawal separately from the planned samples.
Replacement case 008 uses an unmodified excerpt from a different section of the
same agenda item: the purpose section identifies a planned termination notice
and the prerequisite for sending it, and the footer dates the printed copy.
It was chosen without model outputs and its exact packet passes the unchanged
credential gate.

After an approved evaluation, save the raw responses separately and record one
score per attempted case/model/sample. Score the whole output against that
case's frozen rubric (the manifest fingerprints it), using the normal offline
proposal validation result for `reviewEligible`. Do not repair failed responses
or replace attempts. For example, a score file has this shape (substitute the
manifest's actual SHA-256 and its planned identifiers):

```json
{
  "manifestSha256": "<64 lowercase hex characters>",
  "outcomes": [
    {
      "caseId": "<case ID>",
      "model": "<model ID>",
      "sample": 1,
      "status": "completed",
      "reviewEligible": true,
      "criteria": {
        "attributed": true,
        "dated": true,
        "quoteVerified": true,
        "noOverGeneralization": false
      },
      "notes": "The proposition treats the source's estimate as completed work."
    }
  ]
}
```

For a failed HTTP/transport attempt, unusable response, or length finish, use
`http-error`, `parse-error`, or `truncated`, respectively, and omit `criteria`
and `reviewEligible`. For a readable but validator-rejected response, use
`completed` and `reviewEligible: false`; criterion scores still describe the
output, but it cannot pass. An absent score is counted as missing, not excluded.

```sh
npx tsx scripts/resident-agent/score-sourced-claim-battery.ts MANIFEST.json SCORES.json
```

The rollup does not grade raw claims. It checks the score file against the exact
manifest and reports the all-criteria-and-eligible pass rate and criterion counts
overall, per model, and per case, using all planned samples as denominators.
Repeated samples are not independent passages.
