import { spawn } from "node:child_process"
import * as path from "node:path"
import { isExecutableFile } from "../fs/fs-probe.js"

export type ContainmentMode =
  | "linux-pidns"
  | "windows-job"
  | "macos-best-effort"
  | "none"

const findExecutable = (name: string): string | undefined => {
  const pathValue = process.env.PATH ?? ""
  for (const entry of pathValue.split(path.delimiter)) {
    if (entry.length === 0 || !path.isAbsolute(entry)) continue
    const candidate = path.join(entry, name)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

export const containmentPermissionResources = (): ReadonlyArray<string> => {
  if (process.platform !== "linux") return []
  const setpriv = findExecutable("setpriv")
  const unshare = findExecutable("unshare")
  if (setpriv === undefined || unshare === undefined) return []
  const trueBinary = findExecutable("true")
  return [...new Set([setpriv, unshare, trueBinary ?? process.execPath])]
}

const probeLinuxContainment = (
  tools: {
    readonly setpriv: string
    readonly unshare: string
  },
  signal?: AbortSignal
): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(false)
      return
    }
    const trueBinary = findExecutable("true")
    const command = trueBinary ?? process.execPath
    const commandArgs = trueBinary === undefined ? ["-e", "process.exit(0)"] : []
    const child = spawn(
      tools.setpriv,
      [
        "--pdeathsig",
        "KILL",
        "--",
        tools.unshare,
        "--user",
        "--map-current-user",
        "--pid",
        "--fork",
        "--kill-child=SIGKILL",
        "--",
        command,
        ...commandArgs
      ],
      { stdio: "ignore" }
    )
    let settled = false
    const onAbort = (): void => {
      child.kill("SIGKILL")
      finish(false)
    }
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(false)
    }, 3_000)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
    child.once("error", () => finish(false))
    child.once("close", (code) => finish(code === 0))
  })

let linuxToolsPromise:
  | Promise<{ readonly setpriv: string; readonly unshare: string } | undefined>
  | undefined

const resolveLinuxTools = (
  signal?: AbortSignal
): Promise<
  { readonly setpriv: string; readonly unshare: string } | undefined
> => {
  if (process.platform !== "linux") return Promise.resolve(undefined)
  if (signal !== undefined) {
    const setpriv = findExecutable("setpriv")
    const unshare = findExecutable("unshare")
    if (setpriv === undefined || unshare === undefined) {
      return Promise.resolve(undefined)
    }
    const tools = { setpriv, unshare }
    return probeLinuxContainment(tools, signal).then((usable) =>
      usable ? tools : undefined
    )
  }
  if (linuxToolsPromise === undefined) {
    const setpriv = findExecutable("setpriv")
    const unshare = findExecutable("unshare")
    if (setpriv !== undefined && unshare !== undefined) {
      const tools = { setpriv, unshare }
      linuxToolsPromise = probeLinuxContainment(tools).then((usable) =>
        usable ? tools : undefined
      )
    } else {
      linuxToolsPromise = Promise.resolve(undefined)
    }
  }
  return linuxToolsPromise
}

export const resolveContainmentMode = async (
  signal?: AbortSignal
): Promise<ContainmentMode> => {
  if (process.platform === "win32") return "windows-job"
  if (process.platform === "darwin") return "macos-best-effort"
  return (await resolveLinuxTools(signal)) === undefined ? "none" : "linux-pidns"
}

export interface ContainedCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly containment: ContainmentMode
}

export const resolveContainedCommand = async (
  command: string,
  args: ReadonlyArray<string>,
  signal?: AbortSignal
): Promise<ContainedCommand> => {
  if (process.platform === "win32") {
    return { command, args, containment: "windows-job" }
  }
  if (process.platform === "darwin") {
    return { command, args, containment: "macos-best-effort" }
  }
  const tools = await resolveLinuxTools(signal)
  if (tools === undefined) {
    return { command, args, containment: "none" }
  }
  return {
    command: tools.setpriv,
    args: [
      "--pdeathsig",
      "KILL",
      "--",
      tools.unshare,
      "--user",
      "--map-current-user",
      "--pid",
      "--fork",
      "--kill-child=SIGKILL",
      "--",
      command,
      ...args
    ],
    containment: "linux-pidns"
  }
}
