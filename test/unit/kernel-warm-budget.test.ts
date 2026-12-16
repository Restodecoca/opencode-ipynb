import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"

const helperSource = `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let buf = ""
out({ ready: true, pid: process.pid, kernelPid: process.pid })
process.stdin.setEncoding("utf8")
process.stdin.on("data", async (c) => {
  buf += c
  let i
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line)
    if (req.mode === "shutdown") process.exit(0)
    const cells = req.mode === "all" ? 3 : 1
    for (let k = 0; k < cells; k += 1) await sleep(400)
    out({ id: req.id, success: true, executedCells: [0], durationMs: 1, outputs: [] })
  }
})
`

describe("warm kernel request budget", () => {
  it("arms a total request budget of three cell timeouts plus five seconds", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-budget-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, "{}")
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(helper, helperSource)
    const manager = makeKernelManager({
      pythonPath: process.execPath,
      helperPath: helper,
      workingDirectory: dir,
      defaultTimeoutMs: 60_000
    })
    const originalSetTimeout = globalThis.setTimeout
    const delays: number[] = []
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay !== undefined) delays.push(delay)
      return Reflect.apply(originalSetTimeout, globalThis, [callback, delay, ...args])
    }) as typeof setTimeout)
    try {
      await Effect.runPromise(
        manager.execute(file, {
          filePath: file,
          mode: "cell",
          timeoutMs: 700,
          save: false,
          maxOutputChars: 2_000
        })
      )
      expect(delays).toContain(3 * 700 + 5_000)
    } finally {
      timeoutSpy.mockRestore()
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it("allows a multi-cell run that stays inside the total request budget", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-budget-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, "{}")
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(helper, helperSource)
    const manager = makeKernelManager({
      pythonPath: process.execPath,
      helperPath: helper,
      workingDirectory: dir,
      defaultTimeoutMs: 60_000
    })
    const started = Date.now()
    try {
      const run = await Effect.runPromise(
        manager.execute(file, {
          filePath: file,
          mode: "all",
          timeoutMs: 700,
          save: false,
          maxOutputChars: 2_000
        })
      )
      const elapsed = Date.now() - started
      expect(run.success).toBe(true)
      expect(elapsed).toBeLessThan(5_000)
      expect(manager.isRunning(file)).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
