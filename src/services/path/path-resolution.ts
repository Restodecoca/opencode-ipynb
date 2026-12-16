import * as path from "node:path"
import { isMissingPathError } from "../../utils/fs/fs-errors.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"
import {
  absoluteDriveRoot,
  isAbsolutePath,
  makeRelative,
  normalizeSlashes,
  resolveAgainstBase,
  toForwardSlashes
} from "../../utils/paths.js"

export const pathNorm = (p: string, platform: NodeJS.Platform): string => {
  if (!p) {
    return p
  }
  const resolved = path.resolve(absoluteDriveRoot(p, platform))
  return platform === "win32" ? normalizeSlashes(resolved, platform) : resolved
}

export const isInsidePath = (
  base: string,
  abs: string,
  platform: NodeJS.Platform
): boolean => {
  const baseNorm = pathNorm(base, platform)
  const norm = pathNorm(abs, platform)
  if (norm === baseNorm) {
    return true
  }
  const rel = path.relative(baseNorm, norm)
  if (!rel) {
    return true
  }
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

export const resolvePathInput = (
  inputPath: string,
  directoryResolved: string,
  platform: NodeJS.Platform
): string => {
  if (!isAbsolutePath(inputPath)) {
    return resolveAgainstBase({
      inputPath,
      base: directoryResolved,
      platform
    })
  }
  return pathNorm(inputPath, platform)
}

export const relativePath = (
  absPath: string,
  worktreeResolved: string,
  platform: NodeJS.Platform
): string => {
  const norm = pathNorm(absPath, platform)
  return makeRelative(worktreeResolved, norm, {
    platform,
    relativeFn: (from, to) => path.relative(from, to)
  })
}

export const displayPath = (
  absPath: string,
  platform: NodeJS.Platform
): string => toForwardSlashes(pathNorm(absPath, platform))

export const makeWalkReporter = (
  sink?: WarningSink | undefined
): ((context: string, error: unknown) => void) => {
  let reported = false
  return (context, error) => {
    if (reported || isMissingPathError(error)) return
    reported = true
    sink?.add(warningFrom("path-resolution", error, context))
  }
}
