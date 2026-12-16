import { Effect } from "effect"
import { createHash } from "node:crypto"
import { NotebookValidationError } from "../../domain/errors.js"
import type { CellRaw } from "../../domain/cell.js"
import type { RunResponse } from "../../domain/execution.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import { mergeExecutedOutputs, notebookTextShape } from "./execution-shapes.js"
import type {
  CellValueShapes,
  TextShape
} from "./execution-shapes.js"
import type { ExecutionRequest } from "./NotebookExecutionService.js"

export const persistExecutionOutputs = (params: {
  readonly fileSvc: NotebookFileServiceShape
  readonly kernelPath: string
  readonly abs: string
  readonly request: ExecutionRequest
  readonly response: RunResponse
  readonly beforeHash: string | undefined
  readonly beforeShapes: ReadonlyMap<number, TextShape> | undefined
  readonly beforeValueShapes: ReadonlyMap<number, CellValueShapes> | undefined
}) =>
  Effect.gen(function* () {
    let wrote = false
    let writeMode: "patched" | "fallback" | undefined
    let writeModeReason:
      | "parse-failed"
      | "patch-threw"
      | "overlapping-edits"
      | "not-representable"
      | "verification-failed"
      | "too-deep"
      | undefined
    if (params.request.save) {
      if (
        params.response.outputs.some(
          (output) => output.rawOutputsOmitted === true
        )
      ) {
        return yield* new NotebookValidationError({
          message:
            "cell outputs exceed the raw-output save limit; outputs were not saved",
          filePath: params.abs,
          issues: [
            "reduce the output size or run with save=false to keep raw outputs bounded"
          ]
        })
      }
      yield* params.fileSvc.withFileLock(
        params.kernelPath,
        Effect.gen(function* () {
          const snapshot = yield* params.fileSvc.readWithText(params.kernelPath)
          const notebook = snapshot.notebook
          if (notebook.cells.length > 0) {
            const notebookShape = notebookTextShape(notebook)
            const cellsByIndex = yield* mergeExecutedOutputs(
              params.abs,
              notebook.cells as ReadonlyArray<CellRaw>,
              params.response.executedCells,
              params.response.outputs,
              {
                fallback: notebookShape,
                beforeShapes: params.beforeShapes,
                beforeValueShapes: params.beforeValueShapes
              }
            )
            if (cellsByIndex.size > 0) {
              if (
                params.beforeHash !== undefined &&
                createHash("sha256")
                  .update(snapshot.text)
                  .digest("hex") !== params.beforeHash
              ) {
                return yield* new NotebookValidationError({
                  message:
                    "notebook changed while executing; outputs were not saved",
                  filePath: params.abs,
                  issues: [
                    "re-run ipynb_run on the current notebook revision"
                  ]
                })
              }
              const newCells = notebook.cells.map(
                (cell, index) => cellsByIndex.get(index) ?? cell
              )
              const newNotebook: NotebookRaw = {
                ...notebook,
                cells: newCells
              }
              const write = yield* params.fileSvc.writeAtomic(
                params.kernelPath,
                newNotebook,
                {
                  noFollowFinal: true,
                  format: snapshot.format,
                  previousText: snapshot.text,
                  trusted: true
                }
              )
              wrote = true
              writeMode = write.mode
              writeModeReason = write.reason
            }
          }
        })
      )
    }
    return { wrote, writeMode, writeModeReason }
  })
