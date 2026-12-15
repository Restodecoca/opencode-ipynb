import { pathToFileURL } from "node:url"
import type { PluginOptions } from "./plugin-options.js"
import { probePythonPath } from "./plugin-options.js"
import { buildNotebookVirtualDocument, type NotebookVirtualDocument } from "./lsp.js"
import { makeNotebookFileService, makePathService } from "./services/index.js"
import { realpathOrUndefined } from "./utils/realpath.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"
import { runToolEffect } from "./tool.js"

export interface LoadDocumentContext {
  readonly directory: string
  readonly worktree: string
  readonly allowOutsideWorktree?: boolean
  readonly options: PluginOptions
  readonly resolvePython?: boolean
  readonly assertReadPermission?: (canonicalPath: string) => Promise<void>
  readonly scope?: object | undefined
  readonly warningSink?: WarningSink | undefined
}

export const loadNotebookDocument = async (
  context: LoadDocumentContext,
  filePath: string
): Promise<NotebookVirtualDocument> => {
  const paths = makePathService({
    directory: context.directory,
    worktree: context.worktree,
    platform: process.platform,
    allowOutsideWorktree: context.allowOutsideWorktree === true
  })
  const absolute = await runToolEffect(paths.resolve(filePath))
  await runToolEffect(paths.ensureInsideWorktree(absolute))
  const canonical =
    (await realpathOrUndefined(absolute, {
      warningSink: context.warningSink,
      context: `resolving the notebook path ${absolute}`
    })) ?? absolute
  await context.assertReadPermission?.(canonical)
  const notebook = await runToolEffect(
    makeNotebookFileService({
      ...(context.allowOutsideWorktree === true
        ? {}
        : { worktree: context.worktree }),
      ...(context.scope === undefined ? {} : { scope: context.scope }),
      ...(context.warningSink === undefined
        ? {}
        : { warningSink: context.warningSink })
    }).read(canonical)
  )
  const notebookUri = pathToFileURL(canonical).href
  let pythonPath: string | undefined
  if (context.resolvePython !== false) {
    const pythonProbe = probePythonPath(context.options)
    if (pythonProbe.ok) {
      pythonPath = pythonProbe.path
    } else {
      context.warningSink?.add(
        warningFrom(
          "python-probe",
          pythonProbe.error,
          `resolving pythonPath for ${canonical}`
        )
      )
    }
  }
  return buildNotebookVirtualDocument(notebook, {
    filePath: canonical,
    notebookUri,
    cellUri: (cellIndex) => `${notebookUri}#cell=${cellIndex}`,
    ...(pythonPath === undefined ? {} : { pythonPath })
  })
}
