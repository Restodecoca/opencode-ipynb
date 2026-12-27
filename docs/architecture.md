# Architecture

`opencode-ipynb` is a V2-only OpenCode plugin for Jupyter notebooks. This
document is the map for maintenance work; the public usage guide is
[`../README.md`](../README.md).

## Lifecycle

`dist/index.js` (compiled from `src/index.ts` → `src/plugin.ts`) is the real
entrypoint resolved through the package `exports` map. `server.js` is the
compatibility fallback for a directory string without package resolution; it
re-exports `dist/index.js`. The published bundle is built with
`bun build --target=bun` and requires Bun `>=1.4.4` (the OpenCode 2 host
runtime); it is not Node.js-compatible, and Node is used only as a
build/test/packaging toolchain (native addon/node-gyp, npm packing, and
test/engine tooling), never at runtime. `package.json` declares only the `bun`
engine.

`src/plugin.ts` is intentionally limited to lifecycle wiring:

1. Parse and normalize per-instance options (`src/plugin-options.ts`).
2. Register the 23 tools through `src/plugin-v2.ts` and
   `src/registrations.ts`.
3. Expose the RPC contract (`src/rpc.ts`): `kernel`, `document`,
   `notebookDocument`, and the `kernelChanged`/`changed` events.
4. Install the `execute.after` hook.
5. Dispose hooks, RPC, tools, materialized LSP files, and scoped kernels.

Tool definitions and permission names live in `src/registrations.ts`; the
pure changed/no-op rules and result-text helpers live in
`src/notebook-hooks.ts`. Keep new hook logic there unless it needs lifecycle
state.

## Tools and permissions

Every tool is a `ToolDefinition` built with the internal `tool()` helper:
Zod args are converted to JSON Schema by `src/plugin-v2.ts`, and the tool runs
as a native OpenCode tool (`codemode: false`) so permission prompts attach to
the real call.

- Always-mutating tools declare `permission: "edit"`; mixed tools (`ipynb_outputs`, `ipynb_export`, `ipynb_import`) assert `edit` only on their write branches.
- `ipynb_run` declares `"shell"`.
- `ipynb_lsp` declares `"lsp"`; its `materialize` branch additionally calls
  `ctx.permission.assert` with action `edit` for the sidecar path, and
  diagnostics asks `edit` for its temp file.
- `ipynb_create` writes new nbformat 4.5 notebooks and `ipynb_import` converts Jupytext percent scripts through the create service.
- Read-only tools (`ipynb_inspect`, `ipynb_read`, `ipynb_repro`) declare `read`;
  mixed tools assert `read`/`edit` per branch.
- Tool executors must call `rethrowPermissionDenied` in their catch blocks so a
  host rejection is not turned into normal tool content.

`src/plugin-v2.ts` maps `context.ask()` to the V2 permission domain and
`context.progress()` to metadata. Do not bypass it.

## Services and file safety

`src/services/` contains the Effect programs/services. `buildServices(ctx)` creates
per-call instances but shares module-level state where required:

- `PathService`: resolves paths and rejects traversal/symlink escapes.
- `NotebookFileService`: validates notebooks, serializes writes by **real
  path** (so symlink aliases share a lock), and pins the real path inside the
  worktree before reading/writing. Writes use the native pinned-directory addon
  (exclusive temp, fsync, inode/content verification, atomic rename/replace)
  and fail closed when the platform primitive is unavailable. The zod schemas are **validation-only**: reads return the raw `JSON.parse`
  object, and `src/utils/json-patch/index.ts` splices only the changed values into the
  stored text, so untouched bytes keep their layout (indentation, inline arrays,
  escapes, number literals, line endings). Do not write `parsed.data`;
  `z.object` rebuilds its output in declaration order and reflows the notebook
  (issue #2). Keep `test/unit/notebook-write-order.test.ts` and
  `test/unit/notebook-layout.test.ts` green.
- `NotebookEditService`, `NotebookExecutionService`, `NotebookReadService`,
  etc.: feature logic. `NotebookEditService.editCell` returns the in-memory
  notebook plus cell metadata and a `changed` flag internally; the tool layer
  exposes only a concise confirmation, never the source or a diff.
- `PythonService` instances are shared by option identity; kernel managers are
  scoped per plugin instance/context.

Every write returns a `WriteOutcome` from `writeAtomic` (`patched` for existing
notebooks, `fallback` for new notebooks requiring canonical serialization). All
writers surface `writeMode` metadata (with optional `writeModeReason` when an
outcome carries one); existing notebooks use lossless span parsing and fail
explicitly rather than silently rewriting.
Cross-cutting failures flow through `src/utils/warnings.ts` (`WarningSink`) into
tool output text and `metadata.warnings`; kill-path and shell-refusal failures
are recorded the same way (`cleanup`, `shell-command`), and `ipynb_doctor`
reports an invalid `OPENCODE_IPYNB_OPTIONS` through the services'
`envOptionsError`. Swallowed failures are forbidden; the empty allowlist in
`test/unit/silence-allowlist.test.ts` enforces it across `src/`.

Large services keep their public entry modules while delegating to focused
modules grouped by feature directories: `services/notebook-file/`
(`NotebookFileService`, `notebook-file-{read,write,serialize}`,
`notebook-validation`), `services/notebook-edit/` (`NotebookEditService`,
`notebook-edit-{build,edit,insert,delete,move,impl}`), `services/notebook-output/`
(`NotebookOutputService`, `notebook-output-{list,read,clear}`),
`services/execution/` (`NotebookExecutionService`,
`execution-{one-shot,truncate,shapes,skip,result,save,env-report}`),
`services/kernel/` (`KernelManager`, `kernel-{process,execution,scope-budget,types}`),
`services/path/` (`PathService`, `path-{resolution,confinement,write}`),
`services/python/` (`PythonService`, `python-{probe,runtime}`),
`virtual-materialize/` (`index.ts` plus cleanup/lease/sidecar/write),
`utils/json-patch/`, `utils/fs/`, `utils/process/`, `format/notebook/`,
`format/attachments/`, diagnostics
(`diagnostic-{temp,pyright}`, `notebook-sanitize`, `notebook-pyright`), native
storage/containment (`native/src/`, `utils/fs/native-fs`,
`utils/fs/native-fs-addon`, `utils/process/process-containment`,
`utils/process/windows-job`, `utils/process/windows` and per-OS helpers), plugin
maintenance (`plugin-maintenance.ts`), and the Python helper
(`python/ipynb_helper/*`). Keep original module re-exports intact for callers
and tests.

Attachment expansion uses one bounded full CommonMark parse. Inputs up to
2,000,000 characters and 50,000 lines pass the structural guard (16,384 inline
delimiter characters, 1,024 repeated delimiter characters, 16,384 container
markers, 512 container markers per line, 640 indentation columns before any
container marker on a line, 1,024 inline `](` link/image closers, and 2,048
`![` image markers) and are parsed with the exact
`mdast`/`micromark` pipeline; definitions, code ranges, raw-text state, and
replacements therefore follow CommonMark semantics without split-boundary
approximations. Replacements are sorted/applied against the full source with
BOM/CRLF/CR offsets preserved. Inputs exceeding any character, line, angle
(16,384 `<` markers for cells over 300,000 characters), or structural limit
return the original source unchanged (fail-closed).

Path checks happen before work, and existing-notebook/export/sidecar writes
use the native N-API addon to pin the target directory (dirfd on POSIX, directory
handle on Windows), create exclusive temp files, fsync, verify inode/content,
and atomically rename/replace or refuse (`RENAME_NOREPLACE`/`RENAME_EXCL`).
The pinned handle is rechecked against the worktree before and after placement;
unsupported filesystems/platforms fail closed rather than falling back to a
path-based race. Reads still resolve and verify real paths and identities. The
write region is uninterruptible and locks are released only after rename
settlement. Bare `python` and `pyright` names are resolved to absolute PATH
entries before spawning; relative configured paths are rejected. Native path
and job-name inputs reject embedded NUL bytes before any OS operation, and
active-write temp names are kept within the 255-byte component limit by
truncating the base prefix in UTF-8 bytes.

Helper process trees are contained per OS: Linux uses probed
`setpriv`/`unshare --user --map-current-user` user/PID namespaces (UID/GID mapped
to the invoking user) with a parent-death signal; Windows
creates a uniquely named parent-owned kill-on-close Job Object via the native
addon (`windows-job`) before spawn, passes its name through the environment, and
the helper joins/assigns itself before serving while the host keeps the sole
handle (helper self-job fallback); macOS uses bounded libproc
`PROC_PIDT_SHORTBSDINFO` descendant discovery and kqueue parent-exit watching and
remains best-effort. Containment failures are routed through warning callbacks,
and the exact OS boundaries are recorded in `docs/assurance.md`.

## LSP

The notebook is never sent to pyright as JSON. `src/lsp.ts` builds one virtual
Python document from code cells, and `toCellPosition`/`toVirtualPosition` map
positions both ways. It also builds LSP 3.17 `notebookDocument` open params
(`buildNotebookDocumentOpenParams`) and full snapshots (`buildNotebookDocument`)
with cell URI strings from nbformat cell ids (`#cell-id=<encoded>`), falling
back to `#cell-index=<index>` for cells without ids and disambiguating duplicate
ids; legacy virtual documents keep `#cell=<index>` URIs. `diffNotebookDocuments`
emits `cells.structure.array` with string cell URIs and `didOpen`/`didClose` only
for added/removed cell documents, `cells.data` for changed cell kind
properties, and versioned `cells.textContent` updates of the shape
`{ document: { uri, version }, changes: [{ text }] }` for changed cells
(language-only changes, which LSP 3.17 cannot express in place, also include a
`cells.data` update plus a versioned full-text replacement and require the
consumer to reopen the cell document if it needs the new `languageId`); cell
document versions are validated as LSP integers and must increase on
content/language changes. The RPC exposes open params as `notebookDocument`
without building the concatenated virtual text.

There are two virtual-document consumers:

- `src/notebook-diagnostics.ts` runs the pyright CLI on the virtual document,
  filters errors, maps them to cells, and formats a wrapper-compatible block
  (the external plugin does not parse blocks from other plugins):
  `LSP errors detected in this file, please fix:` plus
  `<diagnostics file="...">ERROR [cell N, line L:C] ...</diagnostics>`.
  Lines/characters are 1-based in text; `metadata.notebookDiagnostics` keeps
  0-based cell-local positions (`cellIndex`, `line`, `character`, `endLine`,
  `endCharacter`), not an LSP `range` object. `ipynb_lsp operation=materialize` is the exception: its
  `metadata.cells` start/end lines are 1-based for the external `lsp` tool.
- `src/virtual-materialize/index.ts` writes the same virtual document (with IPython
  magics blanked) next to the notebook (inside the session directory) so an external `lsp` tool can
  answer hover/definition/references/symbols. The writer and cleanup reject
  symlinked ancestors/targets outside the session directory and replace
  symlinks safely. The `execute.after` hook refreshes an existing sidecar after
  edits.

`ipynb_lsp` diagnostics is a built-in fallback; materialization is deliberately
a two-step workflow (`ipynb_lsp` → external `lsp`) because OpenCode 2 has no
native LSP runtime and the external plugin only understands real files.
Third-party notebook-aware servers can consume `notebookDocument` open params
and `diffNotebookDocuments` changes over the RPC instead of the concatenated
file.

## Options and precedence

Options are validated once per plugin instance. `OPENCODE_IPYNB_PYTHON` wins
over `pythonPath`. `OPENCODE_IPYNB_OPTIONS` is the exception: it is a
process-global JSON override that replaces the whole options object. Other
options are per instance.
Warm kernel managers are keyed by plugin scope, session, directory and runtime
options. Managers share a per-plugin `warmKernelMaxKernels` budget and apply
`warmKernelIdleTimeoutMs` (idle reaping and LRU eviction skip kernels with
in-flight requests or external/busy activity, and that activity does not count
against the eviction cap). `range` and `from` executions reuse the warm kernel too;
`workingDirectory` remains rejected for warm kernels.

The `kernel` RPC and agent tools use the same manager and permission service.
`kernelChanged` carries the session ID; the TUI fetches a fresh snapshot
instead of receiving credentials or notebook outputs. The helper uses
`mode: "runtime"` for live queries, scratch code and debug operations.
Managed kernels belong to the helper. Local and WebSocket attachments own
only their client channels. A second subscriber observes external activity;
kernel session and execution counters invalidate per-cell tracking.

## Tests and packaging

- Unit tests cover services, path/symlink behavior, locks, diagnostics
  mapping, materialization safety, hooks, and the V2 adapter. The evidence
  matrix and accepted boundaries are in `docs/assurance.md`.
- `bun run build` removes `dist/` first, builds `index`, `lsp`, and `rpc` with
  `--target=bun`, builds the Solid TUI through `scripts/build-tui.mjs`, and
  emits declarations. `server.js`, `dist/lsp.js`, `dist/rpc.js`, and
  `dist/tui.js` are part of the package contract. `scripts/prepack-check.ts`
  and `scripts/tarball-smoke.mjs` derive the shipped helper manifest from
  `python/ipynb_helper/*.py`, verify that `THIRD_PARTY_NOTICES.md` covers every
  third-party package bundled by `bun build` with its version, SPDX identifier,
  and full license text from the installed package, and smoke-test the
  installed tarball under Bun (including the shipped notices and the Bun-only
  runtime). `scripts/native-binary.mjs`
  validates ELF/PE platform machines and Mach-O universal slices plus the
  macOS 11.0 deployment target; `scripts/verify-native.mjs` also loads the host
  artifact in each release build job before upload.

## Known technical debt

- The services are developed and tested against Effect **4.1.5**. Effect is
  declared as a `peerDependency` with range `^4.0.0` so the host and the plugin
  share one Effect runtime; the build marks `effect` (and `effect/*`) external
  and never bundles it into `dist`. The OpenCode V2 SDK peer dependency is
  `@opencode/plugin` `^2.4.0` (tested with 2.4.1); the bundle is Bun-only and
  targets Bun `>=1.4.4`. Keep the API usage on the Effect 4 surface
  (`Effect.gen`, `Cause.findErrorOption`, `Data.TaggedError`, etc.). Services
  are plain constructors returned to the tool layer; they are not registered in
  a `Context`/`Layer` because every tool call builds a context-scoped instance.
- Explanatory comments are not used in `src/`; behaviour is pinned by tests,
  public types, and `docs/`. The intent behind a non-obvious branch belongs in a
  test name.
- Verification is executable. `test/unit/` and `test/integration/` pin write
  locking, save/recheck, atomic replacement, kernel request lifecycle, warning
  reporting, UTF-16/truncation, edit sorting, and CommonMark conformance.
  `docs/assurance.md` maps each guarantee to its tests or tooling and states
  the boundaries; `scripts-verify.sh` runs the local evidence suite (typecheck,
  ast-grep, coverage-gated tests, Python pytest, benchmarks, and mutation).
  Pull-request CI runs the fast test, lint, coverage, benchmark, and package
  gates; `.github/workflows/mutation.yml` runs the TypeScript and Python
  mutation suites separately on pushes to `main`, a nightly schedule, and
  manual dispatch, and releases require both mutation checks.
- Custom tool names cannot use OpenCode's native edit renderer; the plugin
  keeps edit results concise instead of shipping a renderer patch.
- Materialization for the external `lsp` tool is file-based; the RPC exposes
  LSP 3.17 notebook open params and cell-level diffs for notebook-aware clients,
  while the built-in pyright CLI diagnostics still analyze the whole virtual
  file.

## Coordinate systems

- Tool arguments use a **0-based** `cellIndex` everywhere.
- Human-readable diagnostics print `cell <0-based index>, line L:C` with
  **1-based** line and character.
- The external `lsp` tool (`opencode-v2-lsp-support`) takes **1-based**
  line/character positions and converts them to LSP's 0-based positions.
- RPC `document` cells and `metadata.notebookDiagnostics` use **0-based**
  cell-local positions. `metadata.cells` from `materialize` is **1-based**
  because it is consumed by the external `lsp` tool.

These are boundary conventions, not conflicting values; conversions happen in
`src/lsp.ts` and `src/notebook-diagnostics.ts`.

## Known limitations

- Sidecar ownership now uses per-scope lease files (PID/start identity + token),
  live-owner retention, stale-lease scavenging, and startup cleanup; materialization
  is still limited to the session directory (the root used by the external `lsp`
  tool).
- Startup maintenance scavenges stale active-write temps matching
  `.<base>.<pid>.<hex>.tmp` (the base prefix is truncated in UTF-8 bytes so the
  full name fits the 255-byte component limit) across the session directory (bounded depth/entry
  traversal through pinned directory handles, age > 1 hour, regular files with
  one link and matching uid where available); fresh temps and non-regular/
  hardlinked entries are left untouched. Diagnostics temp files under nested
  notebook directories are scavenged on the next diagnostic run rather than
  only by the top-level startup scan. Sidecar cleanup pre-registers each planned
  quarantine path in the own lease before renaming, so a crash between the
  quarantine rename and final lease write is recovered by the next cleanup
  (including a bounded pinned search when the parent directory moved inside
  the session root); if that journal write itself fails, the cleanup aborts
  the quarantine with a warning instead of risking an unregistered `.tmp`.
- Linux process containment requires `unshare` (including `--map-current-user`
  UID/GID mapping) and `setpriv` to be present and usable (probed; reported as
  `containment: none` otherwise). Windows creates a
  uniquely named parent-owned kill-on-close Job Object through the native addon
  (`windows-job`) before spawning an `ipynb_runner` helper, passes its name via
  the environment, and the helper joins/assigns itself before serving while the
  host keeps the sole handle; kill/exit/error terminate and close it (retrying
  failed closes). The helper's self-assigned Job Object is the fallback when the
  parent job is absent or restricted; an outer job forbidding nesting can defeat
  both assignments and remains an OS boundary, as do unrelated WMI/provider
  launches. Python dependency probes and pyright are outside that parent-job
  scope and rely on timeout/taskkill cleanup. macOS uses bounded libproc
  `PROC_PIDT_SHORTBSDINFO` enumeration with aggregated cross-UID warnings and a
  bounded `/bin/ps` fallback, plus a kqueue (`EVFILT_PROC`/`NOTE_EXIT`) parent
  watch with polling fallback; it remains `macos-best-effort` because no
  unprivileged kernel containment primitive exists.
