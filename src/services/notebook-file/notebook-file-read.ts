import { constants as fsConstants, promises as fsp } from "node:fs"
import * as path from "node:path"
import { Effect } from "effect"
import {
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  PathOutsideWorktreeError
} from "../../domain/errors.js"
import { isMissingPathError } from "../../utils/fs/fs-errors.js"
import { MAX_NOTEBOOK_BYTES } from "../../utils/limits.js"
import { pathInside } from "../../utils/paths.js"
import { realpathOrUndefined, realpathWithRetry } from "../../utils/fs/realpath.js"
import {
  consumeReadIdentity,
  identitiesMatch,
  identitiesMatchForRead,
  identityIsUsable,
  type ReadIdentity
} from "../../utils/fs/read-identity.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"

export const reportLockFailure = (
  sink: WarningSink | undefined,
  context: string,
  error: unknown
): void => {
  if (!isMissingPathError(error)) sink?.add(warningFrom("lock", error, context))
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const samePath = (left: string, right: string): boolean => {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b
}

export type BoundedRead =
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

export interface PinnedReadSource {
  readonly stat: () => { readonly isFile: boolean; readonly nlink: number; readonly size: number } | undefined
  readonly read: (expectedSize: number) => Buffer | undefined
}

export const readTextFromPinnedSource = (
  source: PinnedReadSource
): BoundedRead => {
  let stat: { readonly isFile: boolean; readonly nlink: number; readonly size: number } | undefined
  try {
    stat = source.stat()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (isMissingPathError(error)) return { kind: "absent" }
    return {
      kind: "unreadable",
      detail: code ?? (error instanceof Error ? error.message : String(error))
    }
  }
  if (stat === undefined) return { kind: "absent" }
  if (!stat.isFile) return { kind: "unreadable", detail: "not a regular file" }
  if (stat.nlink > 1) return { kind: "unreadable", detail: "multiple hard links" }
  if (stat.size > MAX_NOTEBOOK_BYTES) {
    return {
      kind: "unreadable",
      detail: `size=${stat.size} exceeds the ${MAX_NOTEBOOK_BYTES} byte limit`
    }
  }
  let bytes: Buffer | undefined
  try {
    bytes = source.read(stat.size)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (isMissingPathError(error)) return { kind: "absent" }
    return {
      kind: "unreadable",
      detail: code ?? (error instanceof Error ? error.message : String(error))
    }
  }
  if (bytes === undefined) return { kind: "absent" }
  if (bytes.length !== stat.size) {
    return { kind: "unreadable", detail: "changed while it was being read" }
  }
  try {
    return { kind: "read", text: utf8Decoder.decode(bytes) }
  } catch {
    return { kind: "parse" }
  }
}

export const readTextBounded = async (filePath: string, sink?: WarningSink): Promise<BoundedRead> => {
  const nonBlock =
    process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK
  let handle: Awaited<ReturnType<typeof fsp.open>>
  try {
    handle = await fsp.open(filePath, fsConstants.O_RDONLY | nonBlock)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (isMissingPathError(error)) return { kind: "absent" }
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


export const makeNotebookReadText = (options: {
  readonly worktree?: string | undefined
  readonly warningSink?: WarningSink | undefined
  readonly scope?: object | undefined
}) => {
  const worktree = options.worktree
  const warningSink = options.warningSink
  const scope = options.scope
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
            const openedBig = await handle.stat({ bigint: true })
            const openedHasBig =
              typeof openedBig.dev === "bigint" && typeof openedBig.ino === "bigint"
            const openedIdentity: ReadIdentity = openedHasBig
              ? { dev: openedBig.dev, ino: openedBig.ino }
              : { dev: opened.dev, ino: opened.ino }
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
              consumeReadIdentity(filePath, scope) ??
              consumeReadIdentity(openedReal, scope) ??
              consumeReadIdentity(target, scope)
            const sameApprovedPath =
              samePath(filePath, target) || samePath(filePath, openedReal)
            if (
              expectedIdentity !== undefined &&
              !identitiesMatchForRead(
                expectedIdentity,
                openedIdentity,
                sameApprovedPath
              )
            ) {
              throw new NotebookValidationError({
                message: "notebook changed after the read was approved",
                filePath,
                issues: [
                  "the approved path now resolves to a different file; re-read it and retry"
                ]
              })
            }
            const currentBig = await fsp.stat(openedReal, { bigint: true })
            const currentIdentity: ReadIdentity = openedHasBig
              ? { dev: currentBig.dev, ino: currentBig.ino }
              : { dev: opened.dev, ino: opened.ino }
            const identityAvailable =
              identityIsUsable(openedIdentity) &&
              identityIsUsable(currentIdentity)
            if (
              identityAvailable &&
              openedHasBig &&
              !identitiesMatch(openedIdentity, currentIdentity)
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

  return readText
}
