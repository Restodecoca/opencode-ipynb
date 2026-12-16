import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import { assertRevisionUnchanged, contentHash, pinRealPath } from "../revision.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import type { CellRaw } from "../../domain/cell.js"
import type { MoveCellError, MoveResult } from "./NotebookEditService.js"

  export const makeMoveCell = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
) =>
  (
    filePath: string,
    fromIndex: number,
    toIndex: number
  ): Effect.Effect<MoveResult, MoveCellError> =>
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

            if (fromIndex < 0 || fromIndex >= total) {
              return yield* new CellIndexOutOfBoundsError({
                message: `requested fromIndex ${fromIndex} but notebook has ${total} cells`,
                filePath: abs,
                cellIndex: fromIndex,
                total
              })
            }

            if (toIndex < 0) {
              return yield* new CellIndexOutOfBoundsError({
                message: `requested toIndex ${toIndex} but it must be non-negative`,
                filePath: abs,
                cellIndex: toIndex,
                total
              })
            }

            const clampedTo = Math.min(toIndex, total - 1)
            const displayPath = pathSvc.toDisplay(abs)
            const cell = notebook.cells[fromIndex] as CellRaw
            const cellType = cell.cell_type

            if (fromIndex === clampedTo) {
              return {
                displayPath,
                absPath: abs,
                fromIndex,
                toIndex: clampedTo,
                cellType,
                totalCells: total,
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
              action: "ipynb_cell_move",
              patterns: permissionPaths,
              always: permissionPaths,
              metadata: {
                filePath: abs,
                fromIndex,
                toIndex: clampedTo,
                cellType,
                totalCells: total
              }
            })

            const cells = notebook.cells.slice()
            cells.splice(fromIndex, 1)
            cells.splice(clampedTo, 0, cell)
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
              fromIndex,
              toIndex: clampedTo,
              cellType,
              totalCells: total,
              writeMode: write.mode,
              writeModeReason: write.reason
            }
          })
        )
    })
