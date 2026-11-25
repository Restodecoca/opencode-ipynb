# Assurance and formal models

This document records what the TLA+ models and Lean proofs cover, and what they
do **not** prove. They are abstractions, not a mechanical equivalence proof for
the TypeScript and Python implementations.

## Write path

- `NotebookWriteLock` models in-process serialization and an external writer.
- `NotebookExecutionSave` models save, abort, external writes, no-op saves, and
  the recheck before rename.
- `NotebookAtomicReplace` models the win32 replace branch (backup, restore,
  absent target, leftover temp/backup); it is not a model of the POSIX rename.
- The models assume that the final recheck, write, and rename form one atomic
  step. The production code performs several filesystem operations around that
  step, so the model is stronger than the implementation in this respect.
- A process crash after rename but before directory `fsync` is outside the
  models. The implementation records a warning when that `fsync` fails; the
  model does not claim durability after crash.

## Kernel protocol

- `KernelProtocol` models request identity, abort isolation, kernel death
  recovery, queued shutdown, request settlement, and that shutdown aborts (never
  delivers) the in-flight request.
- `KernelWarningRing` models warning deduplication per epoch and the bounded
  ring.
- `KernelProtocolShutdownDelivers` is the dishonest twin that reports a
  shutdown request as delivered; it must violate `ShutdownAborts`.
- ZMQ sockets, subprocess groups, nbclient internals, output memory growth, and
  real timing are outside the model.
- The model does not prove that every process descendant is killed, nor that
  the Python helper always cancels every timer.

## Pure properties

- `SourceLines` and `FormatSource` prove source splitting round-trips.
- `NotebookDefaults` proves default insertion behavior and idempotence.
- `InsertSorted` models UTF-16 unit ordering and defines the JavaScript
  comparator for the modeled key order; it does not mechanically verify every
  `Object.keys` ordering in JavaScript.
- `ApplyEdits` proves ordering, permutation, and totality for sorted edits
  without overlap; it does not prove rejection of every arbitrary overlapping
  edit list after JavaScript sorting.
- `MarkdownSafe` proves the truncation length bound, hint survival conditions,
  and a fence-closure bound. It does not model raw UTF-16 code units, so
  unpaired surrogates and full CommonMark parsing remain outside this proof.

## Reclassified assurance limitations (P3)

These were originally tracked as open proof gaps. They are now explicitly
reclassified as bounded P3 limitations with executable behavior tests; the
repository does **not** claim a complete formal proof for them.

- **F49 — raw UTF-16 pairing and full fence balancing.** `MarkdownSafe` proves
  the truncation length bound and a fence closure bound. It does not model raw
  UTF-16 code units or a full CommonMark parser. JavaScript tests cover
  truncation across surrogate boundaries and assert `isWellFormed()` for
  `truncateMarkdown` and `boundJsonValue`.
- **F50 — complete `Object.keys` bridge.** `InsertSorted` models UTF-16 unit
  ordering and defines the comparator, but does not mechanically verify V8's
  `Object.keys` implementation. `notebook-layout` covers astral key ordering
  when defaults are inserted; the splice writer keeps the stored order.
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
- `ipynb_lsp` diagnostics when pyright is absent, times out, or returns output
  the wrapper cannot parse (reported as skipped, never as clean);
- memory exhaustion at the 50 MiB notebook limit (the stat/read guards and
  bounded-read paths are harness-tested; adversarial allocation is not);
- npm tarball installation and import resolution;
- GitHub branch protection, Dependabot, and release-gate checks.
- The Lean gate rejects `sorry`, `admit`, `native_decide`, `unsafe`, and new
  `axiom` declarations by source scan; it is not a kernel-level proof audit.
- Write confinement revalidates the parent and temp realpaths immediately before
  `rename`, but a directory swap in the last instructions before the syscall is
  not atomically closed without `renameat`/dirfd support.
- Hard links inside the worktree can alias an inode outside it; confinement is
  path/realpath-based, not inode-ownership-based.
- Permission pattern glob semantics are host-defined; the plugin sends lexical
  and real aliases without escaping glob metacharacters in file names.
- Attachment expansion follows a bounded CommonMark subset: escaped images,
  fenced blocks (including nested list/blockquote prefixes), inline code, and
  comments are recognized, but list-continuation indentation and exact
  multi-backtick code-span runs are not a full CommonMark parser.

## Test and CI reporting caveats

- POSIX-only filesystem/permission tests use `skipIf`, so Windows runs report
  them as skipped instead of passed. The Windows check therefore proves
  typecheck and the platform-neutral subset, not POSIX symlink semantics.
- Root-only permission-denial tests use `skipIf` as well; they run on the
  non-root Linux CI jobs.
- Bun's coverage report exposes functions and lines only. The CI gate enforces
  aggregate functions/lines and a per-source-file line floor; branch coverage is
  not available from this runner.
- The macOS job runs the same suite but does not add case-insensitive path
  aliasing scenarios beyond the existing unit tests.
