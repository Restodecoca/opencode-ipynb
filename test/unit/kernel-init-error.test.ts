import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Cause, Effect, Exit } from "effect"
import { makeKernelManager } from "../../src/services/kernel/KernelManager.js"

const helperSource = `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n")
let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (c) => {
  buf += c
  let i
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    JSON.parse(line)
    out({
      error: {
        kind: "PythonRunnerError",
        ename: "MissingKernelspec",
        evalue: "no such kernelspec",
        traceback: ["trace line one", "trace line two"]
      }
    })
  }
})
`

describe("warm kernel init errors", () => {
  it("keeps the structured ename, evalue and traceback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-init-"))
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
        const error = Cause.squash(exit.cause) as {
          message?: string
          detail?: string
        }
        expect(error.message).toContain("MissingKernelspec")
        expect(error.message).toContain("no such kernelspec")
        expect(error.detail).toContain("trace line one")
        expect(error.detail).toContain("trace line two")
      }
    } finally {
      await Effect.runPromise(manager.disposeAll())
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
