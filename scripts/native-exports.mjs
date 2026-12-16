export const NATIVE_ADDON_EXPORTS = [
  "openDir",
  "openDirAt",
  "openTemp",
  "openExistingAt",
  "closeHandle",
  "writeAll",
  "readAll",
  "fsyncFd",
  "fchmodFd",
  "fstatFd",
  "statAt",
  "renameAt",
  "unlinkAt",
  "removeDirAt",
  "listDir",
  "dirPath",
  "createJobObject",
  "openJobObject",
  "assignProcessToJobObject",
  "terminateJobObject",
  "closeJobObject"
]

export const verifyNativeAddonExports = (addon) => {
  const failures = []
  for (const name of NATIVE_ADDON_EXPORTS) {
    if (typeof addon[name] !== "function") {
      failures.push(`loaded addon is missing ${name}`)
    }
  }
  return failures
}
