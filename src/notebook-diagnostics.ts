import { isMissingPathError } from "./utils/fs-errors.js"
import { realpathSyncOrUndefined } from "./utils/fs-probe.js"
import { sanitizeInline } from "./utils/markdown-safe.js"
import { createHash } from "node:crypto"
import { constants as fsConstants, realpathSync, type Stats } from "node:fs"
import * as os from "node:os"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import {
  cellsAroundIndex,
  toCellPosition,
  type NotebookVirtualDocument
} from "./lsp.js"
import { PermissionDeniedError } from "./domain/errors.js"
import { type Warning, type WarningSink, warningFrom } from "./utils/warnings.js"
import { sanitizeNotebookText } from "./notebook-sanitize.js"
import {
  ShellCommandError,
  probePyrightCommand,
  runPyright,
  type PyrightOutput
} from "./notebook-pyright.js"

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

const MAX_ERRORS = 20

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

const formatDiagnostics = (
  diagnostics: ReadonlyArray<NotebookDiagnostic>,
  where: string,
  file: string
): string => {
  if (diagnostics.length === 0) return ""
  const lines = diagnostics.slice(0, MAX_ERRORS).map((diagnostic) => {
    const message =
      diagnostic.message.length > 2_000
        ? `${diagnostic.message.slice(0, 2_000)}... (truncated)`
        : diagnostic.message
    const safe = message
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
    return `ERROR [cell ${diagnostic.cellIndex}, line ${diagnostic.line + 1}:${diagnostic.character + 1}] ${safe}`
  })
  const more = diagnostics.length - MAX_ERRORS
  if (more > 0) lines.push(`... and ${more} more`)
  const escapedFile = sanitizeInline(file)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
  return `LSP errors detected in ${sanitizeInline(where)}, please fix:\n<diagnostics file="${escapedFile}">\n${lines.join("\n")}\n</diagnostics>`
}



const diagnosticNameFor = (realPath: string): string =>
  `opencode-ipynb-diag-${createHash("sha256").update(realPath).digest("hex").slice(0, 16)}.py`

const diagnosticHash = (filePath: string): string => {
  const real = realpathSyncOrUndefined(filePath) ?? path.resolve(filePath)
  return createHash("sha256").update(real).digest("hex").slice(0, 16)
}

const realFilePath = (filePath: string): string =>
  realpathSyncOrUndefined(filePath) ?? path.resolve(filePath)

const canonicalDiagnosticPath = (filePath: string): string => {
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

const withDiagnosticLock = async <T>(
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

const stripPythonComment = (line: string): string => {
  let quote: string | undefined
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (char === "\\") {
      escaped = true
      continue
    }
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "#") return line.slice(0, i)
  }
  return line
}

const lastSignificantLine = (
  source: string
): { readonly text: string; readonly index: number } | undefined => {
  const lines = source.split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const text = stripPythonComment(lines[index]!).trimEnd()
    if (text.trim().length > 0) return { text, index }
  }
  return undefined
}

const endsWithOpenConstruct = (source: string): boolean => {
  const last = lastSignificantLine(source)?.text ?? ""
  return last.endsWith(":") || last.endsWith("\\") || /[([{]$/.test(last)
}

const remapCellBoundary = (
  document: NotebookVirtualDocument,
  position: { cellIndex: number; line: number; character: number },
  rule?: string
): { cellIndex: number; line: number; character: number } => {
  if (rule !== undefined) return position
  if (
    position.line !== 0 ||
    position.character !== 0 ||
    position.cellIndex === 0
  ) {
    return position
  }
  const around = cellsAroundIndex(document, position.cellIndex)
  if (around === undefined) return position
  const previous = around.previous
  if (previous === undefined || previous.endLine !== around.current.startLine) {
    return position
  }
  if (endsWithOpenConstruct(previous.text)) {
    const last = lastSignificantLine(previous.text)
    return {
      cellIndex: previous.cellIndex,
      line: last?.index ?? 0,
      character: 0
    }
  }
  return position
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
      const pyrightProbe = probePyrightCommand(options.pyrightPath)
      if (!pyrightProbe.ok) {
        const expectedMissing =
          pyrightProbe.reason === "missing" &&
          (options.pyrightPath === undefined || options.pyrightPath === "pyright")
        if (!expectedMissing) {
          record(
            warningFrom(
              "python-probe",
              pyrightProbe.error,
              `pyrightPath=${options.pyrightPath ?? "pyright"}`
            )
          )
        }
        return {
          filePath,
          diagnostics: [],
          text: "",
          skipped: "pyright-not-found"
        }
      }
      const command = pyrightProbe.command
      const shell = pyrightProbe.shell
      const args = ["--outputjson"]
      const pythonPath = options.pythonPath
      if (pythonPath !== undefined && pythonPath.length > 0) {
        args.push("--pythonpath", pythonPath)
      }
      args.push(tempFile)
      const outcome = await runPyright(
        command,
        args,
        directory,
        options.timeoutMs ?? 15_000,
        options.signal,
        shell,
        options.warningSink
      )
      if (outcome.aborted) {
        return { filePath, diagnostics: [], text: "", skipped: "aborted" }
      }
      if (outcome.timedOut) {
        return { filePath, diagnostics: [], text: "", skipped: "timeout" }
      }
      if (outcome.code !== null && outcome.code > 1) {
        return { filePath, diagnostics: [], text: "", skipped: "invalid-output" }
      }
      let parsed: PyrightOutput
      try {
        parsed = JSON.parse(outcome.stdout) as PyrightOutput
      } catch {
        return { filePath, diagnostics: [], text: "", skipped: "invalid-output" }
      }
      const analyzed = parsed.summary?.filesAnalyzed
      if (typeof analyzed === "number" && analyzed === 0) {
        return { filePath, diagnostics: [], text: "", skipped: "not-analyzed" }
      }
      const diagnostics: NotebookDiagnostic[] = []
      for (const item of parsed.generalDiagnostics ?? []) {
        if (item.severity !== undefined && item.severity !== "error") continue
        const itemPath = path.isAbsolute(item.file)
          ? item.file
          : path.resolve(directory, item.file)
        if (canonicalDiagnosticPath(itemPath) !== canonicalDiagnosticPath(tempFile)) continue
        if (item.range === undefined) {
          diagnostics.push({
            cellIndex: -1,
            line: 1,
            character: 1,
            endLine: 1,
            endCharacter: 1,
            severity: "error",
            message: item.message ?? "pyright reported a file-level error",
            ...(item.rule === undefined ? {} : { rule: item.rule }),
            fileLevel: true
          })
          continue
        }
        const rawMapped = toCellPosition(
          document,
          item.range.start.line,
          item.range.start.character
        )
        if (!rawMapped) continue
        const mapped = remapCellBoundary(document, rawMapped, item.rule)
        const mappedEnd =
          item.range.end === undefined
            ? undefined
            : toCellPosition(
                document,
                item.range.end.line,
                item.range.end.character
              )
        const end =
          mappedEnd !== undefined && mappedEnd.cellIndex === mapped.cellIndex
            ? mappedEnd
            : { line: mapped.line, character: mapped.character + 1 }
        diagnostics.push({
          cellIndex: mapped.cellIndex,
          line: mapped.line,
          character: mapped.character,
          endLine: end.line,
          endCharacter: end.character,
          severity: "error",
          message:
            item.message.length > 2_000
              ? `${item.message.slice(0, 2_000)}... (truncated)`
              : item.message,
          ...(item.rule === undefined ? {} : { rule: item.rule.slice(0, 200) })
        })
      }
      if (
        diagnostics.length === 0 &&
        /config[\s\S]{0,120}(error|must|invalid|unrecognized|unsupported)/i.test(
          outcome.stderr
        )
      ) {
        return { filePath, diagnostics: [], text: "", skipped: "invalid-output" }
      }
      const displayPath = options.displayPath ?? filePath
      return {
        filePath,
        diagnostics,
        text: formatDiagnostics(diagnostics, options.where ?? displayPath, filePath)
      }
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
