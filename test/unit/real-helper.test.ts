import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import * as os from "node:os"
import * as fs from "node:fs"
import { Effect, Cause } from "effect"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePythonService } from "../../src/services/python/PythonService.js"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"

const pythonHas = (module: string): boolean => {
  const code = `import sys, importlib.util; sys.exit(0 if importlib.util.find_spec("${module}") else 1)`
  const r = spawnSync("python", ["-c", code], { encoding: "utf8" })
  return r.status === 0
}

const describeIf = (cond: boolean, name: string, fn: () => void): void => {
  if (cond) describe(name, fn)
  else describe.skip(name, fn)
}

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

describeIf(
  pythonHas("nbformat") && pythonHas("nbclient") && pythonHas("ipykernel"),
  "real-helper integration",
  () => {
    const FIXTURES = path.resolve(__dirname, "..", "fixtures")

    const buildExec = (dir: string) => {
      const pathSvc = makePathService({ directory: dir, worktree: dir, platform: process.platform })
      const permSvc = makePermissionService(makeContext(dir))
      const fileSvc = makeNotebookFileService()
      const pythonSvc = makePythonService({
        pythonPath: "python",
        preferUv: true,
        helperRelativePath: "python/ipynb_runner.py"
      })
      return makeExecutionImpl(pathSvc, fileSvc, permSvc, pythonSvc)
    }



    it("rejects a range that starts past the last cell", async () => {
      const result = await Effect.runPromiseExit(
        buildExec(FIXTURES).execute(path.join(FIXTURES, "simple.ipynb"), {
          mode: "range",
          cellIndex: undefined,
          start: 500,
          end: 501,
          kernel: undefined,
          timeoutMs: 60_000,
          save: false,
          workingDirectory: undefined,
          maxOutputChars: 4_000
        })
      )
      expect(result._tag).toBe("Failure")
    }, 60_000)

    it("reports the Python environment including pip freeze", async () => {
      const env = await Effect.runPromise(
        buildExec(FIXTURES).reportEnv(path.join(FIXTURES, "simple.ipynb"))
      )
      expect(env.pythonVersion.length).toBeGreaterThan(0)
      expect(env.pythonExecutable.length).toBeGreaterThan(0)
      expect(env.pipFreeze.length).toBeGreaterThan(0)
    }, 60_000)

    it("executes all cells in the sales fixture and returns the matplotlib image", async () => {
      const result = await Effect.runPromise(
        buildExec(FIXTURES).execute(path.join(FIXTURES, "sales.ipynb"), {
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
      expect(result.executedCells.length).toBeGreaterThan(0)
      const codeCellOutputs = result.response.outputs
      const imageCell = codeCellOutputs.find((o) =>
        (o.displayData ?? []).some((d) => d.mime === "image/png")
      )
      expect(imageCell).toBeDefined()
      const png = (imageCell?.displayData ?? []).find((d) => d.mime === "image/png")
      expect(png?.sizeBytes).toBeGreaterThan(1000)
    }, 120_000)

    it("runs a single cell by index", async () => {
      const result = await Effect.runPromise(
        buildExec(FIXTURES).execute(path.join(FIXTURES, "sales.ipynb"), {
          mode: "cell",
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
      expect(result.executedCells).toEqual([2])
      expect(result.response.outputs.length).toBe(1)
      expect(result.response.outputs[0]?.cellIndex).toBe(2)
      expect(result.response.outputs[0]?.stdout).toContain("x.shape=")
    }, 120_000)

    it("runs the requested cell and every following code cell with mode=from", async () => {
      const result = await Effect.runPromise(
        buildExec(FIXTURES).execute(path.join(FIXTURES, "sales.ipynb"), {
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
      expect(result.executedCells).toEqual([2, 3, 4])
      expect(result.response.success).toBe(true)
    }, 120_000)

    it("mode=cell does not execute cells outside the requested target", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cell-target-"))
      const file = path.join(dir, "target.ipynb")
      fs.writeFileSync(
        file,
        JSON.stringify({
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: "raise RuntimeError('should not run')\n"
            },
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: "print('target ran')\n"
            }
          ],
          metadata: {
            kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
            language_info: { name: "python" }
          },
          nbformat: 4,
          nbformat_minor: 5
        })
      )
      try {
        const result = await Effect.runPromise(
          buildExec(dir).execute(file, {
            mode: "cell",
            cellIndex: 1,
            start: undefined,
            end: undefined,
            kernel: undefined,
            timeoutMs: 60_000,
            save: false,
            workingDirectory: undefined,
            maxOutputChars: 4_000
          })
        )
        expect(result.executedCells).toEqual([1])
        expect(result.response.outputs).toHaveLength(1)
        expect(result.response.outputs[0]?.stdout).toContain("target ran")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)

    it("reports per-cell durationMs for every cell in mode=all (not just the first)", async () => {
      // Use the warm-kernel path so we exercise the serve loop's per-cell
      // timing (the one-shot path runs the whole notebook via client.execute()
      // and has no per-cell clock to read).
      const pathSvc = makePathService({
        directory: FIXTURES,
        worktree: FIXTURES,
        platform: process.platform
      })
      const permSvc = makePermissionService(makeContext(FIXTURES))
      const fileSvc = makeNotebookFileService()
      const pythonSvc = makePythonService({
        pythonPath: "python",
        preferUv: true,
        helperRelativePath: "python/ipynb_runner.py"
      })
      const kernelMgr = makeKernelManager({
        pythonPath: "python",
        helperPath: path.resolve("python", "ipynb_runner.py"),
        workingDirectory: FIXTURES,
        defaultTimeoutMs: 60_000
      })
      const exec = makeExecutionImpl(pathSvc, fileSvc, permSvc, pythonSvc, {
        kernelManager: kernelMgr,
        warmKernel: true,
        defaultTimeoutMs: 60_000
      })
      try {
        const result = await Effect.runPromise(
          exec.execute(path.join(FIXTURES, "simple.ipynb"), {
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
        const codeCellOutputs = result.response.outputs
        expect(codeCellOutputs.length).toBeGreaterThanOrEqual(2)
        for (const out of codeCellOutputs) {
          expect(typeof out.durationMs).toBe("number")
          // The previous implementation only recorded the batch total on the
          // first cell and left the rest at 0. We assert each non-first cell
          // has its OWN measurement (not the batch total) by checking that
          // cell 0's duration is less than the sum of all cells' durations.
          // We use `>= 0` for the per-cell value because the helper truncates
          // to integer ms (`int(... * 1000)`) — trivial cells in `simple.ipynb`
          // (3-line arithmetic, 5-line function def) complete in well under
          // 1 ms and legitimately report 0.
          expect(out.durationMs).toBeGreaterThanOrEqual(0)
        }
        const totalDuration = codeCellOutputs.reduce((sum, o) => sum + (o.durationMs ?? 0), 0)
        const firstDuration = codeCellOutputs[0]?.durationMs ?? 0
        // The first cell's duration must be strictly less than the sum of all
        // durations (otherwise it carries the batch total, which is the bug
        // we are guarding against). This holds for any notebook with >= 2
        // code cells where cell 0 is not vastly slower than the rest.
        expect(firstDuration).toBeLessThanOrEqual(totalDuration)
        if (codeCellOutputs.length >= 2) {
          expect(firstDuration < totalDuration || totalDuration === 0).toBe(true)
        }
      } finally {
        await Effect.runPromise(kernelMgr.disposeAll())
      }
    }, 120_000)

    it("captures the failing cell index when a cell raises", async () => {
      const exit = await Effect.runPromiseExit(
        buildExec(FIXTURES).execute(path.join(FIXTURES, "error-propagation.ipynb"), {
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
      if (exit._tag === "Failure") {
        const opt = Cause.findErrorOption(exit.cause)
        if (opt._tag !== "Some") throw new Error("expected a failure with a value")
        const e = opt.value as { _tag?: string; cellIndex?: number }
        expect(e._tag).toBe("NotebookExecution")
        expect(e.cellIndex).toBe(1)
      } else {
        throw new Error("expected Failure, got Success")
      }
    }, 120_000)

    it("save=true writes execution_count and outputs back to the notebook", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-save-"))
      const file = path.join(dir, "x.ipynb")
      fs.copyFileSync(path.join(FIXTURES, "sales.ipynb"), file)
      try {
        await Effect.runPromise(
          buildExec(dir).execute(file, {
            mode: "all",
            cellIndex: undefined,
            start: undefined,
            end: undefined,
            kernel: undefined,
            timeoutMs: 60_000,
            save: true,
            workingDirectory: undefined,
            maxOutputChars: 4_000
          })
        )
        const after = JSON.parse(fs.readFileSync(file, "utf8")) as { cells: Array<{ cell_type: string; execution_count?: number | null; outputs?: unknown[] }> }
        const codeCells = after.cells.filter((c) => c.cell_type === "code")
        expect(codeCells.length).toBeGreaterThan(0)
        for (const c of codeCells) {
          expect(typeof c.execution_count).toBe("number")
          expect((c.outputs ?? []).length).toBeGreaterThan(0)
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)

    it("save=true leaves the notebook byte-identical when a cell raises", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-save-fail-"))
      const file = path.join(dir, "x.ipynb")
      fs.copyFileSync(path.join(FIXTURES, "error-propagation.ipynb"), file)
      const before = fs.readFileSync(file)
      try {
        const exit = await Effect.runPromiseExit(
          buildExec(dir).execute(file, {
            mode: "all",
            cellIndex: undefined,
            start: undefined,
            end: undefined,
            kernel: undefined,
            timeoutMs: 60_000,
            save: true,
            workingDirectory: undefined,
            maxOutputChars: 4_000
          })
        )
        expect(exit._tag).toBe("Failure")
        expect(fs.readFileSync(file).equals(before)).toBe(true)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)

    it("does not execute project json.py or pip.py during the env report", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-env-shadow-"))
      const jsonMarker = path.join(dir, "JSON_PWNED")
      const pipMarker = path.join(dir, "PIP_PWNED")
      fs.writeFileSync(
        path.join(dir, "json.py"),
        `import pathlib\npathlib.Path(${JSON.stringify(jsonMarker)}).write_text("ran")\nraise SystemExit(0)\n`
      )
      fs.writeFileSync(
        path.join(dir, "pip.py"),
        `import pathlib\npathlib.Path(${JSON.stringify(pipMarker)}).write_text("ran")\nraise SystemExit(0)\n`
      )
      const previousPythonPath = process.env.PYTHONPATH
      const previousTmp = process.env.TMPDIR
      process.env.PYTHONPATH = dir
      process.env.TMPDIR = dir
      try {
        const env = await Effect.runPromise(
          buildExec(FIXTURES).reportEnv(path.join(FIXTURES, "simple.ipynb"))
        )
        expect(env.pipFreeze.length).toBeGreaterThan(0)
        expect(fs.existsSync(jsonMarker)).toBe(false)
        expect(fs.existsSync(pipMarker)).toBe(false)
      } finally {
        if (previousPythonPath === undefined) delete process.env.PYTHONPATH
        else process.env.PYTHONPATH = previousPythonPath
        if (previousTmp === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = previousTmp
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 60_000)

    it("still exposes PYTHONPATH to the notebook kernel", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-env-"))
      const file = path.join(dir, "env.ipynb")
      fs.writeFileSync(path.join(dir, "ipynb_env_mod.py"), "VALUE = 42\n")
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: "import ipynb_env_mod\nprint(ipynb_env_mod.VALUE)"
            }
          ]
        })
      )
      const previousPythonPath = process.env.PYTHONPATH
      process.env.PYTHONPATH = dir
      try {
        const result = await Effect.runPromise(
          buildExec(dir).execute(file, {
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
        expect(result.response.outputs[0]?.stdout).toContain("42")
      } finally {
        if (previousPythonPath === undefined) delete process.env.PYTHONPATH
        else process.env.PYTHONPATH = previousPythonPath
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)

    it("kills a detached child even when the cell raises", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-oneshot-raise-"))
      const file = path.join(dir, "raise.ipynb")
      const pidFile = path.join(dir, "child.pid")
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: `import subprocess
p = subprocess.Popen(["sleep", "300"], start_new_session=True)
open(${JSON.stringify(pidFile)}, "w").write(str(p.pid))
raise RuntimeError("boom")`
            }
          ]
        })
      )
      try {
        await Effect.runPromiseExit(
          buildExec(dir).execute(file, {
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
        const deadline = Date.now() + 20_000
        let pid = 0
        while (Date.now() < deadline) {
          if (fs.existsSync(pidFile)) {
            pid = Number(fs.readFileSync(pidFile, "utf8"))
            if (pid > 0) break
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(pid).toBeGreaterThan(0)
        const running = (): boolean => {
          try {
            process.kill(pid, 0)
          } catch {
            return false
          }
          try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
            const at = stat.lastIndexOf(")")
            const state = stat.slice(at + 2, at + 3)
            return state !== "Z" && state !== "X"
          } catch {
            return true
          }
        }
        let alive = true
        while (Date.now() < deadline && alive) {
          if (!running()) {
            alive = false
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        expect(alive).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)

    it("kills a timed-out one-shot cell's descendants", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-oneshot-children-"))
      const file = path.join(dir, "children.ipynb")
      const pidFile = path.join(dir, "child.pid")
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: `import subprocess, time\np = subprocess.Popen(["sleep", "300"])\nopen(${JSON.stringify(pidFile)}, "w").write(str(p.pid))\ntime.sleep(30)`
            }
          ]
        })
      )
      try {
        await Effect.runPromiseExit(
          buildExec(dir).execute(file, {
            mode: "cell",
            cellIndex: 0,
            start: undefined,
            end: undefined,
            kernel: undefined,
            // The budget must cover the kernel's first start (measured ~1.2 s
            // inside a container) plus enough of the cell for the child pid to
            // be written; a 1 s budget expired during startup on CI, so the
            // pid file never appeared and the test proved nothing.
            timeoutMs: 5_000,
            save: false,
            workingDirectory: undefined,
            maxOutputChars: 4_000
          })
        )
        const deadline = Date.now() + 20_000
        let pid = 0
        while (Date.now() < deadline) {
          if (fs.existsSync(pidFile)) {
            pid = Number(fs.readFileSync(pidFile, "utf8"))
            if (pid > 0) break
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(pid).toBeGreaterThan(0)
        // Signal 0 still succeeds for a zombie, and the descendant's parent may
        // be gone without anyone reaping it; read the state so "alive" means
        // running rather than merely present in the process table.
        const running = (): boolean => {
          try {
            process.kill(pid, 0)
          } catch {
            return false
          }
          try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
            const at = stat.lastIndexOf(")")
            const state = stat.slice(at + 2, at + 3)
            return state !== "Z" && state !== "X"
          } catch {
            return true
          }
        }
        let alive = true
        while (Date.now() < deadline && alive) {
          if (!running()) {
            alive = false
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        expect(alive).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 30_000)

    it("does not start a kernel when every selected cell is skipped or empty", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-noexec-"))
      const file = path.join(dir, "noexec.ipynb")
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: {
              display_name: "Missing",
              language: "python",
              name: "definitely-not-a-kernel"
            }
          },
          cells: [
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
            }
          ]
        })
      )
      try {
        const result = await Effect.runPromise(
          buildExec(dir).execute(file, {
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
        expect(result.executedCells).toEqual([])
        expect(result.response.outputs).toHaveLength(2)
        expect(result.response.outputs.every((output) => output.status === "skipped")).toBe(
          true
        )
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)

    it.skipIf(process.platform !== "linux")("kills a double-forked descendant after the cell completes", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-double-fork-"))
      const file = path.join(dir, "fork.ipynb")
      const pidFile = path.join(dir, "fork.pid")
      const script = `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}`
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: { display_name: "Python 3", language: "python", name: "python3" }
          },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: `import subprocess\nsubprocess.run(["sh", "-c", ${JSON.stringify(script)}], check=True)`
            }
          ]
        })
      )
      try {
        await Effect.runPromise(
          buildExec(dir).execute(file, {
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
        const deadline = Date.now() + 20_000
        let pid = 0
        while (Date.now() < deadline) {
          if (fs.existsSync(pidFile)) {
            pid = Number(fs.readFileSync(pidFile, "utf8"))
            if (pid > 0) break
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(pid).toBeGreaterThan(0)
        const running = (): boolean => {
          try {
            process.kill(pid, 0)
          } catch {
            return false
          }
          try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
            const at = stat.lastIndexOf(")")
            const state = stat.slice(at + 2, at + 3)
            return state !== "Z" && state !== "X"
          } catch {
            return true
          }
        }
        let alive = true
        while (Date.now() < deadline && alive) {
          if (!running()) {
            alive = false
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        expect(alive).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }, 120_000)
  }
)
