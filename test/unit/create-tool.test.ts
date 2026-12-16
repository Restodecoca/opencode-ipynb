import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbCreateTool } from "../../src/tools/create.js"
import { makeCreateImpl } from "../../src/services/NotebookCreateService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { setBeforeRenameHook } from "../native-write-hooks.js"
import { detectNotebookFormat } from "../../src/utils/json.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { buildNotebook } from "../../src/format/notebook/build.js"
import type { ToolAskInput, ToolContext } from "../../src/tool.js"

interface AskCall {
  permission: string
  patterns: ReadonlyArray<string>
  metadata?: Record<string, unknown>
}

const makeContext = (directory: string, asks: AskCall[] = []): ToolContext =>
  ({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async (input: ToolAskInput) => {
      asks.push(input as AskCall)
    }
  }) as unknown as ToolContext

const resultOf = async (value: Promise<unknown>) =>
  (await value) as { output: string; metadata?: Record<string, unknown> }

describe("ipynb_create", () => {
  it("creates a nbformat 4.5 notebook with typed cells, metadata, tags and ids", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-"))
    const file = path.join(dir, "new.ipynb")
    const asks: AskCall[] = []
    try {
      const result = await resultOf(
        ipynbCreateTool.execute(
          {
            filePath: file,
            kernel: "python3",
            metadata: { custom: { keep: true } },
            cells: [
              { cellType: "markdown", source: "# Title", tags: ["intro"] },
              {
                cellType: "code",
                source: "x = 1",
                metadata: { collapsed: true },
                tags: ["parameters"]
              },
              { cellType: "raw", source: "raw content" },
              { cellType: "code", source: "" }
            ]
          },
          makeContext(dir, asks)
        )
      )
      expect(result.metadata).toMatchObject({
        cellCount: 4,
        cellCounts: { code: 2, markdown: 1, raw: 1 },
        kernel: "python3",
        hasCodeCells: true,
        overwritten: false,
        writeMode: "fallback"
      })
      expect(result.output).toContain("Created notebook")
      expect(asks).toHaveLength(1)
      expect(asks[0]).toMatchObject({ permission: "edit", metadata: { action: "ipynb_create", cellCount: 4 } })
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        nbformat: number
        nbformat_minor: number
        metadata: Record<string, unknown>
        cells: Array<Record<string, unknown>>
      }
      expect(parsed.nbformat).toBe(4)
      expect(parsed.nbformat_minor).toBe(5)
      expect(parsed.metadata).toMatchObject({
        custom: { keep: true },
        kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
        language_info: { name: "python", file_extension: ".py" }
      })
      expect(parsed.cells).toHaveLength(4)
      const ids = parsed.cells.map((cell) => cell.id)
      expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true)
      expect(new Set(ids).size).toBe(4)
      expect(parsed.cells[0]).toMatchObject({
        cell_type: "markdown",
        source: "# Title",
        metadata: { tags: ["intro"] }
      })
      expect(parsed.cells[1]).toMatchObject({
        cell_type: "code",
        execution_count: null,
        outputs: [],
        source: "x = 1",
        metadata: { collapsed: true, tags: ["parameters"] }
      })
      expect(parsed.cells[2]).toMatchObject({ cell_type: "raw", source: "raw content" })
      expect(parsed.cells[3]).toMatchObject({ cell_type: "code", source: "" })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("defaults to python3 and creates nested parent directories", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-nested-"))
    const file = path.join(dir, "a", "b", "empty.ipynb")
    try {
      const result = await resultOf(
        ipynbCreateTool.execute({ filePath: file }, makeContext(dir))
      )
      expect(result.metadata).toMatchObject({ cellCount: 0, kernel: "python3", hasCodeCells: false })
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        cells: unknown[]
        metadata: { kernelspec: { name: string } }
      }
      expect(parsed.cells).toEqual([])
      expect(parsed.metadata.kernelspec.name).toBe("python3")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("preserves an existing metadata kernelspec when kernel is omitted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-kernel-"))
    const file = path.join(dir, "r.ipynb")
    try {
      const result = await resultOf(
        ipynbCreateTool.execute(
          {
            filePath: file,
            metadata: {
              kernelspec: { name: "ir", display_name: "R", language: "R" }
            },
            cells: [{ cellType: "code", source: "x <- 1" }]
          },
          makeContext(dir)
        )
      )
      expect(result.metadata?.kernel).toBe("ir")
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        metadata: { kernelspec: { name: string; display_name: string; language: string } }
      }
      expect(parsed.metadata.kernelspec).toEqual({ name: "ir", display_name: "R", language: "R" })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses to overwrite by default and allows overwrite=true", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-overwrite-"))
    const file = path.join(dir, "existing.ipynb")
    const original = JSON.stringify({
      cells: [],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5
    })
    fs.writeFileSync(file, original)
    try {
      const denied = await resultOf(
        ipynbCreateTool.execute(
          { filePath: file, cells: [{ cellType: "code", source: "x = 1" }] },
          makeContext(dir)
        )
      )
      expect(denied.metadata?.error).toBe(true)
      expect(denied.output).toContain("already exists")
      expect(fs.readFileSync(file, "utf8")).toBe(original)
      const replaced = await resultOf(
        ipynbCreateTool.execute(
          {
            filePath: file,
            overwrite: true,
            cells: [{ cellType: "code", source: "x = 2" }]
          },
          makeContext(dir)
        )
      )
      expect(replaced.metadata).toMatchObject({ overwritten: true, cellCount: 1 })
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        cells: Array<{ source: string }>
      }
      expect(parsed.cells[0]?.source).toBe("x = 2")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects non-ipynb paths, outside paths, symlinks and permission denial", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-reject-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-out-"))
    try {
      const bad = await resultOf(
        ipynbCreateTool.execute(
          { filePath: path.join(dir, "file.txt") },
          makeContext(dir)
        )
      )
      expect(bad.metadata?.error).toBe(true)
      expect(bad.output).toContain(".ipynb")
      const outsideResult = await resultOf(
        ipynbCreateTool.execute(
          { filePath: path.join(outside, "x.ipynb") },
          makeContext(dir)
        )
      )
      expect(outsideResult.metadata?.error).toBe(true)
      if (process.platform !== "win32") {
        const target = path.join(dir, "target.ipynb")
        const link = path.join(dir, "link.ipynb")
        fs.writeFileSync(target, "KEEP")
        fs.symlinkSync(target, link)
        const symlinkResult = await resultOf(
          ipynbCreateTool.execute({ filePath: link }, makeContext(dir))
        )
        expect(symlinkResult.metadata?.error).toBe(true)
        expect(fs.readFileSync(target, "utf8")).toBe("KEEP")
      }
      const denying = {
        ...makeContext(dir),
        ask: async () => {
          throw new Error("edit denied")
        }
      } as unknown as ToolContext
      await expect(
        ipynbCreateTool.execute({ filePath: path.join(dir, "denied.ipynb") }, denying)
      ).rejects.toThrow("edit denied")
      expect(fs.existsSync(path.join(dir, "denied.ipynb"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("builds notebook metadata purely and validates via the service", async () => {
    const built = buildNotebook({
      kernel: "python3",
      metadata: { language_info: { name: "python", extra: true } },
      cells: [{ cellType: "code", source: "x = 1" }]
    })
    expect(built.hasCodeCells).toBe(true)
    expect(built.kernel).toBe("python3")
    expect(built.cellCounts).toEqual({ code: 1, markdown: 0, raw: 0 })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-service-"))
    try {
      const pathSvc = makePathService({ directory: dir, worktree: dir, platform: process.platform })
      const service = makeCreateImpl(pathSvc, makeNotebookFileService(), makePermissionService(makeContext(dir)))
      const result = await Effect.runPromise(
        service.create(path.join(dir, "service.ipynb"), {
          cells: [{ cellType: "markdown", source: "# hi" }]
        })
      )
      expect(result.kernel).toBe("python3")
      expect(result.hasCodeCells).toBe(false)
      const failure = await Effect.runPromiseExit(
        makeCreateImpl(
          pathSvc,
          makeNotebookFileService(),
          makePermissionService({
            ...makeContext(dir),
            ask: async () => {
              throw new Error("no")
            }
          } as unknown as ToolContext)
        ).create(path.join(dir, "denied.ipynb"), { cells: [] })
      )
      expect(failure._tag).toBe("Failure")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("does not clobber a notebook created concurrently before final placement", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-race-"))
    const file = path.join(dir, "race.ipynb")
    try {
      setBeforeRenameHook(async (target) => {
        if (path.basename(target) === "race.ipynb") {
          fs.writeFileSync(target, "COMPETITOR")
        }
      })
      const result = await resultOf(
        ipynbCreateTool.execute(
          { filePath: file, cells: [{ cellType: "code", source: "x = 1" }] },
          makeContext(dir)
        )
      )
      expect(result.metadata?.error).toBe(true)
      expect(result.output).toContain("already exists")
      expect(fs.readFileSync(file, "utf8")).toBe("COMPETITOR")
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps createOnly atomic even when previousText and format bypass the early read", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-only-"))
    const file = path.join(dir, "existing.ipynb")
    const built = buildNotebook({ cells: [{ cellType: "code", source: "x = 1" }] })
    const previous = JSON.stringify(built.notebook)
    fs.writeFileSync(file, previous)
    try {
      const fileSvc = makeNotebookFileService()
      const exit = await Effect.runPromiseExit(
        fileSvc.writeAtomic(file, built.notebook, {
          format: detectNotebookFormat(previous),
          previousText: previous,
          createOnly: true,
          noFollowFinal: true
        })
      )
      expect(exit._tag).toBe("Failure")
      expect(fs.readFileSync(file, "utf8")).toBe(previous)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("replaces stale kernel language metadata when kernel is overridden", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-create-kernel-override-"))
    const toPython = path.join(dir, "to-python.ipynb")
    const toR = path.join(dir, "to-r.ipynb")
    try {
      await resultOf(
        ipynbCreateTool.execute(
          {
            filePath: toPython,
            kernel: "python3",
            metadata: {
              kernelspec: { name: "ir", display_name: "R", language: "R" },
              language_info: { name: "R" }
            },
            cells: [{ cellType: "code", source: "x = 1" }]
          },
          makeContext(dir)
        )
      )
      const pythonMeta = (JSON.parse(fs.readFileSync(toPython, "utf8")) as {
        metadata: Record<string, unknown>
      }).metadata
      expect(pythonMeta.kernelspec).toMatchObject({
        name: "python3",
        display_name: "Python 3",
        language: "python"
      })
      expect(pythonMeta.language_info).toEqual({ name: "python", file_extension: ".py" })
      await resultOf(
        ipynbCreateTool.execute(
          {
            filePath: toR,
            kernel: "ir",
            metadata: {
              kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
              language_info: { name: "python", file_extension: ".py" }
            },
            cells: [{ cellType: "code", source: "x <- 1" }]
          },
          makeContext(dir)
        )
      )
      const rMeta = (JSON.parse(fs.readFileSync(toR, "utf8")) as {
        metadata: Record<string, unknown>
      }).metadata
      expect(rMeta.kernelspec).toMatchObject({
        name: "ir",
        display_name: "ir",
        language: "R"
      })
      expect(rMeta.language_info).toEqual({ name: "R" })
      const julia = buildNotebook({
        kernel: "Julia",
        metadata: {
          kernelspec: { name: "julia", display_name: "Julia", language: "julia" },
          language_info: { name: "julia", file_extension: ".jl" }
        },
        cells: []
      }).notebook.metadata as Record<string, unknown>
      expect(julia.kernelspec).toMatchObject({ display_name: "Julia", language: "julia" })
      expect(julia.language_info).toEqual({ name: "julia", file_extension: ".jl" })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
