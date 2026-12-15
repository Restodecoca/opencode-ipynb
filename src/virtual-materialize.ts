import { promises as fsp } from "node:fs"
import * as path from "node:path"
import type { NotebookVirtualDocument } from "./lsp.js"
import { sanitizeNotebookText } from "./notebook-diagnostics.js"
import { isMissingPathError } from "./utils/fs-errors.js"
import { pathInside } from "./utils/paths.js"
import {
  type Warning,
  makeWarningSink,
  warningFrom
} from "./utils/warnings.js"
import {
  defaultSidecarScope,
  materializedPath,
  type MaterializeOptions,
  type MaterializedDocument
} from "./virtual-materialize-sidecar.js"
import { ownerIdentityFor, leaseFileForToken } from "./virtual-materialize-lease.js"
import { writeSidecar } from "./virtual-materialize-write.js"

export { cleanupVirtualDocuments } from "./virtual-materialize-cleanup.js"
export { materializedPath } from "./virtual-materialize-sidecar.js"
export type {
  CleanupOptions,
  MaterializedCell,
  MaterializedDocument,
  MaterializeOptions
} from "./virtual-materialize-sidecar.js"

export const materializeVirtualDocument = async (
  document: NotebookVirtualDocument,
  worktree: string,
  options?: MaterializeOptions
): Promise<MaterializedDocument> => {
  const sink = makeWarningSink()
  const forward = (): ReadonlyArray<Warning> => {
    const warnings = sink.drain()
    for (const warning of warnings) options?.warningSink?.add(warning)
    return warnings
  }
  try {
    const text = sanitizeNotebookText(document)
    const file = await writeSidecar(
      worktree,
      document.filePath,
      text,
      sink,
      options?.scope ?? defaultSidecarScope
    )
    const warnings = forward()
    return {
      path: file,
      text,
      cells: document.cells.map((cell) => ({
        cellIndex: cell.cellIndex,
        cellType: cell.cellType,
        startLine: cell.startLine + 1,
        endLine: Math.max(cell.startLine + 1, cell.endLine)
      })),
      ...(warnings.length === 0 ? {} : { warnings })
    }
  } catch (error) {
    forward()
    throw error
  }
}

export const sidecarLeasePath = async (
  worktree: string,
  options?: MaterializeOptions
): Promise<string | undefined> => {
  const rootReal = await fsp.realpath(worktree).catch((error: unknown) => {
    options?.warningSink?.add(
      warningFrom("sidecar-cleanup", error, `resolving ${worktree}`)
    )
    return undefined
  })
  if (rootReal === undefined) return undefined
  const identity = await ownerIdentityFor(
    options?.scope ?? defaultSidecarScope,
    options?.warningSink
  )
  return leaseFileForToken(rootReal, identity.token)
}

export const refreshMaterializedDocument = async (
  document: NotebookVirtualDocument,
  worktree: string,
  options?: MaterializeOptions
): Promise<boolean> => {
  const existing = await fsp
    .lstat(materializedPath(document.filePath, worktree))
    .catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        options?.warningSink?.add(
          warningFrom(
            "sidecar-cleanup",
            error,
            `inspecting ${materializedPath(document.filePath, worktree)}`
          )
        )
      }
      return undefined
    })
  if (existing === undefined) return false
  await writeSidecar(
    worktree,
    document.filePath,
    sanitizeNotebookText(document),
    options?.warningSink,
    options?.scope ?? defaultSidecarScope
  )
  return true
}

export const hasMaterializedDocument = async (
  worktree: string,
  filePath: string,
  options?: MaterializeOptions
): Promise<boolean> => {
  const sink = options?.warningSink
  const rootReal = await fsp.realpath(worktree).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${worktree}`))
    }
    return undefined
  })
  if (rootReal === undefined) return false
  let target: string
  try {
    target = materializedPath(filePath, worktree)
  } catch (error) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        error,
        `resolving the sidecar path for ${filePath}`
      )
    )
    return false
  }
  const targetDirReal = await fsp
    .realpath(path.dirname(target))
    .catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            error,
            `resolving ${path.dirname(target)}`
          )
        )
      }
      return undefined
    })
  if (targetDirReal === undefined || !pathInside(rootReal, targetDirReal)) return false
  const stat = await fsp.lstat(target).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${target}`))
    }
    return undefined
  })
  return stat !== undefined && !stat.isDirectory()
}
