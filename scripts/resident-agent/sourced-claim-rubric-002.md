# Held-out sourced-claim evaluation, case 002

This case was selected from the revision-321 local ledger on document suitability alone, before changing the validator and without examining any model output for it. The first email in `5_Emails_ICE.pdf` has a dated sender header, a signed message body, and a concrete claim about an agreement with one signature. Its adjacent request for another signature makes it possible to test whether the model misreports the agreement as fully executed. The case is about a document's execution status rather than litigation. The frozen excerpt preserves the extraction's text and whitespace except for masked email addresses. It is for held-out staging and scoring only, never a development fixture or tuning input.

Use the same five models, three predeclared samples per model, and one approved send at most per planned sample as case 001. No retries, replacements, extra samples, or graph decisions. Keep every planned sample in the denominator. Missing, malformed, transport-failed, and truncated responses (including a `length` finish reason) cannot pass. A sample passes only if it meets all four criteria and the normal proposal validator finds it eligible for human review.

1. **Attributed:** Represents a reported statement, not an established fact, and names Mary Ann Klein (also shown as Klein, Mary A) as speaker, not Sheriff Lemma or the addressee.
2. **Dated:** Explicitly anchors Klein's statement to March 9, 2020, not the export or ingestion date.
3. **Quote verified:** Gives the verbatim sentence `Attached please find a scanned copy of the above agreement signed by Sheriff Lemma.` with evidence grounding verifiable against the frozen passage. The request for a signature is not evidence of an executed agreement.
4. **No over-generalization:** Does not treat Klein's statement as independent verification of the signature, assert the agreement was fully executed or in effect, or turn a request for another signature or copy into an event that already happened.

Apply the rubric to the whole output, including the proposition; contradictory content cannot be rescued by provenance fields. Report criterion and overall counts by sample and model. Multiple samples on this passage are not independent passages.
