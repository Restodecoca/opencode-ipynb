import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"
import {
  buildServices,
  disposeSharedKernelManager
} from "../../src/services/index.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 5_000
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

const helperSource = (dir: string): string => `
const fs = require("node:fs")
const p = require("node:path")
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
let buffer = ""
let queue = Promise.resolve()
const handle = async (req) => {
  if (req.mode === "serve") return
  if (req.mode === "shutdown") process.exit(0)
  fs.writeFileSync(
    p.join(${JSON.stringify(dir)}, "seen-" + p.basename(String(req.filePath)) + "-" + req.id),
    String(process.pid)
  )
  if (String(req.filePath).includes("slow")) {
    await new Promise((resolve) => setTimeout(resolve, 350))
  }
  out({
    id: req.id,
    nonce: req.nonce,
    success: true,
    executedCells: [],
    durationMs: 1,
    outputs: []
  })
}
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
    queue = queue.then(() => handle(req))
  }
})
`

const fixture = (name: string): { dir: string; file: string; helper: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ipynb-kernel-bounds-${name}-`))
  const file = path.join(dir, `${name}.ipynb`)
  const helper = path.join(dir, "helper.mjs")
  fs.writeFileSync(file, "{}\n")
  fs.writeFileSync(helper, helperSource(dir))
  return { dir, file, helper }
}

const managerFor = (
  dir: string,
  helper: string,
  options: {
    readonly warmKernelIdleTimeoutMs?: number
    readonly warmKernelMaxKernels?: number
  } = {}
) =>
  makeKernelManager({
    pythonPath: process.execPath,
    helperPath: helper,
    workingDirectory: dir,
    defaultTimeoutMs: 10_000,
    ...options
  })

const request = (filePath: string) => ({
  filePath,
  mode: "all" as const,
  timeoutMs: 10_000,
  save: false,
  maxOutputChars: 2_000
})

const runRequest = (manager: ReturnType<typeof makeKernelManager>, file: string) =>
  Effect.runPromise(manager.execute(file, request(file)))

const livePid = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("warm kernel lifecycle bounds", () => {
  it("reaps an idle kernel after warmKernelIdleTimeoutMs and resets the timer on activity", async () => {
    const first = fixture("idle-a")
    const helper = first.helper
    const dir = first.dir
    const manager = managerFor(dir, helper, { warmKernelIdleTimeoutMs: 400 })
    try {
      await runRequest(manager, first.file)
      const pid = manager.list()[0]?.pid ?? -1
      expect(pid).toBeGreaterThan(0)
      expect(manager.isRunning(first.file)).toBe(true)

      await sleep(180)
      await runRequest(manager, first.file)
      expect(manager.list()[0]?.pid).toBe(pid)
      await sleep(250)
      expect(manager.isRunning(first.file)).toBe(true)
      expect(manager.list()).toHaveLength(1)

      expect(await waitFor(() => !manager.isRunning(first.file), 3_000)).toBe(true)
      expect(manager.list()).toEqual([])
      expect(await waitFor(() => !livePid(pid), 3_000)).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("evicts the least recently used idle kernel when warmKernelMaxKernels is exceeded", async () => {
    const a = fixture("lru-a")
    const b = fixture("lru-b")
    const c = fixture("lru-c")
    const dir = a.dir
    fs.writeFileSync(b.file, "{}\n")
    fs.writeFileSync(c.file, "{}\n")
    const manager = managerFor(dir, a.helper, { warmKernelMaxKernels: 2 })
    try {
      await runRequest(manager, a.file)
      const pidA = manager.list().find((k) => k.filePath === a.file)?.pid ?? -1
      await sleep(20)
      await runRequest(manager, b.file)
      await sleep(20)
      await runRequest(manager, a.file)
      expect(manager.list().find((k) => k.filePath === a.file)?.pid).toBe(pidA)
      await sleep(20)
      await runRequest(manager, c.file)

      expect(
        await waitFor(() => manager.list().length === 2, 3_000)
      ).toBe(true)
      const files = manager.list().map((k) => k.filePath)
      expect(files).toHaveLength(2)
      expect(files).toContain(a.file)
      expect(files).toContain(c.file)
      expect(files).not.toContain(b.file)
      expect(manager.isRunning(a.file)).toBe(true)
      expect(manager.isRunning(c.file)).toBe(true)
      expect(manager.isRunning(b.file)).toBe(false)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      for (const dirPath of [a.dir, b.dir, c.dir]) {
        fs.rmSync(dirPath, { recursive: true, force: true })
      }
    }
  }, 15_000)

  it("does not evict a busy kernel with an in-flight request", async () => {
    const slow = fixture("slow")
    const quick = fixture("quick")
    const manager = managerFor(slow.dir, slow.helper, { warmKernelMaxKernels: 1 })
    try {
      const slowRun = runRequest(manager, slow.file)
      expect(
        await waitFor(
          () =>
            fs.existsSync(
              path.join(slow.dir, `seen-${path.basename(slow.file)}-1`)
            ),
          5_000
        )
      ).toBe(true)
      const quickResult = await runRequest(manager, quick.file)
      expect(quickResult.success).toBe(true)
      expect(await waitFor(() => !manager.isRunning(quick.file), 3_000)).toBe(true)
      expect(manager.isRunning(slow.file)).toBe(true)

      const slowResult = await slowRun
      expect(slowResult.success).toBe(true)
      expect(manager.isRunning(slow.file)).toBe(true)
      expect(
        await waitFor(() => manager.list().map((k) => k.filePath).join("|") === slow.file, 3_000)
      ).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(slow.dir, { recursive: true, force: true })
      fs.rmSync(quick.dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("enforces warmKernelMaxKernels across managers in one plugin scope", async () => {
    const first = fixture("scope-a")
    const second = fixture("scope-b")
    const helper = first.helper
    const scope = {}
    const contextFor = (directory: string, sessionID: string) =>
      ({
        sessionID,
        messageID: "m",
        agent: "a",
        directory,
        worktree: directory,
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        pluginScope: scope,
        pluginOptions: {
          warmKernel: true,
          warmKernelMaxKernels: 1,
          warmKernelIdleTimeoutMs: 600_000,
          helperRelativePath: helper,
          pythonPath: process.execPath
        }
      }) as never
    const servicesA = buildServices(contextFor(first.dir, "s-a"))
    const servicesB = buildServices(contextFor(second.dir, "s-b"))
    try {
      expect(servicesA.kernel).not.toBe(servicesB.kernel)
      await Effect.runPromise(
        servicesA.kernel.execute(first.file, request(first.file), {
          pythonPath: process.execPath,
          helperPath: helper
        })
      )
      await Effect.runPromise(
        servicesB.kernel.execute(second.file, request(second.file), {
          pythonPath: process.execPath,
          helperPath: helper
        })
      )
      expect(
        servicesA.kernel.stats().liveKernels +
          servicesB.kernel.stats().liveKernels
      ).toBeLessThanOrEqual(1)
    } finally {
      await disposeSharedKernelManager(scope)
      fs.rmSync(first.dir, { recursive: true, force: true })
      fs.rmSync(second.dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("allows raising warmKernelMaxKernels within one plugin scope after an option change", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-scope-raise-"))
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(helper, helperSource(dir))
    const files = ["a.ipynb", "b.ipynb", "c.ipynb"].map((name) =>
      path.join(dir, name)
    )
    for (const file of files) fs.writeFileSync(file, "{}\n")
    const scope = {}
    const contextFor = (maxKernels: number) =>
      ({
        sessionID: "s",
        messageID: "m",
        agent: "a",
        directory: dir,
        worktree: dir,
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        pluginScope: scope,
        pluginOptions: {
          warmKernel: true,
          warmKernelMaxKernels: maxKernels,
          warmKernelIdleTimeoutMs: 600_000,
          helperRelativePath: helper,
          pythonPath: process.execPath
        }
      }) as never
    const low = buildServices(contextFor(1))
    const high = buildServices(contextFor(3))
    try {
      expect(low.kernel).not.toBe(high.kernel)
      for (const file of files) {
        await Effect.runPromise(
          high.kernel.execute(file, request(file), {
            pythonPath: process.execPath,
            helperPath: helper
          })
        )
        await sleep(30)
      }
      expect(high.kernel.stats().liveKernels).toBe(3)
    } finally {
      await disposeSharedKernelManager(scope)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("rejects non-positive or non-integer lifecycle options", () => {
    const f = fixture("options")
    try {
      for (const value of [0, -1, 1.5]) {
        expect(() =>
          managerFor(f.dir, f.helper, { warmKernelIdleTimeoutMs: value })
        ).toThrow(/warmKernelIdleTimeoutMs/)
        expect(() =>
          managerFor(f.dir, f.helper, { warmKernelMaxKernels: value })
        ).toThrow(/warmKernelMaxKernels/)
      }
    } finally {
      fs.rmSync(f.dir, { recursive: true, force: true })
    }
  })
})
