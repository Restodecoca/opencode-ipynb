import * as path from "node:path"
import { promises as fsp } from "node:fs"
import type { ToolContext } from "../tool.js"
import { PermissionDeniedError } from "../domain/errors.js"
import {
  permissionAliases,
  recordPermissionAlias,
  resolveDeepReal
} from "../services/PermissionService.js"
import { recordReadIdentity } from "../utils/read-identity.js"
import { warningFrom } from "../utils/warnings.js"

const isMissingPath = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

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
  const identity = await fsp.stat(canonical).catch((error: unknown) => {
    if (!isMissingPath(error)) {
      context.warningSink?.add(
        warningFrom("permission-alias", error, `inspecting ${canonical}`)
      )
    }
    return undefined
  })
  const patterns = await permissionAliases(absolute, [
    context.directory,
    context.worktree
  ], { warningSink: context.warningSink, scope: context.pluginScope })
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
  recordPermissionAlias(
    canonical,
    filePath,
    context.directory,
    context.pluginScope
  )
  if (identity !== undefined) {
    recordReadIdentity(
      canonical,
      identity.dev,
      identity.ino,
      context.pluginScope
    )
  }
  return canonical
}
