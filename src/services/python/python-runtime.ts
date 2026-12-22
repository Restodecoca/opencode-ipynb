import { fileURLToPath } from "node:url"
import * as path from "node:path"
import { isExecutableFile, isRegularFile, realpathSyncOrUndefined } from "../../utils/fs/fs-probe.js"
import type { PythonDoctor } from "./PythonService.js"

const HELPER_ENV_KEYS = [
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PYTHONINSPECT"
] as const

export const helperSpawnEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  delete env.OPENCODE_IPYNB_JUPYTER_TOKEN
  for (const key of HELPER_ENV_KEYS) delete env[key]
  return env
}

export const kernelEnvOverrides = (): Record<string, string> | undefined => {
  const out: Record<string, string> = {}
  for (const key of HELPER_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === "string") out[key] = value
  }
  return Object.keys(out).length === 0 ? undefined : out
}

export const pythonInterpreterResources = (
  configured?: string
): ReadonlyArray<string> => {
  const names =
    process.platform === "win32"
      ? ["python.exe", "python3.exe"]
      : ["python", "python3"]
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const out = new Set<string>()
  const add = (candidate: string): boolean => {
    if (!isRegularFile(candidate)) return false
    const real = realpathSyncOrUndefined(candidate)
    if (real === undefined) return false
    out.add(candidate)
    out.add(real)
    return true
  }
  if (configured !== undefined && configured.length > 0) {
    if (path.isAbsolute(configured)) {
      add(configured)
    } else {
      const configuredNames =
        process.platform === "win32" && !configured.endsWith(".exe")
          ? [configured, `${configured}.exe`]
          : [configured]
      outer: for (const name of configuredNames) {
        for (const dir of dirs) {
          if (!path.isAbsolute(dir)) continue
          const candidate = path.join(dir, name)
          if (isExecutableFile(candidate) && add(candidate)) break outer
        }
      }
    }
    return [...out]
  }
  for (const name of names) {
    let found = false
    for (const dir of dirs) {
      if (!path.isAbsolute(dir)) continue
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate) && add(candidate)) {
        found = true
        break
      }
    }
    if (found) break
  }
  return [...out]
}

export const pathPythonCandidates = (): ReadonlyArray<string> =>
  pythonInterpreterResources().filter(
    (value) => realpathSyncOrUndefined(value) === value
  )

const __filename = fileURLToPath(import.meta.url)

let findHelperWarned = false

const packageRootFrom = (start: string): string | undefined => {
  let current = path.resolve(start)
  for (;;) {
    if (isRegularFile(path.join(current, "package.json"))) return current
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export const findHelper = (rel: string): string | undefined => {
  const candidates: string[] = []
  if (path.isAbsolute(rel)) {
    candidates.push(rel)
  } else {
    const moduleDir = path.dirname(__filename)
    const root = packageRootFrom(moduleDir) ?? path.resolve(moduleDir, "..")
    candidates.push(path.resolve(root, rel))
  }
  for (const c of candidates) {
    if (isRegularFile(c)) return c
  }
  if (!findHelperWarned) {
    findHelperWarned = true
    console.warn(
      `[opencode-ipynb] python helper not found. Checked these locations:\n` +
        candidates.map((c) => `  - ${c}`).join("\n") +
        `\nThe plugin ships the helper; reinstall via npm or run from a plugin checkout.`
    )
  }
  return undefined
}

export const buildSuggestions = (
  doctor: Omit<PythonDoctor, "suggestions">,
  preferUv: boolean
): string[] => {
  const out: string[] = []
  if (!doctor.selected) {
    out.push(
      "No working Python interpreter was found. Set the plugin `pythonPath` option or `OPENCODE_IPYNB_PYTHON` env, or install Python on PATH."
    )
  }
  if (doctor.selected) {
    const missing = doctor.dependencies.filter((d) => !d.available).map((d) => d.name)
    if (missing.length > 0) {
      const cmd = preferUv ? "uv pip install" : "pip install"
      out.push(
        `Missing Python dependencies: ${missing.join(", ")}. Run: ${cmd} ${missing.join(" ")}`
      )
      if (preferUv) {
        out.push(
          "Tip: `uv` is preferred because it is fast and avoids touching the system Python. Install it from https://docs.astral.sh/uv/."
        )
      }
    }
  }
  if (!doctor.helperPath) {
    out.push(
      `Could not find python/ipynb_runner.py. Make sure you installed the plugin via npm (it ships the helper) or run from a checkout of the repository.`
    )
  }
  if (out.length === 0) {
    out.push("Everything looks good. You can run ipynb_run.")
  }
  return out
}
