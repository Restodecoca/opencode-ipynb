import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Cause, Effect, Exit } from "effect"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"
import { NotebookExecutionError } from "../../src/domain/errors.js"

const helperSource = `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n")
let buf = ""
let initialized = false
process.stdin.setEncoding("utf8")
process.stdin.on("data", (c) => {
  buf += c
  let i
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const req = JSON.parse(line)
    if (!initialized) {
      initialized = true
      out({ ready: true, nonceVersion: 1, pid: process.pid, kernelPid: process.pid })
      continue
    }
    if (req.mode === "shutdown") process.exit(0)
    out({
      id: req.id,
      nonce: req.nonce,
      success: false,
      executedCells: [],
      durationMs: 1,
      outputs: [],
      error: {
        kind: "CellExecutionError",
        cellIndex: 0,
        ename: "ValueError",
        evalue: "boom",
        traceback: ["trace line"]
      }
    })
  }
})
`

describe("warm kernel cell errors", () => {
  it("raises NotebookExecutionError with cell context", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-error-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, "{}")
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(helper, helperSource)
    const manager = makeKernelManager({
      pythonPath: process.execPath,
      helperPath: helper,
      workingDirectory: dir,
      defaultTimeoutMs: 5_000
    })
    try {
      const exit = await Effect.runPromiseExit(
        manager.execute(file, {
          filePath: file,
          mode: "cell",
          cellIndex: 0,
          timeoutMs: 5_000,
          save: false,
          maxOutputChars: 1_000
        })
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(NotebookExecutionError)
        expect((error as NotebookExecutionError).cellIndex).toBe(0)
        expect((error as NotebookExecutionError).filePath).toBe(fs.realpathSync(file))
        expect((error as NotebookExecutionError).message).toBe("ValueError: boom")
      }
      expect(manager.isRunning(file)).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps the kernel alive for a user error named PythonRunnerError", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-user-error-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, "{}")
    const helper = path.join(dir, "helper.mjs")
    fs.writeFileSync(
      helper,
      helperSource.replace(
        'ename: "ValueError",\n        evalue: "boom"',
        'ename: "PythonRunnerError",\n        evalue: "user kernel failure"'
      )
    )
    const manager = makeKernelManager({
      pythonPath: process.execPath,
      helperPath: helper,
      workingDirectory: dir,
      defaultTimeoutMs: 5_000
    })
    try {
      const exit = await Effect.runPromiseExit(
        manager.execute(file, {
          filePath: file,
          mode: "cell",
          cellIndex: 0,
          timeoutMs: 5_000,
          save: false,
          maxOutputChars: 1_000
        })
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(NotebookExecutionError)
        expect((error as NotebookExecutionError).message).toBe(
          "PythonRunnerError: user kernel failure"
        )
      }
      expect(manager.isRunning(file)).toBe(true)
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
