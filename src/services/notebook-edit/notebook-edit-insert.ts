import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import { assertRevisionUnchanged, contentHash, pinRealPath } from "../revision.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import type { CellRaw } from "../../domain/cell.js"
import { firstLine } from "../../utils/truncate.js"
import { buildNewCell } from "./notebook-edit-build.js"
import type { CellType, InsertCellError, InsertResult } from "./NotebookEditService.js"

  export const makeInsertCell = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
) =>
  (
    filePath: string,
    cellType: CellType,
    source: string,
    index: number | undefined
  ): Effect.Effect<InsertResult, InsertCellError> =>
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

            if (index !== undefined && index < 0) {
              return yield* new CellIndexOutOfBoundsError({
                message: `requested cell index ${index} but it must be non-negative`,
                filePath: abs,
                cellIndex: index,
                total
              })
            }

            const targetIdx = index === undefined || index >= total ? total : index
            const template = notebook.cells[0] as CellRaw | undefined
            const newCell = buildNewCell(
              cellType,
              source,
              notebook.nbformat_minor ?? 0,
              template?.source
            )
            const preview = firstLine(source).slice(0, 200)

            const lexicalPaths = yield* permSvc.aliases(abs)
            const pinnedPaths = yield* permSvc.aliases(pinned)
            const permissionPaths = [
              ...new Set([...lexicalPaths, ...pinnedPaths])
            ]
            yield* permSvc.ask({
              kind: "edit",
              action: "ipynb_cell_insert",
              patterns: permissionPaths,
              always: permissionPaths,
              metadata: {
                filePath: abs,
                cellType,
                requestedIndex: index,
                cellIndex: targetIdx,
                totalCells: total + 1,
                preview
              }
            })

            const cells = notebook.cells.slice()
            cells.splice(targetIdx, 0, newCell)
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
              cellIndex: targetIdx,
              cellType,
              totalCells: total + 1,
              preview,
              writeMode: write.mode,
              writeModeReason: write.reason
            }
          })
        )
    })
