import { createHash } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { isMissingPathError } from "./utils/fs-errors.js"
import { realpathSyncOrUndefined } from "./utils/fs-probe.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"

export const DIAGNOSTIC_TEMP_PATTERN =
  /^opencode-ipynb-diag-[0-9a-f]{16}\.py$/
export const MAX_DIAGNOSTIC_TEMP_AGE_MS = 60 * 60 * 1000

export const scavengeStaleDiagnosticTemps = async (
  directory: string,
  options?: {
    readonly warningSink?: WarningSink | undefined
    readonly now?: number | undefined
  }
): Promise<void> => {
  const sink = options?.warningSink
  const entries = await fsp
    .readdir(directory, { withFileTypes: true })
    .catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        sink?.add(
          warningFrom(
            "temp-unlink",
            error,
            `listing ${directory} for stale diagnostics temp files`
          )
        )
      }
      return []
    })
  const now = options?.now ?? Date.now()
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined
  await Promise.all(
    entries
      .filter(
        (entry) => entry.isFile() && DIAGNOSTIC_TEMP_PATTERN.test(entry.name)
      )
      .map(async (entry) => {
        const file = path.join(directory, entry.name)
        const stat = await fsp.lstat(file).catch((error: unknown) => {
          if (!isMissingPathError(error)) {
            sink?.add(
              warningFrom("temp-unlink", error, `inspecting ${file}`)
            )
          }
          return undefined
        })
        if (stat === undefined) return
        if (
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          stat.nlink > 1 ||
          (uid !== undefined && stat.uid !== uid) ||
          (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
          now - stat.mtimeMs <= MAX_DIAGNOSTIC_TEMP_AGE_MS
        ) {
          return
        }
        await fsp.rm(file, { force: true }).catch((error: unknown) => {
          sink?.add(
            warningFrom("temp-unlink", error, `removing stale diagnostics temp ${file}`)
          )
        })
      })
  )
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
