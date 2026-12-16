import { spawn } from "node:child_process"
import { constants as fsConstants } from "node:fs"
import * as fs from "node:fs"
import * as path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { isExecutableFile } from "./utils/fs/fs-probe.js"
import { isMissingPathError } from "./utils/fs/fs-errors.js"
import { killProcessTree } from "./utils/process/process-tree.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"

export class ShellCommandError extends Error {}

export const hasShellMetacharacters = (value: string): boolean =>
  /["%&|<>^\r\n]/.test(value)

export const shellCommandRefusal = (
  command: string,
  args: ReadonlyArray<string>,
  shell: boolean
): ShellCommandError | undefined => {
  if (!shell) return undefined
  if (hasShellMetacharacters(command)) {
    return new ShellCommandError(
      `the pyright command ${JSON.stringify(command)} contains shell metacharacters`
    )
  }
  const index = args.findIndex(hasShellMetacharacters)
  if (index >= 0) {
    return new ShellCommandError(
      `pyright argument ${JSON.stringify(args[index])} contains shell metacharacters`
    )
  }
  return undefined
}

interface PyrightDiagnostic {
  readonly file: string
  readonly severity?: string
  readonly message: string
  readonly rule?: string
  readonly range: {
    readonly start: { readonly line: number; readonly character: number }
    readonly end?: { readonly line: number; readonly character: number }
  }
}

export interface PyrightOutput {
  readonly generalDiagnostics?: ReadonlyArray<PyrightDiagnostic>
  readonly summary?: {
    readonly filesAnalyzed?: number
    readonly errorCount?: number
  }
}

export const runPyright = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  shell = false,
  warningSink?: WarningSink
): Promise<{
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  aborted: boolean
}> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ stdout: "", stderr: "", code: null, timedOut: false, aborted: true })
      return
    }
    const refusal = shellCommandRefusal(command, args, shell)
    if (refusal !== undefined) {
      reject(refusal)
      return
    }
    const detached = process.platform !== "win32"
    let spawnCommand = command
    let spawnArgs: string[] = [...args]
    let useShell = shell
    let verbatim = false
    if (shell && process.platform === "win32") {
      const quote = (value: string): string => `"${value.replace(/"/g, '""')}"`
      spawnCommand = process.env.ComSpec ?? "cmd.exe"
      spawnArgs = [
        "/d",
        "/s",
        "/c",
        `"${[command, ...args].map(quote).join(" ")}"`
      ]
      useShell = false
      verbatim = true
    }
    const child = spawn(spawnCommand, spawnArgs, {
      cwd,
      windowsHide: true,
      detached,
      shell: useShell,
      windowsVerbatimArguments: verbatim,
      stdio: ["ignore", "pipe", "pipe"]
    })
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutParts: string[] = []
    const stderrParts: string[] = []
    const decoder = new StringDecoder("utf8")
    const stderrDecoder = new StringDecoder("utf8")
    let timedOut = false
    let aborted = false
    let settled = false
    let exitCode: number | null = null
    let timer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      signal?.removeEventListener("abort", onAbort)
      resolve({
        stdout: stdoutParts.join("") + decoder.end(),
        stderr: stderrParts.join("") + stderrDecoder.end(),
        code: exitCode,
        timedOut,
        aborted
      })
    }
    const scheduleFinish = (delayMs: number): void => {
      if (settled || graceTimer !== undefined) return
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        finish()
      }, delayMs)
      graceTimer.unref?.()
    }
    const killTree = () => {
      killProcessTree(child, "SIGKILL", undefined, (error) => {
        warningSink?.add(warningFrom("cleanup", error, "killing pyright"))
      })
    }
    timer = setTimeout(() => {
      timedOut = true
      killTree()
      scheduleFinish(1_000)
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      killTree()
      scheduleFinish(1_000)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || stdoutBytes >= 8 * 1024 * 1024) return
      const take = chunk.subarray(0, 8 * 1024 * 1024 - stdoutBytes)
      stdoutBytes += take.length
      stdoutParts.push(decoder.write(take))
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= 4_000) return
      const take = chunk.subarray(0, 4_000 - stderrBytes)
      stderrBytes += take.length
      stderrParts.push(stderrDecoder.write(take))
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      signal?.removeEventListener("abort", onAbort)
      reject(error)
    })
    child.on("exit", (code) => {
      exitCode = code
      scheduleFinish(2_000)
    })
    child.on("close", (code) => {
      exitCode = code
      finish()
    })
  })

const findOnPath = (name: string): string | undefined => {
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

export type PyrightCommandProbe =
  | { readonly ok: true; readonly command: string; readonly shell: boolean }
  | {
      readonly ok: false
      readonly reason: "invalid" | "missing"
      readonly error: Error
    }

export const probePyrightCommand = (
  configured: string | undefined
): PyrightCommandProbe => {
  const defaultName = configured === undefined || configured === "pyright"
  const requested = defaultName
    ? process.platform === "win32"
      ? "pyright.cmd"
      : "pyright"
    : configured
  if (!path.isAbsolute(requested) && /[\\/]/.test(requested)) {
    return {
      ok: false,
      reason: "invalid",
      error: new Error(
        "pyrightPath must be absolute or a bare command name resolved through PATH"
      )
    }
  }
  const resolved = path.isAbsolute(requested)
    ? requested
    : findOnPath(defaultName ? "pyright" : requested)
  if (resolved === undefined) {
    return {
      ok: false,
      reason: "missing",
      error: new Error(
        `pyright executable "${requested}" was not found on an absolute PATH entry`
      )
    }
  }
  return {
    ok: true,
    command: resolved,
    shell:
      process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)
  }
}

export const resolvePyrightCommand = (
  configured: string | undefined
): { readonly command: string; readonly shell: boolean } => {
  const probe = probePyrightCommand(configured)
  if (!probe.ok) throw probe.error
  return { command: probe.command, shell: probe.shell }
}

const pyrightAvailability = new Map<
  string,
  { at: number; result: PyrightAvailabilityResult }
>()
const PYRIGHT_AVAILABILITY_TTL_MS = 60_000
const PYRIGHT_AVAILABILITY_MAX = 32

const rememberPyrightAvailability = (
  key: string,
  result: PyrightAvailabilityResult
): void => {
  pyrightAvailability.set(key, { at: Date.now(), result })
  if (pyrightAvailability.size > PYRIGHT_AVAILABILITY_MAX) {
    let oldestKey: string | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [candidate, entry] of pyrightAvailability) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at
        oldestKey = candidate
      }
    }
    if (oldestKey !== undefined) pyrightAvailability.delete(oldestKey)
  }
}

export interface PyrightAvailabilityOptions {
  readonly warningSink?: WarningSink | undefined
}

export type PyrightUnavailableReason =
  | "pyright-not-found"
  | "pyright-not-executable"
  | "timeout"
  | "aborted"

export type PyrightAvailabilityResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly skipped: PyrightUnavailableReason }

const absolutePyrightAvailability = (
  configured: string,
  sink: WarningSink | undefined
): PyrightAvailabilityResult => {
  try {
    if (!fs.statSync(configured).isFile()) {
      sink?.add(
        warningFrom(
          "python-probe",
          new Error("the configured pyright path is not a file"),
          `pyrightPath=${configured}`
        )
      )
      return { ok: false, skipped: "pyright-not-executable" }
    }
    if (process.platform !== "win32") {
      fs.accessSync(configured, fsConstants.X_OK)
    }
    return { ok: true }
  } catch (error) {
    sink?.add(
      warningFrom("python-probe", error, `pyrightPath=${configured}`)
    )
    return {
      ok: false,
      skipped: isMissingPathError(error)
        ? "pyright-not-found"
        : "pyright-not-executable"
    }
  }
}

export const checkPyrightAvailability = async (
  configured: string | undefined,
  timeoutMs = 5_000,
  signal?: AbortSignal,
  options?: PyrightAvailabilityOptions
): Promise<PyrightAvailabilityResult> => {
  const sink = options?.warningSink
  if (configured !== undefined && path.isAbsolute(configured)) {
    return absolutePyrightAvailability(configured, sink)
  }
  const probe = probePyrightCommand(configured)
  if (!probe.ok) {
    if (!(probe.reason === "missing" && (configured === undefined || configured === "pyright"))) {
      sink?.add(
        warningFrom("python-probe", probe.error, `pyrightPath=${configured}`)
      )
    }
    return { ok: false, skipped: "pyright-not-found" }
  }
  const command = probe.command
  const shell = probe.shell
  const key = `${command}:${shell ? "shell" : "direct"}`
  const cached = pyrightAvailability.get(key)
  if (cached !== undefined && Date.now() - cached.at < PYRIGHT_AVAILABILITY_TTL_MS) {
    return cached.result
  }
  let result: PyrightAvailabilityResult
  let cacheable = true
  try {
    const outcome = await runPyright(
      command,
      ["--version"],
      process.cwd(),
      timeoutMs,
      signal,
      shell,
      sink
    )
    if (outcome.aborted) {
      result = { ok: false, skipped: "aborted" }
      cacheable = false
    } else if (outcome.timedOut) {
      result = { ok: false, skipped: "timeout" }
      cacheable = false
      sink?.add(
        warningFrom(
          "python-probe",
          new Error(
            `pyright availability check timed out after ${timeoutMs}ms`
          ),
          `pyrightPath=${configured}`
        )
      )
    } else if (outcome.code === 0) {
      result = { ok: true }
    } else {
      result = { ok: false, skipped: "pyright-not-executable" }
      sink?.add(
        warningFrom(
          "python-probe",
          new Error(
            `pyright --version exited with code ${outcome.code ?? "null"}${outcome.stderr.trim().length === 0 ? "" : `: ${outcome.stderr.trim().slice(0, 500)}`}`
          ),
          `pyrightPath=${configured}`
        )
      )
      cacheable = false
    }
  } catch (error) {
    result = { ok: false, skipped: "pyright-not-executable" }
    cacheable = false
    sink?.add(warningFrom("python-probe", error, "checking pyright availability"))
  }
  if (cacheable) rememberPyrightAvailability(key, result)
  return result
}

export const isPyrightAvailable = async (
  configured: string | undefined,
  timeoutMs = 5_000,
  signal?: AbortSignal,
  options?: PyrightAvailabilityOptions
): Promise<boolean> =>
  (await checkPyrightAvailability(configured, timeoutMs, signal, options)).ok

