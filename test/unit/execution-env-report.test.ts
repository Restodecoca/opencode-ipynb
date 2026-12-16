import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as path from "node:path"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makeReportEnv } from "../../src/services/execution/execution-env-report.js"
import type { PythonServiceShape } from "../../src/services/python/PythonService.js"

const FIXTURES = path.resolve("test", "fixtures")

const context = {
  sessionID: "test",
  messageID: "test",
  agent: "test",
  directory: FIXTURES,
  worktree: FIXTURES,
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {}
} as unknown as Parameters<typeof makePermissionService>[0]

const stubPython = (overrides: Partial<PythonServiceShape>): PythonServiceShape =>
  ({
    probe: () => Effect.succeed({ pythonPath: path.join(FIXTURES, "stub-python"), version: "3", executable: path.join(FIXTURES, "stub-python"), from: "path-python" }),
    candidates: () => Effect.succeed([]),
    checkDependencies: () => Effect.succeed([]),
    checkImport: () => Effect.succeed({ name: "x", available: true, detail: "" }),
    findHelper: () => Effect.succeed("/tmp/ipynb_runner.py"),
    doctor: () => Effect.fail(new Error("unused") as never),
    ...overrides
  }) as PythonServiceShape

const makeReport = (pythonSvc: PythonServiceShape, defaultTimeoutMs = 5_000) =>
  makeReportEnv({
    pathSvc: makePathService({
      directory: FIXTURES,
      worktree: FIXTURES,
      platform: process.platform
    }),
    fileSvc: makeNotebookFileService(),
    permSvc: makePermissionService(context),
    pythonSvc,
    pythonPath: undefined,
    defaultTimeoutMs,
    defaultSink: undefined
  })

describe("makeReportEnv failure paths", () => {
  it("fails when the runner helper is missing", async () => {
    const reportEnv = makeReport(stubPython({ findHelper: () => Effect.succeed(undefined) }))
    const exit = await Effect.runPromiseExit(
      reportEnv(path.join(FIXTURES, "simple.ipynb"))
    )
    expect(exit._tag).toBe("Failure")
  })

  it("fails when no Python interpreter is available", async () => {
    const reportEnv = makeReport(
      stubPython({
        probe: () =>
          Effect.succeed({
            pythonPath: "",
            version: "",
            executable: "",
            from: "none"
          })
      })
    )
    const exit = await Effect.runPromiseExit(
      reportEnv(path.join(FIXTURES, "simple.ipynb"))
    )
    expect(exit._tag).toBe("Failure")
  })

  it("asks for Python permission and validates the timeout", async () => {
    const asks: Array<{ action: string }> = []
    const dynamicContext = {
      ...context,
      ask: async (input: { action: string }) => {
        asks.push(input)
      }
    } as unknown as Parameters<typeof makePermissionService>[0]
    const reportEnv = makeReportEnv({
      pathSvc: makePathService({
        directory: FIXTURES,
        worktree: FIXTURES,
        platform: process.platform
      }),
      fileSvc: makeNotebookFileService(),
      permSvc: makePermissionService(dynamicContext),
      pythonSvc: stubPython({}),
      pythonPath: undefined,
      defaultTimeoutMs: 5_000,
      defaultSink: undefined
    })
    const exit = await Effect.runPromiseExit(
      reportEnv(path.join(FIXTURES, "simple.ipynb"), { timeoutMs: 0 })
    )
    expect(exit._tag).toBe("Failure")
    expect(asks.length).toBeGreaterThanOrEqual(2)
  })
})
