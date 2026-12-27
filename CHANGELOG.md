# Changelog

## 3.3.0 - 2026-12-27

### Diagnostics, TUI verification, and release hardening

- `ipynb_doctor` now diagnoses pyright/LSP configuration: configured
  `pyrightPath`, the resolved executable approved for shell permission,
  `pyright --version` output, and explicit `pyright-not-found`,
  `pyright-not-executable`, `invalid`, `timeout`, or `aborted` statuses with
  actionable suggestions and `metadata.lsp`. The executable is resolved before
  the permission prompt and reused, avoiding a re-resolution race.
- `ipynb_doctor` reports warm-kernel options and verifies TUI peer package
  manifests against the declared minimum versions (`@opentui/core >=0.8.0`,
  `@opentui/solid >=0.8.0`, `solid-js >=1.9.0`) in `metadata.runtime`, reading
  `package.json` files only without running module resolution or installing
  anything.
- Added real TUI rendering tests for the footer, sidebar, kernel panel, and
  keymap commands. The coverage gate and silent-catch/comment checks now cover
  `.tsx` files, and dedicated TSX ast-grep rules enforce the source-wide lint
  policies for `src/tui.tsx`.
- CI pins third-party GitHub Actions to full commit SHAs, shares
  `.github/actions/setup-test-env` across test and platform jobs with pip/Bun
  caches, and configures Ruff rule sets in `pyproject.toml` with CI and
  `scripts-verify.sh` enforcement.
- Added `SECURITY.md` (included in the npm tarball and smoke checks), GitHub
  issue forms, and a pull request verification template; refreshed README,
  assurance, and contributor documentation.
- Fixed the stale README release-status claims after `3.2.0` was published.

## 3.2.0 - 2026-12-22

### Shared kernels and runtime tools

- Warm kernels can now be managed locally, attached from a Jupyter connection
  file, or attached to live kernels discovered on a Jupyter Server, with a
  shared budget, idle reaping, and external-kernel-safe detach.
- Added runtime tools for watch/state/profile/eval/variables/history and a DAP
  debugger workflow. External activity, kernel restarts, and new kernel sessions
  invalidate stale local tracking.
- Added the OpenCode TUI `/kernel` panel and footer status, including notebook
  selection, local/server attach, interrupt, resume, detach, and shutdown.
- Added `NotebookRpc` kernel snapshots/events with per-session read permission
  checks and token-safe Jupyter Server connections.
- Hardened external attach/cancel/timeout handling, binary Jupyter Server
  frames, connection-file validation, and Jupyter Server discovery beyond
  notebook sessions.
- The package now builds the TUI through the Solid transform as
  `dist/tui.js`/`dist/tui.d.ts`.

## 3.1.0 - 2026-12-16

### Correctness and safety

- Session-relative paths now use the session directory while worktree confinement
  still uses the project root.
- Tool reads are bound to the approved canonical path and its approved
  device/inode identity; downstream edit, shell, and LSP permission checks
  retain the absolute, relative, and `./` alias spellings. The `execute.after` hook refreshes sidecars and diagnostics from the
  canonical result path instead of a re-resolved alias.
- Warm-kernel aliases survive an implicit restart and a repointed alias shuts
  down the kernel recorded for that spelling rather than the new target.
- Notebook reads validate the opened file's canonical path and `dev`/`ino`
  identity after opening, closing the ancestor-swap race.
- Read permissions bind full-precision `bigint` `dev`/`ino` identities to the
  approved canonical path, including zero-inode filesystems where stable inode
  identities are unavailable; pinned edit/write services read through the
  approved path so a post-prompt symlink swap is rejected. `ipynb_run`
  revalidates the approved path identity after all permission prompts and
  dependency probes before executing or saving anything; environment reports do
  the same before passing a path to the Python helper.
- Diagnostics temp writes and stale-temp scavenging anchor at a stable confine
  root above the worktree and traverse relative directory components without
  following symlinks, so ancestor-directory swaps fail closed while missing or
  unreadable notebook directories still fall back to the system temp directory.
  Direct or startup scavenging without a determinable stable anchor fails closed
  instead of traversing a swap-sensitive grandparent.
- Percent export/import tracks Python 3.12 f-string expression nesting, nested
  quote reuse, multiline expressions/comments, and string prefixes so
  marker-looking lines inside f-strings round-trip without splitting cells.
- V2 conditional tool schemas retain required properties on each branch, and RPC
  `document`/`notebookDocument` handlers honor aborted signals with an explicit
  `aborted` error; retired shared kernel-manager failures are reported through
  warnings. Tool argument schemas, native addon mode/boolean validation, and
  Windows/Linux `dirPath` truncation checks fail closed with explicit errors.
- Additional hardening covers YAML C1 control escaping and kernelspec language
  fallback, image notices reporting image payload bytes, consistent
  `saveImages` handling across outputs and markdown attachments, HTML raw-text
  closing boundaries/slash attributes/abrupt comments, U+061C bidi stripping,
  invalid-request markers in the Python serve loop, and Linux containment helper
  paths documented as shell permission resources.
- Kernel cleanup rechecks idle state under the kernel lock, cancellation settles
  in-flight accounting exactly once, request timers are cleared after success,
  and one-shot helpers start the parent watchdog.
- Python output merging enforces incremental caps; skip-execution and empty
  cells are reported as skipped; fractional timeouts use `ceil`; one-shot
  deadlines follow the documented `3T + 5s` up to the engine timer cap; detached descendants are included
  in process-tree cleanup.
- Diagnostic temp files use exclusive creation and identity checks; sidecar
  fast paths enforce mode, link count, and size limits.
- Export Markdown neutralizes active syntax in labels, summaries, errors, and
  attachment names; Python export comments are safe against isolated CR.
- Error messages preserve operators and parentheses while neutralizing links and
  HTML entities; attachment expansion uses a bounded CommonMark parser input
  (1 MB/10k-line skip plus same-length delimiter/container/indent
  normalization), honors escaped images, unclosed comments, raw HTML blocks,
  code spans in alt text, inert inline-code spans, container-scoped
  definitions, and the full HTML entity table. A leading BOM no longer shifts
  replacement offsets; alt text and titles round-trip through a reparse; inline
  raw-text elements and blockquote-split HTML tags are classified correctly;
  pathological delimiter/backtick inputs fall back without parsing a heavily
  rewritten copy.
- Output sanitization and Markdown truncation normalize lone surrogates with
  `toWellFormed`, and attachment filenames strip bidi/zero-width characters,
  cap length, and avoid Windows device names.
- Write confinement revalidates parent and temp realpaths in the fallback path.
  Linux creates and renames the temp through a verified directory fd for the
  notebook, sidecar, and export writers, so a pre-open parent swap fails closed;
  after the rename the fd target is resolved again and a directory that left the
  worktree is reported instead of success. Windows/macOS use revalidation plus a
  post-rename inode check.
- Notebook/revision reads open with `O_NONBLOCK`, enforce a regular-file check,
  and reject any growth after `stat` (even below the 50 MiB limit) instead of
  silently truncating the body.
- Reads and writes refuse targets with multiple hard links, and a sparse
  oversized notebook is rejected from `stat` without allocating its body.
- Reference-style attachment images and list-continuation images are expanded;
  block and inline classification uses bundled `mdast`/`micromark`
  (CommonMark), with HTML image rewriting inside raw HTML blocks. Linux uses
  `/proc/self/fd` with an fd target check for export, notebook, and sidecar
  writes; macOS/Windows use revalidation plus a post-rename inode check because
  a verified directory-fd path is unavailable.
- One-shot execution kills detached descendants on clean completion and on any
  startup failure; the warm all-skipped path applies the raw-output cap; skipped
  cells no longer report stale outputs or execution counts.
- Metadata and attachment expansion are bounded before allocation; JSON patch
  indentation lookup is linear in the changed depth.
- Export attachment expansion checks the projected data-URI size before building
  it, joins segments linearly, and recognizes fences nested in list and
  blockquote prefixes; kernel init failures retain the helper's structured
  `ename`/`evalue`/traceback and fall back to its stderr tail.
- Byte-stable writes preserve lone-surrogate `\uXXXX` escapes in untouched
  metadata instead of normalizing them through a re-encode.
- Notebook post-rename verification fails closed when the read-back fails;
  sidecar fast paths require the exact 0600 mode; temp recovery scans only the
  worktree; the V2 adapter cancels pending session lookups during disposal and
  waits for active tools; the approved-alias registry is bounded and cleared on
  plugin unload.
- Warm kernels are not started when every selected cell is empty or skipped;
  the Linux helper becomes a child subreaper so double-forked descendants are
  cleaned up; the Windows helper waits on the parent process handle; aborted
  queued requests emit a cancel message; disposal rejects new work; `ipynb_lsp` enforces the documented 6 000-character default and
  120 000-character hard cap and requests permission for the resolved pyright
  binary.
- CommonMark handling also covers multiple leading BOMs, HTML5 numeric entity
  replacement rules, type 3/4/5/7 HTML blocks and `--!>` comments, unquoted
  `src` attributes, raw-text elements, long protected destinations, and
  blockquote marker stripping only inside blockquotes, and reference definitions
  are rewritten once instead of duplicating each data URI per occurrence. Export accepts base64url
  and full base64 data URIs and escapes YAML control characters; MIME JSON
  detection matches nbformat's case-sensitive check; truncation lengths use
  code points; attachment filenames are bounded by UTF-8 bytes and trim trailing
  dots/spaces; Markdown export normalizes lone CR; reproducibility line counts
  use the shared source splitter; full tracebacks stay well-formed and CRLF is
  normalized.
- Reference-definition labels with escapes are preserved when rewriting
  attachment destinations; sidecar cleanup only removes a deterministic path
  whose content still matches what the plugin materialized, and notebook-level
  `jupyter.widgets` metadata is stripped by `ipynb_clean` alongside
  `metadata.widgets` and cell widget state.
- Missing `execution_count` stays absent across clean, edit, clear, outputs,
  diagnostics, and export; Python text sanitization recognizes triple-quoted
  strings only in Python cells; warm execution skips starting a kernel when every
  selected cell is empty or tagged `skip-execution`; reading a missing notebook
  no longer warns about permission-alias resolution.
- JSON patch insertion orders integer-like object keys numerically; limited
  notebook reads reject a file that shrinks while being read; pyright timeouts
  and aborts settle exactly once and Windows `taskkill` failures are reported;
  `ipynb_lsp` truncation is code-point-safe and `read_error` respects
  `defaultMaxOutputChars`; base64/SVG size estimates and `boundJsonValue`
  handle `Date`, `Map`, and `Set`.
- Permission aliases, read-identity state, and materialized-sidecar tracking are
  scoped per plugin instance; invalid `OPENCODE_IPYNB_OPTIONS` is returned per
  build instead of stored in a module global; shared Python services are capped
  at 32 entries; shared kernel managers are retired when options for the same
  directory change.
- Python helper validation rejects booleans for integer fields and directory
  helper paths while accepting pretty-printed one-shot requests; environment mismatches are
  validated; JSON output budgets are measured in UTF-8 bytes; probe and kernel
  kills use process-tree cleanup and report failures to the active warning sink.
- Warm-kernel cell failures carry structured cell context, failed stdin writes
  reset request state, stdout overflow kills the process tree, and cancelled
  request ids are bounded in the helper's cancel set. The helper
  treats stdin EOF as shutdown for a busy cell, and the Windows parent watchdog
  exits or retries instead of spinning forever when `OpenProcess` fails.
- The V2 adapter cancels session lookups on abort, warning buffers are bounded,
  dispose logs sanitize error text, and caller-owned diagnostic temp files are
  preserved while hidden debug logging is removed.
- Markdown attachment parsing keeps the shared container-marker budget on lines
  carrying protected attachment syntax instead of allowing repeated 4,000-depth
  containers, while retaining exact parsing for shallow nested-list cases.
- Warm skip decisions re-read the notebook after permission prompts (falling
  back only when the file is missing), request serialization failures preserve
  a healthy warm kernel, in-flight kernel warnings reach one sink, and abort
  listeners are removed when session lookup fails. CommonMark reference
  definitions preserve escaped angle destinations and blockquote continuation
  prefixes; Python sanitization tracks triple/single/double-quoted continuations
  and f-strings; sidecar ownership is shared across scopes and nested roots,
  verified removals are quarantined before deletion, and base64 estimates ignore
  leading whitespace.
- `includeFullTraceback` remains bounded by per-stream and per-display
  `maxOutputChars` limits, and `ipynb_clean` keeps normalizing widget metadata
  only when `stripWidgetState` is requested. The publish workflow installs Node
  and Python before checking the tag/gates and runs the ast-grep rules, while CI
  installs Python and Node before test and lint steps.
  `THIRD_PARTY_NOTICES.md` now lists every bundled dependency and the tarball
  smoke test fails if `tsc` is unavailable instead of silently skipping the
  consumer typecheck.
- Plugin and V2 registration disposal is idempotent under concurrent cleanup;
  metadata progress failures reach the warning sink; batch dependency probes
  settle immediately when abort races listener setup; warm kernels classify
  fatal errors only by explicit protocol ename and reserve in-flight accounting
  before lookup returns; the Windows parent watchdog configures kernel32 ctypes
  signatures. Python sanitization preserves backslash-continued lines before
  magic-like tokens, and release gates enforce each required check's policy
  `app_id`. The ast-grep
  rules also reject `console.error`, synchronous child processes,
  `eval`/`new Function`, `process.exit`, and `any`/`never` casts in `src/`;
  coverage gates now require 90 % aggregate and a 70 % per-file line floor.
- Release gates require the tagged commit to be on the default-branch history
  (`identical`/`behind`) and branch protection pins the GitHub Actions app id;
  coverage enumerates `src/` from the repository root; the tarball ships
  `server.d.ts`, exercises the `server.js` export map, and compiles a TypeScript
  consumer; the CommonMark reference oracle is mandatory in CI.
- Added ast-grep rules and tests for comments, console logging, empty catches,
  typed Effect promises, and shell spawning.
- Markdown export preserves leading indentation and code blocks in cell source
  instead of trimming the first and last lines.
- JSON Schema defaults and mode-specific requirements now match the tool
  contracts.

- Added `ipynb_create` for atomic nbformat 4.5 notebook creation with typed
  cells, per-cell metadata/tags, unique cell ids, kernel metadata, permission
  gating, and no overwrite by default. Added `ipynb_import` for Jupytext
  percent Python scripts and `style="percent"` export support with
  `# %% [markdown]`/`[raw]` markers for round-trips; `ipynb_export` Python
  output remains compatible in plain mode.
- Fixed the helper runner's duplicate definitions and stdio warning path,
  removed the silent percent-decoding fallback in attachment names, buffered
  warm-kernel stderr chunks for helper warnings, and added the negative
  execution-count mutation regression.

- Hardened `ipynb_create` no-overwrite with atomic hard-link placement,
  extended percent import for marker metadata/titles, UTF-8 BOM, escaped
  marker-looking markdown/raw lines, quoted/JSON metadata, prototype-polluting
  key rejection, and explicit errors for unknown labels,
  fixed stale kernel language metadata on overrides, bounded warm-kernel
  stderr buffering with streaming UTF-8 decoding, restored strict literal
  fallback for malformed attachment percent escapes, rejected `style` outside
  Python exports, and refreshed sidecars when an overwrite removes code.

- Added a native N-API filesystem addon and migrated notebook, export, sidecar,
  lease, diagnostics-temp, and legacy-cleanup writes to pinned directory handles
  with atomic `renameat2`/`renameatx_np`/Windows relative
  `NtCreateFile`+`NtSetInformationFile` replacement and no-replace creation;
  lease-registry reads/listings/removals/rmdir and diagnostics temp grooming use
  pinned handles too, and native reads reject non-regular/FIFO targets, hard
  links, and oversized files from the opened descriptor; removed the
  backup/restore, revalidation, and path-based fallback writers.
- Added process containment for helper/kernel trees: Linux user/PID namespace
  with parent-death signal, Windows host and helper kill-on-close Job Objects,
  bounded cancel IDs, and explicit containment mode in `ipynb_doctor`; macOS
  remains documented best-effort.
- Windows parent-side containment now creates a uniquely named kill-on-close
  Job Object through the native N-API addon before spawning the helper, passes
  its name through the environment, and has the helper join and assign itself
  before serving so the host retains the sole handle; there is no post-spawn
  PID assignment race (raw-PID `taskkill` remains as a fallback for
  job-unattached/pre-join cleanup), kill/exit/error paths terminate and close
  with a bounded immediate retry for failed closes, and failures are reported
  through warning callbacks. The helper retains its own Job Object as a fallback when
  the parent job is absent/unavailable/restricted; an outer job that forbids
  nesting can defeat both assignments and remains an OS job boundary.
  CI platform jobs now run the Python helper pytest suite as well, including
  conditional real macOS libproc/kqueue smoke coverage. macOS now enumerates
  descendants via libproc `PROC_PIDT_SHORTBSDINFO` with
  cross-UID permission errors aggregated into one warning and a bounded `/bin/ps`
  fallback (5 s and 1 MB output cap), and watches the parent via kqueue
  `EVFILT_PROC`/`NOTE_EXIT` with a short timeout and polling fallback; macOS
  cleanup remains best-effort because no unprivileged kernel containment
  primitive exists.
- Replaced heuristic Jupytext percent parsing with an explicit scanner and safe
  JSON/Python-literal metadata parser, preserving preambles, trailing newlines,
  marker-like code lines, and rejecting malformed/polluting metadata.
- Replaced JSON patch fallback re-serialization with lossless raw-token parsing
  and explicit failure on unsafe existing notebooks; attachment guard was reduced
  to a read-only bounded-size/delimiter guard with structured percent-decoding
  results; pyright stderr heuristics and shared-root sidecar cleanup were replaced
  with structured diagnostics and ownership leases.
- Large Markdown cell attachment expansion now parses up to 2,000,000
  characters and 50,000 lines with the exact CommonMark pipeline instead of
  skipping cells at the old 300,000-character/10,000-line caps, while keeping
  structural fail-closed guards (inline/container/link/image markers,
  indentation, and 16,384 angle brackets for cells over 300,000 characters); added large-cell conformance, reference/offset, raw-text, and
  fail-fast tests. Removed the provisional segmented scanner after independent
  review showed split-boundary edge cases; a single bounded parser preserves
  exact CommonMark semantics with lower complexity.
- Revision checks before rename now read through the pinned directory handle;
  abort is rechecked before commit but never reported after a completed rename;
  directory-sync failures after rename are warned instead of reported as write
  failures; temp cleanup only removes temp names created by that call.
- Process containment now probes whether `unshare` actually works, reports
  `windows-job`/`macos-best-effort` modes, maps host `/proc` descendants and
  reported kernel PIDs across the Linux PID namespace, watches the host parent
  when PID 1, and never signals a namespace-local kernel PID as a host PID;
  Windows process-tree enumeration uses Toolhelp32 snapshots instead of `ps`.
- Serialized sidecar lease updates per lease file, made sidecar cleanup skip and
  warn on unsafe/non-regular entries instead of retaining stale leases forever,
  mapped raw JSON array tokens by occurrence when lengths change, bounded deep
  list nesting/repeated delimiter runs in attachment expansion, and removed
  quadratic percent-marker bracket scanning plus Python octal/Unicode parsing
  gaps.
- Warm kernels now have configurable idle-timeout reaping and per-scope LRU
  limits (`warmKernelIdleTimeoutMs`, `warmKernelMaxKernels`), and `ipynb_run`
  `range`/`from` reuse the warm kernel while busy kernels are never evicted.
- Missing-target lock resolution performs one `realpath` attempt instead of
  spinning `setImmediate` retries; remaining CPU-bound performance budgets use
  CPU time via `process.cpuUsage()` to avoid coverage/scheduling flakes.
- Raised `src/` coverage through targeted error/platform tests, and added
  conditional Windows NTFS junction and macOS case-insensitive alias
  coverage.
- Startup maintenance now scavenges stale active-write `.<base>.<pid>.<hex>.tmp`
  files through bounded pinned-directory traversal with age/uid/link/regular-file
  safety checks and warnings; sidecar cleanup durably pre-registers planned
  quarantine paths before rename so a crash between rename and lease update is
  recovered on the next cleanup, and aborts with a warning if journaling fails.
- Removed test-only hooks and runner-level monkeypatch facades from production
  code; tests patch modules or use dependency injection explicitly.
- Windows native addon support now builds with MSVC, uses relative
  `NtCreateFile`/`NtQueryDirectoryFile`/`NtSetInformationFile` operations on
  pinned directory handles, strips `\\?\` from directory paths, maps
  NTSTATUS/Win32 errors and stat attributes, rejects reparse points and escaping
  handle paths, and supports nested directory creation and directory listing.
  Publish builds native addons on Linux x64/arm64 in digest-pinned
  `manylinux_2_28` images with checksum-verified Node headers, macOS 11.0+
  universal x64/arm64, and Windows x64; each build job verifies architecture and
  loads the host artifact, prepack validates ELF/PE machines and Mach-O
  universal slices plus deployment target, and the tarball ships only tagged
  platform paths (no untagged root addon; the loader rejects unsupported
  platforms clearly). Windows arm64 is intentionally unsupported.

### LSP notebook synchronization

- Added LSP 3.17 `notebookDocument` support with spec-shaped open params and
  diffs: `buildNotebookDocument`/`buildNotebookDocumentOpenParams` use string
  cell-document URIs from nbformat cell ids (`#cell-id=...`) with
  `#cell-index=...` fallbacks and duplicate-id disambiguation,
  `diffNotebookDocuments` emits `cells.structure` array/didOpen/didClose only
  for added/removed cell documents, `cells.data` for changed kind properties,
  and versioned `cells.textContent` only for changed cells (language-only
  changes such as raw↔markdown emit a versioned full-text update and require a
  consumer reopen when the new languageId is needed, because LSP 3.17 has no
  in-place languageId field) while validating LSP-integer cell-document
  versions. The RPC exposes `notebookDocument({ filePath })` with monotonic
  per-plugin versions without concatenating the virtual text; legacy
  `document`/`changed` shapes and index-fragment cell URIs remain compatible. Built-in pyright CLI diagnostics
  and external file materialization remain whole-file fallbacks; notebook-aware
  servers can consume the cell-level sync path.

### Tooling and assurance

- Coverage now enforces a per-source-file line floor in addition to the
  aggregate threshold and fails when a `src/` file is never loaded by a test, so
  an almost-untested or unreferenced module cannot hide behind a large
  well-tested one.
- Attachment expansion is checked against all 652 CommonMark 0.31.2 spec
  examples with trailing attachment and inline-code probes.
- Node 20+ with `--harmony-temporal` and Bun are differentially checked for
  Temporal `PlainDate`, `ZonedDateTime`, `Duration`, `Instant`, and `PlainTime`
  operations, alongside `Object.keys` and UTF-16 well-formedness; CI fails if
  either engine lacks Temporal, and only per-operation comparisons skip when an
  operation is unavailable.
- POSIX-only and root-only tests are marked with `skipIf` instead of returning
  early; Windows and root runs report the platform boundary as a skip rather
  than a pass.

- Dependency audit is clean on the pinned Zod/SDK/Effect versions.
- Release publishing verifies the exact commit against all required CI gates.
- Branch protection requires the test, audit, Linux (Python 3.10 and 3.13),
  Windows, and macOS jobs; the workflow uses static job names so the check
  names match the policy exactly.
- Added regression coverage for kernel settlement/shutdown preemption, the
  no-op save path, F49 UTF-16 trimming, fence handling, and lone-surrogate
  replacement, F50 integer-like filtering plus non-index `Object.keys` order,
  and F51 sorted edits accepted iff non-overlapping for valid ranges (with
  invalid-range rejection), documented in `docs/assurance.md`. F49/F50 also
  compare against the shipped engine and TypeScript helpers with executable
  differential tests.
- The tarball is rebuilt, installed, and imported before publishing.
- Added standard mutation testing with StrykerJS (TypeScript
  `execution-order` module, 75% break threshold) and mutmut (Python helper
  output/protocol/validation modules, 75% threshold checked by
  `scripts/check-mutation.py`), wired into CI and documented in
  `docs/contributing.md`; expanded the mutation oracle regression tests and
  made `python/tests` part of the Python verification suite.
- Replaced non-empty silent fallback catches with reported warnings, typed
  structured results, or explicit probe helpers (`fs-probe`/`fs-errors`), and
  strengthened `test/unit/silence-allowlist.test.ts` to reject non-empty
  swallowing catch bodies as well as empty catches; forwarded Python helper
  stderr warnings (`helper-warnings`) into the plugin `WarningSink`.
- Preserved `ipynb_runner` monkeypatch compatibility after the helper split via
  runner-level wrappers and dependency hooks, restored every former runner
  attribute, passed the warning sink through `loadNotebookDocument` into the
  file service, fixed the caller-supplied diagnostics temp-file EEXIST race,
  and kept quarantine tracking after transient restoration failures.
- Removed the separate specification-model and proof tooling, its CI job, and
  its branch-protection check. `docs/assurance.md` now records an executable
  evidence/guarantees matrix with test, lint, benchmark, mutation, and package
  evidence plus the remaining verification boundaries.
- `scripts-verify.sh` is now an executable evidence runner: typecheck,
  typecheck tests, ast-grep lint and rule tests, coverage-gated Bun tests,
  Python pytest, benchmarks, and both mutation suites; `VERIFY_SKIP_MUTATION=1`
  skips mutation for a faster pass.
- Expanded mutation-testing coverage: Stryker now mutates ten deterministic
  TypeScript modules (`execution-order`, `paths`, `fs-errors`, JSON-patch
  failure/model/parse/equal/format, `truncate`, and `markdown-safe`) with
  focused tests (1,040 mutants, 91.83% score, 75% break threshold), and mutmut
  now mutates six Python helper modules (`env`, `one_shot`, `outputs`,
  `protocol`, `serve_request`, and `validation`) with focused pytest tests
  including error and boundary paths (1,784 mutants, 1,465 killed / 82.12%,
  no uncovered mutants, 75% gate); mutmut still reruns on dependency and
  helper-source changes, `test:mutation:python` clears the `mutants/` cache
  before runs, and `scripts/check-mutation.py` verifies every configured
  module has mutation metadata. Also fixed the whitespace-only source fallback
  in one-shot/serve-request error index mapping and pinned additional
  markdown-safe survivors with behavioral tests. Added `test/unit/json-patch-internals.test.ts`,
  extended truncation and markdown-safety tests, and expanded the Python
  helper oracle so every selected helper module has covering tests.
- Packaging checks derive the shipped `python/ipynb_helper/*.py` manifest from
  disk instead of a hardcoded list while keeping the required Python runner and
  requirements entries; the release workflow stages per-platform native binaries
  and rejects a package missing any supported platform build or containing an
  unexpected native artifact. Coverage gates parse Bun `lcov` output and compute
  aggregates over `src/` only; diagnostics scavenge stale temps in nested
  notebook directories on the next diagnostic run; one-shot helper exits sweep
  the process group as best-effort cleanup.
- `THIRD_PARTY_NOTICES.md` now reproduces the complete license and copyright
  texts for all 29 third-party packages bundled into `dist/`, grouped by
  identical text while preserving each package name, exact version, and SPDX
  identifier. `scripts/prepack-check.ts` derives the bundled package set from
  `bun build`'s metafile and verifies every package and exact license file text
  against the notices, and `scripts/tarball-smoke.mjs` verifies the shipped
  notices plus the required package files in the installed tarball.
- The published bundle's Bun-only runtime contract is explicit: `dist/` is
  built with `--target=bun`, `package.json` declares only
  `engines.bun >=1.4.4`, README and `docs/` state that Node is not a supported
  runtime, and `scripts/tarball-smoke.mjs` uses a Bun shebang and fails clearly
  when run under a non-Bun interpreter.
- Aligned the `@opencode/plugin` peer dependency range to `^2.4.0` (with
  `2.4.1` pinned in `devDependencies` and the lockfile) to match the tested
  2.4.x OpenCode V2 SDK line.
- Simplified packaging and CI verification: the CI test job runs
  `bun test --coverage` once without retries and uploads a single coverage/log
  artifact, and `prepack-check` verifies the packed file set plus tarball smoke
  without grepping `dist/index.js` for source strings.

- Hardened native filesystem wrappers and addon string handling: embedded NUL
  bytes in paths and job names fail with `EINVAL` before any OS operation, and
  active-write temp names truncate the base prefix to fit the 255-byte component
  limit while preserving pid/hex uniqueness and recovery.
- Helper serve-mode shutdown/EOF now discards queued unstarted requests and
  preempts pending cells; protocol integer fields are capped at `2^53 - 1`, and
  oversized timeout/index inputs return structured JSON errors instead of
  tracebacks. Linux process containment maps the invoking UID/GID into the user
  namespace via `unshare --map-current-user`.
- Cancellation is rechecked after permission prompts and before Python probes
  or spawns in export, LSP materialize, run, inspect, and repro; aborted export
  output-path writes perform no filesystem changes. LSP materialize checks abort
  at entry, after permission prompts, and before lease/sidecar commit; if abort
  occurs during the lease rename after sidecar placement, the sidecar may
  remain without an owner lease.
- `ipynb_inspect checkMissingPackages=true` reports an explicit error when no
  Python interpreter is available (and distinguishes checked versus unchecked
  state in output/metadata); Markdown read/export fences follow the notebook
  language; reproducibility detects standalone `random.seed()` alongside NumPy
  seeding; `ipynb_doctor` reports env-sourced interpreters correctly, and edits
  that only clear outputs no longer trigger sidecar refresh or pyright
  diagnostics.
- Strengthened tests: env wiring and save purity exercise real services, kernel
  close failures assert `PythonRunnerError`, capability-dependent tests use
  `skipIf`, interpreter resolution follows the documented precedence, lock
  concurrency uses deterministic synchronization, and CI enables
  `SKIP_LOCK_BENCH=1` on all platform `bun test` jobs.

### Documentation

- Clarified that `ipynb_outputs` `maxOutputChars` applies to both `read` and
  `read_error` (and `includeImages` applies only to `read`), updated the README
  fixture layout, corrected the LSP `cells.textContent` payload shape to
  `{ document: { uri, version }, changes: [{ text }] }`, and corrected the
  write-serialization evidence reference in `docs/assurance.md` to the
  symlink-alias lock test.

## 3.0.0

Byte-stable writes, a hardened tool boundary, and measured performance. The one
breaking change for existing callers is `ipynb_export`'s output extension; it is
first so it is easy to find.

### Breaking

- `ipynb_export` refuses an `outputPath` that does not end in `.md`, `.markdown`,
  `.py`, `.txt` or `.rst` (after the win32 trailing dot/space normalization).
  Previously any path that was not a `.ipynb` was written, which let a mistaken
  prompt overwrite `.env`, `package.json` or a key file; the tool description
  states the restriction.

### Correctness

- Writes are byte-stable (issue #2): the zod schemas validate only, and the raw
  `JSON.parse` object is passed through unchanged (`applyNotebookDefaults` is
  pure and returns a clone), so no write re-emits the notebook in
  schema-declaration order. `src/utils/json-patch/index.ts` splices only the changed
  values into the stored text, so untouched bytes keep their key order, layout,
  escapes, and number literals.
- `ipynb_edit` mirrors the stored `source` shape: a notebook that stores line
  arrays keeps line arrays (split like nbformat/`splitlines(keepends=True)`); a
  single-string notebook keeps one string. Inserted cells inherit the shape of
  the notebook's first cell.
- `ipynb_run save=true` splits the `stream.text`/text-mime strings that
  `nbformat.read` rejoins when the notebook stores `source` as line arrays, so
  saving outputs does not reflow those outputs.
- `ipynb_run save=true` gives every cell its own share of `maxOutputChars`
  instead of draining one pool: later cells used to be persisted with empty
  `stdout` over real output. Raw MIME bundles are persisted verbatim, so a
  `text/html` or `image/png` display data survives a save instead of being
  replaced by a `text/plain` summary.
- Defaulted keys (`metadata`, cell `outputs`) are inserted in sorted position
  when the object's keys are already sorted, and appended otherwise, so an
  existing key order is never reordered to make room for a default.
- A code cell that omits `execution_count` is accepted (nbformat treats the field
  as optional) and a rewrite keeps the key absent instead of injecting it.
- Union validation failures name the offending field and the accepted values
  (`cells.0.cell_type: expected "markdown"`) instead of collapsing to
  `Invalid input`.
- Deeply nested values are refused with the depth limit named (512) instead of
  surfacing a `Maximum call stack size exceeded`.
- A custom JSON Schema is generated with `additionalProperties: false` and the
  tool-specific required-argument alternatives for `ipynb_read`,
  `ipynb_outputs`, `ipynb_run`, `ipynb_kernel`, and `ipynb_export`, so a
  misspelled argument or a call missing required mode arguments is refused
  before it runs. Runtime argument validation remains the final authority for
  cross-field mode and order rules. A misspelled `clear_outputs` used to be
  dropped and wiped outputs.
- `truncateMarkdown` no longer emits a lone surrogate when a budget splits an
  astral character.
- A value JSON cannot represent (`undefined`, `BigInt`, a cycle) is refused with
  an actionable message instead of being dropped and reported as a successful
  write.

### Data safety and atomicity

- A notebook whose bytes are not valid UTF-8, or that starts with a BOM, is
  rejected at read time instead of being decoded with replacement characters
  and silently rewritten later.
- A tool call cancelled during the permission prompt writes nothing; a retried
  insert or delete cannot apply twice.
- A write that another process replaces immediately after the rename fails with
  a concurrent-replacement error instead of reporting success for a change that
  is no longer in the file, and a file deleted right after the rename is
  reported instead of silently succeeding.
- A write refused by a parent-directory swap no longer leaves the full new
  notebook content behind as a hidden `.tmp`: cleanup tracks wherever the temp
  moved and sweeps the unique name beside the original directory.
- The notebook write and the export are fsynced (content and directory, on
  POSIX), so a returned success survives a crash.
- The parent directory is re-resolved and the containment re-checked immediately
  before the rename, for notebook writes and for the LSP sidecar.
- An unreadable target is refused by the pre-rename revision re-read instead of
  warning and writing anyway.
- Windows path confinement no longer accepts a drive root, a path on another
  drive, or an outside path whose ancestor is a drive root; the regression was
  found on a real Windows host and CI now runs the suite there.

### Performance

- `isMultiline` no longer scans to the end of the document per node, which made
  compact notebooks quadratic: a 256k-key compact object fell from 6.8 s to
  0.76 s.
- `sanitizeTerminal` skips the whole examined window after an unterminated OSC
  introducer: 40 MB of `ESC ]` noise fell from 4.1 s to 0.10 s.
- `formatOutputs` bounds a JSON dict before serializing it: 1000 sections of
  100k keys fell from 5.6 s to 7 ms and is now constant in the section count.
- The patcher builds its node tree from offsets and parses the value once
  natively; array nodes store item spans and materialize only the changed ones.
  A one-cell edit in a 17 MB / 64k-cell notebook fell from 1048 ms to roughly
  400-550 ms and the patch allocation from ~240 MB to ~43 MB.
- Non-ASCII `ensureAscii` escaping uses a lookup table instead of per-character
  concatenation: a 10 MB string fell from 2094 ms / +1992 MB to 485 ms / +282 MB.
- `realpathWithRetry` stops retrying a genuinely absent path: a missing path
  fell from 8.9 ms to 0.62 ms, and a new notebook several directories deep is
  created in milliseconds.
- `scripts/bench-alloc.ts` pins the per-patch allocation with a fixed workload
  (42-44 MB against a 60 MB ceiling and 161-171 MB for the previous tree);
  `scripts/bench-writes.ts` asserts time and RSS budgets for a compact notebook,
  a large per-cell output, non-ASCII escaping, an object-heavy patch and a
  17 MB edit.

### Kernel and Python helper

- A warm-kernel response must echo a per-request nonce: a notebook cell shares
  the helper's stdout, so `os.write(1, '{"id":N,...}')` could settle another
  request (and `save=true` persisted the forged output). Helpers that do not
  advertise the nonce keep working.
- A kernel that dies under nbclient is torn down and the next request starts a
  fresh kernel instead of failing until an explicit restart.
- An aborted or timed-out request no longer kills the shared kernel for other
  in-flight requests.
- A queued `shutdown` preempts a running cell instead of waiting for it.
- The helper validates `timeoutMs` and `maxOutputChars` and returns a structured
  error instead of a traceback and exit 1; a missing `pip` degrades the `env`
  report to an empty package list instead of failing it; a serve request that
  names a different notebook is refused instead of silently running the init
  notebook.
- The helper exits when its parent disappears, so a plugin crash no longer
  leaves an orphaned helper and kernel running until the cell ends.
- `MAX_HELPER_STDOUT_BYTES` is compared against UTF-8 bytes, and an aborted
  oversized line clears its request timer instead of killing the next request.

### Tooling and assurance

- The silence guard also matches `.catch(() => identifier)` forms; every
  deliberately silent site is inventoried in `docs/contributing.md`.
- `prepack` now verifies the packed file set (`server.js`,
  `python/ipynb_runner.py`, docs) and greps `dist/index.js` for strings from the
  current sources, so a stale or incomplete package cannot ship.
- CI: the test job retries up to three times, annotates every failing test and
  uploads every attempt's log; Windows and macOS jobs run the suite.
- The LSP materialized sidecar is not rewritten when its content is unchanged,
  preserving its mtime. The diagnostics temp file is still rewritten per call.

### Documentation

- `README`, `CHANGELOG` and `docs/` statements were checked against measured
  behavior: the byte-stability claims, the defaulted-key insertion, the sidecar
  no-rewrite scope, and the inode check's actual reach.

## 2.0.0

- OpenCode V2-only plugin (`@opencode/plugin` 2.2.2). The V1 `server()` export is removed.
- 14 native notebook tools with JSON Schema inputs, permission assertions, and V2 result metadata.
- Real-path path confinement, symlink-alias locking, and atomic notebook writes.
- Notebook LSP support: virtual Python document, cell mapping, post-edit/on-demand
  pyright diagnostics, and a materialized `.py` sidecar for per-cell hover,
  go-to-definition, find-references, and document symbols through
  `opencode-v2-lsp-support`. Sidecars live next to the notebook
  (`opencode-ipynb-lsp-<hash>.py`) so sibling imports resolve; add
  `opencode-ipynb-lsp-*.py` to `.gitignore`.
- Token-efficient `ipynb_edit` results (no echoed source or diff).
- Warm-kernel source reload, per-request timeouts, abort handling, and startup timeouts.
- `allowOutsideWorktree` escape hatch preserved for notebook reads/writes and exports.
- Services migrated to Effect **4.0.6**, matching OpenCode 2's plugin SDK.
- New `docs/architecture.md`, `docs/contributing.md`, a CI workflow, and an
  `opencode.example.jsonc` template.

### Breaking changes

- V1 OpenCode is no longer supported. Use plugin `0.1.2` with OpenCode 1.
- `ipynb_edit` no longer returns a textual old/new/diff body; it returns a concise
  confirmation plus diagnostics.
- LSP diagnostics use a 0-based cell index and 1-based line/character positions in human-readable text.
- Read-only notebook tools (`ipynb_inspect`, `ipynb_read`, `ipynb_repro`) now declare and assert the V2 `read` action; mixed tools assert `read`/`edit` per branch.
- `ipynb_kernel restart` stops the current kernel; the next run starts a new one (it does not respawn eagerly).
- `helperRelativePath` is now resolved only relative to the plugin package or as an absolute path; it is no longer searched in the project cwd/worktree (prevents helper shadowing).
- `ipynb_run save=true` requires an `edit` permission in addition to `shell`,
  and the edit is asserted before user code runs. A denied edit executes nothing.
- `ipynb_run` now defaults `maxOutputChars` to `defaultMaxOutputChars` (6000),
  matching the other read tools. Pass `maxOutputChars` explicitly for larger output.

## 0.1.2

- Final V1 release. See the repository history for the V1 feature set.
