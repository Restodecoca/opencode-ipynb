import { Effect } from "effect"
import * as path from "node:path"
import { promises as fsp } from "node:fs"
import {
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../../domain/errors.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import { isMissingPathError } from "../../utils/fs/fs-errors.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"
import {
  DEFAULT_NOTEBOOK_FORMAT,
  detectNotebookFormat,
  type NotebookFormat
} from "../../utils/json.js"
import type { WriteOutcome } from "./NotebookFileService.js"
import {
  readTextBounded,
  readTextFromPinnedSource,
  type BoundedRead
} from "./notebook-file-read.js"
import {
  parseAndValidateNotebook,
  validateNotebookShape
} from "./notebook-validation.js"
import { serializeNotebookForWrite } from "./notebook-file-serialize.js"
import {
  nativeErrorCode,
  resolveNativeRoot,
  resolveNativeTarget,
  writeFileAtRootNative
} from "../../utils/fs/native-fs.js"

type DomainWriteError =
  | NotebookParseError
  | NotebookValidationError
  | NotebookWriteError
  | PathOutsideWorktreeError

const isDomainError = (error: unknown): error is DomainWriteError =>
  error instanceof NotebookParseError ||
  error instanceof NotebookValidationError ||
  error instanceof NotebookWriteError ||
  error instanceof PathOutsideWorktreeError

const mapWriteError = (
  error: unknown,
  filePath: string,
  worktree: string | undefined,
  rootPath: string,
  createOnly: boolean
): DomainWriteError => {
  if (isDomainError(error)) return error
  const code = nativeErrorCode(error)
  if (code === "EEXIST" && createOnly) {
    return new NotebookValidationError({
      message: "notebook already exists",
      filePath,
      issues: [
        "another process created the notebook while it was being written",
        "set overwrite=true to replace the existing notebook"
      ]
    })
  }
  if (code === "EXDEV" || code === "ELOOP" || code === "ENOTDIR") {
    return new PathOutsideWorktreeError({
      message: "path resolves outside of the worktree (symlink)",
      filePath,
      worktree: worktree ?? rootPath
    })
  }
  if (code === "EMLINK") {
    return new NotebookValidationError({
      message: "refusing to write a notebook with multiple hard links",
      filePath,
      issues: [
        "the target inode is linked from more than one path; remove the extra link first"
      ]
    })
  }
  if (code === "EISDIR") {
    return new NotebookWriteError({
      message: `cannot overwrite a directory: ${filePath}`,
      filePath
    })
  }
  if (code === "EIO" && error instanceof Error && error.message.includes("verified")) {
    return new NotebookValidationError({
      message: "another process rewrote the notebook right after the write",
      filePath,
      issues: [
        "the notebook was written concurrently; re-read it and retry the edit"
      ]
    })
  }
  if (code === "EIO" && error instanceof Error && error.message.includes("inode")) {
    return new NotebookValidationError({
      message: "another process replaced the notebook right after the write",
      filePath,
      issues: [
        "the notebook was written concurrently; re-read it and retry the edit"
      ]
    })
  }
  if (code === "EIO" && error instanceof Error && error.message.includes("disappeared")) {
    return new NotebookValidationError({
      message: "the notebook disappeared right after the write",
      filePath,
      issues: [
        "another process removed the file; re-create it and retry the edit"
      ]
    })
  }
  return new NotebookWriteError({
    message: error instanceof Error ? error.message : String(error),
    filePath
  })
}

export const makeNotebookWriteOperations = (options: {
  readonly worktree?: string | undefined
  readonly warningSink?: WarningSink | undefined
  readonly abortSignal?: AbortSignal | undefined
}) => {
  const worktree = options.worktree
  const warningSink = options.warningSink
  const abortSignal = options.abortSignal
  const assertNotAborted = (): void => {
    if (abortSignal?.aborted === true) {
      throw new NotebookValidationError({
        message: "the request was cancelled; nothing was changed",
        filePath: "",
        issues: ["the tool call was cancelled by the host"]
      })
    }
  }
  const parseAndValidate = parseAndValidateNotebook

  const readExistingText = (
    filePath: string
  ): Effect.Effect<string | undefined, NotebookParseError | NotebookValidationError> =>
    Effect.gen(function* () {
      const outcome = yield* Effect.tryPromise({
        try: () => readTextBounded(filePath, warningSink),
        catch: (error) =>
          error instanceof NotebookValidationError
            ? error
            : new NotebookValidationError({
                message: "the existing notebook could not be read",
                filePath,
                issues: [error instanceof Error ? error.message : String(error)]
              })
      })
      if (outcome.kind === "absent") return undefined
      if (outcome.kind === "parse") {
        return yield* new NotebookParseError({
          message: "the notebook is not valid UTF-8",
          filePath
        })
      }
      if (outcome.kind === "unreadable") {
        return yield* new NotebookValidationError({
          message: "the existing notebook could not be read; refusing to overwrite it",
          filePath,
          issues: [outcome.detail, "fix the file permissions or remove the file explicitly"]
        })
      }
      return outcome.text
    })

  const checkRevision = (
    revision: BoundedRead,
    filePath: string,
    expected: string
  ): string | undefined => {
    if (revision.kind === "parse") {
      throw new NotebookParseError({
        message: "the notebook is not valid UTF-8",
        filePath
      })
    }
    if (revision.kind === "absent") {
      throw new NotebookValidationError({
        message: "notebook changed while the tool was editing it",
        filePath,
        issues: [
          "the notebook was removed externally; re-read it and retry the edit"
        ]
      })
    }
    if (revision.kind === "unreadable") {
      warningSink?.add(
        warningFrom(
          "revision-check",
          new Error(revision.detail),
          "could not verify the notebook revision before writing"
        )
      )
      throw new NotebookValidationError({
        message:
          "the notebook revision could not be verified before the write",
        filePath,
        issues: [
          "the file could not be read; fix its permissions or remove it explicitly"
        ]
      })
    }
    const current = revision.kind === "read" ? revision.text : undefined
    if (current !== undefined && current !== expected) {
      throw new NotebookValidationError({
        message: "notebook changed while the tool was editing it",
        filePath,
        issues: [
          "the notebook was modified externally; re-read it and retry the edit"
        ]
      })
    }
    return current
  }

  const readRevision = async (
    targetPath: string,
    filePath: string,
    expected: string
  ): Promise<string | undefined> =>
    checkRevision(await readTextBounded(targetPath, warningSink), filePath, expected)

  const writeAtomic = (
    filePath: string,
    notebook: NotebookRaw,
    writeOptions?: {
      readonly noFollowFinal?: boolean
      readonly format?: NotebookFormat
      readonly previousText?: string
      readonly trusted?: boolean
      readonly createOnly?: boolean
    }
  ): Effect.Effect<
    WriteOutcome,
    | NotebookParseError
    | NotebookValidationError
    | NotebookWriteError
    | PathOutsideWorktreeError
  > =>
    Effect.gen(function* () {
      const stored =
        writeOptions?.format !== undefined && writeOptions?.previousText !== undefined
          ? undefined
          : yield* readExistingText(filePath)
      if (writeOptions?.createOnly === true) {
        const existing =
          stored !== undefined ? stored : yield* readExistingText(filePath)
        if (existing !== undefined) {
          return yield* new NotebookValidationError({
            message: "notebook already exists",
            filePath,
            issues: ["set overwrite=true to replace the existing notebook"]
          })
        }
      }
      const format =
        writeOptions?.format ??
        (stored === undefined ? DEFAULT_NOTEBOOK_FORMAT : detectNotebookFormat(stored))
      const previousText = writeOptions?.previousText ?? stored
      const rewrite = yield* serializeNotebookForWrite(
        notebook,
        filePath,
        format,
        previousText
      )
      const serialized = rewrite.text
      if (writeOptions?.trusted !== true) {
        yield* validateNotebookShape(notebook, filePath)
      }
      if (
        writeOptions?.previousText === undefined &&
        previousText !== undefined &&
        serialized === previousText
      ) {
        return rewrite
      }
      let rootPathForError = worktree ?? path.dirname(path.resolve(filePath))
      return yield* Effect.uninterruptible(
        Effect.tryPromise({
          try: async () => {
            assertNotAborted()
            const rootPath =
              worktree === undefined
                ? await resolveNativeRoot(filePath)
                : await fsp.realpath(worktree).catch((error: unknown) => {
                    if (isMissingPathError(error)) return path.resolve(worktree)
                    throw error
                  })
            rootPathForError = rootPath
            const resolvedTarget = await resolveNativeTarget(
              rootPath,
              filePath,
              writeOptions?.noFollowFinal !== true
            )
            if (previousText !== undefined) {
              const current = await readRevision(
                resolvedTarget,
                filePath,
                previousText
              )
              if (current === previousText && serialized === previousText) {
                return rewrite
              }
            }
            await writeFileAtRootNative({
              rootPath,
              targetPath: resolvedTarget,
              content: serialized,
              createOnly: writeOptions?.createOnly === true,
              noFollowFinal: writeOptions?.noFollowFinal,
              notify: (context, error) => {
                warningSink?.add(warningFrom("atomic-replace", error, context))
              },
              beforeRename: async (pinned) => {
                assertNotAborted()
                if (writeOptions?.previousText !== undefined) {
                  checkRevision(
                    readTextFromPinnedSource({
                      stat: () => pinned.statExisting(),
                      read: (expectedSize) => pinned.readExisting(expectedSize)
                    }),
                    filePath,
                    writeOptions.previousText
                  )
                }
                assertNotAborted()
              }
            })
            return rewrite
          },
          catch: (err) =>
            mapWriteError(
              err,
              filePath,
              worktree,
              rootPathForError,
              writeOptions?.createOnly === true
            )
        })
      )
    })

  return { parseAndValidate, writeAtomic }
}
