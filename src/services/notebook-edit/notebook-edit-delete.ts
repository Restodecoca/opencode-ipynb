import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import { assertRevisionUnchanged, contentHash, pinRealPath } from "../revision.js"
import { cellSource, type NotebookRaw } from "../../domain/notebook.js"
import type { CellRaw } from "../../domain/cell.js"
import { truncatePreview } from "../../utils/truncate.js"
import type { DeleteCellError, DeleteResult } from "./NotebookEditService.js"

  export const makeDeleteCell = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
) =>
  (
    filePath: string,
    cellIndex: number
  ): Effect.Effect<DeleteResult, DeleteCellError> =>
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
            const total = notebook.cells.length

            if (cellIndex < 0 || cellIndex >= total) {
              return yield* new CellIndexOutOfBoundsError({
                message: `requested cell ${cellIndex} but notebook has ${total} cells`,
                filePath: abs,
                cellIndex,
                total
              })
            }

            const cell = notebook.cells[cellIndex] as CellRaw
            const cellType = cell.cell_type
            const deletedPreview = truncatePreview(cellSource(cell), 80)

            const lexicalPaths = yield* permSvc.aliases(abs)
            const pinnedPaths = yield* permSvc.aliases(pinned)
            const permissionPaths = [
              ...new Set([...lexicalPaths, ...pinnedPaths])
            ]
            yield* permSvc.ask({
              kind: "edit",
              action: "ipynb_cell_delete",
              patterns: permissionPaths,
              always: permissionPaths,
              metadata: {
                filePath: abs,
                cellIndex,
                cellType,
                deletedPreview,
                totalCells: total - 1
              }
            })

            const cells = notebook.cells.slice()
            cells.splice(cellIndex, 1)
            const newNotebook: NotebookRaw = { ...notebook, cells }

            yield* assertRevisionUnchanged(fileSvc, pinned, revision)
            const write = yield* fileSvc.writeAtomic(pinned, newNotebook, {
              noFollowFinal: true,
              format: snapshot.format,
              previousText: snapshot.text,
trusted: true
            })

            const displayPath = pathSvc.toDisplay(abs)
            return {
              displayPath,
              absPath: abs,
              deletedIndex: cellIndex,
              deletedType: cellType,
              deletedPreview,
              totalCells: total - 1,
              writeMode: write.mode,
              writeModeReason: write.reason
            }
          })
        )
    })
