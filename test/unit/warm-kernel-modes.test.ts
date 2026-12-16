import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePathService } from "../../src/services/path/PathService.js"
import type { PermissionServiceShape } from "../../src/services/PermissionService.js"
import type { KernelManagerShape } from "../../src/services/kernel/KernelManager.js"
import type { PythonServiceShape } from "../../src/services/python/PythonService.js"
import type { RunRequest } from "../../src/domain/execution.js"

const notebook = (cells: unknown[]) => ({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: "python3", language: "python" } },
  cells
})

const code = (source: string) => ({
  cell_type: "code",
  execution_count: null,
  metadata: {},
  outputs: [],
  source
})

const setup = (dir: string) => {
  const pathSvc = makePathService({
    directory: dir,
    worktree: dir,
    platform: process.platform
  })
  const fileSvc = makeNotebookFileService({ worktree: dir })
  const permSvc = {
    aliases: (file: string) => Effect.succeed([file]),
    ask: () => Effect.void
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
  const seen: RunRequest[] = []
  const kernelManager = {
    execute: (_filePath: string, request: RunRequest) => {
      seen.push(request)
      return Effect.succeed({
        success: true,
        executedCells:
          request.mode === "range"
            ? [request.start ?? 0, request.end ?? 0]
            : request.mode === "from"
              ? [request.cellIndex ?? 0]
              : [0],
        durationMs: 1,
        outputs: [{ cellIndex: 0, status: "ok" as const, stdout: "ok\n" }]
      })
    }
  } as unknown as KernelManagerShape
  const execution = makeExecutionImpl(pathSvc, fileSvc, permSvc, pythonSvc, {
    kernelManager,
    warmKernel: true,
    defaultTimeoutMs: 30_000
  })
  return { execution, seen }
}

describe("warm kernel execution modes", () => {
  it("routes range and from through the warm kernel with the expected payload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-modes-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify(
        notebook([
          code("a = 1"),
          code("b = a + 1"),
          code("print(b)")
        ])
      )
    )
    const { execution, seen } = setup(dir)
    const run = (request: {
      mode: "range" | "from"
      cellIndex?: number
      start?: number
      end?: number
    }) =>
      Effect.runPromise(
        execution.execute(file, {
          mode: request.mode,
          cellIndex: request.cellIndex,
          start: request.start,
          end: request.end,
          kernel: undefined,
          timeoutMs: 30_000,
          save: false,
          workingDirectory: undefined,
          maxOutputChars: 4_000
        })
      )
    try {
      const rangeResult = await run({ mode: "range", start: 0, end: 1 })
      expect(rangeResult.executedCells).toEqual([0, 1])
      expect(seen).toHaveLength(1)
      expect(seen[0]?.mode).toBe("range")
      expect(seen[0]?.start).toBe(0)
      expect(seen[0]?.end).toBe(1)

      const fromResult = await run({ mode: "from", cellIndex: 2 })
      expect(fromResult.executedCells).toEqual([2])
      expect(seen).toHaveLength(2)
      expect(seen[1]?.mode).toBe("from")
      expect(seen[1]?.cellIndex).toBe(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
