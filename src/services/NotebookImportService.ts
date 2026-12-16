import { Effect } from "effect"
import {
  NotebookNotFoundError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError,
  PermissionDeniedError
} from "../domain/errors.js"
import type { NotebookFileServiceShape } from "./notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "./path/PathService.js"
import type { NotebookCreateServiceShape } from "./NotebookCreateService.js"
import { type PatchFailureReason, type WriteMode } from "../utils/json.js"
import { parsePercentNotebook } from "../format/notebook/index.js"
import { hasIpynbExtension } from "../utils/paths.js"

export type ImportFormat = "percent"

export interface ImportOptions {
  readonly outputPath: string
  readonly format?: ImportFormat | undefined
  readonly kernel?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly overwrite?: boolean | undefined
}

export interface ImportResult {
  readonly displayPath: string
  readonly absPath: string
  readonly sourceDisplayPath: string
  readonly sourcePath: string
  readonly format: ImportFormat
  readonly cellCount: number
  readonly cellCounts: Readonly<Record<"code" | "markdown" | "raw", number>>
  readonly kernel: string
  readonly hasCodeCells: boolean
  readonly overwritten: boolean
  readonly writeMode: WriteMode
  readonly writeModeReason?: PatchFailureReason | undefined
}

export interface NotebookImportServiceShape {
  readonly importNotebook: (
    filePath: string,
    options: ImportOptions
  ) => Effect.Effect<
    ImportResult,
    | NotebookNotFoundError
    | NotebookParseError
    | NotebookValidationError
    | NotebookWriteError
    | PathOutsideWorktreeError
    | PermissionDeniedError
  >
}

export const makeImportImpl = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  createSvc: NotebookCreateServiceShape
): NotebookImportServiceShape => ({
  importNotebook: (filePath, options) =>
    Effect.gen(function* () {
      const sourceAbs = yield* pathSvc.resolve(filePath)
      yield* pathSvc.ensureInsideWorktree(sourceAbs)
      yield* pathSvc.ensureExists(sourceAbs)
      if (hasIpynbExtension(sourceAbs)) {
        return yield* new NotebookValidationError({
          message: "import source must be a text file, not an .ipynb notebook",
          filePath: sourceAbs,
          issues: ["pass a Jupytext percent .py file as filePath"]
        })
      }
      if (!hasIpynbExtension(options.outputPath)) {
        return yield* new NotebookValidationError({
          message: "outputPath must end in .ipynb",
          filePath: options.outputPath,
          issues: ["choose an output path ending in .ipynb"]
        })
      }
      const text = yield* fileSvc.readText(sourceAbs)
      const parsed = yield* Effect.try({
        try: () => parsePercentNotebook(text),
        catch: (error) =>
          new NotebookValidationError({
            message: "the percent-format source could not be parsed",
            filePath: sourceAbs,
            issues: [error instanceof Error ? error.message : String(error)]
          })
      })
      const cells = parsed.map((cell) => ({
        cellType: cell.cell_type,
        source: cell.source,
        ...(cell.metadata === undefined ? {} : { metadata: cell.metadata })
      }))
      const created = yield* createSvc.create(options.outputPath, {
        cells,
        ...(options.kernel === undefined ? {} : { kernel: options.kernel }),
        ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
        ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
        action: "ipynb_import"
      })
      return {
        displayPath: created.displayPath,
        absPath: created.absPath,
        sourceDisplayPath: pathSvc.toDisplay(sourceAbs),
        sourcePath: sourceAbs,
        format: options.format ?? "percent",
        cellCount: created.cellCount,
        cellCounts: created.cellCounts,
        kernel: created.kernel,
        hasCodeCells: created.hasCodeCells,
        overwritten: created.overwritten,
        writeMode: created.writeMode,
        writeModeReason: created.writeModeReason
      }
    })
})
