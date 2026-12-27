# Assurance and executable evidence

This document records what the repository's executable checks establish and
where the guarantees stop. Verification is executable: unit and integration
tests, TUI render tests, Python pytest, Ruff and ast-grep rules, coverage
gates, benchmarks, mutation tests, differential conformance checks, and
package/release smoke tests. No
separate specification or model artifacts are maintained as a parallel source
of truth; the tests and gates below are the evidence.

## Guarantees matrix

| Area | Guarantee | Evidence |
| --- | --- | --- |
| Write serialization | In-process writers serialize by resolved real path, so symlink aliases share a lock | `test/unit/file-service-symlink.test.ts`, `test/unit/lock-concurrency.test.ts`, `test/unit/lock-errors.test.ts` |
| Save and recheck | Save re-reads the revision through the pinned target directory immediately before rename, preserves no-op checked saves, and reports concurrent replacement instead of a lost write; abort or permission denial writes nothing | `test/unit/run-save-race.test.ts`, `test/unit/run-save-merge.test.ts`, `test/unit/revision-conflict.test.ts`, `test/unit/concurrent-replacement.test.ts`, `test/unit/parent-swap-confinement.test.ts`, `test/unit/cancel-during-prompt.test.ts`, `test/unit/write-idempotency.test.ts` |
| Atomic replacement | Writes use the native N-API addon with pinned directory handles/fds: Linux `openat`/`renameat2(RENAME_NOREPLACE)`, macOS `openat`/`renameatx_np(RENAME_EXCL)`, Windows relative `NtCreateFile`/`NtSetInformationFile(FileRenameInformation)` on directory handles; temp files are exclusive, verified by inode/content, and cleanup failures warn | `test/unit/native-fs.test.ts`, `test/unit/notebook-file-atomic.test.ts`, `test/unit/parent-swap-confinement.test.ts`, `test/unit/zero-identity.test.ts`, `test/unit/file-service-temp.test.ts`, `test/unit/file-service-symlink.test.ts` |
| Read safety | Reads refuse paths with multiple hard links, invalid UTF-8, and BOM prefixes; the 50 MiB guard rejects oversized files from `stat` and rejects growth during the bounded read | `test/unit/notebook.test.ts`, `test/unit/path-service.test.ts`, `test/unit/file-service-temp.test.ts`, `test/unit/run-save-race.test.ts` |
| Byte-stable writes | Lossless JSON parsing/patching preserves raw number/string tokens, key order, layout, escapes, and line endings for existing notebooks; unsafe or malformed existing JSON fails explicitly instead of falling back to re-serialization | `test/unit/notebook-layout.test.ts`, `test/unit/notebook-write-order.test.ts`, `test/unit/json-patch-edits.test.ts`, `test/unit/json-patch-fuzz.test.ts`, `test/unit/json-patch-raw-literals.test.ts`, `test/unit/notebook-splice-visibility.test.ts`, `test/unit/notebook-text-shape.test.ts`, `test/unit/notebook-file-serialize.test.ts` |
| Kernel protocol | Request nonce identity deters forged responses, aborts and timeouts stay isolated, kernel death recovers on the next request, queued shutdown preempts running or enqueued-but-unstarted cells, warning reporting stays bounded, and warm kernels are bounded by idle reaping/LRU eviction with `all`/`cell`/`range`/`from` reuse | `test/unit/kernel-request-isolation.test.ts`, `test/unit/kernel-forgery.test.ts`, `test/unit/kernel-death-recovery.test.ts`, `test/unit/helper-shutdown-preempt.test.ts`, `test/unit/warning-reporting.test.ts`, `test/unit/warnings.test.ts`, `test/unit/kernel-lifecycle-bounds.test.ts`, `test/unit/warm-kernel-modes.test.ts`, `test/integration/warm-kernel.test.ts` |
| Shared kernels and runtime | Managed, connection-file, and Jupyter Server kernels share the same warm-kernel lifecycle; external kernels survive detach/timeout/cancel, external activity refreshes idle/LRU state, and tracking invalidates on external execution, death, restart, or session change. Runtime tools, DAP debug, kernel snapshot/event RPC, connection-file validation, and binary Jupyter Server frames are covered by unit and integration tests; TUI state helpers, the Solid transform, rendered footer/sidebar/panel frames, and keymap commands are covered by `test/tui.test.ts` and `test/tui-render.test.ts`, while live host rendering remains a manual check | `test/unit/kernel-manager.test.ts`, `test/unit/kernel-lifecycle-regressions.test.ts`, `test/unit/runtime-tools.test.ts`, `test/unit/v2-plugin.test.ts`, `test/tui.test.ts`, `test/tui-render.test.ts`, `python/tests/test_shared_kernel.py`, `python/tests/test_server_kernel.py`, `python/tests/test_runtime_tools.py`, `python/tests/test_runtime_debug.py` |
| Process containment | Helper trees use Linux user/PID namespaces with a parent-death signal; Windows host-launched `ipynb_runner` helpers join a pre-created named parent-owned kill-on-close Job Object through the native addon and assign themselves before serving (helper self-job fallback; no post-spawn PID assignment); macOS uses `PROC_PIDT_SHORTBSDINFO` libproc descendant enumeration with aggregated permission warnings and kqueue parent-exit watching as best-effort with explicit warning fallbacks | `test/unit/process-containment.test.ts`, `test/unit/windows-job.test.ts`, `python/tests/test_ipynb_helper.py`, `python/tests/test_helper_protocol.py` |
| Pure properties | Defaults are pure and keep untouched identity; source splitting, lone-surrogate handling, Markdown truncation/fence closure, and sorted edit overlap rejection match their contracts | `test/unit/notebook-defaults-purity.test.ts`, `test/unit/notebook-text-shape.test.ts`, `test/unit/markdown-safe.test.ts`, `test/unit/truncate.test.ts`, `test/unit/audit-output-format.test.ts`, `test/unit/json-patch-edits.test.ts`, `test/unit/json-patch-fuzz.test.ts` |
| Engine and parser conformance | UTF-16, `Object.keys`, and Temporal behavior are compared with Node/V8 and Bun; attachment handling is checked against `markdown-it-py`, the CommonMark 0.31.2 corpus, and large-cell bounded-parser cases | `test/unit/engine-conformance.test.ts`, `test/unit/commonmark-conformance.test.ts`, `test/unit/commonmark-spec-corpus.test.ts`, `test/unit/attachments.test.ts`, `test/unit/attachments-large.test.ts` |
| LSP notebook synchronization | LSP 3.17 notebook open params use string cell-document URIs from nbformat cell IDs with index fallbacks, versioned `textContent` and `data` for changed cell text/kind (language-only changes are versioned text/data updates because LSP has no in-place languageId field), structural `didOpen`/`didClose` only for added/removed cell documents, validated LSP-integer cell-document version monotonicity, and a monotonic-version RPC open-params response without concatenating virtual text; legacy `document` URIs stay index-based and virtual position mapping remains linear | `test/unit/lsp.test.ts`, `test/unit/lsp-position-scaling.test.ts`, `test/unit/load-document.test.ts`, `test/unit/v2-plugin.test.ts` |
| Failure and lint hygiene | No silent catches in `src/`; no explanatory comments; ast-grep rules reject synchronous child processes, console logging, shell escape hazards, and unsafe casts; Ruff runs the pyproject-configured Python rule set (`F`, `E9`, `B`, `PIE`, `RET`, `ASYNC`) in CI and `scripts-verify.sh` | `test/unit/silence-allowlist.test.ts`, `test/unit/swallowed-failures.test.ts`, `test/unit/release-tooling.test.ts`, `rules/`, `pyproject.toml`, `python/requirements-test.txt`, `bun run lint:ast-grep`, `bun run test:ast-grep` |
| Packaging and release | The release tarball ships the platform-specific native addons (Linux x64/arm64, macOS universal, Windows x64) alongside the derived `python/ipynb_helper/*.py` manifest plus declared runtime files, `SECURITY.md`, and `THIRD_PARTY_NOTICES.md` with the full license/copyright texts for every bundled third-party package (verified against the build metafile and installed license files), excludes internal directories, imports the addon and export map under Bun (the published bundle is Bun-targeted and not Node-compatible), and typechecks a consumer; CI pins third-party actions to full commit SHAs and shares `.github/actions/setup-test-env` across test/platform jobs; pull-request branch protection excludes mutation so PR CI stays fast, `.github/workflows/mutation.yml` runs both mutation suites in parallel for `Mutation tests (TypeScript)` and `Mutation tests (Python)` on pushes to `main`, nightly, and manual dispatch, and publish gates require the protected checks plus both mutation checks | `scripts/prepack-check.ts`, `scripts/tarball-smoke.mjs`, `test/unit/package-documentation.test.ts`, `test/unit/third-party-notices.test.ts`, `.github/workflows/ci.yml`, `.github/workflows/mutation.yml`, `.github/workflows/publish.yml`, `.github/actions/setup-test-env/action.yml`, `test/unit/release-tooling.test.ts`, `scripts/check-release-gates.py` |
| Performance and mutation | Write scaling, hot-path, and allocation budgets are asserted by budgeted scripts; Stryker mutates ten deterministic TypeScript modules (execution-order, paths, fs-errors, JSON-patch failure/model/parse/equal/format, truncate, markdown-safe) with focused tests and a 75% break threshold; mutmut mutates six Python helper modules (env, one_shot, outputs, protocol, serve_request, validation) with focused pytest coverage, clears stale cache before runs, rejects uncovered mutants or missing configured-module metadata, reruns on dependency/helper source changes, and gates at 75%; `.github/workflows/mutation.yml` runs the TypeScript and Python mutations in parallel off pull requests | `scripts/bench-writes.ts`, `scripts/bench-hotpaths.ts`, `scripts/bench-alloc.ts`, `scripts/check-mutation.py`, `stryker.config.json`, `pyproject.toml`, `.github/workflows/mutation.yml`, `test/unit/json-patch-internals.test.ts`, `python/tests/test_ipynb_helper.py`, `python/tests/test_helper_protocol.py` |

`./scripts-verify.sh` runs the local evidence suite: typecheck (including
TUI), typecheck for tests, ast-grep lint and rule tests, Ruff lint,
`bun test --coverage` plus the coverage threshold check, Python pytest,
benchmarks, and both mutation suites. Set `VERIFY_SKIP_MUTATION=1` to skip the
mutation suites for a faster run.

## Write path boundaries

- Existing-notebook writes go through the native addon, which opens the pinned target directory relative to the worktree root, creates/writes/fsyncs a uniquely named temp file with the exact mode, calls the pre-rename hooks and revision re-check against the pinned directory handle, atomically replaces or atomically refuses (`RENAME_NOREPLACE`/`RENAME_EXCL`) the target, re-opens and reads back the target to verify inode/content, checks that the pinned directory still belongs to the worktree, and fsyncs the directory. Native path and job-name inputs reject embedded NUL bytes with `EINVAL` before any OS operation, and active-write temp names truncate the base prefix in UTF-8 bytes to fit the 255-byte component limit while retaining pid/hex uniqueness and recovery.
- Linux/macOS/Windows differ in the OS primitive: Linux uses `renameat2`, macOS `renameatx_np`, Windows opens every child relative to the pinned directory handle with `NtCreateFile`, renames with `NtSetInformationFile(FileRenameInformation)` and `RootDirectory`, normalizes handle paths without the `\\?\` prefix, rejects reparse points/escaping handle paths, and maps NTSTATUS/Win32 errors to POSIX-style codes; network/redirector filesystems that do not support rooted operations or a required flag fail explicitly rather than falling back to a path-based rename. FAT/old filesystems without `RENAME_NOREPLACE`/`RENAME_EXCL` likewise fail explicitly.
- The `beforeRename` revision check reads existing bytes through the pinned directory handle (not the mutable path) and runs immediately before rename; abort is rechecked before rename and there is no post-rename cancellation failure. Sidecar quarantine/remove, lease-registry reads/listings/removals/rmdir, diagnostics-temp cleanup, and legacy cleanup operate on native pinned directory handles, and temp cleanup trims only names this call created. Native reads reject non-regular entries (including FIFO swap attempts, with `O_NONBLOCK` on POSIX), multiple hard links, and files over the read limit from the opened descriptor; OS error codes such as `EROFS`/`ENAMETOOLONG` are preserved for diagnostics fallback and error classification.
- A process crash after rename but before directory `fsync` is outside the executable guarantees; the implementation records a warning when `fsync` fails and does not claim durability after a crash. Sidecar quarantine paths are durably journaled in the own lease before the quarantine rename, so a crash between rename and final lease update is recovered on the next cleanup; a failed journal write aborts the quarantine with a warning. Startup maintenance removes stale active-write temps older than one hour within bounded pinned-directory traversal limits.
- Reads and writes refuse a target with `nlink > 1`, so a hard link placed inside the worktree cannot alias an outside inode. Creating a link after the check remains outside the kernel rename operation's scope.
- `allowOutsideWorktree` explicitly opens the target’s existing ancestor as the write root; with it disabled the target directory must remain under the resolved worktree root. Bare `python`/`pyright` names are resolved to absolute PATH entries before spawning.

## Kernel protocol boundaries

- ZMQ sockets, nbclient internals, output memory growth, and real timing are outside deterministic unit-test control; tests cover the observable protocol and use the real helper/Jupyter where available.
- On Linux, helper process trees run inside an unprivileged user/PID namespace (`unshare --user --map-current-user --pid --fork --kill-child=SIGKILL`, which maps the invoking UID/GID into the namespace, with `setpriv --pdeathsig KILL` for parent-death cleanup). The namespace init exits when the helper exits, so the kernel and all descendants are destroyed by the kernel; double-fork/setsid cannot escape the namespace. Tool availability is probed by actually running a contained no-op, so `ipynb_doctor` reports `linux-pidns` only when the namespace works and `none` otherwise. Host-side cleanup kills the namespace supervisor/process group instead of treating the namespace-local kernel PID as a host PID; the helper maps namespace PIDs to host PIDs for reporting, maps host `/proc` descendants back into namespace PIDs for internal cleanup, and the parent watchdog watches the host parent when the helper is PID 1.
- On Windows, the host plugin creates a uniquely named Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` through the native N-API addon before spawning an `ipynb_runner` helper, passes its name through `OPENCODE_IPYNB_WINDOWS_JOB_NAME`, and keeps the sole job handle; the spawned Python helper opens that named job, assigns itself before serving, and closes its handle, so no post-spawn raw-PID assignment or PID-reuse kill race exists. Kill/exit/error paths terminate and close the host handle with a bounded immediate close retry, and creation/open/assignment/termination/close failures are reported through warning callbacks. If the parent plugin or Node process dies, the OS closes the last job handle and the kernel kills the job's processes. Raw-PID `taskkill` remains as a fallback for job-unattached/pre-join cleanup and is called after job termination, so the guarantee is elimination of the post-spawn PID assignment race rather than every raw-PID fallback. If the parent job is absent/unavailable/restricted, the helper falls back to creating and assigning its own kill-on-close Job Object (standalone/direct use and defense-in-depth); an outer job that forbids nested assignment can defeat both the parent-job join and the self-job assignment, leaving only the outer job as the boundary. Processes created by unrelated WMI/provider launch paths can remain outside the job boundary. Python dependency probes and pyright spawns are not assigned to this parent job and rely on timeout/taskkill cleanup.
- On macOS, no unprivileged kernel containment primitive exists; the helper discovers descendants via libproc (`proc_listpids`/`proc_pidinfo(PROC_PIDT_SHORTBSDINFO)`) instead of spawning `/bin/ps` when available, aggregates cross-UID permission errors into one warning (rather than flooding stderr), bounds enumeration, and falls back to a bounded `/bin/ps` read (5 s timeout and 1 MB output cap) with a reported warning if libproc is unavailable or fails. The helper's parent watchdog uses `select.kqueue` with `EVFILT_PROC`/`NOTE_EXIT` and a 0.25s timeout so parent death wakes immediately and stdin closure is noticed, falling back to the previous polling loop with a reported warning if kqueue setup or waiting fails. Cleanup still uses process-group/descendant-tree signalling and remains best-effort: `launchd` only kills the job process group when a job exits (a `setsid` child can leave it), and EndpointSecurity/SystemExtension requires privileged entitlements, so this remains an OS boundary rather than a claim of kernel-enforced cleanup.
- Kernel request settlement, abort isolation, death recovery, forged-response refusal, queued shutdown preemption, cancel-id bounds, and warning-ring bounds are pinned by the tests named in the matrix.

## Pure property boundaries

- UTF-16 and fence behavior is pinned by executable tests over the shipped
  helpers: lone-surrogate replacement uses the engine's `toWellFormed`,
  truncation bounds and closing-fence behavior are checked directly, and
  differential tests compare `Object.keys` and Temporal operations against the
  installed Node/V8 and Bun engines. This is conformance testing of the actual
  implementations, not a refinement claim.
- Sorted edit acceptance (`start <= stop`, non-overlapping lists) is checked by
  deterministic cases plus randomized fuzz tests; invalid ranges are rejected
  by the production guard.
- CommonMark parsing is checked by parser conformance and the full 652-example
  CommonMark 0.31.2 corpus, not by a separate parser implementation model.

## Additional hardening and cross-checks

- Sidecar ownership uses per-scope lease files (PID/start identity + token),
  live-owner retention, stale-lease scavenging, durable pre-registered quarantine
  journaling, and startup cleanup; quarantine removal verifies content hashes
  and warns/retains failed restores. Startup maintenance also scavenges stale
  active-write temp files through pinned directory handles with age, ownership,
  link-count, depth, and entry bounds.
- Existing-notebook JSON patching uses a lossless span-based parser with raw
  literal tokens: untouched numbers/strings/escapes/whitespace stay
  byte-identical; `-0`, non-finite values, sparse arrays, BigInt/undefined/cycles,
  and malformed existing JSON fail explicitly; there is no whole-file fallback
  rewrite for existing notebooks.
- Diagnostics-temp scavenging runs for the session directory and OS temp
  directory at startup and for the notebook's directory on each diagnostic
  run, so stale temps in nested notebook directories are removed on the next
  diagnostic run there.
- `includeFullTraceback` bypasses the traceback cap and the outer Markdown
  truncation, but per-stream and per-display `maxOutputChars` limits still
  apply; it is not a general disable for output limits.
- Linux/macOS/Windows export, notebook, sidecar, lease, and diagnostics-temp writes use the native pinned-directory primitives above; post-open directory movement is checked through the pinned handle path and fails when it leaves the worktree. Sidecar ownership uses per-scope lease files serialized per lease file with PID/start identity and startup scavenging; lease-registry reads/removals, quarantine removal, and legacy `.opencode/ipynb-lsp` cleanup use native pinned-directory handles for listing/stat/read/rename/unlink/rmdir. Diagnostics temp creation validates existing owner/mode/link-count under the pinned directory before atomic replacement, cleanup unlinks through the pinned directory handle, and stale temp scavenging uses pinned list/stat/unlink.
- Cancellation is rechecked after each permission prompt and before Python
  probes/spawns in export, LSP materialize, run, inspect, and repro; aborted
  export output-path writes perform no filesystem changes. LSP materialize
  checks abort at entry, after permission prompts, and before lease/sidecar
  commit; if abort occurs during the lease rename after sidecar placement, the
  sidecar may remain without an owner lease (pinned by
  `test/unit/virtual-materialize.test.ts`).
  `ipynb_inspect checkMissingPackages=true` fails explicitly when Python is
  unavailable, Markdown fences follow the notebook language, reproducibility
  detects standalone `random.seed()` alongside NumPy seeding, doctor reports
  env-sourced interpreters, pyright/LSP diagnostics, and TUI peer availability
  accurately (`test/unit/doctor-diagnostics.test.ts`), and output-only edits
  skip sidecar and diagnostics work.
- 50 MiB read guard: a sparse oversized notebook is rejected from `stat` in
  under 2 s without reading its body; a file that grows between `stat` and the
  bounded read is rejected instead of truncated.
- Integer-like and astral write round-trips, randomized overlap rejection, and
  lone-surrogate normalization are executable cross-checks alongside the
  property tests.

## Accepted verification boundaries

The executable checks above cover the findings from the independent audits in
this scope. The boundaries below require an external environment or are
explicitly outside the product contract; each has an executable check, a CI
job, or a documented disposition.

- Host permission prompts and OpenCode session lifecycle.
- Windows network/redirector filesystems that do not support rooted NT
  operations fail closed; macOS filesystem spelling remains
  case-insensitive.
- Real nbclient/Jupyter kernel behavior and process cleanup after `setsid`;
  Linux PID-namespace containment covers descendants; Windows host-launched
  `ipynb_runner` helpers join a pre-created named parent-owned kill-on-close Job
  Object through the native addon and assign themselves before serving (with
  helper self-job fallback; outer jobs forbidding nesting can defeat both),
  while unrelated WMI/provider-launched processes can remain outside the job
  boundary and Python probes/pyright rely on timeout/taskkill cleanup; macOS
  uses kqueue parent watching and `PROC_PIDT_SHORTBSDINFO` libproc descendant
  enumeration as best-effort because no unprivileged kernel containment
  primitive exists.
- `ipynb_lsp` diagnostics when pyright is absent, times out, or returns output
  the wrapper cannot parse (reported as skipped, never as clean). The built-in
  pyright CLI and file-based materialization analyze the whole concatenated
  notebook on any code change; notebook-aware servers can consume the RPC
  `notebookDocument` open params and `diffNotebookDocuments` cell-level changes,
  and are responsible for their own incremental analysis.
- Memory exhaustion at the 50 MiB notebook limit: the read path rejects an
  oversized file from `stat` in under 2 s without allocating its body, and the
  sidecar path uses a bounded read; adversarial allocation after the guard is
  not a CI test.
- npm tarball installation and import resolution; the smoke checks file
  presence, ships `THIRD_PARTY_NOTICES.md` with the full bundled license texts
  and verifies it matches the checked-in notices, and runs runtime imports
  through the `server.js` export map and package exports under Bun (the
  published bundle targets Bun `>=1.4.4` and is not importable under Node), plus
  a TypeScript consumer compile with `tsc --noEmit`.
- Cross-platform native release binaries are built on each platform in the
  publish workflow (Linux in digest-pinned `manylinux_2_28` images with
  checksum-verified Node headers, macOS universal targeting macOS 11.0, Windows
  x64). Each build job verifies the binary format/architecture and loads the
  host artifact; prepack validates ELF/PE machines and Mach-O universal slices
  plus deployment targets, checks the packed file set excludes untagged addons,
  and the tarball smoke test loads the installed host platform-tagged addon and
  runs plugin setup/cleanup through the packaged loader under Bun. The local
  prepack path validates and exercises the host addon and verifies the
  third-party notice inventory and full license texts against the exact
  packages bundled by `bun build`.
- GitHub branch protection and release-gate checks; the gate reads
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
  The repository treats the engine binary as conformance-only: a separate
  engine model is not part of the product contract and is not claimed.
- Attachment expansion uses `mdast`/`micromark` (CommonMark) node positions for
  images, including full/collapsed/shortcut reference images (a reference
  definition is rewritten once rather than duplicated per occurrence), so inline
  code, fences, HTML blocks, lists, and blockquotes are classified by the parser
  rather than by a scanner. Conformance is differentially checked against
  `markdown-it-py` (mandatory in CI), and the attachment probes run against all
  652 examples of the CommonMark 0.31.2 corpus; the bounded parser-input rules
  are listed below.
- Write confinement uses the native N-API pinned-directory addon on Linux,
  macOS, and Windows; unsupported filesystems/remote redirectors fail closed
  rather than falling back to path revalidation. Linux/macOS child operations
  are directory-fd relative; Windows child operations use `NtCreateFile` relative
  to the pinned directory handle, reject reparse points/escaping handle paths,
  and rename with `RootDirectory`. Permission pattern glob semantics remain
  host-defined; the plugin sends lexical and real aliases without escaping glob
  metacharacters in file names.
- Attachment expansion parses CommonMark with `mdast`/`micromark`; inline code, fences, indented code, HTML blocks, lists, blockquotes, and reference images are classified by the parser with no split-boundary approximation. Inputs are accepted only up to 2,000,000 characters, 50,000 lines, 16,384 inline delimiter characters, 1,024 repeated delimiter characters, 16,384 container markers, 512 container markers on one line, 640 indentation columns before any container marker on a line, 1,024 inline `](` link/image closers, and 2,048 `![` image markers; cells over 300,000 characters also cap angle-bracket (`<`) markers at 16,384; inputs exceeding any limit are returned unchanged (read-only fail-closed guard; no source rewriting). CommonMark conformance is differentially checked against `markdown-it-py` (mandatory in CI), and all 652 examples of the CommonMark 0.31.2 corpus run through the attachment probe. HTML `<img>` tags are rewritten in raw HTML blocks, with comments and script/style/textarea/title contents skipped; HTML entities use the complete named-character-reference table plus HTML5 numeric rules, and unquoted `src` attributes are quoted on rewrite. Attachment names decode percent escapes with a structured result; malformed/invalid-UTF-8 escapes leave the attachment URL untouched and are tested.
- Filesystems that report `dev`/`ino` as zero cannot be bound by inode identity.
  On Linux, reads resolve `/proc/self/fd/<fd>` for the opened handle and require
  it to stay inside the worktree. On macOS such reads are refused. On Windows
  they re-open the resolved path and compare the bytes with the opened handle;
  a concurrent directory-junction swap remains inside the documented Windows
  junction/symlink boundary. Writes use a content read-back of the just-written
  size in the same situation.

## Test and CI reporting caveats

- POSIX-only filesystem/permission tests use `skipIf`, so Windows runs report
  them as skipped instead of passed. The Windows check therefore proves
  typecheck and the platform-neutral subset, not POSIX symlink semantics.
- Root-only permission-denial tests use `skipIf` as well; they run on the
  non-root Linux CI jobs.
- Bun's coverage reporter exposes functions and lines only. CI and
  `scripts-verify.sh` generate `lcov` data; the gate computes aggregate
  functions/lines over `src/` records only, enforces a per-source-file line
  floor, and fails when any `src/**/*.ts` or `src/**/*.tsx` file is absent
  from the report because no test loaded it. `test/tui-render.test.ts` renders
  the real `src/tui.tsx` slots (footer, sidebar, panel) and executes their
  keymap commands, so `src/tui.tsx` has a coverage row and per-file floor;
  live host rendering remains a manual check. Branch coverage is not available
  from this runner.
- Pull-request CI runs the fast test, lint, coverage, benchmark, build, and
  pack gates; it does not run the mutation suites. `.github/workflows/mutation.yml`
  runs `Mutation tests (TypeScript)` and `Mutation tests (Python)` in parallel
  on pushes to `main`, a nightly schedule, and manual dispatch. Branch
  protection does not require mutation checks on pull requests, but the
  publish gate `scripts/check-release-gates.py` still requires both mutation
  checks alongside the protected checks.
- The macOS and Windows platform jobs run the same Bun suite plus Python helper
  pytest; macOS adds conditional real libproc/kqueue smoke tests and
  case-insensitive path alias coverage (when the temp filesystem is
  case-insensitive), while Windows adds conditional NTFS junction confinement
  and named-job integration coverage. POSIX-only `ps`/select tests are skipped
  on Windows.
