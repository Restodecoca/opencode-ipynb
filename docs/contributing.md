# Contributing

This project is a V2-only OpenCode plugin. Read
[`architecture.md`](./architecture.md) first; it explains the module boundaries
and the non-obvious file-safety/LSP rules.

## Setup

`bun run build` also needs Node (it clears `dist/` with `node -e`); CI installs it with `actions/setup-node`. Building the native addon needs a C compiler (`cc`/clang; MSVC via `node-gyp` on Windows) and is run automatically by `bun test`'s preload, `bun run build:native`, and `prepack`.

The published package is **Bun-only at runtime**: `dist/` is built with `bun build --target=bun`, `package.json` declares `engines.bun >=1.4.4`, and `scripts/tarball-smoke.mjs` runs under Bun (it rejects a non-Bun invocation). Node is used only as a build/test/packaging toolchain and cannot import the published bundle. The plugin targets `@opencode/plugin` `^2.4.0` (tested with 2.4.1).

```bash
bun install
python3 -m venv .venv
.venv/bin/pip install -r python/requirements-test.txt
.venv/bin/pip install -r python/requirements-mutation.txt
```

Pyright is only needed for `ipynb_lsp` diagnostics and the post-edit hook;
execution works without it. Install it with `uv tool install pyright` or
`npm i -g pyright`, or set `pyrightPath`.

The plugin never installs Python packages at runtime. Tests that only touch
the edit/read services do not need Jupyter; execution tests use the venv and
skip when it is unavailable.

## Commands

```bash
bun run typecheck
bun run typecheck:tui
bun run typecheck:tests
.venv/bin/python -m ruff check python/
PATH="$PWD/.venv/bin:$PATH" bun test
bun run build
npm pack --dry-run
./scripts-verify.sh
```

- `bun run build:native` builds `native/build/<platform-tag>/opencode_ipynb_native.node` (`linux-x64`/`linux-arm64`, `darwin` universal or host thin locally, `win32-x64`); `bun run build` deletes `dist/` first; do not commit stale declaration files or built native binaries (a release package stages platform binaries separately, and the loader does not use an untagged root addon).
- `bun test` runs all unit/integration suites. Some execution tests are
  skipped when the venv is missing. `test/tui-render.test.ts` renders the TUI
  slot frames with `@opentui/solid` `testRender`; `bunfig.toml` preloads
  `@opentui/solid/preload` and `tsconfig.test.json` sets the Solid JSX runtime
  so tests can import `src/tui.tsx` directly.
- `./scripts-verify.sh` is the local evidence runner: typecheck (including TUI), ast-grep lint
  and rule tests, Ruff lint, `bun test --coverage` with the coverage gate, Python pytest,
  benchmarks, and both mutation suites. Set `VERIFY_SKIP_MUTATION=1` for a
  faster pass without mutation. `docs/assurance.md` maps each guarantee to its
  executable evidence and states the remaining boundaries.
- `.venv/bin/python -m pytest python/tests -q` runs the Python helper
  tests. The setup above installs `pytest` and mutation dependencies
  (`requirements-test.txt` includes `pytest` and `ruff`; `requirements-mutation.txt` adds
  `mutmut`).
- `bun run test:mutation:ts` runs Stryker on the selected deterministic modules
  listed under Mutation testing below.
- `bun run test:mutation:python` runs mutmut on the selected helper modules and
  enforces the 75% mutation-score gate through `scripts/check-mutation.py`
  (which also rejects mutants with no covering tests). `bun run test:mutation`
  runs both gates.
- Use the repository's Bun, not the Windows npm shim, when working from WSL.

## Adding a tool

1. Add `src/tools/<name>.ts` using the internal `tool()` helper.
2. Keep the executor thin: resolve options, call a service, format a concise
   result, and call `rethrowPermissionDenied` in the catch.
3. Register the definition in `src/registrations.ts` and add its permission
   name if it mutates or executes.
4. Update the hook sets in `src/notebook-hooks.ts` if the tool changes the
   notebook or can introduce Python errors.
5. Add unit tests for the service and the tool adapter. Update the README tool
   table and, when behavior changes, `docs/architecture.md`.
6. Run typecheck, tests, and build.

Tool results should be token-efficient. Do not echo the source, old/new
previews, or a diff unless a user-facing feature explicitly requires it.

## Options

Add fields to `PluginOptionsSchema` in `src/plugin-options.ts`, document them in
the README, and add defaults/precedence tests. Per-instance options belong in
`ToolContext.pluginOptions`; never write them to `process.env`. Environment
overrides are centralized: `OPENCODE_IPYNB_PYTHON` wins over the `pythonPath`
option, and `OPENCODE_IPYNB_OPTIONS` replaces the whole options object. Do not
read `process.env` for options inside tools/services.

## Permissions and paths

- Every write or execution must reach the host through `ctx.permission.assert`
  (via the tool context `ask`), and permission failures must propagate. Mixed
  tools may declare no tool-level permission, but every read/write branch asks
  the matching action. Permission resources include both the lexical and real
  path so a symlink alias cannot bypass a deny rule on the target.
- Never bypass `PathService` for notebook I/O; services also pin real paths
  before I/O. Sidecars and pyright temp files are the explicit exception: they
  have their own ancestor/target checks and must never touch notebooks directly.
- Keep per-file locking keyed by the resolved real path so symlink aliases
  serialize.
- When spawning subprocesses, kill the process group on timeout/abort and
  clean temp files in `finally`.
- Do not add a core/OpenCode patch for rendering. Notebook edits are plain
  tools; diagnostics use the LSP-compatible text block and metadata.

## LSP changes

- The virtual document is built by `src/lsp.ts`; keep position mapping
  zero-based internally and one-based in user-facing diagnostic text.
- `buildNotebookDocument`/`buildNotebookDocumentOpenParams`/`diffNotebookDocuments`
  implement the LSP 3.17 notebook snapshot/diff contract: cells carry string
  document URIs, `cells.data` carries cell kind changes, `textContent` documents
  include a version, and cell document versions must increase on
  content/language changes; language-only changes (including raw↔markdown) emit
  data plus a versioned full-text update because LSP 3.17 has no in-place
  languageId field, and consumers must reopen the cell if they need the new
  languageId; never emit unchanged cell text except that language-only case or
  reopen unchanged cell documents. Legacy `document` output keeps
  index-fragment URIs. Keep
  `test/unit/lsp.test.ts` and the RPC coverage in `test/unit/v2-plugin.test.ts`
  green.
- Diagnostics must keep the wrapper shape used by `opencode-v2-lsp-support`:
  `LSP errors detected in ...` and `<diagnostics file="...">`. The inner lines
  add `ERROR [cell N, line L:C]`; the external plugin does not parse blocks
  produced by other plugins, so this is wrapper-compatible, not
  machine-compatible. Keep `metadata.notebookDiagnostics` with
  `cellIndex`/line/character. Do not claim native edit-renderer metadata for
  custom tools.
- Materialized files must stay inside the session directory (the external
  `lsp` tool's root) and must never follow a symlink outside it. They live
  next to the notebook (visible `opencode-ipynb-lsp-<hash>.py`, not a dotfile)
  so pyright resolves sibling imports; dotfiles are excluded by pyright.
  Identity is based on the notebook's real path, not its lexical alias. Keep
  the symlink tests in `test/unit/virtual-materialize.test.ts`, the sibling
  import regression in `test/integration/materialized-imports.test.ts`, and
  the path tests in `test/unit/path-service.test.ts`.
- `opencode-v2-lsp-support` is a separate plugin. Do not import its runtime;
  communicate through the materialized file + its `lsp` tool.
- The full navigation flow is documented in the README: `ipynb_lsp`
  `operation=materialize`, then `lsp` with 1-based positions from the cell map.

## Tests

- `test/unit/` covers services, path/symlink confinement, locks, diagnostics,
  hooks, options, and the V2 adapter.
- `test/integration/` contains execution/reproducibility fixtures and warm
  kernel tests.
- `test/tui.test.ts` pins TUI state helpers and the Solid transform build;
  `test/tui-render.test.ts` renders the real footer, sidebar, and panel slots
  with `@opentui/solid` `testRender` and executes their keymap commands.
- Prefer a failing regression test before a fix. Security tests must cover
  both the normal path and the symlink/escape path.
- Notebook writes must stay byte-stable: keep `test/unit/notebook-write-order.test.ts`
  and `test/unit/notebook-layout.test.ts` green. Services work with the raw
  `JSON.parse` object, never `Schema.parse` output (which reorders keys), keep
  it unmutated (`applyNotebookDefaults` is pure, clones only objects that
  receive defaults, and shares untouched objects), and pass the `format` and
  `previousText` from `readWithText` to `writeAtomic`.
- When changing the hook, test the changed/no-op matrix (`changed: false`,
  output-only clears, failed tools, `save: false`).
- POSIX-only and root-only tests must use `skipIf`; an early `return` would be
  reported as a pass on Windows or root and hide the gap.
- The CI coverage gate consumes Bun's `lcov` output and enforces a 90 %
  aggregate functions/lines threshold over `src/` records only plus a 70 % line
  floor for every `src/` file, including `.tsx` files such as `src/tui.tsx`.
- `test/unit/release-tooling.test.ts` rejects explanatory comments in `src/`,
  checks the release/CI/branch-protection policy, enforces the evidence-runner
  shape, and asserts that removed specification/proof artifacts stay absent.
- `test/unit/third-party-notices.test.ts` verifies that the bundled
  third-party package set matches `THIRD_PARTY_NOTICES.md` and that each exact
  installed license text is reproduced. `test/unit/package-documentation.test.ts`
  checks the Bun-only runtime, peer-range, output schema, and current fixture
  documentation contracts.

## Release checklist

- `bun run typecheck && bun run typecheck:tui && bun run typecheck:tests && .venv/bin/python -m ruff check python/ && bun test && bun run build`
- `npm pack --dry-run` includes `server.js`, `server.d.ts`, `dist/index.js`, `dist/lsp.js`,
  `dist/rpc.js`, `dist/tui.js`, `python/ipynb_runner.py`, `python/ipynb_helper/`,
  `python/requirements.txt`, the tagged
  native addon path for the host platform, `README.md`, `CHANGELOG.md`,
  `LICENSE`, `SECURITY.md`, and `THIRD_PARTY_NOTICES.md` with the full bundled third-party
  license texts; the release workflow verifies all supported platform addons'
  format/architecture/load before publishing.
- Wait for `.github/workflows/mutation.yml` (`Mutation tests (TypeScript)` and
  `Mutation tests (Python)`) to pass on the merged default-branch commit before
  publishing; the publish gate requires both mutation checks.
- Remove stale `dist/` artifacts before packing; the build script does this.
- Update README/docs for any option, permission, or tool change; keep
  `docs/assurance.md` guarantees and boundaries current.
- Keep the package V1-free: no `@opencode-ai/plugin` imports and no V1
  `server()` export.

## Mutation testing

- `stryker.config.json` mutates `src/utils/execution-order.ts`,
  `src/utils/paths.ts`, `src/utils/fs/fs-errors.ts`,
  `src/utils/json-patch/failure.ts`, `src/utils/json-patch/model.ts`,
  `src/utils/json-patch/parse.ts`, `src/utils/json-patch/equal.ts`,
  `src/utils/json-patch/format.ts`, `src/utils/truncate.ts`, and
  `src/utils/markdown-safe.ts` with focused tests in
  `test/unit/execution-order.test.ts`, `paths.test.ts`, `fs-errors.test.ts`,
  `json-patch-failure.test.ts`, `json-patch-internals.test.ts`,
  `json-patch-fuzz.test.ts`, `truncate.test.ts`, `i18n-hints.test.ts`, and
  `markdown-safe.test.ts`. Thresholds are `high: 90`, `low: 80`, `break: 75`;
  Stryker reports survivors with their location and diff; review them as
  coverage gaps rather than assuming equivalence (the specifically reviewed
  markdown-safe survivor cases are pinned by behavioral tests in
  `test/unit/markdown-safe.test.ts`; other survivor locations remain visible
  in the Stryker report for follow-up). Modules whose focused tests contain CPU-budget regression assertions
  (percent parsing/export and large JSON-patch performance cases) are not
  included because Stryker instrumentation inflates hot-loop CPU time past
  those budgets; `test/unit/json-patch-internals.test.ts` covers the
  JSON-patch internals directly and the percent parser/formatter remains in
  the normal suite.
- `pyproject.toml` configures `mutmut` for the Python helper modules
  `env.py`, `one_shot.py`, `outputs.py`, `protocol.py`, `serve_request.py`,
  and `validation.py`, and reruns on dependency and Python helper source
  changes (`on_dependency_change = "rerun"` plus `cache_invalidation_files`
  for the runner/helper modules). `python/tests/` (`test_ipynb_helper.py`
  and `test_helper_protocol.py`) is the pytest oracle and covers the selected
  modules' error and boundary paths;
  the measured run is 1,784 mutants with 1,465 killed (82.12%) and no
  uncovered mutants. `python/requirements-mutation.txt` pins
  `mutmut`/`pytest`. `bun run test:mutation:python` clears `mutants/` before
  running mutmut so newly selected modules cannot be mistaken for cached
  unmodified copies from an earlier configuration.
- `.github/workflows/mutation.yml` runs `Mutation tests (TypeScript)` and
  `Mutation tests (Python)` in parallel on pushes to `main`, a nightly
  schedule, and manual dispatch; pull-request CI does not run mutation, but
  the publish gate requires both mutation checks. The publish gate evaluates
  the latest trusted check run for each required context, so if a later
  nightly or manual mutation run is still in progress, failed, or cancelled,
  rerun or wait for it to succeed on the release commit before publishing.
- `scripts/check-mutation.py` reads `mutants/mutmut-cicd-stats.json` and fails
  below the 75% threshold, when any mutant has no covering test, or when any
  configured `only_mutate` source lacks mutation metadata in the results
  directory.

## Known debt

The services are developed and tested against Effect **4.1.5**. It is a
`peerDependency` with range `^4.0.0`: the build marks `effect` (and
`effect/*`) external, so the host and the plugin share one runtime. Keep new
code on the Effect 4 API (`Effect.gen`, `Cause.findErrorOption`,
`Data.TaggedError`, etc.). Services are plain constructors built per tool
context; do not add unused `Context.Service` tags. The OpenCode SDK peer is
`@opencode/plugin` `^2.4.0` (tested with 2.4.1), and the published bundle is
Bun-only (`--target=bun`, `engines.bun >=1.4.4`).

Effect 4 conventions used here:

- `Effect.gen` for inline composition; reusable effect functions use
  `Effect.fnUntraced` (see `KernelManager.execute`). `Effect.all` with a
  concurrency bound for independent work.
- `Effect.tryPromise` for fallible async work and `Effect.promise` only for
  infallible async work.
- Keep typed errors honest: do not use `mapError((e) => e as X)` casts. Add the
  error to the service union instead.
- Use `Effect.Semaphore` for per-file locks instead of running an Effect from
  inside another Effect.
- At the tool boundary use `Effect.runPromiseExit` +
  `Cause.findErrorOption`/`Cause.squash` so host permission errors propagate.
- Prefer `Data.TaggedError` for domain errors and keep `_tag` checks out of
  business logic.

## Review protocol

Every review, human or agent, must produce evidence rather than confidence.

1. **Consult the installed dependency source first.** `node_modules/effect`,
   `node_modules/zod`, `node_modules/@types/bun`, `node_modules/@opencode/plugin`
   and `node_modules/@opencode/schema`, plus `.venv/lib/*/site-packages/nbformat`
   for notebook semantics. Never judge an API from memory.
2. **Use the language server.** `documentSymbol` to map a changed module,
   `goToDefinition` and `hover` for anything not local, and `findReferences`
   before changing a function, type, or shared contract. Report which symbols
   and references were inspected; claim no navigation that did not happen.
3. **Pin state machines with executable tests.** Concurrency, locking,
   revision checks, and kernel lifecycle behavior belong in deterministic
   unit/integration tests, including hostile cases: external writers, abort and
   timeout races, kernel death, queued shutdown, forged responses, and warning
   bounds. State what the tests cannot cover in `docs/assurance.md`.
4. **Test pure properties directly.** Source splitting, default insertion,
   UTF-16 and lone-surrogate handling, Markdown fence closure, and sorted-edit
   overlap rejection need executable tests, randomized cases, or differential
   checks against the shipped runtime. Add the evidence to
   `docs/assurance.md` instead of prose claims.
5. **Test both ways.** Run the suite, and run the opposite mutation: if a fix
   cannot be reverted to make a test fail, the test proves nothing.
6. **Never accept silence.** A swallowed failure is a defect. Record it through
   `src/utils/warnings.ts` or surface it in the tool result; if a best-effort
   step is genuinely expected to fail, say why in the report rather than
   discarding it.
7. **No explanatory comments in `src/`.** Intent belongs in the public types,
   the tests, and these docs.
8. **Report the config.** State the Bun/Node/Python versions and the exact
   commands used, so the result can be reproduced.

`./scripts-verify.sh` runs typecheck (including TUI), coverage-gated tests,
Python pytest, Ruff and ast-grep lint, benchmarks, and both mutation suites;
set `VERIFY_SKIP_MUTATION=1` for a faster pass without mutation.
`bun run scripts/bench-writes.ts` asserts
that write cost stays linear in the notebook size; a superlinear result fails
the build. Pull-request CI runs the test, lint, and benchmark gates, while
`.github/workflows/mutation.yml` runs the mutation suites on `main` pushes,
nightly, and manual dispatch, and the publish gate requires both mutation
checks. `docs/assurance.md` records the evidence matrix and boundaries.

### Host smoke test

The suite runs against an in-process harness. Before a release, load the built
plugin in a real OpenCode run and confirm the tool surface end to end:

```bash
bun run build
mkdir -p /tmp/opencode/e2e && cd /tmp/opencode/e2e
printf '{"plugins":[{"package":"/abs/path/to/opencode-ipynb","options":{"pythonPath":"/abs/path/to/.venv/bin/python"}}]}\n' > opencode.jsonc
# create a two-cell n.ipynb here, then:
opencode run --standalone --archived --format json --auto \
  "Call ipynb_inspect once on n.ipynb and reply with the cell count."
opencode run --standalone --archived --format json --auto \
  "Call ipynb_edit once on n.ipynb to set cell 0 source to 'x = 2' with clearOutputs 'never'."
```

Expect the inspect output to report the right number of cells, the edit
metadata to say `writeMode: "patched"`, and the notebook diff to touch exactly
the edited line. Anything else means the host path diverges from the harness.

### Swallowed failures

Every recovered failure in `src/` must report through a `WarningSink`,
surface in the tool result, or be rethrown. `test/unit/silence-allowlist.test.ts`
scans the whole source with an empty allowlist, including non-empty `catch`
blocks as well as empty catches and silent `.catch(() => ...)` chains, so a
new swallowed failure fails the suite. Expected filesystem negative probes use
`isRegularFile`, `isExecutableFile`, and `realpathSyncOrUndefined` from
`src/utils/fs/fs-probe.ts`: missing paths return `false`/`undefined`, while
unexpected errors propagate. Helper recovery paths (missing `pip`, cleanup
failures, process enumeration) write an `opencode-ipynb helper:` line to
stderr, which `src/utils/helper-warnings.ts` forwards to the active warning
sink on both one-shot and warm-kernel paths.

The cases below announce themselves explicitly rather than staying silent:

- An existing notebook that cannot be patched losslessly fails with a
  `NotebookValidationError` instead of falling back to a full rewrite; new
  notebooks serialize canonically and report `writeMode: "fallback"`.
- The tool still reports `writeMode` metadata (and an optional
  `writeModeReason` field when an outcome carries one) so callers can observe
  whether a write used the lossless patch path or created a new file.
- Kill-path failures are recorded through the `cleanup` warning source; a
  kill of an already-dead process (ESRCH) is success, not a failure.
- An invalid `OPENCODE_IPYNB_OPTIONS` is surfaced through the services'
  `envOptionsError` and a warning section in `ipynb_doctor`.

### Known limitations

- **Warm-kernel lifecycle is bounded per scope.** Each plugin scope shares warm
  kernels up to `warmKernelMaxKernels` (default 8) and reaps idle kernels after
  `warmKernelIdleTimeoutMs` (default 30 minutes); busy kernels are never evicted
  and `dispose`/`retire` still tear down every kernel.
- **Startup recovery bounds.** Active-write temp scavenging is conservative
  (older than 1 hour, regular one-link files with matching uid, pinned
  traversal bounded to depth 16 and 10,000 entries); deeper/larger trees warn
  and leave remaining files for manual cleanup.
- **Write-path memory (indicative).** A one-cell edit in a 17 MB / 64k-cell
  notebook measured 467 ms and +194 MB RSS in the current local
  `bench-writes.ts` run; earlier runs measured 421-585 ms and 91-231 MB RSS,
  while the pre-span implementation measured 464-663 ms and 213-288 MB RSS.
  Those end-to-end ranges overlap, so the write bench enforces only absolute
  budgets there (400 MB RSS, 2,000 ms). Array nodes store item spans and only
  materialize the child nodes for the span that actually differs, which halved
  the patch allocation from ~240 MB to ~120 MB. The implementation difference
  is pinned separately by `scripts/bench-alloc.ts`, which spawns a fresh
  process, patches a fixed 64k-cell notebook, and measures `heapUsed`
  immediately around `patchJsonTextDetailed`: the current local run measured a
  47.4 MB heap median and 22.1 MB cumulative RSS growth (earlier runs measured
  42.5-43.6 MB per patch), while the eager node tree allocated 161-171 MB, and
  the guard fails above an 80 MB heap median and 40 MB of cumulative RSS growth
  (the CI runner measured 65 MB for the same implementation, while the eager
  tree still allocates 161-171 MB).
  Two signals are needed because Bun only moves `heapUsed` at collection
  boundaries: a run that retains every output measures 0 MB there but grows RSS
  by ~85 MB across five runs, which the growth bound catches. On win32 Bun
  freezes `heapUsed` (a retained 20M-element array reports 0 MB), so the guard
  prints SKIP there rather than a false green; the Linux CI job is where it
  discriminates. An object-heavy notebook (one key changed in 64k-key metadata)
  measured 75 ms in the current local run and is guarded on time only (400 ms
  budget); its memory delta is noisy and not asserted. Retained memory after a
  forced GC is ~25 MB, so the remainder is transient garbage.
