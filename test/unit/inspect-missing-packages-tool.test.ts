import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ToolContext } from "../../src/tool.js"
import { ipynbInspectTool } from "../../src/tools/inspect.js"
import { resolvePythonExecutable } from "../helpers.js"

type ToolOutput = { output: string; metadata?: Record<string, unknown> }
const run = (input: Record<string, unknown>, ctx: ToolContext) =>
  ipynbInspectTool.execute(input as never, ctx) as Promise<ToolOutput>

const writeNotebook = (dir: string, source: string): string => {
  const file = path.join(dir, "n.ipynb")
  fs.writeFileSync(
    file,
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          execution_count: null,
          metadata: {},
          outputs: [],
          source
        }
      ]
    })
  )
  return file
}

const context = (
  dir: string,
  options: Record<string, unknown> | undefined,
  asks: Array<{ permission: string; patterns: string[] }> = [],
  failAt?: number
): ToolContext => {
  let askCount = 0
  return {
    sessionID: "ses_inspect",
    messageID: "msg_inspect",
    agent: "build",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    pluginOptions: options,
    metadata: () => {},
    ask: async (request: { permission: string; patterns: string[] }) => {
      asks.push(request)
      askCount += 1
      if (failAt !== undefined && askCount === failAt) {
        throw new Error("host rejected the permission")
      }
    }
  } as unknown as ToolContext
}

const python = resolvePythonExecutable() ?? null

describe("ipynb_inspect > missing package checks", () => {
  it.skipIf(python === null)(
    "asks shell permission and reports unimportable modules through the real probe",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-inspect-pkg-"))
      const file = writeNotebook(dir, "import totally_missing_module_xyz")
      const asks: Array<{ permission: string; patterns: string[] }> = []
      try {
        const result = await run(
          { filePath: file, checkMissingPackages: true },
          context(dir, { pythonPath: python, warmKernel: false }, asks)
        )
        expect(asks.some((ask) => ask.permission === "read")).toBe(true)
        expect(asks.some((ask) => ask.permission === "shell")).toBe(true)
        expect(result.output).toContain("Missing packages")
        expect(result.output).toContain("not importable")
        const warnings = result.metadata?.missingPackageWarnings as unknown
        expect(Array.isArray(warnings)).toBe(true)
        expect(
          (warnings as ReadonlyArray<string>).some((warning) =>
            warning.includes("totally_missing_module_xyz")
          )
        ).toBe(true)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000
  )

  it("reports an invalid pythonPath only when missing-package checks are requested", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-inspect-badpy-"))
    const file = writeNotebook(dir, "x = 1")
    const previousPython = process.env.OPENCODE_IPYNB_PYTHON
    delete process.env.OPENCODE_IPYNB_PYTHON
    try {
      const invalid = await run(
        { filePath: file, checkMissingPackages: true },
        context(dir, { pythonPath: "relative/not-allowed" })
      )
      expect(invalid.metadata?.error).toBe(true)
      expect(invalid.output).toContain("Invalid pythonPath")

      const plain = await run(
        { filePath: file, checkMissingPackages: false },
        context(dir, { pythonPath: "relative/not-allowed" })
      )
      expect(plain.metadata?.error).toBeUndefined()
      expect(plain.metadata?.missingPackageCheck).toBe("not-requested")
      expect(plain.metadata?.missingPackagesChecked).toBe(false)
      expect(plain.output).toContain("| index | type |")
      expect(plain.output).toContain("not checked")
    } finally {
      if (previousPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
      else process.env.OPENCODE_IPYNB_PYTHON = previousPython
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports an explicit error instead of a false clean result when Python is unavailable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-inspect-nopy-"))
    const file = writeNotebook(dir, "import totally_missing_module_xyz")
    const asks: Array<{ permission: string; patterns: string[] }> = []
    const previousPath = process.env.PATH
    const previousPython = process.env.OPENCODE_IPYNB_PYTHON
    const emptyPath = path.join(dir, "empty-path")
    fs.mkdirSync(emptyPath)
    process.env.PATH = emptyPath
    delete process.env.OPENCODE_IPYNB_PYTHON
    try {
      const result = await run(
        { filePath: file, checkMissingPackages: true },
        context(
          dir,
          {
            preferUv: true,
            warmKernel: false,
            helperRelativePath: path.join(dir, "missing-helper.py")
          },
          asks
        )
      )
      expect(asks.some((ask) => ask.permission === "shell")).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(result.metadata?.missingPackageCheck).toBe("unavailable")
      expect(result.metadata?.missingPackagesChecked).toBe(false)
      expect(result.output).toContain("Cannot check missing packages")
      expect(result.output).not.toContain("(none")
    } finally {
      process.env.PATH = previousPath
      if (previousPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
      else process.env.OPENCODE_IPYNB_PYTHON = previousPython
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(python === null)(
    "distinguishes a checked clean notebook from a not-requested check",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-inspect-checked-"))
      const file = writeNotebook(dir, "import os")
      const asks: Array<{ permission: string; patterns: string[] }> = []
      try {
        const result = await run(
          { filePath: file, checkMissingPackages: true },
          context(
            dir,
            { pythonPath: python, warmKernel: false },
            asks
          )
        )
        expect(result.metadata?.error).toBeUndefined()
        expect(result.metadata?.missingPackageCheck).toBe("checked")
        expect(result.metadata?.missingPackagesChecked).toBe(true)
        expect(result.metadata?.missingPackageWarnings).toEqual([])
        expect(result.output).toContain("## Missing packages\n(none)")
        expect(result.output).not.toContain("not checked")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000
  )

  it("propagates a denied shell permission for missing-package checks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-inspect-deny-"))
    const file = writeNotebook(dir, "import os")
    try {
      await expect(
        run(
          { filePath: file, checkMissingPackages: true },
          context(dir, { pythonPath: python ?? "/nonexistent" }, [], 2)
        )
      ).rejects.toThrow("host rejected the permission")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
