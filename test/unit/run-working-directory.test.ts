import { describe, expect, it } from "bun:test"
import { Cause, Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import type { PythonServiceShape } from "../../src/services/python/PythonService.js"
import type { ToolContext } from "../../src/tool.js"

const context = (dir: string): ToolContext =>
  ({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {}
  }) as unknown as ToolContext

const notebook = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source: "1"
    }
  ]
}

const fakePython = (executable: string): PythonServiceShape =>
  ({
    probe: () =>
      Effect.succeed({
        pythonPath: executable,
        version: "3",
        executable,
        from: "options" as const
      }),
    findHelper: () => Effect.succeed("/tmp/ipynb_runner.py"),
    checkDependencies: () => Effect.succeed([]),
    candidates: () => Effect.succeed([]),
    checkImport: () => Effect.succeed({ name: "x", available: true, detail: "ok" }),
    doctor: () => Effect.succeed({} as never)
  }) as unknown as PythonServiceShape

const buildExecution = (
  dir: string,
  executable: string,
  warmKernel: boolean
) =>
  makeExecutionImpl(
    makePathService({ directory: dir, worktree: dir, platform: process.platform }),
    makeNotebookFileService(),
    makePermissionService(context(dir)),
    fakePython(executable),
    {
      warmKernel,
      kernelManager: {} as never,
      defaultTimeoutMs: 30_000
    }
  )

describe("ipynb_run workingDirectory", () => {
  it.skipIf(process.platform === "win32")("runs the one-shot helper in the requested directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-run-cwd-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const cwdFile = path.join(dir, "cwd.txt")
    const helper = path.join(dir, "fake-python")
    fs.writeFileSync(
      helper,
      `#!/bin/sh\npwd > ${JSON.stringify(cwdFile)}\ncat >/dev/null\nprintf '%s\\n' '{"success":true,"executedCells":[0],"durationMs":1,"outputs":[]}'\n`
    )
    fs.chmodSync(helper, 0o755)
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify(notebook))
    try {
      const result = await Effect.runPromise(
        buildExecution(dir, helper, false).execute(file, {
          mode: "all",
          cellIndex: undefined,
          start: undefined,
          end: undefined,
          kernel: undefined,
          timeoutMs: 10_000,
          save: false,
          workingDirectory: sub,
          maxOutputChars: 2_000
        })
      )
      expect(result.response.success).toBe(true)
      expect(fs.readFileSync(cwdFile, "utf8").trim()).toBe(fs.realpathSync.native(sub))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it.skipIf(process.platform === "win32")("rejects workingDirectory with the warm kernel", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-run-cwd-warm-"))
    const sub = path.join(dir, "sub")
    fs.mkdirSync(sub)
    const helper = path.join(dir, "fake-python")
    fs.writeFileSync(helper, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(helper, 0o755)
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify(notebook))
    try {
      const exit = await Effect.runPromiseExit(
        buildExecution(dir, helper, true).execute(file, {
          mode: "cell",
          cellIndex: 0,
          start: undefined,
          end: undefined,
          kernel: undefined,
          timeoutMs: 10_000,
          save: false,
          workingDirectory: sub,
          maxOutputChars: 2_000
        })
      )
      expect(exit._tag).toBe("Failure")
      if (exit._tag === "Failure") {
        const error = Cause.findErrorOption(exit.cause)
        const value = error._tag === "Some" ? error.value : undefined
        expect(String((value as { message?: string }).message)).toContain(
          "not supported with the warm kernel"
        )
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
