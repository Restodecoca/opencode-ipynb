import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbDoctorTool } from "../../src/tools/doctor.js"
import type { ToolContext, ToolAskInput } from "../../src/tool.js"
import { missingTuiPeerSuggestion, probeTuiPeers } from "../../src/utils/tui-peers.js"
import { resolvePythonExecutable } from "../helpers.js"

const ENV = "OPENCODE_IPYNB_OPTIONS"
let savedEnvOptions: string | undefined

beforeEach(() => {
  savedEnvOptions = process.env[ENV]
  delete process.env[ENV]
})

afterEach(() => {
  if (savedEnvOptions === undefined) delete process.env[ENV]
  else process.env[ENV] = savedEnvOptions
})

type ContextOptions = {
  readonly signal?: AbortSignal
  readonly onAsk?: (request: ToolAskInput) => Promise<void> | void
}

const makeContext = (
  dir: string,
  pluginOptions: Record<string, unknown>,
  requests: ToolAskInput[] = [],
  options: ContextOptions = {}
): ToolContext =>
  ({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory: dir,
    worktree: dir,
    abort: options.signal ?? new AbortController().signal,
    pluginOptions: {
      preferUv: false,
      pythonPath: resolvePythonExecutable(),
      ...pluginOptions
    },
    metadata: () => {},
    ask: async (request: ToolAskInput) => {
      requests.push(request)
      await options.onAsk?.(request)
    }
  }) as unknown as ToolContext

const runDoctor = async (
  context: ToolContext
): Promise<{ output: string; metadata: Record<string, any> }> => {
  const result = await ipynbDoctorTool.execute(
    { includeSuggestions: true },
    context
  )
  if (typeof result === "string") {
    return { output: result, metadata: {} }
  }
  return { output: result.output, metadata: result.metadata ?? {} }
}

const fakePyright = (dir: string, body: string): string => {
  const script = path.join(dir, "fake-pyright")
  fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, "utf8")
  fs.chmodSync(script, 0o755)
  return script
}

describe("ipynb_doctor LSP diagnostics", () => {
  it.skipIf(process.platform === "win32")(
    "reports pyright version, metadata, and shell permission",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const log = path.join(dir, "pyright.log")
      const script = fakePyright(
        dir,
        `echo "$@" >> ${JSON.stringify(log)}\nprintf 'pyright 9.9.9\\n'`
      )
      const requests: ToolAskInput[] = []
      const logAtAsk: boolean[] = []
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, { pyrightPath: script, lspDiagnostics: true }, requests, {
            onAsk: () => {
              logAtAsk.push(fs.existsSync(log))
            }
          })
        )
        expect(output).toContain("## LSP diagnostics")
        expect(output).toContain("lspDiagnostics: enabled")
        expect(output).toContain("pyright 9.9.9")
        expect(output).toContain(script)
        expect(metadata.lsp).toMatchObject({
          lspDiagnostics: true,
          pyrightPath: script,
          executable: script,
          status: "ok",
          version: "pyright 9.9.9"
        })
        expect(logAtAsk.length).toBeGreaterThan(0)
        expect(logAtAsk.every((seen) => !seen)).toBe(true)
        expect(fs.readFileSync(log, "utf8")).toContain("--version")
        const shell = requests.find((request) => request.permission === "shell")
        expect(shell?.patterns).toContain(script)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it("reports a directory pyrightPath as not executable without an install suggestion", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
    const directory = path.join(dir, "pyright-dir")
    fs.mkdirSync(directory)
    try {
      const { output, metadata } = await runDoctor(
        makeContext(dir, { pyrightPath: directory })
      )
      expect(output).toContain("[pyright-not-executable] pyright")
      expect(output).toContain("is not a regular file")
      expect(output).not.toContain("Install it")
      expect(metadata.lsp).toMatchObject({
        executable: directory,
        status: "pyright-not-executable"
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")(
    "reports a non-executable pyright file as not executable",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const script = path.join(dir, "plain-pyright")
      fs.writeFileSync(script, "#!/bin/sh\nprintf 'pyright 9.9.9\\n'\n", "utf8")
      fs.chmodSync(script, 0o644)
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, { pyrightPath: script })
        )
        expect(output).toContain("[pyright-not-executable] pyright")
        expect(output).toContain("is not executable")
        expect(output).not.toContain("Install it")
        expect(metadata.lsp).toMatchObject({
          executable: script,
          status: "pyright-not-executable"
        })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32")(
    "classifies symlink loops and permission errors as not executable",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const loop = path.join(dir, "pyright-loop")
      fs.symlinkSync("pyright-loop", loop)
      try {
        const loopResult = await runDoctor(
          makeContext(dir, { pyrightPath: loop })
        )
        expect(loopResult.output).toContain("[pyright-not-executable] pyright")
        expect(loopResult.output).not.toContain("Install it")
        expect(loopResult.metadata.lsp).toMatchObject({
          status: "pyright-not-executable"
        })

        if (typeof process.getuid === "function" && process.getuid() !== 0) {
          const sealed = path.join(dir, "sealed")
          fs.mkdirSync(sealed)
          const blocked = path.join(sealed, "pyright")
          fs.writeFileSync(blocked, "#!/bin/sh\nexit 0\n", "utf8")
          fs.chmodSync(blocked, 0o755)
          fs.chmodSync(sealed, 0o000)
          try {
            const blockedResult = await runDoctor(
              makeContext(dir, { pyrightPath: blocked })
            )
            expect(blockedResult.output).toContain(
              "[pyright-not-executable] pyright"
            )
            expect(blockedResult.output).not.toContain("Install it")
            expect(blockedResult.metadata.lsp).toMatchObject({
              status: "pyright-not-executable"
            })
          } finally {
            fs.chmodSync(sealed, 0o755)
          }
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32")(
    "reports a spawn failure as not executable",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const script = path.join(dir, "bad-interpreter-pyright")
      fs.writeFileSync(script, "#!/definitely/missing/interpreter\n", "utf8")
      fs.chmodSync(script, 0o755)
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, { pyrightPath: script })
        )
        expect(output).toContain("[pyright-not-executable] pyright")
        expect(metadata.lsp).toMatchObject({
          executable: script,
          status: "pyright-not-executable"
        })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32")(
    "reports a pyright version timeout with a suggestion",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const script = fakePyright(dir, "sleep 5\nprintf 'pyright 9.9.9\\n'")
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, {
            pyrightPath: script,
            diagnosticsTimeoutMs: 200
          })
        )
        expect(output).toContain("[timeout] pyright")
        expect(output).toContain("timed out")
        expect(output).toContain("pyright --version timed out")
        expect(metadata.lsp).toMatchObject({
          executable: script,
          status: "timeout"
        })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000
  )

  it.skipIf(process.platform === "win32")(
    "reports an aborted pyright probe without throwing",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const started = path.join(dir, "started")
      const script = fakePyright(
        dir,
        `printf started > ${JSON.stringify(started)}\nsleep 5\nprintf 'pyright 9.9.9\\n'`
      )
      const controller = new AbortController()
      try {
        const pending = runDoctor(
          makeContext(
            dir,
            { pyrightPath: script, diagnosticsTimeoutMs: 5_000 },
            [],
            { signal: controller.signal }
          )
        )
        let launched = false
        for (let attempt = 0; attempt < 250; attempt += 1) {
          if (fs.existsSync(started)) {
            launched = true
            break
          }
          await Bun.sleep(20)
        }
        expect(launched).toBe(true)
        controller.abort()
        const { output, metadata } = await pending
        expect(output).toContain("[aborted] pyright")
        expect(output).toContain("pyright version probe was cancelled")
        expect(metadata.lsp).toMatchObject({
          executable: script,
          status: "aborted"
        })
      } finally {
        controller.abort()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000
  )

  it("refuses to spawn pyright when shell permission is denied", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
    const log = path.join(dir, "pyright.log")
    const script = path.join(dir, "fake-pyright")
    fs.writeFileSync(
      script,
      `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nprintf 'pyright 9.9.9\\n'\n`,
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    const requests: ToolAskInput[] = []
    try {
      await expect(
        ipynbDoctorTool.execute(
          { includeSuggestions: true },
          makeContext(dir, { pyrightPath: script }, requests, {
            onAsk: (request) => {
              if (request.permission === "shell") {
                throw new Error("shell denied by host")
              }
            }
          })
        )
      ).rejects.toThrow("shell denied by host")
      const shell = requests.find((request) => request.permission === "shell")
      expect(shell?.patterns).toContain(script)
      expect(fs.existsSync(log)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")(
    "does not spawn pyright created during the permission prompt",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const log = path.join(dir, "pyright.log")
      const script = path.join(dir, "created-in-prompt")
      const requests: ToolAskInput[] = []
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, { pyrightPath: script }, requests, {
            onAsk: (request) => {
              if (request.permission !== "shell") return
              fs.writeFileSync(
                script,
                `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nprintf 'pyright 9.9.9\\n'\n`,
                "utf8"
              )
              fs.chmodSync(script, 0o755)
            }
          })
        )
        const shell = requests.find((request) => request.permission === "shell")
        expect(shell?.patterns).not.toContain(script)
        expect(output).toContain("[pyright-not-found] pyright")
        expect(metadata.lsp).toMatchObject({
          pyrightPath: script,
          status: "pyright-not-found"
        })
        expect(fs.existsSync(log)).toBe(false)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it("reports a missing pyright path with an install suggestion", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
    const missing = path.join(dir, "missing-pyright")
    try {
      const { output, metadata } = await runDoctor(
        makeContext(dir, { pyrightPath: missing })
      )
      expect(output).toContain("## LSP diagnostics")
      expect(output).toContain("[pyright-not-found] pyright")
      expect(output).toContain("Install it")
      expect(output).toContain("pyrightPath")
      expect(output).not.toContain("Everything looks good.")
      expect(metadata.lsp).toMatchObject({
        pyrightPath: missing,
        status: "pyright-not-found"
      })
      expect(metadata.lsp.executable).toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports an invalid relative pyrightPath without spawning", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
    try {
      const { output, metadata } = await runDoctor(
        makeContext(dir, { pyrightPath: "tools/pyright" })
      )
      expect(output).toContain("## LSP diagnostics")
      expect(output).toContain("[invalid] pyright")
      expect(output).toContain("pyrightPath must be absolute or a bare command name")
      expect(metadata.lsp).toMatchObject({
        pyrightPath: "tools/pyright",
        status: "invalid"
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")(
    "reports a pyright executable that exits with an error",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const script = fakePyright(
        dir,
        `printf 'boom\\n' >&2\nexit 3`
      )
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, { pyrightPath: script })
        )
        expect(output).toContain("## LSP diagnostics")
        expect(output).toContain("[pyright-not-executable] pyright")
        expect(output).toContain("exited with code 3")
        expect(output).toContain("boom")
        expect(metadata.lsp).toMatchObject({
          executable: script,
          status: "pyright-not-executable"
        })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32")(
    "reports disabled automatic diagnostics and runtime/TUI peers",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-doctor-lsp-"))
      const script = fakePyright(dir, `printf 'pyright 9.9.9\\n'`)
      try {
        const { output, metadata } = await runDoctor(
          makeContext(dir, {
            pyrightPath: script,
            lspDiagnostics: false,
            warmKernel: true
          })
        )
        expect(output).toContain("lspDiagnostics: disabled")
        expect(output).toContain("pyright 9.9.9")
        expect(output).toContain("## Runtime and TUI")
        expect(output).toContain("warmKernel: enabled")
        expect(output).toContain("[ok] @opentui/core")
        expect(output).toContain("[ok] @opentui/solid")
        expect(output).toContain("[ok] solid-js")
        expect(metadata.runtime).toMatchObject({
          warmKernel: true,
          tuiPeers: {
            "@opentui/core": true,
            "@opentui/solid": true,
            "solid-js": true
          }
        })
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )
})

describe("TUI peer dependency probing", () => {
  it("probes node_modules manifests without running module resolution", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-tui-peers-"))
    try {
      const missing = probeTuiPeers(dir)
      expect(missing.every((peer) => !peer.available)).toBe(true)
      expect(missing.every((peer) => typeof peer.reason === "string")).toBe(true)
      expect(missingTuiPeerSuggestion(missing)).toContain("@opentui/core")
      expect(missingTuiPeerSuggestion(missing)).toContain("@opentui/solid")
      expect(missingTuiPeerSuggestion(missing)).toContain("solid-js")

      for (const installed of ["@opentui/core", "solid-js"]) {
        const packageDir = path.join(dir, "node_modules", ...installed.split("/"))
        fs.mkdirSync(packageDir, { recursive: true })
        fs.writeFileSync(
          path.join(packageDir, "package.json"),
          JSON.stringify({ version: installed === "solid-js" ? "1.9.16" : "0.9.4" }),
          "utf8"
        )
      }
      const partial = probeTuiPeers(dir)
      expect(partial.find((peer) => peer.name === "@opentui/core")?.available).toBe(
        true
      )
      expect(partial.find((peer) => peer.name === "solid-js")?.available).toBe(true)
      expect(
        partial.find((peer) => peer.name === "@opentui/solid")?.available
      ).toBe(false)
      const suggestion = missingTuiPeerSuggestion(partial)
      expect(suggestion).toContain("@opentui/solid")
      expect(suggestion).not.toContain("@opentui/core")
      expect(suggestion).not.toContain("solid-js,")

      const coreManifest = path.join(
        dir,
        "node_modules",
        "@opentui",
        "core",
        "package.json"
      )
      fs.writeFileSync(coreManifest, JSON.stringify({ version: "0.7.9" }), "utf8")
      const tooOld = probeTuiPeers(dir)
      const tooOldCore = tooOld.find((peer) => peer.name === "@opentui/core")
      expect(tooOldCore?.available).toBe(false)
      expect(tooOldCore?.version).toBe("0.7.9")
      expect(tooOldCore?.reason).toContain("below required >=0.8.0")
      expect(missingTuiPeerSuggestion(tooOld)).toContain("@opentui/core")

      fs.writeFileSync(coreManifest, JSON.stringify({}), "utf8")
      const unversioned = probeTuiPeers(dir).find(
        (peer) => peer.name === "@opentui/core"
      )
      expect(unversioned?.available).toBe(false)
      expect(unversioned?.reason).toContain("has no version")

      fs.writeFileSync(
        coreManifest,
        JSON.stringify({ version: "0.8.0-beta.1" }),
        "utf8"
      )
      const prereleasePeer = probeTuiPeers(dir).find(
        (peer) => peer.name === "@opentui/core"
      )
      expect(prereleasePeer?.available).toBe(false)
      expect(prereleasePeer?.reason).toContain("prerelease version")
      expect(missingTuiPeerSuggestion(probeTuiPeers(dir))).toContain("@opentui/core")

      fs.writeFileSync(
        coreManifest,
        JSON.stringify({ version: "0.9.4+build.1" }),
        "utf8"
      )
      expect(
        probeTuiPeers(dir).find((peer) => peer.name === "@opentui/core")?.available
      ).toBe(true)

      fs.writeFileSync(coreManifest, JSON.stringify({ version: "0.9.4" }), "utf8")

      const repoPeers = probeTuiPeers()
      expect(repoPeers.every((peer) => peer.available)).toBe(true)
      expect(repoPeers.every((peer) => peer.version !== undefined)).toBe(true)
      expect(missingTuiPeerSuggestion(repoPeers)).toBeUndefined()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
