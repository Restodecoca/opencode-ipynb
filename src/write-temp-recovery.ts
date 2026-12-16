import * as path from "node:path"
import { isMissingPathError } from "./utils/fs/fs-errors.js"
import {
  openPinnedDirectoryNative,
  type NativePinnedDirectory,
  type NativeStat
} from "./utils/fs/native-fs.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"
import { pinnedDirectoryRoot } from "./diagnostic-temp.js"

export const WRITE_TEMP_FILE = /^\..+\.[0-9]+\.[0-9a-f]{16}\.tmp$/
export const WRITE_TEMP_MAX_AGE_MS = 60 * 60 * 1000
export const MAX_WRITE_TEMP_SCAN_DEPTH = 16
export const MAX_WRITE_TEMP_SCAN_ENTRIES = 10_000
export const WRITE_TEMP_SKIP_DIRECTORIES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".venv",
  "dist",
  "coverage",
  "mutants",
  "native"
])

export interface WriteTempRecoveryOptions {
  readonly warningSink?: WarningSink | undefined
  readonly now?: number | undefined
  readonly maxDepth?: number | undefined
  readonly maxEntries?: number | undefined
  readonly confineRoot?: string | undefined
}

export const scavengeStaleWriteTemps = async (
  directory: string,
  options?: WriteTempRecoveryOptions
): Promise<void> => {
  const sink = options?.warningSink
  const notify = (context: string, error: unknown): void => {
    sink?.add(warningFrom("temp-unlink", error, context))
  }
  const maxDepth = options?.maxDepth ?? MAX_WRITE_TEMP_SCAN_DEPTH
  const maxEntries = options?.maxEntries ?? MAX_WRITE_TEMP_SCAN_ENTRIES
  const now = options?.now ?? Date.now()
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined
  let root: NativePinnedDirectory
  const resolvedDirectory = path.resolve(directory)
  const rootPath = pinnedDirectoryRoot(resolvedDirectory, options?.confineRoot)
  if (rootPath === undefined) {
    sink?.add(
      warningFrom(
        "temp-unlink",
        new Error(`cannot determine a stable anchor for ${directory}`),
        `opening ${directory} for stale write temp files`
      )
    )
    return
  }
  try {
    root = await openPinnedDirectoryNative(rootPath, resolvedDirectory, { notify })
  } catch (error) {
    if (!isMissingPathError(error)) {
      sink?.add(
        warningFrom(
          "temp-unlink",
          error,
          `opening ${directory} for stale write temp files`
        )
      )
    }
    return
  }
  const closeDir = (dir: NativePinnedDirectory, label: string): void => {
    try {
      dir.close()
    } catch (error) {
      sink?.add(warningFrom("temp-unlink", error, `closing ${label}`))
    }
  }
  let entriesSeen = 0
  let entriesLimitWarned = false
  let depthLimitWarned = false
  const scan = async (
    dir: NativePinnedDirectory,
    depth: number
  ): Promise<void> => {
    let dirPath: string
    try {
      dirPath = dir.dirPath()
    } catch (error) {
      sink?.add(warningFrom("temp-unlink", error, `resolving ${directory}`))
      return
    }
    let names: ReadonlyArray<string>
    try {
      names = await dir.list()
    } catch (error) {
      sink?.add(
        warningFrom("temp-unlink", error, `listing ${dirPath} for stale write temp files`)
      )
      return
    }
    for (const name of names) {
      if (entriesSeen >= maxEntries) {
        if (!entriesLimitWarned) {
          entriesLimitWarned = true
          sink?.add(
            warningFrom(
              "temp-unlink",
              new Error(`write temp scan entry limit (${maxEntries}) reached`),
              directory
            )
          )
        }
        return
      }
      entriesSeen += 1
      if (WRITE_TEMP_SKIP_DIRECTORIES.has(name.toLowerCase())) continue
      const entryPath = path.join(dirPath, name)
      if (WRITE_TEMP_FILE.test(name)) {
        let stat: NativeStat
        try {
          stat = await dir.stat(name)
        } catch (error) {
          if (!isMissingPathError(error)) {
            sink?.add(warningFrom("temp-unlink", error, `inspecting ${entryPath}`))
          }
          continue
        }
        if (
          stat.isSymbolicLink ||
          !stat.isFile ||
          stat.nlink !== 1 ||
          (uid !== undefined && stat.uid !== uid) ||
          now - stat.mtimeMs <= WRITE_TEMP_MAX_AGE_MS
        ) {
          continue
        }
        try {
          await dir.unlink(name)
        } catch (error) {
          if (!isMissingPathError(error)) {
            sink?.add(
              warningFrom("temp-unlink", error, `removing stale write temp ${entryPath}`)
            )
          }
        }
        continue
      }
      let stat: NativeStat
      try {
        stat = await dir.stat(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(warningFrom("temp-unlink", error, `inspecting ${entryPath}`))
        }
        continue
      }
      if (stat.isSymbolicLink || !stat.isDirectory) continue
      if (depth >= maxDepth) {
        if (!depthLimitWarned) {
          depthLimitWarned = true
          sink?.add(
            warningFrom(
              "temp-unlink",
              new Error(`write temp scan depth limit (${maxDepth}) reached`),
              entryPath
            )
          )
        }
        continue
      }
      let child: NativePinnedDirectory
      try {
        child = dir.openDir(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(
            warningFrom(
              "temp-unlink",
              error,
              `opening ${entryPath} for stale write temp files`
            )
          )
        }
        continue
      }
      try {
        await scan(child, depth + 1)
      } catch (error) {
        sink?.add(
          warningFrom("temp-unlink", error, `scanning ${entryPath} for stale write temp files`)
        )
      } finally {
        closeDir(child, entryPath)
      }
    }
  }
  try {
    await scan(root, 0)
  } finally {
    closeDir(root, directory)
  }
}
