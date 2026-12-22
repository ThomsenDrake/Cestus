# Cestus Agent Contract

Repository instructions and product-safety requirements govern every change in
this repository.

## Authority

Read only the context needed for the current task, in this order:

1. this contract and any narrower `AGENTS.md`;
2. `SECURITY.md` for product-safety invariants;
3. the concrete user request or accepted plan;
4. relevant product-requirement sources and implementation code.

Documents under `docs/agentic/specifications/` preserve product requirements and
historical decisions. They are not workflow authority and do not authorize work
by themselves.

## Repository Conventions

- Preserve user-owned work and use task-scoped branches or isolated worktrees.
- Never push, publish, merge, or perform another external action unless the user
  authorized it.
- Do not introduce a repository-specific scheduler, registry, lifecycle, role
  router, or parallel development methodology.
- For behavior changes, establish failing or characterization evidence before
  changing implementation when practical. Documentation and configuration work
  uses focused validation.
- Run targeted checks while working and `npm run verify` before delivery.
- Keep Git history as execution state.
- Preserve all invariants in `SECURITY.md`; development coordination never
  becomes product-ledger data.
