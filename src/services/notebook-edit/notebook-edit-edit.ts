import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import { assertRevisionUnchanged, contentHash, pinRealPath } from "../revision.js"
import { cellSource, formatSourceLike, type NotebookRaw } from "../../domain/notebook.js"
import type { CellRaw, CodeCellRaw, MarkdownCellRaw, RawCellRaw } from "../../domain/cell.js"
import type { EditCellError, EditRequest, EditResult } from "./NotebookEditService.js"

  export const makeEditCell = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
) =>
  (
    filePath: string,
    request: EditRequest
  ): Effect.Effect<EditResult, EditCellError> =>
    Effect.gen(function* () {
      const abs = yield* pathSvc.resolve(filePath)
      yield* pathSvc.ensureInsideWorktree(abs)
      yield* pathSvc.ensureExists(abs)
      const pinned = yield* pinRealPath(abs)
      return yield* fileSvc
        .withFileLock(
          pinned,
          Effect.gen(function* () {
            const snapshot = yield* fileSvc.readWithText(pinned)
            const notebook = snapshot.notebook
            const revision = contentHash(snapshot.text)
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
            const oldSource = cellSource(cell)
            const newSource = request.source
            const newCellSource = formatSourceLike(cell.source, newSource)
            const displayPath = pathSvc.toDisplay(abs)
            const mode = request.clearOutputs ?? "auto"
            const sourceChanged = oldSource !== newSource
            const hadExecutionCount =
              cell.cell_type === "code" &&
              typeof (cell as CodeCellRaw).execution_count === "number"
            const clearedOutputs =
              cell.cell_type === "code" &&
              (mode === "always" || (mode === "auto" && sourceChanged)) &&
              ((cell as CodeCellRaw).outputs.length > 0 || hadExecutionCount)
            const changed = sourceChanged || clearedOutputs
            if (!changed) {
              return {
                displayPath,
                absPath: abs,
                cellIndex: idx,
                cellType: cell.cell_type,
                clearedOutputs: false,
                changed: false,
                sourceChanged: false,
                notebook,
                writeMode: undefined
              }
            }

            const lexicalPaths = yield* permSvc.aliases(abs)
            const pinnedPaths = yield* permSvc.aliases(pinned)
            const permissionPaths = [
              ...new Set([...lexicalPaths, ...pinnedPaths])
            ]
            yield* permSvc.ask({
              kind: "edit",
              action: "ipynb_edit",
              patterns: permissionPaths,
              always: permissionPaths,
              metadata: {
                filePath: abs,
                cellIndex: idx,
                cellType: cell.cell_type
              }
            })

            const newCell: CellRaw = (() => {
              if (cell.cell_type === "code") {
                const code = cell as CodeCellRaw
                if (clearedOutputs) {
                  return {
                    ...code,
                    source: newCellSource,
                    outputs: [],
                    ...(hadExecutionCount ? { execution_count: null } : {})
                  }
                }
                return { ...code, source: newCellSource }
              }
              if (cell.cell_type === "markdown") {
                const md = cell as MarkdownCellRaw
                return { ...md, source: newCellSource }
              }
              const raw = cell as RawCellRaw
              return { ...raw, source: newCellSource }
            })()

            const cells = notebook.cells.slice()
            cells[idx] = newCell
            const newNotebook: NotebookRaw = { ...notebook, cells }

            yield* assertRevisionUnchanged(fileSvc, pinned, revision)
            const write = yield* fileSvc.writeAtomic(pinned, newNotebook, {
              noFollowFinal: true,
              format: snapshot.format,
              previousText: snapshot.text,
trusted: true
            })

            return {
              displayPath,
              absPath: abs,
              cellIndex: idx,
              cellType: cell.cell_type,
              clearedOutputs,
              changed: true,
              sourceChanged,
              notebook: newNotebook,
              writeMode: write.mode,
              writeModeReason: write.reason
            }
          })
        )
    })
