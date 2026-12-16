import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import { formatOutputs, type OutputFormatOptions } from "../../format/outputs.js"
import { DEFAULT_MAX_OUTPUT_CHARS, MAX_READ_RESPONSE_CHARS } from "../../utils/limits.js"
import type { CellRaw, CodeCellRaw } from "../../domain/cell.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { NotebookOutputServiceShape } from "./NotebookOutputService.js"

const baseOpts = (req: Partial<OutputFormatOptions>): OutputFormatOptions => ({
  includeImages: false,
  maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
  maxTracebackChars: 8_000,
  ...req
})

export const makeReadOutputs = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape
): Pick<NotebookOutputServiceShape, "readOutputs" | "readError"> => ({
  readOutputs: (filePath, request) =>
  Effect.gen(function* () {
    const abs = yield* pathSvc.resolve(filePath)
    yield* pathSvc.ensureInsideWorktree(abs)
    yield* pathSvc.ensureExists(abs)
    const notebook = yield* fileSvc.read(abs)
    const idx = request.cellIndex
    if (idx < 0 || idx >= notebook.cells.length) {
      return yield* new CellIndexOutOfBoundsError({
        message: `requested cell ${idx} but notebook has ${notebook.cells.length} cells`,
        filePath: abs,
        cellIndex: idx,
        total: notebook.cells.length
      })
    }
    const cell = notebook.cells[idx] as CellRaw
    if (cell.cell_type !== "code") {
      return {
        displayPath: pathSvc.toDisplay(abs),
        cellIndex: idx,
        rendered: "(cell is not a code cell, no outputs)",
        outputCount: 0
      }
    }
    const code = cell as CodeCellRaw
    const rendered = formatOutputs(
      code,
      baseOpts({
        includeImages: request.includeImages,
        maxOutputChars: Math.min(
          request.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
          MAX_READ_RESPONSE_CHARS
        ),
        hardCap:
          (request.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS) >
          MAX_READ_RESPONSE_CHARS
      })
    )
    return {
      displayPath: pathSvc.toDisplay(abs),
      cellIndex: idx,
      rendered,
      outputCount: code.outputs.length
    }
  }),
  readError: (filePath, cellIndex, maxOutputChars) =>
  Effect.gen(function* () {
    const abs = yield* pathSvc.resolve(filePath)
    yield* pathSvc.ensureInsideWorktree(abs)
    yield* pathSvc.ensureExists(abs)
    const notebook = yield* fileSvc.read(abs)
    if (cellIndex < 0 || cellIndex >= notebook.cells.length) {
      return yield* new CellIndexOutOfBoundsError({
        message: `requested cell ${cellIndex} but notebook has ${notebook.cells.length} cells`,
        filePath: abs,
        cellIndex,
        total: notebook.cells.length
      })
    }
    const cell = notebook.cells[cellIndex] as CellRaw
    if (cell.cell_type !== "code") {
      return {
        displayPath: pathSvc.toDisplay(abs),
        cellIndex,
        hasError: false,
        rendered: "(not a code cell)"
      }
    }
    const code = cell as CodeCellRaw
    const errors = code.outputs.filter((o) => o["output_type"] === "error")
    if (errors.length === 0) {
      return {
        displayPath: pathSvc.toDisplay(abs),
        cellIndex,
        hasError: false,
        rendered: "(no error in this cell)"
      }
    }
    const rendered = formatOutputs(
      { ...code, outputs: errors },
      baseOpts({
        maxOutputChars: Math.min(
          maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
          MAX_READ_RESPONSE_CHARS
        ),
        hardCap:
          (maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS) >
          MAX_READ_RESPONSE_CHARS
      })
    )
    return {
      displayPath: pathSvc.toDisplay(abs),
      cellIndex,
      hasError: true,
      rendered
    }
  }),
})
