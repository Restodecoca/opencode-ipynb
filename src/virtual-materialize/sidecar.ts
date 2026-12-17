import { createHash } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { isMissingPathError } from "../utils/fs/fs-errors.js"
import { realpathSyncOrUndefined } from "../utils/fs/fs-probe.js"
import { MAX_NOTEBOOK_BYTES } from "../utils/limits.js"
import { pathInside } from "../utils/paths.js"
import { type Warning, type WarningSink, warningFrom } from "../utils/warnings.js"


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
  readonly signal?: AbortSignal | undefined
}

export interface CleanupOptions {
  readonly warningSink?: WarningSink
  readonly scope?: object | undefined
}

export const SIDECAR_PREFIX = "opencode-ipynb-lsp-"
export const LEGACY_DIRECTORY = ".opencode/ipynb-lsp"
export const LEGACY_FILE = /\.[0-9a-f]{16}\.py$/
export const SIDECAR_FILE = /^opencode-ipynb-lsp-[0-9a-f]{16}\.py$/
export const QUARANTINE_FILE =
  /^\.(opencode-ipynb-lsp-[0-9a-f]{16}\.py)\.[0-9a-f]{12}\.tmp$/
export const MAX_AGE_MS = 60 * 60 * 1000

const realPath = (filePath: string): string => {
  const resolved = realpathSyncOrUndefined(filePath)
  if (resolved !== undefined) return resolved
  const parent = path.dirname(filePath)
  if (parent === filePath) return filePath
  return path.join(realPath(parent), path.basename(filePath))
}

const hashFor = (filePath: string): string =>
  createHash("sha256").update(realPath(filePath)).digest("hex").slice(0, 16)

const fileNameFor = (filePath: string): string =>
  `${SIDECAR_PREFIX}${hashFor(filePath)}.py`

export const materializedPath = (filePath: string, root?: string): string => {
  const realFile = realPath(filePath)
  if (root !== undefined) {
    const rootReal = realPath(root)
    if (!pathInside(rootReal, realFile)) {
      throw new Error(
        `Refusing to materialize a notebook outside the session directory: ${filePath}`
      )
    }
    const lexicalRoot = path.resolve(root)
    const relative = path.relative(rootReal, realFile)
    return path.join(lexicalRoot, path.dirname(relative), fileNameFor(filePath))
  }
  const lexicalDir = path.dirname(path.resolve(filePath))
  const realDir = path.dirname(realFile)
  const resolvedLexicalDir = realpathSyncOrUndefined(lexicalDir)
  if (resolvedLexicalDir === undefined || resolvedLexicalDir === realDir) {
    return path.join(lexicalDir, fileNameFor(filePath))
  }
  return path.join(realDir, fileNameFor(filePath))
}

export const defaultSidecarScope = {}
export const activeSidecars = new Map<object, Map<string, Map<string, string>>>()

export const contentHash = (text: string): string =>
  createHash("sha256").update(text).digest("hex")

export const trackSidecar = (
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

export const trackedByOtherScope = (scope: object, file: string): boolean => {
  for (const [otherScope, owned] of activeSidecars) {
    if (otherScope === scope) continue
    for (const tracked of owned.values()) {
      if (tracked.has(file)) return true
    }
  }
  return false
}

export const visiblePath = async (
  target: string,
  actual: string,
  sink: WarningSink | undefined
): Promise<string> => {
  const visible = await fsp.realpath(target).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${target}`))
    }
    return undefined
  })
  return visible === actual ? target : actual
}

export const readSidecar = async (
  file: string,
  sink: WarningSink | undefined
): Promise<string | undefined> => {
  const existing = await fsp.lstat(file).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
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
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `reading ${file}`))
    }
    return undefined
  } finally {
    await handle.close().catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `closing ${file}`))
    })
  }
}
