import { createHash } from "node:crypto"
import * as os from "node:os"
import * as path from "node:path"
import { realpathSyncOrUndefined } from "./utils/fs-probe.js"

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
