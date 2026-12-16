import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import type { KernelManagerShape } from "../../src/services/kernel/KernelManager.js"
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

const notebook = (kernel: string): string => JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: kernel, display_name: kernel, language: "python" } },
  cells: [{ cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: "1" }]
})

describe("warm kernel kernelspec changes", () => {
  it("forwards the notebook kernelspec so the manager restarts when it changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernelspec-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook("kernel-a"))
    const seen: Array<string | undefined> = []
    const kernel = {
      execute: (_filePath: string, request: { kernel?: string }) => {
        seen.push(request.kernel)
        return Effect.succeed({ success: true, executedCells: [0], durationMs: 1, outputs: [] })
      }
    } as unknown as KernelManagerShape
    const pythonSvc = {
      probe: () => Effect.succeed({ pythonPath: "/usr/bin/python3", version: "3", executable: "python3", from: "options" as const }),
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
      { kernelManager: kernel, warmKernel: true, defaultTimeoutMs: 30_000 }
    )
    const execute = () => Effect.runPromise(execution.execute(file, {
      mode: "all",
      cellIndex: undefined,
      start: undefined,
      end: undefined,
      kernel: undefined,
      timeoutMs: 30_000,
      save: false,
      workingDirectory: undefined,
      maxOutputChars: 2_000
    }))
    try {
      await execute()
      fs.writeFileSync(file, notebook("kernel-b"))
      await execute()
      expect(seen).toEqual(["kernel-a", "kernel-b"])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
