import { Effect } from "effect"
import { hasIpynbExtension } from "../../utils/paths.js"
import {
  NotebookNotFoundError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../../domain/errors.js"
import { type WarningSink } from "../../utils/warnings.js"
import { pathNorm, resolvePathInput, relativePath, displayPath } from "./path-resolution.js"
import { makePathConfinement } from "./path-confinement.js"
import { makeWriteFileSafe } from "./path-write.js"

export interface PathEnv {
  readonly directory: string
  readonly worktree: string
  readonly platform: NodeJS.Platform
  readonly allowOutsideWorktree?: boolean | undefined
}

export interface PathServiceOptions extends PathEnv {
  readonly warningSink?: WarningSink | undefined
  readonly signal?: AbortSignal | undefined
}

export interface PathServiceShape {
  readonly env: PathEnv
  readonly resolve: (inputPath: string) => Effect.Effect<string, never>
  readonly relative: (absPath: string) => Effect.Effect<string, never>
  readonly ensureInsideWorktree: (absPath: string) => Effect.Effect<void, PathOutsideWorktreeError>
  readonly ensureExists: (absPath: string) => Effect.Effect<void, NotebookNotFoundError>
  readonly writeFileSafe: (
    absPath: string,
    content: string,
    options?: {
      readonly noFollowFinal?: boolean
      readonly signal?: AbortSignal | undefined
    }
  ) => Effect.Effect<void, PathOutsideWorktreeError | NotebookWriteError | NotebookValidationError>
  readonly ensureIpynb: (
    absPath: string
  ) => Effect.Effect<{ absPath: string; warned: boolean }, never>
  readonly toDisplay: (absPath: string) => string
}

const buildPathService = (options: PathServiceOptions): PathServiceShape => {
  const env: PathEnv = {
    directory: options.directory,
    worktree: options.worktree,
    platform: options.platform,
    ...(options.allowOutsideWorktree === undefined
      ? {}
      : { allowOutsideWorktree: options.allowOutsideWorktree })
  }
  const sink = options.warningSink
  const worktreeResolved = pathNorm(env.worktree, env.platform)
  const directoryResolved = pathNorm(env.directory, env.platform)
  const allowOutside = env.allowOutsideWorktree === true
  const confinement = makePathConfinement({
    platform: env.platform,
    worktreeResolved,
    allowOutside,
    sink
  })
  const writeFileSafe = makeWriteFileSafe({
    worktreeResolved,
    allowOutside,
    sink,
    signal: options.signal,
    inside: confinement.inside,
    outsideError: confinement.outsideError
  })
  return {
    env,
    resolve: (inputPath) =>
      Effect.sync(() =>
        resolvePathInput(inputPath, directoryResolved, env.platform)
      ),
    relative: (absPath) =>
      Effect.sync(() => relativePath(absPath, worktreeResolved, env.platform)),
    ensureInsideWorktree: confinement.ensureInsideWorktree,
    ensureExists: confinement.ensureExists,
    writeFileSafe,
    ensureIpynb: (absPath) =>
      Effect.sync(() => {
        if (hasIpynbExtension(absPath)) {
          return { absPath, warned: false }
        }
        return { absPath, warned: true }
      }),
    toDisplay: (absPath) => displayPath(absPath, env.platform)
  }
}

export const makePathService = buildPathService
