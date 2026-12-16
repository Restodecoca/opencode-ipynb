import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbInspectTool } from "../../src/tools/inspect.js"
import { ipynbReproTool } from "../../src/tools/repro.js"
import { ipynbRunTool } from "../../src/tools/run.js"
import { runPython } from "../../src/services/execution/execution-one-shot.js"
import { makePythonService } from "../../src/services/python/PythonService.js"
import type { ToolContext } from "../../src/tool.js"

const notebook = JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {
    kernelspec: { display_name: "Python 3", name: "python3", language: "python" },
    language_info: { name: "python", file_extension: ".py" }
  },
  cells: [
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: "import missing_pkg_cancel_probe"
    }
  ]
})

type ToolResult = { output: string; metadata?: Record<string, unknown> }

const makeFakePython = (dir: string): { wrapper: string; log: string } => {
  const log = path.join(dir, "python-calls.log")
  const wrapper = path.join(dir, "fake-python")
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 1\n`,
    "utf8"
  )
  fs.chmodSync(wrapper, 0o755)
  return { wrapper, log }
}

const cancellingOn = (
  dir: string,
  wrapper: string,
  abortOn: string
): { context: ToolContext; controller: AbortController } => {
  const controller = new AbortController()
  return {
    controller,
    context: {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: dir,
      worktree: dir,
      abort: controller.signal,
      pluginOptions: { pythonPath: wrapper, warmKernel: false, preferUv: false },
      metadata: () => {},
      ask: async (request: { permission: string }) => {
        if (request.permission === abortOn) controller.abort()
      }
    } as unknown as ToolContext
  }
}

describe.skipIf(process.platform === "win32")("cancellation during probes", () => {
  it("does not spawn the interpreter or helper when ipynb_run is cancelled in the shell prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cancel-run-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook)
    const { wrapper, log } = makeFakePython(dir)
    const { context, controller } = cancellingOn(dir, wrapper, "shell")
    try {
      const result = (await ipynbRunTool.execute(
        { filePath: file, mode: "all", save: true },
        context
      )) as ToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not probe when ipynb_inspect missing-package checks are cancelled in the shell prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cancel-inspect-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook)
    const { wrapper, log } = makeFakePython(dir)
    const { context, controller } = cancellingOn(dir, wrapper, "shell")
    try {
      const result = (await ipynbInspectTool.execute(
        { filePath: file, includeOutputsSummary: true, checkMissingPackages: true },
        context
      )) as ToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not probe when ipynb_repro is cancelled in the shell prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cancel-repro-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook)
    const { wrapper, log } = makeFakePython(dir)
    const { context, controller } = cancellingOn(dir, wrapper, "shell")
    try {
      const result = (await ipynbReproTool.execute(
        { filePath: file },
        context
      )) as ToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not spawn when the Python probe or dependency checks receive an aborted signal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cancel-service-"))
    const { wrapper, log } = makeFakePython(dir)
    const svc = makePythonService({
      pythonPath: wrapper,
      preferUv: false,
      helperRelativePath: "python/ipynb_runner.py"
    })
    const controller = new AbortController()
    controller.abort()
    try {
      const probe = await Effect.runPromise(
        svc.probe({ signal: controller.signal })
      )
      expect(probe.from).toBe("none")
      const deps = await Effect.runPromise(
        svc.checkDependencies(wrapper, { signal: controller.signal })
      )
      expect(deps.every((dep) => dep.detail === "aborted")).toBe(true)
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not spawn the one-shot helper when the request is already aborted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cancel-oneshot-"))
    const { wrapper, log } = makeFakePython(dir)
    const helper = path.join(dir, "ipynb_runner.py")
    fs.writeFileSync(helper, "# helper\n")
    const controller = new AbortController()
    controller.abort()
    try {
      const exit = await Effect.runPromiseExit(
        runPython(
          wrapper,
          helper,
          {
            filePath: path.join(dir, "n.ipynb"),
            mode: "all",
            timeoutMs: 1_000,
            save: false,
            includeRawOutputs: false,
            maxOutputChars: 1_000
          },
          undefined,
          1_000,
          controller.signal
        )
      )
      expect(exit._tag).toBe("Failure")
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
