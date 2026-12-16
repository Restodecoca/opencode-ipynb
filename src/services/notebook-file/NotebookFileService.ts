import { Effect, Semaphore } from "effect"
import * as path from "node:path"
import type { NotebookRaw } from "../../domain/notebook.js"
import type {
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../../domain/errors.js"
import { detectNotebookFormat } from "../../utils/json.js"
import type { NotebookFormat, PatchFailureReason, WriteMode } from "../../utils/json.js"
import type { WarningSink } from "../../utils/warnings.js"
import { realpathWithRetry } from "../../utils/fs/realpath.js"
import { makeNotebookReadText, reportLockFailure } from "./notebook-file-read.js"
import { makeNotebookWriteOperations } from "./notebook-file-write.js"

export type { WriteMode } from "../../utils/json.js"

export interface WriteOutcome {
  readonly mode: WriteMode
  readonly reason?: PatchFailureReason | undefined
}
export interface NotebookFileServiceOptions {
  readonly worktree?: string
  readonly warningSink?: WarningSink | undefined
  readonly signal?: AbortSignal | undefined
  readonly scope?: object | undefined
}

export interface NotebookFileServiceShape {
  readonly signal?: AbortSignal | undefined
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
      readonly createOnly?: boolean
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
  const getOrCreateLock = (key: string): FileLock => {
    const existing = locks.get(key)
    if (existing) return existing
    const lock: FileLock = { sem: Semaphore.makeUnsafe(1), active: 0 }
    locks.set(key, lock)
    return lock
  }

  const readText = makeNotebookReadText({ worktree, warningSink, scope })
  const { parseAndValidate, writeAtomic } = makeNotebookWriteOperations({
    worktree,
    warningSink,
    abortSignal
  })

  return {
    signal: abortSignal,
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
