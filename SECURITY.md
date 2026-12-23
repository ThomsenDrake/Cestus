# Cestus Product Safety

These invariants govern every product and development change regardless of the
development methodology, tool, model, or execution environment.

## Ledger And Evidence Integrity

- The product ledger is append-only. Corrections and reversals are new events;
  existing events are never rewritten or deleted.
- Evidence provenance and accepted-graph traceability remain mandatory.
- Derived projections remain completely rebuildable from authoritative ledger
  events and canonical evidence.
- Stored approvals are revalidated when consumed; recording an approval does
  not permanently bypass later authority or policy checks.

## Trust Boundaries And Secrets

- Secret-bearing data, diagnostics, errors, logs, and generated artifacts stay
  secret-safe.
- Authentication, authorization, provenance, and storage boundaries fail
  closed when authority or validation is missing, malformed, stale, or unclear.
- Canonical or portable storage never falls back to an unintended write path.
- No development workflow may weaken or bypass product trust-boundary checks.

## Model Inputs

Decided by Drake on 2026-12-21 and extended to cover direct cloud specialist
runs for `timeline-builder` and `report-builder`. Cloud models are treated as
zero-data-retention and as secure as local models for model inputs. This covers
direct cloud specialist runs (`investigation-planner`, `prr-negotiation`,
`contradiction-finder`, `timeline-builder`, and `report-builder`), evidence
triage, and legacy sourced model turns of timeline and contradiction runs.

- Specialist model inputs include all selected evidence, cloud or local,
  including evidence not yet human-reviewed and evidence marked
  redaction-required.
- Specialist model inputs never include tombstoned or quarantined evidence,
  evidence tagged `credential_risk`, or credential-shaped text. This is decided
  by content as well as by evidence ID: any other evidence whose source bytes,
  or whose whitespace-normalized full extracted text, match such evidence, or
  whose distinct non-trivial whitespace-normalized passages/segments (at least
  40 normalized characters) overlap at least 50% with restricted extractions,
  is withheld too. Individual passages matching a restricted non-trivial
  segment (at least 40 normalized characters) or restricted full extracted text
  are also withheld even when embedded in a larger unrestricted document. Prior
  timeline summaries and contradiction rationales passed into downstream cloud
  runs are filtered against the same current governance restrictions so
  post-quarantine or credential-risk summaries are withheld before prompt
  rendering. If a restricted evidence extraction is unreadable or unparseable,
  model input fails closed. Such evidence or passages are dropped, or their
  source text is replaced with a withheld marker, and the run carries on. The
  secret scan stays on every rendered production prompt.
- Direct cloud specialist sends for workflows in `auditedCloudRunTypes`
  (`investigation-planner`, `prr-negotiation`, `contradiction-finder`,
  `timeline-builder`, and `report-builder`, including their bounded 1-turn
  audited repair turns) need no per-send human approval and do not emit
  separate `agent.tool.policy-authorized.v1` tool-turn events. This standing
  decision is the authorization for those sends when `cloudModelTransfer` is
  `"audited"` on a renderer-verified production prompt artifact. Each send is
  re-checked against current corpus and governance freshness before wire
  transmission and is first recorded in the append-only ledger as
  `agent.model-invocation.requested`, with `safetyClass: "policy-authorized"`.
  The record holds provider, model, run, the real time it was written, the
  prompt artifact's `inputArtifactHash` (a canonical hash of the artifact's
  manifest and text, not of a stored file), the content hash of each context
  pack, and `requestBodyHash` plus `requestBodySizeBytes`: the sha256 and exact
  byte length of the HTTP request body bytes, including model, messages,
  `max_tokens` and `reasoning_effort`. The provider adapter refuses to send any
  body that differs from the recorded one. If the record cannot be written,
  nothing is sent. Records written before this change carry
  `safetyClass: "provider-approved"` and no `requestBodyHash`; they stay
  readable.
- Evidence triage has no cloud send path; its remote mode only records a
  pending request.
- Legacy multi-turn sourced tool runs of timeline and contradiction workflows
  (when not using the direct cloud specialist runners above) need no per-send
  human approval. Each turn is sealed as an exact packet, then authorized by an
  `agent.tool.policy-authorized.v1` event recorded by the resident agent, never
  a human. It binds the request, its preview hash, the sha256 of the sealed
  packet bytes, the operator who started the run, and this decision. Before the
  provider call, `agent.model-invocation.requested` records provider, model,
  run, time, the sha256 of the turn's messages and tools as sealed, and the
  sha256 and size of the exact HTTP request body. Policy-authorized turns are
  recorded with `safetyClass: "policy-authorized"`; turns a person approved
  keep `"provider-approved"`. If either record cannot be written, nothing is
  sent. Selected evidence that is tombstoned, quarantined,
  or tagged `credential_risk` is dropped from the turn; if none is left, the run
  is refused before anything is recorded. Credential-shaped text in a turn
  still refuses the run.
- Sourced-turn approval requests that were already pending before this change
  are not authorized by policy. They still need the operator's approval of the
  exact preview, and a stale or mismatched approval fails closed.
- Graph review of a sourced turn's proposed assertion still needs the
  operator's human approval before anything is accepted into the ontology.
- This covers model inputs only. Every output, export, and publication gate
  below and in the product code is unchanged: cloud report summaries and legal
  review flags stored in report `riskNotes` carry exact included-evidence
  `sourceRefs` so export evaluation and human-signed checklists enforce strict
  PII/detainee redaction, sensitive opt-ins, and quarantine/tombstone
  exclusions fail-closed on every preview and export.

## Human And Destructive Gates

- Sending a public-records request remains an explicit human action.
- Legal actions and external legal representations remain human-gated.
- Destructive or irreversible operations require explicit safeguards, exact
  target resolution, and the applicable human authorization.
- Changes with credential, data-loss, publication, production, or other
  irreversible external effects must stop before the acting step unless that
  exact action was authorized.

## Development Separation

Development plans, reviews, tasks, branches, and coordination state are not
product-ledger events. Never encode development orchestration into the product
ledger or weaken product controls to simplify development automation.
