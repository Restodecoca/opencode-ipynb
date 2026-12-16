import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePathService } from "../../src/services/path/PathService.js"

const notebookText = JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: "x = 1"
    }
  ]
})

const probeMacCaseInsensitiveAlias = (): boolean => {
  if (process.platform !== "darwin") return false
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-case-probe-"))
  try {
    const upper = path.join(dir, "Probe.ipynb")
    const lower = path.join(dir, "probe.ipynb")
    fs.writeFileSync(upper, "{}")
    if (!fs.existsSync(lower)) return false
    return fs.realpathSync(upper) === fs.realpathSync(lower)
  } catch {
    return false
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const macCaseAliasSupported = probeMacCaseInsensitiveAlias()

describe("case-insensitive path aliases on macOS", () => {
  it.skipIf(process.platform !== "darwin" || !macCaseAliasSupported)(
    "shares a lock and confinement across case-variant spellings of one file",
    async () => {
      const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-case-lock-"))
      const real = path.join(worktree, "Notebook.ipynb")
      const alias = path.join(worktree, "notebook.ipynb")
      fs.writeFileSync(real, notebookText)
      const pathSvc = makePathService({
        directory: worktree,
        worktree,
        platform: process.platform
      })
      const svc = makeNotebookFileService({ worktree })
      const critical: Array<{ start: number; end: number }> = []
      const section = () =>
        Effect.gen(function* () {
          const start = performance.now()
          yield* Effect.sleep(60)
          critical.push({ start, end: performance.now() })
        })
      try {
        await Effect.runPromise(pathSvc.ensureInsideWorktree(alias))
        await Promise.all([
          Effect.runPromise(svc.withFileLock(real, section())),
          Effect.runPromise(svc.withFileLock(alias, section()))
        ])
        critical.sort((left, right) => left.start - right.start)
        expect(critical).toHaveLength(2)
        expect(critical[1]!.start).toBeGreaterThanOrEqual(
          critical[0]!.end - 1
        )

        const parsed = JSON.parse(notebookText) as {
          cells: Array<{ source: string }>
        }
        parsed.cells[0]!.source = "x = 2"
        await Effect.runPromise(svc.writeAtomic(alias, parsed as never))
        const updated = JSON.parse(fs.readFileSync(real, "utf8")) as {
          cells: Array<{ source: string }>
        }
        expect(updated.cells[0]?.source).toBe("x = 2")
        expect(
          fs.readdirSync(worktree).map((name) => name.toLowerCase())
        ).toEqual(["notebook.ipynb"])
      } finally {
        fs.rmSync(worktree, { recursive: true, force: true })
      }
    }
  )
})

describe("Windows NTFS junction confinement", () => {
  it.skipIf(process.platform !== "win32")(
    "refuses paths escaping through a junction without touching the outside target",
    async () => {
      const worktree = fs.mkdtempSync(
        path.join(os.tmpdir(), "ipynb-junction-work-")
      )
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), "ipynb-junction-out-")
      )
      const junction = path.join(worktree, "escape")
      const outsideFile = path.join(outside, "outside.ipynb")
      const outsideMarker = path.join(outside, "keep.txt")
      const outsideNested = path.join(outside, "nested")
      fs.writeFileSync(outsideFile, notebookText)
      fs.writeFileSync(outsideMarker, "KEEP")
      const pathSvc = makePathService({
        directory: worktree,
        worktree,
        platform: process.platform
      })
      const svc = makeNotebookFileService({ worktree })
      try {
        fs.symlinkSync(outside, junction, "junction")
        const viaJunction = path.join(junction, "outside.ipynb")
        const missingViaJunction = path.join(
          junction,
          "nested",
          "new.ipynb"
        )

        const existingPath = await Effect.runPromiseExit(
          pathSvc.ensureInsideWorktree(viaJunction)
        )
        expect(existingPath._tag).toBe("Failure")
        const missingPath = await Effect.runPromiseExit(
          pathSvc.ensureInsideWorktree(missingViaJunction)
        )
        expect(missingPath._tag).toBe("Failure")

        const read = await Effect.runPromiseExit(svc.read(viaJunction))
        expect(read._tag).toBe("Failure")

        const parsed = JSON.parse(notebookText) as {
          cells: Array<{ source: string }>
        }
        parsed.cells[0]!.source = "x = 99"
        const write = await Effect.runPromiseExit(
          svc.writeAtomic(viaJunction, parsed as never)
        )
        expect(write._tag).toBe("Failure")
        const writeMissing = await Effect.runPromiseExit(
          svc.writeAtomic(missingViaJunction, parsed as never)
        )
        expect(writeMissing._tag).toBe("Failure")
        const writeSafe = await Effect.runPromiseExit(
          pathSvc.writeFileSafe(path.join(junction, "escape.txt"), "NO")
        )
        expect(writeSafe._tag).toBe("Failure")

        expect(fs.readFileSync(outsideFile, "utf8")).toBe(notebookText)
        expect(fs.readFileSync(outsideMarker, "utf8")).toBe("KEEP")
        expect(fs.existsSync(outsideNested)).toBe(false)
        expect(fs.existsSync(path.join(outside, "escape.txt"))).toBe(false)
      } finally {
        if (fs.existsSync(junction)) fs.rmdirSync(junction)
        fs.rmSync(worktree, { recursive: true, force: true })
        fs.rmSync(outside, { recursive: true, force: true })
      }
    }
  )
})
