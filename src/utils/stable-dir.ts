import * as fs from "node:fs"
import { promises as fsp } from "node:fs"
import { type WarningSink, warningFrom } from "./warnings.js"

export interface StableDir {
  readonly path: string
  readonly sync: () => Promise<void>
  readonly close: () => Promise<void>
}

export const openStableDir = async (
  directory: string,
  sink?: WarningSink
): Promise<StableDir | undefined> => {
  const base =
    process.platform === "linux"
      ? "/proc/self/fd"
      : process.platform === "darwin"
        ? "/dev/fd"
        : undefined
  if (base === undefined) return undefined
  const flag =
    fs.constants.O_RDONLY |
    ((fs.constants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0)
  try {
    const handle = await fsp.open(directory, flag)
    const stablePath = `${base}/${handle.fd}`
    try {
      await fsp.stat(`${stablePath}/.`)
    } catch {
      await handle.close().catch((error: unknown) => {
        sink?.add(warningFrom("cleanup", error, `closing ${directory}`))
      })
      return undefined
    }
    return {
      path: stablePath,
      sync: () => handle.sync(),
      close: () => handle.close()
    }
  } catch {
    return undefined
  }
}
