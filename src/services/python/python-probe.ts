import { spawn, type ChildProcess } from "node:child_process"
import * as os from "node:os"
import { killProcessTree } from "../../utils/process/process-tree.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"
import { isCancelled } from "../../utils/abort.js"
import type { DependencyCheck, PythonProbeResult } from "./PythonService.js"

const MAX_PROBE_STDOUT_BYTES = 8 * 1024 * 1024
const PROBE_TIMEOUT_MS = 4_000
export const REQUIRED_DEPS = ["nbformat", "nbclient", "jupyter_client", "ipykernel"] as const

const probeEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.PYTHONPATH
  delete env.PYTHONHOME
  return env
}

const killProbeTree = (
  child: ChildProcess,
  warningSink?: WarningSink,
  context = "killing the Python probe"
): void => {
  killProcessTree(child, "SIGKILL", undefined, (error) => {
    warningSink?.add(warningFrom("cleanup", error, context))
  })
}

const probeOnce = (
  executable: string,
  onFailure?: (reason: string) => void,
  warningSink?: WarningSink,
  signal?: AbortSignal
): Promise<PythonProbeResult | null> =>
  new Promise((resolve) => {
    if (isCancelled(signal)) {
      resolve(null)
      return
    }
    const child = spawn(
      executable,
      ["-E", "-c", "import sys; print(sys.executable); print(sys.version.split()[0])"],
      {
        cwd: os.tmpdir(),
        env: probeEnv(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      }
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const settle = (value: PythonProbeResult | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const kill = (): void => killProbeTree(child, warningSink)
    const onAbort = (): void => {
      kill()
      settle(null)
    }
    timer = setTimeout(() => {
      kill()
      onFailure?.(`timed out after ${PROBE_TIMEOUT_MS}ms`)
      settle(null)
    }, PROBE_TIMEOUT_MS)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (isCancelled(signal)) onAbort()
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_PROBE_STDOUT_BYTES) return
      const take = chunk.subarray(0, MAX_PROBE_STDOUT_BYTES - stdoutBytes)
      stdoutBytes += take.length
      stdoutChunks.push(take)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 4_000) return
      const take = chunk.subarray(0, 4_000 - stderrBytes)
      stderrBytes += take.length
      stderrChunks.push(take)
    })
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code
      onFailure?.(code ?? error.message)
      settle(null)
    })
    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim()
        onFailure?.(
          stderr.split(/\r?\n/).filter(Boolean).at(-1) ?? `exited with code ${code}`
        )
        settle(null)
        return
      }
      const out = Buffer.concat(stdoutChunks).toString("utf8").trim()
      const lines = out.split(/\r?\n/)
      const exe = lines[0] ?? executable
      const version = lines[1] ?? "?"
      settle({ pythonPath: exe, version, executable, from: "path-python" })
    })
  })

export const probeWithFrom = async (
  executable: string,
  from: PythonProbeResult["from"],
  onFailure?: (reason: string) => void,
  warningSink?: WarningSink,
  signal?: AbortSignal
): Promise<PythonProbeResult | null> => {
  if (isCancelled(signal)) return null
  const result = await probeOnce(executable, onFailure, warningSink, signal)
  if (!result) return null
  return { ...result, from }
}

export const checkImport = (
  pythonPath: string,
  module: string,
  warningSink?: WarningSink,
  signal?: AbortSignal
): Promise<DependencyCheck> =>
  new Promise((resolve) => {
    if (isCancelled(signal)) {
      resolve({ name: module, available: false, detail: "aborted" })
      return
    }
    const child = spawn(
      pythonPath,
      [
        "-E",
        "-c",
        `import sys
sys.path[:] = [p for p in sys.path if p not in ("", ".")]
import importlib.util, importlib.metadata
root = ${JSON.stringify(module)}.split(".")[0]
try:
    spec = importlib.util.find_spec(root)
except Exception:
    spec = None
if spec is None:
    raise SystemExit(1)
try:
    print(importlib.metadata.version(${JSON.stringify(module)}))
except Exception:
    print("ok")`
      ],
      {
        cwd: os.tmpdir(),
        env: probeEnv(),
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      }
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const settle = (value: DependencyCheck): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const kill = (): void =>
      killProbeTree(child, warningSink, "killing the Python import probe")
    const onAbort = (): void => {
      kill()
      settle({ name: module, available: false, detail: "aborted" })
    }
    timer = setTimeout(() => {
      kill()
      settle({ name: module, available: false, detail: "timeout" })
    }, PROBE_TIMEOUT_MS)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (isCancelled(signal)) onAbort()
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_PROBE_STDOUT_BYTES) return
      const take = chunk.subarray(0, MAX_PROBE_STDOUT_BYTES - stdoutBytes)
      stdoutBytes += take.length
      stdoutChunks.push(take)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 4_000) return
      const take = chunk.subarray(0, 4_000 - stderrBytes)
      stderrBytes += take.length
      stderrChunks.push(take)
    })
    child.on("error", (err) => {
      settle({ name: module, available: false, detail: err.message })
    })
    child.on("close", (code) => {
      if (code === 0) {
        const version = Buffer.concat(stdoutChunks).toString("utf8").trim() || "ok"
        settle({ name: module, available: true, detail: version })
      } else {
        const err = Buffer.concat(stderrChunks).toString("utf8").trim().split("\n").slice(-1)[0] ?? "missing"
        settle({ name: module, available: false, detail: err })
      }
    })
  })


const checkImportsChunk = (
  pythonPath: string,
  modules: ReadonlyArray<string>,
  signal?: AbortSignal,
  warningSink?: WarningSink
): Promise<ReadonlyArray<DependencyCheck>> =>
  new Promise((resolve) => {
    if (modules.length === 0) {
      resolve([])
      return
    }
    const roots = [...new Set(modules.map((m) => m.split(".")[0]!))]
    if (signal?.aborted) {
      resolve(roots.map((name) => ({ name, available: false, detail: "aborted" })))
      return
    }
    const child = spawn(
      pythonPath,
      [
        "-E",
        "-c",
        `import sys
sys.path[:] = [p for p in sys.path if p not in ("", ".")]
import os, json, importlib.util, importlib.metadata
out = {}
for root in json.loads(os.environ.get("OPENCODE_IPYNB_MODULES", "[]")):
    try:
        spec = importlib.util.find_spec(root)
    except Exception:
        spec = None
    if spec is None:
        out[root] = {"available": False, "detail": "not found"}
        continue
    try:
        out[root] = {"available": True, "detail": importlib.metadata.version(root)}
    except Exception:
        out[root] = {"available": True, "detail": "ok"}
print(json.dumps(out))`
      ],
      {
        cwd: os.tmpdir(),
        env: { ...probeEnv(), OPENCODE_IPYNB_MODULES: JSON.stringify(roots) },
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      }
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    const kill = (): void =>
      killProbeTree(child, warningSink, "killing the Python batch probe")
    const unavailable = (detail: string): ReadonlyArray<DependencyCheck> =>
      roots.map((name) => ({ name, available: false, detail }))
    const timeoutMs = Math.min(
      30_000,
      PROBE_TIMEOUT_MS + roots.length * 100
    )
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const settle = (
      checks: ReadonlyArray<DependencyCheck>,
      terminate: boolean
    ): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      if (terminate) kill()
      resolve(checks)
    }
    const onAbort = (): void => settle(unavailable("aborted"), true)
    timer = setTimeout(() => settle(unavailable("timeout"), true), timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) onAbort()
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_PROBE_STDOUT_BYTES) return
      const take = chunk.subarray(0, MAX_PROBE_STDOUT_BYTES - stdoutBytes)
      stdoutBytes += take.length
      stdoutChunks.push(take)
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 4_000) return
      const take = chunk.subarray(0, 4_000 - stderrBytes)
      stderrBytes += take.length
      stderrChunks.push(take)
    })
    child.on("error", (err) => {
      settle(unavailable(err.message), false)
    })
    child.on("close", (code) => {
      if (code !== 0) {
        const detail =
          Buffer.concat(stderrChunks).toString("utf8").trim().split("\n").slice(-1)[0] ??
          "missing"
        settle(unavailable(detail), false)
        return
      }
      try {
        const parsed = JSON.parse(
          Buffer.concat(stdoutChunks).toString("utf8").trim()
        ) as Record<string, { available?: boolean; detail?: unknown }>
        settle(
          roots.map((name) => ({
            name,
            available: parsed[name]?.available === true,
            detail:
              typeof parsed[name]?.detail === "string"
                ? String(parsed[name]!.detail)
                : "ok"
          })),
          false
        )
      } catch {
        settle(unavailable("invalid output"), false)
      }
    })
  })

const IMPORTS_BATCH_SIZE = 128

export const checkImportsBatch = async (
  pythonPath: string,
  modules: ReadonlyArray<string>,
  signal?: AbortSignal,
  warningSink?: WarningSink
): Promise<ReadonlyArray<DependencyCheck>> => {
  const roots = [...new Set(modules.map((m) => m.split(".")[0]!))]
  const checks: DependencyCheck[] = []
  const tooLong: DependencyCheck[] = roots
    .filter((name) => name.length > 256)
    .map((name) => ({
      name,
      available: false,
      detail: "module name is too long"
    }))
  checks.push(...tooLong)
  const usable = roots.filter((name) => name.length <= 256)
  const envBudget = process.platform === "win32" ? 16_000 : 60_000
  const chunks: string[][] = []
  let current: string[] = []
  let currentBytes = 2
  for (const name of usable) {
    const size = JSON.stringify(name).length + 3
    if (
      current.length > 0 &&
      (current.length >= IMPORTS_BATCH_SIZE ||
        currentBytes + size > envBudget)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 2
    }
    current.push(name)
    currentBytes += size
  }
  if (current.length > 0) chunks.push(current)
  for (const chunk of chunks) {
    if (signal?.aborted) break
    try {
      checks.push(
        ...(await checkImportsChunk(pythonPath, chunk, signal, warningSink))
      )
    } catch (error) {
      checks.push(
        ...chunk.map((name) => ({
          name,
          available: false,
          detail: `spawn failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        }))
      )
    }
  }
  const byName = new Map(checks.map((check) => [check.name, check]))
  return roots.map(
    (name) =>
      byName.get(name) ?? {
        name,
        available: false,
        detail: isCancelled(signal) ? "aborted" : "not checked"
      }
  )
}
