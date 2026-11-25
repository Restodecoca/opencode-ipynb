# Assurance and formal models

This document records what the TLA+ models and Lean proofs cover, and what they
do **not** prove. They are abstractions, not a mechanical equivalence proof for
the TypeScript and Python implementations.

## Write path

- `NotebookWriteLock` models in-process serialization and an external writer.
- `NotebookExecutionSave` models save, abort, external writes, no-op saves, and
  the recheck before rename.
- The models assume that the final recheck, write, and rename form one atomic
  step. The production code performs several filesystem operations around that
  step, so the model is stronger than the implementation in this respect.
- A process crash after rename but before directory `fsync` is outside the
  models. The implementation records a warning when that `fsync` fails; the
  model does not claim durability after crash.

## Kernel protocol

- `KernelProtocol` models request identity, abort isolation, kernel death
  recovery, queued shutdown, and request settlement.
- ZMQ sockets, subprocess groups, nbclient internals, output memory growth, and
  real timing are outside the model.
- The model does not prove that every process descendant is killed, nor that
  the Python helper always cancels every timer.

## Pure properties

- `SourceLines` and `FormatSource` prove source splitting round-trips.
- `NotebookDefaults` proves default insertion behavior and idempotence.
- `InsertSorted` models UTF-16 unit ordering and proves a comparator bridge for
  the modeled key order; it does not mechanically verify every `Object.keys`
  ordering in JavaScript.
- `ApplyEdits` proves ordering, permutation, and totality for sorted edits
  without overlap; it does not prove rejection of every arbitrary overlapping
  edit list after JavaScript sorting.
- `MarkdownSafe` proves the length bound, hint survival conditions, fence
  closure bounds, and that every `Char` in a prefix is a valid Unicode scalar
  value. It does not model raw UTF-16 code units, so unpaired surrogates and
  full CommonMark parsing remain outside this proof.

## Reclassified assurance limitations (P3)

These were originally tracked as open proof gaps. They are now explicitly
reclassified as bounded P3 limitations with executable behavior tests; the
repository does **not** claim a complete formal proof for them.

- **F49 — raw UTF-16 pairing and full fence balancing.** `MarkdownSafe` proves
  the length bound, fence closure bounds, and scalar-value prefixes. It does not
  model raw UTF-16 code units or a full CommonMark parser. JavaScript tests cover
  truncation across surrogate boundaries and assert `isWellFormed()` for
  `truncateMarkdown` and `boundJsonValue`.
- **F50 — complete `Object.keys` bridge.** `InsertSorted` models UTF-16 unit
  ordering and a comparator bridge, but does not mechanically verify V8's
  `Object.keys` implementation. `notebook-layout` covers astral key ordering in
  the write path.
- **F51 — arbitrary overlapping edit lists.** `ApplyEdits` proves ordering,
  permutation, and totality for sorted non-overlapping edits.
  `json-patch-edits` additionally covers arbitrary unsorted overlapping lists and
  asserts rejection.

## What remains empirical

The following are tested by harnesses, integration tests, CI, or configuration
inspection rather than by Lean/TLA+:

- host permission prompts and OpenCode session lifecycle;
- Windows junction/symlink races and macOS filesystem spelling;
- real nbclient/Jupyter kernel behavior and process cleanup after `setsid`;
- memory exhaustion at the 50 MiB notebook limit;
- npm tarball installation and import resolution;
- GitHub branch protection, Dependabot, and release-gate checks.
