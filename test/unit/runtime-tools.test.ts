import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createServer } from "node:http"
import { once } from "node:events"
import { toolDefinitions } from "../../src/registrations.js"
import { disposeSharedKernelManager } from "../../src/services/index.js"
import type { ToolAskInput, ToolContext } from "../../src/tool.js"
import { realHelperEnabled, requirePythonExecutable } from "../helpers.js"

describe("notebook runtime tools", () => {
  let dir: string
  let ctx: ToolContext
  let asks: ToolAskInput[]
  const canonicalPath = (value: string): string => {
    try {
      return fs.realpathSync.native(value)
    } catch {
      return fs.realpathSync(value)
    }
  }
  const invoke = async (name: string, args: object, context = ctx) => {
    const definition = toolDefinitions[`ipynb_${name}`]
    expect(definition).toBeDefined()
    const result = await definition!.execute({ ...args }, context)
    if (typeof result === "string") throw new Error(result)
    return result
  }
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-runtime-"))
    fs.writeFileSync(path.join(dir, "n.ipynb"), JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {}, cells: []
    }))
    asks = []
    ctx = {
      directory: dir, worktree: dir, pluginScope: {}, pluginOptions: { warmKernel: true },
      sessionID: "ses_test", messageID: "msg_test", agent: "build",
      abort: new AbortController().signal, metadata: () => {}, ask: async input => { asks.push(input) }
    }
  })
  afterEach(async () => {
    await disposeSharedKernelManager(ctx.pluginScope)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.skipIf(!realHelperEnabled())("shares live state across kernel, eval, notebook execution and inspection", async () => {
    const filePath = "n.ipynb"
    const source = JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [{ id: "answer", cell_type: "code", metadata: {}, outputs: [], execution_count: null, source: "answer = seed + 2" }]
    })
    fs.writeFileSync(path.join(dir, filePath), source)
    ctx = { ...ctx, pluginOptions: { warmKernel: true, pythonPath: requirePythonExecutable() } }
    const call = async (name: string, args: object = {}) => {
      const result = await invoke(name, { filePath, ...args })
      expect(result.output).not.toStartWith("Error:")
      return result.output
    }
    expect(await call("kernel", { action: "start" })).toContain("managed")
    await call("eval", { code: "seed = 40" })
    await call("run", { mode: "all", save: false })
    expect(await call("variables", { name: "answer" })).toContain("42")
    expect(await call("state")).toContain("ok")
    expect(await call("profile")).toContain("durationMs")
    expect(await call("history")).toContain("eval")
    expect(fs.readFileSync(path.join(dir, filePath), "utf8")).toBe(source)
  }, 60_000)

  it("returns no executions when watch defaults target an empty notebook", async () => {
    const result = await invoke("watch", { filePath: "n.ipynb", expression: "True" })
    expect(result.output).toContain('"executedCells":[]')
    expect(asks.map(ask => ask.permission)).toEqual(["read"])
  })

  it("rejects a partial explicit range instead of returning an empty watch result", async () => {
    const result = await invoke("watch", { filePath: "n.ipynb", expression: "True", start: 5 })
    expect(result.output).toContain("watch requires at least one cell")
  })

  it("does not silently start a disposable kernel for runtime queries", async () => {
    const result = await invoke("variables", { filePath: "n.ipynb" }, { ...ctx, pluginOptions: {} })
    expect(result.output).toContain("warmKernel")
    expect(asks).toHaveLength(0)
  })

  it("enforces read and shell even on an empty notebook and propagates denial before probing", async () => {
    const denial = new Error("rejected by user")
    const context = { ...ctx, ask: async (input: ToolAskInput) => {
      asks.push(input)
      if (input.permission === "shell") throw denial
    } }
    await expect(invoke("eval", { filePath: "n.ipynb", code: "1 + 1" }, context)).rejects.toThrow("rejected by user")
    expect(asks.map(a => a.permission)).toEqual(["read", "shell"])
    expect(asks[1]?.metadata.action).toBe("ipynb_eval")
    expect(asks[1]?.metadata.code).toBe("1 + 1")
  })

  it("asks for access to the connection file, without including its contents", async () => {
    const connectionFile = path.join(dir, "kernel-test.json")
    fs.writeFileSync(connectionFile, JSON.stringify({ key: "SECRET" }))
    const canonicalConnectionFile = canonicalPath(connectionFile)
    const context = { ...ctx, ask: async (input: ToolAskInput) => {
      asks.push(input)
      if (input.permission === "shell") throw new Error("denied")
    } }
    await expect(invoke("kernel", { action: "attach", filePath: "n.ipynb", connectionFile }, context)).rejects.toThrow("denied")
    expect(asks.some(a => a.permission === "read" && a.patterns.includes(canonicalConnectionFile))).toBe(true)
    expect(asks.at(-1)?.patterns).toContain(canonicalConnectionFile)
    expect(JSON.stringify(asks)).not.toContain("SECRET")
  })

  it("discovers connection file candidates without reading their secrets", async () => {
    const previous = process.env.JUPYTER_RUNTIME_DIR
    process.env.JUPYTER_RUNTIME_DIR = dir
    try {
      const connectionFile = path.join(dir, "kernel-test.json")
      fs.writeFileSync(connectionFile, '{"key":"SECRET"}')
      fs.writeFileSync(path.join(dir, "other.json"), "{}")
      const result = await invoke("kernel", { action: "discover" })
      expect(result.metadata?.available).toEqual([{ connectionFile: canonicalPath(connectionFile) }])
      expect(asks[0]?.permission).toBe("read")
      expect(asks[0]?.patterns).toContain(canonicalPath(dir))
      expect(JSON.stringify(result)).not.toContain("SECRET")
    } finally {
      if (previous === undefined) delete process.env.JUPYTER_RUNTIME_DIR
      else process.env.JUPYTER_RUNTIME_DIR = previous
    }
  })

  it("uses a server-scoped token only for the configured Jupyter base URL, never in results", async () => {
    const previous = [process.env.OPENCODE_IPYNB_JUPYTER_URL, process.env.OPENCODE_IPYNB_JUPYTER_TOKEN]
    const requests: Array<[string | undefined, string | undefined]> = []
    const server = createServer((request, response) => {
      requests.push([request.url, request.headers.authorization])
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify(
        request.url?.endsWith("/api/kernels")
          ? []
          : [{ path: "train.ipynb", kernel: { id: "id1", name: "python3", key: "SECRET" } }]
      ))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const serverUrl = `${origin}/user/me`
      process.env.OPENCODE_IPYNB_JUPYTER_URL = serverUrl
      process.env.OPENCODE_IPYNB_JUPYTER_TOKEN = "SECRET"
      const result = await invoke("kernel", { action: "discover", serverUrl })
      expect(result.metadata?.available).toMatchObject([{ kernelId: "id1", kernelName: "python3", filePath: "train.ipynb" }])
      await invoke("kernel", { action: "discover", serverUrl: origin })
      expect(requests).toHaveLength(4)
      expect(requests).toEqual(expect.arrayContaining([
        ["/user/me/api/sessions", "token SECRET"],
        ["/user/me/api/kernels", "token SECRET"],
        ["/api/sessions", undefined],
        ["/api/kernels", undefined]
      ]))
      expect(JSON.stringify([result, asks])).not.toContain("SECRET")
      expect(asks[0]?.patterns).toContain(serverUrl)
    } finally {
      server.close()
      for (const [i, key] of ["OPENCODE_IPYNB_JUPYTER_URL", "OPENCODE_IPYNB_JUPYTER_TOKEN"].entries()) {
        if (previous[i] === undefined) delete process.env[key]
        else process.env[key] = previous[i]
      }
    }
  })
})
