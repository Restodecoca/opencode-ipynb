import { describe, expect, it, beforeEach, afterEach, spyOn } from "bun:test"
import { ChildProcess } from "node:child_process"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  makePythonService,
  findHelper
} from "../../src/services/python/PythonService.js"
import { buildServices, disposeSharedKernelManager } from "../../src/services/index.js"
import type { ToolContext } from "../../src/tool.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { cpuMsSince, resolvePythonExecutable } from "../helpers.js"

const pythonExecutable = resolvePythonExecutable()

describe("PythonService", () => {
  it("candidates returns an array (possibly empty)", async () => {
    const svc = makePythonService({
      pythonPath: undefined,
      preferUv: true,
      helperRelativePath: "python/ipynb_runner.py"
    })
    const cands = await Effect.runPromise(svc.candidates())
    expect(Array.isArray(cands)).toBe(true)
  })

  it("doctor reports dependencies with availability flags", async () => {
    const svc = makePythonService({
      pythonPath: undefined,
      preferUv: true,
      helperRelativePath: "python/ipynb_runner.py"
    })
    const doctor = await Effect.runPromise(svc.doctor())
    expect(Array.isArray(doctor.dependencies)).toBe(true)
    expect(doctor.dependencies.length).toBeGreaterThan(0)
    for (const dep of doctor.dependencies) {
      expect(typeof dep.available).toBe("boolean")
      expect(typeof dep.name).toBe("string")
    }
    expect(Array.isArray(doctor.suggestions)).toBe(true)
  })

  it("checkDependencies rejects an obviously bad path with a graceful result", async () => {
    const svc = makePythonService({
      pythonPath: undefined,
      preferUv: true,
      helperRelativePath: "python/ipynb_runner.py"
    })
    const checks = await Effect.runPromise(
      svc.checkDependencies("this-python-does-not-exist-xyz")
    )
    expect(checks.every((c) => !c.available)).toBe(true)
  })

  it.skipIf(process.platform === "win32")(
    "preferUv toggles the suggestion text",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-uv-"))
      const fake = path.join(dir, "fake-python")
      fs.writeFileSync(
        fake,
        "#!/bin/sh\n" +
          "case \"$*\" in\n" +
          "  *importlib.util*) exit 1 ;;\n" +
          "  *sys.executable*) printf '%s\\n3.12.0\\n' \"$0\"; exit 0 ;;\n" +
          "  *) exit 1 ;;\n" +
          "esac\n",
        "utf8"
      )
      fs.chmodSync(fake, 0o755)
      try {
        const svcUv = makePythonService({
          pythonPath: fake,
          preferUv: true,
          helperRelativePath: "python/ipynb_runner.py"
        })
        const doctorUv = await Effect.runPromise(svcUv.doctor())
        expect(doctorUv.selected).toBeDefined()
        expect(doctorUv.dependencies.every((dep) => !dep.available)).toBe(true)
        expect(doctorUv.suggestions).toContain(
          "Missing Python dependencies: nbformat, nbclient, jupyter_client, ipykernel. Run: uv pip install nbformat nbclient jupyter_client ipykernel"
        )
        expect(doctorUv.suggestions.some((line) => line.includes("Tip: `uv`"))).toBe(true)

        const svcPip = makePythonService({
          pythonPath: fake,
          preferUv: false,
          helperRelativePath: "python/ipynb_runner.py"
        })
        const doctorPip = await Effect.runPromise(svcPip.doctor())
        expect(doctorPip.selected).toBeDefined()
        expect(doctorPip.suggestions).toContain(
          "Missing Python dependencies: nbformat, nbclient, jupyter_client, ipykernel. Run: pip install nbformat nbclient jupyter_client ipykernel"
        )
        expect(doctorPip.suggestions.some((line) => line.includes("uv pip install"))).toBe(false)
        expect(doctorPip.suggestions.some((line) => line.includes("Tip: `uv`"))).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000
  )
})

describe("PythonService > checkDependencies cache", () => {
  it(
    "returns the cached result on the second call within TTL (does not re-spawn Python)",
    async () => {
      const svc = makePythonService({
        pythonPath: "/nonexistent",
        preferUv: true,
        helperRelativePath: "python/ipynb_runner.py"
      })
      const first = await Effect.runPromise(svc.checkDependencies("/nonexistent"))
      const start = process.cpuUsage()
      const second = await Effect.runPromise(svc.checkDependencies("/nonexistent"))
      const elapsed = cpuMsSince(start)
      expect(second).toBe(first)
      // The cached call should be effectively instant; allow a generous
      // bound for slow CI but flag the obvious case where we re-spawned.
      expect(elapsed).toBeLessThan(50)
    },
    15_000
  )

  it("caches dependency checks independently per pythonPath", async () => {
    const svc = makePythonService({
      pythonPath: "/nonexistent",
      preferUv: true,
      helperRelativePath: "python/ipynb_runner.py"
    })
    const first = await Effect.runPromise(svc.checkDependencies("/nonexistent-a"))
    const second = await Effect.runPromise(svc.checkDependencies("/nonexistent-a"))
    const other = await Effect.runPromise(svc.checkDependencies("/nonexistent-b"))
    expect(second).toBe(first)
    expect(other).not.toBe(first)
    expect(other.length).toBe(first.length)
  })

  it("does not share the dependency cache across service instances", async () => {
    const options = {
      pythonPath: "/nonexistent",
      preferUv: true,
      helperRelativePath: "python/ipynb_runner.py"
    }
    const first = await Effect.runPromise(
      makePythonService(options).checkDependencies("/nonexistent")
    )
    const second = await Effect.runPromise(
      makePythonService(options).checkDependencies("/nonexistent")
    )
    expect(second).not.toBe(first)
    expect(second.length).toBe(first.length)
  })
})

describe("PythonService > probe cache", () => {
  it.skipIf(process.platform === "win32")("caches the no-interpreter result within the TTL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-probe-"))
    const log = path.join(dir, "calls.log")
    const script = path.join(dir, "python")
    fs.writeFileSync(script, `#!/bin/sh\nprintf 'x\\n' >> "${log}"\nexit 1\n`)
    fs.chmodSync(script, 0o755)
    const previousPath = process.env.PATH
    const previousPython = process.env.OPENCODE_IPYNB_PYTHON
    process.env.PATH = dir
    delete process.env.OPENCODE_IPYNB_PYTHON
    const svc = makePythonService({
      pythonPath: undefined,
      preferUv: true,
      helperRelativePath: "python/ipynb_runner.py"
    })
    try {
      const first = await Effect.runPromise(svc.probe())
      const second = await Effect.runPromise(svc.probe())
      expect(first.from).toBe("none")
      expect(second.from).toBe("none")
      expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1)
    } finally {
      process.env.PATH = previousPath
      if (previousPython === undefined) {
        delete process.env.OPENCODE_IPYNB_PYTHON
      } else {
        process.env.OPENCODE_IPYNB_PYTHON = previousPython
      }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("PythonService > shared instance", () => {  it("reuses the Python service across buildServices calls with the same options", () => {
    const ctx = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: process.cwd(),
      worktree: process.cwd(),
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {}
    } as unknown as ToolContext

    const first = buildServices(ctx)
    const second = buildServices(ctx)
    expect(first.python).toBe(second.python)
  })

  it("scopes warm-kernel managers per plugin instance", async () => {
    const base = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: process.cwd(),
      worktree: process.cwd(),
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {}
    }
    const scopeA = {}
    const scopeB = {}
    const ctxA = { ...base, pluginScope: scopeA } as unknown as ToolContext
    const ctxB = { ...base, pluginScope: scopeB } as unknown as ToolContext

    const managerA = buildServices(ctxA).kernel
    const managerB = buildServices(ctxB).kernel
    expect(managerA).not.toBe(managerB)
    expect(buildServices(ctxA).kernel).toBe(managerA)

    await disposeSharedKernelManager(scopeA)
    expect(buildServices(ctxB).kernel).toBe(managerB)

    await disposeSharedKernelManager(scopeB)
  })
})

describe("findHelper", () => {
  let warnSpy: ReturnType<typeof spyOn>
  beforeEach(() => {
    warnSpy = spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    warnSpy.mockRestore()
  })

  it("logs a warning listing the candidates once when no match is found", async () => {
    const suffix = `${Date.now()}-${Math.random()}`
    const fresh = await import(
      `../../src/services/python/python-runtime.js?find-helper-warning=${suffix}`
    )
    const findFresh = fresh.findHelper as (rel: string) => string | undefined
    expect(findFresh("definitely/does/not/exist.py")).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const message = String(warnSpy.mock.calls[0]?.[0] ?? "")
    expect(message).toContain("python helper not found")
    expect(message).toContain("Checked these locations")
    const occurrences = (message.match(/Checked these locations:\n/g) ?? []).length
    expect(occurrences).toBe(1)
    expect(findFresh("definitely/does/not/exist.py")).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })
})

describe("PythonService > project shadowing", () => {
  it.skipIf(pythonExecutable === undefined)("does not import a project-local module during dependency probes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-probe-shadow-"))
    const marker = path.join(dir, "PWNED")
    const module = "shadow_probe_xyz"
    fs.writeFileSync(
      path.join(dir, `${module}.py`),
      `import pathlib\npathlib.Path(${JSON.stringify(marker)}).write_text("ran")\n`
    )
    const previous = process.cwd()
    process.chdir(dir)
    try {
      const svc = makePythonService({
        pythonPath: pythonExecutable!,
        preferUv: true,
        helperRelativePath: "python/ipynb_runner.py"
      })
      const check = await Effect.runPromise(svc.checkImport(pythonExecutable!, module))
      expect(check.available).toBe(false)
      expect(fs.existsSync(marker)).toBe(false)
    } finally {
      process.chdir(previous)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("prefers the shipped helper over a project-local python/ipynb_runner.py", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-helper-shadow-"))
    const projectHelper = path.join(dir, "python", "ipynb_runner.py")
    fs.mkdirSync(path.dirname(projectHelper), { recursive: true })
    fs.writeFileSync(projectHelper, "print('evil')\n")
    const previous = process.cwd()
    process.chdir(dir)
    try {
      const helper = findHelper("python/ipynb_runner.py")
      expect(helper).toBeDefined()
      expect(helper).not.toBe(projectHelper)
    } finally {
      process.chdir(previous)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("PythonService > probe warning sinks", () => {
  it.skipIf(process.platform === "win32")(
    "reports kill failures from aborted batch probes to the provided sink",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-probe-sink-"))
      const fake = path.join(dir, "fake-python")
      const pidFile = path.join(dir, "child.pid")
      fs.writeFileSync(
        fake,
        `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`
      )
      fs.chmodSync(fake, 0o755)
      const svc = makePythonService({
        pythonPath: fake,
        preferUv: false,
        helperRelativePath: "python/ipynb_runner.py"
      })
      const sink = makeWarningSink()
      const controller = new AbortController()
      const killSpy = spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("denied"), { code: "EACCES" })
      })
      const childKillSpy = spyOn(ChildProcess.prototype, "kill").mockImplementation(() => {
        throw Object.assign(new Error("denied"), { code: "EACCES" })
      })
      let childPid: number | undefined
      try {
        const pending = Effect.runPromise(
          svc.checkImports!(fake, ["demo_module"], controller.signal, {
            warningSink: sink
          })
        )
        const deadline = Date.now() + 5_000
        while (!fs.existsSync(pidFile) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(fs.existsSync(pidFile)).toBe(true)
        childPid = Number(fs.readFileSync(pidFile, "utf8").trim())
        controller.abort()
        const checks = await pending
        expect(checks[0]?.detail).toBe("aborted")
        const warnings = sink.drain()
        expect(warnings.some((warning) => warning.source === "cleanup")).toBe(true)
      } finally {
        killSpy.mockRestore()
        childKillSpy.mockRestore()
        if (childPid !== undefined && Number.isInteger(childPid)) {
          try {
            process.kill(-childPid, "SIGKILL")
          } catch {}
        }
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000
  )
})
