import { Effect } from "effect"
import { promises as fsp } from "node:fs"
import {
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../../domain/errors.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"
import type { PathServiceShape } from "./PathService.js"
import { resolveNativeRoot, resolveNativeTarget, writeFileAtRootNative } from "../../utils/fs/native-fs.js"

const OUTSIDE_CODES = new Set(["EXDEV", "ELOOP", "ENOTDIR"])

const mapWriteError = (
  error: unknown,
  absPath: string,
  outsideError: (absPath: string, message: string) => PathOutsideWorktreeError
):
  | PathOutsideWorktreeError
  | NotebookWriteError
  | NotebookValidationError => {
  if (error instanceof PathOutsideWorktreeError) return error
  if (error instanceof NotebookWriteError) return error
  if (error instanceof NotebookValidationError) return error
  const code =
    error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined
  if (code !== undefined && OUTSIDE_CODES.has(code)) {
    return outsideError(
      absPath,
      code === "ELOOP"
        ? "path resolves outside of the worktree or contains a symlink"
        : "path resolves outside of the worktree (symlink)"
    )
  }
  return new NotebookWriteError({
    message: error instanceof Error ? error.message : String(error),
    filePath: absPath
  })
}

export const makeWriteFileSafe = (params: {
  readonly worktreeResolved: string
  readonly allowOutside: boolean
  readonly sink?: WarningSink | undefined
  readonly signal?: AbortSignal | undefined
  readonly inside: (base: string, abs: string) => boolean
  readonly outsideError: (absPath: string, message: string) => PathOutsideWorktreeError
}): PathServiceShape["writeFileSafe"] => (absPath, content, options) =>
  Effect.tryPromise({
    try: async () => {
      const signals = [options?.signal, params.signal]
      const assertNotAborted = (): void => {
        if (signals.some((signal) => signal?.aborted === true)) {
          throw new NotebookValidationError({
            message: "the request was cancelled; nothing was changed",
            filePath: absPath,
            issues: ["the tool call was cancelled by the host"]
          })
        }
      }
      assertNotAborted()
      const rootPath = params.allowOutside
        ? await resolveNativeRoot(absPath)
        : await fsp.realpath(params.worktreeResolved)
      const realTarget = await resolveNativeTarget(
        rootPath,
        absPath,
        options?.noFollowFinal !== true
      )
      if (!params.allowOutside && !params.inside(rootPath, pathParent(realTarget))) {
        throw params.outsideError(
          absPath,
          "path resolves outside of the worktree (symlink)"
        )
      }
      assertNotAborted()
      try {
        await writeFileAtRootNative({
          rootPath,
          targetPath: realTarget,
          content,
          noFollowFinal: options?.noFollowFinal,
          beforeRename: assertNotAborted,
          notify: (context, error) => {
            params.sink?.add(warningFrom("atomic-replace", error, context))
          }
        })
      } catch (error) {
        throw mapWriteError(error, absPath, params.outsideError)
      }
    },
    catch: (error) => mapWriteError(error, absPath, params.outsideError)
  })

const pathDirname = (value: string): string => {
  const separator = value.lastIndexOf("/")
  const windowsSeparator = value.lastIndexOf("\\")
  const index = Math.max(separator, windowsSeparator)
  if (index <= 0) return index === 0 ? value.slice(0, 1) : "."
  return value.slice(0, index)
}

const pathParent = (value: string): string => pathDirname(value)
