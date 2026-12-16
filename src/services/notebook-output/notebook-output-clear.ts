import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import { assertRevisionUnchanged, contentHash, pinRealPath } from "../revision.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { CellRaw, CodeCellRaw } from "../../domain/cell.js"
import type { NotebookOutputServiceShape } from "./NotebookOutputService.js"

export const makeClearOutputs = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
): Pick<NotebookOutputServiceShape, "clearCellOutputs" | "clearAllOutputs"> => ({
  clearCellOutputs: (filePath, cellIndex) =>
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
                absPath: abs,
                clearedCells: 0,
                removedOutputs: 0,
                removedExecutionCounts: 0,
                writeMode: undefined
              }
            }
            const code = cell as CodeCellRaw
            const removedOutputs = code.outputs.length
            const hadExecutionCount = typeof code.execution_count === "number"
            const removedExec = hadExecutionCount ? 1 : 0
            if (removedOutputs === 0 && removedExec === 0) {
              return {
                displayPath: pathSvc.toDisplay(abs),
                absPath: abs,
                clearedCells: 0,
                removedOutputs: 0,
                removedExecutionCounts: 0,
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
              action: "ipynb_outputs_clear_cell",
              patterns: permissionPaths,
              always: permissionPaths,
              metadata: {
                filePath: abs,
                cellIndex,
                removedOutputs,
                removedExecutionCounts: removedExec
              }
            })
            const newCell: CodeCellRaw = {
              ...code,
              outputs: [],
              ...(hadExecutionCount ? { execution_count: null } : {})
            }
            const cells = notebook.cells.slice()
            cells[cellIndex] = newCell
            const newNotebook = { ...notebook, cells }
            yield* assertRevisionUnchanged(fileSvc, pinned, revision)
            const write = yield* fileSvc.writeAtomic(pinned, newNotebook, {
              noFollowFinal: true,
              format: snapshot.format,
              previousText: snapshot.text,
trusted: true
            })
            return {
              displayPath: pathSvc.toDisplay(abs),
              absPath: abs,
              clearedCells: 1,
              removedOutputs,
              removedExecutionCounts: removedExec,
              writeMode: write.mode,
              writeModeReason: write.reason
            }
          })
        )
    }),
  clearAllOutputs: (filePath) =>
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
            let cleared = 0
            let removedOutputs = 0
            let removedExec = 0
            const cells = notebook.cells.map((cell) => {
              if (cell.cell_type !== "code") {
                return cell
              }
              const code = cell as CodeCellRaw
              const hasExecutionCount = typeof code.execution_count === "number"
              if (code.outputs.length === 0 && !hasExecutionCount) {
                return cell
              }
              cleared++
              removedOutputs += code.outputs.length
              if (hasExecutionCount) {
                removedExec++
              }
              return {
                ...code,
                outputs: [],
                ...(hasExecutionCount ? { execution_count: null } : {})
              }
            })
            if (cleared === 0) {
              return {
                displayPath: pathSvc.toDisplay(abs),
                absPath: abs,
                clearedCells: 0,
                removedOutputs: 0,
                removedExecutionCounts: 0,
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
              action: "ipynb_outputs_clear_all",
              patterns: permissionPaths,
              always: permissionPaths,
              metadata: {
                filePath: abs,
                cleared,
                removedOutputs,
                removedExecutionCounts: removedExec
              }
            })
            const newNotebook = { ...notebook, cells }
            yield* assertRevisionUnchanged(fileSvc, pinned, revision)
            const write = yield* fileSvc.writeAtomic(pinned, newNotebook, {
              noFollowFinal: true,
              format: snapshot.format,
              previousText: snapshot.text,
trusted: true
            })
            return {
              displayPath: pathSvc.toDisplay(abs),
              absPath: abs,
              clearedCells: cleared,
              removedOutputs,
              removedExecutionCounts: removedExec,
              writeMode: write.mode,
              writeModeReason: write.reason
            }
          })
        )
    })
})
