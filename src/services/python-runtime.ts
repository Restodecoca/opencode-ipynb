import { fileURLToPath } from "node:url"
import * as fs from "node:fs"
import * as path from "node:path"
import type { PythonDoctor } from "./PythonService.js"

const HELPER_ENV_KEYS = [
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PYTHONINSPECT"
] as const

export const helperSpawnEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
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
    try {
      if (!fs.statSync(candidate).isFile()) return false
    } catch {
      return false
    }
    out.add(candidate)
    try {
      out.add(fs.realpathSync(candidate))
    } catch {
      out.add(candidate)
    }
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
          try {
            fs.accessSync(candidate, fs.constants.X_OK)
            if (add(candidate)) break outer
          } catch {
            continue
          }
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
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        if (add(candidate)) {
          found = true
          break
        }
      } catch {
        continue
      }
    }
    if (found) break
  }
  return [...out]
}

export const pathPythonCandidates = (): ReadonlyArray<string> =>
  pythonInterpreterResources().filter((value) => {
    try {
      return fs.realpathSync(value) === value
    } catch {
      return false
    }
  })

const __filename = fileURLToPath(import.meta.url)

let findHelperWarned = false

export const findHelper = (rel: string): string | undefined => {
  const candidates: string[] = []
  if (path.isAbsolute(rel)) {
    candidates.push(rel)
  } else {
    const distDir = path.dirname(__filename)
    candidates.push(
      path.basename(distDir) === "dist"
        ? path.resolve(distDir, "..", rel)
        : path.resolve(distDir, "..", "..", rel)
    )
  }
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c
    } catch {
      continue
    }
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
