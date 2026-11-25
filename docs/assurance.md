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
- Reads and writes refuse a target with `nlink > 1`, so a hard link placed
  inside the worktree cannot alias an outside inode.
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
  comparator; `JsObjectKeys` adds the non-index `Object.keys` model bridge.
- `ApplyEdits` proves ordering, permutation, and totality for sorted edits
  without overlap, and `applyEdits_sortEdits_accepts_iff` proves that arbitrary
  lists are accepted exactly when they have no overlap.
- `MarkdownSafe` proves the truncation length bound, hint survival conditions,
  and a fence-closure length bound; `Utf16` and `Fence` add the raw-unit
  trimming and scanner-closure proofs. A full CommonMark parser is still
  outside the model.

## Formal closures (F49-F51)

- **F49 — UTF-16 and fence closure.** `Utf16` models raw 16-bit code units and
  proves `trimTrailingHigh_last_not_high`: after trimming trailing high units,
  the last unit is not a high surrogate, plus the length bound
  `trimTrailingHigh_length_le`. `Fence` models a line fence scanner and proves
  `scanFence_append_closing`: appending the closing line for the open fence
  makes the scanner return no open fence. The model removes all trailing high
  units; the TypeScript removes the single high unit that a prefix cut can
  produce. A full CommonMark parser and the V8/Temporal UTF-16 implementation
  remain outside the model; the executable tests cover `toWellFormed`, lone
  surrogates, and the real truncator.
- **F50 — Object.keys bridge.** `JsObjectKeys` models ordinary own key order:
  integer-like keys are filtered first and sorted by `indexValue`, then
  non-index string keys follow in creation order (`objectKeys_spec`), with
  `objectKeys_indices_sorted` proving the index block is ordered. For the
  non-index block, `objectKeys_insertSorted_sorted` proves that inserting a key
  with the UTF-16 comparator yields a key list sorted by UTF-16 units, and
  `objectKeys_eq_creationOrder_of_no_index` is the spec bridge. The
  classification and numeric value of a key are parameters of the model; V8's
  binary is not verified. Executable tests pin integer-like and astral key
  behavior, including an actual `writeAtomic` round-trip.
- **F51 — arbitrary overlapping edits.** `ApplyEdits` proves
  `applyEdits_sortEdits_accepts_iff`: for edits with valid ranges, the sorted
  application returns `some` **iff** the original list has no overlap. The
  proof covers arbitrary order and overlap through
  `chainedFrom_false_of_not_noOverlap` and
  `applyEditsFrom_none_of_not_chained`. `applyEditsChecked_invalid` and
  `applyEditsChecked_sortEdits_accepts_iff` add the production guard for
  `start > stop`; the randomized JS test remains as an executable cross-check.

## Additional hardening and cross-checks

- Hard-link reads and writes: targets with `nlink > 1` are refused; tests cover
  the reader, the export writer, and the notebook writer.
- Linux export, notebook, and sidecar writes: temp creation and rename go
  through a directory fd, so a parent swap after the last path check cannot
  redirect the write.
- 50 MiB read guard: a sparse oversized notebook is rejected from `stat` in
  under 2 s without reading its body; a file that grows between `stat` and the
  bounded read is rejected instead of truncated.
- F49/F50/F51 also have executable cross-checks: astral write round-trip,
  randomized overlap rejection, and lone-surrogate normalization.

## What remains empirical

The following are tested by harnesses, integration tests, CI, or configuration
inspection rather than by Lean/TLA+:

- host permission prompts and OpenCode session lifecycle;
- Windows junction/symlink races and macOS filesystem spelling;
- real nbclient/Jupyter kernel behavior and process cleanup after `setsid`;
- `ipynb_lsp` diagnostics when pyright is absent, times out, or returns output
  the wrapper cannot parse (reported as skipped, never as clean);
- memory exhaustion at the 50 MiB notebook limit: the read path rejects an
  oversized file from `stat` in under 2 s without allocating its body, and the
  sidecar path uses a bounded read; adversarial allocation after the guard is
  not a CI test.
- npm tarball installation and import resolution; the smoke checks file
  presence and runtime imports, not a TypeScript consumer compile.
- GitHub branch protection, Dependabot, and release-gate checks; the gate reads
  check runs at publish time, so a tag push can race in-progress checks and
  fails closed.
- V8/Temporal binary behavior is checked differentially against the installed
  Node/V8 and Bun engines for `Object.keys` (integer-like and astral keys) and
  `toWellFormed`/`JSON.stringify`; this is conformance evidence, not a formal
  model of the engines.
- Attachment expansion uses `markdown-it` in CommonMark mode to classify
  fences, indented code blocks, and HTML blocks, and is differentially checked
  against `markdown-it-py` for the image constructs in the corpus, including
  list/blockquote nesting, code spans, HTML images and HTML blocks, multiline
  alt text, reference-style images (full/collapsed/shortcut), and ordered-list
  continuations. Inline attachment recognition remains a bounded scanner, not a
  formal parser proof.
- The Lean gate rejects `sorry`, `admit`, `native_decide`, `unsafe`, and new
  `axiom` declarations by source scan; it is not a kernel-level proof audit.
- Write confinement revalidates the parent and temp realpaths immediately before
  `rename`. Linux uses `/proc/self/fd`; macOS attempts `/dev/fd` and falls back
  when the probe fails; Windows has no directory-fd path and relies on
  revalidation plus a post-rename `dev`/`ino` check. Without a native
  `renameat`, the last-instruction window remains on platforms where the probe
  fails.
- Reads and writes refuse any target with `nlink > 1`, so a hard link already
  placed inside the worktree cannot alias an outside inode. Link creation by a
  concurrent process after the check remains outside the atomic-replace threat
  model.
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
