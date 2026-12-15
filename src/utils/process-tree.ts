import type { ChildProcess } from "node:child_process"
import { killWindowsTree } from "./windows.js"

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
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch (directError) {
      if ((directError as NodeJS.ErrnoException).code !== "ESRCH") {
        notify?.(directError)
      }
    }
  }
}

export const killProcessTree = (
  proc: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
  kernelPid?: number,
  notify?: (error: unknown) => void
): void => {
  if (process.platform === "win32") {
    const pids = new Set<number>()
    if (kernelPid !== undefined && kernelPid > 1) pids.add(kernelPid)
    if (proc.pid !== undefined && proc.pid > 1) pids.add(proc.pid)
    for (const pid of pids) killWindowsTree(pid, notify)
    return
  }
  killPidTree(kernelPid, signal, notify)
  if (proc.pid === undefined) return
  try {
    process.kill(-proc.pid, signal)
  } catch {
    try {
      proc.kill(signal)
    } catch (directError) {
      if ((directError as NodeJS.ErrnoException).code !== "ESRCH") {
        notify?.(directError)
      }
    }
  }
}

