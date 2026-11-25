import * as fs from "node:fs"
import { promises as fsp } from "node:fs"

export interface StableDir {
  readonly path: string
  readonly sync: () => Promise<void>
  readonly close: () => Promise<void>
}

export const openStableDir = async (
  directory: string
): Promise<StableDir | undefined> => {
  if (process.platform !== "linux") return undefined
  const flag =
    fs.constants.O_RDONLY |
    ((fs.constants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0)
  try {
    const handle = await fsp.open(directory, flag)
    return {
      path: `/proc/self/fd/${handle.fd}`,
      sync: () => handle.sync(),
      close: () => handle.close()
    }
  } catch {
    return undefined
  }
}
