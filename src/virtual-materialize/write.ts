import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { isMissingPathError } from "../utils/fs/fs-errors.js"
import { pathInside } from "../utils/paths.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import { syncScopeLease } from "./lease.js"
import {
  materializedPath,
  readSidecar,
  trackSidecar,
  visiblePath
} from "./sidecar.js"
import { writeFileAtRootNative } from "../utils/fs/native-fs.js"
import { throwIfCancelled } from "../utils/abort.js"

export const writeSidecar = async (
  worktree: string,
  filePath: string,
  text: string,
  sink: WarningSink | undefined,
  scope: object,
  signal?: AbortSignal
): Promise<string> => {
  throwIfCancelled(signal)
  const rootReal = await fsp.realpath(worktree)
  const target = materializedPath(filePath, worktree)
  const directoryReal = await fsp.realpath(path.dirname(target))
  if (!pathInside(rootReal, directoryReal)) {
    throw new Error(`Refusing to write outside the session directory: ${target}`)
  }
  const safeTarget = path.join(directoryReal, path.basename(target))
  const current = await readSidecar(safeTarget, sink)
  if (current === text) {
    const actual = await fsp.realpath(safeTarget).catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${safeTarget}`))
      return undefined
    })
    if (actual === undefined || !pathInside(rootReal, actual)) {
      throw new Error(
        `Refusing to use a sidecar outside the session directory: ${safeTarget}`
      )
    }
    const mode =
      process.platform === "win32"
        ? 0o600
        : (await fsp.stat(safeTarget).catch((error: unknown) => {
            sink?.add(
              warningFrom("sidecar-cleanup", error, `inspecting ${safeTarget}`)
            )
            return undefined
          }))?.mode
    if (mode !== undefined && (mode & 0o777) === 0o600) {
      throwIfCancelled(signal)
      const tracked = trackSidecar(
        scope,
        rootReal,
        actual,
        await visiblePath(target, actual, sink),
        text
      )
      await syncScopeLease(scope, rootReal, sink, signal)
      return tracked
    }
  }
  throwIfCancelled(signal)
  let writtenPath = safeTarget
  try {
    const result = await writeFileAtRootNative({
      rootPath: rootReal,
      targetPath: safeTarget,
      content: text,
      mode: 0o600,
      beforeRename: () => throwIfCancelled(signal),
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
    writtenPath = result.path
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (isMissingPathError(error)) {
      throw error
    }
    throw new Error(
      `The sidecar write could not be verified: ${safeTarget}: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
  throwIfCancelled(signal)
  const tracked = trackSidecar(
    scope,
    rootReal,
    writtenPath,
    await visiblePath(target, writtenPath, sink),
    text
  )
  await syncScopeLease(scope, rootReal, sink, signal)
  return tracked
}
