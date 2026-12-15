import { Effect, Semaphore } from "effect"
import * as path from "node:path"
import { detectNotebookFormat } from "../utils/json.js"
import { realpathWithRetry } from "../utils/realpath.js"
import { makeNotebookReadText, reportLockFailure } from "./notebook-file-read.js"
import { makeNotebookWriteOperations } from "./notebook-file-write.js"
import type {
  NotebookFileServiceOptions,
  NotebookFileServiceShape
} from "./notebook-file-types.js"

export type { WriteMode } from "../utils/json.js"
export type {
  NotebookFileServiceOptions,
  NotebookFileServiceShape,
  WriteOutcome
} from "./notebook-file-types.js"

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
