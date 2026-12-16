import { spyOn } from "bun:test"
import * as nativeFs from "../src/utils/fs/native-fs.js"
import type { NativePinnedDirectory } from "../src/utils/fs/native-fs.js"

export interface PinnedDirHooks {
  readonly stat?: (dir: NativePinnedDirectory, name: string) => unknown
  readonly read?: (dir: NativePinnedDirectory, name: string, maxBytes?: number) => unknown
  readonly rename?: (
    dir: NativePinnedDirectory,
    oldName: string,
    newName: string,
    replace: boolean
  ) => unknown
  readonly unlink?: (dir: NativePinnedDirectory, name: string) => unknown
  readonly removeDir?: (dir: NativePinnedDirectory, name: string) => unknown
  readonly list?: (dir: NativePinnedDirectory) => unknown
}

let activeHooks: PinnedDirHooks | undefined
let activeSpy: { mockRestore: () => void } | undefined

const syncPinnedSpy = (): void => {
  activeSpy?.mockRestore()
  activeSpy = undefined
  const hooks = activeHooks
  if (hooks === undefined) return
  const original = nativeFs.openPinnedDirectoryNative
  activeSpy = spyOn(nativeFs, "openPinnedDirectoryNative").mockImplementation(
    async (rootPath, directoryPath, options) => {
      const wrap = (dir: NativePinnedDirectory): NativePinnedDirectory => ({
        dirPath: () => dir.dirPath(),
        close: () => dir.close(),
        openDir: (name: string) => wrap(dir.openDir(name)),
        stat: (name: string) =>
          hooks.stat === undefined
            ? dir.stat(name)
            : (hooks.stat(dir, name) as ReturnType<NativePinnedDirectory["stat"]>),
        read: (name: string, maxBytes?: number) =>
          hooks.read === undefined
            ? dir.read(name, maxBytes)
            : (hooks.read(dir, name, maxBytes) as ReturnType<NativePinnedDirectory["read"]>),
        rename: (oldName: string, newName: string, replace: boolean) => {
          if (hooks.rename === undefined) {
            dir.rename(oldName, newName, replace)
            return
          }
          return hooks.rename(dir, oldName, newName, replace) as void
        },
        unlink: (name: string) => {
          if (hooks.unlink === undefined) {
            dir.unlink(name)
            return
          }
          return hooks.unlink(dir, name) as void
        },
        removeDir: (name: string) => {
          if (hooks.removeDir === undefined) {
            dir.removeDir(name)
            return
          }
          return hooks.removeDir(dir, name) as void
        },
        list: () =>
          hooks.list === undefined
            ? dir.list()
            : (hooks.list(dir) as ReturnType<NativePinnedDirectory["list"]>)
      })
      return wrap(await original(rootPath, directoryPath, options))
    }
  )
}

export const setPinnedDirHooks = (next: PinnedDirHooks | undefined): void => {
  activeHooks = next
  syncPinnedSpy()
}
