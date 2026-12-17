import { realpathSync } from "node:fs"
import * as path from "node:path"
import { PermissionDeniedError } from "./domain/errors.js"
import { type Warning, type WarningSink, warningFrom } from "./utils/warnings.js"
import type { NotebookVirtualDocument } from "./lsp.js"
import { sanitizeNotebookText } from "./notebook-sanitize.js"
import { ShellCommandError } from "./notebook-pyright.js"
import {
  diagnosticFallbackTempPath,
  diagnosticNameFor,
  pinnedDirectoryRoot,
  scavengeStaleDiagnosticTemps,
  withDiagnosticLock
} from "./diagnostic-temp.js"
import { runPyrightDiagnostics } from "./diagnostic-pyright.js"
import { pathInside } from "./utils/paths.js"
import {
  isNativeErrorCode,
  openPinnedDirectoryNative,
  writeFileAtRootNative,
  type NativePinnedDirectory
} from "./utils/fs/native-fs.js"

export {
  checkPyrightAvailability,
  ShellCommandError,
  hasShellMetacharacters,
  isPyrightAvailable,
  probePyrightCommand,
  resolvePyrightCommand,
  shellCommandRefusal,
  type PyrightAvailabilityOptions,
  type PyrightAvailabilityResult,
  type PyrightUnavailableReason
} from "./notebook-pyright.js"
export { sanitizeNotebookText } from "./notebook-sanitize.js"
export { diagnosticFallbackTempPath, diagnosticTempPath, confineRootForWorktree } from "./diagnostic-temp.js"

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
  readonly confineRoot?: string | undefined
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
  const lexicalFile = path.resolve(filePath)
  const useLexical =
    options.confineRoot !== undefined &&
    pathInside(options.confineRoot, lexicalFile)
  let resolvedFile = lexicalFile
  if (!useLexical) {
    try {
      resolvedFile = realpathSync.native(filePath)
    } catch (error) {
      record(warningFrom("path-resolution", error, `resolving ${filePath}`))
    }
  }
  const directory = path.dirname(resolvedFile)
  const explicitTemp = options.tempFilePath
  const owned = options.ownedTempFile === true || explicitTemp === undefined
  let tempFile =
    explicitTemp ?? path.join(path.dirname(resolvedFile), diagnosticNameFor(resolvedFile))
  if (owned) {
    await scavengeStaleDiagnosticTemps(directory, {
      warningSink: { add: record, drain: () => [] },
      ...(options.confineRoot === undefined
        ? {}
        : { confineRoot: options.confineRoot })
    })
  }
  const result: NotebookDiagnosticsResult = await withDiagnosticLock(tempFile, async () => {
    if (options.signal?.aborted) {
      return { filePath, diagnostics: [], text: "", skipped: "aborted" as const }
    }
    const notify = (context: string, error: unknown): void => {
      record(warningFrom("temp-unlink", error, context))
    }
    const closePinned = (dir: NativePinnedDirectory | undefined, label: string): void => {
      if (dir === undefined) return
      try {
        dir.close()
      } catch (error) {
        notify(`closing diagnostics temp directory ${label}`, error)
      }
    }
    const normalizeDirectory = (value: string): string => {
      const resolved = path.resolve(value)
      return process.platform === "win32" ? resolved.toLowerCase() : resolved
    }
    let pinnedTempDirectory: string | undefined
    const openTemp = async (
      file: string,
      expectedText: string
    ): Promise<NativePinnedDirectory | undefined> => {
      const directory = path.dirname(path.resolve(file))
      const rootDirectory = pinnedDirectoryRoot(directory, options.confineRoot)
      if (rootDirectory === undefined) {
        throw Object.assign(
          new Error(
            `cannot determine a stable anchor for diagnostics temp directory ${directory}`
          ),
          { code: "EACCES" }
        )
      }
      let pinned: NativePinnedDirectory | undefined
      let expectedDirectory: string | undefined
      try {
        pinned = await openPinnedDirectoryNative(rootDirectory, directory, {
          notify: (context, error) => notify(context, error)
        })
        expectedDirectory = pinned.dirPath()
        await writeFileAtRootNative({
          rootPath: rootDirectory,
          targetPath: path.resolve(file),
          verifyPinnedDirectory: (pinnedDirectory) => {
            if (
              normalizeDirectory(pinnedDirectory) !==
              normalizeDirectory(expectedDirectory!)
            ) {
              throw Object.assign(
                new Error(
                  `diagnostics temp directory changed: ${pinnedDirectory}`
                ),
                { code: "ELOOP" }
              )
            }
          },
          content: expectedText,
          mode: 0o600,
          createOnly: !owned,
          noFollowFinal: true,
          verifyExisting: owned
            ? (stat) => {
                if (!stat.isFile) {
                  throw new TempFileError(
                    `refusing to open a non-regular temp file at ${file}`
                  )
                }
                if (stat.nlink > 1) {
                  throw new TempFileError(
                    `refusing to open a hardlinked temp file at ${file}`
                  )
                }
                const uid =
                  typeof process.getuid === "function" ? process.getuid() : undefined
                if (uid !== undefined && stat.uid !== uid) {
                  throw new TempFileError(
                    `refusing a temp file owned by another user: ${file}`
                  )
                }
                if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
                  throw new TempFileError(
                    `refusing a group/world-readable temp file: ${file}`
                  )
                }
              }
            : undefined,
          notify: (context, error) => notify(context, error)
        })
      } catch (error) {
        if (pinned !== undefined) closePinned(pinned, directory)
        if (error instanceof TempFileError) throw error
        if (!owned && isNativeErrorCode(error, "EEXIST")) {
          throw new TempFileError(
            `refusing to overwrite caller-supplied temp file: ${file}`
          )
        }
        if (isNativeErrorCode(error, "ELOOP")) {
          throw new TempFileError(`refusing to follow a symlink at ${file}`)
        }
        if (isNativeErrorCode(error, "EISDIR")) {
          throw new TempFileError(
            `refusing to open a non-regular temp file at ${file}`
          )
        }
        if (isNativeErrorCode(error, "EMLINK")) {
          throw new TempFileError(
            `refusing to open a hardlinked temp file at ${file}`
          )
        }
        throw error
      }
      if (owned && pinned !== undefined && expectedDirectory !== undefined) {
        pinnedTempDirectory = expectedDirectory
        return pinned
      }
      if (pinned !== undefined) closePinned(pinned, directory)
      return undefined
    }

    const text = sanitizeNotebookText(document)
    let tempDirectory: NativePinnedDirectory | undefined
    try {
      try {
        tempDirectory = await openTemp(tempFile, text)
      } catch (error) {
        if (error instanceof TempFileError) throw error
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
        if (options.signal?.aborted) {
          return { filePath, diagnostics: [], text: "", skipped: "aborted" as const }
        }
        tempFile = diagnosticFallbackTempPath(filePath)
        try {
          tempDirectory = await openTemp(tempFile, text)
        } catch (fallbackError) {
          if (fallbackError instanceof TempFileError) throw fallbackError
          const fallbackCode = (fallbackError as NodeJS.ErrnoException).code
          if (!owned) {
            throw new TempFileError(
              fallbackError instanceof Error
                ? fallbackError.message
                : String(fallbackError)
            )
          }
          throw new TempFileError(
            `${fallbackCode ?? "EIO"}: ${
              fallbackError instanceof Error
                ? fallbackError.message
                : String(fallbackError)
            }`
          )
        }
      }
      if (tempDirectory !== undefined && pinnedTempDirectory !== undefined) {
        let currentPinned: string
        try {
          currentPinned = tempDirectory.dirPath()
        } catch (error) {
          throw new TempFileError(
            `cannot verify diagnostics temp directory: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        }
        if (
          normalizeDirectory(currentPinned) !==
          normalizeDirectory(pinnedTempDirectory)
        ) {
          throw new TempFileError(
            `diagnostics temp directory changed: ${currentPinned}`
          )
        }
      }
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
      if (options.signal?.aborted) {
        return { filePath, diagnostics: [], text: "", skipped: "aborted" as const }
      }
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
      if (owned && tempDirectory !== undefined) {
        try {
          await tempDirectory.unlink(path.basename(tempFile))
        } catch (error) {
          record(warningFrom("temp-unlink", error, `left ${tempFile}`))
        }
      }
      closePinned(tempDirectory, path.dirname(tempFile))
    }
  })
  return collected.length === 0 ? result : { ...result, warnings: collected }
}
