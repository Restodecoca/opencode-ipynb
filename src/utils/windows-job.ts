import type { ChildProcess } from "node:child_process"
import { nativeFileSystem, type NativeFsAddon } from "./native-fs-addon.js"

export type WindowsJobAddon = Pick<
  NativeFsAddon,
  | "createJobObject"
  | "assignProcessToJobObject"
  | "terminateJobObject"
  | "closeJobObject"
>

interface WindowsJobState {
  readonly handle: bigint
  readonly addon: WindowsJobAddon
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

export const containWindowsChildProcess = (
  proc: ChildProcess,
  options: WindowsJobOptions = {}
): void => {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") return
  const notify = options.notify
  if (stateOf(proc) !== undefined) return
  const pid = proc.pid
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    reportFailure(
      notify,
      "assigning the helper process to a Windows job object",
      new Error("spawned process has no pid")
    )
    return
  }
  const addon = resolveAddon(options, notify)
  if (addon === undefined) return
  let handle: bigint
  try {
    handle = addon.createJobObject()
  } catch (error) {
    reportFailure(notify, "creating a Windows job object for the helper process", error)
    return
  }
  try {
    addon.assignProcessToJobObject(handle, pid)
  } catch (error) {
    reportFailure(notify, "assigning the helper process to a Windows job object", error)
    try {
      addon.closeJobObject(handle)
    } catch (closeError) {
      reportFailure(notify, "closing the failed Windows job object", closeError)
    }
    return
  }
  const state: WindowsJobState = {
    handle,
    addon,
    terminated: false,
    closed: false
  }
  Object.assign(proc, { ipynbWindowsJob: state })
  const cleanup = (): void => {
    terminateWindowsJob(proc, notify)
  }
  proc.once("exit", cleanup)
  proc.once("error", cleanup)
}

export const terminateWindowsJob = (
  proc: ChildProcess,
  notify?: (error: unknown) => void
): void => {
  const state = stateOf(proc)
  if (state === undefined || state.closed) return
  if (!state.terminated) {
    try {
      state.addon.terminateJobObject(state.handle)
      state.terminated = true
    } catch (error) {
      reportFailure(
        notify,
        "terminating the Windows job object for the helper process",
        error
      )
    }
  }
  state.closed = true
  try {
    state.addon.closeJobObject(state.handle)
  } catch (error) {
    reportFailure(notify, "closing the Windows job object for the helper process", error)
  }
}
