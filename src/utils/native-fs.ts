import { createRequire } from "node:module"
import { existsSync, promises as fsp } from "node:fs"
import { randomBytes } from "node:crypto"
import * as path from "node:path"

export interface NativeStat {
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly nlink: number
  readonly mode: number
  readonly uid: number
  readonly mtimeMs: number
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
}

export interface NativeFsAddon {
  openDir(target: string): bigint
  openDirAt(root: bigint, relative: string, create: boolean): bigint
  openTemp(dir: bigint, name: string, mode: number): bigint
  openExistingAt(dir: bigint, name: string): bigint
  closeHandle(handle: bigint): void
  writeAll(handle: bigint, data: Uint8Array): void
  readAll(handle: bigint): Buffer
  fsyncFd(handle: bigint): void
  fchmodFd(handle: bigint, mode: number): void
  fstatFd(handle: bigint): NativeStat
  statAt(dir: bigint, name: string): NativeStat
  renameAt(dir: bigint, oldName: string, newName: string, replace: boolean): void
  unlinkAt(dir: bigint, name: string): void
  removeDirAt(dir: bigint, name: string): void
  listDir(dir: bigint): ReadonlyArray<string>
  dirPath(dir: bigint): string
}

const loadAddon = (): NativeFsAddon => {
  const require = createRequire(import.meta.url)
  const tags = [`${process.platform}-${process.arch}`]
  if (process.platform === "darwin") tags.push("darwin")
  const roots = [
    path.resolve(import.meta.dir, ".."),
    path.resolve(import.meta.dir, "..", "..")
  ]
  const candidates = roots.flatMap((root) => [
    ...tags.map((tag) =>
      path.join(root, "native", "build", tag, "opencode_ipynb_native.node")
    ),
    path.join(root, "native", "build", "opencode_ipynb_native.node")
  ])
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return require(candidate) as NativeFsAddon
    }
  }
  throw new Error(
    `native filesystem addon is not built; run "bun run build:native" (looked in: ${candidates.join(", ")})`
  )
}

let cached: NativeFsAddon | undefined

const native = (): NativeFsAddon => {
  if (cached === undefined) cached = loadAddon()
  return cached
}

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
  readonly beforeRename?: ((pinned: NativePinnedReader) => Promise<void> | void) | undefined
  readonly afterRename?: (() => Promise<void> | void) | undefined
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

const tempNameFor = (base: string): string =>
  `.${base}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`

export const writeFileAtRootNative = async (
  options: NativeWriteOptions
): Promise<NativeWriteResult> => {
  const nativeApi = native()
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
    dirHandle = nativeApi.openDirAt(rootHandle, relativeDir, true)
    const checkPinnedDir = (): string => {
      const pinned = nativeApi.dirPath(dirHandle!)
      relativeTarget(rootReal, path.join(pinned, base))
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
          const bytesRead = nativeApi.readAll(fileHandle)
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
    await options.afterRename?.()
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
      if (
        finalStat.ino !== 0 &&
        tempStat.ino !== 0 &&
        (finalStat.ino !== tempStat.ino || finalStat.dev !== tempStat.dev)
      ) {
        throw Object.assign(new Error("the write landed on a different inode"), {
          code: "EIO"
        })
      }
      const landed = nativeApi.readAll(finalHandle)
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
  readonly read: (name: string) => Buffer
  readonly rename: (oldName: string, newName: string, replace: boolean) => void
  readonly unlink: (name: string) => void
  readonly removeDir: (name: string) => void
  readonly list: () => ReadonlyArray<string>
  readonly close: () => void
}

export const openPinnedDirectoryNative = async (
  rootPath: string,
  directoryPath: string,
  options?: {
    readonly notify?: ((context: string, error: unknown) => void) | undefined
  }
): Promise<NativePinnedDirectory> => {
  const nativeApi = native()
  const lexicalRoot = normalizeNativePath(path.resolve(rootPath))
  const rootReal = normalizeNativePath(await fsp.realpath(lexicalRoot))
  const relativeDir =
    relativeWithinRootMaybe(lexicalRoot, directoryPath, true) ??
    relativeWithinRoot(rootReal, directoryPath, true)
  const rootHandle = nativeApi.openDir(rootReal)
  const attemptClose = (handle: bigint, notify: (error: unknown) => void): void => {
    try {
      nativeApi.closeHandle(handle)
    } catch (error) {
      notify(error)
    }
  }
  let dirHandle: bigint
  try {
    dirHandle = nativeApi.openDirAt(rootHandle, relativeDir, false)
  } catch (error) {
    attemptClose(rootHandle, (closeError) =>
      options?.notify?.("closing the root directory handle", closeError)
    )
    throw error
  }
  const checkPinned = (): string => {
    const pinned = nativeApi.dirPath(dirHandle)
    relativeWithinRoot(rootReal, pinned, true)
    return pinned
  }
  try {
    checkPinned()
  } catch (error) {
    attemptClose(dirHandle, (closeError) =>
      options?.notify?.("closing the target directory handle", closeError)
    )
    attemptClose(rootHandle, (closeError) =>
      options?.notify?.("closing the root directory handle", closeError)
    )
    throw error
  }
  let closed = false
  return {
    dirPath: () => checkPinned(),
    stat: (name) => {
      checkPinned()
      return nativeApi.statAt(dirHandle, name)
    },
    read: (name) => {
      checkPinned()
      const fileHandle = nativeApi.openExistingAt(dirHandle, name)
      try {
        return nativeApi.readAll(fileHandle)
      } finally {
        nativeApi.closeHandle(fileHandle)
      }
    },
    rename: (oldName, newName, replace) => {
      checkPinned()
      nativeApi.renameAt(dirHandle, oldName, newName, replace)
    },
    unlink: (name) => {
      checkPinned()
      nativeApi.unlinkAt(dirHandle, name)
    },
    removeDir: (name) => {
      checkPinned()
      nativeApi.removeDirAt(dirHandle, name)
    },
    list: () => {
      checkPinned()
      return nativeApi.listDir(dirHandle)
    },
    close: () => {
      if (closed) return
      closed = true
      let closeFailure: unknown
      attemptClose(dirHandle, (error) => {
        closeFailure = error
      })
      attemptClose(rootHandle, (error) => {
        if (closeFailure === undefined) closeFailure = error
        else options?.notify?.("closing the root after directory close failed", error)
      })
      if (closeFailure !== undefined) throw closeFailure
    }
  }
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
  const realRoot = await fsp.realpath(rootPath)
  const candidate = path.resolve(targetPath)
  const resolved = await resolveWithAncestor(candidate, resolveFinal)
  const relative = relativeTarget(realRoot, resolved)
  return path.join(realRoot, ...relative.split("/"))
}
