import { spyOn } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import * as nativeFs from "../src/utils/fs/native-fs.js"
import * as addonModule from "../src/utils/fs/native-fs-addon.js"
import type { NativeFsAddon } from "../src/utils/fs/native-fs-addon.js"

type RenameHook = (target: string) => Promise<void> | void

let beforeHook: RenameHook | undefined
let afterHook: ((target: string) => void) | undefined
let activeWriteSpy: { mockRestore: () => void } | undefined
let activeAddonSpy: { mockRestore: () => void } | undefined
const activeTarget = new AsyncLocalStorage<string>()

const syncSpy = (): void => {
  activeWriteSpy?.mockRestore()
  activeWriteSpy = undefined
  activeAddonSpy?.mockRestore()
  activeAddonSpy = undefined
  if (beforeHook === undefined && afterHook === undefined) return
  const originalAddon = addonModule.nativeFileSystem
  if (afterHook !== undefined) {
    activeAddonSpy = spyOn(addonModule, "nativeFileSystem").mockImplementation(
      () => {
        const addon = originalAddon()
        const wrapped: Record<string, unknown> = {}
        for (const name of Object.getOwnPropertyNames(addon)) {
          if (name === "renameAt") {
            wrapped[name] = (
              dir: bigint,
              oldName: string,
              newName: string,
              replace: boolean
            ): void => {
              addon.renameAt(dir, oldName, newName, replace)
              const hook = afterHook
              const targetPath = activeTarget.getStore()
              if (hook !== undefined && targetPath !== undefined) {
                hook(targetPath)
              }
            }
            continue
          }
          const value = (addon as unknown as Record<string, unknown>)[name]
          wrapped[name] =
            typeof value === "function" ? value.bind(addon) : value
        }
        return wrapped as unknown as NativeFsAddon
      }
    )
  }
  const originalWrite = nativeFs.writeFileAtRootNative
  activeWriteSpy = spyOn(nativeFs, "writeFileAtRootNative").mockImplementation(
    async (options) => {
      const before = beforeHook
      if (before === undefined) {
        return activeTarget.run(options.targetPath, () => originalWrite(options))
      }
      return activeTarget.run(options.targetPath, () =>
        originalWrite({
          ...options,
          beforeRename: async (pinned) => {
            await before(options.targetPath)
            await options.beforeRename?.(pinned)
          }
        })
      )
    }
  )
}

export const setBeforeRenameHook = (next: RenameHook | undefined): void => {
  beforeHook = next
  syncSpy()
}

export const setAfterRenameHook = (
  next: ((target: string) => void) | undefined
): void => {
  afterHook = next
  syncSpy()
}
