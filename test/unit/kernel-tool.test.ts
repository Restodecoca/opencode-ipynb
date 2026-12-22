import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ToolContext } from "../../src/tool.js"
import { ipynbKernelTool, run as runKernelEffect } from "../../src/tools/kernel.js"
import { Effect } from "effect"
import { buildServices } from "../../src/services/index.js"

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

  it("formats live kernels with stderr tails and asks read permission per kernel", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-list-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook)
    const asks: Array<{ permission: string; patterns: string[] }> = []
    const ctx = context(dir, asks)
    const services = buildServices(ctx, {
      warningSink: ctx.warningSink
    })
    const originalList = services.kernel.list
    const originalStats = services.kernel.stats
    ;(services.kernel as unknown as { list: typeof originalList }).list = () => [
      {
        filePath: file,
        pid: 4242,
        lastUsedAt: Date.now() - 25,
        requestsHandled: 3,
        stderrTail: "line one\nline two\nline three\nline four",
        connectionFile: "/tmp/kernel-connection.json"
      }
    ]
    ;(services.kernel as unknown as { stats: typeof originalStats }).stats = () => ({
      liveKernels: 1,
      totalRequests: 3
    })
    try {
      const result = await Effect.runPromise(
        runKernelEffect(services, { action: "list" }, ctx)
      )
      expect(result.output).toContain("pid=4242")
      expect(result.output).toContain("requests=3")
      expect(result.output).toContain("stderr (last 3 lines):")
      expect(result.output).toContain("line two")
      expect(result.output).toContain("line four")
      expect(asks.some((ask) => ask.permission === "read")).toBe(true)
      const kernels = (result.metadata as { kernels: Array<Record<string, unknown>> }).kernels
      expect(kernels[0]).not.toHaveProperty("stderrTail")
      expect(kernels[0]).not.toHaveProperty("connectionFile")

      const status = await Effect.runPromise(
        runKernelEffect(services, { action: "status" }, ctx)
      )
      expect(status.output).toContain("liveKernels: 1")
    } finally {
      await services.kernel.disposeAll().pipe(Effect.runPromise)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not restart or shut down a kernel when the shell permission prompt is aborted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-kernel-cancel-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook)
    try {
      for (const action of ["restart", "shutdown"] as const) {
        const controller = new AbortController()
        const asks: Array<{ permission: string; patterns: string[] }> = []
        const base = context(dir, asks)
        const ctx = {
          ...base,
          abort: controller.signal,
          ask: async (request: { permission: string; patterns: string[] }) => {
            asks.push(request)
            controller.abort()
          }
        } as unknown as ToolContext
        const services = buildServices(ctx, { warningSink: ctx.warningSink })
        let calls = 0
        ;(services.kernel as unknown as { restart: typeof services.kernel.restart }).restart =
          () => Effect.sync(() => { calls += 1 })
        ;(services.kernel as unknown as { shutdown: typeof services.kernel.shutdown }).shutdown =
          () => Effect.sync(() => { calls += 1 })
        try {
          await expect(
            Effect.runPromise(runKernelEffect(services, { action, filePath: file }, ctx))
          ).rejects.toThrow("cancelled")
          expect(calls).toBe(0)
          expect(asks).toHaveLength(1)
        } finally {
          await Effect.runPromise(services.kernel.disposeAll())
        }
      }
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
