import { expect, it } from "bun:test"
import * as path from "node:path"
import { Effect } from "effect"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePythonService } from "../../src/services/python/PythonService.js"
import { makeExecutionImpl } from "../../src/services/execution/NotebookExecutionService.js"
import { makeInspectImpl } from "../../src/services/NotebookInspectService.js"
import { describeIf, pythonHas, realHelperEnabled, resolvePythonExecutable } from "../helpers.js"

const makeContext = (dir: string) =>
  (({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {}
  }) as unknown) as Parameters<typeof makePermissionService>[0]

const NOTEBOOK_DIR = path.resolve(__dirname, "classification")

const buildServices = (dir: string) => {
  const pathSvc = makePathService({ directory: dir, worktree: dir, platform: process.platform })
  const permSvc = makePermissionService(makeContext(dir))
  const fileSvc = makeNotebookFileService()
  const pythonPath = resolvePythonExecutable()
  if (pythonPath === undefined) {
    throw new Error("expected a capable Python interpreter for integration test")
  }
  const pythonSvc = makePythonService({
    pythonPath,
    preferUv: true,
    helperRelativePath: "python/ipynb_runner.py"
  })
  return {
    exec: makeExecutionImpl(pathSvc, fileSvc, permSvc, pythonSvc),
    inspect: makeInspectImpl(pathSvc, fileSvc)
  }
}

describeIf(realHelperEnabled(), "integration > classification", () => {
  it.skipIf(
    !pythonHas("sklearn") || !pythonHas("numpy")
  )("executes the notebook end-to-end and returns executed cells", async () => {
    const { exec } = buildServices(NOTEBOOK_DIR)
    const result = await Effect.runPromise(
      exec.execute("notebook.ipynb", {
        mode: "all",
        cellIndex: undefined,
        start: undefined,
        end: undefined,
        kernel: undefined,
        timeoutMs: 60_000,
        save: false,
        workingDirectory: undefined,
        maxOutputChars: 6_000
      })
    )
    expect(result.executedCells.length).toBeGreaterThan(0)
    expect(result.response.success).toBe(true)
    const codeOutputs = result.response.outputs
    expect(codeOutputs.length).toBeGreaterThan(0)
    for (const summary of codeOutputs) {
      expect(summary.status).toBe("ok")
    }
    expect(
      codeOutputs
        .map((summary) => summary.stdout ?? "")
        .filter((line) => line.length > 0)
    ).toEqual([
      "X.shape=(150, 4), classes=['setosa', 'versicolor', 'virginica']\n",
      "train=120, test=30\n",
      "fit done\n",
      "accuracy: 0.967\n"
    ])
  }, 120_000)

  it("ipynb_inspect on the example reports the expected cell counts", async () => {
    const { inspect } = buildServices(NOTEBOOK_DIR)
    const summary = await Effect.runPromise(inspect.inspect("notebook.ipynb"))
    expect(summary.totalCells).toBe(7)
    const codeCells = summary.cells.filter((c) => c.cellType === "code")
    const markdownCells = summary.cells.filter((c) => c.cellType === "markdown")
    expect(codeCells.length).toBe(5)
    expect(markdownCells.length).toBe(2)
  })
})
