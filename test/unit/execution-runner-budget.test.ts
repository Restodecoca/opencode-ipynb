import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import type { PythonServiceShape } from "../../src/services/python/PythonService.js"
import { requestBudgetMs, timerDelayMs } from "../../src/utils/limits.js"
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

describe("one-shot runner request budget", () => {
  it("uses exactly three cell timeouts plus five seconds", () => {
    expect(requestBudgetMs(1)).toBe(5_003)
    expect(requestBudgetMs(700)).toBe(7_100)
    expect(requestBudgetMs(120_000)).toBe(365_000)
    expect(requestBudgetMs(1_000_000_000)).toBe(2_147_483_647)
    expect(timerDelayMs(2_147_483_648)).toBe(2_147_483_647)
    expect(timerDelayMs(700)).toBe(700)
  })

  it.skipIf(process.platform === "win32")("allows work up to three cell timeouts plus five seconds", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cold-budget-"))
    const file = path.join(dir, "n.ipynb")
    const fakePython = path.join(dir, "fake-python")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: "1" }]
    }))
    fs.writeFileSync(fakePython, `#!/bin/sh
cat >/dev/null
sleep 1.2
cat <<'JSON'
{"success":true,"executedCells":[0],"durationMs":1200,"outputs":[]}
JSON
`)
    fs.chmodSync(fakePython, 0o755)
    const pythonSvc = {
      probe: () => Effect.succeed({ pythonPath: fakePython, version: "3", executable: fakePython, from: "options" as const }),
      findHelper: () => Effect.succeed("/tmp/ipynb_runner.py"),
      checkDependencies: () => Effect.succeed([]),
      candidates: () => Effect.succeed([]),
      checkImport: () => Effect.succeed({ name: "x", available: true, detail: "ok" }),
      doctor: () => Effect.succeed({} as never)
    } as unknown as PythonServiceShape
    const execution = makeExecutionImpl(
      makePathService({ directory: dir, worktree: dir, platform: process.platform }),
      makeNotebookFileService(),
      makePermissionService(context(dir)),
      pythonSvc,
      { warmKernel: false, defaultTimeoutMs: 30_000 }
    )
    try {
      const result = await Effect.runPromise(execution.execute(file, {
        mode: "all",
        cellIndex: undefined,
        start: undefined,
        end: undefined,
        kernel: undefined,
        timeoutMs: 700,
        save: false,
        workingDirectory: undefined,
        maxOutputChars: 2_000
      }))
      expect(result.response.success).toBe(true)
      expect(result.durationMs).toBeGreaterThanOrEqual(1_000)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
