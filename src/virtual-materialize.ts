import { createHash, randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { promises as fsp } from "node:fs"
import { replaceFile } from "./utils/atomic-replace.js"
import * as path from "node:path"
import type { NotebookVirtualDocument } from "./lsp.js"
import { sanitizeNotebookText } from "./notebook-diagnostics.js"
import { MAX_NOTEBOOK_BYTES } from "./utils/limits.js"
import { pathInside } from "./utils/paths.js"
import { beforeRenameHook } from "./utils/rename-hook.js"
import { openStableDir } from "./utils/stable-dir.js"
import {
  type Warning,
  type WarningSink,
  makeWarningSink,
  warningFrom
} from "./utils/warnings.js"

export interface MaterializedCell {
  readonly cellIndex: number
  readonly cellType: string
  readonly startLine: number
  readonly endLine: number
}

export interface MaterializedDocument {
  readonly path: string
  readonly text: string
  readonly cells: ReadonlyArray<MaterializedCell>
  readonly warnings?: ReadonlyArray<Warning>
}

export interface MaterializeOptions {
  readonly warningSink?: WarningSink | undefined
  readonly scope?: object | undefined
}

export interface CleanupOptions {
  readonly warningSink?: WarningSink
  readonly scope?: object | undefined
}

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

const SIDECAR_PREFIX = "opencode-ipynb-lsp-"
const LEGACY_DIRECTORY = ".opencode/ipynb-lsp"
const LEGACY_FILE = /\.[0-9a-f]{16}\.py$/
const MAX_AGE_MS = 60 * 60 * 1000

const realPath = (filePath: string): string => {
  try {
    return fs.realpathSync(filePath)
  } catch {
    const parent = path.dirname(filePath)
    if (parent === filePath) return filePath
    return path.join(realPath(parent), path.basename(filePath))
  }
}

const hashFor = (filePath: string): string =>
  createHash("sha256").update(realPath(filePath)).digest("hex").slice(0, 16)

const fileNameFor = (filePath: string): string =>
  `${SIDECAR_PREFIX}${hashFor(filePath)}.py`

export const materializedPath = (filePath: string, root?: string): string => {
  const realFile = realPath(filePath)
  if (root !== undefined) {
    const rootReal = realPath(root)
    if (pathInside(rootReal, realFile)) {
      const lexicalRoot = path.resolve(root)
      const relative = path.relative(rootReal, realFile)
      return path.join(lexicalRoot, path.dirname(relative), fileNameFor(filePath))
    }
  }
  const lexicalDir = path.dirname(path.resolve(filePath))
  const realDir = path.dirname(realFile)
  try {
    if (fs.realpathSync(lexicalDir) === realDir) {
      return path.join(lexicalDir, fileNameFor(filePath))
    }
  } catch {
    return path.join(realDir, fileNameFor(filePath))
  }
  return path.join(realDir, fileNameFor(filePath))
}

const defaultSidecarScope = {}
const activeSidecars = new Map<object, Map<string, Map<string, string>>>()

const contentHash = (text: string): string =>
  createHash("sha256").update(text).digest("hex")

const trackSidecar = (
  scope: object,
  rootReal: string,
  safeTarget: string,
  target: string,
  text: string
): string => {
  const hash = contentHash(text)
  let owned = activeSidecars.get(scope)
  if (owned === undefined) {
    owned = new Map()
    activeSidecars.set(scope, owned)
  }
  let tracked = owned.get(rootReal)
  if (tracked === undefined) {
    tracked = new Map()
    owned.set(rootReal, tracked)
  }
  tracked.set(safeTarget, hash)
  for (const [otherScope, otherOwned] of activeSidecars) {
    if (otherScope === scope) continue
    for (const otherTracked of otherOwned.values()) {
      if (otherTracked.has(safeTarget)) otherTracked.set(safeTarget, hash)
    }
  }
  return target
}

const trackedByOtherScope = (scope: object, file: string): boolean => {
  for (const [otherScope, owned] of activeSidecars) {
    if (otherScope === scope) continue
    for (const tracked of owned.values()) {
      if (tracked.has(file)) return true
    }
  }
  return false
}

const visiblePath = async (
  target: string,
  actual: string,
  sink: WarningSink | undefined
): Promise<string> => {
  const visible = await fsp.realpath(target).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${target}`))
    }
    return undefined
  })
  return visible === actual ? target : actual
}

const readSidecar = async (
  file: string,
  sink: WarningSink | undefined
): Promise<string | undefined> => {
  const existing = await fsp.lstat(file).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
    }
    return undefined
  })
  if (existing?.isDirectory()) {
    throw new Error(`Refusing to replace a directory: ${file}`)
  }
  if (
    existing === undefined ||
    !existing.isFile() ||
    existing.size > MAX_NOTEBOOK_BYTES
  ) {
    return undefined
  }
  const handle = await fsp.open(file, "r").catch((error: unknown) => {
    sink?.add(warningFrom("sidecar-cleanup", error, `reading ${file}`))
    return undefined
  })
  if (handle === undefined) return undefined
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink > 1 || opened.size > MAX_NOTEBOOK_BYTES) {
      return undefined
    }
    const capacity = Math.min(MAX_NOTEBOOK_BYTES, opened.size) + 1
    const bytes = Buffer.allocUnsafe(capacity)
    let total = 0
    while (total < capacity) {
      const read = await handle.read(bytes, total, capacity - total, total)
      if (read.bytesRead === 0) break
      total += read.bytesRead
    }
    if (total === capacity) return undefined
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, total)
    )
  } catch (error) {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `reading ${file}`))
    }
    return undefined
  } finally {
    await handle.close().catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `closing ${file}`))
    })
  }
}

const writeSidecar = async (
  worktree: string,
  filePath: string,
  text: string,
  sink: WarningSink | undefined,
  scope: object
): Promise<string> => {
  const rootReal = await fsp.realpath(worktree)
  const target = materializedPath(filePath, worktree)
  const directoryReal = await fsp.realpath(path.dirname(target))
  if (!pathInside(rootReal, directoryReal)) {
    throw new Error(`Refusing to write outside the session directory: ${target}`)
  }
  const safeTarget = path.join(directoryReal, path.basename(target))
  const current = await readSidecar(safeTarget, sink)
  if (current === text) {
    const actual = await fsp.realpath(safeTarget).catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${safeTarget}`))
      return undefined
    })
    if (actual === undefined || !pathInside(rootReal, actual)) {
      throw new Error(
        `Refusing to use a sidecar outside the session directory: ${safeTarget}`
      )
    }
    const mode =
      process.platform === "win32"
        ? 0o600
        : (await fsp.stat(safeTarget).catch((error: unknown) => {
            sink?.add(
              warningFrom("sidecar-cleanup", error, `inspecting ${safeTarget}`)
            )
            return undefined
          }))?.mode
    if (mode !== undefined && (mode & 0o777) === 0o600) {
      return trackSidecar(
        scope,
        rootReal,
        actual,
        await visiblePath(target, actual, sink),
        text
      )
    }
  }
  const stableResult = await openStableDir(directoryReal, sink)
  if (stableResult.kind === "changed") {
    throw new Error(`Refusing to write outside the session directory: ${safeTarget}`)
  }
  const stable =
    stableResult.kind === "stable" ? stableResult.dir : undefined
  const writeDir = stable?.path ?? directoryReal
  const stableTarget = path.join(writeDir, path.basename(safeTarget))
  const temp = path.join(
    writeDir,
    `${SIDECAR_PREFIX}${randomBytes(6).toString("hex")}.tmp`
  )
  const extraCleanup: string[] = []
  try {
    const handle = await fsp.open(temp, "wx", 0o600)
    try {
      if (stable === undefined) {
        const preDir = await fsp.realpath(directoryReal)
        const preTemp = await fsp.realpath(temp).catch((error: unknown) => {
          sink?.add(
            warningFrom("sidecar-cleanup", error, `resolving ${temp}`)
          )
          return undefined
        })
        if (
          preDir !== directoryReal ||
          !pathInside(rootReal, preDir) ||
          preTemp === undefined ||
          !pathInside(rootReal, preTemp)
        ) {
          throw new Error(
            `Refusing to write outside the session directory: ${temp}`
          )
        }
      }
      await handle.writeFile(text, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    const tempStat = await fsp.stat(temp)
    await beforeRenameHook(stableTarget)
    let writtenTarget: string
    if (stable !== undefined) {
      await replaceFile(temp, stableTarget, sink)
      writtenTarget = path.join(
        await stable.readPath(),
        path.basename(safeTarget)
      )
    } else {
      const freshDir = await fsp.realpath(path.dirname(safeTarget))
      if (!pathInside(rootReal, freshDir)) {
        throw new Error(`Refusing to write outside the session directory: ${freshDir}`)
      }
      const freshTarget = path.join(freshDir, path.basename(safeTarget))
      if (freshTarget !== safeTarget) {
        const moved = path.join(freshDir, path.basename(temp))
        await fsp.rename(temp, moved)
        extraCleanup.push(moved)
        await replaceFile(moved, freshTarget, sink)
        writtenTarget = freshTarget
      } else {
        await replaceFile(temp, safeTarget, sink)
        writtenTarget = safeTarget
      }
    }
    const landed = await fsp.stat(writtenTarget).catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${writtenTarget}`))
      return undefined
    })
    if (!pathInside(rootReal, writtenTarget)) {
      throw new Error(`The sidecar landed outside the session directory: ${writtenTarget}`)
    }
    if (landed === undefined) {
      throw new Error(`The sidecar write could not be verified: ${writtenTarget}`)
    }
    const identityAvailable = tempStat.ino !== 0 && landed.ino !== 0
    if (
      identityAvailable &&
      (landed.dev !== tempStat.dev || landed.ino !== tempStat.ino)
    ) {
      throw new Error(`The sidecar write landed on a different inode: ${writtenTarget}`)
    }
    if (!identityAvailable) {
      const expectedBytes = Buffer.byteLength(text, "utf8")
      if (landed.size !== expectedBytes) {
        throw new Error(`The sidecar write could not be verified: ${writtenTarget}`)
      }
      const landedText = await fsp.readFile(writtenTarget, "utf8").catch((error: unknown) => {
        sink?.add(warningFrom("sidecar-cleanup", error, `reading ${writtenTarget} after the write`))
        return undefined
      })
      if (landedText === undefined || landedText !== text) {
        throw new Error(`The sidecar write could not be verified: ${writtenTarget}`)
      }
    }
    if (process.platform !== "win32") {
      if (stable !== undefined) {
        await stable.sync().catch((error: unknown) => {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              error,
              `syncing the directory of ${writtenTarget}`
            )
          )
        })
      } else {
        await fsp.open(path.dirname(writtenTarget), "r").then(async (dirHandle) => {
          try {
            await dirHandle.sync()
          } finally {
            await dirHandle.close()
          }
        }).catch((error: unknown) => {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              error,
              `syncing the directory of ${writtenTarget}`
            )
          )
        })
      }
    }
    return trackSidecar(
      scope,
      rootReal,
      writtenTarget,
      await visiblePath(target, writtenTarget, sink),
      text
    )
  } catch (error) {
    for (const candidate of new Set([temp, ...extraCleanup])) {
      await fsp.rm(candidate, { force: true }).catch((cleanupError: unknown) => {
        sink?.add(warningFrom("temp-unlink", cleanupError, `left ${candidate}`))
      })
    }
    throw error
  } finally {
    await stable?.close().catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `closing ${directoryReal}`))
    })
  }
}

const cleanupLegacyDirectory = async (
  rootReal: string,
  sink: WarningSink | undefined
): Promise<void> => {
  const directory = path.join(rootReal, LEGACY_DIRECTORY)
  const stat = await fsp.lstat(directory).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${directory}`))
    }
    return undefined
  })
  if (stat === undefined) return
  if (stat.isSymbolicLink()) {
    await fsp.rm(directory, { force: true })
    return
  }
  const real = await fsp.realpath(directory).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${directory}`))
    }
    return undefined
  })
  if (real === undefined || !pathInside(rootReal, real)) {
    throw new Error(`Refusing to clean a materialized directory outside the worktree`)
  }
  const now = Date.now()
  const entries = await fsp.readdir(real, { withFileTypes: true }).catch((error: unknown) => {
    sink?.add(warningFrom("sidecar-cleanup", error, `listing ${real}`))
    return []
  })
  await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          (LEGACY_FILE.test(entry.name) || entry.name.endsWith(".tmp"))
      )
      .map(async (entry) => {
        const file = path.join(real, entry.name)
        const info = await fsp.stat(file).catch((error: unknown) => {
          if (!isMissing(error)) {
            sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
          }
          return undefined
        })
        if (info !== undefined && now - info.mtimeMs > MAX_AGE_MS) {
          await fsp.rm(file, { force: true }).catch((error: unknown) => {
            sink?.add(warningFrom("sidecar-cleanup", error, `removing ${file}`))
          })
        }
      })
  )
  await fsp.rmdir(real).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
      sink?.add(warningFrom("sidecar-cleanup", error, `removing ${real}`))
    }
  })
  await fsp.rmdir(path.dirname(real)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
      sink?.add(
        warningFrom("sidecar-cleanup", error, `removing ${path.dirname(real)}`)
      )
    }
  })
}

export const materializeVirtualDocument = async (
  document: NotebookVirtualDocument,
  worktree: string,
  options?: MaterializeOptions
): Promise<MaterializedDocument> => {
  const sink = makeWarningSink()
  const forward = (): ReadonlyArray<Warning> => {
    const warnings = sink.drain()
    for (const warning of warnings) options?.warningSink?.add(warning)
    return warnings
  }
  try {
    const text = sanitizeNotebookText(document)
    const file = await writeSidecar(
      worktree,
      document.filePath,
      text,
      sink,
      options?.scope ?? defaultSidecarScope
    )
    const warnings = forward()
    return {
      path: file,
      text,
      cells: document.cells.map((cell) => ({
        cellIndex: cell.cellIndex,
        cellType: cell.cellType,
        startLine: cell.startLine + 1,
        endLine: Math.max(cell.startLine + 1, cell.endLine)
      })),
      ...(warnings.length === 0 ? {} : { warnings })
    }
  } catch (error) {
    forward()
    throw error
  }
}

export const refreshMaterializedDocument = async (
  document: NotebookVirtualDocument,
  worktree: string,
  options?: MaterializeOptions
): Promise<boolean> => {
  const existing = await fsp
    .lstat(materializedPath(document.filePath, worktree))
    .catch((error: unknown) => {
      if (!isMissing(error)) {
        options?.warningSink?.add(
          warningFrom(
            "sidecar-cleanup",
            error,
            `inspecting ${materializedPath(document.filePath, worktree)}`
          )
        )
      }
      return undefined
    })
  if (existing === undefined) return false
  await writeSidecar(
    worktree,
    document.filePath,
    sanitizeNotebookText(document),
    options?.warningSink,
    options?.scope ?? defaultSidecarScope
  )
  return true
}

export const hasMaterializedDocument = async (
  worktree: string,
  filePath: string,
  options?: MaterializeOptions
): Promise<boolean> => {
  const sink = options?.warningSink
  const rootReal = await fsp.realpath(worktree).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${worktree}`))
    }
    return undefined
  })
  if (rootReal === undefined) return false
  const target = materializedPath(filePath, worktree)
  const targetDirReal = await fsp
    .realpath(path.dirname(target))
    .catch((error: unknown) => {
      if (!isMissing(error)) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            error,
            `resolving ${path.dirname(target)}`
          )
        )
      }
      return undefined
    })
  if (targetDirReal === undefined || !pathInside(rootReal, targetDirReal)) return false
  const stat = await fsp.lstat(target).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${target}`))
    }
    return undefined
  })
  return stat !== undefined && !stat.isDirectory()
}

export const cleanupVirtualDocuments = async (
  worktree: string,
  options?: CleanupOptions
): Promise<void> => {
  const sink = options?.warningSink
  const rootReal = await fsp.realpath(worktree).catch((error: unknown) => {
    if (!isMissing(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${worktree}`))
    }
    return undefined
  })
  if (rootReal === undefined) return
  const scope = options?.scope ?? defaultSidecarScope
  const owned = activeSidecars.get(scope)
  const tracked = owned?.get(rootReal)
  if (owned !== undefined && tracked !== undefined) {
    const snapshot = [...tracked.entries()]
    const failed = new Set<string>()
    await Promise.all(
      snapshot.map(async ([file, expectedHash]) => {
        if (trackedByOtherScope(scope, file)) return
        const parentReal = await fsp
          .realpath(path.dirname(file))
          .catch((error: unknown) => {
            if (!isMissing(error)) {
              sink?.add(
                warningFrom("sidecar-cleanup", error, `resolving ${path.dirname(file)}`)
              )
            }
            return undefined
          })
        if (parentReal === undefined || !pathInside(rootReal, parentReal)) return
        const stable = await openStableDir(parentReal, sink)
        if (stable.kind === "changed") {
          failed.add(file)
          return
        }
        const stableDir = stable.kind === "stable" ? stable.dir : undefined
        const target = path.join(stableDir?.path ?? parentReal, path.basename(file))
        try {
          const stat = await fsp.lstat(target).catch((error: unknown) => {
            if (!isMissing(error)) {
              sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${target}`))
            }
            return undefined
          })
          if (stat === undefined || stat.isDirectory()) return
          const content = await readSidecar(target, sink)
          if (content === undefined) {
            failed.add(file)
            return
          }
          if (contentHash(content) !== expectedHash) return
          const quarantineName = `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`
          const quarantine = path.join(path.dirname(target), quarantineName)
          const moved = await fsp.rename(target, quarantine).then(
            () => true,
            (error: unknown) => {
              if (!isMissing(error)) {
                sink?.add(
                  warningFrom("sidecar-cleanup", error, `quarantining ${target}`)
                )
                return false
              }
              return null
            }
          )
          if (moved === null) return
          if (!moved) {
            failed.add(file)
            return
          }
          const quarantined = await readSidecar(quarantine, sink)
          if (
            quarantined === undefined ||
            contentHash(quarantined) !== expectedHash
          ) {
            const restored = await fsp.rename(quarantine, target).then(
              () => true,
              (error: unknown) => {
                sink?.add(
                  warningFrom(
                    "sidecar-cleanup",
                    error,
                    `restoring ${target} from ${quarantine}`
                  )
                )
                return false
              }
            )
            if (restored) return
            failed.add(file)
            return
          }
          const removed = await fsp.rm(quarantine, { force: true }).then(
            () => true,
            (error: unknown) => {
              sink?.add(
                warningFrom("sidecar-cleanup", error, `removing ${quarantine}`)
              )
              return false
            }
          )
          if (!removed) {
            const restored = await fsp.rename(quarantine, target).then(
              () => true,
              (error: unknown) => {
                sink?.add(
                  warningFrom(
                    "sidecar-cleanup",
                    error,
                    `restoring ${target} from ${quarantine}`
                  )
                )
                return false
              }
            )
            if (!restored) {
              let durableQuarantine = quarantine
              if (stableDir !== undefined) {
                const currentDir = await stableDir
                  .readPath()
                  .catch((error: unknown) => {
                    sink?.add(
                      warningFrom(
                        "sidecar-cleanup",
                        error,
                        `resolving the pinned directory for ${target}`
                      )
                    )
                    return undefined
                  })
                if (
                  currentDir !== undefined &&
                  pathInside(rootReal, currentDir)
                ) {
                  durableQuarantine = path.join(currentDir, quarantineName)
                }
              }
              tracked.set(durableQuarantine, expectedHash)
            }
            failed.add(file)
          }
        } finally {
          await stableDir?.close().catch((error: unknown) => {
            sink?.add(
              warningFrom("sidecar-cleanup", error, `closing ${parentReal}`)
            )
          })
        }
      })
    )
    const latest = owned.get(rootReal) ?? tracked
    for (const [file] of snapshot) {
      if (!failed.has(file)) latest.delete(file)
    }
    if (latest.size === 0) owned.delete(rootReal)
    if (owned.size === 0) activeSidecars.delete(scope)
  }
  await cleanupLegacyDirectory(rootReal, sink)
}
