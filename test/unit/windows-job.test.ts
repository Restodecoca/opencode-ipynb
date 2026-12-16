import { describe, expect, it, spyOn } from "bun:test"
import { EventEmitter } from "node:events"
import { spawn, type ChildProcess } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { nativeFileSystem } from "../../src/utils/fs/native-fs-addon.js"
import * as addonModule from "../../src/utils/fs/native-fs-addon.js"
import * as windowsModule from "../../src/utils/process/windows.js"
import * as windowsJobModule from "../../src/utils/process/windows-job.js"
import {
  attachWindowsJob,
  discardWindowsJob,
  prepareWindowsJob,
  terminateWindowsJob,
  windowsJobEnvironment,
  WINDOWS_JOB_NAME_ENV,
  type WindowsJobAddon
} from "../../src/utils/process/windows-job.js"
import { killProcessTree } from "../../src/utils/process/process-tree.js"
import { spawnKernelProcess } from "../../src/services/kernel/kernel-process.js"
import { runPython } from "../../src/services/execution/execution-one-shot.js"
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

interface FakeAddonFailures {
  readonly create?: unknown
  readonly terminate?: unknown
  readonly close?: unknown
  readonly closeAttempts?: ReadonlyArray<unknown>
}

const makeAddon = (failures: FakeAddonFailures = {}) => {
  const calls: Array<Array<unknown>> = []
  let closeCall = 0
  const addon: WindowsJobAddon = {
    createJobObject: (name?: string) => {
      calls.push(["create", name])
      if (failures.create !== undefined) throw failures.create
      return 10n
    },
    terminateJobObject: (...args) => {
      calls.push(["terminate", ...args])
      if (failures.terminate !== undefined) throw failures.terminate
    },
    closeJobObject: (job) => {
      calls.push(["close", job])
      if (failures.closeAttempts !== undefined) {
        const failure = failures.closeAttempts[closeCall]
        closeCall += 1
        if (failure !== undefined) throw failure
        return
      }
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
      const warnings: unknown[] = []
      const job = prepareWindowsJob({
        platform: "linux",
        notify: (error) => warnings.push(error)
      })
      expect(job).toBeUndefined()
      expect(spy).not.toHaveBeenCalled()
      expect(windowsJobEnvironment(job)).toEqual({})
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
      const warnings: unknown[] = []
      const job = prepareWindowsJob({
        platform: "win32",
        notify: (error) => warnings.push(error)
      })
      expect(job).toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect((warnings[0] as Error).message).toContain("loading the native addon")
      expect((warnings[0] as Error).message).toContain("addon missing")
    } finally {
      spy.mockRestore()
    }
  })

  it("reports job creation failure", () => {
    const { addon, calls } = makeAddon({ create: new Error("create failed") })
    const warnings: unknown[] = []
    const job = prepareWindowsJob({
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    expect(job).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.[0]).toBe("create")
    expect(typeof calls[0]?.[1]).toBe("string")
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain("creating a Windows job object")
    expect((warnings[0] as Error).message).toContain("create failed")
  })

  it("creates uniquely named jobs and exposes the environment variable", () => {
    const { addon, calls } = makeAddon()
    const first = prepareWindowsJob({ platform: "win32", addon })
    const second = prepareWindowsJob({ platform: "win32", addon })
    expect(first?.handle).toBe(10n)
    expect(first?.name).toMatch(/^Local\\opencode-ipynb-\d+-/)
    expect(second?.name).not.toBe(first?.name)
    expect(calls.map((call) => call[0])).toEqual(["create", "create"])
    expect(windowsJobEnvironment(first)).toEqual({
      [WINDOWS_JOB_NAME_ENV]: first!.name
    })
    expect(windowsJobEnvironment(undefined)).toEqual({})
  })

  it("terminates and closes the job once on child exit", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon()
    const warnings: unknown[] = []
    const job = prepareWindowsJob({
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    attachWindowsJob(asChild(proc), job)
    expect((proc.ipynbWindowsJob as { handle?: unknown }).handle).toBe(10n)
    proc.emit("exit", 0, null)
    expect(calls.map((call) => call[0])).toEqual(["create", "terminate", "close"])
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toHaveLength(3)
    expect(warnings).toEqual([])
  })

  it("terminates and closes the job on child process error", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon()
    const job = prepareWindowsJob({ platform: "win32", addon })
    attachWindowsJob(asChild(proc), job)
    proc.emit("error", new Error("spawn failed"))
    expect(calls.map((call) => call[0])).toEqual(["create", "terminate", "close"])
  })

  it("ignores undefined jobs and duplicate attachment", () => {
    const proc = makeProc(4321)
    attachWindowsJob(asChild(proc), undefined)
    expect(proc.eventNames()).toEqual([])
    const { addon, calls } = makeAddon()
    const job = prepareWindowsJob({ platform: "win32", addon })
    attachWindowsJob(asChild(proc), job)
    attachWindowsJob(asChild(proc), job)
    expect(proc.listenerCount("exit")).toBe(1)
    expect(proc.listenerCount("error")).toBe(1)
    expect(calls.map((call) => call[0])).toEqual(["create"])
  })

  it("discards a job when spawn fails before attachment", () => {
    const { addon, calls } = makeAddon()
    const warnings: unknown[] = []
    const job = prepareWindowsJob({
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    discardWindowsJob(job)
    expect(calls.map((call) => call[0])).toEqual(["create", "terminate", "close"])
    discardWindowsJob(job)
    discardWindowsJob(undefined)
    expect(calls).toHaveLength(3)
    expect(warnings).toEqual([])
  })

  it("retries an unsuccessful close during discard", () => {
    const { addon, calls } = makeAddon({
      closeAttempts: [new Error("close failed"), undefined]
    })
    const warnings: unknown[] = []
    const job = prepareWindowsJob({
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    discardWindowsJob(job)
    expect(calls.map((call) => call[0])).toEqual([
      "create",
      "terminate",
      "close",
      "close"
    ])
    expect(warnings).toHaveLength(1)
  })

  it("closes the job even when termination fails and reports it", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon({
      terminate: new Error("terminate failed")
    })
    const warnings: unknown[] = []
    const job = prepareWindowsJob({
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    attachWindowsJob(asChild(proc), job)
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls.map((call) => call[0])).toEqual(["create", "terminate", "close"])
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain(
      "terminating the Windows job object"
    )
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toHaveLength(3)
  })

  it("retries an unsuccessful job close without retrying a successful terminate", () => {
    const proc = makeProc(4321)
    const { addon, calls } = makeAddon({
      closeAttempts: [new Error("close failed"), undefined]
    })
    const warnings: unknown[] = []
    const job = prepareWindowsJob({
      platform: "win32",
      addon,
      notify: (error) => warnings.push(error)
    })
    attachWindowsJob(asChild(proc), job)
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls.map((call) => call[0])).toEqual([
      "create",
      "terminate",
      "close",
      "close"
    ])
    expect(warnings).toHaveLength(1)
    expect((warnings[0] as Error).message).toContain("closing the Windows job object")
    terminateWindowsJob(asChild(proc), (error) => warnings.push(error))
    expect(calls).toHaveLength(4)
    expect(warnings).toHaveLength(1)
  })

  it("terminates the job and still kills explicit helper and kernel pids", () => {
    const proc = makeProc(100)
    const { addon, calls } = makeAddon()
    const job = prepareWindowsJob({ platform: "win32", addon })
    attachWindowsJob(asChild(proc), job)
    const killSpy = spyOn(windowsModule, "killWindowsTree").mockImplementation(() => {})
    try {
      const warnings: unknown[] = []
      killProcessTree(asChild(proc), "SIGKILL", 200, (error) => warnings.push(error), "win32")
      expect(calls.map((call) => call[0])).toEqual(["create", "terminate", "close"])
      expect(killSpy.mock.calls.map((call) => call[0])).toEqual([200, 100])
      killProcessTree(asChild(proc), "SIGKILL", 200, (error) => warnings.push(error), "win32")
      expect(calls).toHaveLength(3)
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
        () => addon.createJobObject("Local\\test"),
        () => addon.openJobObject("Local\\test"),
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
    let prepared = 0
    const spy = spyOn(windowsJobModule, "prepareWindowsJob").mockImplementation(
      (options) => {
        prepared += 1
        options?.notify?.(new Error("job create failed"))
        return undefined
      }
    )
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
      expect(prepared).toBe(1)
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.source).toBe("cleanup")
      expect(warnings[0]?.message).toContain("job create failed")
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
    let prepared = 0
    const spy = spyOn(windowsJobModule, "prepareWindowsJob").mockImplementation(
      (options) => {
        prepared += 1
        options?.notify?.(new Error("job create failed"))
        return undefined
      }
    )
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
      expect(prepared).toBe(1)
      state.readyPromise.catch(() => {})
      const warning = warnings.find((item) => item.message.includes("job create failed"))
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
    "terminates an attached child and its descendant through the named job object",
    async () => {
      const addonPath = path.resolve(
        "native",
        "build",
        "win32-x64",
        "opencode_ipynb_native.node"
      )
      const script = [
        'const { spawn } = require("node:child_process");',
        'const readline = require("node:readline");',
        "const addon = require(process.env.OPENCODE_IPYNB_TEST_ADDON);",
        "const job = addon.openJobObject(process.env.OPENCODE_IPYNB_WINDOWS_JOB_NAME);",
        "addon.assignProcessToJobObject(job, process.pid);",
        "addon.closeJobObject(job);",
        "const rl = readline.createInterface({ input: process.stdin });",
        'rl.once("line", () => {',
        '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        '  process.stdout.write(String(child.pid) + "\\n");',
        "  setInterval(() => {}, 1000);",
        "});"
      ].join("")
      const warnings: unknown[] = []
      const job = prepareWindowsJob({ notify: (error) => warnings.push(error) })
      expect(job).toBeDefined()
      const child = spawn(process.execPath, ["-e", script], {
        env: {
          ...process.env,
          ...windowsJobEnvironment(job),
          OPENCODE_IPYNB_TEST_ADDON: addonPath
        },
        stdio: ["pipe", "pipe", "ignore"]
      })
      attachWindowsJob(child, job)
      const helperPid = child.pid ?? 0
      try {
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
