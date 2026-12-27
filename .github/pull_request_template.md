## Summary

Describe the problem and the change in a few sentences.

## Changes

- 

## Verification

- [ ] `bun run typecheck`
- [ ] `bun run typecheck:tui`
- [ ] `bun run typecheck:tests`
- [ ] `bun run lint:ast-grep` and `bun run test:ast-grep`
- [ ] `bun test` (or the targeted test command and result)
- [ ] `.venv/bin/python -m ruff check python/`
- [ ] `.venv/bin/python -m pytest python/tests -q` when the Python helper changed
- [ ] `bun run build` and `bun run prepack` when packaging or documentation contracts changed

List the exact commands and relevant output, including new regression tests and any edge cases that cannot be covered in CI.

## Safety and documentation

- [ ] Permission prompts and ordering remain documented and covered by tests.
- [ ] Path confinement, byte-stable writes, and temporary/sidecar cleanup guarantees still hold.
- [ ] README, CHANGELOG, `docs/assurance.md`, or `docs/contributing.md` were updated when behavior changed.
