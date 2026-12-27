# opencode-ipynb

A community [OpenCode](https://opencode.ai) plugin that adds robust support for Jupyter Notebook (`.ipynb`) files: inspect, read, edit, run, outputs, clean, export, reproducibility reports, and warm Python kernels.

> **OpenCode 2.x only.** The plugin implements the V2 plugin API and does not load on OpenCode 1.x.

> **Bun runtime only.** The published `dist/` bundle is built with `bun build --target=bun` and requires Bun `>=1.4.4`, the OpenCode 2 host runtime. It is not a Node.js-compatible bundle; `package.json` declares only the `bun` engine, and Node is used only as a build/test/packaging toolchain (native addon/node-gyp builds, npm packing, and test/engine tooling), never at runtime.

The plugin is **opt-in**, distributed via npm, and does not modify the OpenCode core. It exposes 23 agent tools that operate on `.ipynb` files with explicit permissions, granular context control, and a strongly-typed [Effect 4](https://effect.website) runtime internally (developed against 4.1.5; peer range `^4.0.0`, compatible with OpenCode 2).

> Repository: https://github.com/Restodecoca/opencode-ipynb
> Issues: https://github.com/Restodecoca/opencode-ipynb/issues

## Why a plugin and not core

- Notebooks are large, binary-like artifacts. Dumping them into the agent context burns tokens.
- Reading outputs and editing cells are high-trust actions that are gated by the host permission system.
- The execution flow needs a Python runtime, which is not something every OpenCode user wants installed.
- A plugin lets the community iterate on these workflows without forcing changes on the OpenCode core.

## Installation

OpenCode 2.x loads plugins from the `plugins` key. The V2 line is published from `2.0.0` onward; the current package version is `3.3.0`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-ipynb@3.3.0"]
}
```

To use an unreleased change from a checkout, point OpenCode at its absolute path instead:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-ipynb"]
}
```

Anything below `2.0.0` is the V1 package, which does **not** load in OpenCode 2.

`opencode.example.jsonc` is a machine-independent local example.

Or run directly from this repo:

```bash
git clone https://github.com/Restodecoca/opencode-ipynb
cd opencode-ipynb
bun install
bun run build:native   # requires a C compiler; builds the native filesystem addon
bun run build          # requires Bun and Node (Node clears dist/; output targets Bun)
```

Then add the **absolute path** to this checkout to the `plugins` array in your `opencode.json`; package-name resolution works only for versions published to npm.

## Tools

| Tool                 | Purpose |
| -------------------- | ------- |
| `ipynb_inspect`      | Compact summary: kernel/language metadata, cell table, output stats, execution-order warnings, optional missing-package checks (requires a working Python interpreter and returns an explicit error if unavailable). |
| `ipynb_read`         | Granular read of one cell or a range, with optional outputs/errors/metadata/images and truncation limits; Markdown code fences follow the notebook language. |
| `ipynb_create`       | Create a new nbformat 4.5 notebook with code/markdown/raw cells, optional tags/metadata/kernel, unique cell ids, atomic write, and no overwrite by default. |
| `ipynb_import`       | Import a Jupytext percent-format Python script (`# %%`, `# %% [markdown]`, `# %% [raw]`) into a new notebook; asks `read` on the source and `edit` on the output; no overwrite by default. |
| `ipynb_edit`         | Safe per-cell source edit with a concise confirmation, output clearing policy, permission gate, and in-process per-file lock. |
| `ipynb_cell_insert`  | Insert a code/markdown/raw cell at a target index, or append when the index is omitted. |
| `ipynb_cell_delete`  | Delete one cell by index and return a preview of the deleted source. |
| `ipynb_cell_move`    | Move one cell to a new index. |
| `ipynb_run`          | Execute one cell, a range, from a cell, or a full notebook via the Python helper. Supports save-to-notebook and optional warm kernels. |
| `ipynb_outputs`      | List / read / read_error / clear_cell / clear_all outputs with pagination and permission gates for writes. |
| `ipynb_clean`        | Strip outputs, execution counts, widget state, large images, and normalize `source` arrays for Git-friendly diffs. `clearOutputs` runs first; `stripLargeImages` only affects outputs that survive it. |
| `ipynb_export`       | Export to Markdown, Python, or summary (Markdown code fences follow the notebook language, fallback `python`); Python supports `style="percent"` for round-trippable Jupytext markers (`# %% [markdown]`/`[raw]`). Optionally write to disk after permission. Markdown with `includeOutputs=false` starts with YAML front matter. Files are written with full text outputs and a fixed 8 000-character traceback cap; attachment images are inlined up to a cumulative 4 MiB budget and omitted with a notice beyond it. The tool output is capped by `maxExportChars` (default 60 000, hard cap 120 000). |
| `ipynb_doctor`       | Diagnose Python/Jupyter, helper discovery, process containment, pyright/LSP diagnostics, and warm-kernel/TUI runtime options and peer dependencies. Never installs anything. |
| `ipynb_repro`        | Reproducibility report: kernel/env info, `pip freeze`, filesystem reads, random seeds, non-determinism, missing packages. |
| `ipynb_kernel`       | Start, discover, attach, detach, interrupt, list or inspect kernels. Restart and shutdown apply to managed kernels. |
| `ipynb_eval`         | Execute scratch Python in the selected notebook's kernel. |
| `ipynb_variables`    | Filter live variables by name and inspect types, shapes and previews. |
| `ipynb_watch`        | Execute an inclusive cell range until a Python expression becomes true. |
| `ipynb_state`        | Compare current cells with their last execution to flag potentially stale results. |
| `ipynb_profile`      | Show recent per-cell durations. |
| `ipynb_history`      | Inspect recent cell and scratch executions. |
| `ipynb_debug`        | Inspect an exception or pause, inspect and step through a cell. |
| `ipynb_lsp`          | Run on-demand Python diagnostics, or materialize the virtual `.py` for per-cell LSP navigation. |

### Examples

Inspect a notebook before doing anything else:

```text
ipynb_inspect({ filePath: "notebooks/eda.ipynb" })
```

Read a single cell:

```text
ipynb_read({ filePath: "notebooks/eda.ipynb", cellIndex: 7 })
```

Read a range including outputs:

```text
ipynb_read({
  filePath: "notebooks/eda.ipynb",
  start: 0,
  end: 5,
  includeOutputs: true,
  maxOutputChars: 4000
})
```

Edit one cell, clear outputs automatically:

```text
ipynb_edit({
  filePath: "notebooks/eda.ipynb",
  cellIndex: 7,
  source: "import pandas as pd\ndf = pd.read_csv('data.csv')\ndf.head()"
})
```

Clean for a clean diff before commit:

```text
ipynb_clean({ filePath: "notebooks/eda.ipynb" })
```

Create a new notebook from structured cells:

```text
ipynb_create({
  filePath: "experiments/run_001.ipynb",
  kernel: "python3",
  cells: [
    { cellType: "markdown", source: "# Experiment 01" },
    { cellType: "code", source: "import torch" },
    { cellType: "code", source: "LR = 1e-4", tags: ["parameters"] }
  ]
})
```

Export to a Jupytext-compatible percent Python script and import it back:

```text
ipynb_export({
  filePath: "notebooks/eda.ipynb",
  format: "python",
  style: "percent",
  outputPath: "notebooks/eda.py"
})

ipynb_import({
  filePath: "notebooks/eda.py",
  outputPath: "notebooks/eda_copy.ipynb"
})
```

## Edit results and diagnostics

`ipynb_edit` returns a concise confirmation (cell, file, type, and whether outputs were cleared) instead of echoing the old/new source or a diff. The model already has the source it sent, so the extra text only spends tokens.

**Byte-stable writes.** A write splices only the changed values into the stored JSON, so untouched bytes survive: key order, `source` shape (a line array stays a line array, a string stays a string), indentation (including widths wider than `JSON.stringify`'s 10-space cap), inline vs expanded arrays, line endings (LF/CRLF), `\uXXXX` escapes, number literals, and the trailing newline. If an existing notebook cannot be patched losslessly, the write fails explicitly instead of falling back to re-serialization; new notebooks use canonical serialization. The tool metadata still reports `writeMode` (`patched` or `fallback` for a newly created file); failures are returned as explicit errors. A file that `nbformat` itself would reject — a UTF-8 BOM prefix or bytes that are not valid UTF-8 — fails at read time with a parse error (matching `nbformat`'s `NotJSONError`/`UnicodeDecodeError`) and is never silently rewritten. `ipynb_run save=true` also re-splits the `stream.text`/text-mime strings that `nbformat.read` rejoins (when the notebook stores `source` as line arrays), so saving outputs does not reflow those outputs. `ipynb_clean` is the exception by design: `normalizeSource` (default `true`) intentionally rewrites `source` arrays to strings, so pass `normalizeSource: false` when you want a minimal diff.

Note that `clearOutputs: "auto"` (the `ipynb_edit` default) sets `execution_count` to `null` on a code cell whose source changed, even when the notebook committed a specific count. Use `clearOutputs: "never"` when editing a notebook exported from a workspace that stores execution counts and you want to preserve them.

After code-changing tools, the plugin runs pyright on the notebook's virtual Python document for **Python notebooks only** and appends errors in the same block shape used by [`opencode-v2-lsp-support`](https://github.com/christensenjairus/opencode-v2-lsp-support):

```text
LSP errors detected in this file, please fix:
<diagnostics file="/absolute/path/notebook.ipynb">
ERROR [cell 0, line 1:10] Type "Literal['no']" is not assignable to declared type "int"
</diagnostics>
```

The cell-mapped errors are also available as `metadata.notebookDiagnostics`; `metadata.diagnostics` is not emitted for custom tools because OpenCode 2 only feeds that field to its native edit renderer. `ipynb_lsp` runs the same check on demand and reports whether it was skipped (timeout, missing pyright, pyright-not-executable, invalid output, not-analyzed, temp-unwritable, aborted, unsafe-shell-command, unsupported-language) instead of claiming a clean result.

## Safety and permissions

- Every write (`ipynb_create`, `ipynb_import`, `ipynb_edit`, `ipynb_cell_insert`, `ipynb_cell_delete`, `ipynb_cell_move`, `ipynb_clean`, `ipynb_outputs clear_*`, `ipynb_export --outputPath`, and `ipynb_lsp operation=materialize` for its sidecar and lease) calls `ctx.permission.assert` before writing. Every execution (`ipynb_run`) first asserts `read` on the notebook path, then asserts `edit` on the notebook when `save=true` and `shell` with rich metadata (file path, mode (`cell` / `range` / `all` / `from`), cell range, save flag, working directory, timeout, and configured Python/helper resources) before executing anything. On Linux, when the containment helpers are installed, their resolved executable paths (`setpriv`, `unshare`, and `true` or the runtime executable) are included in those `shell` permission resources for execution, environment reports, containment probes, and `ipynb_doctor`.
- Permission requests use V2 action names: writes use `edit`, reads use `read`, and execution uses `shell`. Configure them with the ordered `permissions` array, for example `[{ "action": "edit", "resource": "*", "effect": "ask" }, { "action": "shell", "resource": "*", "effect": "ask" }, { "action": "lsp", "resource": "*", "effect": "ask" }]`. **Rules are evaluated in order and the last matching rule wins**: put a specific `deny` after a broad `allow`, otherwise the allow overrides it. The plugin sends absolute, real, and session-relative resource paths so relative rules such as `secrets/*` also apply. For example:

```json
"permissions": [
  { "action": "read", "resource": "*", "effect": "allow" },
  { "action": "read", "resource": "secrets/*", "effect": "deny" },
  { "action": "edit", "resource": "*", "effect": "allow" },
  { "action": "edit", "resource": "secrets/*", "effect": "deny" },
  { "action": "shell", "resource": "*", "effect": "ask" },
  { "action": "lsp", "resource": "*", "effect": "ask" }
]
```

Note that a tool-level `edit: deny` also removes tools that declare `options.permission: "edit"` from the model catalog; mixed tools remain visible and fail when their write branch asserts `edit`.
- Tools that always mutate (`ipynb_create`, `ipynb_edit`, `ipynb_cell_insert`, `ipynb_cell_delete`, `ipynb_cell_move`, `ipynb_clean`) declare `options.permission: "edit"`; `ipynb_run` declares `"shell"`, and `ipynb_lsp` declares `"lsp"`. `ipynb_lsp` diagnostics asserts `read` on the notebook, asks for `lsp` on the notebook path, asks for `lsp` on the resolved pyright executable path when it exists as an executable and is not already one of the notebook aliases, asks for `edit` on its temporary analysis file, and may ask for `edit` on a fallback temp path; materialize asserts `read` on the notebook, asks for `lsp` on the notebook path, and asks for `edit` on the sidecar and lease paths. Read-only tools (`ipynb_inspect`, `ipynb_read`, `ipynb_repro`) declare `"read"` and also assert `read` on the notebook path. When they need Python, they assert `shell` before spawning it: `ipynb_repro` always does, and `ipynb_inspect` only when `checkMissingPackages=true`; this ordering means a denied `shell` action prevents the subprocess entirely. `ipynb_doctor` asserts `shell` for the interpreter and the resolved pyright executable before spawning either for a probe, and declares no tool-level permission; mixed read/write tools (`ipynb_outputs`, `ipynb_export`, `ipynb_import`) do not declare a tool-level permission, and their read branches assert `read` while their writes assert `edit`. `ipynb_import` asserts `read` on the source script and `edit` on the output notebook. `ipynb_kernel` declares no tool-level action: `list` asserts `read` on each live kernel's notebook path (when any), `status` asserts no file permission, and `start`, `attach`, `discover`, `interrupt`, `restart`, `shutdown`, and `detach` assert `read`/`shell` on the notebook or discovery target before touching a kernel.
- `PathService` rejects paths that resolve outside of the OpenCode worktree, and `NotebookFileService` pins the resolved real path inside the worktree before reading or writing. Symlink aliases share a lock and writes update the real target rather than replacing the link. The lock manager keys by real path and serializes per-file writes within one process to prevent accidental corruption. Independent processes do not share the lock: if two of them write the same notebook, the later rename wins, and the writer whose change was replaced now fails with a concurrent-replacement error instead of reporting success. Both a replacing rename and an in-place rewrite (what `nbformat.write` and most editors do) are detected: the write compares the target inode and re-reads the target's text after the rename.
- The Python execution helper is an opt-in, isolated subprocess; it does not auto-install Jupyter. The user installs `python/requirements.txt` only when they want real execution.

## Context control

Notebooks can be enormous. By default the plugin never dumps a full notebook into context:

- `ipynb_inspect` returns a table with a truncated first-line preview of every cell (240 characters by default; `maxCells` is hard-capped at 1 000), plus aggregate counts. It never includes the full source.
- `ipynb_read` defaults to **not** including outputs. Set `includeOutputs: true` to opt in. Images/base64 are omitted by default; set `includeImages: true` to receive them as file attachments (the text block still only contains a size notice).
- `maxSourceChars` (default 12 000) and `maxOutputChars` (default 6 000) cap per-cell source/output, including `ipynb_outputs` `read` and `read_error` output; tracebacks have their own 8 000-character cap. `ipynb_outputs` `includeImages` applies to `read` only and is ignored by other operations.
- `ipynb_inspect` with `checkMissingPackages=true` reports an explicit error when no Python interpreter is available and distinguishes checked results via `metadata.missingPackageCheck` (`not-requested`/`checked`/`unavailable`) and `metadata.missingPackagesChecked`.
- Markdown code fences emitted by `ipynb_read` and `ipynb_export` use the notebook language (`language_info.name` or kernelspec), falling back to `python`.
- `ipynb_export` markdown without outputs prepends YAML front matter (`source`, `kernel`, `language`, cell counts). Its attachment budget is cumulative across the export: data URIs are inlined until 4 MiB, then replaced by an omission notice.
- Markdown cell attachment expansion uses one bounded full CommonMark parse for cells up to 2,000,000 characters and 50,000 lines within the same structural marker/delimiter/container/indentation/link/image budgets, plus an angle-marker budget applied only to cells over 300,000 characters; inputs exceeding any applicable budget are returned unchanged (fail-closed).
- Notebook reads are limited to 50 MB and `ipynb_read` ranges to 500 cells; use `ipynb_inspect` for a compact summary of very large notebooks.
- `ipynb_run save=true` reports `saved:false` when no code cell was actually written (for example a markdown-only target).
- Error tracebacks are capped internally at 8 000 characters.
- Truncation appends `... (truncated, use maxXxx to increase)`; with extremely small budgets the hint itself may exceed the requested maximum, but original content is never included.

Most limits live in `src/utils/limits.ts`; the traceback cap is fixed in `src/format/outputs.ts`.

## LSP integration

The plugin does not ship or require a language server, but it exposes a stable, provider-agnostic bridge so an OpenCode LSP or a third-party plugin can consume notebook edits.

The compatibility model is the **file-based virtual document** used by jupyter-lsp, jedi-language-server, Ruff, and Pyrefly: code cells are concatenated into one virtual source file, and positions are mapped back to `(cellIndex, line, character)`. For clients that implement LSP 3.17 `notebookDocument` synchronization, the plugin also exposes notebook snapshots and cell-level change diffs: cell URIs use `${notebookUri}#cell-id=<encoded nbformat cell id>` when the cell has an id, and `${notebookUri}#cell-index=<0-based index>` only as fallback when it has none (duplicate ids are disambiguated with index fallbacks; fallback URIs are not stable across insert/delete). Notebook-aware servers can receive only changed cell documents, cell data, and versioned text content instead of reanalyzing a whole concatenated file.

- `opencode-ipynb/lsp` exports `buildNotebookVirtualDocument()`, `buildNotebookDocument()`, `buildNotebookDocumentOpenParams()`, `diffNotebookDocuments()`, and `defaultNotebookCellUri()` plus `toCellPosition()` / `toVirtualPosition()` / `makePositionMapper()`. The virtual document also carries `languageId`, `fileExtension`, `kernelName`, and the configured `pythonPath` so a client can select the right environment (including a conda or uv environment) before starting pyright/pylsp/jedi. `buildNotebookDocument()` returns LSP 3.17 `notebookDocument`/`cellTextDocuments` open params plus the virtual document; `buildNotebookDocumentOpenParams()` returns just the open params without concatenating the virtual text. Cell kinds are `NotebookCellKind` (`1` markup, `2` code), `NotebookCell.document` is the cell text-document URI string, and `diffNotebookDocuments(previous, next)` returns a spec-shaped `didChangeNotebookDocument` payload: `cells.structure.array` with string cell URIs and `didOpen`/`didClose` only for added/removed cell documents, `cells.data` for changed cell kind properties, and `cells.textContent` with `{ document: { uri, version }, changes: [{ text }] }` only for changed cells. LSP 3.17 has no in-place `languageId` change field on `NotebookCell`; a language-only change (for example raw to markdown with identical text) is therefore surfaced as a `cells.data` update plus a versioned full-text `textContent` replacement, and servers that need the new `languageId` must reopen the cell document. Cell document versions are validated as LSP integers and must increase when a cell's text or language changes. Legacy `document({ filePath })` keeps its previous index-fragment cell URIs (`#cell=<index>`) and `cells` shape; stable id URIs are specific to `notebookDocument`.
- The `opencode-ipynb` RPC contract (`opencode-ipynb/rpc`) exposes:
  - `document({ filePath })` → `{ filePath, notebookUri, languageId, fileExtension, kernelName, pythonPath, text, sanitizedText, cells }`
  - `notebookDocument({ filePath })` → `{ filePath, notebookDocument, cellTextDocuments }` with a per-plugin monotonic document version for LSP 3.17 sync
  - `changed({ filePath })` → emitted after tools that modify the notebook (`ipynb_edit`, cell insert/delete/move, `ipynb_create`, `ipynb_import`, `ipynb_clean`, output clearing, and `ipynb_run` when `save` is not `false`).

The RPC document is client-facing and is not routed through model tool permissions; it resolves relative paths against the plugin location, so callers should pass absolute paths when sessions live elsewhere. A third-party server plugin can subscribe to `changed`, call `document`, and feed `sanitizedText` to pyright/jedi (`text` is the raw concatenation; `sanitizedText` blanks IPython magics and `?`/`!!` help syntax). For notebook-aware servers, keep the previous `notebookDocument` open params, call `notebookDocument` on `changed`, and pass the first response's `notebookDocument`/`cellTextDocuments` as `notebookDocument/didOpen` and `diffNotebookDocuments(previous, next)` as `notebookDocument/didChange`; the server receives only changed cell documents, cell data, and versioned text updates.

The plugin also ships a small built-in consumer so diagnostics are useful without a third-party plugin:

- After code-changing tools (`ipynb_edit`, cell insert/delete/move, `ipynb_create`, `ipynb_import`), it runs pyright on the virtual document for Python notebooks and appends mapped errors to the tool result in the same wrapper shape used by `opencode-v2-lsp-support` (`LSP errors detected ... <diagnostics file=...>`). The inner error lines add `[cell N, line L:C]`; `opencode-v2-lsp-support` does not parse blocks produced by other plugins.
- `ipynb_lsp` runs the same check on demand.
- Non-Python notebooks are left alone; a missing default pyright is reported as `pyright-not-found` without a warning, while configured path errors and timeout/invalid-output are reported explicitly.
- Set `lspDiagnostics: false` to disable the automatic pass, or `pyrightPath` to point at a specific executable. Missing pyright is ignored; the notebook tools keep working.

### Per-cell navigation with `opencode-v2-lsp-support`

OpenCode 2 has no native LSP runtime; the [`opencode-v2-lsp-support`](https://github.com/christensenjairus/opencode-v2-lsp-support) plugin provides the `lsp` tool and its servers. To use hover, go-to-definition, find-references, or document symbols on a notebook cell, materialize the notebook's virtual document:

```text
ipynb_lsp({ filePath: "notebooks/eda.ipynb", operation: "materialize" })
```

It writes a small, visible `.py` sidecar **next to the notebook** (still inside the session directory, which is the root used by `opencode-v2-lsp-support`) and returns the path plus a cell-to-line map. Writing it beside the notebook is what lets pyright resolve sibling imports such as `notebooks/helpers.py`:

```text
Virtual Python document: /project/notebooks/opencode-ipynb-lsp-4f2c1a9b7d3e5f60.py
Call the lsp tool from opencode-v2-lsp-support with this path. Positions are 1-based.
Cell map:
- cell 0 (code): lines 1-8
- cell 1 (code): lines 9-12
```

Then call the LSP plugin's `lsp` tool with that path and a 1-based line/character from the map:

```text
lsp({ operation: "hover", path: "/project/notebooks/opencode-ipynb-lsp-4f2c1a9b7d3e5f60.py", line: 10, character: 12 })
lsp({ operation: "goToDefinition", path: "...", line: 10, character: 12 })
```

The result is a normal LSP location (for the virtual file, e.g. `opencode-ipynb-lsp-4f2c1a9b7d3e5f60.py:10:5`); use the cell map to report it as `[cell 1, line 2:5]`. Coordinate contract: tool `cellIndex` is 0-based; the external `lsp` tool's line/character are 1-based; `metadata.notebookDiagnostics` and RPC cells are 0-based LSP positions; the `metadata.cells` start/end lines from `materialize` are 1-based for the external tool (cell indices remain 0-based). The same works for `findReferences`, `documentSymbol`, and the other operations supported by that plugin. The cell map contains code cells only. Materialized files are refreshed automatically after plugin notebook edits (`ipynb_*`); edits made outside the plugin require re-running `materialize`. `ipynb_edit` changes that add or remove source lines, and `ipynb_cell_insert`, `ipynb_cell_delete`, or `ipynb_cell_move`, shift code-cell line numbers. Re-run `materialize` after any such edit if you need an updated cell map. Sidecars are removed when the plugin unloads, so run `materialize` and the `lsp` calls in the same session. Add `opencode-ipynb-lsp-*.py` to `.gitignore` (this repository already does).

```ts
import { diffNotebookDocuments } from "opencode-ipynb/lsp"
import { NotebookRpc } from "opencode-ipynb/rpc"

export default {
  id: "my-notebook-lsp",
  async setup(ctx: any) {
    const notebook = ctx.rpc(NotebookRpc)
    const snapshots = new Map()
    notebook.events.on("changed", async (event) => {
      const filePath = event.data.filePath
      const next = await notebook.notebookDocument({ filePath })
      const previous = snapshots.get(next.filePath)
      snapshots.set(next.filePath, next)
      if (previous === undefined) {
        // send notebookDocument/didOpen with next.notebookDocument and next.cellTextDocuments
        return
      }
      const { change } = diffNotebookDocuments(previous, next)
      // send notebookDocument/didChange with next.notebookDocument.uri, next.notebookDocument.version, change
    })
  }
}
```

Conda itself does not provide a notebook language server. `conda-lsp`/YAML language servers target conda/YAML files, not Python cells. Use conda or uv to select the interpreter (`pythonPath`/`kernelName`) and a Python language server for the code. Do not add `.ipynb` to pyright's `extensions`: pyright must receive the virtual `.py` text, not the notebook JSON.

Known limitations of these LSP models: the built-in pyright CLI diagnostics and the file-based materialized sidecar still analyze the whole concatenated notebook on any code change; use the `notebookDocument` open-params/diff path with a notebook-aware server to get cell-level updates (the server then decides how much to reanalyze). Python-bodied cell magics (`%%time`, `%%capture`) keep their body, while shell/non-Python cell magics are blanked in `sanitizedText`; shell assignment forms (`x = !ls`) are not analyzed; top-level `await` and kernel-only state are not understood by static servers; diagnostics may differ from runtime behavior.

## Shared kernels

The `opencode-ipynb/tui` export requires the `@opentui/core`, `@opentui/solid`,
and `solid-js` peer dependencies; npm and Bun install them automatically in a
normal package install. Open `/kernel` in a session with `"warmKernel": true`
enabled and press `n` to choose a local notebook. Press `s` to start a managed kernel,
`d` to discover local connection files, or `j` to enter a Jupyter Server base
URL and choose a session or live kernel. The footer shows the notebook,
language, instance ID, managed/attached/server kind and status. `i` interrupts execution,
`c` resumes a paused debugger, `x` detaches an external client and `Ctrl+X`
shuts down a managed kernel.

To share an existing VS Code or Jupyter kernel, run this in the editor:

```python
from ipykernel.connect import get_connection_file
print(get_connection_file())
print(get_ipython().kernel.session.session[:12])
```

Use `ipynb_kernel` with `{"action":"attach","filePath":"analysis.ipynb","connectionFile":"/absolute/path/kernel-….json"}`
when the file is accessible to the plugin and the kernel listens on loopback.
Compare the ID in the footer with the editor. Discovery lists candidate files,
including potentially stale ones. Never paste the file contents into chat.
For Jupyter Server, pass `serverUrl` and `kernelId` instead. Set
`OPENCODE_IPYNB_JUPYTER_URL` and `OPENCODE_IPYNB_JUPYTER_TOKEN` in the host
environment for authenticated sessions. The URL must match the server base
path and contain no credentials, query or fragment.

Runtime tools require a started or attached kernel, notebook read access and
shell permission. For example, call `ipynb_eval` with `{"filePath":"analysis.ipynb","code":"threshold = 0.9"}`,
then `ipynb_watch` with `{"filePath":"analysis.ipynb","expression":"score >= threshold","start":3,"end":8}`.
These tools can change live Python state without writing notebook outputs.
For interactive debugging, use `operation:"start"` with a zero-based `cellIndex`
and one-based `lines`, then `stack`, `variables`, `next`, `stepIn`, `stepOut`,
`continue` or `stop`. `postmortem` inspects a recent failure without rerunning it.

Kernel bindings are scoped to the OpenCode session and notebook. Sharing
Python state does not synchronize unsaved edits. External execution events
can invalidate tracked state; they do not identify the editor and may miss
silent execution. Detaching leaves the external kernel running. Interrupting
an attached external kernel uses the kernel interrupt message; on Windows the
plugin currently reports that external interrupts are unsupported instead of
sending a platform-specific signal.

## Python execution

The plugin **never installs Python dependencies automatically**. Running `ipynb_run` is opt-in and requires a Python environment with `nbformat`, `nbclient`, `jupyter_client`, and `ipykernel`. The plugin only detects what is available and tells you how to fix what is missing.

### Preferred: `uv`

```bash
uv pip install pip nbformat nbclient jupyter_client ipykernel
python -m ipykernel install --user
```

### Alternative: pip in a venv

```bash
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install nbformat nbclient jupyter_client ipykernel
python -m ipykernel install --user
```

### Alternative: conda

```bash
conda install -c conda-forge nbformat nbclient jupyter_client ipykernel
```

### Pointing the plugin at a specific Python

OpenCode may use a different Python interpreter than the one in your terminal. Precedence is environment overrides (`OPENCODE_IPYNB_PYTHON` overrides `pythonPath`; `OPENCODE_IPYNB_OPTIONS` replaces the whole plugin options object) > plugin options > PATH fallback; the PATH fallback is used only when neither the environment nor plugin options sets an interpreter. The sections below describe plugin options, then environment overrides, then fallback:

1. Plugin options (in `opencode.json`):

   ```json
   {
     "plugins": [
       {
         "package": "/path/to/opencode-ipynb",
         "options": {
           "pythonPath": "/path/to/opencode-ipynb/.venv/bin/python",
           "helperRelativePath": "python/ipynb_runner.py",
           "preferUv": true,
           "defaultTimeoutMs": 120000,
           "defaultMaxOutputChars": 6000,
           "warmKernel": false,
           "warmKernelIdleTimeoutMs": 1800000,
           "warmKernelMaxKernels": 8,
           "allowOutsideWorktree": false
         }
       }
     ]
   }
   ```

   - `pythonPath` (string): absolute path to a Python interpreter, or a bare name resolved through `PATH`. Path-like relative values are rejected so the permission resource and the spawned executable cannot diverge.
   - `helperRelativePath` (string, default `python/ipynb_runner.py`): helper path relative to the plugin package, or an absolute path. It is deliberately never resolved from the project cwd, so a repository cannot shadow the shipped helper.
   - `preferUv` (boolean, default `true`): the doctor and the Python service prefer `uv pip install` over `pip install` in their suggestions.
   - `defaultTimeoutMs` (number, default `120000`): timeout in milliseconds for `ipynb_run`.
   - `defaultMaxOutputChars` (number, default `6000`): fallback for `ipynb_read`, `ipynb_outputs read`, `ipynb_outputs read_error`, and `ipynb_run` when the user does not pass `maxOutputChars`.
   - `warmKernel` (boolean, default `false`): keep a long-lived Python subprocess per notebook path for faster repeated `ipynb_run` calls in `mode=all`, `cell`, `range`, or `from`. Manage it with `ipynb_kernel`.
   - `warmKernelIdleTimeoutMs` (number, default `1800000`): shut down an unused warm kernel after this idle timeout; locally busy kernels and attached kernels with external activity are not reaped.
   - `warmKernelMaxKernels` (number, default `8`): maximum evictable warm kernels per plugin scope; least-recently-used idle kernels are evicted when exceeded, while paused debuggers and attached kernels busy in another client are protected and do not count toward this cap.
   - `lspDiagnostics` (boolean, default `true`): after `ipynb_edit`, `ipynb_cell_insert`, `ipynb_cell_delete`, `ipynb_cell_move`, `ipynb_create`, or `ipynb_import`, run pyright on the notebook's virtual Python document and append errors to the tool result. Set `false` to disable the extra pass.
   - `pyrightPath` (string, default `pyright`): pyright executable for the diagnostics pass. Use an absolute path if pyright is not on `PATH`.
   - `diagnosticsTimeoutMs` (number, default `15000`): timeout for the diagnostics pass.
   - `allowOutsideWorktree` (boolean, default `false`): power-user escape hatch — when `true`, the plugin will read and write `.ipynb` files outside the OpenCode worktree. Leave at `false` unless you know why you need it.

2. Environment variables (these take precedence over plugin options):

   ```bash
   OPENCODE_IPYNB_PYTHON=C:/path/to/python.exe opencode
   OPENCODE_IPYNB_OPTIONS='{"pythonPath":"/usr/bin/python3","defaultMaxOutputChars":4000}' opencode
   ```

   `OPENCODE_IPYNB_PYTHON` overrides the plugin `pythonPath` option only. `OPENCODE_IPYNB_OPTIONS` overrides the whole plugin options object (a JSON object validated by the same schema). Both are process-level overrides, so prefer the `plugins` object form when you only want to configure one project.

3. PATH fallback: the plugin uses the first `python` if present, otherwise `python3`. It does not retry after a broken interpreter, so every spawned interpreter is covered by the shell permission request. Path-like `pythonPath` values must be absolute; bare names are resolved through PATH.

### Diagnose first

If anything goes wrong, run:

```text
ipynb_doctor
```

It reports the selected interpreter, every Jupyter dependency (`[ok]` / `[missing]`), where the helper script was found, the process containment mode, the pyright/LSP configuration (configured `pyrightPath`, resolved executable, `pyright --version` output, or `pyright-not-found` / `pyright-not-executable` / `invalid` / `timeout` / `aborted` with a concrete suggestion), the warm-kernel options, whether the TUI peer packages are installed under `node_modules` at versions meeting the declared minimums (`@opentui/core` `>=0.8.0`, `@opentui/solid` `>=0.8.0`, `solid-js` `>=1.9.0`), and a copy-pasteable install command for missing Python dependencies. Peer probing reads `package.json` manifests only and never runs module resolution or installs anything. Missing or broken pyright and TUI peers are also surfaced in its `metadata.lsp` and `metadata.runtime`.

## Known limitations

- The package ships prebuilt native N-API filesystem addons only under platform-tagged paths: Linux x64/arm64 (manylinux_2_28-compatible), macOS 11.0+ universal x64/arm64, and Windows x64. Windows arm64 and other platforms are intentionally unsupported; the loader resolves only the matching platform-tagged path (no untagged root fallback) and reports unsupported platforms clearly. If the matching binary cannot load, writes fail clearly rather than falling back to path-based renames. On Linux process containment also requires usable `unshare` (with `--map-current-user` so namespace UID/GID match the invoking user) and `setpriv` (probed and reported by `ipynb_doctor`); on Windows the host creates a uniquely named parent-owned kill-on-close Job Object through the native addon before spawning an `ipynb_runner` helper, passes its name through the environment, and the helper joins/assigns itself before serving while the host keeps the sole handle (no post-spawn PID assignment race; raw-PID `taskkill` remains a fallback for job-unattached/pre-join cleanup); the helper's own Job Object remains the fallback when the parent job is absent or restricted, though an outer job that forbids nesting can defeat both and unrelated WMI/provider launch paths can remain outside the job boundary. Python dependency probes and pyright are outside that parent-job scope and rely on timeout/taskkill cleanup. On macOS the helper uses libproc (`PROC_PIDT_SHORTBSDINFO`) for bounded descendant discovery, aggregates cross-UID permission errors into one warning, bounds the `/bin/ps` fallback (5 s, 1 MB), and watches the parent with kqueue (`EVFILT_PROC`/`NOTE_EXIT`) plus polling warning fallback; cleanup remains best-effort because the OS has no unprivileged kernel containment primitive.
- Python execution depends on the user's local Python/Jupyter environment. The plugin diagnoses missing packages but never installs them.
- Attachment expansion parses Markdown cells up to 2,000,000 characters and 50,000 lines with the full CommonMark parser when all structural guards pass: at most 16,384 inline delimiter characters, 1,024 repeated delimiter characters, 16,384 container markers, 512 container markers per line, 640 indentation columns before any container marker on a line, 1,024 inline `](` link/image closers, and 2,048 `![` image markers. Cells over 300,000 characters also cap angle-bracket (`<`) markers at 16,384. Inputs exceeding any guard (including oversized cells, long single paragraphs above 2M, deep container chains, or pathological markers) are returned unchanged (fail-closed) rather than risking unbounded parser work. Link reference definitions are exact CommonMark semantics in source order and replacements preserve BOM/CRLF/CR offsets.
- Warm kernels are bounded per plugin scope by `warmKernelIdleTimeoutMs` and `warmKernelMaxKernels` (LRU eviction skips locally busy kernels and attached kernels marked `external`/`busy`, which are active in another client; those protected attachments do not consume the eviction cap). `ipynb_repro` environment reports and one-shot execution paths remain separate; warm kernels still reject `workingDirectory`.
- Large notebooks and rich outputs are truncated in tool responses to protect context. When `ipynb_run save=true` completes successfully, the executed code cells write their nbformat outputs to disk; a failed run returns its error without writing partial results.
- `allowOutsideWorktree` is a power-user escape hatch. Keep it disabled unless you explicitly need cross-worktree notebook access. Enabling it also bypasses the host's `external_directory` deny rules for plugin tools; restrict the plugin tools themselves if that matters.
- `ipynb_run` `workingDirectory` controls the one-shot helper process, not the notebook cell cwd; nbclient always runs cells in the notebook directory. Warm kernels reject any non-undefined `workingDirectory` so a shared kernel cannot silently change its working directory.

## Examples

Three small, runnable notebooks live under `test/integration/` and double
as both documentation and a smoke test for the plugin's read / run /
export loop:

- [`test/integration/classification/`](./test/integration/classification/) — `LogisticRegression` on `sklearn.datasets.load_iris` (7 cells, no CSV needed).
- [`test/integration/timeseries/`](./test/integration/timeseries/) — `numpy` moving average over a noisy sine wave (5 cells, `numpy` only).
- [`test/integration/scraping/`](./test/integration/scraping/) — `urllib.request` + `html.parser` fetch of `https://example.com/` (4 cells, stdlib only, graceful `try/except` on network failure).

Each one ships with `outputs: []` and a matching `README.md` that lists
the exact `ipynb_inspect` / `ipynb_read` / `ipynb_run` calls plus the
expected output.

## Release

The published npm tarball contains only the runtime: `dist/`, `server.js`, `server.d.ts`, `python/ipynb_runner.py`, `python/ipynb_helper/`, `python/requirements.txt`, the tagged native addon binaries at `native/build/linux-x64/`, `native/build/linux-arm64/`, `native/build/darwin/` (universal x86_64+arm64, macOS 11.0 minimum), and `native/build/win32-x64/`, plus `README.md`, `CHANGELOG.md`, `LICENSE`, `SECURITY.md`, and `THIRD_PARTY_NOTICES.md`. `THIRD_PARTY_NOTICES.md` lists every bundled third-party package with its exact version and SPDX identifier and reproduces the full license and copyright texts from the installed package versions. The published `dist/` bundle is Bun-targeted and requires Bun `>=1.4.4`; Node is not a supported runtime for the package. Internal developer docs, helper dev scripts, and `.github/` workflows are excluded by the `files` whitelist in `package.json`. `AGENTS.md` and `TODO.md` are local and gitignored; `docs/` is tracked for contributors and is not shipped to npm. Contributors track their work through GitHub Issues.

Verification is executable: unit/integration tests, TUI render tests, Python pytest, Ruff and ast-grep lint, coverage gates, benchmarks, mutation tests, engine/CommonMark conformance, and tarball smoke checks. [`docs/assurance.md`](docs/assurance.md) maps each guarantee to its evidence and remaining boundaries; [`./scripts-verify.sh`](./scripts-verify.sh) runs the local evidence suite. CI pins every third-party GitHub Action to a full commit SHA; the test and platform jobs share the composite action `.github/actions/setup-test-env`, including pip and Bun dependency caches. Pull-request CI runs the fast gates; `.github/workflows/mutation.yml` runs the TypeScript and Python mutation suites in parallel on pushes to `main`, a nightly schedule, and manual dispatch.

Cut a release by tagging the commit and pushing the tag, then publish it on GitHub — the workflow runs only on the `published` release event:

```bash
git tag vX.Y.Z && git push --tags
```

Then create a GitHub release at https://github.com/Restodecoca/opencode-ipynb/releases/new pointing at `vX.Y.Z`. The publish workflow first builds the native addon on Linux x64/arm64 (in pinned `manylinux_2_28` images with checksum-verified Node headers), macOS (universal x86_64+arm64 targeting macOS 11.0), and Windows x64; each build job verifies the binary architecture/format and loads the host artifact before uploading it. The publish job requires the tag (without `v`) to match `package.json`, then runs `scripts/check-release-gates.py` to verify that the tagged commit is on the default-branch history and passed every required CI check from the GitHub Actions app plus both mutation checks (`Mutation tests (TypeScript)` and `Mutation tests (Python)`) from `.github/workflows/mutation.yml`. It downloads and stages all four tagged platform addons under `native/build/`, runs `bun run build`, then `bun run scripts/prepack-check.ts` (which verifies each artifact's architecture/universal slices/deployment target, the third-party notice inventory and license texts against the bundled packages, and the packed tarball under Bun without rebuilding the host addon), then runs `bun run typecheck`, `bun run typecheck:tui`, `bun run typecheck:tests`, `bun run lint:ast-grep`, `bun run test:ast-grep`, `bun test`, and `npm publish --provenance --access public --ignore-scripts`. The repository must have a single secret configured: `NPM_TOKEN` (an npm automation token with publish rights for the package name in `package.json`).

Before publishing, run a local package check:

```bash
bun run typecheck
bun run typecheck:tui
bun run typecheck:tests
.venv/bin/python -m ruff check python/
bun run lint:ast-grep
bun run test:ast-grep
bun test
bun run test:coverage
bun run check:coverage
bun run prepack
npm pack --dry-run
```

The `3.3.0` release is the current V2-only line (`2.0.0` was the first). The npm `latest` tag must point at a `2.0.0`-or-newer package for the bare package name to load in OpenCode 2. If you publish under a scope instead, update `package.json`, the install snippet, and this release tag convention together.

## Effect LSP setup (for development)

This project uses the [Effect Language Service](https://effect.website/docs/getting-started/devtools/) to surface Effect-specific diagnostics at build time and in the editor.

The `tsconfig.json` already includes the plugin:

```json
{
  "compilerOptions": {
    "plugins": [{ "name": "@effect/language-service" }]
  }
}
```

### Build-time diagnostics (optional, opt-in)

`effect-language-service patch` modifies the local `node_modules/typescript` so that `tsc --noEmit` reports Effect-specific diagnostics. This is **opt-in** because it mutates your local install.

```bash
bun run prepare:effect-lsp     # alias for: effect-language-service patch
bun run typecheck              # now also catches "Effect must be yielded" and similar
```

The project does NOT add this as a `prepare` script. Patch only when you want it.

### Editor integration

For VS Code, Cursor, Zed or NVim, make sure the editor uses the workspace TypeScript (not the bundled one). In VS Code / Cursor, open a `.ts` file, click the TypeScript version in the status bar, and select **Use Workspace Version**.

The `opencode-v2-lsp-support` TypeScript LSP also picks up the workspace TypeScript and therefore respects the `@effect/language-service` plugin. A minimal `opencode.json` in the project root enables it:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "lsp": {
    "typescript": {
      "command": ["typescript-language-server", "--stdio"],
      "extensions": [".ts", ".tsx", ".mts", ".cts"]
    }
  }
}
```

## Development

```bash
bun install
bun run typecheck
bun run typecheck:tests
bun test
.venv/bin/python -m ruff check python/
bun run build
```

Layout:

```
server.js                 # V2 local-directory entrypoint (re-exports dist/index.js)
src/
  index.ts                # re-exports the plugin
  plugin.ts               # V2 lifecycle: setup(), RPC, hook install, cleanup
  plugin-v2.ts            # V2 adapter: JSON Schema inputs, permission.assert, result mapping
  plugin-options.ts       # per-instance options + env precedence
  registrations.ts        # tool definitions + permission names
  notebook-hooks.ts       # pure changed/no-op rules and result helpers
  notebook-diagnostics.ts # pyright virtual-document diagnostics + LSP metadata
  plugin-maintenance.ts   # startup cleanup and bounded plugin warning logging
  lsp.ts                  # virtual notebook document, LSP 3.17 notebook snapshots/diffs + position mapping
  rpc.ts                  # public RPC contract and kernel/document types (kernelChanged/changed events)
  tui.tsx                 # OpenCode TUI plugin: /kernel panel, sidebar section, footer status
  tui-state.ts            # pure TUI status/sidebar formatting and session routing
  tool.ts                 # internal zod tool contract shared by the tool implementations
  domain/                 # zod schemas + types for cells, outputs, execution
  services/               # services grouped by subsystem (kernel/, execution/,
                          # notebook-edit/, notebook-file/, notebook-output/,
                          # path/, python/) + small root services
  format/                 # markdown / output / diagnostic formatters
    attachments/          # bounded CommonMark attachment expansion
    notebook/             # markdown/percent notebook formatters
  tools/                  # one file per tool, thin wrapper over services
  utils/                  # limits, paths, mime, truncate, warnings, helpers
    fs/                   # native pinned fs, errors, probes, realpath, read-identity
    json-patch/           # lossless JSON patch parser/model/format/equal/failure
    process/              # containment, process tree, Windows job/window helpers
  virtual-materialize/    # safe notebook-adjacent sidecar writer/cleanup/lease
python/
  ipynb_runner.py         # JSON-stdin/stdout entrypoint and serve/watchdog lifecycle
  ipynb_helper/           # protocol, validation, output summaries, env, processes, one-shot/serve
  tests/                  # pytest oracle for the Python mutation suite
  requirements.txt        # runtime execution deps
  requirements-test.txt   # CI/test dev deps (-r requirements.txt, ruff, pytest, numpy, matplotlib, scikit-learn, markdown-it-py)
  requirements-mutation.txt # mutmut + pytest for mutation testing
test/
  fixtures/               # simple.ipynb, outputs.ipynb, error.ipynb, error-propagation.ipynb, images.ipynb, sales.ipynb, commonmark-spec.json, README.md
  unit/                   # bun:test suites
  integration/            # runnable notebook fixtures and warm-kernel tests
  tui.test.ts             # TUI state helpers and Solid build transform
  tui-render.test.ts      # rendered footer/sidebar/panel frames and keymap commands
docs/
  architecture.md         # module map, lifecycle, LSP and file-safety invariants
  assurance.md            # executable evidence matrix and verification boundaries
  contributing.md         # setup, commands, adding tools, review/release checklist
```

The plugin targets `@opencode/plugin` `^2.4.0` (2.4.x; tested with 2.4.1). It is V2-only and Bun-only at runtime: there is no V1 `server()` entrypoint, and the published bundle is not Node.js-compatible.

Architecture and contribution notes:

- [Architecture](./docs/architecture.md)
- [Assurance](./docs/assurance.md)
- [Contributing](./docs/contributing.md)
- [`opencode.example.jsonc`](./opencode.example.jsonc) is the versioned, machine-independent local config example. The real `opencode.jsonc` is intentionally not versioned because it contains machine-specific paths.

### Development environment on WSL

Use a native Linux Bun inside WSL, not the Windows npm shim. Running `bun install` through Windows Bun against a WSL path can corrupt `node_modules` or fail to replace `bun.lock`.

```bash
curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"

uv venv .venv
uv pip install --python .venv/bin/python pip -r python/requirements-test.txt
.venv/bin/python -m ipykernel install --user --name python3
PATH="$PWD/.venv/bin:$PATH" bun test
```

## License

MIT. See `LICENSE`. The bundled third-party packages in `dist/` and their full license and copyright texts are listed in `THIRD_PARTY_NOTICES.md`. Report security vulnerabilities privately as described in [`SECURITY.md`](./SECURITY.md).
