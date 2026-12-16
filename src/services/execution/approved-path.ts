import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { Effect } from "effect"
import { NotebookValidationError } from "../../domain/errors.js"
import {
  identitiesMatchForRead,
  type ReadIdentity
} from "../../utils/fs/read-identity.js"

export interface PathIdentitySnapshot {
  readonly identity: ReadIdentity
  readonly isFile: boolean
  readonly nlink: bigint
  readonly realPath: string
}

export const samePath = (left: string, right: string): boolean => {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b
}

export const readPathIdentity = (target: string, filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const stat = await fsp.stat(target, { bigint: true })
      const realPath = await fsp.realpath(target)
      const identity: ReadIdentity = { dev: stat.dev, ino: stat.ino }
      return {
        identity,
        isFile: stat.isFile(),
        nlink: stat.nlink,
        realPath
      } satisfies PathIdentitySnapshot
    },
    catch: (err) =>
      new NotebookValidationError({
        message: "failed to stat notebook",
        filePath,
        issues: [err instanceof Error ? err.message : String(err)]
      })
  })

export const assertApprovedPathUnchanged = (
  target: string,
  approved: PathIdentitySnapshot,
  filePath: string,
  message: string
) =>
  Effect.gen(function* () {
    const currentReal = yield* Effect.tryPromise({
      try: () => fsp.realpath(target),
      catch: (err) =>
        new NotebookValidationError({
          message: "failed to resolve notebook path",
          filePath,
          issues: [err instanceof Error ? err.message : String(err)]
        })
    })
    const current = yield* readPathIdentity(target, filePath)
    if (
      !current.isFile ||
      current.nlink > 1n ||
      !samePath(approved.realPath, currentReal) ||
      !identitiesMatchForRead(approved.identity, current.identity, true)
    ) {
      return yield* new NotebookValidationError({
        message,
        filePath,
        issues: [
          "the approved notebook path now resolves to a different file; re-read it and retry"
        ]
      })
    }
    return currentReal
  })
