import { Effect } from "effect"
import { promises as fsp } from "node:fs"
import {
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError,
  PermissionDeniedError
} from "../domain/errors.js"
import type { NotebookFileServiceShape, WriteMode } from "./notebook-file/NotebookFileService.js"
import type { PermissionServiceShape } from "./PermissionService.js"
import type { PathServiceShape } from "./path/PathService.js"
import { type PatchFailureReason } from "../utils/json.js"
import { isMissingPathError } from "../utils/fs/fs-errors.js"
import { hasIpynbExtension } from "../utils/paths.js"
import {
  buildNotebook,
  type CreateCellSpec
} from "../format/notebook/build.js"

export interface CreateOptions {
  readonly cells: ReadonlyArray<CreateCellSpec>
  readonly kernel?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly overwrite?: boolean | undefined
  readonly action?: string | undefined
}

export interface CreateResult {
  readonly displayPath: string
  readonly absPath: string
  readonly cellCount: number
  readonly cellCounts: Readonly<Record<"code" | "markdown" | "raw", number>>
  readonly kernel: string
  readonly hasCodeCells: boolean
  readonly overwritten: boolean
  readonly writeMode: WriteMode
  readonly writeModeReason?: PatchFailureReason | undefined
}

export interface NotebookCreateServiceShape {
  readonly create: (
    filePath: string,
    options: CreateOptions
  ) => Effect.Effect<
    CreateResult,
    | NotebookParseError
    | NotebookValidationError
    | NotebookWriteError
    | PathOutsideWorktreeError
    | PermissionDeniedError
  >
}

export const makeCreateImpl = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape
): NotebookCreateServiceShape => ({
  create: (filePath, options) =>
    Effect.gen(function* () {
      const abs = yield* pathSvc.resolve(filePath)
      yield* pathSvc.ensureInsideWorktree(abs)
      if (!hasIpynbExtension(abs)) {
        return yield* new NotebookValidationError({
          message: "filePath must end in .ipynb",
          filePath: abs,
          issues: ["choose a path ending in .ipynb"]
        })
      }
      const overwrite = options.overwrite === true
      const action = options.action ?? "ipynb_create"
      return yield* fileSvc.withFileLock(
        abs,
        Effect.gen(function* () {
          const existing = yield* Effect.tryPromise({
            try: async () => {
              try {
                return await fsp.lstat(abs)
              } catch (error) {
                if (isMissingPathError(error)) return undefined
                throw error
              }
            },
            catch: (error) =>
              new NotebookValidationError({
                message: "the notebook path could not be inspected",
                filePath: abs,
                issues: [error instanceof Error ? error.message : String(error)]
              })
          })
          if (existing?.isSymbolicLink()) {
            return yield* new NotebookValidationError({
              message: "refusing to create a notebook through a symbolic link",
              filePath: abs,
              issues: ["remove the symlink or choose a different path"]
            })
          }
          if (existing !== undefined && !overwrite) {
            return yield* new NotebookValidationError({
              message: "notebook already exists",
              filePath: abs,
              issues: ["set overwrite=true to replace the existing notebook"]
            })
          }
          if (existing?.isDirectory()) {
            return yield* new NotebookWriteError({
              message: `cannot overwrite a directory: ${abs}`,
              filePath: abs
            })
          }
          const built = yield* Effect.try({
            try: () =>
              buildNotebook({
                cells: options.cells,
                ...(options.kernel === undefined ? {} : { kernel: options.kernel }),
                ...(options.metadata === undefined ? {} : { metadata: options.metadata })
              }),
            catch: (error) =>
              new NotebookValidationError({
                message: "the new notebook could not be built",
                filePath: abs,
                issues: [error instanceof Error ? error.message : String(error)]
              })
          })
          const permissionPaths = yield* permSvc.aliases(abs)
          yield* permSvc.ask({
            kind: "edit",
            action,
            patterns: permissionPaths,
            always: permissionPaths,
            metadata: {
              filePath: abs,
              cellCount: built.notebook.cells.length,
              cellCounts: built.cellCounts,
              kernel: built.kernel,
              overwrite,
              overwritten: existing !== undefined
            }
          })
          const write = yield* fileSvc.writeAtomic(abs, built.notebook, {
            noFollowFinal: true,
            createOnly: !overwrite
          })
          return {
            displayPath: pathSvc.toDisplay(abs),
            absPath: abs,
            cellCount: built.notebook.cells.length,
            cellCounts: built.cellCounts,
            kernel: built.kernel,
            hasCodeCells: built.hasCodeCells,
            overwritten: existing !== undefined,
            writeMode: write.mode,
            writeModeReason: write.reason
          }
        })
      )
    })
})
