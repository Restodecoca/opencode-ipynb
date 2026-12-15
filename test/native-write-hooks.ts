import { spyOn } from "bun:test"
import * as nativeFs from "../src/utils/native-fs.js"

type RenameHook = (target: string) => Promise<void> | void

let beforeHook: RenameHook | undefined
let afterHook: RenameHook | undefined
let activeSpy: { mockRestore: () => void } | undefined

const syncSpy = (): void => {
  activeSpy?.mockRestore()
  activeSpy = undefined
  if (beforeHook === undefined && afterHook === undefined) return
  const original = nativeFs.writeFileAtRootNative
  activeSpy = spyOn(nativeFs, "writeFileAtRootNative").mockImplementation(
    async (options) => {
      const before = beforeHook
      const after = afterHook
      return original({
        ...options,
        beforeRename: async (pinned) => {
          if (before !== undefined) await before(options.targetPath)
          await options.beforeRename?.(pinned)
        },
        afterRename: async () => {
          await options.afterRename?.()
          if (after !== undefined) await after(options.targetPath)
        }
      })
    }
  )
}

export const setBeforeRenameHook = (next: RenameHook | undefined): void => {
  beforeHook = next
  syncSpy()
}

export const setAfterRenameHook = (next: RenameHook | undefined): void => {
  afterHook = next
  syncSpy()
}
