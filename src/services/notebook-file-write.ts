import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { openStableDir } from "../utils/stable-dir.js"
import {
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../domain/errors.js"
import type { NotebookRaw } from "../domain/notebook.js"
import { isMissingPathError } from "../utils/fs-errors.js"
import { pathInside } from "../utils/paths.js"
import { realpathWithRetry } from "../utils/realpath.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import {
  DEFAULT_NOTEBOOK_FORMAT,
  detectNotebookFormat,
  type NotebookFormat
} from "../utils/json.js"
import { afterRenameHook, beforeRenameHook } from "../utils/rename-hook.js"
import type { WriteOutcome } from "./NotebookFileService.js"
import {
  probeRealpath,
  probeStat,
  readTextBounded
} from "./notebook-file-read.js"
import {
  parseAndValidateNotebook,
  validateNotebookShape
} from "./notebook-validation.js"
import { serializeNotebookForWrite } from "./notebook-file-serialize.js"
import {
  placeTempFile,
  removeFailedWriteTemps,
  syncWrittenDirectory,
  verifyWrittenFile
} from "./notebook-file-placement.js"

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

  const writeAtomic = (
    filePath: string,
    notebook: NotebookRaw,
    options?: {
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
        options?.format !== undefined && options?.previousText !== undefined
          ? undefined
          : yield* readExistingText(filePath)
      if (options?.createOnly === true) {
        const existing =
          stored !== undefined
            ? stored
            : yield* readExistingText(filePath)
        if (existing !== undefined) {
          return yield* new NotebookValidationError({
            message: "notebook already exists",
            filePath,
            issues: ["set overwrite=true to replace the existing notebook"]
          })
        }
      }
      const format = options?.format ?? (stored === undefined ? DEFAULT_NOTEBOOK_FORMAT : detectNotebookFormat(stored))
      const previousText = options?.previousText ?? stored
      const rewrite = yield* serializeNotebookForWrite(
        notebook,
        filePath,
        format,
        previousText
      )
      const serialized = rewrite.text
      if (options?.trusted !== true) {
        yield* validateNotebookShape(notebook, filePath)
      }
      if (
        options?.previousText === undefined &&
        previousText !== undefined &&
        serialized === previousText
      ) {
        return rewrite
      }
      return yield* Effect.uninterruptible(
        Effect.tryPromise({
          try: async () => {
            const dir = path.dirname(filePath)
            const root =
              worktree === undefined
                ? undefined
                : (await probeRealpath(warningSink, worktree)) ?? worktree
            if (root !== undefined) {
              let probe = dir
              let ancestorReal: string | undefined
              for (let depth = 0; depth < 128; depth += 1) {
                ancestorReal = await probeRealpath(warningSink, probe)
                if (ancestorReal !== undefined) break
                const next = path.dirname(probe)
                if (next === probe) break
                probe = next
              }
              if (ancestorReal === undefined || !pathInside(root, ancestorReal)) {
                throw new PathOutsideWorktreeError({
                  message: "path resolves outside of the worktree (symlink)",
                  filePath,
                  worktree: root
                })
              }
            }
            await fsp.mkdir(dir, { recursive: true })
            const dirReal =
              worktree === undefined
                ? (await probeRealpath(warningSink, dir)) ?? dir
                : await (async () => {
                    const real = await realpathWithRetry(dir)
                    if (!pathInside(root!, real)) {
                      throw new PathOutsideWorktreeError({
                        message: "path resolves outside of the worktree (symlink)",
                        filePath,
                        worktree: root!
                      })
                    }
                    return real
                  })()
            const fileReal =
              options?.noFollowFinal === true
                ? undefined
                : await probeRealpath(warningSink, filePath)
            if (root !== undefined && fileReal !== undefined && !pathInside(root, fileReal)) {
              throw new PathOutsideWorktreeError({
                message: "path resolves outside of the worktree (symlink)",
                filePath,
                worktree: root
              })
            }
            const target = fileReal ?? path.join(dirReal, path.basename(filePath))
            const targetDir = path.dirname(target)
            const targetStat = await probeStat(warningSink, target)
            if (targetStat === undefined) {
              try {
                await fsp.stat(target)
              } catch (error) {
                if (!isMissingPathError(error)) {
                  throw new NotebookValidationError({
                    message:
                      "the notebook could not be read; refusing to overwrite it",
                    filePath,
                    issues: [
                      (error as NodeJS.ErrnoException).code ??
                        (error instanceof Error ? error.message : String(error)),
                      "fix the file permissions or remove the file explicitly"
                    ]
                  })
                }
              }
            }
            if (targetStat?.isDirectory()) {
              throw new NotebookWriteError({
                message: `cannot overwrite a directory: ${target}`,
                filePath
              })
            }
            const existingMode = targetStat?.mode !== undefined
              ? targetStat.mode & 0o777
              : undefined
            if (targetStat !== undefined && targetStat.nlink > 1) {
              throw new NotebookValidationError({
                message: "refusing to write a notebook with multiple hard links",
                filePath,
                issues: [
                  "the target inode is linked from more than one path; remove the extra link first"
                ]
              })
            }
            const stableResult = await openStableDir(targetDir, warningSink)
            if (stableResult.kind === "changed") {
              throw new PathOutsideWorktreeError({
                message: "the notebook directory changed while it was being opened",
                filePath,
                worktree: root ?? ""
              })
            }
            const stable =
              stableResult.kind === "stable" ? stableResult.dir : undefined
            const writeDir = stable?.path ?? targetDir
            const targetPath = path.join(writeDir, path.basename(target))
            const tmp = path.join(
              writeDir,
              `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
            )
            let liveTmp = tmp
            const extraCleanup: string[] = []
            try {
              if (options?.previousText !== undefined) {
                let current: string | undefined
                const revision = await readTextBounded(targetPath, warningSink)
                if (revision.kind === "parse") {
                  throw new NotebookParseError({
                    message: "the notebook is not valid UTF-8",
                    filePath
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
                if (revision.kind === "read") current = revision.text
                if (current !== undefined && current !== options.previousText) {
                  throw new NotebookValidationError({
                    message: "notebook changed while the tool was editing it",
                    filePath,
                    issues: [
                      "the notebook was modified externally; re-read it and retry the edit"
                    ]
                  })
                }
                if (current === options.previousText && serialized === previousText) {
                  return rewrite
                }
              }
              assertNotAborted()
              const handle = await fsp.open(tmp, "wx", existingMode ?? 0o600)
              try {
                if (stable === undefined && root !== undefined) {
                  const preDir = await probeRealpath(warningSink, path.dirname(target))
                  const preTmp = await probeRealpath(warningSink, tmp)
                  const preTarget = await probeRealpath(warningSink, target)
                  if (
                    preDir === undefined ||
                    preTmp === undefined ||
                    preDir !== dirReal ||
                    !pathInside(root, preDir) ||
                    !pathInside(root, preTmp) ||
                    (preTarget !== undefined && !pathInside(root, preTarget))
                  ) {
                    throw new PathOutsideWorktreeError({
                      message: "path resolves outside of the worktree (symlink swap)",
                      filePath,
                      worktree: root
                    })
                  }
                }
                await handle.writeFile(serialized, "utf8")
                await handle.sync()
              } finally {
                await handle.close()
              }
              if (existingMode !== undefined) await fsp.chmod(tmp, existingMode)
              const tempStat = await fsp.stat(tmp).catch((error: unknown) => {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                  warningSink?.add(
                    warningFrom("revision-check", error, `inspecting ${tmp}`)
                  )
                }
                return undefined
              })
              await beforeRenameHook(targetPath)
              let freshTarget: string
              if (stable !== undefined) {
                await placeTempFile({
                  source: tmp,
                  destination: targetPath,
                  createOnly: options?.createOnly === true,
                  filePath,
                  warningSink
                })
                freshTarget = targetPath
                if (root !== undefined) {
                  const landedDir = await stable.readPath().catch((error: unknown) => {
                    warningSink?.add(
                      warningFrom("revision-check", error, `inspecting ${targetDir}`)
                    )
                    return undefined
                  })
                  if (landedDir === undefined || !pathInside(root, landedDir)) {
                    throw new PathOutsideWorktreeError({
                      message: "the notebook directory moved outside the worktree",
                      filePath,
                      worktree: root
                    })
                  }
                }
              } else {
                const freshDir = await probeRealpath(warningSink, path.dirname(target))
                if (freshDir === undefined) {
                  throw new NotebookWriteError({
                    message: "the notebook directory disappeared before the write",
                    filePath
                  })
                }
                if (root !== undefined && !pathInside(root, freshDir)) {
                  throw new PathOutsideWorktreeError({
                    message: "path resolves outside of the worktree (symlink swap)",
                    filePath,
                    worktree: root
                  })
                }
                const rechecked = await probeRealpath(warningSink, path.dirname(target))
                if (rechecked === undefined || (root !== undefined && !pathInside(root, rechecked))) {
                  throw new PathOutsideWorktreeError({
                    message: "path resolves outside of the worktree (symlink swap)",
                    filePath,
                    worktree: root ?? ""
                  })
                }
                freshTarget = path.join(rechecked, path.basename(target))
                if (freshTarget !== target) {
                  const besideFresh = path.join(freshDir, path.basename(tmp))
                  const moved = await fsp.rename(tmp, besideFresh).then(
                    () => {
                      liveTmp = besideFresh
                      return besideFresh
                    },
                    () => tmp
                  )
                  extraCleanup.push(path.join(path.dirname(target), path.basename(tmp)))
                  await placeTempFile({
                    source: moved,
                    destination: freshTarget,
                    createOnly: options?.createOnly === true,
                    filePath,
                    warningSink
                  })
                } else {
                  await placeTempFile({
                    source: tmp,
                    destination: target,
                    createOnly: options?.createOnly === true,
                    filePath,
                    warningSink
                  })
                }
              }
              await afterRenameHook(freshTarget)
              await syncWrittenDirectory({ freshTarget, stable, warningSink })
              await verifyWrittenFile({
                freshTarget,
                filePath,
                tempStat,
                serialized,
                warningSink
              })
              if (previousText !== undefined && rewrite.mode !== "patched") {
                warningSink?.add(
                  warningFrom(
                    "json-patch",
                    new Error(
                      `the notebook was rewritten from scratch instead of patched (${rewrite.reason ?? "fallback"})`
                    ),
                    `reformatted ${filePath}`
                  )
                )
              }
            } catch (err) {
              await removeFailedWriteTemps({
                targetTmp: tmp,
                liveTmp,
                extraCleanup,
                root,
                warningSink
              })
              throw err
            } finally {
              await stable?.close().catch((error: unknown) => {
                warningSink?.add(
                  warningFrom("cleanup", error, `closing ${targetDir}`)
                )
              })
            }
            return rewrite
          },
          catch: (err) =>
            err instanceof PathOutsideWorktreeError
              ? err
              : err instanceof NotebookValidationError
                ? err
                : new NotebookWriteError({
                    message: err instanceof Error ? err.message : String(err),
                    filePath
                  })
        })
      )
    })

  return { parseAndValidate, writeAtomic }
}
