import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { buildNotebookVirtualDocument } from "../../src/lsp.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { cleanupVirtualDocuments } from "../../src/virtual-materialize/index.js"
import { contentHash } from "../../src/virtual-materialize/sidecar.js"

const repoRoot = path.resolve(import.meta.dir, "..", "..")

const notebook = {
  metadata: {
    kernelspec: { name: "python3", language: "python" },
    language_info: { name: "python", file_extension: ".py" }
  },
  cells: [{ cell_type: "code", source: "x = 1" }]
}

const withTemp = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-quarantine-crash-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const runCrashScript = async (script: string): Promise<void> => {
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe"
  })
  const code = await child.exited
  if (code !== 0) {
    const stderr = await new Response(child.stderr).text()
    throw new Error(`crash helper failed with code ${code}: ${stderr}`)
  }
}

const crashHook = (source: string): string => `
const sidecarPattern = /^opencode-ipynb-lsp-[0-9a-f]{16}\\.py$/
const quarantinePattern = /^\\.opencode-ipynb-lsp-[0-9a-f]{16}\\.py\\.[0-9a-f]{12}\\.tmp$/
setPinnedDirHooks({
  rename: async (pinned, from, to, replace) => {
    pinned.rename(from, to, replace)
    if (sidecarPattern.test(from) && quarantinePattern.test(to)) {
      process.exit(0)
    }
  }
})
${source}
`

const leaseFiles = (root: string): Array<string> => {
  const owners = path.join(root, ".opencode", "ipynb-lsp", "owners")
  if (!fs.existsSync(owners)) return []
  return fs
    .readdirSync(owners)
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(owners, name))
}

const tempFiles = (root: string): Array<string> =>
  fs.readdirSync(root).filter((name) => name.endsWith(".tmp"))

const sidecarPatternForTest = (name: string): boolean =>
  /^opencode-ipynb-lsp-[0-9a-f]{16}\.py$/.test(name)

describe("sidecar quarantine crash recovery", () => {
  it.skipIf(process.platform === "win32")("recovers an orphaned quarantine after a crash during own sidecar cleanup", async () => {
    await withTemp(async (dir) => {
      const file = path.join(dir, "nav.ipynb")
      fs.writeFileSync(file, "{}")
      const virtualModule = path.join(repoRoot, "src", "virtual-materialize", "index.ts")
      const lspModule = path.join(repoRoot, "src", "lsp.ts")
      const hooksModule = path.join(repoRoot, "test", "native-fs-hooks.ts")
      const script = `
import { materializeVirtualDocument, cleanupVirtualDocuments } from ${JSON.stringify(virtualModule)}
import { buildNotebookVirtualDocument } from ${JSON.stringify(lspModule)}
import { setPinnedDirHooks } from ${JSON.stringify(hooksModule)}
const notebook = { metadata: { language_info: { name: "python", file_extension: ".py" } }, cells: [{ cell_type: "code", source: "x = 1" }] }
const document = buildNotebookVirtualDocument(notebook, { filePath: ${JSON.stringify(file)} })
await materializeVirtualDocument(document, ${JSON.stringify(dir)})
${crashHook(`await cleanupVirtualDocuments(${JSON.stringify(dir)})`)}
`
      await runCrashScript(script)
      expect(tempFiles(dir)).toHaveLength(1)
      const leasesBefore = leaseFiles(dir)
      expect(leasesBefore).toHaveLength(1)
      const registered = JSON.parse(fs.readFileSync(leasesBefore[0]!, "utf8")) as {
        sidecars: Array<{ path: string }>
      }
      expect(
        registered.sidecars.some((entry) => entry.path.endsWith(".tmp"))
      ).toBe(true)
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(dir, { scope: {}, warningSink: sink })
      expect(tempFiles(dir)).toEqual([])
      expect(leaseFiles(dir)).toEqual([])
      expect(fs.existsSync(path.join(dir, ".opencode"))).toBe(false)
      expect(sink.drain()).toEqual([])
    })
  })

  it.skipIf(process.platform === "win32")("recovers an orphaned quarantine after a crash during stale lease cleanup", async () => {
    await withTemp(async (dir) => {
      const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
      const sidecar = path.join(dir, sidecarName)
      const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
      const staleLease = path.join(
        dir,
        ".opencode",
        "ipynb-lsp",
        "owners",
        `${leaseToken}.json`
      )
      fs.mkdirSync(path.dirname(staleLease), { recursive: true })
      fs.writeFileSync(sidecar, "stale body")
      fs.writeFileSync(
        staleLease,
        JSON.stringify({
          version: 1,
          token: leaseToken,
          pid: 999_999_999,
          start: "xdeadbeef",
          sidecars: [{ path: sidecarName, hash: contentHash("stale body") }]
        })
      )
      const virtualModule = path.join(repoRoot, "src", "virtual-materialize", "index.ts")
      const hooksModule = path.join(repoRoot, "test", "native-fs-hooks.ts")
      const script = `
import { cleanupVirtualDocuments } from ${JSON.stringify(virtualModule)}
import { setPinnedDirHooks } from ${JSON.stringify(hooksModule)}
${crashHook(`await cleanupVirtualDocuments(${JSON.stringify(dir)})`)}
`
      await runCrashScript(script)
      expect(fs.existsSync(sidecar)).toBe(false)
      expect(tempFiles(dir)).toHaveLength(1)
      const leasesBefore = leaseFiles(dir)
      expect(leasesBefore).toHaveLength(2)
      const registeredTemps = leasesBefore.flatMap((lease) => {
        const parsed = JSON.parse(fs.readFileSync(lease, "utf8")) as {
          sidecars: Array<{ path: string }>
        }
        return parsed.sidecars.filter((entry) => entry.path.endsWith(".tmp"))
      })
      expect(registeredTemps).toHaveLength(1)
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(dir, { scope: {}, warningSink: sink })
      expect(tempFiles(dir)).toEqual([])
      expect(leaseFiles(dir)).toEqual([])
      expect(fs.existsSync(path.join(dir, ".opencode"))).toBe(false)
      expect(sink.drain()).toEqual([])
    })
  })

  it.skipIf(process.platform === "win32")("recovers a quarantine when the parent directory is renamed during removal", async () => {
    await withTemp(async (root) => {
      const sub = path.join(root, "sub")
      const parked = path.join(root, "dist")
      fs.mkdirSync(sub)
      const file = path.join(sub, "nav.ipynb")
      fs.writeFileSync(file, "{}")
      const virtualModule = path.join(repoRoot, "src", "virtual-materialize", "index.ts")
      const lspModule = path.join(repoRoot, "src", "lsp.ts")
      const hooksModule = path.join(repoRoot, "test", "native-fs-hooks.ts")
      const script = `
import * as fs from "node:fs"
import { materializeVirtualDocument, cleanupVirtualDocuments } from ${JSON.stringify(virtualModule)}
import { buildNotebookVirtualDocument } from ${JSON.stringify(lspModule)}
import { setPinnedDirHooks } from ${JSON.stringify(hooksModule)}
const notebook = { metadata: { language_info: { name: "python", file_extension: ".py" } }, cells: [{ cell_type: "code", source: "x = 1" }] }
const document = buildNotebookVirtualDocument(notebook, { filePath: ${JSON.stringify(file)} })
await materializeVirtualDocument(document, ${JSON.stringify(root)})
const sidecarPattern = /^opencode-ipynb-lsp-[0-9a-f]{16}\\.py$/
const quarantinePattern = /^\\.opencode-ipynb-lsp-[0-9a-f]{16}\\.py\\.[0-9a-f]{12}\\.tmp$/
setPinnedDirHooks({
  rename: async (pinned, from, to, replace) => {
    if (sidecarPattern.test(from) && quarantinePattern.test(to)) {
      fs.renameSync(${JSON.stringify(sub)}, ${JSON.stringify(parked)})
      pinned.rename(from, to, replace)
      process.exit(0)
    }
    pinned.rename(from, to, replace)
  }
})
await cleanupVirtualDocuments(${JSON.stringify(root)})
`
      await runCrashScript(script)
      expect(fs.readdirSync(parked).filter((name) => name.endsWith(".tmp"))).toHaveLength(1)
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(root, { scope: {}, warningSink: sink })
      expect(fs.readdirSync(parked).filter((name) => name.endsWith(".tmp"))).toEqual([])
      expect(leaseFiles(root)).toEqual([])
      expect(sink.drain()).toEqual([])
    })
  })

  it.skipIf(process.platform === "win32")("recovers a moved restored sidecar after a crash before final lease write", async () => {
    await withTemp(async (root) => {
      const sub = path.join(root, "sub")
      const parked = path.join(root, "sub-parked")
      fs.mkdirSync(sub)
      const file = path.join(sub, "nav.ipynb")
      fs.writeFileSync(file, "{}")
      const virtualModule = path.join(repoRoot, "src", "virtual-materialize", "index.ts")
      const lspModule = path.join(repoRoot, "src", "lsp.ts")
      const hooksModule = path.join(repoRoot, "test", "native-fs-hooks.ts")
      const script = `
import * as fs from "node:fs"
import { materializeVirtualDocument, cleanupVirtualDocuments } from ${JSON.stringify(virtualModule)}
import { buildNotebookVirtualDocument } from ${JSON.stringify(lspModule)}
import { setPinnedDirHooks } from ${JSON.stringify(hooksModule)}
const notebook = { metadata: { language_info: { name: "python", file_extension: ".py" } }, cells: [{ cell_type: "code", source: "x = 1" }] }
const document = buildNotebookVirtualDocument(notebook, { filePath: ${JSON.stringify(file)} })
await materializeVirtualDocument(document, ${JSON.stringify(root)})
const sidecarPattern = /^opencode-ipynb-lsp-[0-9a-f]{16}\\.py$/
const quarantinePattern = /^\\.opencode-ipynb-lsp-[0-9a-f]{16}\\.py\\.[0-9a-f]{12}\\.tmp$/
let swapped = false
setPinnedDirHooks({
  rename: async (pinned, from, to, replace) => {
    if (!swapped && sidecarPattern.test(from) && quarantinePattern.test(to)) {
      swapped = true
      fs.renameSync(${JSON.stringify(sub)}, ${JSON.stringify(parked)})
      pinned.rename(from, to, replace)
      return
    }
    if (swapped && from.endsWith(".tmp") && sidecarPattern.test(to)) {
      pinned.rename(from, to, replace)
      process.exit(0)
    }
    pinned.rename(from, to, replace)
  },
  unlink: async (pinned, name) => {
    if (name.endsWith(".tmp")) throw Object.assign(new Error("busy"), { code: "EBUSY" })
    pinned.unlink(name)
  }
})
await cleanupVirtualDocuments(${JSON.stringify(root)})
`
      await runCrashScript(script)
      expect(
        fs.readdirSync(parked).filter((name) => sidecarPatternForTest(name))
      ).toHaveLength(1)
      await cleanupVirtualDocuments(root, { scope: {} })
      expect(
        fs.readdirSync(parked).filter((name) => sidecarPatternForTest(name))
      ).toEqual([])
      expect(leaseFiles(root)).toEqual([])
    })
  })

  it.skipIf(process.platform === "win32")("recovers a lease-registered quarantine after a crash following a failed restore", async () => {
    await withTemp(async (dir) => {
      const file = path.join(dir, "nav.ipynb")
      const document = buildNotebookVirtualDocument(notebook, { filePath: file })
      const virtualModule = path.join(repoRoot, "src", "virtual-materialize", "index.ts")
      const script = `
import { materializeVirtualDocument, cleanupVirtualDocuments } from ${JSON.stringify(virtualModule)}
import { buildNotebookVirtualDocument } from ${JSON.stringify(path.join(repoRoot, "src", "lsp.ts"))}
import { setPinnedDirHooks } from ${JSON.stringify(path.join(repoRoot, "test", "native-fs-hooks.ts"))}
const notebook = { metadata: { language_info: { name: "python", file_extension: ".py" } }, cells: [{ cell_type: "code", source: "x = 1" }] }
const document = buildNotebookVirtualDocument(notebook, { filePath: ${JSON.stringify(file)} })
await materializeVirtualDocument(document, ${JSON.stringify(dir)})
setPinnedDirHooks({
  unlink: async (pinned, name) => {
    if (name.endsWith(".tmp")) throw Object.assign(new Error("busy"), { code: "EBUSY" })
    pinned.unlink(name)
  },
  rename: async (pinned, from, to, replace) => {
    if (from.endsWith(".tmp")) throw Object.assign(new Error("refused"), { code: "EPERM" })
    pinned.rename(from, to, replace)
  }
})
await cleanupVirtualDocuments(${JSON.stringify(dir)})
`
      await runCrashScript(script)
      expect(fs.existsSync(document.filePath)).toBe(false)
      expect(tempFiles(dir)).toHaveLength(1)
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(dir, { scope: {}, warningSink: sink })
      expect(tempFiles(dir)).toEqual([])
      expect(leaseFiles(dir)).toEqual([])
    })
  })
})
