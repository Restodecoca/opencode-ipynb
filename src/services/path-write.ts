import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import * as path from "node:path"
import { promises as fsp } from "node:fs"
import { replaceFile } from "../utils/atomic-replace.js"
import { openStableDir, type StableDir } from "../utils/stable-dir.js"
import { beforeRenameHook } from "../utils/rename-hook.js"
import { NotebookWriteError, PathOutsideWorktreeError } from "../domain/errors.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import type { PathServiceShape } from "./PathService.js"
import { makeWalkReporter } from "./path-resolution.js"

export const makeWriteFileSafe = (params: {
  readonly worktreeResolved: string
  readonly allowOutside: boolean
  readonly sink?: WarningSink | undefined
  readonly inside: (base: string, abs: string) => boolean
  readonly outsideError: (absPath: string, message: string) => PathOutsideWorktreeError
}): PathServiceShape["writeFileSafe"] => {
  const worktreeResolved = params.worktreeResolved
  const allowOutside = params.allowOutside
  const sink = params.sink
  const inside = params.inside
  const outsideError = params.outsideError
  const makeWalkReporterFor = (): ((context: string, error: unknown) => void) =>
    makeWalkReporter(sink)
  return (absPath, content, options) =>
      Effect.tryPromise({
        try: async () => {
          const reportWalk = makeWalkReporterFor()
          if (options?.noFollowFinal === true) {
            const existing = await fsp.lstat(absPath).catch((error: unknown) => {
              reportWalk(`inspecting ${absPath}`, error)
              return undefined
            })
            if (existing?.isSymbolicLink()) {
              throw new NotebookWriteError({
                message: "refusing to write through a symlink at the pinned target",
                filePath: absPath
              })
            }
          }
          const expectedDirReal =
            allowOutside === true
              ? undefined
              : await fsp.realpath(path.dirname(absPath)).catch((error: unknown) => {
                  reportWalk("resolving the write directory", error)
                  return undefined
                })
          const writeTarget = async (target: string): Promise<void> => {
            const targetDir = path.dirname(target)
            const targetName = path.basename(target)
            let stableHandle: StableDir | undefined
            let stableDir = targetDir
            if (process.platform === "linux" && allowOutside !== true) {
              const stable = await openStableDir(targetDir, sink)
              if (stable.kind === "changed") {
                throw outsideError(
                  absPath,
                  "the write directory changed while it was being opened"
                )
              }
              if (stable.kind === "stable") {
                stableHandle = stable.dir
                stableDir = stable.dir.path
              }
            }
            const stableTarget = path.join(stableDir, targetName)
            const temp = path.join(
              stableDir,
              `.${targetName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
            )
            try {
              const existing = await fsp.lstat(stableTarget).catch((error: unknown) => {
                reportWalk(`inspecting ${stableTarget}`, error)
                return undefined
              })
              if (existing?.isDirectory()) {
                throw new NotebookWriteError({
                  message: `cannot overwrite a directory: ${stableTarget}`,
                  filePath: absPath
                })
              }
              if (existing !== undefined && existing.nlink > 1) {
                throw new NotebookWriteError({
                  message: "refusing to write a path with multiple hard links",
                  filePath: absPath
                })
              }
              const handle = await fsp.open(temp, "wx", existing !== undefined && !existing.isSymbolicLink()
                ? existing.mode & 0o777
                : 0o600)
              try {
              const revalidate = async (): Promise<void> => {
              if (allowOutside !== true) {
                const freshRoot = await fsp.realpath(worktreeResolved).catch((error: unknown) => {
                  reportWalk("resolving the worktree root", error)
                  return worktreeResolved
                })
                const freshDir = await fsp.realpath(targetDir).catch((error: unknown) => {
                  reportWalk(`resolving ${targetDir}`, error)
                  return undefined
                })
                if (
                  freshDir === undefined ||
                  !inside(freshRoot, freshDir) ||
                  (expectedDirReal !== undefined && freshDir !== expectedDirReal)
                ) {
                  throw outsideError(
                    absPath,
                    "path resolves outside of the worktree (symlink swap before rename)"
                  )
                }
                const freshTemp = await fsp.realpath(temp).catch((error: unknown) => {
                  reportWalk(`resolving ${temp}`, error)
                  return undefined
                })
                if (freshTemp === undefined || !inside(freshRoot, freshTemp)) {
                  throw outsideError(
                    absPath,
                    "path resolves outside of the worktree (symlink swap before rename)"
                  )
                }
                if (options?.noFollowFinal === true) {
                  const current = await fsp.lstat(stableTarget).catch((error: unknown) => {
                    reportWalk(`inspecting ${stableTarget}`, error)
                    return undefined
                  })
                  if (current?.isSymbolicLink()) {
                    throw new NotebookWriteError({
                      message: "refusing to write through a symlink at the pinned target",
                      filePath: absPath
                    })
                  }
                }
                const freshTarget = await fsp.realpath(stableTarget).catch((error: unknown) => {
                  reportWalk(`resolving ${stableTarget}`, error)
                  return undefined
                })
                if (freshTarget !== undefined && !inside(freshRoot, freshTarget)) {
                  throw outsideError(
                    absPath,
                    "path resolves outside of the worktree (symlink swap before rename)"
                  )
                }
              }
              }
              await revalidate()

                await handle.writeFile(content, "utf8")
                await handle.sync()
                await revalidate()
              } finally {
                await handle.close()
              }
              if (existing !== undefined && !existing.isSymbolicLink()) {
                await fsp.chmod(temp, existing.mode & 0o777).catch((error: unknown) => {
                  sink?.add(
                    warningFrom("atomic-replace", error, `preserving the mode of ${stableTarget}`)
                  )
                })
              }
              const tempStat = await fsp.stat(temp)
              await beforeRenameHook(stableTarget)
              await replaceFile(temp, stableTarget, sink)
              if (stableHandle !== undefined && allowOutside !== true) {
                const landedDir = await stableHandle.readPath().catch((error: unknown) => {
                  sink?.add(
                    warningFrom("atomic-replace", error, `resolving ${stableDir}`)
                  )
                  return undefined
                })
                const landedRoot = await fsp.realpath(worktreeResolved).catch((error: unknown) => {
                  sink?.add(
                    warningFrom("atomic-replace", error, `resolving the worktree root`)
                  )
                  return worktreeResolved
                })
                if (landedDir === undefined || !inside(landedRoot, landedDir)) {
                  throw outsideError(
                    absPath,
                    "the write directory moved outside the worktree"
                  )
                }
              }
              const landed = await fsp.stat(stableTarget).catch((error: unknown) => {
                sink?.add(warningFrom("atomic-replace", error, `inspecting ${stableTarget}`))
                return undefined
              })
              if (landed === undefined) {
                throw new NotebookWriteError({
                  message: "the write could not be verified after the rename",
                  filePath: absPath
                })
              }
              const identityAvailable =
                tempStat.ino !== 0 && landed.ino !== 0
              if (
                identityAvailable &&
                (landed.dev !== tempStat.dev || landed.ino !== tempStat.ino)
              ) {
                throw new NotebookWriteError({
                  message: "the write landed on a different inode",
                  filePath: absPath
                })
              }
              if (!identityAvailable) {
                const expectedBytes = Buffer.byteLength(content, "utf8")
                if (landed.size !== expectedBytes) {
                  throw new NotebookWriteError({
                    message: "the write could not be verified after the rename",
                    filePath: absPath
                  })
                }
                const landedText = await fsp.readFile(stableTarget, "utf8").catch((error: unknown) => {
                  sink?.add(
                    warningFrom("atomic-replace", error, `reading ${stableTarget} after the write`)
                  )
                  return undefined
                })
                if (landedText === undefined || landedText !== content) {
                  throw new NotebookWriteError({
                    message: "the write could not be verified after the rename",
                    filePath: absPath
                  })
                }
              }
              if (process.platform !== "win32") {
                if (stableHandle !== undefined) {
                  await stableHandle.sync().catch((error: unknown) => {
                    sink?.add(
                      warningFrom("atomic-replace", error, `syncing the directory of ${stableTarget}`)
                    )
                  })
                } else {
                  await fsp.open(path.dirname(target), "r").then(async (dirHandle) => {
                    try {
                      await dirHandle.sync()
                    } finally {
                      await dirHandle.close()
                    }
                  }).catch((error: unknown) => {
                    sink?.add(
                      warningFrom("atomic-replace", error, `syncing the directory of ${target}`)
                    )
                  })
                }
              }
            } catch (error) {
              await fsp.rm(temp, { force: true }).catch((cleanupError: unknown) => {
                sink?.add(warningFrom("temp-unlink", cleanupError, `left ${temp}`))
              })
              throw error
            } finally {
              await stableHandle?.close().catch((error: unknown) => {
                sink?.add(warningFrom("cleanup", error, `closing ${targetDir}`))
              })
            }
          }

          if (allowOutside) {
            const parent = path.dirname(absPath)
            await fsp.mkdir(parent, { recursive: true })
            const existingReal =
              options?.noFollowFinal === true
                ? undefined
                : await fsp.realpath(absPath).catch((error: unknown) => {
                    reportWalk(`resolving ${absPath}`, error)
                    return undefined
                  })
            const target = existingReal ?? absPath
            await writeTarget(target)
            return
          }

          const root = await fsp.realpath(worktreeResolved).catch((error: unknown) => {
            reportWalk("resolving the worktree root", error)
            return worktreeResolved
          })
          const parent = path.dirname(absPath)
          let probe = absPath
          let ancestorReal: string | undefined
          for (let depth = 0; depth < 128; depth += 1) {
            ancestorReal = await fsp.realpath(probe).catch((error: unknown) => {
              reportWalk(`resolving ${probe}`, error)
              return undefined
            })
            if (ancestorReal !== undefined) break
            const next = path.dirname(probe)
            if (next === probe) break
            probe = next
          }
          if (ancestorReal === undefined || !inside(root, ancestorReal)) {
            throw outsideError(
              absPath,
              "path resolves outside of the worktree (symlink)"
            )
          }
          await fsp.mkdir(parent, { recursive: true })
          const parentReal = await fsp.realpath(parent).catch((error: unknown) => {
            reportWalk(`resolving ${parent}`, error)
            return undefined
          })
          if (parentReal === undefined || !inside(root, parentReal)) {
            throw outsideError(
              absPath,
              "path resolves outside of the worktree (symlink)"
            )
          }
          const existingReal =
            options?.noFollowFinal === true
              ? undefined
              : await fsp.realpath(absPath).catch((error: unknown) => {
                  reportWalk(`resolving ${absPath}`, error)
                  return undefined
                })
          if (existingReal !== undefined && !inside(root, existingReal)) {
            throw outsideError(
              absPath,
              "path resolves outside of the worktree (symlink)"
            )
          }
          const target =
            existingReal ?? path.join(parentReal, path.basename(absPath))
          await writeTarget(target)
        },
        catch: (err) =>
          err instanceof PathOutsideWorktreeError
            ? err
            : err instanceof NotebookWriteError
              ? err
              : new NotebookWriteError({
                  message: err instanceof Error ? err.message : String(err),
                  filePath: absPath
                })
      })
}

