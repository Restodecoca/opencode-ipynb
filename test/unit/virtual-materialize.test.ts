import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { buildNotebookVirtualDocument } from "../../src/lsp.js"
import { MAX_NOTEBOOK_BYTES } from "../../src/utils/limits.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import {
  cleanupVirtualDocuments,
  hasMaterializedDocument,
  materializeVirtualDocument,
  materializedPath,
  refreshMaterializedDocument
} from "../../src/virtual-materialize.js"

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
      if (path.resolve(String(args[0])) !== path.resolve(target)) return handle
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

  it("fsyncs the sidecar content before rename and its directory afterwards", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-sync-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const originalOpen = fs.promises.open
    const originalRename = fs.promises.rename
    const events: string[] = []
    const openSpy = spyOn(fs.promises, "open").mockImplementation((async (...args: any[]) => {
      const handle = await (originalOpen as any)(...args)
      const target = String(args[0])
      if (!target.endsWith(".tmp") && target !== dir) return handle
      return {
        fd: (handle as unknown as { fd: number }).fd,
        writeFile: (...writeArgs: any[]) => {
          events.push("write")
          return handle.writeFile(...writeArgs)
        },
        sync: async () => {
          events.push(target.endsWith(".tmp") ? "sync-file" : "sync-directory")
          await handle.sync()
        },
        close: () => handle.close()
      }
    }) as typeof fs.promises.open)
    const renameSpy = spyOn(fs.promises, "rename").mockImplementation(((
      from: fs.PathLike,
      to: fs.PathLike
    ) => {
      events.push("rename")
      return originalRename(from, to)
    }) as typeof fs.promises.rename)
    let observedEvents: string[] = []
    try {
      await materializeVirtualDocument(document, dir)
      observedEvents = [...events]
    } finally {
      openSpy.mockRestore()
      renameSpy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
    expect(observedEvents).toEqual(
      process.platform === "win32"
        ? ["write", "sync-file", "rename"]
        : ["write", "sync-file", "rename", "sync-directory"]
    )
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
    const original = fs.promises.rm
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered: () => void = () => {}
    const rmEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    const spy = spyOn(fs.promises, "rm").mockImplementation(((
      target: fs.PathLike,
      options?: unknown
    ) => {
      if (String(target).includes("opencode-ipynb-lsp-")) {
        entered()
        return gate.then(() =>
          (original as unknown as (...args: unknown[]) => Promise<void>)(
            target,
            options
          )
        )
      }
      return (original as unknown as (...args: unknown[]) => Promise<void>)(
        target,
        options
      )
    }) as unknown as typeof fs.promises.rm)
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
      spy.mockRestore()
      expect(fs.existsSync(b.path)).toBe(false)
      expect(fs.existsSync(c.path)).toBe(true)
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(c.path)).toBe(false)
    } finally {
      spy.mockRestore()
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
      expect(path.dirname(sidecar)).toBe(fs.realpathSync(targetDir))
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
      const originalRm = fs.promises.rm
      const originalRename = fs.promises.rename
      let swapped = false
      let quarantineDir = ""
      const renameSpy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        const source = String(from)
        const destination = String(to)
        if (
          !swapped &&
          destination.endsWith(".tmp") &&
          destination.includes("opencode-ipynb-lsp-")
        ) {
          swapped = true
          fs.renameSync(sub, parked)
          fs.symlinkSync(outside, sub)
          quarantineDir = fs.realpathSync(path.dirname(destination))
          return (originalRename as unknown as (...args: unknown[]) => Promise<void>)(
            from,
            to
          )
        }
        if (source.endsWith(".tmp") && source.includes("opencode-ipynb-lsp-")) {
          return Promise.reject(
            Object.assign(new Error("restore refused"), { code: "EPERM" })
          )
        }
        return (originalRename as unknown as (...args: unknown[]) => Promise<void>)(
          from,
          to
        )
      }) as unknown as typeof fs.promises.rename)
      const rmSpy = spyOn(fs.promises, "rm").mockImplementation(((
        target: fs.PathLike,
        options?: unknown
      ) => {
        if (String(target).endsWith(".tmp")) {
          return Promise.reject(
            Object.assign(new Error("busy"), { code: "EBUSY" })
          )
        }
        return (originalRm as unknown as (...args: unknown[]) => Promise<void>)(
          target,
          options
        )
      }) as unknown as typeof fs.promises.rm)
      try {
        const sink = makeWarningSink()
        await cleanupVirtualDocuments(root, { warningSink: sink })
        expect(swapped).toBe(true)
        expect(quarantineDir).toBe(fs.realpathSync(parked))
        expect(fs.readdirSync(outside)).toEqual([])
        expect(
          sink
            .drain()
            .some((warning) => (warning.detail ?? "").includes("restoring"))
        ).toBe(true)
        expect(
          fs.readdirSync(parked).filter((entry) => entry.endsWith(".tmp"))
        ).toHaveLength(1)
        rmSpy.mockRestore()
        renameSpy.mockRestore()
        await cleanupVirtualDocuments(root)
        expect(
          fs.readdirSync(parked).filter((entry) => entry.endsWith(".tmp"))
        ).toEqual([])
        expect(fs.readdirSync(outside)).toEqual([])
      } finally {
        rmSpy.mockRestore()
        renameSpy.mockRestore()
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
      const originalRm = fs.promises.rm
      const originalRename = fs.promises.rename
      const rmSpy = spyOn(fs.promises, "rm").mockImplementation((async (
        target: fs.PathLike,
        options?: unknown
      ) => {
        if (String(target).endsWith(".tmp")) {
          return Promise.reject(
            Object.assign(new Error("busy"), { code: "EBUSY" })
          )
        }
        return (originalRm as unknown as (...args: unknown[]) => Promise<void>)(
          target,
          options
        )
      }) as unknown as typeof fs.promises.rm)
      const renameSpy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        if (String(from).endsWith(".tmp")) {
          return Promise.reject(
            Object.assign(new Error("restore refused"), { code: "EPERM" })
          )
        }
        return (originalRename as unknown as (...args: unknown[]) => Promise<void>)(
          from,
          to
        )
      }) as unknown as typeof fs.promises.rename)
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
        rmSpy.mockRestore()
        renameSpy.mockRestore()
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
      const originalRm = fs.promises.rm
      const spy = spyOn(fs.promises, "rm").mockImplementation((async (
        target: fs.PathLike,
        options?: unknown
      ) => {
        if (String(target) !== materialized.path) {
          fs.writeFileSync(materialized.path, "user content")
        }
        return (originalRm as unknown as (...args: unknown[]) => Promise<void>)(
          target,
          options
        )
      }) as unknown as typeof fs.promises.rm)
      try {
        await cleanupVirtualDocuments(dir)
      } finally {
        spy.mockRestore()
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

  it("falls back to fresh directory checks when the pinned directory fd is unavailable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-fallback-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const originalOpen = fs.promises.open
    const openSpy = spyOn(fs.promises, "open").mockImplementation((async (
      ...args: unknown[]
    ) => {
      if (typeof args[1] === "number") {
        return Promise.reject(
          Object.assign(new Error("directory pin unavailable"), { code: "EACCES" })
        )
      }
      return (originalOpen as unknown as (...callArgs: unknown[]) => Promise<unknown>)(
        ...args
      )
    }) as unknown as typeof fs.promises.open)
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      expect(fs.readFileSync(materialized.path, "utf8")).toBe(document.text)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(materialized.path)).toBe(false)
    } finally {
      openSpy.mockRestore()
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

  it("keeps tracking a sidecar restored after a transient quarantine read failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-read-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      const originalLstat = fs.promises.lstat
      let failedOnce = false
      const spy = spyOn(fs.promises, "lstat").mockImplementation(((
        target: fs.PathLike,
        options?: unknown
      ) => {
        if (!failedOnce && String(target).endsWith(".tmp")) {
          failedOnce = true
          return Promise.reject(
            Object.assign(new Error("transient"), { code: "EIO" })
          )
        }
        return (originalLstat as unknown as (...args: unknown[]) => Promise<unknown>)(
          target,
          options
        )
      }) as unknown as typeof fs.promises.lstat)
      try {
        await cleanupVirtualDocuments(dir)
      } finally {
        spy.mockRestore()
      }
      expect(fs.existsSync(materialized.path)).toBe(true)
      await cleanupVirtualDocuments(dir)
      expect(fs.existsSync(materialized.path)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps tracking the quarantine file when a transient read and restore both fail", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-materialize-quarantine-read-restore-"))
    const file = path.join(dir, "nav.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const materialized = await materializeVirtualDocument(document, dir)
      const originalLstat = fs.promises.lstat
      const originalRename = fs.promises.rename
      let failedRead = false
      const lstatSpy = spyOn(fs.promises, "lstat").mockImplementation(((
        target: fs.PathLike,
        options?: unknown
      ) => {
        if (!failedRead && String(target).endsWith(".tmp")) {
          failedRead = true
          return Promise.reject(Object.assign(new Error("transient"), { code: "EIO" }))
        }
        return (originalLstat as unknown as (...args: unknown[]) => Promise<unknown>)(
          target,
          options
        )
      }) as unknown as typeof fs.promises.lstat)
      const renameSpy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        if (String(from).endsWith(".tmp")) {
          return Promise.reject(Object.assign(new Error("restore refused"), { code: "EPERM" }))
        }
        return (originalRename as unknown as (...args: unknown[]) => Promise<void>)(from, to)
      }) as unknown as typeof fs.promises.rename)
      try {
        await cleanupVirtualDocuments(dir)
        expect(materialized.path).toBeTruthy()
        expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toHaveLength(1)
      } finally {
        lstatSpy.mockRestore()
        renameSpy.mockRestore()
      }
      await cleanupVirtualDocuments(dir)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
