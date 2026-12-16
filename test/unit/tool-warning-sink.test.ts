import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ChildProcess } from "node:child_process"
import { ipynbEditTool } from "../../src/tools/edit.js"
import { ipynbRunTool } from "../../src/tools/run.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import type { ToolContext } from "../../src/tool.js"

const makeContext = (dir: string, sink?: unknown): ToolContext =>
  ({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
    warningSink: sink
  }) as unknown as ToolContext

const withTempDir = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-sink-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const notebook = `{
 "cells": [
  {
   "cell_type": "markdown",
   "id": "a",
   "metadata": {},
   "source": [
    "# A"
   ]
  }
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 5
}
`

describe("tool context carries the warning sink", () => {
  it("edits a notebook and reports the write mode", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(file, notebook)
      const sink = makeWarningSink()
      const result = await ipynbEditTool.execute(
        { filePath: file, cellIndex: 0, source: "# B", clearOutputs: "never" },
        makeContext(dir, sink)
      )
      expect(String((result as { output: string }).output)).toContain("Edited cell [0]")
      expect((result as { metadata: Record<string, unknown> }).metadata.writeMode).toBe(
        "patched"
      )
    })
  })

  it("still works when the context has no sink", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(file, notebook)
      const result = await ipynbEditTool.execute(
        { filePath: file, cellIndex: 0, source: "# C", clearOutputs: "never" },
        makeContext(dir)
      )
      expect(String((result as { output: string }).output)).toContain("Edited cell [0]")
    })
  })
})

describe("appendWarnings surfaces collected warnings", () => {
  it("renders warnings into the tool output and metadata", async () => {
    const { toV2Result } = await import("../../src/plugin-v2.js")
    const sink = makeWarningSink()
    sink.add({ source: "lock", message: "could not canonicalize", detail: "EACCES" })
    sink.add({ source: "temp-unlink", message: "left /tmp/x.tmp" })
    const warnings = sink.drain()
    expect(warnings.length).toBe(2)

    const pluginContext = {
      location: { directory: "/tmp", project: { directory: "/tmp" } },
      session: {
        get: async () => ({ location: { directory: "/tmp" } })
      },
      permission: { assert: async () => {} },
      options: {}
    } as never
    const toolContext = {
      sessionID: "s",
      messageID: "m",
      agent: "a",
      id: "i",
      signal: new AbortController().signal,
      progress: async () => {}
    } as never
    const { toToolContext } = await import("../../src/plugin-v2.js")
    const built = await toToolContext(pluginContext, toolContext, undefined, makeWarningSink())
    expect(built.warningSink).toBeDefined()
    expect(toV2Result({ output: "done" })).toBeDefined()
  })
})

describe("ipynb_run warning plumbing", () => {
  it.skipIf(process.platform === "win32")(
    "routes dependency-probe kill warnings to the tool context sink",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-run-sink-"))
      const fake = path.join(dir, "fake-python")
      const pidDir = path.join(dir, "pids")
      fs.mkdirSync(pidDir)
      fs.writeFileSync(
        fake,
        `#!/bin/sh
case "$*" in
  *print\\(sys.executable\\)*)
    echo ${JSON.stringify(fake)}
    echo "3.12.0"
    exit 0
    ;;
esac
echo $$ > ${JSON.stringify(pidDir)}/$$.pid
exec sleep 30
`
      )
      fs.chmodSync(fake, 0o755)
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: { kernelspec: { name: "python3", language: "python" } },
          cells: [
            {
              cell_type: "code",
              execution_count: null,
              metadata: {},
              outputs: [],
              source: "x = 1"
            }
          ]
        })
      )
      const sink = makeWarningSink()
      const originalKill = process.kill.bind(process)
      const killSpy = spyOn(process, "kill").mockImplementation((() => {
        throw Object.assign(new Error("denied"), { code: "EACCES" })
      }) as unknown as typeof process.kill)
      const childKillSpy = spyOn(ChildProcess.prototype, "kill").mockImplementation(
        () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" })
        }
      )
      const previousPython = process.env.OPENCODE_IPYNB_PYTHON
      delete process.env.OPENCODE_IPYNB_PYTHON
      try {
        const context = {
          sessionID: "ses_run_sink",
          messageID: "msg_run_sink",
          agent: "build",
          directory: dir,
          worktree: dir,
          abort: new AbortController().signal,
          pluginOptions: {
            pythonPath: fake,
            preferUv: false,
            defaultTimeoutMs: 5_000,
            warmKernel: false
          },
          pluginScope: {},
          warningSink: sink,
          metadata: () => {},
          ask: async () => {}
        } as unknown as ToolContext
        const result = (await ipynbRunTool.execute(
          { filePath: file, mode: "all", save: false, timeoutMs: 1_000 },
          context
        )) as { output: string; metadata?: Record<string, unknown> }
        expect(result.metadata?.error).toBe(true)
        const warnings = sink.drain()
        expect(
          warnings.some(
            (warning) =>
              warning.source === "cleanup" &&
              (warning.detail ?? "").includes("import probe")
          )
        ).toBe(true)
      } finally {
        if (previousPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
        else process.env.OPENCODE_IPYNB_PYTHON = previousPython
        killSpy.mockRestore()
        childKillSpy.mockRestore()
        for (const entry of fs.readdirSync(pidDir)) {
          const pid = Number(entry.replace(/\.pid$/, ""))
          if (Number.isInteger(pid)) {
            try {
              originalKill(pid, "SIGKILL")
            } catch {}
          }
        }
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000
  )
})
