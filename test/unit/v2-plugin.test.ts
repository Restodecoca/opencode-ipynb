import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { z } from "zod"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import plugin from "../../src/plugin.js"
import { registerV2Tools, resolveSessionLocation, toV2Result, toV2Tool, type V2ToolRegistration } from "../../src/plugin-v2.js"
import { tool, type ToolContext } from "../../src/tool.js"
import { ipynbEditTool } from "../../src/tools/edit.js"
import { buildNotebookVirtualDocument } from "../../src/lsp.js"
import { materializeVirtualDocument } from "../../src/virtual-materialize/index.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { realHelperEnabled, requirePythonExecutable, symlinkAvailable } from "../helpers.js"

const TOOL_NAMES = [
  "ipynb_inspect",
  "ipynb_read",
  "ipynb_edit",
  "ipynb_cell_insert",
  "ipynb_cell_delete",
  "ipynb_cell_move",
  "ipynb_run",
  "ipynb_outputs",
  "ipynb_clean",
  "ipynb_export",
  "ipynb_doctor",
  "ipynb_repro",
  "ipynb_kernel",
  "ipynb_variables",
  "ipynb_eval",
  "ipynb_watch",
  "ipynb_state",
  "ipynb_profile",
  "ipynb_history",
  "ipynb_debug",
  "ipynb_lsp",
  "ipynb_create",
  "ipynb_import"
] as const

const EXPECTED_PERMISSIONS: Record<(typeof TOOL_NAMES)[number], string | undefined> = {
  ipynb_inspect: "read",
  ipynb_read: "read",
  ipynb_edit: "edit",
  ipynb_cell_insert: "edit",
  ipynb_cell_delete: "edit",
  ipynb_cell_move: "edit",
  ipynb_run: "shell",
  ipynb_outputs: undefined,
  ipynb_clean: "edit",
  ipynb_export: undefined,
  ipynb_doctor: undefined,
  ipynb_repro: "read",
  ipynb_kernel: undefined,
  ipynb_variables: "shell",
  ipynb_eval: "shell",
  ipynb_watch: "shell",
  ipynb_state: "shell",
  ipynb_profile: "shell",
  ipynb_history: "shell",
  ipynb_debug: "shell",
  ipynb_lsp: "lsp",
  ipynb_create: "edit",
  ipynb_import: undefined
}

interface CapturedTool {
  name: string
  description: string
  input: { type?: string; properties?: Record<string, { type?: string }> }
  options?: { permission?: string; codemode?: boolean }
  execute: (input: unknown, context: unknown) => Promise<{
    content: unknown
    metadata?: Record<string, unknown>
  }>
}

interface PermissionCall {
  sessionID: string
  agent?: string
  source?: { type: string; messageID: string; id: string }
  action: string
  resources: ReadonlyArray<string>
  save?: ReadonlyArray<string>
  metadata?: Record<string, unknown>
}

interface CapturedSetup {
  rpc: Array<{
    definition: { id?: string }
    handlers: Record<string, (input: unknown, context?: unknown) => Promise<unknown>>
  }>
  hooks: Array<{ name: string; callback: (event: unknown) => Promise<void> | void }>
  emitted: Array<{ name: string; data: unknown }>
  emit?: (name: string, data: unknown) => Promise<void>
  sessionDirectory?: string
  onHookDispose?: () => void
}

const makeContext = (
  captured: CapturedTool[],
  permissionCalls: PermissionCall[] = [],
  disposed: { value: boolean } = { value: false },
  options: Record<string, unknown> = {},
  setup?: CapturedSetup
) => ({
  location: {
    directory: "/session-dir",
    project: { directory: "/workspace", canonical: "/workspace-main" }
  },
  options,
  permission: {
    assert: async (input: PermissionCall) => {
      permissionCalls.push(input)
    }
  },
  session: {
    get: async ({ sessionID: _sessionID }: { sessionID: string }) => ({
      location: { directory: setup?.sessionDirectory ?? "/session-dir" }
    })
  },
  rpc: {
    register: async (
      definition: { id?: string },
      handlers: Record<string, (input: unknown, context?: unknown) => Promise<unknown>>
    ) => {
      setup?.rpc.push({ definition, handlers })
      return {
        dispose: async () => {},
        events: {
          emit: async (name: string, data: unknown) => {
            if (setup?.emit !== undefined) {
              await setup.emit(name, data)
            }
            setup?.emitted.push({ name, data })
          }
        }
      }
    }
  },
  tool: {
    transform: async (
      callback: (editor: {
        add: (tool: CapturedTool) => void
        namespace: () => void
      }) => void
    ) => {
      callback({
        add: (registered) => captured.push(registered),
        namespace: () => {}
      })
      return {
        dispose: async () => {
          disposed.value = true
        }
      }
    },
    hook: async (
      name: string,
      callback: (event: unknown) => Promise<void> | void
    ) => {
      setup?.hooks.push({ name, callback })
      return {
        dispose: async () => {
          setup?.onHookDispose?.()
        }
      }
    }
  }
})

const makeToolContext = () => {
  const controller = new AbortController()
  return {
    sessionID: "ses_1",
    messageID: "msg_1",
    agent: "build",
    id: "call_1",
    signal: controller.signal,
    progress: async () => {}
  }
}

const ENV_VARS = ["OPENCODE_IPYNB_OPTIONS", "OPENCODE_IPYNB_PYTHON"] as const
const ORIGINAL_ENV = Object.fromEntries(ENV_VARS.map((key) => [key, process.env[key]]))

const restoreEnv = () => {
  for (const key of ENV_VARS) {
    const value = ORIGINAL_ENV[key]
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

describe("V2 plugin entrypoint", () => {
  beforeEach(restoreEnv)
  afterEach(restoreEnv)

  it("default export is a V2 definition only", () => {
    expect(typeof plugin).toBe("object")
    expect(plugin.id).toBe("opencode-ipynb")
    expect(typeof plugin.setup).toBe("function")
    expect("server" in plugin).toBe(false)
  })

  it("setup registers all notebook tools with JSON Schema inputs", async () => {
    const captured: CapturedTool[] = []
    const cleanup = await plugin.setup(makeContext(captured) as never)

    expect(captured.map((entry) => entry.name).sort()).toEqual([...TOOL_NAMES].sort())
    for (const entry of captured) {
      expect(entry.description.length).toBeGreaterThan(0)
      expect(entry.input.type).toBe("object")
      expect(typeof entry.execute).toBe("function")
    }
    expect(captured.find((entry) => entry.name === "ipynb_read")?.input.properties?.filePath?.type).toBe("string")
    for (const entry of captured) {
      const input = entry.input as {
        anyOf?: Array<{
          properties?: Record<string, unknown>
          required?: string[]
        }>
      }
      for (const branch of input.anyOf ?? []) {
        for (const name of branch.required ?? []) {
          expect(Object.hasOwn(branch.properties ?? {}, name)).toBe(true)
        }
      }
    }
    expect(typeof cleanup).toBe("function")
  })

  it("maps every tool to its V2 permission name", async () => {
    const captured: CapturedTool[] = []
    await plugin.setup(makeContext(captured) as never)

    for (const name of TOOL_NAMES) {
      const entry = captured.find((candidate) => candidate.name === name)
      expect(entry?.options?.permission).toBe(EXPECTED_PERMISSIONS[name])
      expect(entry?.options?.codemode).toBe(false)
    }
  })

  it.skipIf(!realHelperEnabled())("publishes kernel identity only to the owning session with notebook access", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-rpc-live-"))
    const filePath = path.join(dir, "live.ipynb")
    fs.writeFileSync(filePath, JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }))
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [], sessionDirectory: dir }
    const ctx = makeContext([], [], undefined, { warmKernel: true, pythonPath: requirePythonExecutable() }, setup)
    ctx.location.directory = ctx.location.project.directory = dir
    const cleanup = await plugin.setup(ctx as never)
    try {
      const request = (sessionID: string, action: string) =>
        setup.rpc[0]!.handlers.kernel!({ sessionID, action, filePath }, { signal: new AbortController().signal })
      expect(await request("ses_live", "start")).toMatchObject({
        selected: filePath, kernels: [{ kind: "managed", kernelSession: expect.any(String) }]
      })
      expect(setup.emitted).toContainEqual({ name: "kernelChanged", data: { sessionID: "ses_live" } })
      expect(await request("ses_other", "snapshot")).toEqual({ enabled: true, kernels: [] })
      ctx.permission.assert = async () => { throw new Error("read denied") }
      expect(await request("ses_live", "snapshot")).toMatchObject({ kernels: [], error: "read denied" })
    } finally {
      await cleanup?.()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it("routes the kernel RPC through the current session and the host's permission domain", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-session-rpc-"))
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [], sessionDirectory: dir }
    const calls: PermissionCall[] = []
    const ctx = makeContext([], calls, undefined, { warmKernel: true }, setup)
    ctx.location.directory = ctx.location.project.directory = dir
    const cleanup = await plugin.setup(ctx as never)
    try {
      const kernel = setup.rpc[0]!.handlers.kernel
      expect(typeof kernel).toBe("function")
      const request = (action: string, extra: object = {}) =>
        kernel!({ sessionID: "ses_tui", action, ...extra }, { signal: new AbortController().signal })
      expect(await request("snapshot")).toEqual({ enabled: true, kernels: [] })
      expect(calls).toHaveLength(0)
      await request("shutdown", { filePath: "test.ipynb" })
      expect(calls.at(-1)).toMatchObject({ action: "shell", sessionID: "ses_tui" })
      expect(calls.at(-1)?.resources).toContain(path.join(dir, "test.ipynb"))
      expect(calls.at(-1)?.source).toBeUndefined()
      const invalid = await request("attach", { filePath: "test.ipynb", serverUrl: "https://example.org/?token=SECRET", kernelId: "abc" })
      expect(invalid).toHaveProperty("error")
      expect(JSON.stringify([invalid, calls])).not.toContain("SECRET")
    } finally {
      await cleanup?.()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("aborts in-flight kernel RPCs before waiting for them during cleanup", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-rpc-cleanup-"))
    fs.writeFileSync(
      path.join(dir, "n.ipynb"),
      JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] })
    )
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [], sessionDirectory: dir }
    const calls: PermissionCall[] = []
    let entered!: () => void
    const permissionEntered = new Promise<void>((resolve) => { entered = resolve })
    let releasePermission!: () => void
    const permissionReleased = new Promise<void>((resolve) => { releasePermission = resolve })
    const ctx = makeContext([], calls, undefined, { warmKernel: true }, setup)
    ctx.location.directory = ctx.location.project.directory = dir
    ctx.permission.assert = async (input: PermissionCall) => {
      calls.push(input)
      entered()
      await permissionReleased
    }
    const cleanup = await plugin.setup(ctx as never)
    let timer: NodeJS.Timeout | undefined
    try {
      const kernel = setup.rpc[0]!.handlers.kernel
      const pending = Promise.resolve(kernel!(
        { sessionID: "ses_cleanup_blocked", action: "start", filePath: "n.ipynb" },
        { signal: new AbortController().signal }
      ))
      await permissionEntered
      const disposing = Promise.resolve(cleanup?.())
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup timed out")), 1_000)
      })
      await Promise.race([disposing, timeout])
      releasePermission()
      expect(await pending).toMatchObject({ kernels: [], error: expect.any(String) })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      releasePermission()
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("completes cleanup while an execute.after hook waits in permission", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-cleanup-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" }]
    }))
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const calls: PermissionCall[] = []
    const ctx = makeContext([], calls, undefined, { lspDiagnostics: true }, setup)
    ctx.location.directory = ctx.location.project.directory = dir
    let entered!: () => void
    const permissionEntered = new Promise<void>((resolve) => { entered = resolve })
    let releasePermission!: () => void
    const permissionReleased = new Promise<void>((resolve) => { releasePermission = resolve })
    ctx.permission.assert = async (input: PermissionCall) => {
      calls.push(input)
      entered()
      await permissionReleased
    }
    const cleanup = await plugin.setup(ctx as never)
    let timer: NodeJS.Timeout | undefined
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const pending = Promise.resolve(hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_hook_cleanup",
        status: "completed",
        input: { filePath: file },
        result: { content: "Edited", metadata: { changed: true, cellType: "code", sourceChanged: true } }
      }))
      await permissionEntered
      const disposing = Promise.resolve(cleanup?.())
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup timed out")), 1_000)
      })
      await Promise.race([disposing, timeout])
      releasePermission()
      await pending
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      releasePermission()
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("completes cleanup while a V2 tool waits in permission", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-tool-cleanup-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" }]
    }))
    const captured: CapturedTool[] = []
    const ctx = makeContext(captured)
    ctx.location.directory = ctx.location.project.directory = dir
    let entered!: () => void
    const permissionEntered = new Promise<void>((resolve) => { entered = resolve })
    let releasePermission!: () => void
    const permissionReleased = new Promise<void>((resolve) => { releasePermission = resolve })
    ctx.permission.assert = async () => {
      entered()
      await permissionReleased
    }
    const cleanup = await plugin.setup(ctx as never)
    let timer: NodeJS.Timeout | undefined
    try {
      const read = captured.find((entry) => entry.name === "ipynb_read")
      const pending = Promise.resolve(read!.execute(
        { filePath: file, cellIndex: 0 },
        {
          sessionID: "ses_tool_cleanup",
          messageID: "msg",
          agent: "build",
          id: "call",
          signal: new AbortController().signal,
          progress: async () => {}
        }
      )).catch((error: unknown) => error)
      await permissionEntered
      const disposing = Promise.resolve(cleanup?.())
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup timed out")), 1_000)
      })
      await Promise.race([disposing, timeout])
      releasePermission()
      await pending
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      releasePermission()
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses new V2 tool calls after cleanup started", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-tool-after-cleanup-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" }]
    }))
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const ctx = makeContext(captured, [], undefined, { lspDiagnostics: true }, setup)
    ctx.location.directory = ctx.location.project.directory = dir
    let entered!: () => void
    const permissionEntered = new Promise<void>((resolve) => { entered = resolve })
    let releasePermission!: () => void
    const permissionReleased = new Promise<void>((resolve) => { releasePermission = resolve })
    ctx.permission.assert = async () => {
      entered()
      await permissionReleased
    }
    const cleanup = await plugin.setup(ctx as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const pending = Promise.resolve(hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_after_cleanup",
        status: "completed",
        input: { filePath: file },
        result: { content: "Edited", metadata: { changed: true, cellType: "code", sourceChanged: true } }
      }))
      await permissionEntered
      const disposing = Promise.resolve(cleanup?.())
      await new Promise((resolve) => setTimeout(resolve, 50))
      const read = captured.find((entry) => entry.name === "ipynb_read")
      const result = await read!.execute(
        { filePath: file, cellIndex: 0 },
        {
          sessionID: "ses_after_cleanup",
          messageID: "msg",
          agent: "build",
          id: "call",
          signal: new AbortController().signal,
          progress: async () => {}
        }
      )
      expect(result.metadata?.error).toBe(true)
      releasePermission()
      await Promise.allSettled([pending, disposing])
    } finally {
      releasePermission()
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("disposes plugin registrations on cleanup", async () => {
    const captured: CapturedTool[] = []
    const disposed = { value: false }
    const cleanup = await plugin.setup(
      makeContext(captured, [], disposed) as never
    )

    expect(typeof cleanup).toBe("function")
    await (cleanup as () => Promise<void>)()
    expect(disposed.value).toBe(true)
  })

  it("runs plugin cleanup once when invoked concurrently", async () => {
    const captured: CapturedTool[] = []
    const context = makeContext(captured)
    let disposeCalls = 0
    context.tool.transform = async (callback) => {
      callback({
        add: (entry) => captured.push(entry),
        namespace: () => {}
      })
      return {
        dispose: async () => {
          disposeCalls += 1
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    }
    const cleanup = await plugin.setup(context as never)
    expect(typeof cleanup).toBe("function")
    await Promise.all([cleanup!(), cleanup!()])
    expect(disposeCalls).toBe(1)
  })

  it("rejects invalid plugin options during setup", async () => {
    const captured: CapturedTool[] = []
    await expect(
      plugin.setup(
        makeContext(captured, [], { value: false }, {
          defaultTimeoutMs: -1
        }) as never
      )
    ).rejects.toThrow()
  })

  it.skipIf(process.platform === "win32")("scavenges stale sidecars and diagnostics temps on startup", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-startup-scavenge-"))
    const sidecar = path.join(dir, "opencode-ipynb-lsp-0123456789abcdef.py")
    const content = "x = 1"
    fs.writeFileSync(sidecar, content)
    const hash = createHash("sha256").update(content).digest("hex")
    const token = `2147483647-s0-${"a".repeat(16)}`
    const owners = path.join(dir, ".opencode", "ipynb-lsp", "owners")
    fs.mkdirSync(owners, { recursive: true })
    fs.writeFileSync(
      path.join(owners, `${token}.json`),
      JSON.stringify({
        version: 1,
        token,
        pid: 2147483647,
        start: "s0",
        sidecars: [{ path: path.basename(sidecar), hash }]
      })
    )
    const staleDiag = path.join(dir, "opencode-ipynb-diag-0123456789abcdef.py")
    fs.writeFileSync(staleDiag, "stale diagnostics")
    fs.chmodSync(staleDiag, 0o600)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(staleDiag, old, old)
    const captured: CapturedTool[] = []
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      expect(fs.existsSync(sidecar)).toBe(false)
      expect(fs.existsSync(staleDiag)).toBe(false)
      expect(fs.existsSync(owners)).toBe(false)
    } finally {
      await cleanup?.()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("V2 tool adapter", () => {
  it("strips undefined metadata values recursively so the host keeps the result", () => {
    expect(
      toV2Result({
        output: "x",
        metadata: {
          absent: undefined,
          nested: { absent: undefined, kept: 1 },
          list: [1, undefined, 2]
        }
      }).metadata
    ).toEqual({ nested: { kept: 1 }, list: [1, 2] })
  })

  it("converts tool results into V2 content, files, and metadata", async () => {
    const captured: { input: { name: string; greeting: string }; context: ToolContext }[] = []
    const definition = tool({
      description: "Synthetic tool",
      args: {
        name: z.string(),
        greeting: z.string().optional().default("hi")
      },
      async execute(input, context) {
        captured.push({ input, context })
        return {
          title: "Synthetic",
          output: `Hello ${input.name}`,
          metadata: { ok: true },
          attachments: [
            {
              type: "file" as const,
              mime: "image/png",
              url: "data:image/png;base64,AAA",
              filename: "chart.png"
            },
            {
              type: "file" as const,
              mime: "image/svg+xml",
              url: "data:image/svg+xml;base64,BBB"
            }
          ]
        }
      }
    })

    const registered: CapturedTool[] = []
    const context = makeContext(registered)
    await registerV2Tools(
      context as never,
      [{ name: "synthetic", definition }] as V2ToolRegistration[]
    )

    const v2Context = makeToolContext()
    const result = await registered[0]!.execute({ name: "Ada" }, v2Context)

    expect(result.content).toEqual([
      { type: "text", text: "Hello Ada" },
      { type: "file", uri: "data:image/png;base64,AAA", mime: "image/png", name: "chart.png" },
      { type: "file", uri: "data:image/svg+xml;base64,BBB", mime: "image/svg+xml" }
    ])
    expect(result.metadata).toEqual({ ok: true, title: "Synthetic" })
    expect(captured[0]!.input.greeting).toBe("hi")
    expect(captured[0]!.context.directory).toBe("/session-dir")
    expect(captured[0]!.context.worktree).toBe("/workspace")
    expect(captured[0]!.context.sessionID).toBe("ses_1")
    expect(captured[0]!.context.abort.aborted).toBe(false)
    expect(v2Context.signal.aborted).toBe(false)
  })

  it("returns a plain string when the tool returns one", () => {
    expect(toV2Result("plain")).toEqual({ content: "plain" })
  })

  it("keeps drained warnings when a tool throws", async () => {
    const definition = tool({
      description: "Throws after warning",
      args: {},
      async execute(_input, context) {
        context.warningSink?.add({
          source: "cleanup",
          message: "warn",
          detail: "detail"
        })
        throw new Error("boom")
      }
    })
    const registered: CapturedTool[] = []
    await registerV2Tools(makeContext(registered) as never, [
      { name: "thrower", definition }
    ])
    await expect(
      registered[0]!.execute({}, makeToolContext())
    ).rejects.toThrow("boom\n\nwarning [cleanup]: warn (detail)")
  })

  it("passes the plugin instance options through the tool context", async () => {
    let seen: unknown
    const definition = tool({
      description: "Reads options",
      args: {},
      async execute(_input, context) {
        seen = context.pluginOptions
        return "ok"
      }
    })

    const registered: CapturedTool[] = []
    const context = makeContext(registered, [], { value: false }, {
      pythonPath: "/opt/python",
      warmKernel: true
    })
    await registerV2Tools(context as never, [{ name: "options", definition }])

    await registered[0]!.execute({}, makeToolContext())
    expect(seen).toEqual({ pythonPath: "/opt/python", warmKernel: true })
  })

  it("routes ctx.ask through ctx.permission.assert with V2 action names", async () => {
    const permissionCalls: PermissionCall[] = []
    const definition = tool({
      description: "Asks",
      args: { value: z.string() },
      async execute(input, context) {
        await context.ask({
          permission: "bash",
          patterns: ["/usr/bin/python", "/work/helper.py"],
          always: ["/work/notebook.ipynb"],
          metadata: { filePath: "/work/notebook.ipynb" }
        })
        return input.value
      }
    })

    const registered: CapturedTool[] = []
    await registerV2Tools(
      makeContext(registered, permissionCalls) as never,
      [{ name: "runner", definition, permission: "shell" }]
    )

    const result = await registered[0]!.execute({ value: "ok" }, makeToolContext())

    expect(result.content).toBe("ok")
    expect(permissionCalls).toHaveLength(1)
    expect(permissionCalls[0]).toEqual({
      sessionID: "ses_1",
      agent: "build",
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
      action: "shell",
      resources: ["/usr/bin/python", "/work/helper.py"],
      save: ["/work/notebook.ipynb"],
      metadata: { filePath: "/work/notebook.ipynb" }
    })
  })

  it("reports validation errors as tool content", async () => {
    const definition = tool({
      description: "Needs a name",
      args: { name: z.string() },
      async execute(input) {
        return input.name
      }
    })

    const registered: CapturedTool[] = []
    await registerV2Tools(makeContext(registered) as never, [
      { name: "needs_name", definition }
    ])

    const result = await registered[0]!.execute({}, makeToolContext())
    expect(String(result.content)).toStartWith("Error:")
    expect(result.metadata?.error).toBe(true)
  })

  it("fails closed when a session location cannot be resolved", async () => {
    const context = {
      location: { directory: "/plugin", project: { directory: "/workspace" } }
    } as never
    await expect(resolveSessionLocation(context, "ses_1")).rejects.toThrow()
  })

  it("calls the registration disposer once when disposed concurrently", async () => {
    const context = makeContext([])
    let disposeCalls = 0
    context.tool.transform = async (callback) => {
      callback({
        add: () => {},
        namespace: () => {}
      })
      return {
        dispose: async () => {
          disposeCalls += 1
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    }
    const registration = await registerV2Tools(context as never, [
      {
        name: "concurrent_dispose_probe",
        definition: tool({
          description: "Concurrent dispose probe",
          args: {},
          async execute() {
            return "ok"
          }
        })
      }
    ])
    await Promise.all([registration.dispose(), registration.dispose()])
    expect(disposeCalls).toBe(1)
  })

  it("refuses a captured tool executor after its registration is disposed", async () => {
    let calls = 0
    const definition = tool({
      description: "Lifecycle probe",
      args: {},
      async execute() {
        calls += 1
        return "ran"
      }
    })
    const registered: CapturedTool[] = []
    const registration = await registerV2Tools(makeContext(registered) as never, [
      { name: "lifecycle_probe", definition }
    ])
    await registration.dispose()
    const result = await registered[0]!.execute({}, makeToolContext())
    expect(calls).toBe(0)
    expect(result.metadata?.error).toBe(true)
    expect(String(result.content)).toContain("disposed")
  })

  it("does not execute a tool that was awaiting session lookup when disposed", async () => {
    let calls = 0
    let releaseSession!: () => void
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve
    })
    const definition = tool({
      description: "Suspended lifecycle probe",
      args: {},
      async execute() {
        calls += 1
        return "ran"
      }
    })
    const registered: CapturedTool[] = []
    const context = makeContext(registered) as {
      session: { get: (input: { sessionID: string }) => Promise<unknown> }
    } & Record<string, unknown>
    context.session.get = async () => {
      await sessionGate
      return { location: { directory: "/session-dir" } }
    }
    const registration = await registerV2Tools(context as never, [
      { name: "suspended_lifecycle_probe", definition }
    ])
    const pending = registered[0]!.execute({}, makeToolContext())
    await registration.dispose()
    releaseSession()
    const result = await pending
    expect(calls).toBe(0)
    expect(result.metadata?.error).toBe(true)
    expect(String(result.content)).toContain("disposed")
  })

  it("does not execute a tool aborted while awaiting session lookup", async () => {
    let calls = 0
    let releaseSession!: () => void
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve
    })
    const definition = tool({
      description: "Cancelled session lookup probe",
      args: {},
      async execute() {
        calls += 1
        return "ran"
      }
    })
    const registered: CapturedTool[] = []
    const context = makeContext(registered) as {
      session: { get: (input: { sessionID: string }) => Promise<unknown> }
    } & Record<string, unknown>
    context.session.get = async () => {
      await sessionGate
      return { location: { directory: "/session-dir" } }
    }
    await registerV2Tools(context as never, [
      { name: "cancelled_session_probe", definition }
    ])
    const controller = new AbortController()
    const pending = registered[0]!.execute(
      {},
      { ...makeToolContext(), signal: controller.signal }
    )
    controller.abort()
    const result = await pending
    releaseSession()
    expect(calls).toBe(0)
    expect(result.metadata?.error).toBe(true)
    expect(String(result.content)).toContain("cancelled")
  })

  it("removes the abort listener when the session lookup rejects", async () => {
    let calls = 0
    const definition = tool({
      description: "Rejecting session lookup probe",
      args: {},
      async execute() {
        calls += 1
        return "ran"
      }
    })
    const registered: CapturedTool[] = []
    const context = makeContext(registered) as {
      session: { get: (input: { sessionID: string }) => Promise<unknown> }
    } & Record<string, unknown>
    context.session.get = async () => {
      throw new Error("session lookup failed")
    }
    await registerV2Tools(context as never, [
      { name: "rejecting_session_probe", definition }
    ])
    let added = 0
    let removed = 0
    const signal = {
      aborted: false,
      addEventListener: () => {
        added += 1
      },
      removeEventListener: () => {
        removed += 1
      }
    } as unknown as AbortSignal
    await expect(
      registered[0]!.execute({}, { ...makeToolContext(), signal })
    ).rejects.toThrow("session lookup failed")
    expect(calls).toBe(0)
    expect(added).toBe(1)
    expect(removed).toBe(added)
  })

  it("reports progress callback failures to the warning sink", async () => {
    const sink = makeWarningSink()
    const info = toV2Tool(
      makeContext([]) as never,
      {
        name: "progress_probe",
        definition: tool({
          description: "Progress probe",
          args: {},
          async execute(_input, context) {
            context.metadata({ title: "probe" })
            return "ok"
          }
        })
      },
      {},
      sink
    )
    const result = await info.execute(
      {},
      {
        ...makeToolContext(),
        progress: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
          throw new Error("progress failed")
        }
      } as never
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(result.metadata?.error).toBeUndefined()
    expect(String(result.content)).toContain("warning [cleanup]")
    expect(String(result.content)).toContain("reporting tool progress")
    expect(sink.drain()).toEqual([])
  })

  it("declares the requested permission on the V2 definition", async () => {
    const definition = tool({
      description: "Writes",
      args: { value: z.string() },
      async execute(input) {
        return input.value
      }
    })

    const registered: CapturedTool[] = []
    await registerV2Tools(makeContext(registered) as never, [
      { name: "writer", definition, permission: "edit" }
    ])

    expect(registered[0]!.options?.permission).toBe("edit")
  })
})

describe("LSP integration", () => {
  it("exposes a virtual notebook document and emits changed after edits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
        cells: [
          {
            cell_type: "markdown",
            metadata: {},
            source: "# Title"
          },
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ["x = 1\n", "print(x)"]
          },
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "y = 2"
          }
        ]
      })
    )

    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: {
        directory: dir,
        project: { directory: dir, canonical: dir }
      }
    }
    const cleanup = await plugin.setup(context as never)

    try {
      const rpc = setup.rpc[0]
      expect(rpc?.definition.id).toBe("opencode-ipynb")
      const document = (await rpc?.handlers.document?.({ filePath: file }, {})) as {
        notebookUri: string
        languageId: string
        fileExtension?: string
        kernelName?: string
        text: string
        sanitizedText?: string
        cells: Array<{
          cellIndex: number
          cellType: string
          languageId: string
          text: string
          uri?: string
          startLine: number
          endLine: number
          lineCount: number
        }>
      }
      const notebookUri = pathToFileURL(fs.realpathSync.native(file)).href
      expect(document.notebookUri).toBe(notebookUri)
      expect(document.languageId).toBe("python")
      expect(document.fileExtension).toBe(".py")
      expect(document.kernelName).toBe("python3")
      expect(document.text).toBe("x = 1\nprint(x)\ny = 2")
      expect(document.sanitizedText).toBe("x = 1\nprint(x)\ny = 2")
      expect(document.cells).toEqual([
        {
          cellIndex: 1,
          cellType: "code",
          languageId: "python",
          text: "x = 1\nprint(x)",
          uri: `${notebookUri}#cell=1`,
          startLine: 0,
          endLine: 2,
          lineCount: 2
        },
        {
          cellIndex: 2,
          cellType: "code",
          languageId: "python",
          text: "y = 2",
          uri: `${notebookUri}#cell=2`,
          startLine: 2,
          endLine: 3,
          lineCount: 1
        }
      ])

      const firstNotebook = (await rpc?.handlers.notebookDocument?.(
        { filePath: file },
        {}
      )) as {
        filePath: string
        notebookDocument: {
          uri: string
          notebookType: string
          version: number
          cells: Array<{ kind: number; document: string }>
        }
        cellTextDocuments: Array<{
          uri: string
          languageId: string
          version: number
          text: string
        }>
      }
      expect(firstNotebook.filePath).toBe(fs.realpathSync.native(file))
      expect(firstNotebook.notebookDocument).toEqual({
        uri: notebookUri,
        notebookType: "jupyter-notebook",
        version: 1,
        cells: [
          { kind: 1, document: `${notebookUri}#cell-index=0` },
          { kind: 2, document: `${notebookUri}#cell-index=1` },
          { kind: 2, document: `${notebookUri}#cell-index=2` }
        ]
      })
      expect(firstNotebook.cellTextDocuments).toEqual([
        {
          uri: `${notebookUri}#cell-index=0`,
          languageId: "markdown",
          version: 1,
          text: "# Title"
        },
        {
          uri: `${notebookUri}#cell-index=1`,
          languageId: "python",
          version: 1,
          text: "x = 1\nprint(x)"
        },
        {
          uri: `${notebookUri}#cell-index=2`,
          languageId: "python",
          version: 1,
          text: "y = 2"
        }
      ])
      const secondNotebook = (await rpc?.handlers.notebookDocument?.(
        { filePath: file },
        {}
      )) as { notebookDocument: { version: number } }
      expect(secondNotebook.notebookDocument.version).toBe(2)

      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const sidecar = await materializeVirtualDocument(
        buildNotebookVirtualDocument(
          JSON.parse(fs.readFileSync(file, "utf8")) as never,
          { filePath: file }
        ),
        dir
      )
      const edited = JSON.parse(fs.readFileSync(file, "utf8")) as {
        cells: Array<{ source: string | string[] }>
      }
      edited.cells[2]!.source = "y = 3"
      fs.writeFileSync(file, JSON.stringify(edited))
      await hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result: { metadata: { changed: true, cellType: "code" } }
      })
      expect(setup.emitted).toEqual([{ name: "changed", data: { filePath: file } }])
      expect(fs.readFileSync(sidecar.path, "utf8")).toContain("y = 3")

      setup.emitted.length = 0
      await hook?.callback({
        tool: "ipynb_edit",
        status: "error",
        input: { filePath: file }
      })
      await hook?.callback({
        tool: "ipynb_cell_move",
        status: "completed",
        input: { filePath: file, fromIndex: 1, toIndex: 1 },
        result: { metadata: {} }
      })
      await hook?.callback({
        tool: "ipynb_outputs",
        status: "completed",
        input: { filePath: file, operation: "clear_all" },
        result: { metadata: { removedOutputs: 0, removedExecutionCounts: 0 } }
      })
      await hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result: { metadata: { error: true } }
      })
      await hook?.callback({ tool: "ipynb_read", status: "completed", input: { filePath: file } })
      expect(setup.emitted).toEqual([])

      await hook?.callback({
        tool: "ipynb_outputs",
        status: "completed",
        input: { filePath: file, operation: "clear_all" },
        result: { metadata: { removedOutputs: 1, removedExecutionCounts: 1 } }
      })
      expect(setup.emitted).toEqual([{ name: "changed", data: { filePath: file } }])

      setup.emitted.length = 0
      await hook?.callback({
        tool: "acme_ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result: { metadata: { cellType: "code" } }
      })
      await hook?.callback({
        tool: "third_party.ipynb_cell_move",
        status: "completed",
        input: { filePath: file, fromIndex: 0, toIndex: 1 },
        result: { metadata: { cellType: "code" } }
      })
      expect(setup.emitted).toEqual([])
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("uses the session directory when refreshing a notebook sidecar", async () => {
    const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-plugin-location-"))
    const sessionDir = path.join(pluginDir, "sub")
    fs.mkdirSync(sessionDir)
    const file = path.join(sessionDir, "notebook.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
        language_info: { name: "python", file_extension: ".py" }
      },
      cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" }]
    }))
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [], sessionDirectory: sessionDir }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: { directory: pluginDir, project: { directory: pluginDir, canonical: pluginDir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const sidecar = await materializeVirtualDocument(
        buildNotebookVirtualDocument(JSON.parse(fs.readFileSync(file, "utf8")) as never, { filePath: file }),
        sessionDir,
        { scope: context }
      )
      const edited = JSON.parse(fs.readFileSync(file, "utf8")) as { cells: Array<{ source: string }> }
      edited.cells[0]!.source = "x = 2"
      fs.writeFileSync(file, JSON.stringify(edited))
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: file },
        result: { metadata: { changed: true, cellType: "code" } }
      })
      expect(fs.readFileSync(sidecar.path, "utf8")).toContain("x = 2")
      expect(setup.emitted).toEqual([{ name: "changed", data: { filePath: file } }])
      await cleanup?.()
      expect(fs.existsSync(sidecar.path)).toBe(false)
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(pluginDir, { recursive: true, force: true })
      fs.rmSync(sessionDir, { recursive: true, force: true })
    }
  })

  it("skips sidecar refresh and pyright for output-clearing edits but not source edits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-source-change-"))
    const file = path.join(dir, "notebook.ipynb")
    const notebookText = (source: string): string =>
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
        cells: [
          {
            cell_type: "code",
            execution_count: 1,
            metadata: {},
            outputs: [{ output_type: "stream", name: "stdout", text: "1\n" }],
            source
          }
        ]
      })
    fs.writeFileSync(file, notebookText("x = 1"))
    const windows = process.platform === "win32"
    const fake = path.join(dir, windows ? "fake-pyright.cmd" : "fake-pyright")
    const log = path.join(dir, "pyright.log")
    if (windows) {
      fs.writeFileSync(
        fake,
        `@echo off\r\necho called>>"${log.replace(/\\/g, "/")}"\r\necho {"generalDiagnostics":[]}\r\n`,
        "utf8"
      )
    } else {
      fs.writeFileSync(
        fake,
        `#!/bin/sh\nprintf 'called\\n' >> ${JSON.stringify(log)}\necho '{"generalDiagnostics":[]}'\n`,
        "utf8"
      )
      fs.chmodSync(fake, 0o755)
    }
    const captured: CapturedTool[] = []
    const permissionCalls: PermissionCall[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [], sessionDirectory: dir }
    const context = {
      ...makeContext(
        captured,
        permissionCalls,
        { value: false },
        { lspDiagnostics: true, pyrightPath: fake },
        setup
      ),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const sidecar = await materializeVirtualDocument(
        buildNotebookVirtualDocument(
          JSON.parse(fs.readFileSync(file, "utf8")) as never,
          { filePath: file }
        ),
        dir
      )
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const outputEdit = {
        content: "Edited",
        metadata: {
          changed: true,
          cellType: "code",
          sourceChanged: false,
          clearedOutputs: true
        }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: file },
        result: outputEdit
      })
      expect(permissionCalls).toEqual([])
      expect(fs.existsSync(log)).toBe(false)

      fs.writeFileSync(file, notebookText("y = 2"))
      const sourceEdit = {
        content: "Edited",
        metadata: {
          changed: true,
          cellType: "code",
          sourceChanged: true,
          clearedOutputs: true
        }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: file },
        result: sourceEdit
      })
      expect(
        permissionCalls.some(
          (call) => call.metadata?.operation === "materialize-refresh"
        )
      ).toBe(true)
      expect(fs.readFileSync(sidecar.path, "utf8")).toContain("y = 2")
      expect(fs.existsSync(log)).toBe(true)
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps the changed event when the session lookup fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-session-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{ cell_type: "markdown", metadata: {}, source: "# Title" }]
      })
    )
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    context.session.get = async () => {
      throw new Error("session lookup failed")
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result: {
        output: string
        metadata: Record<string, unknown>
      } = {
        output: "ok",
        metadata: { changed: true, cellType: "markdown" }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: file },
        result
      })
      expect(setup.emitted).toEqual([
        { name: "changed", data: { filePath: file } }
      ])
      const warnings = result.metadata["notebookWarnings"] as
        | Array<{ source: string }>
        | undefined
      expect(warnings?.some((warning) => warning.source === "session-lookup")).toBe(
        true
      )
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!symlinkAvailable)("refreshes from the canonical result path, not a swapped alias", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-alias-"))
    const real = path.join(dir, "a.ipynb")
    const other = path.join(dir, "b.ipynb")
    const link = path.join(dir, "link.ipynb")
    const notebookFor = (source: string): string =>
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
        cells: [
          { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source }
        ]
      })
    fs.writeFileSync(real, notebookFor("x = 1"))
    fs.writeFileSync(other, '{ "cells": [ AWS_SECRET_ACCESS_KEY_HOOK_SUPERSECRET_999 ]')
    fs.symlinkSync(real, link)
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = {
      rpc: [],
      hooks: [],
      emitted: [],
      sessionDirectory: dir
    }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const sidecar = await materializeVirtualDocument(
        buildNotebookVirtualDocument(JSON.parse(fs.readFileSync(real, "utf8")) as never, {
          filePath: real
        }),
        dir
      )
      fs.writeFileSync(real, notebookFor("x = 2"))
      fs.rmSync(link)
      fs.symlinkSync(other, link)
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result = {
        output: "ok",
        metadata: { changed: true, cellType: "code", filePath: real }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: link },
        result
      })
      expect(setup.emitted).toEqual([{ name: "changed", data: { filePath: real } }])
      expect(fs.readFileSync(sidecar.path, "utf8")).toContain("x = 2")
      expect(JSON.stringify(result)).not.toContain("AWS_SECRET_ACCESS_KEY")
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("drains an in-flight hook before disposing its registration", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-lifecycle-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "markdown", metadata: {}, source: "# Title" }]
    }))
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    let hookDisposed = false
    setup.onHookDispose = () => { hookDisposed = true }
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    setup.emit = async () => {
      entered()
      await gate
    }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const pending = Promise.resolve(hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result: { metadata: { changed: true, cellType: "markdown" } }
      }))
      await started
      const disposing = Promise.resolve(cleanup?.())
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      expect(hookDisposed).toBe(false)
      release()
      await pending
      await disposing
      expect(hookDisposed).toBe(true)
    } finally {
      release()
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("waits for the changed event before completing the hook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-changed-wait-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "markdown", metadata: {}, source: "# Title" }]
    }))
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    setup.emit = async () => {
      entered()
      await gate
    }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      let completed = false
      const pending = Promise.resolve(hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result: { metadata: { changed: true, cellType: "code" } }
      })).then(() => { completed = true })
      await started
      const completedBeforeRelease = await Promise.race([
        pending.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 50))
      ])
      expect(completedBeforeRelease).toBe(false)
      release()
      await pending
      expect(completed).toBe(true)
      expect(setup.emitted).toEqual([{ name: "changed", data: { filePath: file } }])
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("attaches a changed-event emission failure to the result", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-changed-fail-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [{ cell_type: "markdown", metadata: {}, source: "# Title" }]
    }))
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = {
      rpc: [],
      hooks: [],
      emitted: [],
      emit: async () => { throw new Error("changed emit failed") }
    }
    const context = {
      ...makeContext(captured, [], { value: false }, { lspDiagnostics: false }, setup),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result: { content: string; metadata: Record<string, unknown> } = {
        content: "Edited",
        metadata: { changed: true, cellType: "markdown" }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result
      })
      expect(result.metadata.notebookWarnings).toEqual([
        expect.objectContaining({ source: "cleanup", message: "changed emit failed" })
      ])
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("RPC document errors", () => {
  const setupRpc = async (signal = new AbortController().signal) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-rpc-errors-"))
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const context = {
      ...makeContext([], [], { value: false }, { lspDiagnostics: false }, setup),
      location: {
        directory: dir,
        project: { directory: dir, canonical: dir }
      }
    }
    const cleanup = await plugin.setup(context as never)
    const dispose = typeof cleanup === "function" ? cleanup : async () => {}
    const document = setup.rpc[0]!.handlers.document!
    const notebookDocument = setup.rpc[0]!.handlers.notebookDocument!
    const errors: Array<{ code: string; message: string; data: unknown }> = []
    const rpcContext = {
      signal,
      error: (code: string, message: string, data: unknown) => {
        errors.push({ code, message, data })
        return { error: code, message, data }
      }
    }
    return {
      dir,
      cleanup: dispose,
      errors,
      call: (filePath: string) => document({ filePath }, rpcContext),
      callNotebook: (filePath: string) => notebookDocument({ filePath }, rpcContext)
    }
  }

  it("returns outside_worktree for a path outside the session root", async () => {
    const rpc = await setupRpc()
    try {
      const result = await rpc.call(path.join(rpc.dir, "..", "outside.ipynb"))
      expect(result).toEqual({
        error: "outside_worktree",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      expect(rpc.errors[0]?.code).toBe("outside_worktree")
      expect(rpc.errors[0]?.data).toEqual({ message: rpc.errors[0]?.message })
    } finally {
      await rpc.cleanup()
      fs.rmSync(rpc.dir, { recursive: true, force: true })
    }
  })

  it("returns not_found for a missing notebook inside the session root", async () => {
    const rpc = await setupRpc()
    try {
      const result = await rpc.call(path.join(rpc.dir, "missing.ipynb"))
      expect(result).toEqual({
        error: "not_found",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      expect(rpc.errors[0]?.code).toBe("not_found")
      expect(rpc.errors[0]?.data).toEqual({ message: rpc.errors[0]?.message })
    } finally {
      await rpc.cleanup()
      fs.rmSync(rpc.dir, { recursive: true, force: true })
    }
  })

  it("returns invalid_notebook for malformed JSON inside the session root", async () => {
    const rpc = await setupRpc()
    try {
      const file = path.join(rpc.dir, "broken.ipynb")
      fs.writeFileSync(file, "{not json")
      const result = await rpc.call(file)
      expect(result).toEqual({
        error: "invalid_notebook",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      expect(rpc.errors[0]?.code).toBe("invalid_notebook")
      expect(rpc.errors[0]?.data).toEqual({ message: rpc.errors[0]?.message })
    } finally {
      await rpc.cleanup()
      fs.rmSync(rpc.dir, { recursive: true, force: true })
    }
  })

  it("maps notebookDocument errors to the same portable RPC codes", async () => {
    const rpc = await setupRpc()
    try {
      const outside = await rpc.callNotebook(
        path.join(rpc.dir, "..", "outside.ipynb")
      )
      expect(outside).toEqual({
        error: "outside_worktree",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      const missing = await rpc.callNotebook(
        path.join(rpc.dir, "missing.ipynb")
      )
      expect(missing).toEqual({
        error: "not_found",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      const brokenFile = path.join(rpc.dir, "broken.ipynb")
      fs.writeFileSync(brokenFile, "{not json")
      const broken = await rpc.callNotebook(brokenFile)
      expect(broken).toEqual({
        error: "invalid_notebook",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      expect(rpc.errors.map((error) => error.code)).toEqual([
        "outside_worktree",
        "not_found",
        "invalid_notebook"
      ])
    } finally {
      await rpc.cleanup()
      fs.rmSync(rpc.dir, { recursive: true, force: true })
    }
  })

  it("returns aborted for document and notebookDocument when the RPC signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const rpc = await setupRpc(controller.signal)
    try {
      const file = path.join(rpc.dir, "notebook.ipynb")
      fs.writeFileSync(
        file,
        JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] })
      )
      const document = await rpc.call(file)
      expect(document).toEqual({
        error: "aborted",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      const notebook = await rpc.callNotebook(file)
      expect(notebook).toEqual({
        error: "aborted",
        message: expect.any(String),
        data: { message: expect.any(String) }
      })
      expect(rpc.errors.map((error) => error.code)).toEqual(["aborted", "aborted"])
    } finally {
      await rpc.cleanup()
      fs.rmSync(rpc.dir, { recursive: true, force: true })
    }
  })
})

describe("permission propagation", () => {
  it("rethrows a rejected permission request instead of returning tool content", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-perm-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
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
    const context = {
      sessionID: "ses_1",
      messageID: "msg_1",
      agent: "build",
      directory: dir,
      worktree: dir,
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {
        throw new Error("user rejected")
      }
    } satisfies ToolContext

    try {
      await expect(
        ipynbEditTool.execute(
          { filePath: file, cellIndex: 0, source: "x = 2", clearOutputs: "auto" },
          context
        )
      ).rejects.toThrow("user rejected")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform === "win32")("appends diagnostics to a completed edit result and exposes cell metadata", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-diag-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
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
    const fake = path.join(dir, "fake-pyright")
    fs.writeFileSync(
      fake,
      `#!/bin/sh
for last; do :; done
cat <<EOF
{"generalDiagnostics":[{"file":"$last","severity":"error","message":"boom","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":1}}}]}
EOF
`,
      "utf8"
    )
    fs.chmodSync(fake, 0o755)
    const captured: CapturedTool[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const context = {
      ...makeContext(captured, [], { value: false }, {
        lspDiagnostics: true,
        pyrightPath: fake
      }, setup),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result: {
        content: string
        metadata: Record<string, unknown>
      } = { content: "Edited", metadata: { cellType: "code", changed: true } }
      await hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result
      })
      expect(result.content).toContain("LSP errors detected in this file")
      expect(result.content).toContain("boom")
      expect(result.metadata.notebookDiagnostics).toEqual([
        expect.objectContaining({ cellIndex: 0, message: "boom" })
      ])
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("sends alias paths for the automatic pyright binary permission request", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-pyright-alias-"))
    const sessionDir = path.join(worktree, "session")
    const realDir = path.join(sessionDir, "real")
    const linkDir = path.join(sessionDir, "bin")
    fs.mkdirSync(realDir, { recursive: true })
    fs.mkdirSync(linkDir, { recursive: true })
    const file = path.join(sessionDir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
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
    const realPyright = path.join(realDir, "fake-pyright")
    fs.writeFileSync(realPyright, "#!/bin/sh\necho '{\"generalDiagnostics\":[]}'\n", "utf8")
    fs.chmodSync(realPyright, 0o755)
    const aliasPyright = path.join(linkDir, "fake-pyright")
    fs.symlinkSync(realPyright, aliasPyright)
    const captured: CapturedTool[] = []
    const permissionCalls: PermissionCall[] = []
    const setup: CapturedSetup = {
      rpc: [],
      hooks: [],
      emitted: [],
      sessionDirectory: sessionDir
    }
    const context = {
      ...makeContext(
        captured,
        permissionCalls,
        { value: false },
        { lspDiagnostics: true, pyrightPath: aliasPyright },
        setup
      ),
      location: { directory: worktree, project: { directory: worktree, canonical: worktree } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result: { content: string; metadata: Record<string, unknown> } = {
        content: "Edited",
        metadata: { changed: true, cellType: "code" }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: file },
        result
      })
      const binaryCall = permissionCalls.find(
        (call) => call.metadata?.operation === "pyright-binary"
      )
      expect(binaryCall).toEqual(
        expect.objectContaining({
          action: "lsp",
          resources: expect.arrayContaining([
            aliasPyright,
            fs.realpathSync.native(realPyright),
            path.join("bin", "fake-pyright"),
            path.join("real", "fake-pyright")
          ]),
          save: expect.arrayContaining([
            aliasPyright,
            fs.realpathSync.native(realPyright),
            path.join("bin", "fake-pyright"),
            path.join("real", "fake-pyright")
          ])
        })
      )
      expect(binaryCall?.resources).toEqual(binaryCall?.save)
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("does not ask pyright binary permission when the configured absolute path is missing or not a regular file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-pyright-missing-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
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
    const directoryPath = path.join(dir, "pyright-directory")
    fs.mkdirSync(directoryPath)
    const configuredPaths = [path.join(dir, "missing-pyright"), directoryPath]
    try {
      for (const pyrightPath of configuredPaths) {
        const captured: CapturedTool[] = []
        const permissionCalls: PermissionCall[] = []
        const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
        const context = {
          ...makeContext(
            captured,
            permissionCalls,
            { value: false },
            { lspDiagnostics: true, pyrightPath },
            setup
          ),
          location: { directory: dir, project: { directory: dir, canonical: dir } }
        }
        const cleanup = await plugin.setup(context as never)
        try {
          const hook = setup.hooks.find(
            (candidate) => candidate.name === "execute.after"
          )
          const result: { content: string; metadata: Record<string, unknown> } = {
            content: "Edited",
            metadata: { changed: true, cellType: "code" }
          }
          await hook?.callback({
            tool: "ipynb_edit",
            sessionID: "ses_1",
            status: "completed",
            input: { filePath: file },
            result
          })
          expect(
            permissionCalls.some(
              (call) => call.metadata?.operation === "pyright-binary"
            )
          ).toBe(false)
          expect(
            permissionCalls.some((call) => call.metadata?.operation === "diagnostics")
          ).toBe(true)
          const warnings = result.metadata.notebookWarnings as
            | Array<{ detail?: string }>
            | undefined
          expect(
            warnings?.some((warning) => (warning.detail ?? "").includes(pyrightPath))
          ).toBe(true)
        } finally {
          if (cleanup) await cleanup()
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("does not ask for or crash on an unreadable configured pyright path", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-hook-pyright-eacces-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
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
    const locked = path.join(dir, "locked")
    fs.mkdirSync(locked)
    const pyrightPath = path.join(locked, "fake-pyright")
    fs.writeFileSync(pyrightPath, "#!/bin/sh\necho '{}'\n", "utf8")
    fs.chmodSync(pyrightPath, 0o755)
    const captured: CapturedTool[] = []
    const permissionCalls: PermissionCall[] = []
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const context = {
      ...makeContext(
        captured,
        permissionCalls,
        { value: false },
        { lspDiagnostics: true, pyrightPath },
        setup
      ),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      fs.chmodSync(locked, 0o000)
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result: { content: string; metadata: Record<string, unknown> } = {
        content: "Edited",
        metadata: { changed: true, cellType: "code" }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        sessionID: "ses_1",
        status: "completed",
        input: { filePath: file },
        result
      })
      expect(
        permissionCalls.some((call) => call.metadata?.operation === "pyright-binary")
      ).toBe(false)
      const warnings = result.metadata.notebookWarnings as
        | Array<{ detail?: string }>
        | undefined
      expect(
        warnings?.some((warning) => (warning.detail ?? "").includes(pyrightPath))
      ).toBe(true)
    } finally {
      fs.chmodSync(locked, 0o700)
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a shared-root sidecar until the last plugin instance unloads", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-shared-root-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
        cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" }]
      })
    )
    const contextA = {
      ...makeContext([], [], { value: false }, { lspDiagnostics: false }),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const contextB = {
      ...makeContext([], [], { value: false }, { lspDiagnostics: false }),
      location: { directory: dir, project: { directory: dir, canonical: dir } }
    }
    const cleanupA = await plugin.setup(contextA as never)
    const cleanupB = await plugin.setup(contextB as never)
    try {
      const document = buildNotebookVirtualDocument(
        JSON.parse(fs.readFileSync(file, "utf8")) as never,
        { filePath: file }
      )
      const sidecarA = await materializeVirtualDocument(document, dir, {
        scope: contextA
      })
      const sidecarB = await materializeVirtualDocument(document, dir, {
        scope: contextB
      })
      expect(sidecarB.path).toBe(sidecarA.path)
      await cleanupA?.()
      expect(fs.existsSync(sidecarA.path)).toBe(true)
      await cleanupB?.()
      expect(fs.existsSync(sidecarA.path)).toBe(false)
    } finally {
      await cleanupA?.()
      await cleanupB?.()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports a sidecar refresh failure instead of silently leaving it stale", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-sidecar-note-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python", file_extension: ".py" }
        },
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
    const setup: CapturedSetup = { rpc: [], hooks: [], emitted: [] }
    const base = makeContext([], [], { value: false }, { lspDiagnostics: false }, setup)
    const context = {
      ...base,
      location: {
        directory: dir,
        project: { directory: dir, canonical: dir }
      },
      permission: {
        assert: async (call: PermissionCall) => {
          if (call.metadata?.operation === "materialize-refresh") {
            throw new Error("refresh denied")
          }
        }
      }
    }
    const cleanup = await plugin.setup(context as never)
    try {
      await materializeVirtualDocument(
        buildNotebookVirtualDocument(
          JSON.parse(fs.readFileSync(file, "utf8")) as never,
          { filePath: file }
        ),
        dir
      )
      const edited = JSON.parse(fs.readFileSync(file, "utf8")) as {
        cells: Array<{ source: string }>
      }
      edited.cells[0]!.source = "y = 2"
      fs.writeFileSync(file, JSON.stringify(edited))
      const hook = setup.hooks.find((candidate) => candidate.name === "execute.after")
      const result: { content: string; metadata: Record<string, unknown> } = {
        content: "Edited",
        metadata: { changed: true, cellType: "code" }
      }
      await hook?.callback({
        tool: "ipynb_edit",
        status: "completed",
        input: { filePath: file },
        result
      })
      expect(result.content).toContain("Notebook LSP sidecar was not refreshed: refresh denied")
    } finally {
      if (cleanup) await cleanup()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
