import { describe, expect, it, spyOn } from "bun:test"
import { EventEmitter } from "node:events"
import { spawn, type ChildProcess } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { nativeFileSystem } from "../../src/utils/native-fs-addon.js"
import * as addonModule from "../../src/utils/native-fs-addon.js"
import * as windowsModule from "../../src/utils/windows.js"
import * as windowsJobModule from "../../src/utils/windows-job.js"
import {
  containWindowsChildProcess,
  terminateWindowsJob,
  type WindowsJobAddon
} from "../../src/utils/windows-job.js"
import { killProcessTree } from "../../src/utils/process-tree.js"
import { spawnKernelProcess } from "../../src/services/kernel-process.js"
import { runPython } from "../../src/services/execution-one-shot.js"
import { makeWarningSink, type Warning } from "../../src/utils/warnings.js"

interface FakeProc extends EventEmitter {
  pid?: number
  ipynbWindowsJob?: unknown
}

const makeProc = (pid: number | undefined): FakeProc => {
  const proc = new EventEmitter() as FakeProc
  if (pid !== undefined) proc.pid = pid
  return proc
}

const asChild = (proc: FakeProc): ChildProcess => proc as unknown as ChildProcess

interface FakeAddonFailure {
  readonly create?: unknown
  readonly assign?: unknown
  readonly terminate?: unknown
  readonly close?: unknown
}

const makeAddon = (failures: FakeAddonFailure = {}) => {
  const calls: Array<Array<unknown>> = []
  const addon: WindowsJobAddon = {
    createJobObject: () => {
      calls.push(["create"])
      if (failures.create !== undefined) throw failures.create
      return 10n
    },
    assignProcessToJobObject: (job, pid) => {
      calls.push(["assign", job, pid])
      if (failures.assign !== undefined) throw failures.assign
    },
    terminateJobObject: (...args) => {
      calls.push(["terminate", ...args])
      if (failures.terminate !== undefined) throw failures.terminate
    },
    closeJobObject: (job) => {
      calls.push(["close", job])
      if (failures.close !== undefined) throw failures.close
    }
  }
  return { addon, calls }
}

describe("Windows parent-owned job containment", () => {
  it("skips non-Windows platforms without loading the native addon", () => {
    const spy = spyOn(addonModule, "nativeFileSystem").mockImplementation(() => {
      throw new Error("must not be loaded")
    })
    try {
      const proc = makeProc(1234)
      const warnings: unknown[] = []
      containWindowsChildProcess(asChild(proc), {
        platform: "linux",
        notify: (error) => warnings.push(error)
      })
      expect(spy).not.toHaveBeenCalled()
      expect(proc.ipynbWindowsJob).toBeUndefined()
      expect(proc.eventNames()).toEqual([])
      expect(warnings).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it("reports a missing native addon on Windows and stays safe", () => {
    const spy = spyOn(addonModule, "nativeFileSystem").mockImplementation(() => {
      throw new Error("addon missing")
    })
    try {
      const proc = makeProc(1234)
      const warnings: unknown[] = []
      containWindowsChildProcess(asChild(proc), {
        platform: "win32",
        notify: (error) => warnings.push(error)
      })
      expect(proc.ipynbWindowsJob).toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect((warnings[0] as Error).message).toContain("loading the native addon")
      expect((warnings[0] as Error).message).toContain("addon missing")
    } finally {
      spy.mockRestore()
    }
  })

  it("creates a job, assigns the child pid, and terminates plus closes once on exit", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon()
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321]
    ])
    expect((proc.ipynbWindowsJob as { handle?: unknown }).handle).toBe(10n)
    proc.emit("exit", 0, null)
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321],
      ["terminate", 10n],
      ["close", 10n]
    ])
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toHaveLength(4)
    expect(warnings).toEqual([])
  })

  it("terminates and closes the job on child process error", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon()
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    proc.emit("error", new Error("spawn failed"))
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321],
      ["terminate", 10n],
      ["close", 10n]
    ])
    expect(warnings).toEqual([])
  })

  it("reports a missing child pid on Windows", () => {
    const proc = makeProc(undefined)
    const { addon, calls } = makeAddon()
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    expect(calls).toEqual([])
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain("has no pid")
  })

  it("closes the job handle and reports when assignment fails", () => {
    const proc = makeProc(4321)
    const failure = Object.assign(new Error("denied"), { code: "EACCES" })
    const { addon, calls } = makeAddon({ assign: failure })
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321],
      ["close", 10n]
    ])
    expect(proc.ipynbWindowsJob).toBeUndefined()
    expect(warnings).toHaveLength(1)
    const reported = warnings[0] as Error & { code?: string }
    expect(reported.message).toContain("assigning the helper process")
    expect(reported.message).toContain("denied")
    expect(reported.code).toBe("EACCES")
    proc.emit("exit", 0, null)
    expect(calls).toHaveLength(3)
  })

  it("reports an assignment close failure as well as the assignment failure", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon({
      assign: new Error("denied"),
      close: new Error("close failed")
    })
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321],
      ["close", 10n]
    ])
    expect(warnings).toHaveLength(2)
    expect((warnings[1] as Error).message).toContain("closing the failed Windows job object")
    expect((warnings[1] as Error).message).toContain("close failed")
  })

  it("reports job creation failure without assigning or closing", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon({ create: new Error("create failed") })
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    expect(calls).toEqual([["create"]])
    expect(proc.ipynbWindowsJob).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain("creating a Windows job object")
    expect((warnings[0] as Error).message).toContain("create failed")
  })

  it("closes the job even when termination fails and reports it", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon({
      terminate: new Error("terminate failed")
    })
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321],
      ["terminate", 10n],
      ["close", 10n]
    ])
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain("terminating the Windows job object")
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toHaveLength(4)
  })

  it("reports close failure without double closing", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon({ close: new Error("close failed") })
    const warnings: unknown[] = []
    containWindowsChildProcess(asChild(proc), {
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toEqual([
      ["create"],
      ["assign", 10n, 4321],
      ["terminate", 10n],
      ["close", 10n]
    ])
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain("closing the Windows job object")
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toHaveLength(4)
  })

  it("terminates the job and still kills explicit helper and kernel pids", () => {
    const proc = makeProc(100)
    const { addon, calls } = makeAddon()
    containWindowsChildProcess(asChild(proc), { platform: "win32", addon })
    const killSpy = spyOn(windowsModule, "killWindowsTree").mockImplementation(() => {})
    try {
      const warnings: unknown[] = []
      killProcessTree(asChild(proc), "SIGKILL", 200, (error) => warnings.push(error), "win32")
      expect(calls).toEqual([
        ["create"],
        ["assign", 10n, 100],
        ["terminate", 10n],
        ["close", 10n]
      ])
      expect(killSpy.mock.calls.map((call) => call[0])).toEqual([200, 100])
      killProcessTree(asChild(proc), "SIGKILL", 200, (error) => warnings.push(error), "win32")
      expect(calls).toHaveLength(4)
      expect(killSpy.mock.calls.map((call) => call[0])).toEqual([200, 100, 200, 100])
      expect(warnings).toEqual([])
    } finally {
      killSpy.mockRestore()
    }
  })

  it("kills explicit pids on Windows when no job is attached", () => {
    const proc = makeProc(100)
    const killSpy = spyOn(windowsModule, "killWindowsTree").mockImplementation(() => {})
    try {
      killProcessTree(asChild(proc), "SIGKILL", 200, undefined, "win32")
      expect(killSpy.mock.calls.map((call) => call[0])).toEqual([200, 100])
    } finally {
      killSpy.mockRestore()
    }
  })

  it.skipIf(process.platform === "win32")(
    "exposes native job controls as ENOSYS stubs on non-Windows",
    () => {
      const addon = nativeFileSystem()
      const calls: Array<() => unknown> = [
        () => addon.createJobObject(),
        () => addon.assignProcessToJobObject(1n, 123),
        () => addon.terminateJobObject(1n),
        () => addon.closeJobObject(1n)
      ]
      for (const call of calls) {
        let caught: unknown
        try {
          call()
        } catch (error) {
          caught = error
        }
        expect((caught as NodeJS.ErrnoException | undefined)?.code).toBe("ENOSYS")
      }
    }
  )
})


describe("Windows job call-site reporting", () => {
  it("reports one-shot job containment failures to the warning sink", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-winjob-oneshot-"))
    const script = path.join(dir, "helper.js")
    fs.writeFileSync(
      script,
      `process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write(JSON.stringify({ success: true, executedCells: [0], durationMs: 1, outputs: [] })); });\n`
    )
    const seen: number[] = []
    const spy = spyOn(
      windowsJobModule,
      "containWindowsChildProcess"
    ).mockImplementation((proc, options) => {
      seen.push(proc.pid ?? -1)
      options?.notify?.(new Error("job assign failed"))
    })
    const sink = makeWarningSink()
    try {
      const response = await Effect.runPromise(
        runPython(
          process.execPath,
          script,
          {
            filePath: path.join(dir, "n.ipynb"),
            mode: "all",
            timeoutMs: 5_000,
            save: false,
            maxOutputChars: 2_000
          },
          dir,
          5_000,
          undefined,
          sink
        )
      )
      expect(response.success).toBe(true)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBeGreaterThan(0)
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.source).toBe("cleanup")
      expect(warnings[0]?.message).toContain("job assign failed")
      expect(warnings[0]?.detail).toContain(
        "isolating the python runner in a Windows job object"
      )
    } finally {
      spy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("records kernel spawn job containment failures through the state recorder", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-winjob-kernel-"))
    const script = path.join(dir, "helper.js")
    fs.writeFileSync(script, "setInterval(() => {}, 1000);\n")
    const seen: number[] = []
    const spy = spyOn(
      windowsJobModule,
      "containWindowsChildProcess"
    ).mockImplementation((proc, options) => {
      seen.push(proc.pid ?? -1)
      options?.notify?.(new Error("job assign failed"))
    })
    const warnings: Warning[] = []
    try {
      const state = await spawnKernelProcess(
        {
          workingDirectory: dir,
          record: (_state, warning) => warnings.push(warning),
          forgetIfCurrent: () => {}
        },
        path.join(dir, "n.ipynb"),
        { pythonPath: process.execPath, helperPath: script },
        undefined
      )
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(state.proc.pid)
      state.readyPromise.catch(() => {})
      const warning = warnings.find((item) => item.message.includes("job assign failed"))
      expect(warning?.source).toBe("cleanup")
      expect(warning?.detail).toContain(
        "containing the kernel helper in a Windows job object"
      )
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000)
        timer.unref?.()
        state.proc.once("close", () => {
          clearTimeout(timer)
          resolve()
        })
        killProcessTree(state.proc, "SIGKILL", state.kernelPid, () => {})
      })
    } finally {
      spy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

const waitUntil = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return predicate()
}

const processAlive = (pid: number): boolean => {
  if (pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    void error
    return false
  }
}

describe("Windows job integration", () => {
  it.skipIf(process.platform !== "win32")(
    "terminates an assigned child and its descendant through the job object",
    async () => {
      const script = [
        'const { spawn } = require("node:child_process");',
        'const readline = require("node:readline");',
        "const rl = readline.createInterface({ input: process.stdin });",
        'rl.once("line", () => {',
        '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        '  process.stdout.write(String(child.pid) + "\\n");',
        "  setInterval(() => {}, 1000);",
        "});"
      ].join("")
      const child = spawn(process.execPath, ["-e", script], {
        stdio: ["pipe", "pipe", "ignore"]
      })
      const helperPid = child.pid ?? 0
      const warnings: unknown[] = []
      try {
        containWindowsChildProcess(child, {
          notify: (error) => warnings.push(error)
        })
        const descendantPid = await new Promise<number>((resolve, reject) => {
          let buffered = ""
          const timer = setTimeout(() => reject(new Error("descendant pid timeout")), 10_000)
          child.stdout.on("data", (chunk: Buffer) => {
            buffered += chunk.toString("utf8")
            const newline = buffered.indexOf("\n")
            if (newline < 0) return
            clearTimeout(timer)
            resolve(Number(buffered.slice(0, newline).trim()))
          })
          child.once("error", (error) => {
            clearTimeout(timer)
            reject(error)
          })
          child.stdin.write("go\n")
        })
        expect(descendantPid).toBeGreaterThan(0)
        expect(warnings).toEqual([])
        terminateWindowsJob(child, (error) => warnings.push(error))
        expect(warnings).toEqual([])
        expect(await waitUntil(() => !processAlive(helperPid), 5_000)).toBe(true)
        expect(await waitUntil(() => !processAlive(descendantPid), 5_000)).toBe(true)
      } finally {
        terminateWindowsJob(child, (error) => warnings.push(error))
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL")
          } catch (error) {
            void error
          }
        }
      }
    },
    20_000
  )
})
