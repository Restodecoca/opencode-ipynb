import type { Effect } from "effect"
import type {
  CellIndexOutOfBoundsError,
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError,
  PermissionDeniedError
} from "../../domain/errors.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import type { PatchFailureReason } from "../../utils/json.js"
import type { WriteMode } from "../notebook-file/NotebookFileService.js"

export interface EditRequest {
  readonly cellIndex: number
  readonly source: string
  readonly clearOutputs?: "auto" | "always" | "never"
}

export interface EditResult {
  readonly displayPath: string
  readonly absPath: string
  readonly cellIndex: number
  readonly cellType: "code" | "markdown" | "raw"
  readonly clearedOutputs: boolean
  readonly changed: boolean
  readonly sourceChanged: boolean
  readonly notebook: NotebookRaw
  readonly writeMode: WriteMode | undefined
  readonly writeModeReason?: PatchFailureReason | undefined
}

export interface InsertResult {
  readonly displayPath: string
  readonly absPath: string
  readonly cellIndex: number
  readonly cellType: "code" | "markdown" | "raw"
  readonly totalCells: number
  readonly preview: string
  readonly writeMode: WriteMode
  readonly writeModeReason?: PatchFailureReason | undefined
}

export interface DeleteResult {
  readonly displayPath: string
  readonly absPath: string
  readonly deletedIndex: number
  readonly deletedType: "code" | "markdown" | "raw"
  readonly deletedPreview: string
  readonly totalCells: number
  readonly writeMode: WriteMode
  readonly writeModeReason?: PatchFailureReason | undefined
}

export interface MoveResult {
  readonly displayPath: string
  readonly absPath: string
  readonly fromIndex: number
  readonly toIndex: number
  readonly cellType: CellType
  readonly totalCells: number
  readonly writeMode: WriteMode | undefined
  readonly writeModeReason?: PatchFailureReason | undefined
}

export type CellType = "code" | "markdown" | "raw"

export type EditCellError =
  | NotebookNotFoundError
  | NotebookParseError
  | NotebookValidationError
  | CellIndexOutOfBoundsError
  | NotebookWriteError
  | PathOutsideWorktreeError
  | PermissionDeniedError

export type InsertCellError = EditCellError
export type DeleteCellError = EditCellError
export type MoveCellError = EditCellError

export interface NotebookEditServiceShape {
  readonly editCell: (
    filePath: string,
    request: EditRequest
  ) => Effect.Effect<EditResult, EditCellError>
  readonly insertCell: (
    filePath: string,
    cellType: CellType,
    source: string,
    index: number | undefined
  ) => Effect.Effect<InsertResult, InsertCellError>
  readonly deleteCell: (
    filePath: string,
    cellIndex: number
  ) => Effect.Effect<DeleteResult, DeleteCellError>
  readonly moveCell: (
    filePath: string,
    fromIndex: number,
    toIndex: number
  ) => Effect.Effect<MoveResult, MoveCellError>
}

export { makeEditImpl } from "./notebook-edit-impl.js"
