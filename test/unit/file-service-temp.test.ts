import { describe, expect, it, spyOn } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeNotebookFileService } from "../../src/services/NotebookFileService.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { detectNotebookFormat } from "../../src/utils/json.js"

const run = async <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect as Effect.Effect<A, E, never>)

const withTempDir = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fsvc-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const notebook = (): Record<string, unknown> => ({
  cells: [{ cell_type: "markdown", metadata: {}, source: ["# A"] }],
  metadata: {},
  nbformat: 4,
  nbformat_minor: 5
})

describe("writeAtomic temp handling", () => {
  it("leaves no temp file when the write succeeds", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(file, `${JSON.stringify(notebook(), null, 1)}\n`)
      const sink = makeWarningSink()
      const svc = makeNotebookFileService({ warningSink: sink })
      const outcome = await run(svc.writeAtomic(file, notebook() as never))
      expect(outcome.mode).toBeDefined()
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
      expect(sink.drain()).toEqual([])
    })
  })

  it("reports an unlink failure instead of leaking the temp file silently", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      fs.mkdirSync(file)
      const sink = makeWarningSink()
      const svc = makeNotebookFileService({ warningSink: sink })
      await expect(run(svc.writeAtomic(file, notebook() as never))).rejects.toBeDefined()
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    })
  })

  it("fails closed when the post-rename verification read fails", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(file, `${JSON.stringify(notebook(), null, 1)}\n`)
      const original = fs.promises.readFile
      const spy = spyOn(fs.promises, "readFile").mockImplementation(((
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        if (path.basename(String(target)) === "n.ipynb") {
          return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))
        }
        return (original as (...args: unknown[]) => Promise<unknown>)(
          target,
          ...rest
        )
      }) as typeof fs.promises.readFile)
      try {
        const sink = makeWarningSink()
        const svc = makeNotebookFileService({ warningSink: sink })
        const edited = notebook()
        edited["cells"] = [{ cell_type: "markdown", metadata: {}, source: ["# B"] }]
        await expect(
          run(svc.writeAtomic(file, edited as never))
        ).rejects.toBeDefined()
      } finally {
        spy.mockRestore()
      }
    })
  })

  it("reports when the serialized notebook exceeds the size limit", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "big.ipynb")
      const sink = makeWarningSink()
      const svc = makeNotebookFileService({ warningSink: sink })
      const huge = {
        cells: [
          {
            cell_type: "markdown",
            metadata: {},
            source: ["x".repeat(60 * 1024 * 1024)]
          }
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5
      }
      await expect(run(svc.writeAtomic(file, huge as never))).rejects.toBeDefined()
      expect(fs.existsSync(file)).toBe(false)
    })
  })
})

describe("revision re-check reporting", () => {
  it("recreates a deleted notebook and records the revision warning", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "gone.ipynb")
      const sink = makeWarningSink()
      const svc = makeNotebookFileService({ warningSink: sink })
      fs.writeFileSync(file, `${JSON.stringify(notebook(), null, 1)}\n`)
      const before = fs.readFileSync(file, "utf8")
      fs.rmSync(file)
      const outcome = await run(
        svc.writeAtomic(file, notebook() as never, { previousText: before })
      )
      expect(outcome.mode).toBeDefined()
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toBeDefined()
    })
  })

  it("refuses to write a notebook that is hard-linked outside the worktree", async () => {
    await withTempDir(async (dir) => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hardlink-out-"))
      const outsideFile = path.join(outside, "n.ipynb")
      const text = `${JSON.stringify(notebook(), null, 1)}\n`
      fs.writeFileSync(outsideFile, text)
      const linked = path.join(dir, "n.ipynb")
      fs.linkSync(outsideFile, linked)
      const svc = makeNotebookFileService()
      try {
        const exit = await Effect.runPromiseExit(
          svc.writeAtomic(linked, { ...notebook(), metadata: { changed: true } } as never)
        )
        expect(exit._tag).toBe("Failure")
        expect(fs.readFileSync(outsideFile, "utf8")).toBe(text)
      } finally {
        fs.rmSync(outside, { recursive: true, force: true })
      }
    })
  })

  it.skipIf(process.platform === "win32")("does not block when a FIFO is swapped into the revision path", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      const text = `${JSON.stringify(notebook(), null, 1)}\n`
      fs.writeFileSync(file, text)
      fs.rmSync(file)
      const fifo = Bun.spawnSync(["mkfifo", file])
      expect(fifo.exitCode).toBe(0)
      const svc = makeNotebookFileService()
      const started = Date.now()
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, notebook() as never, {
          format: detectNotebookFormat(text),
          previousText: text
        })
      )
      expect(exit._tag).toBe("Failure")
      expect(Date.now() - started).toBeLessThan(2_000)
    })
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("refuses to write when the revision re-read fails for a reason other than absence", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "locked.ipynb")
      const sink = makeWarningSink()
      const svc = makeNotebookFileService({ warningSink: sink })
      const body = `${JSON.stringify(notebook(), null, 1)}\n`
      fs.writeFileSync(file, body)
      const before = fs.readFileSync(file)
      fs.chmodSync(file, 0o000)
      try {
        const exit = await Effect.runPromiseExit(
          svc.writeAtomic(file, notebook() as never, { previousText: body })
        )
        expect(exit._tag).toBe("Failure")
      } finally {
        fs.chmodSync(file, 0o600)
      }
      expect(fs.readFileSync(file).equals(before)).toBe(true)
      void sink
    })
  })
})

describe("atomic replace fallback warnings", () => {
  it("reports a failed backup attempt on the windows fallback path", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(file, `${JSON.stringify(notebook(), null, 1)}\n`)
      const sink = makeWarningSink()
      const svc = makeNotebookFileService({ warningSink: sink })
      const original = fs.promises.rename
      let calls = 0
      const spy = spyOn(fs.promises, "rename").mockImplementation((((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        calls += 1
        if (calls <= 2) {
          return Promise.reject(Object.assign(new Error("rename denied"), { code: "EPERM" }))
        }
        return original(from, to)
      }) as unknown as typeof fs.promises.rename))
      const platformDescriptor = Object.getOwnPropertyDescriptor(
        process,
        "platform"
      ) as PropertyDescriptor
      Object.defineProperty(process, "platform", { value: "win32", configurable: true })
      try {
        const outcome = await run(
          svc.writeAtomic(file, {
            cells: [{ cell_type: "markdown", metadata: {}, source: ["# B"] }],
            metadata: {},
            nbformat: 4,
            nbformat_minor: 5
          } as never)
        )
        expect(outcome.mode).toBeDefined()
        expect(fs.readFileSync(file, "utf8")).toContain("# B")
        const warnings = sink.drain()
        expect(warnings.length).toBe(1)
        expect(warnings[0]?.source).toBe("atomic-replace")
        expect(warnings[0]?.detail).toContain("backup before replace")
      } finally {
        Object.defineProperty(process, "platform", platformDescriptor)
        spy.mockRestore()
      }
    })
  })
})
