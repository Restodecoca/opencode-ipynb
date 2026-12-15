import { Effect, Semaphore } from "effect"
import { randomUUID } from "node:crypto"
import { constants as fsConstants, promises as fsp, type Stats } from "node:fs"
import * as path from "node:path"
import { openStableDir } from "../utils/stable-dir.js"
import {
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../domain/errors.js"
import { NotebookSchema, applyNotebookDefaults, type NotebookRaw } from "../domain/notebook.js"
import { MAX_JSON_DEPTH, type PatchFailureReason, type WriteMode } from "../utils/json.js"
import { jsonEqual } from "../utils/json-patch.js"
import { pathInside } from "../utils/paths.js"
import { realpathOrUndefined, realpathWithRetry } from "../utils/realpath.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"

export type { WriteMode }

export interface WriteOutcome {
  readonly mode: WriteMode
  readonly reason?: PatchFailureReason | undefined
}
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
import { consumeReadIdentity } from "../utils/read-identity.js"

export interface NotebookFileServiceOptions {
  readonly worktree?: string
  readonly warningSink?: WarningSink | undefined
  readonly signal?: AbortSignal | undefined
  readonly scope?: object | undefined
}

const locateTemp = async (
  known: string,
  base: string,
  sink: WarningSink | undefined,
  allowedRoot?: string
): Promise<string | undefined> => {
  const allowed = (candidate: string): boolean =>
    allowedRoot === undefined || pathInside(allowedRoot, candidate)
  const exists = (candidate: string): Promise<boolean> =>
    allowed(candidate)
      ? fsp.stat(candidate).then(
          (stat) => stat.isFile(),
          () => false
        )
      : Promise.resolve(false)
  if (await exists(known)) return known
  const parent = path.dirname(known)
  const grandParent = path.dirname(parent)
  const candidates = [path.join(grandParent, base)].filter(allowed)
  const siblings = await fsp.readdir(grandParent, { withFileTypes: true }).catch((error: unknown) => {
    sink?.add(
      warningFrom(
        "temp-unlink",
        error,
        `could not list ${grandParent} while looking for ${base}`
      )
    )
    return []
  })
  for (const entry of siblings) {
    if (entry.isDirectory()) {
      const candidate = path.join(grandParent, entry.name, base)
      if (allowed(candidate)) candidates.push(candidate)
    }
  }
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  return undefined
}

const isMissingPath = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

const reportLockFailure = (
  sink: WarningSink | undefined,
  context: string,
  error: unknown
): void => {
  if (!isMissingPath(error)) sink?.add(warningFrom("lock", error, context))
}

const probeRealpath = async (
  sink: WarningSink | undefined,
  target: string
): Promise<string | undefined> => {
  try {
    return await realpathWithRetry(target)
  } catch (error) {
    if (!isMissingPath(error)) {
      sink?.add(warningFrom("path-resolution", error, `resolving ${target}`))
    }
    return undefined
  }
}

const probeStat = async (
  sink: WarningSink | undefined,
  target: string
): Promise<Stats | undefined> => {
  try {
    return await fsp.stat(target)
  } catch (error) {
    if (!isMissingPath(error)) {
      sink?.add(warningFrom("path-resolution", error, `inspecting ${target}`))
    }
    return undefined
  }
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

type BoundedRead =
  | { readonly kind: "read"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "parse" }
  | { readonly kind: "unreadable"; readonly detail: string }

const readHandleBounded = async (
  handle: Awaited<ReturnType<typeof fsp.open>>,
  size: number,
  filePath: string
): Promise<Buffer> => {
  const capacity = Math.min(MAX_NOTEBOOK_BYTES, Math.max(0, size)) + 1
  const buffer = Buffer.alloc(capacity)
  let total = 0
  while (total < capacity) {
    const { bytesRead } = await handle.read(buffer, total, capacity - total, total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  if (total > MAX_NOTEBOOK_BYTES) {
    throw new NotebookValidationError({
      message: `notebook exceeds the ${MAX_NOTEBOOK_BYTES} byte read limit`,
      filePath,
      issues: ["the file grew after its size was checked"]
    })
  }
  if (total > size) {
    throw new NotebookValidationError({
      message: "the notebook changed while it was being read",
      filePath,
      issues: ["the file grew after its size was checked"]
    })
  }
  if (total < size) {
    throw new NotebookValidationError({
      message: "the notebook changed while it was being read",
      filePath,
      issues: ["the file shrank after its size was checked"]
    })
  }
  return buffer.subarray(0, total)
}

const readTextBounded = async (filePath: string, sink?: WarningSink): Promise<BoundedRead> => {
  const nonBlock =
    process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK
  let handle: Awaited<ReturnType<typeof fsp.open>>
  try {
    handle = await fsp.open(filePath, fsConstants.O_RDONLY | nonBlock)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" }
    return {
      kind: "unreadable",
      detail: code ?? (error instanceof Error ? error.message : String(error))
    }
  }
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) {
      return { kind: "unreadable", detail: "not a regular file" }
    }
    if (opened.nlink > 1) {
      return { kind: "unreadable", detail: "multiple hard links" }
    }
    if (opened.size > MAX_NOTEBOOK_BYTES) {
      return {
        kind: "unreadable",
        detail: `size=${opened.size} exceeds the ${MAX_NOTEBOOK_BYTES} byte limit`
      }
    }
    const bytes = await readHandleBounded(handle, opened.size, filePath)
    try {
      return { kind: "read", text: utf8Decoder.decode(bytes) }
    } catch {
      return { kind: "parse" }
    }
  } finally {
    await handle.close().catch((error: unknown) => {
      sink?.add(warningFrom("cleanup", error, `closing ${filePath}`))
    })
  }
}

export interface NotebookFileServiceShape {
  readonly read: (
    filePath: string
  ) => Effect.Effect<
    NotebookRaw,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | PathOutsideWorktreeError
  >
  readonly readText: (
    filePath: string
  ) => Effect.Effect<
    string,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | PathOutsideWorktreeError
  >
  readonly readWithText: (
    filePath: string
  ) => Effect.Effect<
    {
      readonly notebook: NotebookRaw
      readonly text: string
      readonly format: NotebookFormat
    },
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | PathOutsideWorktreeError
  >
  readonly writeAtomic: (
    filePath: string,
    notebook: NotebookRaw,
    options?: {
      readonly noFollowFinal?: boolean
      readonly format?: NotebookFormat
      readonly previousText?: string
      readonly trusted?: boolean
    }
  ) => Effect.Effect<
    WriteOutcome,
    | NotebookParseError
    | NotebookValidationError
    | NotebookWriteError
    | PathOutsideWorktreeError
  >
  readonly withFileLock: <A, E, R>(
    filePath: string,
    program: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
}

interface FileLock {
  readonly sem: Semaphore.Semaphore
  active: number
}

const locks = new Map<string, FileLock>()

const buildFileService = (
  options: NotebookFileServiceOptions = {}
): NotebookFileServiceShape => {
  const worktree = options.worktree
  const warningSink = options.warningSink
  const abortSignal = options.signal
  const scope = options.scope
  const assertNotAborted = (): void => {
    if (abortSignal?.aborted === true) {
      throw new NotebookValidationError({
        message: "the request was cancelled; nothing was changed",
        filePath: "",
        issues: ["the tool call was cancelled by the host"]
      })
    }
  }
  const resolveInside = async (filePath: string): Promise<string> => {
    if (worktree === undefined) return filePath
    const root =
      (await realpathOrUndefined(worktree, {
        warningSink,
        context: `resolving the worktree root ${worktree}`
      })) ?? worktree
    const real = await realpathWithRetry(filePath)
    if (!pathInside(root, real)) {
      throw new PathOutsideWorktreeError({
        message: "path resolves outside of the worktree (symlink)",
        filePath,
        worktree: root
      })
    }
    return real
  }

  const getOrCreateLock = (key: string): FileLock => {
    const existing = locks.get(key)
    if (existing) return existing
    const lock: FileLock = { sem: Semaphore.makeUnsafe(1), active: 0 }
    locks.set(key, lock)
    return lock
  }

  const readText = (
    filePath: string
  ): Effect.Effect<
    string,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | PathOutsideWorktreeError
  > =>
    Effect.tryPromise({
      try: async () => {
        try {
          const resolved = await resolveInside(filePath)
          const stat = await fsp.stat(resolved)
          if (!stat.isFile()) {
            throw new NotebookValidationError({
              message: "notebook path is not a regular file",
              filePath,
              issues: ["not a regular file"]
            })
          }
          if (stat.size > MAX_NOTEBOOK_BYTES) {
            throw new NotebookValidationError({
              message: `notebook exceeds the ${MAX_NOTEBOOK_BYTES} byte read limit`,
              filePath,
              issues: [`size=${stat.size}`]
            })
          }
          const noFollow =
            process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW
          const nonBlock =
            process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK
          const root =
            worktree === undefined
              ? undefined
              : (await realpathOrUndefined(worktree, {
                  warningSink,
                  context: `resolving the worktree root ${worktree}`
                })) ?? worktree
          const target =
            worktree === undefined
              ? (await realpathOrUndefined(resolved, {
                  warningSink,
                  context: `resolving the notebook path ${resolved}`
                })) ?? resolved
              : resolved
          if (root !== undefined && !pathInside(root, target)) {
            throw new PathOutsideWorktreeError({
              message: "path resolves outside of the worktree (symlink swap)",
              filePath,
              worktree: root
            })
          }
          const handle = await fsp.open(
            target,
            fsConstants.O_RDONLY | noFollow | nonBlock
          )
          try {
            const opened = await handle.stat()
            if (!opened.isFile()) {
              throw new NotebookValidationError({
                message: "notebook path is not a regular file",
                filePath,
                issues: ["not a regular file"]
              })
            }
            if (opened.nlink > 1) {
              throw new NotebookValidationError({
                message: "notebook has multiple hard links",
                filePath,
                issues: [
                  "refusing to read an inode reachable from more than one path"
                ]
              })
            }
            if (opened.size > MAX_NOTEBOOK_BYTES) {
              throw new NotebookValidationError({
                message: `notebook exceeds the ${MAX_NOTEBOOK_BYTES} byte read limit`,
                filePath,
                issues: [`size=${opened.size}`]
              })
            }
            const openedReal = await realpathWithRetry(target)
            if (root !== undefined && !pathInside(root, openedReal)) {
              throw new PathOutsideWorktreeError({
                message: "path resolves outside of the worktree after opening (symlink swap)",
                filePath,
                worktree: root
              })
            }
            const expectedIdentity =
              consumeReadIdentity(target, scope) ??
              consumeReadIdentity(openedReal, scope)
            if (
              expectedIdentity !== undefined &&
              opened.dev !== 0 &&
              opened.ino !== 0 &&
              (opened.dev !== expectedIdentity.dev ||
                opened.ino !== expectedIdentity.ino)
            ) {
              throw new NotebookValidationError({
                message: "notebook changed after the read was approved",
                filePath,
                issues: [
                  "the approved path now resolves to a different file; re-read it and retry"
                ]
              })
            }
            const current = await fsp.stat(openedReal)
            const identityAvailable =
              opened.dev !== 0 &&
              opened.ino !== 0 &&
              current.dev !== 0 &&
              current.ino !== 0
            if (
              identityAvailable &&
              (current.dev !== opened.dev || current.ino !== opened.ino)
            ) {
              throw new NotebookValidationError({
                message: "notebook changed while it was being opened",
                filePath,
                issues: ["the opened file no longer matches the resolved path"]
              })
            }
            const bytes = await readHandleBounded(handle, opened.size, filePath)
            if (!identityAvailable && root !== undefined) {
              if (process.platform === "linux") {
                const handlePath = await fsp
                  .readlink(`/proc/self/fd/${handle.fd}`)
                  .catch((error: unknown) => {
                    warningSink?.add(
                      warningFrom(
                        "cleanup",
                        error,
                        `resolving /proc/self/fd/${handle.fd}`
                      )
                    )
                    return undefined
                  })
                if (handlePath === undefined || !pathInside(root, handlePath)) {
                  throw new NotebookValidationError({
                    message: "notebook changed while it was being opened",
                    filePath,
                    issues: [
                      "the opened handle no longer resolves inside the worktree"
                    ]
                  })
                }
              } else if (process.platform === "darwin") {
                throw new NotebookValidationError({
                  message: "the notebook identity could not be verified",
                  filePath,
                  issues: [
                    "the filesystem reports no stable device/inode identity; refusing to read"
                  ]
                })
              }
            }
            if (!identityAvailable && process.platform === "win32") {
              const verifyHandle = await fsp.open(
                openedReal,
                fsConstants.O_RDONLY | noFollow | nonBlock
              )
              try {
                const verified = await verifyHandle.stat()
                if (!verified.isFile() || verified.nlink > 1) {
                  throw new NotebookValidationError({
                    message: "notebook changed while it was being opened",
                    filePath,
                    issues: ["the resolved path is no longer the opened file"]
                  })
                }
                const verifiedBytes = await readHandleBounded(
                  verifyHandle,
                  verified.size,
                  filePath
                )
                if (!bytes.equals(verifiedBytes)) {
                  throw new NotebookValidationError({
                    message: "notebook changed while it was being opened",
                    filePath,
                    issues: ["the resolved path no longer has the opened content"]
                  })
                }
              } finally {
                await verifyHandle.close().catch((error: unknown) => {
                  warningSink?.add(
                    warningFrom("cleanup", error, `closing ${filePath}`)
                  )
                })
              }
            }
            try {
              return utf8Decoder.decode(bytes)
            } catch {
              throw new NotebookParseError({
                message: "the notebook is not valid UTF-8",
                filePath
              })
            }
          } finally {
            await handle.close().catch((error: unknown) => {
              warningSink?.add(
                warningFrom("cleanup", error, `closing ${filePath}`)
              )
            })
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === "ENOENT") {
            throw new NotebookNotFoundError({
              message: "file does not exist",
              filePath
            })
          }
          throw err
        }
      },
      catch: (err) =>
        err instanceof PathOutsideWorktreeError
          ? err
          : err instanceof NotebookNotFoundError
            ? err
            : err instanceof NotebookParseError
              ? err
              : err instanceof NotebookValidationError
                ? err
                : new NotebookValidationError({
                  message: `cannot read notebook: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                  filePath,
                  issues: [
                    (err as NodeJS.ErrnoException).code ??
                      "read failed"
                  ]
                })
    })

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
        } catch {
          verified = false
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
              if (!isMissingPath(error)) {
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
              await replaceFile(tmp, targetPath, warningSink)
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
                await replaceFile(moved, freshTarget, warningSink)
              } else {
                await replaceFile(tmp, target, warningSink)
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

  return {
    read: (filePath) =>
      Effect.gen(function* () {
        const text = yield* readText(filePath)
        return yield* parseAndValidate(text, filePath)
      }),
    readText,
    readWithText: (filePath) =>
      Effect.gen(function* () {
        const text = yield* readText(filePath)
        const notebook = yield* parseAndValidate(text, filePath)
        return { notebook, text, format: detectNotebookFormat(text) }
      }),
    writeAtomic,
    withFileLock: (filePath, program) =>
      Effect.gen(function* () {
        let lockFailureReported = false
        const reportLock = (context: string, error: unknown): void => {
          if (lockFailureReported) return
          lockFailureReported = true
          reportLockFailure(warningSink, context, error)
        }
        const key = yield* Effect.tryPromise({
          try: async () => {
            const real = await realpathWithRetry(filePath).catch((error: unknown) => {
              reportLock("resolving the lock key", error)
              return undefined
            })
            if (real !== undefined) return real
            const parent = await realpathWithRetry(path.dirname(filePath))
              .catch((error: unknown) => {
                reportLock("resolving the lock key parent", error)
                return path.dirname(filePath)
              })
            return path.join(parent, path.basename(filePath))
          },
          catch: (error) => {
            reportLock("resolving the lock key", error)
            return path.resolve(filePath)
          }
        }).pipe(
          Effect.orElseSucceed((error) => {
            reportLock("resolving the lock key", error)
            return path.resolve(filePath)
          })
        )
        const lock = getOrCreateLock(key)
        lock.active += 1
        return yield* lock.sem.withPermit(program).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lock.active -= 1
              if (lock.active === 0 && locks.get(key) === lock) {
                locks.delete(key)
              }
            })
          )
        )
      })
  }
}

export const makeNotebookFileService = buildFileService
