import { Effect } from "effect"
import * as path from "node:path"
import * as fs from "node:fs"
import { NotebookNotFoundError, PathOutsideWorktreeError } from "../../domain/errors.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"
import { isMissingPathError } from "../../utils/fs/fs-errors.js"
import type { PathServiceShape } from "./PathService.js"
import { isInsidePath, makeWalkReporter } from "./path-resolution.js"

export const makePathConfinement = (params: {
  readonly platform: NodeJS.Platform
  readonly worktreeResolved: string
  readonly allowOutside: boolean
  readonly sink?: WarningSink | undefined
}): {
  readonly inside: (base: string, abs: string) => boolean
  readonly outsideError: (absPath: string, message: string) => PathOutsideWorktreeError
  readonly ensureInsideWorktree: PathServiceShape["ensureInsideWorktree"]
  readonly ensureExists: PathServiceShape["ensureExists"]
} => {
  const inside = (base: string, abs: string): boolean =>
    isInsidePath(base, abs, params.platform)
  const outsideError = (absPath: string, message: string): PathOutsideWorktreeError =>
    new PathOutsideWorktreeError({
      message,
      filePath: absPath,
      worktree: params.worktreeResolved
    })
  const ensureInsideWorktree: PathServiceShape["ensureInsideWorktree"] = (absPath) =>
    Effect.tryPromise({
      try: async () => {
        if (params.allowOutside) {
          return
        }
        const reportWalk = makeWalkReporter(params.sink)
        const worktreeReal = await fs.promises
          .realpath(params.worktreeResolved)
          .catch((error: unknown) => {
            reportWalk("resolving the worktree root", error)
            return params.worktreeResolved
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
    })
  const ensureExists: PathServiceShape["ensureExists"] = (absPath) =>
    Effect.try({
      try: () => {
        if (!fs.existsSync(absPath)) {
          try {
            fs.statSync(absPath)
          } catch (error) {
            if (!isMissingPathError(error)) {
              params.sink?.add(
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
    })
  return { inside, outsideError, ensureInsideWorktree, ensureExists }
}
