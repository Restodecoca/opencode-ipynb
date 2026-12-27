#!/usr/bin/env bun
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { NATIVE_PLATFORMS, hostNativeTag } from "./native-binary.mjs"
import { NATIVE_ADDON_EXPORTS } from "./native-exports.mjs"
import { npmInvocation } from "./npm-command.mjs"

if (process.versions.bun === undefined) {
  console.error(
    "tarball-smoke: must run under Bun; the published bundle is Bun-targeted and not Node-compatible"
  )
  process.exit(1)
}

const tarball = process.argv[2]
if (tarball === undefined || !fs.existsSync(tarball)) {
  console.error("tarball-smoke: a packed npm tarball is required")
  process.exit(2)
}

const consumer = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-tarball-consumer-"))
try {
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module" }, null, 2) + "\n"
  )
  const install = npmInvocation([
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--package-lock=false",
    tarball
  ])
  execFileSync(install.command, install.args, {
    cwd: consumer,
    stdio: "inherit"
  })

  const root = path.resolve(import.meta.dir, "..")
  const hostTag = hostNativeTag()
  if (hostTag === undefined) {
    throw new Error(`tarball-smoke: unsupported host platform ${process.platform}-${process.arch}`)
  }
  const hostNative = NATIVE_PLATFORMS.find((entry) => entry.tag === hostTag)
  if (hostNative === undefined) {
    throw new Error(`tarball-smoke: missing native definition for ${hostTag}`)
  }
  const requireAll = process.env.OPENCODE_IPYNB_REQUIRE_ALL_NATIVE === "1"
  const helperFiles = fs
    .readdirSync(path.join(root, "python", "ipynb_helper"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
    .map((entry) => `python/ipynb_helper/${entry.name}`)
    .sort()
  const installed = path.join(consumer, "node_modules", "opencode-ipynb")
  for (const required of [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/lsp.js",
    "dist/lsp.d.ts",
    "dist/rpc.js",
    "dist/rpc.d.ts",
    "dist/tui.js",
    "dist/tui.d.ts",
    "server.js",
    "server.d.ts",
    "python/ipynb_runner.py",
    ...helperFiles,
    "python/requirements.txt",
    hostNative.path,
    ...(requireAll ? NATIVE_PLATFORMS.map((entry) => entry.path) : []),
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "SECURITY.md",
    "THIRD_PARTY_NOTICES.md"
  ]) {
    assert.ok(fs.existsSync(path.join(installed, required)), `installed tarball is missing ${required}`)
  }
  const installedNotices = fs.readFileSync(
    path.join(installed, "THIRD_PARTY_NOTICES.md"),
    "utf8"
  )
  const repositoryNotices = fs.readFileSync(
    path.join(root, "THIRD_PARTY_NOTICES.md"),
    "utf8"
  )
  assert.equal(
    installedNotices.replace(/\r\n/g, "\n"),
    repositoryNotices.replace(/\r\n/g, "\n"),
    "installed THIRD_PARTY_NOTICES.md does not match the checked-in notices"
  )
  assert.match(installedNotices, /^## Bundled packages \(\d+\)$/m)
  assert.match(installedNotices, /^### Copyright /m)
  assert.match(installedNotices, /Permission is hereby granted, free of charge/)
  assert.match(installedNotices, /THE SOFTWARE IS PROVIDED/)
  for (const forbidden of [".github", "scripts", "test", "docs", "src"]) {
    assert.ok(!fs.existsSync(path.join(installed, forbidden)), `installed tarball contains ${forbidden}`)
  }
  assert.ok(
    !fs.existsSync(path.join(installed, "native", "build", "opencode_ipynb_native.node")),
    "installed tarball contains an untagged root native addon"
  )
  const nativeTagDir = path.join(installed, "native", "build")
  const installedNativeTags = fs
    .readdirSync(nativeTagDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  assert.deepEqual(
    installedNativeTags.sort(),
    (requireAll ? NATIVE_PLATFORMS : [hostNative]).map((entry) => entry.tag).sort()
  )

  fs.writeFileSync(
    path.join(consumer, "smoke.mjs"),
    `import assert from "node:assert/strict"
import plugin, {
  buildNotebookVirtualDocument,
  makePositionMapper,
  NotebookRpc,
  sanitizeNotebookText,
  toCellPosition,
  toVirtualPosition
} from "opencode-ipynb"
import * as lsp from "opencode-ipynb/lsp"
import { NotebookRpc as RpcExport } from "opencode-ipynb/rpc"
import serverPlugin from "opencode-ipynb/server.js"
import tuiPlugin from "opencode-ipynb/tui"
import { createRequire } from "node:module"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
const nativeRequire = createRequire(import.meta.url)
const nativeAddon = nativeRequire(${JSON.stringify(path.join(installed, hostNative.path))})
for (const name of ${JSON.stringify(NATIVE_ADDON_EXPORTS)}) {
  assert.equal(
    typeof nativeAddon[name],
    "function",
    "native addon export " + name + " is not a function"
  )
}

assert.equal(plugin.id, "opencode-ipynb")
assert.equal(serverPlugin.id, "opencode-ipynb")
assert.equal(tuiPlugin.id, "opencode-ipynb.tui")
assert.equal(typeof plugin.setup, "function")
assert.equal(typeof lsp.buildNotebookVirtualDocument, "function")
assert.equal(typeof RpcExport, "object")
assert.equal(RpcExport.id, NotebookRpc.id)
const notebook = {
  metadata: { language_info: { name: "python" } },
  cells: [{ cell_type: "code", source: ["x = 1\\n", "print(x)"] }]
}
const document = buildNotebookVirtualDocument(notebook, { filePath: "/tmp/notebook.ipynb" })
assert.equal(document.text, "x = 1\\nprint(x)")
assert.equal(document.cells[0].cellIndex, 0)
assert.deepEqual(toCellPosition(document, 1, 2), { cellIndex: 0, line: 1, character: 2 })
assert.deepEqual(toVirtualPosition(document, 0, 1, 2), { line: 1, character: 2 })
const mapper = makePositionMapper(document)
assert.deepEqual(mapper.toCellPosition(0, 1), { cellIndex: 0, line: 0, character: 1 })
assert.equal(typeof sanitizeNotebookText(document), "string")
assert.equal(NotebookRpc.id, "opencode-ipynb")
assert.equal(typeof NotebookRpc.methods.document, "object")
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-smoke-"))
const savedTmp = {
  TMPDIR: process.env.TMPDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP
}
process.env.TMPDIR = workdir
process.env.TEMP = workdir
process.env.TMP = workdir
const context = {
  location: { directory: workdir, project: { directory: workdir } },
  options: { lspDiagnostics: false },
  permission: { assert: async () => {} },
  session: { get: async () => ({ location: { directory: workdir } }) },
  rpc: {
    register: async () => ({
      dispose: async () => {},
      events: { emit: async () => {} }
    })
  },
  tool: {
    transform: async (callback) => {
      callback({ add: () => {}, namespace: () => {} })
      return { dispose: async () => {} }
    },
    hook: async () => ({ dispose: async () => {} })
  }
}
const cleanup = await plugin.setup(context)
try {
  await cleanup()
} finally {
  for (const key of ["TMPDIR", "TEMP", "TMP"]) {
    if (savedTmp[key] === undefined) delete process.env[key]
    else process.env[key] = savedTmp[key]
  }
  fs.rmSync(workdir, { recursive: true, force: true })
}
console.log("tarball-smoke: root, lsp, rpc, server.js and bundled native loader passed")
`
  )
  execFileSync(process.execPath, [path.join(consumer, "smoke.mjs")], {
    cwd: consumer,
    stdio: "inherit"
  })
  await import(pathToFileURL(path.join(installed, "server.js")).href)
  const tsc = path.resolve(
    import.meta.dir,
    "..",
    "node_modules",
    "typescript",
    "bin",
    "tsc"
  )
  if (!fs.existsSync(tsc)) {
    throw new Error(
      "tarball-smoke: TypeScript compiler is missing; run bun install before packing"
    )
  }
  fs.writeFileSync(
    path.join(consumer, "consumer.ts"),
    `import plugin, { buildNotebookVirtualDocument, type NotebookLike } from "opencode-ipynb"
import * as lsp from "opencode-ipynb/lsp"
import { NotebookRpc } from "opencode-ipynb/rpc"
import serverPlugin from "opencode-ipynb/server.js"
import tuiPlugin from "opencode-ipynb/tui"
const notebook: NotebookLike = { metadata: {}, cells: [] }
const document = buildNotebookVirtualDocument(notebook, { filePath: "/tmp/notebook.ipynb" })
void plugin
void lsp
void NotebookRpc
void serverPlugin
void tuiPlugin
void document
`
  )
  fs.writeFileSync(
    path.join(consumer, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: []
        },
        include: ["consumer.ts"]
      },
      null,
      2
    ) + "\n"
  )
  execFileSync(process.execPath, [tsc, "--project", path.join(consumer, "tsconfig.json")], {
    cwd: consumer,
    stdio: "inherit"
  })
  console.log("tarball-smoke: server.js/tui imports and TypeScript consumer check passed")
} finally {
  fs.rmSync(consumer, { recursive: true, force: true })
}
