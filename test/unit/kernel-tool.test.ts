import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ToolContext } from "../../src/tool.js"
import { ipynbKernelTool } from "../../src/tools/kernel.js"

const notebook = JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: []
})

const context = (
  dir: string,
  asks: Array<{ permission: string; patterns: string[] }>,
  warmKernel = true
): ToolContext =>
  ({
    sessionID: "ses_kernel",
    messageID: "msg_kernel",
    agent: "build",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    pluginOptions: { warmKernel, preferUv: false, defaultTimeoutMs: 5_000 },
    metadata: () => {},
    ask: async (request: { permission: string; patterns: string[] }) => {
      asks.push(request)
    }
  }) as unknown as ToolContext

type ToolOutput = {
  output: string
  metadata?: Record<string, unknown>
}

const run = (input: Parameters<typeof ipynbKernelTool.execute>[0], ctx: ToolContext) =>
  ipynbKernelTool.execute(input, ctx) as Promise<ToolOutput>

describe("ipynb_kernel tool", () => {
  it("lists empty kernels, reports status, and stops nothing for an idle notebook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-tool-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook)
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      const status = await run({ action: "status" }, context(dir, asks))
      expect(status.output).toContain("liveKernels: 0")

      const list = await run({ action: "list" }, context(dir, asks))
      expect(list.output).toContain("no live warm kernels")

      const restart = await run(
        { action: "restart", filePath: file },
        context(dir, asks)
      )
      expect(restart.output).toContain("Stopped warm kernel")

      const shutdown = await run(
        { action: "shutdown", filePath: file },
        context(dir, asks)
      )
      expect(shutdown.output).toContain("Shut down warm kernel")
      expect(asks.filter((ask) => ask.permission === "shell")).toHaveLength(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("requires a filePath for restart and shutdown and respects disabled warm kernels", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-tool-disabled-"))
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      const disabled = await run(
        { action: "list" },
        context(dir, asks, false)
      )
      expect(disabled.output).toContain("Warm kernel is disabled")
      const missing = await run({ action: "restart" }, context(dir, asks))
      expect(missing.metadata?.error).toBe(true)
      expect(missing.output).toContain("requires a filePath")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
