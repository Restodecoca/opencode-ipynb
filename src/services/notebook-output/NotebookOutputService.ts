import { Effect } from "effect"
import type {
  CellIndexOutOfBoundsError,
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError,
  PermissionDeniedError
} from "../../domain/errors.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import type { PatchFailureReason, WriteMode } from "../../utils/json.js"
import { makeListOutputs } from "./notebook-output-list.js"
import { makeReadOutputs } from "./notebook-output-read.js"
import { makeClearOutputs } from "./notebook-output-clear.js"

export type OutputOperation = "list" | "read" | "read_error" | "clear_cell" | "clear_all"

export interface OutputListEntry {
  readonly cellIndex: number
  readonly cellType: "code" | "markdown" | "raw"
  readonly outputCount: number
  readonly hasError: boolean
  readonly hasImage: boolean
  readonly totalBytes: number
}

export interface ListOutputsResult {
  readonly displayPath: string
  readonly entries: ReadonlyArray<OutputListEntry>
  readonly total: number
  readonly offset?: number | undefined
  readonly limit?: number | undefined
}

export interface OutputReadRequest {
  readonly cellIndex: number
  readonly includeImages: boolean
  readonly maxOutputChars: number
}

export interface OutputReadResult {
  readonly displayPath: string
  readonly cellIndex: number
  readonly rendered: string
  readonly outputCount: number
}

export interface OutputErrorResult {
  readonly displayPath: string
  readonly cellIndex: number
  readonly hasError: boolean
  readonly rendered: string
}

export interface ClearOutputsResult {
  readonly displayPath: string
  readonly absPath: string
  readonly clearedCells: number
  readonly removedOutputs: number
  readonly removedExecutionCounts: number
  readonly writeMode: WriteMode | undefined
  readonly writeModeReason?: PatchFailureReason | undefined
}

export interface NotebookOutputServiceShape {
  readonly listOutputs: (
    filePath: string,
    offset?: number | undefined,
    limit?: number | undefined
  ) => Effect.Effect<
    ListOutputsResult,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | PathOutsideWorktreeError
  >
  readonly readOutputs: (
    filePath: string,
    request: OutputReadRequest
  ) => Effect.Effect<
    OutputReadResult,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | CellIndexOutOfBoundsError
    | PathOutsideWorktreeError
  >
  readonly readError: (
    filePath: string,
    cellIndex: number,
    maxOutputChars?: number
  ) => Effect.Effect<
    OutputErrorResult,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | CellIndexOutOfBoundsError
    | PathOutsideWorktreeError
  >
  readonly clearCellOutputs: (
    filePath: string,
    cellIndex: number
  ) => Effect.Effect<
    ClearOutputsResult,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | CellIndexOutOfBoundsError
    | NotebookWriteError
    | PathOutsideWorktreeError
    | PermissionDeniedError
  >
  readonly clearAllOutputs: (
    filePath: string
  ) => Effect.Effect<
    ClearOutputsResult,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | NotebookWriteError
    | PathOutsideWorktreeError
    | PermissionDeniedError
  >
}

export type ClearCellOutputsError =
  | NotebookNotFoundError
  | NotebookParseError
  | NotebookValidationError
  | CellIndexOutOfBoundsError
  | NotebookWriteError
  | PathOutsideWorktreeError
  | PermissionDeniedError

export type ClearAllOutputsError =
  | NotebookNotFoundError
  | NotebookParseError
  | NotebookValidationError
  | NotebookWriteError
  | PathOutsideWorktreeError
  | PermissionDeniedError

const makeOutputImpl = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
): NotebookOutputServiceShape => ({
  listOutputs: makeListOutputs(pathSvc, fileSvc),
  ...makeReadOutputs(pathSvc, fileSvc),
  ...makeClearOutputs(pathSvc, fileSvc, permSvc)
})

export { makeOutputImpl }
