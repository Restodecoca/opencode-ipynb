import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbDoctorTool } from "../../src/tools/doctor.js"
import type { ToolContext } from "../../src/tool.js"
import { resolvePythonExecutable } from "../helpers.js"

const ENV = "OPENCODE_IPYNB_OPTIONS"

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

const run = async (options: string): Promise<string> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-opts-"))
  const previous = process.env[ENV]
  process.env[ENV] = options
  try {
    const result = await ipynbDoctorTool.execute(
      { includeSuggestions: true },
      context(dir)
    )
    return typeof result === "string" ? result : result.output
  } finally {
    if (previous === undefined) delete process.env[ENV]
    else process.env[ENV] = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("ipynb_doctor plugin options warning", () => {
  it("reports an invalid options variable instead of silently defaulting", async () => {
    const output = await run(JSON.stringify({ warmKernel: "yes" }))
    expect(output).toContain("## Plugin options")
    expect(output).toContain("warmKernel")
    expect(output).toContain("invalid")
    expect(output).toContain("default options are in effect")
  })

  it("reports unparseable JSON with the parse failure", async () => {
    const output = await run("{ not json")
    expect(output).toContain("## Plugin options")
    expect(output).toContain("OPENCODE_IPYNB_OPTIONS is set but invalid")
  })

  it("renders no options section when the variable is valid", async () => {
    const output = await run(JSON.stringify({ warmKernel: true }))
    expect(output).not.toContain("## Plugin options")
  })
})

const barePython = ["python", "python3"].find((candidate) => {
  const found = Bun.which(candidate)
  return found !== null && resolvePythonExecutable() !== undefined
})
const python3 = Bun.which("python3")
const optionPython = resolvePythonExecutable()

describe("ipynb_doctor interpreter source", () => {
  it.skipIf(barePython === undefined)(
    "reports env when OPENCODE_IPYNB_PYTHON is a bare command resolved to another path",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-source-"))
      const previousPython = process.env.OPENCODE_IPYNB_PYTHON
      const previousOptions = process.env.OPENCODE_IPYNB_OPTIONS
      delete process.env.OPENCODE_IPYNB_OPTIONS
      process.env.OPENCODE_IPYNB_PYTHON = barePython!
      try {
        const result = await ipynbDoctorTool.execute(
          { includeSuggestions: true },
          context(dir)
        )
        const output = typeof result === "string" ? result : result.output
        expect(output).toContain("source: env")
        expect(output).not.toContain("source: options")
        if (typeof result !== "string") {
          expect(result.metadata?.selected).toMatchObject({ from: "env" })
          const selected = result.metadata?.selected as
            | { pythonPath?: string; executable?: string; from?: string }
            | undefined
          expect(selected?.from).toBe("env")
          expect(selected?.pythonPath).not.toBe(barePython)
        }
      } finally {
        if (previousPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
        else process.env.OPENCODE_IPYNB_PYTHON = previousPython
        if (previousOptions === undefined) delete process.env.OPENCODE_IPYNB_OPTIONS
        else process.env.OPENCODE_IPYNB_OPTIONS = previousOptions
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000
  )

  it.skipIf(optionPython === undefined)(
    "does not report env when OPENCODE_IPYNB_PYTHON is whitespace-only",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-source-blank-"))
      const previousPython = process.env.OPENCODE_IPYNB_PYTHON
      const previousOptions = process.env.OPENCODE_IPYNB_OPTIONS
      process.env.OPENCODE_IPYNB_OPTIONS = JSON.stringify({ pythonPath: optionPython })
      process.env.OPENCODE_IPYNB_PYTHON = "   "
      try {
        const result = await ipynbDoctorTool.execute(
          { includeSuggestions: true },
          context(dir)
        )
        const output = typeof result === "string" ? result : result.output
        expect(output).not.toContain("source: env")
        expect(output).toContain("source: options")
        if (typeof result !== "string") {
          expect(result.metadata?.selected).toMatchObject({ from: "options" })
        }
      } finally {
        if (previousPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
        else process.env.OPENCODE_IPYNB_PYTHON = previousPython
        if (previousOptions === undefined) delete process.env.OPENCODE_IPYNB_OPTIONS
        else process.env.OPENCODE_IPYNB_OPTIONS = previousOptions
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000
  )

  it.skipIf(python3 === null)(
    "falls back to PATH when OPENCODE_IPYNB_PYTHON is whitespace-only with no option",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-source-blank-path-"))
      const previousPython = process.env.OPENCODE_IPYNB_PYTHON
      const previousOptions = process.env.OPENCODE_IPYNB_OPTIONS
      delete process.env.OPENCODE_IPYNB_OPTIONS
      process.env.OPENCODE_IPYNB_PYTHON = "   "
      try {
        const result = await ipynbDoctorTool.execute(
          { includeSuggestions: true },
          context(dir)
        )
        const output = typeof result === "string" ? result : result.output
        expect(output).not.toContain("source: env")
        expect(output).toMatch(/source: path-python3?/)
        if (typeof result !== "string") {
          const selected = result.metadata?.selected as
            | { from?: string }
            | undefined
          expect(selected?.from).not.toBe("env")
        }
      } finally {
        if (previousPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
        else process.env.OPENCODE_IPYNB_PYTHON = previousPython
        if (previousOptions === undefined) delete process.env.OPENCODE_IPYNB_OPTIONS
        else process.env.OPENCODE_IPYNB_OPTIONS = previousOptions
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000
  )
})
