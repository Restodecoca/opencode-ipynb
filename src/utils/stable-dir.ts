import * as fs from "node:fs"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { type WarningSink, warningFrom } from "./warnings.js"

export interface StableDir {
  readonly path: string
  readonly readPath: () => Promise<string>
  readonly sync: () => Promise<void>
  readonly close: () => Promise<void>
}

export type StableDirResult =
  | { readonly kind: "stable"; readonly dir: StableDir }
  | { readonly kind: "unavailable" }
  | { readonly kind: "changed" }

export const openStableDir = async (
  directory: string,
  sink?: WarningSink
): Promise<StableDirResult> => {
  if (process.platform !== "linux") return { kind: "unavailable" }
  const expected = path.resolve(directory)
  const expectedReal = await fsp.realpath(expected).catch((error: unknown) => {
    sink?.add(warningFrom("cleanup", error, `resolving ${expected}`))
    return expected
  })
  const base = "/proc/self/fd"
  const flag =
    fs.constants.O_RDONLY |
    ((fs.constants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0)
  let handle: fs.promises.FileHandle
  try {
    handle = await fsp.open(expected, flag)
  } catch (error) {
    sink?.add(warningFrom("cleanup", error, `opening ${expected}`))
    return { kind: "unavailable" }
  }
  const stablePath = `${base}/${handle.fd}`
  try {
    const actual = await fsp.readlink(stablePath)
    await fsp.stat(`${stablePath}/.`)
    if (path.resolve(actual) !== expectedReal) {
      await handle.close().catch((error: unknown) => {
        sink?.add(warningFrom("cleanup", error, `closing ${expected}`))
      })
      return { kind: "changed" }
    }
  } catch (error) {
    sink?.add(warningFrom("cleanup", error, `pinning ${expected}`))
    await handle.close().catch((closeError: unknown) => {
      sink?.add(warningFrom("cleanup", closeError, `closing ${expected}`))
    })
    return { kind: "unavailable" }
  }
  return {
    kind: "stable",
    dir: {
      path: stablePath,
      readPath: async () => fsp.readlink(stablePath),
      sync: () => handle.sync(),
      close: () => handle.close()
    }
  }
}
