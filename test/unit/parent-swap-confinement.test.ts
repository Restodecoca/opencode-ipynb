import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { buildNotebookVirtualDocument } from "../../src/lsp.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { materializeVirtualDocument } from "../../src/virtual-materialize/index.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { setBeforeRenameHook } from "../native-write-hooks.js"

const fsp = fs.promises

const notebook = (source: string): string =>
  `${JSON.stringify(
    {
      cells: [{ cell_type: "markdown", metadata: {}, source: [source] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5
    },
    null,
    1
  )}\n`

const format = {
  unit: " ",
  newline: "\n" as const,
  itemSeparator: ", ",
  keySeparator: ": ",
  ensureAscii: false,
  trailingNewline: true
}

afterEach(() => {
  setBeforeRenameHook(undefined)
})

describe.skipIf(process.platform === "win32")("a parent directory swapped immediately before a read", () => {
  it.skipIf(process.platform === "win32")("does not read a notebook outside the worktree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-read-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-read-swap-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# INSIDE"))
    fs.writeFileSync(path.join(outside, "n.ipynb"), notebook("# OUTSIDE_ROOT_SECRET"))
    const originalOpen = fsp.open
    let swapped = false
    const openSpy = spyOn(fsp, "open").mockImplementation((async (...args: any[]) => {
      if (!swapped && String(args[0]) === file) {
        swapped = true
        const parked = path.join(dir, "sub-parked")
        fs.renameSync(sub, parked)
        fs.symlinkSync(outside, sub)
      }
      return (originalOpen as any)(...args)
    }) as typeof fsp.open)
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const exit = await Effect.runPromiseExit(svc.readWithText(file))
      expect(swapped).toBe(true)
      expect(exit._tag).toBe("Failure")
    } finally {
      openSpy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform !== "linux")("a parent directory swapped immediately before the dirfd open", () => {
  it.skipIf(process.platform !== "linux")("does not write the notebook outside the worktree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-open-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-open-swap-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const read = await Effect.runPromise(svc.readWithText(file))
      fs.renameSync(sub, path.join(dir, "sub-parked"))
      fs.symlinkSync(outside, sub)
      const edited = {
        ...read.notebook,
        cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
      }
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, edited as never, {
          format,
          previousText: read.text
        })
      )
      expect(exit._tag).toBe("Failure")
      expect(fs.existsSync(path.join(outside, "n.ipynb"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("a parent directory swapped immediately before the rename", () => {
  it.skipIf(process.platform === "win32")("does not write the notebook outside the worktree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-swap-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    let swapped = false
    setBeforeRenameHook(() => {
      if (swapped) return
      swapped = true
      const parked = path.join(dir, "sub-parked")
      fs.renameSync(sub, parked)
      fs.symlinkSync(outside, sub)
      for (const entry of fs.readdirSync(parked)) {
        if (entry.endsWith(".tmp")) {
          fs.copyFileSync(path.join(parked, entry), path.join(outside, entry))
        }
      }
    })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const read = await Effect.runPromise(svc.readWithText(file))
      const edited = {
        ...read.notebook,
        cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
      }
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, edited as never, {
          format,
          previousText: read.text
        })
      )
      expect(swapped).toBe(true)
      if (process.platform === "linux") {
        expect(exit._tag).toBe("Success")
        expect(fs.readFileSync(path.join(dir, "sub-parked", "n.ipynb"), "utf8")).toContain(
          "# B"
        )
      } else {
        expect(exit._tag).toBe("Failure")
      }
      expect(fs.readdirSync(outside).filter((name) => name === "n.ipynb")).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("a parent directory swapped for sidecar materialization", () => {
  it.skipIf(process.platform !== "linux")("does not write the sidecar outside the worktree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-swap-sidecar-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-swap-sidecar-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    let swapped = false
    setBeforeRenameHook(() => {
      if (swapped) return
      swapped = true
      const parked = path.join(dir, "sub-parked")
      fs.renameSync(sub, parked)
      fs.symlinkSync(outside, sub)
      for (const entry of fs.readdirSync(parked)) {
        if (entry.endsWith(".tmp")) {
          fs.copyFileSync(path.join(parked, entry), path.join(outside, entry))
        }
      }
    })
    try {
      const document = buildNotebookVirtualDocument(
        JSON.parse(notebook("# A")) as never,
        { filePath: file }
      )
      try {
        await materializeVirtualDocument(document, dir)
      } catch {
        // a refusal is the expected outcome
      }
      expect(swapped).toBe(true)
      const escaped = fs
        .readdirSync(outside)
        .filter((name) => name.startsWith("opencode-ipynb-lsp-") && name.endsWith(".py"))
      expect(escaped).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform !== "linux")("a parent directory swapped immediately before the sidecar dirfd open", () => {
  it.skipIf(process.platform === "win32")("does not write the sidecar outside the worktree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-open-swap-sidecar-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-open-swap-sidecar-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    try {
      const document = buildNotebookVirtualDocument(
        JSON.parse(notebook("# A")) as never,
        { filePath: file }
      )
      fs.renameSync(sub, path.join(dir, "sub-parked"))
      fs.symlinkSync(outside, sub)
      let failure: unknown
      try {
        await materializeVirtualDocument(document, dir)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeDefined()
      const escaped = fs
        .readdirSync(outside)
        .filter((name) => name.startsWith("opencode-ipynb-lsp-") && name.endsWith(".py"))
      expect(escaped).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("a parent directory renamed after the sidecar dirfd open", () => {
  it.skipIf(process.platform === "win32")("returns the directory that received the sidecar", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-sidecar-rename-"))
    const sub = path.join(dir, "sub")
    const renamed = path.join(dir, "sub-renamed")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    let moved = false
    setBeforeRenameHook(() => {
      if (moved) return
      moved = true
      fs.renameSync(sub, renamed)
    })
    try {
      const document = buildNotebookVirtualDocument(
        JSON.parse(notebook("# A")) as never,
        { filePath: file }
      )
      const materialized = await materializeVirtualDocument(document, dir)
      expect(moved).toBe(true)
      expect(materialized.path.startsWith(renamed + path.sep)).toBe(true)
      expect(fs.existsSync(materialized.path)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("a sidecar read fast path after a parent swap", () => {
  it.skipIf(process.platform === "win32")("refuses an outside sidecar with matching content", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-sidecar-read-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-sidecar-read-swap-out-"))
    const sub = path.join(dir, "sub")
    const parked = path.join(dir, "sub-parked")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("print('secret')"))
    const document = buildNotebookVirtualDocument(
      JSON.parse(notebook("print('secret')")) as never,
      { filePath: file }
    )
    let swapped = false
    let sidecar = ""
    let openSpy: ReturnType<typeof spyOn> | undefined
    try {
      const first = await materializeVirtualDocument(document, dir)
      sidecar = first.path
      fs.writeFileSync(
        path.join(outside, path.basename(sidecar)),
        fs.readFileSync(sidecar, "utf8")
      )
      const originalLstat = fsp.lstat
      openSpy = spyOn(fsp, "lstat").mockImplementation((async (...args: any[]) => {
        if (!swapped && path.resolve(String(args[0])) === path.resolve(sidecar)) {
          swapped = true
          fs.renameSync(sub, parked)
          fs.symlinkSync(outside, sub)
        }
        return (originalLstat as any)(...args)
      }) as typeof fsp.lstat)
      let failure: unknown
      try {
        await materializeVirtualDocument(document, dir)
      } catch (error) {
        failure = error
      }
      expect(swapped).toBe(true)
      expect(failure).toBeInstanceOf(Error)
      expect(String(failure)).toContain("outside the session directory")
    } finally {
      openSpy?.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("a failed parent-swap write leaves no temp behind", () => {
  it.skipIf(process.platform === "win32")("removes the temp even when it moved with the directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-swap-temp-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-swap-temp-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    setBeforeRenameHook(() => {
      const parked = path.join(dir, "parked")
      fs.renameSync(sub, parked)
      fs.symlinkSync(outside, sub)
      // The attacker copies the temp so the writer's rename can still find a
      // source; the replace then fails against the re-validated directory and
      // the cleanup must not leave the notebook content behind.
      for (const entry of fs.readdirSync(parked)) {
        if (entry.endsWith(".tmp")) {
          fs.copyFileSync(path.join(parked, entry), path.join(outside, entry))
        }
      }
    })
    const temps = (root: string): string[] =>
      fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(root, entry.name)
        if (entry.isDirectory()) return temps(full)
        return entry.name.endsWith(".tmp") ? [full] : []
      })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const read = await Effect.runPromise(svc.readWithText(file))
      const edited = {
        ...read.notebook,
        cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
      }
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, edited as never, {
          format,
          previousText: read.text
        })
      )
      if (process.platform === "linux") {
        expect(exit._tag).toBe("Success")
        expect(fs.readFileSync(path.join(dir, "parked", "n.ipynb"), "utf8")).toContain(
          "# B"
        )
        expect(temps(dir)).toEqual([])
      } else {
        expect(exit._tag).toBe("Failure")
        expect(temps(dir)).toEqual([])
      }
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform !== "linux")("a pinned directory moved outside the worktree after the open", () => {
  it("fails the notebook write instead of reporting success", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-moveout-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-moveout-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    setBeforeRenameHook(() => {
      fs.renameSync(sub, path.join(outside, "sub"))
    })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const read = await Effect.runPromise(svc.readWithText(file))
      const edited = {
        ...read.notebook,
        cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
      }
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, edited as never, {
          format,
          previousText: read.text
        })
      )
      expect(exit._tag).toBe("Failure")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("fails an export write instead of reporting success", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-export-moveout-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-export-moveout-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "notes.md")
    fs.writeFileSync(file, "OLD")
    setBeforeRenameHook(() => {
      fs.renameSync(sub, path.join(outside, "sub"))
    })
    try {
      const svc = makePathService({
        directory: dir,
        worktree: dir,
        platform: process.platform
      })
      const exit = await Effect.runPromiseExit(
        svc.writeFileSafe(file, "SECRET", { noFollowFinal: true })
      )
      expect(exit._tag).toBe("Failure")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("fails sidecar materialization instead of returning an outside path", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-sidecar-moveout-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-sidecar-moveout-out-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    setBeforeRenameHook(() => {
      fs.renameSync(sub, path.join(outside, "sub"))
    })
    try {
      const document = buildNotebookVirtualDocument(
        JSON.parse(notebook("# A")) as never,
        { filePath: file }
      )
      let failure: unknown
      try {
        await materializeVirtualDocument(document, dir)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeDefined()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})
describe.skipIf(process.platform === "win32")("revision checks stay bound to the pinned directory", () => {
  it("does not lose an external edit when the parent is swapped before rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-revision-swap-"))
    const decoy = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-revision-decoy-"))
    const sub = path.join(dir, "sub")
    const parked = path.join(dir, "sub-parked")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    const originalText = notebook("# A")
    const externalText = notebook("# EXTERNAL_EDIT")
    fs.writeFileSync(file, originalText)
    fs.writeFileSync(path.join(decoy, "n.ipynb"), originalText)
    setBeforeRenameHook(() => {
      fs.writeFileSync(path.join(sub, "n.ipynb"), externalText)
      fs.renameSync(sub, parked)
      fs.symlinkSync(decoy, sub)
    })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const read = await Effect.runPromise(svc.readWithText(file))
      const edited = {
        ...read.notebook,
        cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
      }
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, edited as never, {
          format,
          previousText: read.text
        })
      )
      expect(exit._tag).toBe("Failure")
      expect(fs.readFileSync(path.join(parked, "n.ipynb"), "utf8")).toBe(externalText)
      expect(fs.readFileSync(path.join(decoy, "n.ipynb"), "utf8")).toBe(originalText)
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(decoy, { recursive: true, force: true })
    }
  })

  it("reports cancellation without writing when aborted before rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-abort-before-rename-"))
    const file = path.join(dir, "n.ipynb")
    const originalText = notebook("# A")
    fs.writeFileSync(file, originalText)
    const controller = new AbortController()
    setBeforeRenameHook(() => {
      controller.abort()
    })
    try {
      const svc = makeNotebookFileService({
        worktree: dir,
        signal: controller.signal
      })
      const read = await Effect.runPromise(svc.readWithText(file))
      const edited = {
        ...read.notebook,
        cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
      }
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, edited as never, {
          format,
          previousText: read.text
        })
      )
      expect(exit._tag).toBe("Failure")
      expect(fs.readFileSync(file, "utf8")).toBe(originalText)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
