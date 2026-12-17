import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { buildNotebookVirtualDocument } from "../../src/lsp.js"
import { MAX_NOTEBOOK_BYTES } from "../../src/utils/limits.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import {
  cleanupVirtualDocuments,
  hasMaterializedDocument,
  materializeVirtualDocument,
  materializedPath,
  refreshMaterializedDocument
} from "../../src/virtual-materialize/index.js"
import { setPinnedDirHooks } from "../native-fs-hooks.js"
import { setBeforeRenameHook } from "../native-write-hooks.js"
import { contentHash } from "../../src/virtual-materialize/sidecar.js"
import { mkfifoAvailable, samePhysicalPath } from "../helpers.js"

const notebook = {
  metadata: {
    kernelspec: { name: "python3", language: "python" },
    language_info: { name: "python", file_extension: ".py" }
  },
  cells: [
    { cell_type: "code", source: "def add(a: int, b: int) -> int:\n    return a + b" },
    { cell_type: "code", source: "result = add(1, 2)" }
  ]
}

describe("virtual notebook materialization", () => {
  it("writes the virtual document inside the worktree and maps lines to cells", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(path.dirname(materialized.path)).toBe(dir)
      expect(path.basename(materialized.path)).toMatch(/^opencode-ipynb-lsp-[0-9a-f]{16}\.py$/)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(document.text)
      expect(materialized.cells).toEqual([
        { cellIndex: 0, cellType: "code", startLine: 1, endLine: 2 },
        { cellIndex: 1, cellType: "code", startLine: 3, endLine: 3 }
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })


  it.skipIf(process.platform === "win32")("forces 0600 even when the sidecar path pre-exists with 0644", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-mode-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const target = materializedPath(file, dir)
    fs.writeFileSync(target, "OLD")
    fs.chmodSync(target, 0o644)
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(fs.statSync(materialized.path).mode & 0o777).toBe(0o600)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(document.text)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("rewrites a matching sidecar whose mode is not exactly 0600", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-fast-mode-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const first = await materializeVirtualDocument(document, dir)
      fs.chmodSync(first.path, 0o400)
      const second = await materializeVirtualDocument(document, dir)
      expect(fs.statSync(second.path).mode & 0o777).toBe(0o600)
      expect(fs.readFileSync(second.path, "utf8")).toBe(document.text)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not read an oversized existing sidecar into memory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-large-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const target = materializedPath(file, dir)
    const descriptor = fs.openSync(target, "w")
    try {
      fs.ftruncateSync(descriptor, MAX_NOTEBOOK_BYTES + 1)
    } finally {
      fs.closeSync(descriptor)
    }
    const original = fs.promises.readFile
    let sidecarReads = 0
    const spy = spyOn(fs.promises, "readFile").mockImplementation(((
      targetPath: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (path.resolve(String(targetPath)) === path.resolve(target)) {
        sidecarReads += 1
        return Promise.reject(Object.assign(new Error("unbounded read refused"), { code: "EIO" }))
      }
      return (original as unknown as (...args: unknown[]) => Promise<unknown>)(targetPath, ...rest)
    }) as unknown as typeof fs.promises.readFile)
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(sidecarReads).toBe(0)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(document.text)
    } finally {
      spy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("bounds the sidecar read even if the file grows after stat", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-grow-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const target = materializedPath(file, dir)
    fs.writeFileSync(target, "OLD")
    const original = fs.promises.open
    let unboundedReads = 0
    let largestRead = 0
    const spy = spyOn(fs.promises, "open").mockImplementation((async (...args: any[]) => {
      const handle = await (original as any)(...args)
      if (!samePhysicalPath(String(args[0]), target)) return handle
      const stat = await handle.stat()
      return {
        stat: async () => ({ ...stat, size: 1, isFile: () => stat.isFile() }),
        readFile: async () => {
          unboundedReads += 1
          return Buffer.alloc(MAX_NOTEBOOK_BYTES + 1)
        },
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          largestRead = Math.max(largestRead, length)
          return handle.read(buffer, offset, length, position)
        },
        close: () => handle.close()
      }
    }) as typeof fs.promises.open)
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(unboundedReads).toBe(0)
      expect(largestRead).toBeGreaterThan(0)
      expect(largestRead).toBeLessThanOrEqual(MAX_NOTEBOOK_BYTES + 1)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(document.text)
    } finally {
      spy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("writes the sidecar atomically with 0600 mode and no temp leftovers", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-sync-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(document.text)
      if (process.platform !== "win32") {
        expect(fs.statSync(materialized.path).mode & 0o777).toBe(0o600)
      }
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("removes only the materialized sidecar", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(fs.existsSync(materialized.path)).toBe(true)
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(materialized.path)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not delete a sidecar path that was replaced by another file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-owned-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      fs.writeFileSync(materialized.path, "user content")
      await cleanupVirtualDocuments(dir)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe("user content")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("replaces a symlink at the target instead of writing through it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-out-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const outsideFile = path.join(outside, "keep.py")
    fs.writeFileSync(outsideFile, "outside")
    const target = materializedPath(file)
    fs.symlinkSync(outsideFile, target)
    try {
      await materializeVirtualDocument(document, dir)
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside")
      expect(fs.readFileSync(target, "utf8")).toBe(document.text)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("writes neither sidecar nor lease when cancelled before starting", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-cancel-start-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const controller = new AbortController()
    controller.abort()
    try {
      await expect(
        materializeVirtualDocument(document, dir, { signal: controller.signal })
      ).rejects.toThrow("cancelled")
      expect(fs.existsSync(materializedPath(file, dir))).toBe(false)
      expect(fs.existsSync(path.join(dir, ".opencode"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("leaves no sidecar or temp when cancelled before rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-cancel-rename-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const controller = new AbortController()
    setBeforeRenameHook(() => {
      controller.abort()
    })
    try {
      await expect(
        materializeVirtualDocument(document, dir, { signal: controller.signal })
      ).rejects.toThrow("cancelled")
      expect(fs.existsSync(materializedPath(file, dir))).toBe(false)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
      expect(fs.existsSync(path.join(dir, ".opencode"))).toBe(false)
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("writes the sidecar but no lease when cancelled before the lease rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-cancel-lease-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const controller = new AbortController()
    setBeforeRenameHook((target) => {
      if (target.endsWith(".json")) controller.abort()
    })
    try {
      await expect(
        materializeVirtualDocument(document, dir, { signal: controller.signal })
      ).rejects.toThrow("cancelled")
      expect(fs.existsSync(materializedPath(file, dir))).toBe(true)
      const owners = path.join(dir, ".opencode", "ipynb-lsp", "owners")
      expect(fs.existsSync(owners) ? fs.readdirSync(owners) : []).toEqual([])
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refreshes an existing sidecar after the notebook changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      const changed = {
        ...notebook,
        cells: [
          { cell_type: "code", source: "def fresh(): pass" },
          { cell_type: "code", source: "result = fresh()" }
        ]
      }
      const next = buildNotebookVirtualDocument(changed, { filePath: file })
      await expect(refreshMaterializedDocument(next, dir)).resolves.toBe(true)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(next.text)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does nothing when the notebook was never materialized", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      await expect(refreshMaterializedDocument(document, dir)).resolves.toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not rewrite a sidecar whose content is already current", async () => {    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const first = await materializeVirtualDocument(document, dir)
      const inode = fs.statSync(first.path).ino
      const original = fs.promises.rename
      let renames = 0
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        renames += 1
        return original(from, to)
      }) as unknown as typeof fs.promises.rename)
      try {
        await materializeVirtualDocument(document, dir)
        expect(renames).toBe(0)
        expect(fs.statSync(first.path).ino).toBe(inode)
        expect(fs.readFileSync(first.path, "utf8")).toBe(document.text)
      } finally {
        spy.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("skips the rewrite when a refresh produces identical text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const first = await materializeVirtualDocument(document, dir)
      const inode = fs.statSync(first.path).ino
      const original = fs.promises.rename
      let renames = 0
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        renames += 1
        return original(from, to)
      }) as unknown as typeof fs.promises.rename)
      try {
        await expect(refreshMaterializedDocument(document, dir)).resolves.toBe(true)
        expect(renames).toBe(0)
        expect(fs.statSync(first.path).ino).toBe(inode)
      } finally {
        spy.mockRestore()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a sidecar materialized during cleanup tracked for the next sweep", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-race-"))
    const fileB = path.join(dir, "b.ipynb")
    const fileC = path.join(dir, "c.ipynb")
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => {}
    const rmEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    setPinnedDirHooks({
      unlink: async (dir, name) => {
        if (name.includes("opencode-ipynb-lsp-")) {
          entered()
          await gate
        }
        dir.unlink(name)
      }
    })
    try {
      const b = await materializeVirtualDocument(
        buildNotebookVirtualDocument(notebook, { filePath: fileB }),
        dir
      )
      const cleanup = cleanupVirtualDocuments(dir)
      await rmEntered
      const c = await materializeVirtualDocument(
        buildNotebookVirtualDocument(notebook, { filePath: fileC }),
        dir
      )
      release()
      await cleanup
      setPinnedDirHooks(undefined)
      expect(fs.existsSync(b.path)).toBe(false)
      expect(fs.existsSync(c.path)).toBe(true)
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(c.path)).toBe(false)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("resolves a sidecar path for a notebook whose directory does not exist yet", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-missing-"))
    try {
      const target = materializedPath(path.join(dir, "missing", "nav.ipynb"))
      expect(path.dirname(target)).toBe(path.join(dir, "missing"))
      expect(path.basename(target)).toMatch(/^opencode-ipynb-lsp-[0-9a-f]{16}\.py$/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("places a symlinked notebook sidecar beside its real target", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-linkfile-"))
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-target-"))
    const target = path.join(targetDir, "real.ipynb")
    const link = path.join(dir, "link.ipynb")
    fs.writeFileSync(target, "{}")
    fs.symlinkSync(target, link)
    try {
      const sidecar = materializedPath(link)
      expect(path.dirname(sidecar)).toBe(fs.realpathSync.native(targetDir))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(targetDir, { recursive: true, force: true })
    }
  })

  it("refuses a directory at the sidecar path without creating a temp file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    fs.mkdirSync(materializedPath(file, dir))
    try {
      await expect(materializeVirtualDocument(document, dir)).rejects.toThrow(
        "Refusing to replace a directory"
      )
      await expect(hasMaterializedDocument(dir, file)).resolves.toBe(false)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("uses the real notebook identity for symlink aliases", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-alias-"))
    const real = path.join(dir, "real.ipynb")
    const alias = path.join(dir, "alias.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: real })
    fs.writeFileSync(real, "{}")
    fs.symlinkSync(real, alias)
    try {
      const first = await materializeVirtualDocument(document, dir)
      const aliased = buildNotebookVirtualDocument(notebook, { filePath: alias })
      const second = await materializeVirtualDocument(aliased, dir)
      expect(second.path).toBe(first.path)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("scopes tracked sidecars per owner in the same project", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-scope-"))
    const fileA = path.join(dir, "a.ipynb")
    const fileB = path.join(dir, "b.ipynb")
    const scopeA = {}
    const scopeB = {}
    try {
      const first = await materializeVirtualDocument(
        buildNotebookVirtualDocument(notebook, { filePath: fileA }),
        dir,
        { scope: scopeA }
      )
      const second = await materializeVirtualDocument(
        buildNotebookVirtualDocument(notebook, { filePath: fileB }),
        dir,
        { scope: scopeB }
      )
      await cleanupVirtualDocuments(dir, { scope: scopeA })
      expect(fs.existsSync(first.path)).toBe(false)
      expect(fs.existsSync(second.path)).toBe(true)
      await cleanupVirtualDocuments(dir, { scope: scopeB })
      expect(fs.existsSync(second.path)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a shared sidecar until the last owning scope cleans up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-shared-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const scopeA = {}
    const scopeB = {}
    try {
      const first = await materializeVirtualDocument(document, dir, {
        scope: scopeA
      })
      const second = await materializeVirtualDocument(document, dir, {
        scope: scopeB
      })
      expect(second.path).toBe(first.path)
      await cleanupVirtualDocuments(dir, { scope: scopeA })
      expect(fs.existsSync(first.path)).toBe(true)
      await cleanupVirtualDocuments(dir, { scope: scopeB })
      expect(fs.existsSync(first.path)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("updates shared ownership hashes when another scope refreshes the sidecar", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-shared-refresh-"))
    const file = path.join(dir, "nav.ipynb")
    const scopeA = {}
    const scopeB = {}
    const firstDocument = buildNotebookVirtualDocument(notebook, {
      filePath: file
    })
    const changed = {
      ...notebook,
      cells: [
        { cell_type: "code", source: "def fresh(): pass" },
        { cell_type: "code", source: "result = fresh()" }
      ]
    }
    const nextDocument = buildNotebookVirtualDocument(changed, {
      filePath: file
    })
    try {
      const sidecar = await materializeVirtualDocument(firstDocument, dir, {
        scope: scopeB
      })
      await expect(
        refreshMaterializedDocument(nextDocument, dir, { scope: scopeA })
      ).resolves.toBe(true)
      await cleanupVirtualDocuments(dir, { scope: scopeA })
      expect(fs.existsSync(sidecar.path)).toBe(true)
      await cleanupVirtualDocuments(dir, { scope: scopeB })
      expect(fs.existsSync(sidecar.path)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a shared sidecar tracked across nested worktree roots", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-nested-"))
    const sub = path.join(root, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const scopeA = {}
    const scopeB = {}
    try {
      const fromRoot = await materializeVirtualDocument(document, root, {
        scope: scopeA
      })
      const fromSub = await materializeVirtualDocument(document, sub, {
        scope: scopeB
      })
      expect(fromSub.path).toBe(fromRoot.path)
      await cleanupVirtualDocuments(root, { scope: scopeA })
      expect(fs.existsSync(fromRoot.path)).toBe(true)
      await cleanupVirtualDocuments(sub, { scope: scopeB })
      expect(fs.existsSync(fromRoot.path)).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("keeps quarantine inside the pinned directory during a parent swap", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-out-"))
    const sub = path.join(root, "sub")
    const parked = path.join(root, "sub-parked")
    fs.mkdirSync(sub)
    const file = path.join(sub, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      await materializeVirtualDocument(document, root)
      let swapped = false
      let quarantineDir = ""
      setPinnedDirHooks({
        rename: async (dir, from, to, replace) => {
          if (
            !swapped &&
            to.endsWith(".tmp") &&
            to.includes("opencode-ipynb-lsp-")
          ) {
            swapped = true
            fs.renameSync(sub, parked)
            fs.symlinkSync(outside, sub)
            quarantineDir = fs.realpathSync.native(parked)
            dir.rename(from, to, replace)
            return
          }
          if (from.endsWith(".tmp") && from.includes("opencode-ipynb-lsp-")) {
            throw Object.assign(new Error("restore refused"), { code: "EPERM" })
          }
          dir.rename(from, to, replace)
        },
        unlink: async (dir, name) => {
          if (name.endsWith(".tmp")) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" })
          }
          dir.unlink(name)
        }
      })
      try {
        const sink = makeWarningSink()
        await cleanupVirtualDocuments(root, { warningSink: sink })
        expect(swapped).toBe(true)
        expect(quarantineDir).toBe(fs.realpathSync.native(parked))
        expect(fs.readdirSync(outside)).toEqual([])
        expect(
          sink
            .drain()
            .some((warning) => (warning.detail ?? "").includes("restoring"))
        ).toBe(true)
        expect(
          fs.readdirSync(parked).filter((entry) => entry.endsWith(".tmp"))
        ).toHaveLength(1)
        setPinnedDirHooks(undefined)
        await cleanupVirtualDocuments(root)
        expect(
          fs.readdirSync(parked).filter((entry) => entry.endsWith(".tmp"))
        ).toEqual([])
        expect(fs.readdirSync(outside)).toEqual([])
      } finally {
        setPinnedDirHooks(undefined)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("retries a quarantined sidecar after a failed removal and restore", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-retry-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      setPinnedDirHooks({
        unlink: async (dir, name) => {
          if (name.endsWith(".tmp")) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" })
          }
          dir.unlink(name)
        },
        rename: async (dir, from, to, replace) => {
          if (from.endsWith(".tmp")) {
            throw Object.assign(new Error("restore refused"), { code: "EPERM" })
          }
          dir.rename(from, to, replace)
        }
      })
      const sink = makeWarningSink()
      try {
        await cleanupVirtualDocuments(dir, { warningSink: sink })
        const warnings = sink.drain()
        expect(warnings.some((warning) => (warning.detail ?? "").includes("restoring"))).toBe(
          true
        )
        expect(fs.existsSync(materialized.path)).toBe(false)
        const leftovers = fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))
        expect(leftovers).toHaveLength(1)
      } finally {
        setPinnedDirHooks(undefined)
      }
      await cleanupVirtualDocuments(dir)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("preserves content replaced between hash verification and removal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      setPinnedDirHooks({
        unlink: async (dir, name) => {
          if (name.endsWith(".tmp")) {
            fs.writeFileSync(materialized.path, "user content")
          }
          dir.unlink(name)
        }
      })
      try {
        await cleanupVirtualDocuments(dir)
      } finally {
        setPinnedDirHooks(undefined)
      }
      expect(fs.readFileSync(materialized.path, "utf8")).toBe("user content")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("cleans sidecars per project instead of untracking other projects", async () => {
    const a = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-a-"))
    const b = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-b-"))
    const fileA = path.join(a, "a.ipynb")
    const fileB = path.join(b, "b.ipynb")
    try {
      const first = await materializeVirtualDocument(
        buildNotebookVirtualDocument(notebook, { filePath: fileA }),
        a
      )
      const second = await materializeVirtualDocument(
        buildNotebookVirtualDocument(notebook, { filePath: fileB }),
        b
      )
      await cleanupVirtualDocuments(a)
      expect(fs.existsSync(first.path)).toBe(false)
      expect(fs.existsSync(second.path)).toBe(true)
      await cleanupVirtualDocuments(b)
      expect(fs.existsSync(second.path)).toBe(false)
    } finally {
      fs.rmSync(a, { recursive: true, force: true })
      fs.rmSync(b, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not follow a replaced notebook directory during cleanup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cleanup-race-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cleanup-out-"))
    const sub = path.join(root, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "nb.ipynb")
    const materialized = await materializeVirtualDocument(
      buildNotebookVirtualDocument(notebook, { filePath: file }),
      root
    )
    const sidecarName = path.basename(materialized.path)
    fs.rmSync(sub, { recursive: true, force: true })
    fs.symlinkSync(outside, sub)
    const victim = path.join(outside, sidecarName)
    fs.writeFileSync(victim, "keep")
    try {
      await cleanupVirtualDocuments(root)
      expect(fs.readFileSync(victim, "utf8")).toBe("keep")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("returns a lexical path when the session root itself is a symlink", async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-real-"))
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-link-"))
    const link = path.join(linkParent, "root")
    fs.symlinkSync(real, link)
    const file = path.join(link, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, link)
      expect(materialized.path.startsWith(link + path.sep)).toBe(true)
      expect(fs.existsSync(materialized.path)).toBe(true)
      await expect(hasMaterializedDocument(link, file)).resolves.toBe(true)
    } finally {
      fs.rmSync(real, { recursive: true, force: true })
      fs.rmSync(linkParent, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("maps an absolute real notebook path back under a symlinked session root", async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-abs-real-"))
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-abs-link-"))
    const link = path.join(linkParent, "root")
    fs.mkdirSync(path.join(real, "notebooks"))
    fs.symlinkSync(real, link)
    const realFile = path.join(real, "notebooks", "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: realFile })
    try {
      const materialized = await materializeVirtualDocument(document, link)
      expect(materialized.path.startsWith(link + path.sep)).toBe(true)
      expect(fs.existsSync(materialized.path)).toBe(true)
    } finally {
      fs.rmSync(real, { recursive: true, force: true })
      fs.rmSync(linkParent, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("warns and untracks a replaced non-regular sidecar", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-unsafe-"))
    const file = path.join(dir, "nav.ipynb")
    const victim = path.join(dir, "victim.py")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    fs.writeFileSync(victim, "keep")
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      fs.rmSync(materialized.path)
      fs.symlinkSync(victim, materialized.path)
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(dir, { warningSink: sink })
      expect(fs.readFileSync(victim, "utf8")).toBe("keep")
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.detail).toContain("non-regular sidecar")
      expect(fs.existsSync(path.join(dir, ".opencode", "ipynb-lsp", "owners"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("removes stale legacy sidecars and keeps fresh or unrelated files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-legacy-"))
    const legacy = path.join(dir, ".opencode", "ipynb-lsp")
    fs.mkdirSync(legacy, { recursive: true })
    const stale = path.join(legacy, ".0123456789abcdef.py")
    const fresh = path.join(legacy, ".fedcba9876543210.py")
    const keep = path.join(legacy, "keep.txt")
    fs.writeFileSync(stale, "old")
    fs.writeFileSync(fresh, "new")
    fs.writeFileSync(keep, "keep")
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(stale, oldTime, oldTime)
    try {
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(stale)).toBe(false)
      expect(fs.existsSync(fresh)).toBe(true)
      expect(fs.existsSync(keep)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("removes a symlinked legacy directory without following it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-legacy-link-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-legacy-out-"))
    const keep = path.join(outside, "keep.py")
    fs.writeFileSync(keep, "keep")
    fs.mkdirSync(path.join(dir, ".opencode"))
    const link = path.join(dir, ".opencode", "ipynb-lsp")
    fs.symlinkSync(outside, link)
    try {
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(link)).toBe(false)
      expect(fs.readFileSync(keep, "utf8")).toBe("keep")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  const repoRoot = path.resolve(import.meta.dir, "..", "..")
  const materializeScript = (dir: string, file: string): string => {
    const virtualModule = path.join(repoRoot, "src", "virtual-materialize", "index.ts")
    const lspModule = path.join(repoRoot, "src", "lsp.ts")
    return `
import { materializeVirtualDocument } from ${JSON.stringify(virtualModule)}
import { buildNotebookVirtualDocument } from ${JSON.stringify(lspModule)}
const notebook = { metadata: { language_info: { name: "python", file_extension: ".py" } }, cells: [{ cell_type: "code", source: "x = 1" }] }
const document = buildNotebookVirtualDocument(notebook, { filePath: ${JSON.stringify(file)} })
const result = await materializeVirtualDocument(document, ${JSON.stringify(dir)})
process.stdout.write(JSON.stringify({ path: result.path }) + "\\n")
if (process.env.IPYNB_STAY === "1") await new Promise(() => {})
`
  }
  const spawnMaterializer = async (
    dir: string,
    file: string,
    stay: boolean
  ): Promise<{ readonly child: ReturnType<typeof Bun.spawn>; readonly sidecar: string }> => {
    const child = Bun.spawn([process.execPath, "-e", materializeScript(dir, file)], {
      cwd: repoRoot,
      env: { ...process.env, ...(stay ? { IPYNB_STAY: "1" } : {}) },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe"
    })
    const reader = child.stdout.getReader()
    const decoder = new TextDecoder()
    let buffered = ""
    while (!buffered.includes("\n")) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffered += decoder.decode(chunk.value, { stream: true })
    }
    const line = buffered.split("\n")[0] ?? ""
    if (line.length === 0) {
      const stderr = await new Response(child.stderr).text()
      child.kill()
      throw new Error(`materializer child produced no path: ${stderr}`)
    }
    const parsed = JSON.parse(line) as { readonly path: string }
    return { child, sidecar: parsed.path }
  }

  it.skipIf(process.platform === "win32")("keeps a sidecar owned by another live process and scavenges it after the owner exits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-live-owner-"))
    const file = path.join(dir, "nav.ipynb")
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      const started = await spawnMaterializer(dir, file, true)
      child = started.child
      expect(fs.existsSync(started.sidecar)).toBe(true)
      await cleanupVirtualDocuments(dir, { scope: {} })
      expect(fs.existsSync(started.sidecar)).toBe(true)
      child.kill()
      await child.exited
      child = undefined
      await cleanupVirtualDocuments(dir, { scope: {} })
      expect(fs.existsSync(started.sidecar)).toBe(false)
    } finally {
      child?.kill()
      if (child !== undefined) await child.exited.catch(() => {})
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("scavenges stale crash leftovers while preserving modified sidecar content", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-crash-"))
    const file = path.join(dir, "nav.ipynb")
    const modifiedFile = path.join(dir, "modified.ipynb")
    try {
      const crashed = await spawnMaterializer(dir, file, false)
      await crashed.child.exited
      expect(fs.existsSync(crashed.sidecar)).toBe(true)
      const crashedModified = await spawnMaterializer(dir, modifiedFile, false)
      await crashedModified.child.exited
      expect(fs.existsSync(crashedModified.sidecar)).toBe(true)
      fs.writeFileSync(crashedModified.sidecar, "user content")
      await cleanupVirtualDocuments(dir, { scope: {} })
      expect(fs.existsSync(crashed.sidecar)).toBe(false)
      expect(fs.readFileSync(crashedModified.sidecar, "utf8")).toBe("user content")
      expect(fs.existsSync(path.join(dir, ".opencode", "ipynb-lsp", "owners"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("refuses unsafe stale lease paths without deleting outside the root", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-lease-escape-"))
    const dir = path.join(parent, "root")
    fs.mkdirSync(dir)
    const outside = path.join(parent, "victim.txt")
    fs.writeFileSync(outside, "keep")
    const owners = path.join(dir, ".opencode", "ipynb-lsp", "owners")
    fs.mkdirSync(owners, { recursive: true })
    const token = `2147483647-s0-${"b".repeat(16)}`
    fs.writeFileSync(
      path.join(owners, `${token}.json`),
      JSON.stringify({
        version: 1,
        token,
        pid: 2147483647,
        start: "s0",
        sidecars: [{ path: "../victim.txt", hash: "a".repeat(64) }]
      })
    )
    const sink = makeWarningSink()
    try {
      await cleanupVirtualDocuments(dir, { warningSink: sink })
      expect(fs.readFileSync(outside, "utf8")).toBe("keep")
      const warnings = sink.drain()
      expect(warnings.some((warning) => warning.source === "sidecar-cleanup")).toBe(true)
      expect(fs.existsSync(path.join(owners, `${token}.json`))).toBe(false)
    } finally {
      fs.rmSync(parent, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("keeps a materialized sidecar under a symlinked root when the notebook is a symlink to another subdirectory", async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-combined-real-"))
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-combined-link-"))
    const link = path.join(linkParent, "root")
    fs.symlinkSync(real, link)
    fs.mkdirSync(path.join(real, "notebooks"))
    const realFile = path.join(real, "shared", "real.ipynb")
    fs.mkdirSync(path.join(real, "shared"))
    fs.writeFileSync(realFile, "{}")
    const notebookLink = path.join(real, "notebooks", "alias.ipynb")
    fs.symlinkSync(realFile, notebookLink)
    const document = buildNotebookVirtualDocument(notebook, {
      filePath: path.join(link, "notebooks", "alias.ipynb")
    })
    try {
      const materialized = await materializeVirtualDocument(document, link)
      expect(materialized.path.startsWith(link + path.sep)).toBe(true)
      expect(fs.existsSync(materialized.path)).toBe(true)
      await cleanupVirtualDocuments(link)
      expect(fs.existsSync(materialized.path)).toBe(false)
    } finally {
      fs.rmSync(real, { recursive: true, force: true })
      fs.rmSync(linkParent, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("refuses to materialize a symlinked notebook that resolves outside a symlinked session root", async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-escape-real-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-escape-out-"))
    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-escape-link-"))
    const link = path.join(linkParent, "root")
    fs.symlinkSync(real, link)
    const outsideFile = path.join(outside, "real.ipynb")
    fs.writeFileSync(outsideFile, "{}")
    const notebookLink = path.join(real, "alias.ipynb")
    fs.symlinkSync(outsideFile, notebookLink)
    const document = buildNotebookVirtualDocument(notebook, {
      filePath: path.join(link, "alias.ipynb")
    })
    try {
      await expect(materializeVirtualDocument(document, link)).rejects.toThrow(
        "outside the session directory"
      )
      expect(fs.readdirSync(outside).filter((entry) => entry.startsWith("opencode-ipynb-lsp-"))).toEqual([])
    } finally {
      fs.rmSync(real, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
      fs.rmSync(linkParent, { recursive: true, force: true })
    }
  })

  it("bounds plain-file inspection during moved-quarantine search", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-search-files-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const quarantineName = `.${sidecarName}.0123456789ab.tmp`
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      root,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [
          { path: `sub/${quarantineName}`, hash: contentHash("quarantine body") }
        ]
      })
    )
    const fakeNames = Array.from(
      { length: 15_050 },
      (_, index) => `file-${index}`
    )
    const fakeFileStat = {
      dev: 0,
      ino: 0,
      size: 0,
      nlink: 1,
      mode: 0o644,
      uid: 0,
      mtimeMs: 0,
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false
    }
    setPinnedDirHooks({
      list: (pinned) =>
        samePhysicalPath(pinned.dirPath(), root)
          ? fakeNames
          : pinned.list(),
      stat: (pinned, name) =>
        name.startsWith("file-") ? fakeFileStat : pinned.stat(name)
    })
    try {
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(root, { warningSink: sink })
      expect(
        sink
          .drain()
          .some((warning) => warning.message.includes("inspected-entry limit"))
      ).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports moved-quarantine search entry limits through the warning sink", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-search-entries-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const quarantineName = `.${sidecarName}.0123456789ab.tmp`
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      root,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [
          { path: `sub/${quarantineName}`, hash: contentHash("quarantine body") }
        ]
      })
    )
    const fakeNames = Array.from(
      { length: 10_050 },
      (_, index) => `fake-${index}`
    )
    const fakeDirStat = {
      dev: 0,
      ino: 0,
      size: 0,
      nlink: 1,
      mode: 0o755,
      uid: 0,
      mtimeMs: 0,
      isFile: false,
      isDirectory: true,
      isSymbolicLink: false
    }
    setPinnedDirHooks({
      list: (pinned) =>
        samePhysicalPath(pinned.dirPath(), root)
          ? fakeNames
          : pinned.list(),
      stat: (pinned, name) =>
        name.startsWith("fake-") ? fakeDirStat : pinned.stat(name)
    })
    try {
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(root, { warningSink: sink })
      expect(
        sink.drain().some((warning) => warning.message.includes("entry limit"))
      ).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports moved-quarantine listing failures through the warning sink", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-search-list-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const quarantineName = `.${sidecarName}.0123456789ab.tmp`
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      root,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    const poison = path.join(root, "poison")
    fs.mkdirSync(poison)
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [
          { path: `sub/${quarantineName}`, hash: contentHash("quarantine body") }
        ]
      })
    )
    setPinnedDirHooks({
      list: (pinned) => {
        if (samePhysicalPath(pinned.dirPath(), poison)) {
          throw Object.assign(new Error("list failed"), { code: "EACCES" })
        }
        return pinned.list()
      }
    })
    try {
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(root, { warningSink: sink })
      expect(
        sink.drain().some((warning) => warning.message.includes("list failed"))
      ).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps tracking a sidecar restored after a transient quarantine read failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-read-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      let failedOnce = false
      setPinnedDirHooks({
        read: async (dir, name) => {
          if (!failedOnce && name.endsWith(".tmp")) {
            failedOnce = true
            throw Object.assign(new Error("transient"), { code: "EIO" })
          }
          return dir.read(name)
        }
      })
      try {
        await cleanupVirtualDocuments(dir)
      } finally {
        setPinnedDirHooks(undefined)
      }
      expect(fs.existsSync(materialized.path)).toBe(true)
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(materialized.path)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || !mkfifoAvailable)("does not hang when a sidecar is swapped for a FIFO after stat", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-fifo-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const materialized = await materializeVirtualDocument(document, dir)
    let stats = 0
    let swapped = false
    setPinnedDirHooks({
      stat: (pinned, name) => {
        const stat = pinned.stat(name)
        if (name === path.basename(materialized.path)) {
          stats += 1
          if (stats === 2) {
            swapped = true
            fs.rmSync(materialized.path)
            const result = spawnSync("mkfifo", [materialized.path])
            if (result.status !== 0) throw new Error("mkfifo failed")
          }
        }
        return stat
      }
    })
    try {
      const sink = makeWarningSink()
      const started = performance.now()
      await cleanupVirtualDocuments(dir, { warningSink: sink })
      expect(performance.now() - started).toBeLessThan(2_000)
      expect(swapped).toBe(true)
      expect(sink.drain().length).toBeGreaterThan(0)
      expect(fs.statSync(materialized.path).isFIFO()).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  it("bounds a sidecar read when it is swapped for a huge file after stat", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-huge-swap-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const materialized = await materializeVirtualDocument(document, dir)
    let stats = 0
    let swapped = false
    setPinnedDirHooks({
      stat: (pinned, name) => {
        const stat = pinned.stat(name)
        if (name === path.basename(materialized.path)) {
          stats += 1
          if (stats === 2) {
            swapped = true
            const descriptor = fs.openSync(materialized.path, "w")
            try {
              fs.ftruncateSync(descriptor, MAX_NOTEBOOK_BYTES + 1)
            } finally {
              fs.closeSync(descriptor)
            }
          }
        }
        return stat
      }
    })
    try {
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(dir, { warningSink: sink })
      expect(swapped).toBe(true)
      expect(
        sink
          .drain()
          .some((warning) => warning.message.includes("exceeds the read limit"))
      ).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps tracking the quarantine file when a stale lease restore fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-stale-restore-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const sidecar = path.join(dir, sidecarName)
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      dir,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(sidecar, "stale body")
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [{ path: sidecarName, hash: contentHash("stale body") }]
      })
    )
    setPinnedDirHooks({
      unlink: async (pinned, name) => {
        if (name.endsWith(".tmp")) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" })
        }
        pinned.unlink(name)
      },
      rename: async (pinned, from, to, replace) => {
        if (from.endsWith(".tmp")) {
          throw Object.assign(new Error("restore refused"), { code: "EPERM" })
        }
        pinned.rename(from, to, replace)
      }
    })
    try {
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(sidecar)).toBe(false)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toHaveLength(1)
      expect(fs.existsSync(leaseFile)).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
    }
    await cleanupVirtualDocuments(dir)
    expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    expect(fs.existsSync(leaseFile)).toBe(false)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("tracks a restored sidecar at its moved parent path after a failed unlink", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-moved-restore-"))
    const sub = path.join(root, "sub")
    const parked = path.join(root, "sub-parked")
    fs.mkdirSync(sub)
    const file = path.join(sub, "nav.ipynb")
    fs.writeFileSync(file, "{}")
    const materialized = await materializeVirtualDocument(
      buildNotebookVirtualDocument(notebook, { filePath: file }),
      root
    )
    let swapped = false
    setPinnedDirHooks({
      rename: (pinned, from, to, replace) => {
        if (!swapped && to.endsWith(".tmp") && to.includes("opencode-ipynb-lsp-")) {
          swapped = true
          fs.renameSync(sub, parked)
          pinned.rename(from, to, replace)
          return
        }
        pinned.rename(from, to, replace)
      },
      unlink: (pinned, name) => {
        if (name.endsWith(".tmp")) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" })
        }
        pinned.unlink(name)
      }
    })
    try {
      expect(
        (await cleanupVirtualDocuments(root).then(() => true, () => false))
      ).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
    }
    expect(swapped).toBe(true)
    expect(fs.existsSync(path.join(parked, path.basename(materialized.path)))).toBe(true)
    await cleanupVirtualDocuments(root)
    expect(
      fs
        .readdirSync(parked)
        .filter((name) => name.includes("opencode-ipynb-lsp-"))
    ).toEqual([])
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("removes a quarantine file whose parent directory was moved before the lease was read", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-moved-quarantine-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const quarantineName = `.${sidecarName}.0123456789ab.tmp`
    const parked = path.join(root, "sub-parked")
    fs.mkdirSync(parked)
    const body = "quarantine body"
    fs.writeFileSync(path.join(parked, quarantineName), body)
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      root,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [{ path: `sub/${quarantineName}`, hash: contentHash(body) }]
      })
    )
    try {
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(root, { warningSink: sink })
      expect(fs.readdirSync(parked)).toEqual([])
      expect(fs.existsSync(leaseFile)).toBe(false)
      expect(sink.drain()).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("warns when moved-quarantine search hits depth or inspection bounds", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-search-limits-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const quarantineName = `.${sidecarName}.0123456789ab.tmp`
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      root,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    let current = path.join(root, "deep")
    for (let index = 0; index < 20; index += 1) {
      const next = path.join(current, `d${index}`)
      fs.mkdirSync(next, { recursive: true })
      current = next
    }
    fs.mkdirSync(path.join(root, "poison"), { recursive: true })
    const body = "quarantine body"
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [{ path: `sub/${quarantineName}`, hash: contentHash(body) }]
      })
    )
    setPinnedDirHooks({
      stat: (pinned, name) => {
        if (name === "poison") {
          throw Object.assign(new Error("stat failed"), { code: "EIO" })
        }
        return pinned.stat(name)
      }
    })
    try {
      const sink = makeWarningSink()
      await cleanupVirtualDocuments(root, { warningSink: sink })
      const warnings = sink.drain()
      expect(
        warnings.some((warning) => warning.message.includes("stat failed"))
      ).toBe(true)
      expect(
        warnings.some((warning) => warning.message.includes("depth limit"))
      ).toBe(true)
    } finally {
      setPinnedDirHooks(undefined)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("retains restored quarantine tracking when the own lease write fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-stale-lease-fail-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const sidecar = path.join(dir, sidecarName)
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      dir,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(sidecar, "stale body")
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [{ path: sidecarName, hash: contentHash("stale body") }]
      })
    )
    setPinnedDirHooks({
      unlink: async (pinned, name) => {
        if (name.endsWith(".tmp")) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" })
        }
        pinned.unlink(name)
      },
      rename: async (pinned, from, to, replace) => {
        if (from.endsWith(".tmp")) {
          throw Object.assign(new Error("restore refused"), { code: "EPERM" })
        }
        pinned.rename(from, to, replace)
      }
    })
    setBeforeRenameHook((target) => {
      if (
        target.includes("owners") &&
        fs.readdirSync(dir).some((entry) => entry.endsWith(".tmp"))
      ) {
        throw Object.assign(new Error("lease write failed"), { code: "EIO" })
      }
    })
    try {
      await cleanupVirtualDocuments(dir)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toHaveLength(1)
    } finally {
      setPinnedDirHooks(undefined)
      setBeforeRenameHook(undefined)
    }
    await cleanupVirtualDocuments(dir)
    expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    expect(fs.existsSync(leaseFile)).toBe(false)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("aborts sidecar quarantine when durable lease journaling fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-journal-fail-"))
    const sidecarName = "opencode-ipynb-lsp-0123456789abcdef.py"
    const sidecar = path.join(dir, sidecarName)
    const leaseToken = "999999999-xdeadbeef-0123456789abcdef"
    const leaseFile = path.join(
      dir,
      ".opencode",
      "ipynb-lsp",
      "owners",
      `${leaseToken}.json`
    )
    fs.mkdirSync(path.dirname(leaseFile), { recursive: true })
    fs.writeFileSync(sidecar, "stale body")
    fs.writeFileSync(
      leaseFile,
      JSON.stringify({
        version: 1,
        token: leaseToken,
        pid: 999_999_999,
        start: "xdeadbeef",
        sidecars: [{ path: sidecarName, hash: contentHash("stale body") }]
      })
    )
    setBeforeRenameHook((target) => {
      if (target.includes("owners")) {
        throw Object.assign(new Error("journal failed"), { code: "EIO" })
      }
    })
    const sink = makeWarningSink()
    try {
      await cleanupVirtualDocuments(dir, { warningSink: sink })
      expect(fs.existsSync(sidecar)).toBe(true)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
      expect(
        sink
          .drain()
          .some((warning) => warning.message.includes("journal failed"))
      ).toBe(true)
    } finally {
      setBeforeRenameHook(undefined)
    }
    await cleanupVirtualDocuments(dir)
    expect(fs.existsSync(sidecar)).toBe(false)
    expect(fs.existsSync(leaseFile)).toBe(false)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("keeps tracking the quarantine file when a transient read and restore both fail", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-read-restore-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      let failedRead = false
      setPinnedDirHooks({
        read: async (dir, name) => {
          if (!failedRead && name.endsWith(".tmp")) {
            failedRead = true
            throw Object.assign(new Error("transient"), { code: "EIO" })
          }
          return dir.read(name)
        },
        rename: async (dir, from, to, replace) => {
          if (from.endsWith(".tmp")) {
            throw Object.assign(new Error("restore refused"), { code: "EPERM" })
          }
          dir.rename(from, to, replace)
        }
      })
      try {
        await cleanupVirtualDocuments(dir)
        expect(materialized.path).toBeTruthy()
        expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toHaveLength(1)
      } finally {
        setPinnedDirHooks(undefined)
      }
      await cleanupVirtualDocuments(dir)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
