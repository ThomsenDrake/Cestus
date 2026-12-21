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

Decided by Drake on 2026-12-21. Cloud models are treated as zero-data-retention
and as secure as local models for model inputs. This covers the investigation
planner, PRR advice, evidence triage, and the sourced model turns of timeline
and contradiction runs.

- Specialist model inputs include all selected evidence, cloud or local,
  including evidence not yet human-reviewed and evidence marked
  redaction-required.
- Specialist model inputs never include tombstoned or quarantined evidence,
  evidence tagged `credential_risk`, or credential-shaped text. Such evidence
  is dropped, or its source text is replaced with a withheld marker, and the
  run carries on. The secret scan stays on every rendered production prompt.
- Cloud planner and PRR advice sends need no per-send human approval. This
  standing decision is the authorization for those sends. Each send is first
  recorded in the append-only ledger (`agent.model-invocation.requested`:
  provider, model, run, exact-byte hash of the prompt artifact and of each
  context pack, time). If the record cannot be written, nothing is sent.
- Evidence triage has no cloud send path; its remote mode only records a
  pending request.
- Sourced turns of timeline and contradiction runs need no per-send human
  approval. Each turn is sealed as an exact packet, then authorized by an
  `agent.tool.policy-authorized.v1` event recorded by the resident agent, never
  a human. It binds the request, its preview hash, the sha256 of the sealed
  packet bytes, the operator who started the run, and this decision. Before the
  provider call, `agent.model-invocation.requested` records provider, model,
  run, time, and the sha256 of the turn's messages and tools as sealed. The
  provider HTTP request body itself is not hashed. If either record cannot be
  written, nothing is sent. Selected evidence that is tombstoned, quarantined,
  or tagged `credential_risk` is dropped from the turn; if none is left, the run
  is refused before anything is recorded. Credential-shaped text in a turn
  still refuses the run.
- Sourced-turn approval requests that were already pending before this change
  are not authorized by policy. They still need the operator's approval of the
  exact preview, and a stale or mismatched approval fails closed.
- Graph review of a sourced turn's proposed assertion still needs the
  operator's human approval before anything is accepted into the ontology.
- This covers model inputs only. Every output, export, and publication gate
  below and in the product code is unchanged.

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
