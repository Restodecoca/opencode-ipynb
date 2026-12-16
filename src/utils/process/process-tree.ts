import type { ChildProcess } from "node:child_process"
import { isProcessGoneError } from "../fs/fs-errors.js"
import { terminateWindowsJob } from "./windows-job.js"
import { killWindowsTree } from "./windows.js"

const killTreeWithFallback = (
  groupKill: () => void,
  directKill: () => void,
  notify?: (error: unknown) => void
): void => {
  try {
    groupKill()
  } catch (groupError) {
    try {
      directKill()
    } catch (directError) {
      if (!isProcessGoneError(directError)) {
        notify?.(directError)
      } else if (!isProcessGoneError(groupError)) {
        notify?.(groupError)
      }
      return
    }
    if (!isProcessGoneError(groupError)) notify?.(groupError)
  }
}

export const killPidTree = (
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGTERM",
  notify?: (error: unknown) => void
): void => {
  if (pid === undefined || pid <= 1) return
  if (process.platform === "win32") {
    killWindowsTree(pid, notify)
    return
  }
  killTreeWithFallback(
    () => process.kill(-pid, signal),
    () => process.kill(pid, signal),
    notify
  )
}

export const killProcessTree = (
  proc: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
  kernelPid?: number,
  notify?: (error: unknown) => void,
  platform: NodeJS.Platform = process.platform
): void => {
  const containment = (proc as unknown as { ipynbContainment?: string }).ipynbContainment
  if (platform === "win32") {
    terminateWindowsJob(proc, notify)
    const pids = new Set<number>()
    if (kernelPid !== undefined && kernelPid > 1) pids.add(kernelPid)
    if (proc.pid !== undefined && proc.pid > 1) pids.add(proc.pid)
    for (const pid of pids) killWindowsTree(pid, notify)
    return
  }
  if (containment === "linux-pidns") {
    if (proc.pid === undefined || proc.pid <= 1) return
    killTreeWithFallback(
      () => process.kill(-proc.pid!, "SIGKILL"),
      () => {
        proc.kill("SIGKILL")
      },
      notify
    )
    return
  }
  killPidTree(kernelPid, signal, notify)
  if (proc.pid === undefined) return
  killTreeWithFallback(
    () => process.kill(-proc.pid!, signal),
    () => {
      proc.kill(signal)
    },
    notify
  )
}

