import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"

const helperSource = `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n")
let buf = ""
out({ ready: true, pid: process.pid, kernelPid: process.pid })
process.stdin.setEncoding("utf8")
process.stdin.on("data", (c) => {
  buf += c
  let i
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line)
    if (req.mode === "shutdown") process.exit(0)
    out({ id: req.id, success: true, executedCells: [0], durationMs: 1, outputs: [] })
  }
})
`

describe.skipIf(process.platform === "win32")("kernel aliases after an implicit restart", () => {
  it("shuts down through a deleted symlink after the kernel restarted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-alias-"))
    const real = path.join(dir, "real.ipynb")
    const link = path.join(dir, "link.ipynb")
    fs.writeFileSync(real, "{}")
    fs.symlinkSync(real, link)
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(helper, helperSource)
    const manager = makeKernelManager({
      pythonPath: process.execPath,
      helperPath: helper,
      workingDirectory: dir,
      defaultTimeoutMs: 5_000
    })
    const run = (kernel: string) =>
      Effect.runPromise(
        manager.execute(
          real,
          {
            filePath: real,
            mode: "cell",
            cellIndex: 0,
            kernel,
            timeoutMs: 5_000,
            save: false,
            maxOutputChars: 1_000
          },
          undefined,
          { aliasPath: link }
        )
      )
    try {
      await run("python3")
      await run("python-other")
      fs.rmSync(link)
      expect(manager.isRunning(real)).toBe(true)
      await Effect.runPromise(manager.shutdown(link))
      expect(manager.isRunning(real)).toBe(false)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it("stops the recorded kernel when the symlink is repointed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-repoint-"))
    const first = path.join(dir, "a.ipynb")
    const second = path.join(dir, "b.ipynb")
    const link = path.join(dir, "link.ipynb")
    fs.writeFileSync(first, "{}")
    fs.writeFileSync(second, "{}")
    fs.symlinkSync(first, link)
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(helper, helperSource)
    const manager = makeKernelManager({
      pythonPath: process.execPath,
      helperPath: helper,
      workingDirectory: dir,
      defaultTimeoutMs: 5_000
    })
    const run = (file: string, aliasPath?: string) =>
      Effect.runPromise(
        manager.execute(
          file,
          {
            filePath: file,
            mode: "cell",
            cellIndex: 0,
            timeoutMs: 5_000,
            save: false,
            maxOutputChars: 1_000
          },
          undefined,
          aliasPath === undefined ? {} : { aliasPath }
        )
      )
    try {
      await run(first, link)
      await run(second)
      fs.rmSync(link)
      fs.symlinkSync(second, link)
      await Effect.runPromise(manager.shutdown(link))
      expect(manager.isRunning(first)).toBe(false)
      expect(manager.isRunning(second)).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
