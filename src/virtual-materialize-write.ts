import { randomBytes } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { replaceFile } from "./utils/atomic-replace.js"
import { beforeRenameHook } from "./utils/rename-hook.js"
import { openStableDir } from "./utils/stable-dir.js"
import { pathInside } from "./utils/paths.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"
import {
  materializedPath,
  readSidecar,
  SIDECAR_PREFIX,
  trackSidecar,
  visiblePath
} from "./virtual-materialize-sidecar.js"

export const writeSidecar = async (
  worktree: string,
  filePath: string,
  text: string,
  sink: WarningSink | undefined,
  scope: object
): Promise<string> => {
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
      return trackSidecar(
        scope,
        rootReal,
        actual,
        await visiblePath(target, actual, sink),
        text
      )
    }
  }
  const stableResult = await openStableDir(directoryReal, sink)
  if (stableResult.kind === "changed") {
    throw new Error(`Refusing to write outside the session directory: ${safeTarget}`)
  }
  const stable =
    stableResult.kind === "stable" ? stableResult.dir : undefined
  const writeDir = stable?.path ?? directoryReal
  const stableTarget = path.join(writeDir, path.basename(safeTarget))
  const temp = path.join(
    writeDir,
    `${SIDECAR_PREFIX}${randomBytes(6).toString("hex")}.tmp`
  )
  const extraCleanup: string[] = []
  try {
    const handle = await fsp.open(temp, "wx", 0o600)
    try {
      if (stable === undefined) {
        const preDir = await fsp.realpath(directoryReal)
        const preTemp = await fsp.realpath(temp).catch((error: unknown) => {
          sink?.add(
            warningFrom("sidecar-cleanup", error, `resolving ${temp}`)
          )
          return undefined
        })
        if (
          preDir !== directoryReal ||
          !pathInside(rootReal, preDir) ||
          preTemp === undefined ||
          !pathInside(rootReal, preTemp)
        ) {
          throw new Error(
            `Refusing to write outside the session directory: ${temp}`
          )
        }
      }
      await handle.writeFile(text, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    const tempStat = await fsp.stat(temp)
    await beforeRenameHook(stableTarget)
    let writtenTarget: string
    if (stable !== undefined) {
      await replaceFile(temp, stableTarget, sink)
      writtenTarget = path.join(
        await stable.readPath(),
        path.basename(safeTarget)
      )
    } else {
      const freshDir = await fsp.realpath(path.dirname(safeTarget))
      if (!pathInside(rootReal, freshDir)) {
        throw new Error(`Refusing to write outside the session directory: ${freshDir}`)
      }
      const freshTarget = path.join(freshDir, path.basename(safeTarget))
      if (freshTarget !== safeTarget) {
        const moved = path.join(freshDir, path.basename(temp))
        await fsp.rename(temp, moved)
        extraCleanup.push(moved)
        await replaceFile(moved, freshTarget, sink)
        writtenTarget = freshTarget
      } else {
        await replaceFile(temp, safeTarget, sink)
        writtenTarget = safeTarget
      }
    }
    const landed = await fsp.stat(writtenTarget).catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${writtenTarget}`))
      return undefined
    })
    if (!pathInside(rootReal, writtenTarget)) {
      throw new Error(`The sidecar landed outside the session directory: ${writtenTarget}`)
    }
    if (landed === undefined) {
      throw new Error(`The sidecar write could not be verified: ${writtenTarget}`)
    }
    const identityAvailable = tempStat.ino !== 0 && landed.ino !== 0
    if (
      identityAvailable &&
      (landed.dev !== tempStat.dev || landed.ino !== tempStat.ino)
    ) {
      throw new Error(`The sidecar write landed on a different inode: ${writtenTarget}`)
    }
    if (!identityAvailable) {
      const expectedBytes = Buffer.byteLength(text, "utf8")
      if (landed.size !== expectedBytes) {
        throw new Error(`The sidecar write could not be verified: ${writtenTarget}`)
      }
      const landedText = await fsp.readFile(writtenTarget, "utf8").catch((error: unknown) => {
        sink?.add(warningFrom("sidecar-cleanup", error, `reading ${writtenTarget} after the write`))
        return undefined
      })
      if (landedText === undefined || landedText !== text) {
        throw new Error(`The sidecar write could not be verified: ${writtenTarget}`)
      }
    }
    if (process.platform !== "win32") {
      if (stable !== undefined) {
        await stable.sync().catch((error: unknown) => {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              error,
              `syncing the directory of ${writtenTarget}`
            )
          )
        })
      } else {
        await fsp.open(path.dirname(writtenTarget), "r").then(async (dirHandle) => {
          try {
            await dirHandle.sync()
          } finally {
            await dirHandle.close()
          }
        }).catch((error: unknown) => {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              error,
              `syncing the directory of ${writtenTarget}`
            )
          )
        })
      }
    }
    return trackSidecar(
      scope,
      rootReal,
      writtenTarget,
      await visiblePath(target, writtenTarget, sink),
      text
    )
  } catch (error) {
    for (const candidate of new Set([temp, ...extraCleanup])) {
      await fsp.rm(candidate, { force: true }).catch((cleanupError: unknown) => {
        sink?.add(warningFrom("temp-unlink", cleanupError, `left ${candidate}`))
      })
    }
    throw error
  } finally {
    await stable?.close().catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `closing ${directoryReal}`))
    })
  }
}
