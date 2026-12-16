import { expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePythonService } from "../../src/services/python/PythonService.js"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import {
  describeIf,
  pythonHas,
  realHelperEnabled,
  requirePythonExecutable
} from "../helpers.js"

const NOTEBOOK_DIR = path.resolve(__dirname, "timeseries")

const makeContext = (dir: string) =>
  (({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {}
  }) as unknown) as Parameters<typeof makePermissionService>[0]

const buildExecution = (dir: string) => {
  const pathSvc = makePathService({ directory: dir, worktree: dir, platform: process.platform })
  const permSvc = makePermissionService(makeContext(dir))
  const fileSvc = makeNotebookFileService()
  const pythonPath = requirePythonExecutable()
  const pythonSvc = makePythonService({
    pythonPath,
    preferUv: true,
    helperRelativePath: "python/ipynb_runner.py"
  })
  const kernelMgr = makeKernelManager({
    pythonPath,
    helperPath: path.resolve("python", "ipynb_runner.py"),
    workingDirectory: dir,
    defaultTimeoutMs: 60_000
  })
  return {
    kernel: kernelMgr,
    exec: makeExecutionImpl(pathSvc, fileSvc, permSvc, pythonSvc, {
      kernelManager: kernelMgr,
      warmKernel: true,
      defaultTimeoutMs: 60_000
    })
  }
}

describeIf(
  realHelperEnabled() && pythonHas("numpy"),
  "integration > warm kernel > timeseries",
  () => {
    it(
      "two successive ipynb_run calls share a warm kernel (PIDs equal, second call is at least as fast)",
      async () => {
        const { exec, kernel } = buildExecution(NOTEBOOK_DIR)
        try {
          const t1Start = Date.now()
          const r1 = await Effect.runPromise(
            exec.execute("notebook.ipynb", {
              mode: "all",
              cellIndex: undefined,
              start: undefined,
              end: undefined,
              kernel: undefined,
              timeoutMs: 60_000,
              save: false,
              workingDirectory: undefined,
              maxOutputChars: 4_000
            })
          )
          const t1End = Date.now()
          expect(r1.response.success).toBe(true)

          const list1 = kernel.list()
          expect(list1.length).toBe(1)
          const pid1 = list1[0]?.pid ?? -1
          expect(pid1).toBeGreaterThan(0)
          const requestsAfter1 = list1[0]?.requestsHandled ?? 0

          // Second call should reuse the same kernel.
          const t2Start = Date.now()
          const r2 = await Effect.runPromise(
            exec.execute("notebook.ipynb", {
              mode: "all",
              cellIndex: undefined,
              start: undefined,
              end: undefined,
              kernel: undefined,
              timeoutMs: 60_000,
              save: false,
              workingDirectory: undefined,
              maxOutputChars: 4_000
            })
          )
          const t2End = Date.now()
          expect(r2.response.success).toBe(true)

          const list2 = kernel.list()
          expect(list2.length).toBe(1)
          const pid2 = list2[0]?.pid ?? -1
          expect(pid2).toBe(pid1)
          const requestsAfter2 = list2[0]?.requestsHandled ?? 0
          expect(requestsAfter2).toBeGreaterThan(requestsAfter1)

          const warm1 = r1.durationMs
          const warm2 = r2.durationMs
          const total1 = t1End - t1Start
          const total2 = t2End - t2Start
          console.log(
            `[warm-kernel] first  total=${total1}ms helperDuration=${warm1}ms  pid=${pid1}`
          )
          console.log(
            `[warm-kernel] second total=${total2}ms helperDuration=${warm2}ms  pid=${pid2}`
          )
          // We expect the second call to be at least as fast as the first
          // because the kernel is already warm. A loose bound: second call
          // total <= 1.5x first call total. (A more aggressive bound would
          // be flaky on slow CI.)
          expect(total2).toBeLessThanOrEqual(Math.max(1500, total1 * 1.5))
        } finally {
          await Effect.runPromise(kernel.disposeAll())
        }
      },
      180_000
    )

    it(
      "warm kernel preserves Python state across calls (cell 1 then cell 2 sees variable from cell 1)",
      async () => {
        const { exec, kernel } = buildExecution(NOTEBOOK_DIR)
        try {
          await Effect.runPromise(
            exec.execute("notebook.ipynb", {
              mode: "all",
              cellIndex: undefined,
              start: undefined,
              end: undefined,
              kernel: undefined,
              timeoutMs: 60_000,
              save: false,
              workingDirectory: undefined,
              maxOutputChars: 4_000
            })
          )
          // After running all cells, `y_smooth` is defined in the kernel.
          // Now run a synthetic command that depends on it via env mode
          // would not work (env mode doesn't run user code). Instead, run
          // the last cell again — it depends on `y_smooth`.
          const r2 = await Effect.runPromise(
            exec.execute("notebook.ipynb", {
              mode: "cell",
              cellIndex: 3,
              start: undefined,
              end: undefined,
              kernel: undefined,
              timeoutMs: 60_000,
              save: false,
              workingDirectory: undefined,
              maxOutputChars: 4_000
            })
          )
          expect(r2.response.success).toBe(true)
          const out = r2.response.outputs[0]
          expect(out?.stdout).toMatch(/min=-?\d+\.\d+/)
        } finally {
          await Effect.runPromise(kernel.disposeAll())
        }
      },
      120_000
    )
  }
)

describeIf(realHelperEnabled(), "integration > warm kernel > source reload", () => {
  it(
    "executes edited cell sources while keeping the same kernel",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-reload-"))
      const file = path.join(dir, "edit.ipynb")
      const notebook = (source: string) => ({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source
          }
        ]
      })
      fs.writeFileSync(file, JSON.stringify(notebook('print("v1")')))
      const { exec, kernel } = buildExecution(dir)
      try {
        const run = () =>
          Effect.runPromise(
            exec.execute("edit.ipynb", {
              mode: "cell",
              cellIndex: 0,
              start: undefined,
              end: undefined,
              kernel: undefined,
              timeoutMs: 60_000,
              save: false,
              workingDirectory: undefined,
              maxOutputChars: 4_000
            })
          )
        const first = await run()
        expect(first.response.outputs[0]?.stdout).toContain("v1")
        const pid = kernel.list()[0]?.pid
        fs.writeFileSync(file, JSON.stringify(notebook('print("v2")')))
        const second = await run()
        expect(second.response.outputs[0]?.stdout).toContain("v2")
        expect(kernel.list()[0]?.pid).toBe(pid)
      } finally {
        await Effect.runPromise(kernel.disposeAll())
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    120_000
    )
    it(
      "uses each request's timeout instead of freezing the first one",
      async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-timeout-"))
        const file = path.join(dir, "timeout.ipynb")
        const notebook = (source: string) => ({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
            language_info: { name: "python", file_extension: ".py" }
          },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source
            }
          ]
        })
        fs.writeFileSync(file, JSON.stringify(notebook('print("quick")')))
        const { exec, kernel } = buildExecution(dir)
        try {
          const run = (timeoutMs: number) =>
            Effect.runPromise(
              exec.execute("timeout.ipynb", {
                mode: "cell",
                cellIndex: 0,
                start: undefined,
                end: undefined,
                kernel: undefined,
                timeoutMs,
                save: false,
                workingDirectory: undefined,
                maxOutputChars: 4_000
              })
            )
          await run(20_000)
          await run(1_000)
          const pid = kernel.list()[0]?.pid
          fs.writeFileSync(
            file,
            JSON.stringify(notebook('import time\ntime.sleep(2)\nprint("slow")'))
          )
          const second = await run(10_000)
          expect(second.response.success).toBe(true)
          expect(second.response.outputs[0]?.stdout).toContain("slow")
          expect(kernel.list()[0]?.pid).toBe(pid)
        } finally {
          await Effect.runPromise(kernel.disposeAll())
          fs.rmSync(dir, { recursive: true, force: true })
        }
      },
      120_000
    )
    it(
      "stops the kernel after a real cell timeout so the next run is clean",
      async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-kill-"))
        const file = path.join(dir, "timeout.ipynb")
        const notebook = (source: string) => ({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
            language_info: { name: "python", file_extension: ".py" }
          },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source
            }
          ]
        })
        fs.writeFileSync(file, JSON.stringify(notebook('print("quick")')))
        const { exec, kernel } = buildExecution(dir)
        const run = (timeoutMs: number) =>
          Effect.runPromise(
            exec.execute("timeout.ipynb", {
              mode: "cell",
              cellIndex: 0,
              start: undefined,
              end: undefined,
              kernel: undefined,
              timeoutMs,
              save: false,
              workingDirectory: undefined,
              maxOutputChars: 4_000
            })
          )
        try {
          const first = await run(10_000)
          expect(first.response.success).toBe(true)
          const pid = kernel.list()[0]?.pid
          fs.writeFileSync(
            file,
            JSON.stringify(notebook('import time\ntime.sleep(3)\nprint("slow")'))
          )
          let timedOut: unknown
          try {
            await run(1_000)
          } catch (error) {
            timedOut = error
          }
          expect(timedOut).toBeDefined()
          await new Promise((resolve) => setTimeout(resolve, 2_000))
          expect(kernel.list()).toHaveLength(0)
          fs.writeFileSync(file, JSON.stringify(notebook('print("again")')))
          const again = await run(10_000)
          expect(again.response.success).toBe(true)
          expect(again.response.outputs[0]?.stdout).toContain("again")
          expect(kernel.list()[0]?.pid).not.toBe(pid)
        } finally {
          await Effect.runPromise(kernel.disposeAll())
          fs.rmSync(dir, { recursive: true, force: true })
        }
      },
      120_000
    )

  it(
    "executes range and from on a warm kernel with state reuse across calls",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-modes-"))
      const file = path.join(dir, "modes.ipynb")
      const notebook = {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "base = 10\nprint('base')"
          },
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "mid = base + 5\nprint(f'mid={mid}')"
          },
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "print(f'total={mid + 1}')"
          }
        ]
      }
      fs.writeFileSync(file, JSON.stringify(notebook))
      const { exec, kernel } = buildExecution(dir)
      try {
        const rangeResult = await Effect.runPromise(
          exec.execute("modes.ipynb", {
            mode: "range",
            cellIndex: undefined,
            start: 0,
            end: 1,
            kernel: undefined,
            timeoutMs: 60_000,
            save: false,
            workingDirectory: undefined,
            maxOutputChars: 4_000
          })
        )
        expect(rangeResult.response.success).toBe(true)
        expect(rangeResult.executedCells).toEqual([0, 1])
        expect(rangeResult.response.outputs.map((o) => o.stdout ?? "").join("")).toContain("mid=15")
        const pid = kernel.list()[0]?.pid ?? -1
        expect(pid).toBeGreaterThan(0)
        const handledAfterRange = kernel.list()[0]?.requestsHandled ?? 0

        const fromResult = await Effect.runPromise(
          exec.execute("modes.ipynb", {
            mode: "from",
            cellIndex: 2,
            start: undefined,
            end: undefined,
            kernel: undefined,
            timeoutMs: 60_000,
            save: false,
            workingDirectory: undefined,
            maxOutputChars: 4_000
          })
        )
        expect(fromResult.response.success).toBe(true)
        expect(fromResult.executedCells).toEqual([2])
        expect(fromResult.response.outputs[0]?.stdout).toContain("total=16")
        const live = kernel.list()
        expect(live).toHaveLength(1)
        expect(live[0]?.pid).toBe(pid)
        expect(live[0]?.requestsHandled ?? 0).toBeGreaterThan(handledAfterRange)
      } finally {
        await Effect.runPromise(kernel.disposeAll())
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    120_000
  )

})
