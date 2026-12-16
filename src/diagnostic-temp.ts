import { createHash } from "node:crypto"
import { lstatSync, promises as fsp } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { isMissingPathError } from "./utils/fs/fs-errors.js"
import { realpathSyncOrUndefined } from "./utils/fs/fs-probe.js"
import {
  openPinnedDirectoryNative,
  type NativeStat
} from "./utils/fs/native-fs.js"
import { pathInside } from "./utils/paths.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"

export const DIAGNOSTIC_TEMP_PATTERN =
  /^opencode-ipynb-diag-[0-9a-f]{16}\.py$/
export const MAX_DIAGNOSTIC_TEMP_AGE_MS = 60 * 60 * 1000

const isStableAnchorPath = (anchor: string): boolean => {
  const resolved = path.resolve(anchor)
  const root = path.parse(resolved).root
  const relative = path.relative(root, resolved)
  if (relative === "" || relative === ".") return true
  const parts = relative.split(path.sep).filter(Boolean)
  let current = root
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]!)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(current)
    } catch (error) {
      const unavailable = error
      void unavailable
      return false
    }
    if (stat.isSymbolicLink()) {
      if (process.platform !== "win32" && index === 0 && index < parts.length - 1) {
        continue
      }
      return false
    }
  }
  return true
}

export const pinnedDirectoryRoot = (
  directory: string,
  confineRoot?: string | undefined
): string | undefined => {
  const resolved = path.resolve(directory)
  if (confineRoot !== undefined) {
    const root = path.resolve(confineRoot)
    if (pathInside(root, resolved)) return root
  }
  const tmpRoot = path.resolve(os.tmpdir())
  if (pathInside(tmpRoot, resolved) && isStableAnchorPath(tmpRoot)) {
    return tmpRoot
  }
  let realTmpRoot: string | undefined
  try {
    realTmpRoot = realpathSyncOrUndefined(tmpRoot)
  } catch (error) {
    const unavailable = error
    void unavailable
    realTmpRoot = undefined
  }
  if (
    realTmpRoot !== undefined &&
    realTmpRoot !== tmpRoot &&
    pathInside(realTmpRoot, resolved) &&
    isStableAnchorPath(realTmpRoot)
  ) {
    return realTmpRoot
  }
  return undefined
}

export const confineRootForWorktree = async (
  worktree: string,
  warningSink?: WarningSink
): Promise<string> => {
  const resolved = path.resolve(worktree)
  try {
    return path.dirname(await fsp.realpath(resolved))
  } catch (error) {
    if (!isMissingPathError(error)) {
      warningSink?.add(
        warningFrom(
          "path-resolution",
          error,
          `resolving confinement root for ${worktree}`
        )
      )
    }
    return path.dirname(resolved)
  }
}

export const scavengeStaleDiagnosticTemps = async (
  directory: string,
  options?: {
    readonly warningSink?: WarningSink | undefined
    readonly now?: number | undefined
    readonly confineRoot?: string | undefined
  }
): Promise<void> => {
  const sink = options?.warningSink
  const notify = (context: string, error: unknown): void => {
    sink?.add(warningFrom("temp-unlink", error, context))
  }
  let dir
  const resolvedDirectory = path.resolve(directory)
  const rootPath = pinnedDirectoryRoot(resolvedDirectory, options?.confineRoot)
  if (rootPath === undefined) {
    sink?.add(
      warningFrom(
        "temp-unlink",
        new Error(`cannot determine a stable anchor for ${directory}`),
        `listing ${directory} for stale diagnostics temp files`
      )
    )
    return
  }
  try {
    dir = await openPinnedDirectoryNative(rootPath, resolvedDirectory, { notify })
  } catch (error) {
    if (!isMissingPathError(error)) {
      sink?.add(
        warningFrom(
          "temp-unlink",
          error,
          `listing ${directory} for stale diagnostics temp files`
        )
      )
    }
    return
  }
  try {
    let entries: ReadonlyArray<string>
    try {
      entries = await dir.list()
    } catch (error) {
      sink?.add(
        warningFrom(
          "temp-unlink",
          error,
          `listing ${directory} for stale diagnostics temp files`
        )
      )
      return
    }
    const now = options?.now ?? Date.now()
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined
    for (const name of entries) {
      if (!DIAGNOSTIC_TEMP_PATTERN.test(name)) continue
      const file = path.join(directory, name)
      let stat: NativeStat
      try {
        stat = await dir.stat(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(warningFrom("temp-unlink", error, `inspecting ${file}`))
        }
        continue
      }
      if (
        stat.isSymbolicLink ||
        !stat.isFile ||
        stat.nlink > 1 ||
        (uid !== undefined && stat.uid !== uid) ||
        (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
        now - stat.mtimeMs <= MAX_DIAGNOSTIC_TEMP_AGE_MS
      ) {
        continue
      }
      try {
        await dir.unlink(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(
            warningFrom("temp-unlink", error, `removing stale diagnostics temp ${file}`)
          )
        }
      }
    }
  } finally {
    try {
      dir.close()
    } catch (error) {
      sink?.add(warningFrom("temp-unlink", error, `closing ${directory}`))
    }
  }
}

export const diagnosticNameFor = (realPath: string): string =>
  `opencode-ipynb-diag-${createHash("sha256").update(realPath).digest("hex").slice(0, 16)}.py`

const diagnosticHash = (filePath: string): string => {
  const real = realpathSyncOrUndefined(filePath) ?? path.resolve(filePath)
  return createHash("sha256").update(real).digest("hex").slice(0, 16)
}

const realFilePath = (filePath: string): string =>
  realpathSyncOrUndefined(filePath) ?? path.resolve(filePath)

export const canonicalDiagnosticPath = (filePath: string): string => {
  const absolute = path.resolve(filePath)
  const real = realFilePath(absolute)
  return process.platform === "win32" ? real.toLowerCase() : real
}

export const diagnosticTempPath = (filePath: string): string => {
  const real = realFilePath(filePath)
  return path.join(path.dirname(real), diagnosticNameFor(real))
}

export const diagnosticFallbackTempPath = (filePath: string): string =>
  path.join(
    os.tmpdir(),
    `opencode-ipynb-diag-${diagnosticHash(filePath)}.py`
  )

const diagnosticLocks = new Map<string, Promise<void>>()

export const withDiagnosticLock = async <T>(
  key: string,
  task: () => Promise<T>
): Promise<T> => {
  const previous = diagnosticLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(
    () => gate,
    () => gate
  )
  diagnosticLocks.set(key, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    const cleanup = (): void => {
      if (diagnosticLocks.get(key) === tail) diagnosticLocks.delete(key)
    }
    void tail.then(cleanup, cleanup)
  }
}
