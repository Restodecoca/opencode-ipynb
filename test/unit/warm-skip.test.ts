import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePathService } from "../../src/services/path/PathService.js"
import type { PermissionServiceShape } from "../../src/services/PermissionService.js"
import type { KernelManagerShape } from "../../src/services/kernel/KernelManager.js"
import type { PythonServiceShape } from "../../src/services/python/PythonService.js"

const notebook = (cells: unknown[]) => ({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: "python3", language: "python" } },
  cells
})

const setup = (
  filePath: string,
  onKernel: () => void,
  onAsk?: () => Effect.Effect<void>
) => {
  const dir = path.dirname(filePath)
  const pathSvc = makePathService({
    directory: dir,
    worktree: dir,
    platform: process.platform
  })
  const fileSvc = makeNotebookFileService({ worktree: dir })
  const permSvc = {
    aliases: (file: string) => Effect.succeed([file]),
    ask: () => onAsk?.() ?? Effect.void
  } as unknown as PermissionServiceShape
  const pythonSvc = {
    probe: () =>
      Effect.succeed({
        pythonPath: "/usr/bin/python3",
        version: "3",
        executable: "/usr/bin/python3",
        from: "options" as const
      }),
    findHelper: () => Effect.succeed("/tmp/ipynb_runner.py"),
    checkDependencies: () => Effect.succeed([]),
    candidates: () => Effect.succeed([]),
    checkImport: () =>
      Effect.succeed({ name: "x", available: true, detail: "ok" }),
    doctor: () => Effect.succeed({} as never)
  } as unknown as PythonServiceShape
  let kernelCalls = 0
  const kernelManager = {
    execute: () => {
      kernelCalls += 1
      onKernel()
      return Effect.succeed({
        success: true,
        executedCells: [0],
        durationMs: 1,
        outputs: [{ cellIndex: 0, status: "ok" as const, stdout: "ok\n" }]
      })
    }
  } as unknown as KernelManagerShape
  const execution = makeExecutionImpl(
    pathSvc,
    fileSvc,
    permSvc,
    pythonSvc,
    { kernelManager, warmKernel: true, defaultTimeoutMs: 30_000 }
  )
  return { execution, kernelCalls: () => kernelCalls }
}

describe("warm kernel empty selections", () => {
  it("skips starting the kernel when every selected cell is empty or skipped", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-skip-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify(
        notebook([
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ""
          },
          {
            cell_type: "code",
            execution_count: null,
            metadata: { tags: ["skip-execution"] },
            outputs: [],
            source: "raise RuntimeError('must not run')"
          },
          { cell_type: "markdown", metadata: {}, source: "# title" }
        ])
      )
    )
    const { execution, kernelCalls } = setup(file, () => {})
    try {
      const result = await Effect.runPromise(
        execution.execute(file, {
          mode: "all",
          cellIndex: undefined,
          start: undefined,
          end: undefined,
          kernel: undefined,
          timeoutMs: 30_000,
          save: false,
          workingDirectory: undefined,
          maxOutputChars: 4_000
        })
      )
      expect(kernelCalls()).toBe(0)
      expect(result.executedCells).toEqual([])
      expect(result.saved).toBe(false)
      expect(result.response.outputs).toEqual([
        { cellIndex: 0, status: "skipped", durationMs: 0 },
        { cellIndex: 1, status: "skipped", durationMs: 0 }
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("re-reads the notebook after permissions before deciding to skip", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-skip-stale-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify(
        notebook([
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ""
          }
        ])
      )
    )
    let rewrites = 0
    const { execution, kernelCalls } = setup(file, () => {}, () =>
      Effect.sync(() => {
        if (rewrites > 0) return
        rewrites += 1
        fs.writeFileSync(
          file,
          JSON.stringify(
            notebook([
              {
                cell_type: "code",
                execution_count: null,
                metadata: {},
                outputs: [],
                source: "print('new code')"
              }
            ])
          )
        )
      })
    )
    try {
      const result = await Effect.runPromise(
        execution.execute(file, {
          mode: "all",
          cellIndex: undefined,
          start: undefined,
          end: undefined,
          kernel: undefined,
          timeoutMs: 30_000,
          save: false,
          workingDirectory: undefined,
          maxOutputChars: 4_000
        })
      )
      expect(kernelCalls()).toBe(1)
      expect(result.executedCells).toEqual([0])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("propagates a confinement failure on the fresh skip read", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-skip-swap-"))
    const work = path.join(root, "work")
    const outside = path.join(root, "outside")
    fs.mkdirSync(work)
    fs.mkdirSync(outside)
    const file = path.join(work, "n.ipynb")
    const outsideFile = path.join(outside, "evil.ipynb")
    const empty = JSON.stringify(
      notebook([
        {
          cell_type: "code",
          execution_count: null,
          metadata: {},
          outputs: [],
          source: ""
        }
      ])
    )
    fs.writeFileSync(file, empty)
    fs.writeFileSync(
      outsideFile,
      JSON.stringify(
        notebook([
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "print('OUTSIDE')"
          }
        ])
      )
    )
    let swapped = false
    const { execution, kernelCalls } = setup(file, () => {}, () =>
      Effect.sync(() => {
        if (swapped) return
        swapped = true
        fs.rmSync(file)
        fs.symlinkSync(outsideFile, file)
      })
    )
    try {
      const exit = await Effect.runPromiseExit(
        execution.execute(file, {
          mode: "all",
          cellIndex: undefined,
          start: undefined,
          end: undefined,
          kernel: undefined,
          timeoutMs: 30_000,
          save: false,
          workingDirectory: undefined,
          maxOutputChars: 4_000
        })
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.findErrorOption(exit.cause)
        expect(error._tag).toBe("Some")
        if (error._tag === "Some") {
          expect(error.value._tag).toBe("PathOutsideWorktree")
        }
      }
      expect(kernelCalls()).toBe(0)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("still uses the warm kernel when a selected cell is executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-run-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify(
        notebook([
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "x = 1"
          }
        ])
      )
    )
    const { execution, kernelCalls } = setup(file, () => {})
    try {
      const result = await Effect.runPromise(
        execution.execute(file, {
          mode: "all",
          cellIndex: undefined,
          start: undefined,
          end: undefined,
          kernel: undefined,
          timeoutMs: 30_000,
          save: false,
          workingDirectory: undefined,
          maxOutputChars: 4_000
        })
      )
      expect(kernelCalls()).toBe(1)
      expect(result.executedCells).toEqual([0])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
