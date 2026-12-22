import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { promises as fsp } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"

const waitFor = async (predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

const fixture = (source: (dir: string) => string): { dir: string; file: string; helper: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-regression-"))
  const file = path.join(dir, "n.ipynb")
  const helper = path.join(dir, "helper.mjs")
  fs.writeFileSync(file, "{}\n")
  fs.writeFileSync(helper, source(dir))
  return { dir, file, helper }
}

const managerFor = (dir: string, helper: string) =>
  makeKernelManager({
    pythonPath: process.execPath,
    helperPath: helper,
    workingDirectory: dir,
    defaultTimeoutMs: 10_000
  })

const request = (filePath: string, timeoutMs = 10_000) => ({
  filePath,
  mode: "all" as const,
  timeoutMs,
  save: false,
  maxOutputChars: 2_000
})

const responsiveHelper = (dir: string): string => `
const fs = require("node:fs")
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
let buffer = ""
out({ ready: true, pid: process.pid, kernelPid: process.pid })
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line)
    if (req.mode === "shutdown") process.exit(0)
    fs.writeFileSync(${JSON.stringify(path.join(dir, "seen-"))} + req.id, String(req.id))
    out({ id: req.id, nonce: req.nonce, success: true, executedCells: [], durationMs: 1, outputs: [] })
  }
})
`

describe("warm kernel request lifecycle regressions", () => {
  it("does not let an aborted request's delayed cleanup kill a newer request", async () => {
    const { dir, file, helper } = fixture((directory) => responsiveHelper(directory).replace(
      '    out({ id: req.id, nonce: req.nonce, success: true, executedCells: [], durationMs: 1, outputs: [] })',
      '    if (req.id !== 1) setTimeout(() => out({ id: req.id, nonce: req.nonce, success: true, executedCells: [], durationMs: 1, outputs: [] }), 150)'
    ))
    const manager = managerFor(dir, helper)
    const controller = new AbortController()
    const originalRealpath = fsp.realpath
    let releaseCleanup!: () => void
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    let gateNextRealpath = false
    const realpathSpy = spyOn(fsp, "realpath").mockImplementation((async (...args: unknown[]) => {
      if (gateNextRealpath) {
        gateNextRealpath = false
        await cleanupGate
      }
      return Reflect.apply(originalRealpath, fsp, args)
    }) as unknown as typeof fsp.realpath)
    try {
      const first = Effect.runPromiseExit(
        manager.execute(file, request(file), undefined, { signal: controller.signal })
      )
      expect(await waitFor(() => fs.existsSync(path.join(dir, "seen-1")))).toBe(true)
      gateNextRealpath = true
      controller.abort()
      expect((await first)._tag).toBe("Failure")
      expect(gateNextRealpath).toBe(false)
      if (gateNextRealpath) {
        gateNextRealpath = false
        releaseCleanup()
      }

      const second = Effect.runPromise(manager.execute(file, request(file)))
      expect(await waitFor(() => fs.existsSync(path.join(dir, "seen-2")))).toBe(true)
      releaseCleanup()
      const response = await second
      expect(response.success).toBe(true)
      expect(manager.isRunning(file)).toBe(true)
    } finally {
      releaseCleanup()
      realpathSpy.mockRestore()
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("stops a kernel aborted while it is still becoming ready", async () => {
    const { dir, file, helper } = fixture((directory) => `
require("node:fs").writeFileSync(${JSON.stringify(path.join(directory, "helper.pid"))}, String(process.pid))
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, kernelPid: process.pid }) + "\\n")
}, 5_000)
`)
    const manager = managerFor(dir, helper)
    const controller = new AbortController()
    try {
      const pending = Effect.runPromiseExit(
        manager.execute(file, request(file), undefined, { signal: controller.signal })
      )
      expect(
        await waitFor(() => fs.existsSync(path.join(dir, "helper.pid")), 5_000)
      ).toBe(true)
      controller.abort()
      expect((await pending)._tag).toBe("Failure")
      expect(await waitFor(() => !manager.isRunning(file), 15_000)).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      const pid = Number(fs.readFileSync(path.join(dir, "helper.pid"), "utf8"))
      expect(
        await waitFor(() => {
          try {
            process.kill(pid, 0)
            return false
          } catch {
            return true
          }
        }, 5_000)
      ).toBe(true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("releases in-flight accounting when serializing the request fails", async () => {
    const { dir, file, helper } = fixture((directory) => responsiveHelper(directory).replace(
      '    out({ id: req.id, nonce: req.nonce, success: true, executedCells: [], durationMs: 1, outputs: [] })',
      '    if (req.id === 1) out({ id: req.id, nonce: req.nonce, success: true, executedCells: [], durationMs: 1, outputs: [] })\n' +
      '    fs.writeFileSync(' + JSON.stringify(path.join(directory, "slow-seen")) + ', String(req.id))'
    ))
    const manager = managerFor(dir, helper)
    try {
      await Effect.runPromise(manager.execute(file, request(file)))
      const malformed = await Effect.runPromiseExit(
        manager.execute(file, {
          ...request(file),
          kernelEnv: { invalid: 1n } as unknown as Record<string, string>
        })
      )
      expect(malformed._tag).toBe("Failure")
      expect(manager.isRunning(file)).toBe(true)
      expect(manager.list()).toHaveLength(1)

      const controller = new AbortController()
      const slow = Effect.runPromiseExit(
        manager.execute(file, request(file), undefined, { signal: controller.signal })
      )
      expect(await waitFor(() => fs.existsSync(path.join(dir, "slow-seen")))).toBe(true)
      controller.abort()
      expect((await slow)._tag).toBe("Failure")
      expect(await waitFor(() => !manager.isRunning(file))).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("decrements in-flight accounting exactly once for a completed response", async () => {
    const { dir, file, helper } = fixture(responsiveHelper)
    const manager = managerFor(dir, helper)
    const originalMax = Math.max
    const accounting: number[][] = []
    const maxSpy = spyOn(Math, "max").mockImplementation(((...values: number[]) => {
      // Count zero-floor decrements, not unrelated clamps such as stderr buffering.
      if (values[0] === 0) accounting.push(values)
      return Reflect.apply(originalMax, Math, values)
    }) as typeof Math.max)
    try {
      await Effect.runPromise(manager.execute(file, request(file)))
      expect(accounting).toEqual([[0, 0], [0, 0]])
    } finally {
      maxSpy.mockRestore()
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("clears the request timer after a successful response", async () => {
    const { dir, file, helper } = fixture(responsiveHelper)
    const manager = managerFor(dir, helper)
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const longTimers = new Map<ReturnType<typeof setTimeout>, () => void>()
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay !== undefined && delay >= 5_000 && delay <= 8_000) {
        const handle = { unref: () => {} } as unknown as ReturnType<typeof setTimeout>
        longTimers.set(handle, () => Reflect.apply(callback, undefined, args))
        return handle
      }
      return Reflect.apply(originalSetTimeout, globalThis, [callback, delay, ...args])
    }) as typeof setTimeout)
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: ReturnType<typeof setTimeout>) => {
      if (longTimers.delete(handle)) return
      Reflect.apply(originalClearTimeout, globalThis, [handle])
    }) as typeof clearTimeout)
    try {
      await Effect.runPromise(manager.execute(file, request(file, 1_000)))
      expect(longTimers.size).toBe(0)
      expect(manager.isRunning(file)).toBe(true)
    } finally {
      timeoutSpy.mockRestore()
      clearSpy.mockRestore()
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
