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
import {
  NotebookSchema,
  applyNotebookDefaults,
  type NotebookRaw
} from "../domain/notebook.js"
import { isMissingPathError } from "../utils/fs-errors.js"
import { MAX_JSON_DEPTH } from "../utils/json.js"
import { jsonEqual } from "../utils/json-patch.js"
import { pathInside } from "../utils/paths.js"
import { realpathWithRetry } from "../utils/realpath.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import {
  DEFAULT_NOTEBOOK_FORMAT,
  detectNotebookFormat,
  rewriteNotebookTextDetailed,
  safeParseJson,
  stringifyNotebook,
  type NotebookFormat
} from "../utils/json.js"
import { MAX_NOTEBOOK_BYTES } from "../utils/limits.js"
import { replaceFile } from "../utils/atomic-replace.js"
import { afterRenameHook, beforeRenameHook } from "../utils/rename-hook.js"
import type { WriteOutcome } from "./NotebookFileService.js"
import {
  locateTemp,
  probeRealpath,
  probeStat,
  readTextBounded
} from "./notebook-file-read.js"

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
  const validateNotebookShape = (
    value: unknown,
    filePath: string
  ): Effect.Effect<NotebookRaw, NotebookValidationError> =>
    Effect.gen(function* () {
      const parsed = NotebookSchema.safeParse(value)
      if (!parsed.success) {
        const describe = (
          issue: { path: PropertyKey[]; message: string; code?: string; errors?: unknown },
          prefix: string
        ): string[] => {
          const path = [prefix, ...issue.path.map(String)].filter(Boolean).join(".")
          if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
            const nested = (issue.errors as Array<Array<{ path: PropertyKey[]; message: string; code?: string; errors?: unknown }>>)
              .flat()
              .flatMap((inner) => describe(inner, path))
            return nested.length > 0 ? nested : [`${path || "<root>"}: ${issue.message}`]
          }
          return [`${path || "<root>"}: ${issue.message}`]
        }
        const issues = parsed.error.issues.flatMap((issue) => describe(issue, ""))
        return yield* new NotebookValidationError({
          message: "schema validation failed",
          filePath,
          issues
        })
      }
      const data = parsed.data
      if (data.nbformat < 4) {
        return yield* new NotebookValidationError({
          message: `unsupported nbformat ${data.nbformat} (must be >= 4)`,
          filePath,
          issues: [`nbformat ${data.nbformat} < 4`]
        })
      }
      for (const [idx, cell] of data.cells.entries()) {
        if (cell.cell_type === "code") {
          if (typeof cell.execution_count !== "number" && cell.execution_count !== null) {
            return yield* new NotebookValidationError({
              message: `code cell at index ${idx} has invalid execution_count`,
              filePath,
              issues: [`cells[${idx}].execution_count`]
            })
          }
        }
      }
      return data
    })

  const parseAndValidate = (
    text: string,
    filePath: string
  ): Effect.Effect<NotebookRaw, NotebookParseError | NotebookValidationError> =>
    Effect.gen(function* () {
      const raw = yield* safeParseJson(text, filePath)
      yield* validateNotebookShape(raw, filePath)
      return applyNotebookDefaults(raw)
    })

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
      const rewrite = yield* Effect.try({
        try: () =>
          previousText === undefined
            ? { text: stringifyNotebook(notebook, format), mode: "fallback" as const, reason: undefined }
            : rewriteNotebookTextDetailed(previousText, notebook, format),
        catch: (error) =>
          new NotebookValidationError({
            message:
              error instanceof RangeError
                ? `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
                : `the notebook cannot be serialized to JSON: ${error instanceof Error ? error.message : String(error)}`,
            filePath,
            issues: [
              error instanceof RangeError
                ? "reduce the nesting of the metadata or output values and retry"
                : "remove values JSON cannot represent (undefined, BigInt, cyclic references) and retry"
            ]
          })
      })
      if (rewrite.reason === "too-deep") {
        return yield* new NotebookValidationError({
          message: `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`,
          filePath,
          issues: [
            "reduce the nesting of the metadata or output values and retry"
          ]
        })
      }
      if (rewrite.mode === "fallback" && rewrite.reason === "verification-failed") {
        return yield* new NotebookValidationError({
          message:
            "the notebook cannot be serialized without changing its values",
          filePath,
          issues: [
            "remove numbers outside the finite IEEE-754 range and other values JSON cannot represent, then retry"
          ]
        })
      }
      const serialized = rewrite.text
      if (rewrite.mode === "fallback") {
        let verified = false
        try {
          verified = jsonEqual(JSON.parse(serialized), notebook)
        } catch (error) {
          return yield* new NotebookValidationError({
            message:
              "the notebook cannot be serialized without changing its values",
            filePath,
            issues: [
              `serialized notebook is not valid JSON: ${
                error instanceof Error ? error.message : String(error)
              }`
            ]
          })
        }
        if (!verified) {
          return yield* new NotebookValidationError({
            message:
              "the notebook cannot be serialized without changing its values",
            filePath,
            issues: [
              "remove values JSON cannot represent (non-finite numbers, Date, Map, Set, BigInt, functions, symbols) and retry"
            ]
          })
        }
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_NOTEBOOK_BYTES) {
        return yield* new NotebookValidationError({
          message: `refusing to write a notebook larger than ${MAX_NOTEBOOK_BYTES} bytes`,
          filePath,
          issues: ["split the notebook or reduce large outputs"]
        })
      }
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
            const placeTemp = async (
              source: string,
              destination: string
            ): Promise<void> => {
              if (options?.createOnly !== true) {
                await replaceFile(source, destination, warningSink)
                return
              }
              try {
                await fsp.link(source, destination)
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") {
                  throw new NotebookValidationError({
                    message: "notebook already exists",
                    filePath,
                    issues: [
                      "another process created the notebook while it was being written",
                      "set overwrite=true to replace the existing notebook"
                    ]
                  })
                }
                throw error
              }
              await fsp.unlink(source).catch((error: unknown) => {
                warningSink?.add(
                  warningFrom(
                    "temp-unlink",
                    error,
                    `left ${source} after creating ${destination}`
                  )
                )
              })
            }
            await beforeRenameHook(targetPath)
            let freshTarget: string
            if (stable !== undefined) {
              await placeTemp(tmp, targetPath)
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
                await placeTemp(moved, freshTarget)
              } else {
                await placeTemp(tmp, target)
              }
            }
            await afterRenameHook(freshTarget)
            if (process.platform !== "win32") {
              if (stable !== undefined) {
                await stable.sync().catch((error: unknown) => {
                  warningSink?.add(
                    warningFrom(
                      "revision-check",
                      error,
                      `could not sync the directory of ${freshTarget} after the rename`
                    )
                  )
                })
              } else {
                await fsp.open(path.dirname(freshTarget), "r").then(async (dirHandle) => {
                  try {
                    await dirHandle.sync()
                  } finally {
                    await dirHandle.close()
                  }
                }).catch((error: unknown) => {
                  warningSink?.add(
                    warningFrom(
                      "revision-check",
                      error,
                      `could not sync the directory of ${freshTarget} after the rename`
                    )
                  )
                })
              }
            }
            const finalStat = await fsp.stat(freshTarget).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                warningSink?.add(
                  warningFrom(
                    "revision-check",
                    error,
                    `inspecting ${freshTarget} after the write`
                  )
                )
              }
              return undefined
            })
            if (
              tempStat !== undefined &&
              finalStat !== undefined &&
              tempStat.ino !== 0 &&
              finalStat.ino !== 0 &&
              (tempStat.ino !== finalStat.ino ||
                tempStat.dev !== finalStat.dev)
            ) {
              throw new NotebookValidationError({
                message:
                  "another process replaced the notebook right after the write",
                filePath,
                issues: [
                  "the notebook was written concurrently; re-read it and retry the edit"
                ]
              })
            }
            if (finalStat === undefined) {
              throw new NotebookValidationError({
                message: "the notebook disappeared right after the write",
                filePath,
                issues: [
                  "another process removed the file; re-create it and retry the edit"
                ]
              })
            }
            if (
              tempStat !== undefined &&
              tempStat.ino === finalStat.ino
            ) {
              if (
                finalStat.size !== Buffer.byteLength(serialized, "utf8")
              ) {
                throw new NotebookValidationError({
                  message:
                    "another process rewrote the notebook right after the write",
                  filePath,
                  issues: [
                    "the notebook was written concurrently; re-read it and retry the edit"
                  ]
                })
              }
              const landed = await fsp.readFile(freshTarget, "utf8").catch((error: unknown) => {
                warningSink?.add(
                  warningFrom("revision-check", error, `reading ${freshTarget} after the write`)
                )
                return undefined
              })
              if (landed === undefined || landed !== serialized) {
                throw new NotebookValidationError({
                  message:
                    "another process rewrote the notebook right after the write",
                  filePath,
                  issues: [
                    "the notebook was written concurrently; re-read it and retry the edit"
                  ]
                })
              }
            }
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
            const known = [...new Set([liveTmp, tmp, ...extraCleanup])]
            const found = new Set<string>()
            for (const candidate of known) {
              try {
                await fsp.unlink(candidate)
                found.add(candidate)
              } catch (unlinkError) {
                const code = (unlinkError as NodeJS.ErrnoException).code
                if (code !== "ENOENT") {
                  warningSink?.add(
                    warningFrom("temp-unlink", unlinkError, `left ${candidate}`)
                  )
                  found.add(candidate)
                }
              }
            }
            const base = path.basename(tmp)
            const relocated = await locateTemp(tmp, base, warningSink, root)
            if (relocated !== undefined && !found.has(relocated)) {
              try {
                await fsp.unlink(relocated)
                found.add(relocated)
              } catch (unlinkError) {
                warningSink?.add(
                  warningFrom("temp-unlink", unlinkError, `left ${relocated}`)
                )
              }
            }
            if (found.size === 0 && relocated === undefined) {
              warningSink?.add(
                warningFrom(
                  "temp-unlink",
                  new Error(`could not locate ${base} to remove it`),
                  `a temp file from the failed write may remain in the worktree`
                )
              )
            }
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
