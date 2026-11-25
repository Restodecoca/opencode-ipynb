import * as path from "node:path"
import type { ToolContext } from "../tool.js"
import { PermissionDeniedError } from "../domain/errors.js"
import {
  permissionAliases,
  recordPermissionAlias,
  resolveDeepReal
} from "../services/PermissionService.js"

export const assertReadPermission = async (
  context: ToolContext,
  filePath: string
): Promise<string> => {
  const absolute = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(context.directory, filePath)
  const canonical = await resolveDeepReal(absolute, {
    warningSink: context.warningSink
  })
  const patterns = await permissionAliases(absolute, [
    context.directory,
    context.worktree
  ], { warningSink: context.warningSink })
  try {
    await context.ask({
      permission: "read",
      patterns: [...patterns],
      always: [...patterns],
      metadata: { filePath: absolute, action: "ipynb_read" }
    })
  } catch (error) {
    throw new PermissionDeniedError({
      message: error instanceof Error ? error.message : String(error),
      action: "read",
      cause: error
    })
  }
  recordPermissionAlias(canonical, filePath, context.directory)
  return canonical
}
