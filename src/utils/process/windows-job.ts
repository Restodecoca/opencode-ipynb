import { randomUUID } from "node:crypto"
import type { ChildProcess } from "node:child_process"
import { nativeFileSystem, type NativeFsAddon } from "../fs/native-fs-addon.js"

export const WINDOWS_JOB_NAME_ENV = "OPENCODE_IPYNB_WINDOWS_JOB_NAME"

export type WindowsJobAddon = Pick<
  NativeFsAddon,
  "createJobObject" | "terminateJobObject" | "closeJobObject"
>

export interface WindowsJobState {
  readonly handle: bigint
  readonly addon: WindowsJobAddon
  readonly name: string
  readonly notify: ((error: unknown) => void) | undefined
  terminated: boolean
  closed: boolean
}

export interface WindowsJobOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly addon?: WindowsJobAddon | undefined
  readonly notify?: ((error: unknown) => void) | undefined
}

const stateOf = (proc: ChildProcess): WindowsJobState | undefined => {
  const state = (proc as unknown as { ipynbWindowsJob?: unknown }).ipynbWindowsJob
  if (state === null || typeof state !== "object") return undefined
  const candidate = state as Partial<WindowsJobState>
  if (
    typeof candidate.handle !== "bigint" ||
    candidate.addon === undefined ||
    typeof candidate.addon !== "object"
  ) {
    return undefined
  }
  return candidate as WindowsJobState
}

const contextError = (context: string, error: unknown): Error => {
  const message = error instanceof Error ? error.message : String(error)
  const wrapped = new Error(`${context}: ${message}`)
  if (error instanceof Error) Object.assign(wrapped, { cause: error })
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === "string") Object.assign(wrapped, { code })
  return wrapped
}

const reportFailure = (
  notify: ((error: unknown) => void) | undefined,
  context: string,
  error: unknown
): void => {
  notify?.(contextError(context, error))
}

const resolveAddon = (
  options: WindowsJobOptions,
  notify: ((error: unknown) => void) | undefined
): WindowsJobAddon | undefined => {
  if (options.addon !== undefined) return options.addon
  try {
    return nativeFileSystem()
  } catch (error) {
    reportFailure(notify, "loading the native addon for Windows job containment", error)
    return undefined
  }
}

export const prepareWindowsJob = (
  options: WindowsJobOptions = {}
): WindowsJobState | undefined => {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") return undefined
  const notify = options.notify
  const addon = resolveAddon(options, notify)
  if (addon === undefined) return undefined
  const name = `Local\\opencode-ipynb-${process.pid}-${randomUUID()}`
  let handle: bigint
  try {
    handle = addon.createJobObject(name)
  } catch (error) {
    reportFailure(
      notify,
      "creating a Windows job object for the helper process",
      error
    )
    return undefined
  }
  return {
    handle,
    addon,
    name,
    notify,
    terminated: false,
    closed: false
  }
}

export const windowsJobEnvironment = (
  job: WindowsJobState | undefined
): Record<string, string> =>
  job === undefined ? {} : { [WINDOWS_JOB_NAME_ENV]: job.name }

export const attachWindowsJob = (
  proc: ChildProcess,
  job: WindowsJobState | undefined,
  options: { readonly notify?: ((error: unknown) => void) | undefined } = {}
): void => {
  if (job === undefined || stateOf(proc) !== undefined) return
  Object.assign(proc, { ipynbWindowsJob: job })
  const notify = options.notify ?? job.notify
  const cleanup = (): void => {
    terminateWindowsJob(proc, notify)
  }
  proc.once("exit", cleanup)
  proc.once("error", cleanup)
}

const disposeWindowsJob = (
  job: WindowsJobState,
  notify?: (error: unknown) => void
): void => {
  if (job.closed) return
  const report = notify ?? job.notify
  if (!job.terminated) {
    try {
      job.addon.terminateJobObject(job.handle)
      job.terminated = true
    } catch (error) {
      reportFailure(
        report,
        "terminating the Windows job object for the helper process",
        error
      )
    }
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      job.addon.closeJobObject(job.handle)
      job.closed = true
      return
    } catch (error) {
      reportFailure(report, "closing the Windows job object for the helper process", error)
    }
  }
}

export const discardWindowsJob = (
  job: WindowsJobState | undefined,
  notify?: (error: unknown) => void
): void => {
  if (job === undefined) return
  disposeWindowsJob(job, notify)
}

export const terminateWindowsJob = (
  proc: ChildProcess,
  notify?: (error: unknown) => void
): void => {
  const state = stateOf(proc)
  if (state === undefined) return
  disposeWindowsJob(state, notify)
}
