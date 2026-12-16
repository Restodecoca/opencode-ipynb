import { z } from "zod"
import * as fs from "node:fs"
import * as path from "node:path"
import { isMissingPathError, isPermissionError } from "./utils/fs/fs-errors.js"
import { isExecutableFile } from "./utils/fs/fs-probe.js"
import {
  DEFAULT_WARM_KERNEL_IDLE_TIMEOUT_MS,
  DEFAULT_WARM_KERNEL_MAX_KERNELS
} from "./utils/limits.js"

export const PluginOptionsSchema = z.object({
  pythonPath: z
    .string()
    .optional()
    .describe(
      "Absolute path to a Python interpreter, or a bare name resolved through PATH. OPENCODE_IPYNB_PYTHON overrides this option; otherwise the plugin uses 'python' when present, else 'python3'. Relative path-like values are rejected."
    ),
  preferUv: z
    .boolean()
    .optional()
    .default(true)
    .describe("If true, the doctor tool will suggest `uv pip install` instead of `pip install`."),
  helperRelativePath: z
    .string()
    .optional()
    .default("python/ipynb_runner.py")
    .describe("Path to the Python helper, relative to the plugin package or absolute. It is never resolved from the project worktree."),
  defaultTimeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .default(120_000)
    .describe("Default timeout (ms) for ipynb_run when the caller does not specify one."),
  allowOutsideWorktree: z
    .boolean()
    .optional()
    .describe(
      "Power-user escape hatch: when true, PathService.ensureInsideWorktree becomes a no-op and accepts paths outside the worktree. Use at your own risk."
    ),
  defaultMaxOutputChars: z
    .number()
    .int()
    .positive()
    .optional()
    .default(6_000)
    .describe(
      "Default maximum number of output characters per cell for ipynb_read, ipynb_outputs read, ipynb_outputs read_error, and ipynb_run. Callers can still pass an explicit maxOutputChars to override."
    ),
  warmKernel: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Keep a long-lived Python kernel per notebook path so successive ipynb_run calls reuse the same kernel state. Default: false (one-shot subprocess per call). Requires nbformat/nbclient/jupyter_client/ipykernel in the user's Python."
    ),
  warmKernelIdleTimeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .default(DEFAULT_WARM_KERNEL_IDLE_TIMEOUT_MS)
    .describe(
      "Idle timeout (ms) before an unused warm kernel is shut down. Default: 1800000 (30 minutes). Busy kernels with pending requests are never reaped."
    ),
  warmKernelMaxKernels: z
    .number()
    .int()
    .positive()
    .optional()
    .default(DEFAULT_WARM_KERNEL_MAX_KERNELS)
    .describe(
      "Maximum number of live warm kernels per plugin scope. Default: 8. When exceeded, the least recently used idle kernels are evicted; busy kernels are never evicted."
    ),
  lspDiagnostics: z
    .boolean()
    .optional()
    .default(true)
    .describe(
      "Run pyright on the notebook's virtual Python document after code-changing tools and append errors to the result. Set false to disable the extra diagnostics pass."
    ),
  pyrightPath: z
    .string()
    .optional()
    .default("pyright")
    .describe(
      "Pyright executable used for notebook diagnostics. Set an absolute path if pyright is not on PATH."
    ),
  diagnosticsTimeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .default(15_000)
    .describe("Timeout (ms) for the notebook diagnostics pass.")
})
export type PluginOptions = z.infer<typeof PluginOptionsSchema>

const findExecutable = (name: string): string | undefined => {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const names =
    process.platform === "win32" && !/\.[a-z0-9]+$/i.test(name)
      ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name]
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue
    for (const candidateName of names) {
      const candidate = path.join(dir, candidateName)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return undefined
}

export const resolvePythonPath = (
  options: Pick<PluginOptions, "pythonPath">
): string | undefined => {
  const env = process.env.OPENCODE_IPYNB_PYTHON
  const value =
    env !== undefined && env.trim().length > 0 ? env : options.pythonPath
  if (value === undefined || value.trim().length === 0) return undefined
  const trimmed = value.trim()
  if (!path.isAbsolute(trimmed) && /[\\/]/.test(trimmed)) {
    throw new Error(
      "pythonPath must be absolute or a bare command name resolved through PATH"
    )
  }
  const resolved = path.isAbsolute(trimmed)
    ? trimmed
    : findExecutable(trimmed)
  if (resolved === undefined) {
    throw new Error(`pythonPath "${trimmed}" was not found on PATH`)
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new Error(`pythonPath "${resolved}" does not exist`)
    }
    throw new Error(
      `pythonPath "${resolved}" could not be inspected: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
  if (!stat.isFile()) {
    throw new Error(`pythonPath "${resolved}" is not a regular file`)
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    throw new Error(
      `pythonPath "${resolved}" is a batch shim; use python.exe or an absolute interpreter`
    )
  }
  if (process.platform !== "win32") {
    try {
      fs.accessSync(resolved, fs.constants.X_OK)
    } catch (error) {
      if (isPermissionError(error)) {
        throw new Error(`pythonPath "${resolved}" is not executable`)
      }
      throw new Error(
        `pythonPath "${resolved}" could not be checked: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  return resolved
}

export type PythonPathProbe =
  | { readonly ok: true; readonly path: string | undefined }
  | { readonly ok: false; readonly error: Error }

export const probePythonPath = (
  options: Pick<PluginOptions, "pythonPath">
): PythonPathProbe => {
  try {
    return { ok: true, path: resolvePythonPath(options) }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error))
    }
  }
}

export const parsePluginOptions = (
  raw: unknown,
  fallback: Partial<PluginOptions> = {}
): PluginOptions => {
  const base = PluginOptionsSchema.parse(fallback)
  if (raw === undefined || raw === null) {
    return base
  }
  const merged = { ...base, ...(raw as Record<string, unknown>) }
  return PluginOptionsSchema.parse(merged)
}
