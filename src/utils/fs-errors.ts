export const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code

export const isMissingPathError = (error: unknown): boolean => {
  const code = errorCode(error)
  return code === "ENOENT" || code === "ENOTDIR"
}

export const isPermissionError = (error: unknown): boolean => {
  const code = errorCode(error)
  return code === "EACCES" || code === "EPERM"
}

export const isProcessGoneError = (error: unknown): boolean =>
  errorCode(error) === "ESRCH"
