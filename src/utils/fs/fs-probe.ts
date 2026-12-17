import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs"
import { errorCode, isMissingPathError, isPermissionError } from "./fs-errors.js"

const probeErrorCodes = new Set(["ELOOP", "ENAMETOOLONG", "EINVAL", "EIO"])

export const isRegularFile = (candidate: string): boolean => {
  try {
    return statSync(candidate).isFile()
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

export const isExecutableFile = (
  candidate: string,
  platform: NodeJS.Platform = process.platform
): boolean => {
  try {
    if (!statSync(candidate).isFile()) return false
    if (platform !== "win32") accessSync(candidate, fsConstants.X_OK)
    return true
  } catch (error) {
    if (
      isMissingPathError(error) ||
      isPermissionError(error) ||
      probeErrorCodes.has(errorCode(error) ?? "")
    ) {
      return false
    }
    throw error
  }
}

export const realpathSyncOrUndefined = (target: string): string | undefined => {
  try {
    return realpathSync.native(target)
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
}
