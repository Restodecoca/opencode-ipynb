import { promises as fsp } from "node:fs"
import { randomBytes } from "node:crypto"
import * as path from "node:path"
import { MAX_NOTEBOOK_BYTES } from "../limits.js"
import { nativeFileSystem, type NativeStat } from "./native-fs-addon.js"

export type { NativeFsAddon, NativeStat } from "./native-fs-addon.js"

const NATIVE_ERROR_CODES: Record<string, string> = {
  EEXIST: "EEXIST",
  ENOENT: "ENOENT",
  EACCES: "EACCES",
  EPERM: "EPERM",
  EINVAL: "EINVAL",
  ENOSYS: "ENOSYS",
  ELOOP: "ELOOP",
  EXDEV: "EXDEV",
  EISDIR: "EISDIR",
  ENOTDIR: "ENOTDIR",
  EIO: "EIO",
  ENOTEMPTY: "ENOTEMPTY"
}

const errorCode = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

export const isNativeErrorCode = (error: unknown, code: string): boolean =>
  errorCode(error) === code

export interface NativePinnedReader {
  readonly statExisting: () => NativeStat | undefined
  readonly readExisting: (expectedSize: number) => Buffer | undefined
}

export interface NativeWriteOptions {
  readonly rootPath: string
  readonly targetPath: string
  readonly content: string | Uint8Array
  readonly createOnly?: boolean | undefined
  readonly noFollowFinal?: boolean | undefined
  readonly mode?: number | undefined
  readonly verifyExisting?: ((stat: NativeStat) => void) | undefined
  readonly verifyPinnedDirectory?: ((pinnedDirectory: string) => void) | undefined
  readonly directoryMode?: number | undefined
  readonly beforeRename?: ((pinned: NativePinnedReader) => Promise<void> | void) | undefined
  readonly notify?: ((context: string, error: unknown) => void) | undefined
}

export interface NativeWriteResult {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mode: number
  readonly path: string
}

const normalizeRelative = (value: string): string => {
  const slash = value.split(path.sep).join("/")
  return slash === "." ? "" : slash
}

const normalizeNativePath = (value: string): string => {
  if (process.platform !== "win32") return value
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`
  if (value.startsWith("\\\\?\\")) return value.slice(4)
  return value
}

const assertNoNul = (value: string, label: string): void => {
  if (value.includes("\u0000")) {
    throw Object.assign(new Error(`${label} must not contain NUL bytes`), {
      code: "EINVAL"
    })
  }
}

const relativeWithinRootMaybe = (
  rootPath: string,
  targetPath: string,
  allowRoot: boolean
): string | undefined => {
  const root = path.resolve(normalizeNativePath(rootPath))
  const target = path.resolve(normalizeNativePath(targetPath))
  const relative = path.relative(root, target)
  if (
    (relative.length === 0 && !allowRoot) ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return undefined
  }
  return normalizeRelative(relative)
}

const relativeWithinRoot = (
  rootPath: string,
  targetPath: string,
  allowRoot: boolean
): string => {
  const relative = relativeWithinRootMaybe(rootPath, targetPath, allowRoot)
  if (relative !== undefined) return relative
  throw Object.assign(
    new Error(
      `path resolves outside the pinned root: ${path.resolve(normalizeNativePath(targetPath))}`
    ),
    { code: "EXDEV" }
  )
}

const relativeTarget = (rootPath: string, targetPath: string): string =>
  relativeWithinRoot(rootPath, targetPath, false)

const tempNameFor = (base: string): string => {
  const suffix = `.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  const budget = 255 - 1 - Buffer.byteLength(suffix, "utf8")
  let prefix = ""
  let used = 0
  for (const character of base) {
    const size = Buffer.byteLength(character, "utf8")
    if (used + size > budget) break
    prefix += character
    used += size
  }
  return `.${prefix}${suffix}`
}

export const writeFileAtRootNative = async (
  options: NativeWriteOptions
): Promise<NativeWriteResult> => {
  assertNoNul(options.rootPath, "root path")
  assertNoNul(options.targetPath, "target path")
  const nativeApi = nativeFileSystem()
  const lexicalRoot = normalizeNativePath(path.resolve(options.rootPath))
  const rootReal = normalizeNativePath(await fsp.realpath(lexicalRoot))
  const relative =
    relativeWithinRootMaybe(lexicalRoot, options.targetPath, false) ??
    relativeWithinRoot(rootReal, options.targetPath, false)
  const relativeDirRaw = path.posix.dirname(relative)
  const relativeDir = relativeDirRaw === "." ? "" : relativeDirRaw
  const base = path.posix.basename(relative)
  const rootHandle = nativeApi.openDir(rootReal)
  let dirHandle: bigint | undefined
  let tempHandle: bigint | undefined
  let tempName: string | undefined
  let renamed = false
  try {
    dirHandle = nativeApi.openDirAt(
      rootHandle,
      relativeDir,
      true,
      options.directoryMode ?? 0o755
    )
    const checkPinnedDir = (): string => {
      const pinned = nativeApi.dirPath(dirHandle!)
      relativeTarget(rootReal, path.join(pinned, base))
      options.verifyPinnedDirectory?.(pinned)
      return pinned
    }
    checkPinnedDir()
    let existing: NativeStat | undefined
    try {
      existing = nativeApi.statAt(dirHandle, base)
    } catch (error) {
      if (!isNativeErrorCode(error, "ENOENT")) throw error
    }
    if (existing?.isDirectory === true) {
      throw Object.assign(new Error(`cannot overwrite a directory: ${base}`), {
        code: "EISDIR"
      })
    }
    if (existing?.isSymbolicLink === true) {
      if (options.noFollowFinal === true) {
        throw Object.assign(
          new Error("refusing to write through a symlink at the pinned target"),
          { code: "ELOOP" }
        )
      }
      existing = undefined
    }
    if (existing !== undefined) {
      if (existing.nlink > 1) {
        throw Object.assign(new Error("refusing to write a path with multiple hard links"), {
          code: "EMLINK"
        })
      }
      options.verifyExisting?.(existing)
    }
    const mode = options.mode ?? (existing !== undefined ? existing.mode & 0o777 : 0o600)
    const candidateTempName = tempNameFor(base)
    tempHandle = nativeApi.openTemp(dirHandle, candidateTempName, mode)
    tempName = candidateTempName
    const bytes =
      typeof options.content === "string"
        ? Buffer.from(options.content, "utf8")
        : Buffer.from(options.content)
    nativeApi.writeAll(tempHandle, bytes)
    nativeApi.fchmodFd(tempHandle, mode)
    nativeApi.fsyncFd(tempHandle)
    const tempStat = nativeApi.fstatFd(tempHandle)
    nativeApi.closeHandle(tempHandle)
    tempHandle = undefined
    const pinnedReader: NativePinnedReader = {
      statExisting: () => {
        try {
          return nativeApi.statAt(dirHandle!, base)
        } catch (error) {
          if (isNativeErrorCode(error, "ENOENT")) return undefined
          throw error
        }
      },
      readExisting: (expectedSize) => {
        let fileHandle: bigint
        try {
          fileHandle = nativeApi.openExistingAt(dirHandle!, base)
        } catch (error) {
          if (isNativeErrorCode(error, "ENOENT")) return undefined
          throw error
        }
        try {
          const opened = nativeApi.fstatFd(fileHandle)
          if (
            !opened.isFile ||
            opened.nlink > 1 ||
            opened.size !== expectedSize
          ) {
            throw Object.assign(
              new Error("the existing file changed while it was being verified"),
              { code: "EIO" }
            )
          }
          let bytesRead: Buffer
          try {
            bytesRead = nativeApi.readAll(fileHandle, expectedSize)
          } catch (readError) {
            if (isNativeErrorCode(readError, "EFBIG")) {
              throw Object.assign(
                new Error("the existing file changed while it was being verified"),
                { code: "EIO" }
              )
            }
            throw readError
          }
          if (bytesRead.length !== opened.size) {
            throw Object.assign(
              new Error("the existing file changed while it was being verified"),
              { code: "EIO" }
            )
          }
          return bytesRead
        } finally {
          nativeApi.closeHandle(fileHandle)
        }
      }
    }
    await options.beforeRename?.(pinnedReader)
    checkPinnedDir()
    nativeApi.renameAt(dirHandle, tempName, base, options.createOnly !== true)
    renamed = true
    tempName = undefined
    let finalHandle: bigint
    try {
      finalHandle = nativeApi.openExistingAt(dirHandle, base)
    } catch (error) {
      if (isNativeErrorCode(error, "ENOENT")) {
        throw Object.assign(
          new Error("the notebook disappeared right after the write"),
          { code: "EIO" }
        )
      }
      throw error
    }
    try {
      const finalStat = nativeApi.fstatFd(finalHandle)
      const tempIno = tempStat.inoBig ?? tempStat.ino
      const finalIno = finalStat.inoBig ?? finalStat.ino
      const isZeroIno = (value: number | bigint): boolean =>
        typeof value === "number" ? value === 0 : value === 0n
      const zeroIdentity = isZeroIno(tempIno) || isZeroIno(finalIno)
      const sameIdentity =
        tempStat.inoBig !== undefined && finalStat.inoBig !== undefined
          ? tempStat.inoBig === finalStat.inoBig &&
            (tempStat.devBig ?? tempStat.dev) ===
              (finalStat.devBig ?? finalStat.dev)
          : finalStat.ino === tempStat.ino && finalStat.dev === tempStat.dev
      if (!zeroIdentity && !sameIdentity) {
        throw Object.assign(new Error("the write landed on a different inode"), {
          code: "EIO"
        })
      }
      let landed: Buffer
      try {
        landed = nativeApi.readAll(finalHandle, bytes.length)
      } catch (readError) {
        if (isNativeErrorCode(readError, "EFBIG")) {
          throw Object.assign(new Error("the written content could not be verified"), {
            code: "EIO"
          })
        }
        throw readError
      }
      if (landed.length !== bytes.length || !landed.equals(bytes)) {
        throw Object.assign(new Error("the written content could not be verified"), {
          code: "EIO"
        })
      }
      if (process.platform !== "win32") {
        try {
          nativeApi.fsyncFd(dirHandle)
        } catch (syncError) {
          options.notify?.("syncing the target directory", syncError)
        }
      }
      const finalDir = nativeApi.dirPath(dirHandle)
      const finalPath = path.join(finalDir, base)
      relativeTarget(rootReal, finalPath)
      options.verifyPinnedDirectory?.(finalDir)
      return {
        dev: finalStat.dev,
        ino: finalStat.ino,
        size: finalStat.size,
        mode: finalStat.mode,
        path: finalPath
      }
    } finally {
      nativeApi.closeHandle(finalHandle)
    }
  } catch (error) {
    if (tempHandle !== undefined) {
      try {
        nativeApi.closeHandle(tempHandle)
      } catch (closeError) {
        options.notify?.("closing the temp file handle", closeError)
      }
    }
    if (!renamed && tempName !== undefined && dirHandle !== undefined) {
      try {
        nativeApi.unlinkAt(dirHandle, tempName)
      } catch (unlinkError) {
        if (!isNativeErrorCode(unlinkError, "ENOENT")) {
          options.notify?.("removing the failed temp file", unlinkError)
        }
      }
    }
    throw error
  } finally {
    if (dirHandle !== undefined) {
      try {
        nativeApi.closeHandle(dirHandle)
      } catch (closeError) {
        options.notify?.("closing the target directory handle", closeError)
      }
    }
    try {
      nativeApi.closeHandle(rootHandle)
    } catch (closeError) {
      options.notify?.("closing the root directory handle", closeError)
    }
  }
}

export interface NativePinnedDirectory {
  readonly dirPath: () => string
  readonly stat: (name: string) => NativeStat
  readonly read: (name: string, maxBytes?: number) => Buffer
  readonly rename: (oldName: string, newName: string, replace: boolean) => void
  readonly unlink: (name: string) => void
  readonly removeDir: (name: string) => void
  readonly list: () => ReadonlyArray<string>
  readonly openDir: (name: string) => NativePinnedDirectory
  readonly close: () => void
}

export const openPinnedDirectoryNative = async (
  rootPath: string,
  directoryPath: string,
  options?: {
    readonly create?: boolean | undefined
    readonly mode?: number | undefined
    readonly notify?: ((context: string, error: unknown) => void) | undefined
  }
): Promise<NativePinnedDirectory> => {
  assertNoNul(rootPath, "root path")
  assertNoNul(directoryPath, "directory path")
  const nativeApi = nativeFileSystem()
  const lexicalRoot = normalizeNativePath(path.resolve(rootPath))
  const attemptClose = (handle: bigint, notify: (error: unknown) => void): void => {
    try {
      nativeApi.closeHandle(handle)
    } catch (error) {
      notify(error)
    }
  }
  const rootLstat = await fsp.lstat(lexicalRoot, { bigint: true })
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw Object.assign(new Error("pinned root must be a directory"), {
      code: "ELOOP"
    })
  }
  const rootHandle = nativeApi.openDir(lexicalRoot)
  let rootReal: string
  let relativeDir: string
  try {
    const openedRoot = nativeApi.fstatFd(rootHandle)
    const openedDev = openedRoot.devBig ?? BigInt(openedRoot.dev)
    const openedIno = openedRoot.inoBig ?? BigInt(openedRoot.ino)
    if (
      !openedRoot.isDirectory ||
      openedRoot.isSymbolicLink ||
      openedDev !== rootLstat.dev ||
      openedIno !== rootLstat.ino
    ) {
      throw Object.assign(
        new Error("pinned root changed while it was being opened"),
        { code: "ELOOP" }
      )
    }
    rootReal = normalizeNativePath(nativeApi.dirPath(rootHandle))
    relativeDir =
      relativeWithinRootMaybe(lexicalRoot, directoryPath, true) ??
      relativeWithinRoot(rootReal, directoryPath, true)
  } catch (error) {
    attemptClose(rootHandle, (closeError) =>
      options?.notify?.("closing the root directory handle", closeError)
    )
    throw error
  }
  const makePinned = (
    dirHandle: bigint,
    rootHandleToClose: bigint | undefined
  ): NativePinnedDirectory => {
    const checkPinned = (): string => {
      const pinned = nativeApi.dirPath(dirHandle)
      relativeWithinRoot(rootReal, pinned, true)
      return pinned
    }
    let closed = false
    const pinned: NativePinnedDirectory = {
      dirPath: () => checkPinned(),
      stat: (name) => {
        assertNoNul(name, "file name")
        checkPinned()
        return nativeApi.statAt(dirHandle, name)
      },
      read: (name, maxBytes) => {
        assertNoNul(name, "file name")
        checkPinned()
        const fileHandle = nativeApi.openExistingAt(dirHandle, name)
        try {
          return nativeApi.readAll(fileHandle, maxBytes ?? MAX_NOTEBOOK_BYTES)
        } finally {
          nativeApi.closeHandle(fileHandle)
        }
      },
      rename: (oldName, newName, replace) => {
        assertNoNul(oldName, "old file name")
        assertNoNul(newName, "new file name")
        checkPinned()
        nativeApi.renameAt(dirHandle, oldName, newName, replace)
      },
      unlink: (name) => {
        assertNoNul(name, "file name")
        checkPinned()
        nativeApi.unlinkAt(dirHandle, name)
      },
      removeDir: (name) => {
        assertNoNul(name, "file name")
        checkPinned()
        nativeApi.removeDirAt(dirHandle, name)
      },
      list: () => {
        checkPinned()
        return nativeApi.listDir(dirHandle)
      },
      openDir: (name) => {
        assertNoNul(name, "directory name")
        checkPinned()
        if (
          name.length === 0 ||
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes("\\")
        ) {
          throw Object.assign(new Error("invalid child directory name"), {
            code: "EINVAL"
          })
        }
        const childHandle = nativeApi.openDirAt(dirHandle, name, false)
        const child = makePinned(childHandle, undefined)
        try {
          checkPinnedFor(childHandle)
          return child
        } catch (error) {
          attemptClose(childHandle, (closeError) =>
            options?.notify?.("closing the child directory handle", closeError)
          )
          throw error
        }
      },
      close: () => {
        if (closed) return
        closed = true
        let closeFailure: unknown
        attemptClose(dirHandle, (error) => {
          closeFailure = error
        })
        if (rootHandleToClose !== undefined) {
          attemptClose(rootHandleToClose, (error) => {
            if (closeFailure === undefined) closeFailure = error
            else options?.notify?.("closing the root after directory close failed", error)
          })
        }
        if (closeFailure !== undefined) throw closeFailure
      }
    }
    return pinned
  }
  const checkPinnedFor = (handle: bigint): string => {
    const pinned = nativeApi.dirPath(handle)
    relativeWithinRoot(rootReal, pinned, true)
    return pinned
  }
  let dirHandle: bigint
  try {
    dirHandle = nativeApi.openDirAt(
      rootHandle,
      relativeDir,
      options?.create === true,
      options?.mode ?? 0o755
    )
  } catch (error) {
    attemptClose(rootHandle, (closeError) =>
      options?.notify?.("closing the root directory handle", closeError)
    )
    throw error
  }
  try {
    checkPinnedFor(dirHandle)
  } catch (error) {
    attemptClose(dirHandle, (closeError) =>
      options?.notify?.("closing the target directory handle", closeError)
    )
    attemptClose(rootHandle, (closeError) =>
      options?.notify?.("closing the root directory handle", closeError)
    )
    throw error
  }
  return makePinned(dirHandle, rootHandle)
}

export const nativeErrorCode = errorCode

export const nativeCodeToError = (code: string, message: string): Error =>
  Object.assign(new Error(`${code}: ${message}`), {
    code: NATIVE_ERROR_CODES[code] ?? code
  })

const resolveWithAncestor = async (
  candidate: string,
  resolveFinal: boolean
): Promise<string> => {
  if (resolveFinal) {
    const real = await fsp.realpath(candidate).catch((error: unknown) => {
      if (isMissingError(error)) return undefined
      throw error
    })
    if (real !== undefined) return real
  }
  const suffix: string[] = [path.basename(candidate)]
  let cursor = path.dirname(candidate)
  while (true) {
    const real = await fsp.realpath(cursor).catch((error: unknown) => {
      if (isMissingError(error)) return undefined
      throw error
    })
    if (real !== undefined) {
      return suffix.length === 0 ? real : path.join(real, ...suffix)
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) return candidate
    suffix.unshift(path.basename(cursor))
    cursor = parent
  }
}

const isMissingError = (error: unknown): boolean => {
  return isNativeErrorCode(error, "ENOENT") || isNativeErrorCode(error, "ENOTDIR")
}

export const resolveNativeRoot = async (targetPath: string): Promise<string> => {
  assertNoNul(targetPath, "target path")
  let cursor = path.dirname(path.resolve(targetPath))
  while (true) {
    const real = await fsp.realpath(cursor).catch((error: unknown) => {
      if (isMissingError(error)) return undefined
      throw error
    })
    if (real !== undefined) return real
    const parent = path.dirname(cursor)
    if (parent === cursor) return cursor
    cursor = parent
  }
}

export const resolveNativeTarget = async (
  rootPath: string,
  targetPath: string,
  resolveFinal = true
): Promise<string> => {
  assertNoNul(rootPath, "root path")
  assertNoNul(targetPath, "target path")
  const realRoot = await fsp.realpath(rootPath)
  const candidate = path.resolve(targetPath)
  const resolved = await resolveWithAncestor(candidate, resolveFinal)
  const relative = relativeTarget(realRoot, resolved)
  return path.join(realRoot, ...relative.split("/"))
}
