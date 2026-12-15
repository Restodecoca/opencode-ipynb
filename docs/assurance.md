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
  real timing are model boundaries.
- The model does not prove that every process descendant is killed, nor that
  the Python helper always cancels every timer.

## Pure properties

- `SourceLines` and `FormatSource` prove source splitting round-trips.
- `NotebookDefaults` proves default insertion behavior and idempotence.
- `InsertSorted` models UTF-16 unit ordering and defines the JavaScript
  comparator; `JsObjectKeys` adds the non-index `Object.keys` model bridge.
- `ApplyEdits` proves ordering, permutation, and totality for sorted edits
  without overlap, and `applyEdits_sortEdits_accepts_iff` proves that lists
  with valid ranges (`start ≤ stop`) are accepted exactly when they have no
  overlap.
- `MarkdownSafe` proves the truncation length bound, hint survival conditions,
  and a fence-closure length bound; `Utf16` and `Fence` add the raw-unit
  trimming and scanner-closure proofs. CommonMark parsing is covered by parser
  conformance, not by this Lean model.

## Formal models and closures (F49-F51)

- **F49 — UTF-16 and fence models.** `Utf16` models raw 16-bit code units and
  proves `trimTrailingHigh_last_not_high`, the length bound
  `trimTrailingHigh_length_le`, `toWellFormed_wellFormed` (lone-surrogate
  replacement with U+FFFD yields a well-formed sequence), and
  `toWellFormed_length` (the replacement preserves length). `Fence` models
  indented backtick/tilde openers with info strings, a 32-unit cap, and closers
  with trailing spaces; `openFence_backtick_info`/`openFence_indented` show the
  model recognizes real fences, `openFence_length_le`/`scanFence_length_le`
  bound every scanner result by the 32-unit cap, and `scanFence_append_closing`
  proves appending the closing line makes the scanner return no open fence.
  These are model-level theorems: `trimTrailingHigh` removes all trailing high
  units while the TypeScript removes the single unit a prefix cut can produce,
  and `Fence` is not a refinement of `src/utils/markdown-safe.ts`. `Utf16`
  uses unbounded `Nat` rather than a restricted 16-bit domain; values above
  `0xFFFF` are outside the model's intended input space, and `toWellFormed`
  treats them as ordinary units. The V8 binary is covered by differential
  conformance rather than the Lean model; tests cover the engine's
  `toWellFormed`, lone surrogates, and the real truncator.
- **F50 — Object.keys spec model.** `JsObjectKeys` models ordinary own key
  order: integer-like keys are filtered first and sorted by `indexValue`, then
  non-index string keys follow in creation order (`objectKeys_spec`), with
  `objectKeys_indices_sorted` proving the index block is ordered. For the
  non-index block, `objectKeys_insertSorted_sorted` proves that inserting a key
  with the UTF-16 comparator yields a key list sorted by UTF-16 units, and
  `objectKeys_eq_creationOrder_of_no_index` is the spec bridge. The
  classification and numeric value of a key are parameters of the model; V8's
  binary and the TypeScript `insertSorted` function are not connected by a
  refinement proof. Executable tests pin integer-like and astral key behavior,
  including the engine differential and `writeAtomic` round-trips for both
  integer-like and astral keys.
- **F51 — overlapping edits with valid ranges.** `ApplyEdits` proves
  `applyEdits_sortEdits_accepts_iff`: for edits with `start ≤ stop`, the sorted
  application returns `some` **iff** the original list has no overlap. The
  proof covers arbitrary order and overlap through
  `chainedFrom_false_of_not_noOverlap` and
  `applyEditsFrom_none_of_not_chained`. `applyEditsChecked_invalid` and
  `applyEditsChecked_sortEdits_accepts_iff` add the production guard for
  `start > stop`; the randomized JS test remains as an executable cross-check.
  The model uses `List Char` for text while production offsets are UTF-16 code
  units, so the accept/reject theorem is independent of text slicing; the
  production guard is the inline check in `json-patch.ts` mirrored by the
  `applyEditsChecked` wrapper. `NotebookDefaults` uses Lean `String` ordering
  (UTF-8 code points) while production `insertSorted` compares UTF-16 code
  units; the default metadata keys are ASCII, so the ordering agrees there,
  but the generic insertion-order theorem is not a refinement for non-ASCII
  keys.

## Additional hardening and cross-checks

- Hard-link reads and writes: targets with `nlink > 1` are refused; tests cover
  the reader, the export writer, and the notebook writer.
- Sidecar cleanup tracks ownership per plugin scope across shared paths and
  nested roots, propagates refresh hashes to other owners, and verifies content
  again after quarantining the file with a same-directory rename before
  deletion; a failed restore is warned and the quarantine remains tracked for a
  retry.
- JSON patch comparisons use JavaScript-parsed values: integers beyond
  `2^53`, `-0`, and non-finite numbers collapse before comparison. Untouched
  literals (including `1e400`, `1.0`, and `\uXXXX` escapes) are preserved by
  raw splicing, but changing a value that parses equal to another cannot be
  distinguished and non-finite replacements are refused rather than written as
  `null`.
- `includeFullTraceback` bypasses the traceback cap and the outer Markdown
  truncation, but per-stream and per-display `maxOutputChars` limits still
  apply; it is not a general disable for output limits.
- Linux export, notebook, and sidecar writes: temp creation and rename go
  through a directory fd. `openStableDir` verifies that the opened fd still
  names the expected directory; a pre-open swap fails closed instead of writing
  through the replacement. A post-open swap stays pinned to the original
  directory. Windows/macOS use revalidation plus post-rename `dev`/`ino`
  checks.
- 50 MiB read guard: a sparse oversized notebook is rejected from `stat` in
  under 2 s without reading its body; a file that grows between `stat` and the
  bounded read is rejected instead of truncated.
- F49/F50/F51 also have executable cross-checks: integer-like and astral
  write round-trips, randomized overlap rejection, and lone-surrogate
  normalization.

## Accepted verification boundaries

No known open P0/P1/P2 findings from the independent reviews remain in the
audited scope. The boundaries below are verification limits that require an
external environment or are explicitly outside the product contract; each has
an executable check, a CI job, or a documented disposition.

- host permission prompts and OpenCode session lifecycle;
- Windows junction/symlink races and macOS filesystem spelling;
- real nbclient/Jupyter kernel behavior and process cleanup after `setsid`;
  Linux enables child-subreaper mode for double-forked descendants and Windows
  watches the parent handle, while already-reparented daemons remain outside the
  portable process-tree model;
- `ipynb_lsp` diagnostics when pyright is absent, times out, or returns output
  the wrapper cannot parse (reported as skipped, never as clean);
- memory exhaustion at the 50 MiB notebook limit: the read path rejects an
  oversized file from `stat` in under 2 s without allocating its body, and the
  sidecar path uses a bounded read; adversarial allocation after the guard is
  not a CI test.
- npm tarball installation and import resolution; the smoke checks file
  presence, runtime imports through the `server.js` export map, and a TypeScript
  consumer compile with `tsc --noEmit`.
- GitHub branch protection, Dependabot, and release-gate checks; the gate reads
  check runs at publish time and requires a completed, successful run from the
  GitHub Actions app for every policy context, plus a commit that is on the
  default-branch history (`identical` or `behind`, not an unmerged `ahead`
  commit). Branch protection pins the GitHub Actions app id. CI uses static job
  names (no matrix) so the check names match the policy exactly.
- Engine binary behavior is checked differentially against the installed
  Node/V8 and Bun engines for `Object.keys` (integer-like and astral keys),
  `toWellFormed`/`JSON.stringify`, and Temporal operations. Node 20+ runs with
  `--harmony-temporal`; the differential script covers `PlainDate`,
  `PlainDateTime`, `PlainYearMonth`, `ZonedDateTime`, `Duration`, `Instant`,
  and `PlainTime` arithmetic, time-zone/DST conversion, and duration totals.
  The repository treats the engine binary as conformance-only: a formal engine
  model is not part of the product contract and is not claimed.
- Attachment expansion uses `mdast`/`micromark` (CommonMark) node positions for
  images, including full/collapsed/shortcut reference images (a reference
  definition is rewritten once rather than duplicated per occurrence), so inline code,
  fences, HTML blocks, lists, and blockquotes are classified by the parser
  rather than by a scanner. Conformance is differentially checked against
  `markdown-it-py` (mandatory in CI), and the attachment probes run against all
  652 examples of the CommonMark 0.31.2 corpus. This is parser conformance; a
  formal proof of the parser implementation is not part of the product
  contract.
- The Lean gate rejects `sorry`, `admit`, `native_decide`, `unsafe`, and new
  `axiom` declarations with comments stripped, builds the proof library, and
  audits every theorem with `#print axioms`; only `propext`,
  `Classical.choice`, and `Quot.sound` are accepted. The audit is generated
  from the theorem declarations in `proofs/OpencodeIpynb/*.lean`.
- Write confinement revalidates the parent and temp realpaths in the fallback
  path. The Linux stable path is used by the export, notebook, and sidecar
  writers: it verifies the opened fd target before writing, pins the original
  directory, and after the rename resolves the fd again so a directory that was
  moved outside the worktree is reported as a failure. macOS and Windows have no
  verified directory-fd path and rely on revalidation plus a post-rename
  `dev`/`ino` check. The macOS `/dev/fd` route is intentionally unsupported.
  macOS uses the portable fallback; a darwin-gated test asserts that selection
  and is part of the macOS CI job. The fallback revalidates the parent, temp,
  and target realpaths before writing temp content and again immediately
  before the rename, so a swap detected by either check cannot produce a final
  outside write. An empty temp can still be created outside; if the pinned
  directory is moved while the temp content is being written, that temp can be
  outside until cleanup, and a swap after the last check remains the documented
  last-instruction window. The contract covers the final target write, not
  temp-content confidentiality during that concurrent move. A native `renameat` addon would be required to remove that window,
  which is outside this package's supported surface.
- Reads and writes refuse any target with `nlink > 1`, so a hard link already
  placed inside the worktree cannot alias an outside inode. Link creation by a
  concurrent process after the check remains outside the atomic-replace threat
  model.
- Filesystems that report `dev`/`ino` as zero cannot be bound by inode identity.
  On Linux, reads resolve `/proc/self/fd/<fd>` for the opened handle and require
  it to stay inside the worktree. On macOS such reads are refused. On Windows
  they re-open the resolved path and compare the bytes with the opened handle;
  a concurrent directory-junction swap remains inside the documented Windows
  junction/symlink boundary. Writes use a content read-back of the just-written
  size in the same situation.
- Permission pattern glob semantics are host-defined; the plugin sends lexical
  and real aliases without escaping glob metacharacters in file names.
- Attachment expansion parses CommonMark with `mdast`/`micromark`, so inline
  code, fences, indented code, HTML blocks, lists, blockquotes, and
  reference-style images are classified by the parser rather than a scanner.
  HTML `<img>` tags are rewritten inside raw HTML blocks, while comments and
  script/style/textarea/title contents are skipped. Inputs over 1 MB or over
  10,000 lines are left unchanged. For smaller inputs, pathological runs above
  4,000 inline delimiters, 256 backticks, 64 repeated punctuation characters,
  64 container markers per line (512 total), or 64 leading whitespace columns
  (tabs scored as four) are replaced with inert characters
  in a same-length parse copy, preserving source offsets while bounding parser
  work. Lines containing protected attachment syntax may exceed the per-line
  container cap only while the shared 512-marker budget remains; once that
  budget is exhausted, further markers are normalized as on ordinary lines.
  When more than 131,072 characters of the sanitized copy differ from
  the source, expansion is skipped and the source is returned unchanged rather
  than parsing a heavily rewritten copy. Attachment and reference-image syntax (multiline alt delimiters,
  shortcut references, definitions inside blockquotes/lists, code spans inside
  alt text, and HTML `<img>` tags) is protected from that replacement. Alt text
  and titles are re-emitted with escapes for backslashes, brackets, code spans,
  HTML metacharacters, entities, and emphasis markers, so a reparse preserves
  the decoded alt/title under CommonMark line-ending normalization. Leading BOMs are excluded by the parser and their
  offset is added back to every replacement. HTML tags/comments and
  inline link syntax are also preserved so backticks in their attributes or
  destinations cannot create false code spans. HTML `src` entities use the
  complete named-character-reference table plus HTML5 numeric replacement
  rules; unquoted `src` attributes are quoted on rewrite. The HTML-block scanner
  covers comments, raw-text elements, CDATA, processing instructions,
  declarations, and quoted-angle type-7 tags; blockquote markers are stripped
  only when the node value shows they belong to the blockquote. Candidates up
  to 16,384 characters are protected without disabling later images.
  Replacements whose original position falls inside an MDAST `code` or
  `inlineCode` node are discarded before the resolver is called. When
  normalization changes the source, closed fenced ranges from the original
  text are also discarded; inline code spans containing image syntax keep their
  backticks in the parse copy and remain inert. The trailing attachment probe
  and inline-code probe are checked against all 652 examples of the CommonMark
  0.31.2 spec corpus.

## Test and CI reporting caveats

- POSIX-only filesystem/permission tests use `skipIf`, so Windows runs report
  them as skipped instead of passed. The Windows check therefore proves
  typecheck and the platform-neutral subset, not POSIX symlink semantics.
- Root-only permission-denial tests use `skipIf` as well; they run on the
  non-root Linux CI jobs.
- Bun's coverage report exposes functions and lines only. The CI gate enforces
  aggregate functions/lines, a per-source-file line floor, and fails when a
  `src/` file is absent from the report because no test loaded it; branch
  coverage is not available from this runner.
- The macOS job runs the same suite but does not add case-insensitive path
  aliasing scenarios beyond the existing unit tests.
