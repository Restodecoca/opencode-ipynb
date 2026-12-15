import { isMissingPathError } from "./utils/fs-errors.js"
import { constants as fsConstants, realpathSync, type Stats } from "node:fs"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { PermissionDeniedError } from "./domain/errors.js"
import { type Warning, type WarningSink, warningFrom } from "./utils/warnings.js"
import type { NotebookVirtualDocument } from "./lsp.js"
import { sanitizeNotebookText } from "./notebook-sanitize.js"
import { ShellCommandError } from "./notebook-pyright.js"
import {
  diagnosticFallbackTempPath,
  diagnosticNameFor,
  withDiagnosticLock
} from "./diagnostic-temp.js"
import { runPyrightDiagnostics } from "./diagnostic-pyright.js"

export {
  ShellCommandError,
  hasShellMetacharacters,
  isPyrightAvailable,
  probePyrightCommand,
  resolvePyrightCommand,
  shellCommandRefusal,
  type PyrightAvailabilityOptions
} from "./notebook-pyright.js"
export { sanitizeNotebookText } from "./notebook-sanitize.js"
export { diagnosticFallbackTempPath, diagnosticTempPath } from "./diagnostic-temp.js"

export interface NotebookDiagnostic {
  readonly cellIndex: number
  readonly line: number
  readonly character: number
  readonly endLine: number
  readonly endCharacter: number
  readonly severity: "error"
  readonly message: string
  readonly rule?: string
  readonly fileLevel?: boolean
}

export interface NotebookDiagnosticsOptions {
  readonly filePath: string
  readonly document: NotebookVirtualDocument
  readonly displayPath?: string
  readonly where?: string
  readonly tempFilePath?: string
  readonly ownedTempFile?: boolean
  readonly requestFallbackPermission?: () => Promise<void>
  readonly pythonPath?: string
  readonly pyrightPath?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly warningSink?: WarningSink
}

export interface NotebookDiagnosticsResult {
  readonly filePath: string
  readonly diagnostics: ReadonlyArray<NotebookDiagnostic>
  readonly text: string
  readonly warnings?: ReadonlyArray<Warning>
  readonly skipped?:
    | "pyright-not-found"
    | "timeout"
    | "aborted"
    | "invalid-output"
    | "not-analyzed"
    | "temp-unwritable"
    | "pyright-not-executable"
    | "unsafe-shell-command"
}

class TempFileError extends Error {}

export const diagnosticsSkipReason = (
  error: unknown
): NonNullable<NotebookDiagnosticsResult["skipped"]> => {
  if (error instanceof TempFileError) return "temp-unwritable"
  if (error instanceof ShellCommandError) return "unsafe-shell-command"
  const code = (error as NodeJS.ErrnoException).code
  if (code === "ENOENT") return "pyright-not-found"
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return "pyright-not-executable"
  }
  return "invalid-output"
}

export const diagnoseNotebook = async (
  options: NotebookDiagnosticsOptions
): Promise<NotebookDiagnosticsResult> => {
  const { filePath, document } = options
  if (options.signal?.aborted) {
    return { filePath, diagnostics: [], text: "", skipped: "aborted" }
  }
  const collected: Warning[] = []
  const record = (warning: Warning): void => {
    collected.push(warning)
    options.warningSink?.add(warning)
  }
  let resolvedFile = path.resolve(filePath)
  try {
    resolvedFile = realpathSync(filePath)
  } catch (error) {
    record(warningFrom("path-resolution", error, `resolving ${filePath}`))
  }
  const directory = path.dirname(resolvedFile)
  const explicitTemp = options.tempFilePath
  const owned = options.ownedTempFile === true || explicitTemp === undefined
  let tempFile =
    explicitTemp ?? path.join(path.dirname(resolvedFile), diagnosticNameFor(resolvedFile))
  const result: NotebookDiagnosticsResult = await withDiagnosticLock(tempFile, async () => {
    if (options.signal?.aborted) {
      return { filePath, diagnostics: [], text: "", skipped: "aborted" as const }
    }
    const closeHandle = async (
      handle: Awaited<ReturnType<typeof fsp.open>>,
      file: string
    ): Promise<void> => {
      await handle.close().catch((error: unknown) => {
        record(warningFrom("temp-unlink", error, `closing ${file}`))
      })
    }
    const openTemp = async (file: string): Promise<void> => {
      if (!owned) {
        const existing = await fsp.lstat(file).catch((error: unknown) => {
          if (!isMissingPathError(error)) {
            record(warningFrom("path-resolution", error, `inspecting ${file}`))
          }
          return undefined
        })
        if (existing !== undefined) {
          throw new Error(`refusing to overwrite caller-supplied temp file: ${file}`)
        }
        try {
          await fsp.writeFile(file, text, {
            encoding: "utf8",
            flag: "wx",
            mode: 0o600
          })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            await fsp.rm(file, { force: true }).catch((cleanupError: unknown) => {
              record(warningFrom("temp-unlink", cleanupError, `left ${file}`))
            })
          }
          throw error
        }
        return
      }
      const existing = await fsp.lstat(file).catch((error: unknown) => {
        if (!isMissingPathError(error)) {
          record(warningFrom("path-resolution", error, `inspecting ${file}`))
        }
        return undefined
      })
      if (existing?.isSymbolicLink()) {
        throw new TempFileError(`refusing to follow a symlink at ${file}`)
      }
      if (existing !== undefined && !existing.isFile()) {
        throw new TempFileError(`refusing to open a non-regular temp file at ${file}`)
      }
      if (existing !== undefined && existing.nlink > 1) {
        throw new TempFileError(`refusing to open a hardlinked temp file at ${file}`)
      }
      if (existing !== undefined) {
        const uid = typeof process.getuid === "function" ? process.getuid() : undefined
        if (uid !== undefined && existing.uid !== uid) {
          throw new TempFileError(`refusing a temp file owned by another user: ${file}`)
        }
        if (process.platform !== "win32" && (existing.mode & 0o077) !== 0) {
          throw new TempFileError(`refusing a group/world-readable temp file: ${file}`)
        }
      }
      const noFollow =
        process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW
      const nonBlock =
        process.platform === "win32" ? 0 : fsConstants.O_NONBLOCK
      if (existing !== undefined) {
        await fsp.unlink(file).catch((error: unknown) => {
          if (!isMissingPathError(error)) throw error
        })
      }
      let handle: Awaited<ReturnType<typeof fsp.open>> | undefined
      let safeToRemove = false
      try {
        handle = await fsp.open(
          file,
          fsConstants.O_WRONLY |
            fsConstants.O_CREAT |
            fsConstants.O_EXCL |
            noFollow |
            nonBlock,
          0o600
        )
        const opened: Stats = await handle.stat()
        const uid = typeof process.getuid === "function" ? process.getuid() : undefined
        if (!opened.isFile() || opened.nlink > 1) {
          throw new TempFileError(`refusing to write a linked/non-regular temp file at ${file}`)
        }
        if (
          (uid !== undefined && opened.uid !== uid) ||
          (process.platform !== "win32" &&
            existing !== undefined &&
            (opened.mode & 0o077) !== 0)
        ) {
          throw new TempFileError(`refusing a temp file with unsafe ownership/mode: ${file}`)
        }
        const current = await fsp.lstat(file)
        if (
          !current.isFile() ||
          current.isSymbolicLink() ||
          current.nlink > 1 ||
          current.dev !== opened.dev ||
          (current.ino !== 0 && opened.ino !== 0 && current.ino !== opened.ino)
        ) {
          throw new TempFileError(`the diagnostics temp path changed while it was opened: ${file}`)
        }
        safeToRemove = true
        await handle.writeFile(text, "utf8")
      } catch (error) {
        if (handle !== undefined) await closeHandle(handle, file)
        if (safeToRemove) {
          await fsp.rm(file, { force: true }).catch((cleanupError: unknown) => {
            record(warningFrom("temp-unlink", cleanupError, `left ${file}`))
          })
        }
        throw error
      }
      if (handle === undefined) {
        throw new TempFileError(`could not open the diagnostics temp file at ${file}`)
      }
      await closeHandle(handle, file)
    }

    const text = sanitizeNotebookText(document)
    let wroteTemp = false
    try {
      try {
        await openTemp(tempFile)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const recoverable =
          owned &&
          (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOENT")
        if (!recoverable) {
          throw new TempFileError(
            error instanceof Error ? error.message : String(error)
          )
        }
        if (options.requestFallbackPermission !== undefined) {
          await options.requestFallbackPermission()
        }
        tempFile = diagnosticFallbackTempPath(filePath)
        try {
          await openTemp(tempFile)
        } catch (fallbackError) {
          throw fallbackError instanceof TempFileError
            ? fallbackError
            : new TempFileError(
                fallbackError instanceof Error
                  ? fallbackError.message
                  : String(fallbackError)
              )
        }
      }
      wroteTemp = true
      const outcome = await runPyrightDiagnostics({
        filePath,
        document,
        displayPath: options.displayPath ?? filePath,
        where: options.where ?? options.displayPath ?? filePath,
        directory,
        tempFile,
        pyrightPath: options.pyrightPath,
        pythonPath: options.pythonPath,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        warningSink: options.warningSink,
        record
      })
      return outcome
    } catch (error) {
      if (error instanceof PermissionDeniedError) throw error
      if (error instanceof ShellCommandError) {
        record(warningFrom("shell-command", error, "running pyright for diagnostics"))
      } else if (
        options.pyrightPath !== undefined &&
        options.pyrightPath !== "pyright"
      ) {
        record(
          warningFrom(
            "python-probe",
            error,
            `pyrightPath=${options.pyrightPath}`
          )
        )
      }
      return {
        filePath,
        diagnostics: [],
        text: "",
        skipped: diagnosticsSkipReason(error)
      }
    } finally {
      if (wroteTemp && owned) {
        await fsp.rm(tempFile, { force: true }).catch((error: unknown) => {
          record(warningFrom("temp-unlink", error, `left ${tempFile}`))
        })
      }
    }
  })
  return collected.length === 0 ? result : { ...result, warnings: collected }
}
