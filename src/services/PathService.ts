import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import * as path from "node:path"
import * as fs from "node:fs"
import { replaceFile } from "../utils/atomic-replace.js"
import { openStableDir, type StableDir } from "../utils/stable-dir.js"
import { beforeRenameHook } from "../utils/rename-hook.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import {
  NotebookNotFoundError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../domain/errors.js"
import {
  hasIpynbExtension,
  isAbsolutePath,
  makeRelative,
  normalizeSlashes,
  absoluteDriveRoot,
  resolveAgainstBase,
  toForwardSlashes
} from "../utils/paths.js"

const fsp = fs.promises

export interface PathEnv {
  readonly directory: string
  readonly worktree: string
  readonly platform: NodeJS.Platform
  readonly allowOutsideWorktree?: boolean | undefined
}

export interface PathServiceOptions extends PathEnv {
  readonly warningSink?: WarningSink | undefined
}

const isMissingPath = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

export interface PathServiceShape {
  readonly env: PathEnv
  readonly resolve: (inputPath: string) => Effect.Effect<string, never>
  readonly relative: (absPath: string) => Effect.Effect<string, never>
  readonly ensureInsideWorktree: (absPath: string) => Effect.Effect<void, PathOutsideWorktreeError>
  readonly ensureExists: (absPath: string) => Effect.Effect<void, NotebookNotFoundError>
  readonly writeFileSafe: (
    absPath: string,
    content: string,
    options?: { readonly noFollowFinal?: boolean }
  ) => Effect.Effect<void, PathOutsideWorktreeError | NotebookWriteError>
  readonly ensureIpynb: (
    absPath: string
  ) => Effect.Effect<{ absPath: string; warned: boolean }, never>
  readonly toDisplay: (absPath: string) => string
}

const pathNorm = (p: string, platform: NodeJS.Platform): string => {
  if (!p) {
    return p
  }
  const resolved = path.resolve(absoluteDriveRoot(p, platform))
  return platform === "win32" ? normalizeSlashes(resolved, platform) : resolved
}

const buildPathService = (options: PathServiceOptions): PathServiceShape => {
  const env: PathEnv = {
    directory: options.directory,
    worktree: options.worktree,
    platform: options.platform,
    ...(options.allowOutsideWorktree === undefined
      ? {}
      : { allowOutsideWorktree: options.allowOutsideWorktree })
  }
  const sink = options.warningSink
  const worktreeResolved = pathNorm(env.worktree, env.platform)
  const directoryResolved = pathNorm(env.directory, env.platform)
  const allowOutside = env.allowOutsideWorktree === true

  const makeWalkReporter = (): ((context: string, error: unknown) => void) => {
    let reported = false
    return (context, error) => {
      if (reported || isMissingPath(error)) return
      reported = true
      sink?.add(warningFrom("path-resolution", error, context))
    }
  }

  const inside = (base: string, abs: string): boolean => {
    const baseNorm = pathNorm(base, env.platform)
    const norm = pathNorm(abs, env.platform)
    if (norm === baseNorm) {
      return true
    }
    const rel = path.relative(baseNorm, norm)
    if (!rel) {
      return true
    }
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  }

  const outsideError = (absPath: string, message: string): PathOutsideWorktreeError =>
    new PathOutsideWorktreeError({
      message,
      filePath: absPath,
      worktree: worktreeResolved
    })

  return {
    env,
    resolve: (inputPath) =>
      Effect.sync(() => {
        if (!isAbsolutePath(inputPath)) {
          return resolveAgainstBase({
            inputPath,
            base: directoryResolved,
            platform: env.platform
          })
        }
        return pathNorm(inputPath, env.platform)
      }),
    relative: (absPath) =>
      Effect.sync(() => {
        const norm = pathNorm(absPath, env.platform)
        return makeRelative(worktreeResolved, norm, {
          platform: env.platform,
          relativeFn: (from, to) => path.relative(from, to)
        })
      }),
    ensureInsideWorktree: (absPath) =>
      Effect.tryPromise({
        try: async () => {
          if (allowOutside) {
            return
          }
          const reportWalk = makeWalkReporter()
          const worktreeReal = await fs.promises
            .realpath(worktreeResolved)
            .catch((error: unknown) => {
              reportWalk("resolving the worktree root", error)
              return worktreeResolved
            })
          const assertPath = async (candidate: string, depth = 0): Promise<void> => {
            if (depth > 64) {
              throw outsideError(absPath, "path has too many symlink levels")
            }
            const real = await fs.promises.realpath(candidate).catch((error: unknown) => {
              reportWalk(`resolving ${candidate}`, error)
              return undefined
            })
            if (real !== undefined) {
              if (!inside(worktreeReal, real)) {
                throw outsideError(absPath, "path resolves outside of the worktree (symlink)")
              }
              return
            }
            const isLink = await fs.promises
              .lstat(candidate)
              .then((stat) => stat.isSymbolicLink())
              .catch((error: unknown) => {
                reportWalk(`inspecting ${candidate}`, error)
                return false
              })
            if (isLink) {
              const target = await fs.promises
                .readlink(candidate)
                .catch((error: unknown) => {
                  reportWalk(`reading the link at ${candidate}`, error)
                  return undefined
                })
              if (target !== undefined) {
                await assertPath(path.resolve(path.dirname(candidate), target), depth + 1)
                return
              }
            }
            const parent = path.dirname(candidate)
            if (parent === candidate) return
            await assertPath(parent, depth + 1)
          }
          await assertPath(absPath)
        },
        catch: (err) => {
          if (err instanceof PathOutsideWorktreeError) {
            return err
          }
          return outsideError(
            absPath,
            err instanceof Error ? err.message : String(err)
          )
        }
      }),
    ensureExists: (absPath) =>
      Effect.try({
        try: () => {
          if (!fs.existsSync(absPath)) {
            try {
              fs.statSync(absPath)
            } catch (error) {
              if (!isMissingPath(error)) {
                sink?.add(
                  warningFrom("path-resolution", error, `checking ${absPath}`)
                )
              }
            }
            throw new NotebookNotFoundError({
              message: "file does not exist",
              filePath: absPath
            })
          }
        },
        catch: (err) => {
          if (err instanceof NotebookNotFoundError) {
            return err
          }
          return new NotebookNotFoundError({
            message: err instanceof Error ? err.message : String(err),
            filePath: absPath
          })
        }
      }),
    ensureIpynb: (absPath) =>
      Effect.sync(() => {
        if (hasIpynbExtension(absPath)) {
          return { absPath, warned: false }
        }
        return { absPath, warned: true }
      }),
    writeFileSafe: (absPath, content, options) =>
      Effect.tryPromise({
        try: async () => {
          const reportWalk = makeWalkReporter()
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
      }),
    toDisplay: (absPath) => toForwardSlashes(pathNorm(absPath, env.platform))
  }
}

export const makePathService = buildPathService
