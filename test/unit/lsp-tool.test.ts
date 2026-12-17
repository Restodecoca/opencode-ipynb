import { afterEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbLspTool } from "../../src/tools/lsp.js"
import type { ToolContext } from "../../src/tool.js"
import { makeWarningSink, type WarningSink } from "../../src/utils/warnings.js"
import { symlinkAvailable } from "../helpers.js"

type ObjectToolResult = { output: string; metadata?: Record<string, unknown> }
const runTool = async (
  filePath: string,
  context: ToolContext
): Promise<ObjectToolResult> =>
  (await ipynbLspTool.execute({ filePath, operation: "diagnostics" }, context)) as ObjectToolResult

const ENV = "OPENCODE_IPYNB_OPTIONS"
const previousEnv = process.env[ENV]

const makeNotebook = (language = "python"): string =>
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: language, language, name: `${language}3` },
      language_info: { name: language }
    },
    cells: [
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: language === "python" ? "x = 1" : "x <- 1"
      }
    ]
  })

const makeContext = (dir: string, warningSink?: WarningSink): ToolContext => ({
  sessionID: "ses_1",
  messageID: "msg_1",
  agent: "build",
  directory: dir,
  worktree: dir,
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
  ...(warningSink === undefined ? {} : { warningSink })
})

const fakePyright = (dir: string, body: string): string => {
  const script = path.join(dir, "fake-pyright")
  fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, "utf8")
  fs.chmodSync(script, 0o755)
  return script
}

describe("ipynb_lsp tool", () => {
  afterEach(() => {
    if (previousEnv === undefined) delete process.env[ENV]
    else process.env[ENV] = previousEnv
  })

  it.skipIf(process.platform === "win32")("reports timeout instead of claiming a clean notebook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-timeout-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    process.env[ENV] = JSON.stringify({
      pyrightPath: fakePyright(dir, "sleep 30"),
      diagnosticsTimeoutMs: 200
    })
    try {
      const result = await runTool(file, makeContext(dir))
      expect(result.output).toContain("timed out")
      expect(result.metadata?.skipped).toBe("timeout")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports a bare pyright probe timeout as timeout instead of not found", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-bare-timeout-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const fake = path.join(dir, "pyright")
    fs.writeFileSync(fake, "#!/bin/sh\nsleep 30\n", "utf8")
    fs.chmodSync(fake, 0o755)
    const previousPath = process.env.PATH
    process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`
    process.env[ENV] = JSON.stringify({
      pyrightPath: "pyright",
      diagnosticsTimeoutMs: 150
    })
    const sink = makeWarningSink()
    try {
      const result = await runTool(file, makeContext(dir, sink))
      expect(result.output).toContain("timed out")
      expect(result.output).not.toContain("Install it")
      expect(result.metadata?.skipped).toBe("timeout")
      expect(result.metadata?.error).toBe(true)
      const warnings = sink.drain()
      expect(
        warnings.some((warning) => (warning.detail ?? "").includes("timed out"))
      ).toBe(true)
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports a failing bare pyright --version as not executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-bare-fail-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const fake = path.join(dir, "pyright")
    fs.writeFileSync(fake, "#!/bin/sh\necho broken >&2\nexit 1\n", "utf8")
    fs.chmodSync(fake, 0o755)
    const previousPath = process.env.PATH
    process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`
    process.env[ENV] = JSON.stringify({ pyrightPath: "pyright" })
    const sink = makeWarningSink()
    try {
      const result = await runTool(file, makeContext(dir, sink))
      expect(result.output).toContain("could not be executed")
      expect(result.output).not.toContain("Install it")
      expect(result.metadata?.skipped).toBe("pyright-not-executable")
      expect(result.metadata?.error).toBe(true)
      const warnings = sink.drain()
      expect(
        warnings.some((warning) => (warning.detail ?? "").includes("broken"))
      ).toBe(true)
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports invalid output instead of claiming a clean notebook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-invalid-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    process.env[ENV] = JSON.stringify({
      pyrightPath: fakePyright(dir, "exit 1"),
      diagnosticsTimeoutMs: 5_000
    })
    try {
      const result = await runTool(file, makeContext(dir))
      expect(result.output).toContain("Diagnostics failed")
      expect(result.metadata?.skipped).toBe("invalid-output")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports missing pyright and records the configured path that failed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-missing-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const configured = path.join(dir, "does-not-exist")
    process.env[ENV] = JSON.stringify({ pyrightPath: configured })
    const sink = makeWarningSink()
    try {
      const result = await runTool(file, makeContext(dir, sink))
      expect(result.output).toContain("pyright was not found")
      expect(result.metadata?.skipped).toBe("pyright-not-found")
      const warnings = sink.drain()
      expect(warnings.some((warning) => (warning.detail ?? "").includes(configured))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports a configured non-executable pyright as pyright-not-executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-noexec-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const configured = path.join(dir, "not-executable-pyright")
    fs.writeFileSync(configured, "#!/bin/sh\necho '{}'\n", "utf8")
    fs.chmodSync(configured, 0o644)
    process.env[ENV] = JSON.stringify({ pyrightPath: configured })
    const sink = makeWarningSink()
    const asks: Array<{ permission: string }> = []
    const context = {
      ...makeContext(dir, sink),
      ask: async (input: { permission: string }) => {
        asks.push(input)
      }
    }
    try {
      const result = await runTool(file, context)
      expect(result.metadata?.skipped).toBe("pyright-not-executable")
      expect(result.metadata?.error).toBe(true)
      expect(result.output).toContain("could not be executed")
      expect(result.output).toContain("executable file")
      expect(result.output).not.toContain("Install it")
      expect(result.output).not.toContain("pyright was not found")
      expect(asks.map((ask) => ask.permission)).toEqual(["read", "lsp"])
      expect(
        sink.drain().some((warning) => (warning.detail ?? "").includes(configured))
      ).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports a configured non-regular pyright path as pyright-not-executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-nonregular-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const configured = path.join(dir, "pyright-directory")
    fs.mkdirSync(configured)
    process.env[ENV] = JSON.stringify({ pyrightPath: configured })
    const sink = makeWarningSink()
    const asks: Array<{ permission: string }> = []
    const context = {
      ...makeContext(dir, sink),
      ask: async (input: { permission: string }) => {
        asks.push(input)
      }
    }
    try {
      const result = await runTool(file, context)
      expect(result.metadata?.skipped).toBe("pyright-not-executable")
      expect(result.metadata?.error).toBe(true)
      expect(result.output).toContain("could not be executed")
      expect(result.output).not.toContain("Install it")
      expect(asks.map((ask) => ask.permission)).toEqual(["read", "lsp"])
      expect(
        sink.drain().some((warning) => (warning.detail ?? "").includes(configured))
      ).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports a symlink-loop pyright path as pyright-not-executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-eloop-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const first = path.join(dir, "pyright-a")
    const second = path.join(dir, "pyright-b")
    fs.symlinkSync(first, second)
    fs.symlinkSync(second, first)
    process.env[ENV] = JSON.stringify({ pyrightPath: first })
    const sink = makeWarningSink()
    const asks: Array<{ permission: string }> = []
    const context = {
      ...makeContext(dir, sink),
      ask: async (input: { permission: string }) => {
        asks.push(input)
      }
    }
    try {
      const result = await runTool(file, context)
      expect(result.metadata?.skipped).toBe("pyright-not-executable")
      expect(result.metadata?.error).toBe(true)
      expect(result.output).toContain("could not be executed")
      expect(result.output).not.toContain("Install it")
      expect(asks.map((ask) => ask.permission)).toEqual(["read", "lsp"])
      expect(
        sink.drain().some((warning) => (warning.detail ?? "").includes(first))
      ).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("reports stat permission errors as pyright-not-executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-stat-eacces-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const locked = path.join(dir, "locked")
    fs.mkdirSync(locked)
    const configured = path.join(locked, "pyright")
    fs.writeFileSync(configured, "#!/bin/sh\necho '{}'\n", "utf8")
    fs.chmodSync(configured, 0o755)
    fs.chmodSync(locked, 0o000)
    process.env[ENV] = JSON.stringify({ pyrightPath: configured })
    const sink = makeWarningSink()
    const asks: Array<{ permission: string }> = []
    const context = {
      ...makeContext(dir, sink),
      ask: async (input: { permission: string }) => {
        asks.push(input)
      }
    }
    try {
      const result = await runTool(file, context)
      expect(result.metadata?.skipped).toBe("pyright-not-executable")
      expect(result.metadata?.error).toBe(true)
      expect(result.output).not.toContain("Install it")
      expect(asks.map((ask) => ask.permission)).toEqual(["read", "lsp"])
      expect(
        sink.drain().some((warning) => (warning.detail ?? "").includes(configured))
      ).toBe(true)
    } finally {
      fs.chmodSync(locked, 0o700)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses non-Python notebooks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-r-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook("r"))
    try {
      const result = await runTool(file, makeContext(dir))
      expect(result.output).toContain("Python notebooks only")
      expect(result.metadata?.skipped).toBe("unsupported-language")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform !== "win32" && !symlinkAvailable)("binds the read gate to the canonical target of an alias", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-alias-read-"))
    const file = path.join(dir, process.platform === "win32" ? "Real.ipynb" : "real.ipynb")
    const alias = path.join(dir, "alias.ipynb")
    const input = process.platform === "win32" ? file.toLowerCase() : alias
    fs.writeFileSync(file, makeNotebook())
    if (process.platform !== "win32") {
      fs.symlinkSync(file, alias)
    }
    process.env[ENV] = JSON.stringify({ pyrightPath: path.join(dir, "missing-pyright") })
    const asks: Array<{ permission: string; patterns: string[] }> = []
    const context = {
      ...makeContext(dir),
      ask: async (input: { permission: string; patterns: string[] }) => {
        asks.push(input)
      }
    }
    try {
      const result = await runTool(input, context)
      expect(result.metadata?.skipped).toBe("pyright-not-found")
      expect(asks.map((ask) => ask.permission)).toEqual(["read", "lsp"])
      expect(asks[0]?.patterns).toContain(input)
      expect(asks[0]?.patterns).toContain(fs.realpathSync.native(file))
      expect(asks[1]?.patterns).toContain(fs.realpathSync.native(file))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("defaults unsupported-language output to 6000 and caps oversized requests", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cap-"))
    const file = path.join(dir, "notebook.ipynb")
    const language = "x".repeat(130_000)
    fs.writeFileSync(file, makeNotebook(language))
    try {
      const defaultResult = await runTool(file, makeContext(dir))
      expect(defaultResult.output.length).toBeLessThanOrEqual(6_000)
      const hugeResult = (await ipynbLspTool.execute(
        { filePath: file, operation: "diagnostics", maxOutputChars: 10_000_000 },
        makeContext(dir)
      )) as ObjectToolResult
      expect(hugeResult.output.length).toBeLessThanOrEqual(120_000)
      expect(hugeResult.output.length).toBeGreaterThan(6_000)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("materializes the virtual document and returns the cell map", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-materialize-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python" }
        },
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "def add(a: int, b: int) -> int:\n    return a + b"
          },
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: "result = add(1, 2)"
          }
        ]
      })
    )
    try {
      const result = (await ipynbLspTool.execute(
        { filePath: file, operation: "materialize" },
        makeContext(dir)
      )) as ObjectToolResult
      expect(result.output).toContain("Virtual Python document:")
      expect(result.output).toContain("cell 0 (code): lines 1-2")
      expect(result.output).toContain("cell 1 (code): line 3")
      const virtualPath = result.metadata?.virtualPath
      expect(typeof virtualPath).toBe("string")
      expect(fs.readFileSync(String(virtualPath), "utf8")).toContain("result = add(1, 2)")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("asks permission before materializing and propagates a denial", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-permission-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    let asked = 0
    const context = {
      ...makeContext(dir),
      ask: async () => {
        asked += 1
        if (asked === 2) throw new Error("host rejected the permission")
      }
    }
    try {
      await expect(
        ipynbLspTool.execute(
          { filePath: file, operation: "materialize" },
          context
        )
      ).rejects.toThrow("host rejected the permission")
      expect(asked).toBe(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not materialize when cancelled during the edit permission prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const controller = new AbortController()
    let asks = 0
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string }) => {
        asks += 1
        if (input.permission === "edit") controller.abort()
      }
    }
    try {
      const result = (await ipynbLspTool.execute(
        { filePath: file, operation: "materialize" },
        context
      )) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(asks).toBe(3)
      expect(result.metadata?.error).toBe(true)
      expect(
        fs.readdirSync(dir).filter((entry) => entry.startsWith("opencode-ipynb-lsp-"))
      ).toEqual([])
      expect(fs.existsSync(path.join(dir, ".opencode"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("materializes under the session directory when the worktree is a parent", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-sub-"))
    const sub = path.join(project, "sub")
    fs.mkdirSync(sub)
    const file = path.join(sub, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const context = { ...makeContext(sub), worktree: project }
    try {
      const result = (await ipynbLspTool.execute(
        { filePath: file, operation: "materialize" },
        context
      )) as ObjectToolResult
      const virtualPath = String(result.metadata?.virtualPath)
      expect(path.dirname(virtualPath)).toBe(sub)
      expect(path.basename(virtualPath)).toMatch(/^opencode-ipynb-lsp-[0-9a-f]{16}\.py$/)
      expect(fs.existsSync(virtualPath)).toBe(true)
    } finally {
      fs.rmSync(project, { recursive: true, force: true })
    }
  })

  it("propagates a host rejection for the lsp permission", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-diag-permission-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const fake = path.join(dir, "fake-pyright")
    fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(fake, 0o755)
    process.env[ENV] = JSON.stringify({ pyrightPath: fake })
    let calls = 0
    const context = {
      ...makeContext(dir),
      ask: async () => {
        calls += 1
        if (calls === 2) throw new Error("diagnostics denied")
      }
    }
    try {
      await expect(
        ipynbLspTool.execute(
          { filePath: file, operation: "diagnostics" },
          context
        )
      ).rejects.toThrow("diagnostics denied")
      expect(calls).toBe(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("returns a clean result for a successful diagnostics run", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-clean-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    process.env[ENV] = JSON.stringify({
      pyrightPath: fakePyright(
        dir,
        'echo \'{"generalDiagnostics":[]}\''
      )
    })
    try {
      const result = await runTool(file, makeContext(dir))
      expect(result.output).toBe("No errors found.")
      expect(result.metadata?.notebookDiagnostics).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("propagates a denial for the diagnostics temp-file write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-diag-edit-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const fake = path.join(dir, "fake-pyright")
    fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n")
    fs.chmodSync(fake, 0o755)
    process.env[ENV] = JSON.stringify({ pyrightPath: fake })
    let calls = 0
    const context = {
      ...makeContext(dir),
      ask: async () => {
        calls += 1
        if (calls === 3) throw new Error("temp write denied")
      }
    }
    try {
      await expect(
        ipynbLspTool.execute(
          { filePath: file, operation: "diagnostics" },
          context
        )
      ).rejects.toThrow("temp write denied")
      expect(calls).toBe(3)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("propagates a fallback-temp permission denial instead of returning normal content", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-fallback-denial-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    let calls = 0
    const context = {
      ...makeContext(dir),
      ask: async () => {
        calls += 1
        if (calls === 4) throw new Error("fallback denied")
      }
    }
    const originalMode = fs.statSync(dir).mode
    try {
      fs.chmodSync(dir, 0o555)
      await expect(
        ipynbLspTool.execute(
          { filePath: file, operation: "diagnostics" },
          context
        )
      ).rejects.toThrow("fallback denied")
      expect(calls).toBe(4)
    } finally {
      fs.chmodSync(dir, originalMode)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("truncates diagnostics without splitting surrogate pairs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-surrogate-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const payload = JSON.stringify({
      generalDiagnostics: [
        {
          file: "__FILE__",
          severity: "error",
          message: "😀".repeat(200),
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 }
          }
        }
      ],
      summary: { filesAnalyzed: 1 }
    }).replace("__FILE__", "$last")
    process.env[ENV] = JSON.stringify({
      pyrightPath: fakePyright(dir, `for last; do :; done\ncat <<EOF\n${payload}\nEOF`)
    })
    try {
      const result = (await ipynbLspTool.execute(
        { filePath: file, operation: "diagnostics", maxOutputChars: 80 },
        makeContext(dir)
      )) as ObjectToolResult
      expect((result.output as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
      expect(Array.from(result.output).length).toBeLessThanOrEqual(80)
      expect(result.output).toContain("truncated")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("asks read/lsp (not edit) when pyright is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-no-pyright-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    process.env[ENV] = JSON.stringify({
      pyrightPath: path.join(dir, "missing-pyright")
    })
    let asked = 0
    const context = {
      ...makeContext(dir),
      ask: async () => {
        asked += 1
      }
    }
    try {
      const result = (await ipynbLspTool.execute(
        { filePath: file, operation: "diagnostics" },
        context
      )) as ObjectToolResult
      expect(result.output).toContain("pyright was not found")
      expect(result.metadata?.skipped).toBe("pyright-not-found")
      // read + lsp are asserted; the temp edit prompt is skipped because
      // pyright is not spawned at all.
      expect(asked).toBe(2)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("refuses to write diagnostics temp outside after notebook directory symlink swap", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-swap-root-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-swap-out-"))
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-swap-tools-"))
    const file = path.join(root, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const fake = fakePyright(tools, "echo '{\"generalDiagnostics\":[]}'")
    const parked = `${root}-parked`
    let swapped = false
    process.env[ENV] = JSON.stringify({ pyrightPath: fake })
    const context = {
      ...makeContext(root),
      ask: async (request: {
        permission: string
        metadata?: { operation?: string }
      }) => {
        if (request.metadata?.operation === "diagnostics-temp") {
          fs.renameSync(root, parked)
          fs.symlinkSync(outside, root)
          swapped = true
        }
      }
    }
    try {
      const result = await runTool(file, context)
      expect(swapped).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(result.metadata?.skipped).toBe("temp-unwritable")
      expect(fs.readdirSync(outside)).toEqual([])
      expect(
        fs.readdirSync(parked).filter((entry) => entry.startsWith("opencode-ipynb-diag-"))
      ).toEqual([])
    } finally {
      try {
        if (fs.lstatSync(root).isSymbolicLink()) fs.unlinkSync(root)
      } catch {}
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(parked, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
      fs.rmSync(tools, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("refuses diagnostics temp when an ancestor of the notebook directory is swapped", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-ancestor-"))
    const work = path.join(base, "work")
    const rootA = path.join(work, "a")
    const ab = path.join(rootA, "b")
    fs.mkdirSync(ab, { recursive: true })
    const file = path.join(ab, "notebook.ipynb")
    const outside = path.join(base, "out")
    fs.mkdirSync(path.join(outside, "b"), { recursive: true })
    const tools = path.join(base, "tools")
    fs.mkdirSync(tools)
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
            source: 'SECRET_NOTEBOOK_SOURCE = "ANCESTOR_SWAP_OUTSIDE"'
          }
        ]
      })
    )
    const capture = path.join(outside, "captured.py")
    const fake = path.join(tools, "fake-pyright")
    fs.writeFileSync(
      fake,
      `#!/bin/sh\nfor last; do :; done\ncp "$last" ${JSON.stringify(capture)}\necho '{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}'\n`,
      "utf8"
    )
    fs.chmodSync(fake, 0o755)
    process.env[ENV] = JSON.stringify({ pyrightPath: fake })
    let swapped = false
    const context = {
      ...makeContext(work),
      directory: work,
      worktree: work,
      ask: async (request: {
        permission: string
        metadata?: { operation?: string }
      }) => {
        if (
          !swapped &&
          request.permission === "edit" &&
          request.metadata?.operation === "diagnostics-temp"
        ) {
          swapped = true
          fs.renameSync(rootA, path.join(work, "a-parked"))
          fs.symlinkSync(outside, rootA)
        }
      }
    } as unknown as ToolContext
    try {
      const result = await runTool(file, context)
      expect(swapped).toBe(true)
      expect(result.metadata?.skipped).toBe("temp-unwritable")
      expect(fs.existsSync(capture)).toBe(false)
      expect(fs.readdirSync(outside)).toEqual(["b"])
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("stops after the read prompt when diagnostics is cancelled there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-read-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    const controller = new AbortController()
    const asks: Array<{ permission: string; operation?: string | undefined }> = []
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string; metadata?: { operation?: string } }) => {
        asks.push({ permission: input.permission, operation: input.metadata?.operation })
        if (input.permission === "read") controller.abort()
      }
    }
    try {
      const result = (await runTool(file, context)) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(asks).toEqual([{ permission: "read", operation: undefined }])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("stops after the diagnostics lsp prompt when cancelled there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-lsp-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    const controller = new AbortController()
    const asks: Array<{ permission: string; operation?: string | undefined }> = []
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string; metadata?: { operation?: string } }) => {
        asks.push({ permission: input.permission, operation: input.metadata?.operation })
        if (input.metadata?.operation === "diagnostics") controller.abort()
      }
    }
    try {
      const result = (await runTool(file, context)) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(asks).toEqual([
        { permission: "read", operation: undefined },
        { permission: "lsp", operation: "diagnostics" }
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("stops after the pyright binary prompt when cancelled there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-pyright-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    const controller = new AbortController()
    const asks: Array<{ permission: string; operation?: string | undefined }> = []
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string; metadata?: { operation?: string } }) => {
        asks.push({ permission: input.permission, operation: input.metadata?.operation })
        if (input.metadata?.operation === "diagnostics-pyright") controller.abort()
      }
    }
    try {
      const result = (await runTool(file, context)) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(asks).toEqual([
        { permission: "read", operation: undefined },
        { permission: "lsp", operation: "diagnostics" },
        { permission: "lsp", operation: "diagnostics-pyright" }
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("stops before diagnostics when cancelled in the temp-file prompt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-temp-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    const controller = new AbortController()
    const asks: Array<{ permission: string; operation?: string | undefined }> = []
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string; metadata?: { operation?: string } }) => {
        asks.push({ permission: input.permission, operation: input.metadata?.operation })
        if (input.metadata?.operation === "diagnostics-temp") controller.abort()
      }
    }
    try {
      const result = (await runTool(file, context)) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(asks.map((ask) => ask.operation)).toEqual([
        undefined,
        "diagnostics",
        "diagnostics-pyright",
        "diagnostics-temp"
      ])
      expect(
        fs.readdirSync(dir).filter((entry) => entry.startsWith("opencode-ipynb-diag-"))
      ).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("writes no fallback temp when the fallback prompt is cancelled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-fallback-"))
    const fallback = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-fallback-tmp-"))
    const previousTmp = process.env.TMPDIR
    process.env.TMPDIR = fallback
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    const controller = new AbortController()
    const asks: Array<{ permission: string; operation?: string | undefined }> = []
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string; metadata?: { operation?: string } }) => {
        asks.push({ permission: input.permission, operation: input.metadata?.operation })
        if (input.metadata?.operation === "diagnostics-temp-fallback") {
          controller.abort()
        }
      }
    }
    const originalMode = fs.statSync(dir).mode
    try {
      fs.chmodSync(dir, 0o555)
      const result = (await runTool(file, context)) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(result.metadata?.skipped).toBe("aborted")
      expect(asks.map((ask) => ask.operation)).toEqual([
        undefined,
        "diagnostics",
        "diagnostics-pyright",
        "diagnostics-temp",
        "diagnostics-temp-fallback"
      ])
      expect(fs.readdirSync(fallback)).toEqual([])
    } finally {
      fs.chmodSync(dir, originalMode)
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      fs.rmSync(fallback, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("writes no fallback temp when the fallback host prompt rejects after cancellation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-fallback-reject-"))
    const fallback = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lsp-cancel-fallback-reject-tmp-"))
    const previousTmp = process.env.TMPDIR
    process.env.TMPDIR = fallback
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, makeNotebook())
    const script = fakePyright(dir, 'echo \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'')
    process.env[ENV] = JSON.stringify({ pyrightPath: script })
    const controller = new AbortController()
    const context = {
      ...makeContext(dir),
      abort: controller.signal,
      ask: async (input: { permission: string; metadata?: { operation?: string } }) => {
        if (input.metadata?.operation === "diagnostics-temp-fallback") {
          controller.abort()
          throw new Error("host aborted the prompt")
        }
      }
    }
    const originalMode = fs.statSync(dir).mode
    try {
      fs.chmodSync(dir, 0o555)
      const result = (await runTool(file, context)) as ObjectToolResult
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(result.metadata?.skipped).toBe("aborted")
      expect(fs.readdirSync(fallback)).toEqual([])
    } finally {
      fs.chmodSync(dir, originalMode)
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      fs.rmSync(fallback, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
