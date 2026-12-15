import type { Effect } from "effect"
import type { NotebookRaw } from "../domain/notebook.js"
import type {
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError
} from "../domain/errors.js"
import type { NotebookFormat, PatchFailureReason, WriteMode } from "../utils/json.js"
import type { WarningSink } from "../utils/warnings.js"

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

