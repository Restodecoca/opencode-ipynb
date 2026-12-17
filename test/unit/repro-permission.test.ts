import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbReproTool } from "../../src/tools/repro.js"
import { ipynbDoctorTool } from "../../src/tools/doctor.js"
import type { ToolContext } from "../../src/tool.js"
import { resolvePythonExecutable } from "../helpers.js"

const notebook = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: "x = 1"
    }
  ]
}

describe("ipynb_repro permission ordering", () => {
  it.skipIf(process.platform === "win32")("never spawns the interpreter when shell is denied", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-repro-perm-"))
    const file = path.join(dir, "n.ipynb")
    const log = path.join(dir, "python-called.log")
    const wrapper = path.join(dir, "python-wrapper")
    fs.writeFileSync(file, JSON.stringify(notebook))
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\necho called >> ${JSON.stringify(log)}\nexec ${JSON.stringify(resolvePythonExecutable() ?? "python3")} "$@"\n`,
      "utf8"
    )
    fs.chmodSync(wrapper, 0o755)
    const context = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: dir,
      worktree: dir,
      abort: new AbortController().signal,
      pluginOptions: { pythonPath: wrapper, preferUv: false },
      metadata: () => {},
      ask: async (request: { permission: string; patterns?: string[] }) => {
        if (request.permission === "shell") {
          patterns.push(...(request.patterns ?? []))
          throw new Error("shell denied by host")
        }
      }
    } as unknown as ToolContext
    const patterns: string[] = []
    try {
      await expect(
        ipynbReproTool.execute({ filePath: file }, context)
      ).rejects.toThrow()
      expect(fs.existsSync(log)).toBe(false)
      expect(
        patterns.some((pattern) => pattern.endsWith("ipynb_runner.py"))
      ).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("rejects a symlink swap during the repro shell prompt without leaking secret metadata", async () => {
    const python = resolvePythonExecutable()
    if (python === undefined) return
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-repro-swap-"))
    const approved = path.join(dir, "approved.ipynb")
    const secret = path.join(dir, "secret.ipynb")
    const mk = (displayName: string, source: string) =>
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: displayName, language: "python", name: "python3" },
          language_info: { name: "python" }
        },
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
    fs.writeFileSync(approved, mk("APPROVED_KERNEL", "approved = 1"))
    fs.writeFileSync(
      secret,
      mk("SECRET_REPRO_METADATA_XYZ", "SECRET_NOTEBOOK_CELL = 1")
    )
    let swapped = false
    const context = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: dir,
      worktree: dir,
      abort: new AbortController().signal,
      pluginScope: {},
      pluginOptions: { pythonPath: python, preferUv: false, lspDiagnostics: false },
      metadata: () => {},
      ask: async (request: {
        permission: string
        metadata?: { action?: string }
      }) => {
        if (
          !swapped &&
          request.permission === "shell" &&
          request.metadata?.action === "ipynb_repro_probe"
        ) {
          swapped = true
          fs.rmSync(approved)
          fs.symlinkSync(secret, approved)
        }
      }
    } as unknown as ToolContext
    try {
      const result = (await ipynbReproTool.execute(
        { filePath: approved },
        context
      )) as { output?: string; metadata?: Record<string, unknown> }
      const text = result.output ?? JSON.stringify(result)
      expect(swapped).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(text).not.toContain("SECRET_REPRO_METADATA_XYZ")
      expect(text).not.toContain("SECRET_NOTEBOOK_CELL")
      expect(text).toContain("changed after the read was approved")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("ipynb_doctor asks for containment helpers even without Python", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-contain-"))
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin)
    const log = path.join(dir, "containment.log")
    for (const name of ["setpriv", "unshare", "true"]) {
      const script = path.join(bin, name)
      fs.writeFileSync(
        script,
        `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}\nexit 0\n`,
        "utf8"
      )
      fs.chmodSync(script, 0o755)
    }
    const previousPath = process.env.PATH
    process.env.PATH = bin
    const patterns: string[] = []
    const context = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: dir,
      worktree: dir,
      abort: new AbortController().signal,
      pluginOptions: { preferUv: false },
      metadata: () => {},
      ask: async (request: { permission: string; patterns?: string[] }) => {
        if (request.permission === "shell") {
          patterns.push(...(request.patterns ?? []))
          throw new Error("shell denied by host")
        }
      }
    } as unknown as ToolContext
    try {
      await expect(
        ipynbDoctorTool.execute({ includeSuggestions: true }, context)
      ).rejects.toThrow()
      expect(patterns).toContain(path.join(bin, "setpriv"))
      expect(patterns).toContain(path.join(bin, "unshare"))
      expect(patterns).toContain(path.join(bin, "true"))
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("ipynb_doctor stops without spawning containment after probe cancellation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-cancel-"))
    const bin = path.join(dir, "bin")
    fs.mkdirSync(bin)
    const log = path.join(dir, "containment.log")
    for (const name of ["setpriv", "unshare", "true"]) {
      const script = path.join(bin, name)
      fs.writeFileSync(
        script,
        `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}\nexit 0\n`,
        "utf8"
      )
      fs.chmodSync(script, 0o755)
    }
    const slowPython = path.join(dir, "slow-python")
    fs.writeFileSync(slowPython, "#!/bin/sh\nexec /bin/sleep 5\n", "utf8")
    fs.chmodSync(slowPython, 0o755)
    const previousPath = process.env.PATH
    process.env.PATH = bin
    const controller = new AbortController()
    const context = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: dir,
      worktree: dir,
      abort: controller.signal,
      pluginOptions: { pythonPath: slowPython, preferUv: false },
      metadata: () => {},
      ask: async () => {}
    } as unknown as ToolContext
    const timer = setTimeout(() => controller.abort(), 50)
    try {
      const result = (await ipynbDoctorTool.execute(
        { includeSuggestions: true },
        context
      )) as { output: string; metadata?: Record<string, unknown> }
      expect(controller.signal.aborted).toBe(true)
      expect(result.metadata?.error).toBe(true)
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      clearTimeout(timer)
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it("ipynb_doctor also refuses to probe when shell is denied", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-perm-"))
    const log = path.join(dir, "python-called.log")
    const wrapper = path.join(dir, "python-wrapper")
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\necho called >> ${JSON.stringify(log)}\nexec ${JSON.stringify(resolvePythonExecutable() ?? "python3")} "$@"\n`,
      "utf8"
    )
    fs.chmodSync(wrapper, 0o755)
    const context = {
      sessionID: "test",
      messageID: "test",
      agent: "test",
      directory: dir,
      worktree: dir,
      abort: new AbortController().signal,
      pluginOptions: { pythonPath: wrapper, preferUv: false },
      metadata: () => {},
      ask: async (request: { permission: string }) => {
        if (request.permission === "shell") {
          throw new Error("shell denied by host")
        }
      }
    } as unknown as ToolContext
    try {
      await expect(
        ipynbDoctorTool.execute({ includeSuggestions: true }, context)
      ).rejects.toThrow()
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
