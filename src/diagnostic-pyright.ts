import * as path from "node:path"
import { sanitizeInline } from "./utils/markdown-safe.js"
import { type Warning, type WarningSink, warningFrom } from "./utils/warnings.js"
import {
  cellsAroundIndex,
  toCellPosition,
  type NotebookVirtualDocument
} from "./lsp.js"
import {
  probePyrightCommand,
  runPyright,
  type PyrightOutput
} from "./notebook-pyright.js"
import type {
  NotebookDiagnostic,
  NotebookDiagnosticsResult
} from "./notebook-diagnostics.js"
import { canonicalDiagnosticPath } from "./diagnostic-temp.js"

const MAX_ERRORS = 20
const MAX_OUTPUT_DETAIL = 500

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const outputDetail = (value: string): string => {
  const cleaned = sanitizeInline(value).trim()
  return cleaned.length > MAX_OUTPUT_DETAIL
    ? `${cleaned.slice(0, MAX_OUTPUT_DETAIL)}... (truncated)`
    : cleaned
}

const isPyrightOutput = (value: unknown): value is PyrightOutput => {
  if (!isRecord(value)) return false
  const general = value.generalDiagnostics
  if (general !== undefined) {
    if (!Array.isArray(general)) return false
    for (const item of general) {
      if (!isRecord(item)) return false
      if (typeof item.file !== "string") return false
      if (typeof item.message !== "string") return false
      if (item.severity !== undefined && typeof item.severity !== "string") return false
      if (item.rule !== undefined && typeof item.rule !== "string") return false
      if (item.range !== undefined) {
        if (!isRecord(item.range) || !isRecord(item.range.start)) return false
        const start = item.range.start
        if (typeof start.line !== "number" || typeof start.character !== "number") {
          return false
        }
        if (item.range.end !== undefined) {
          if (!isRecord(item.range.end)) return false
          if (
            typeof item.range.end.line !== "number" ||
            typeof item.range.end.character !== "number"
          ) {
            return false
          }
        }
      }
    }
  }
  if (value.summary !== undefined) {
    if (!isRecord(value.summary)) return false
    if (
      value.summary.filesAnalyzed !== undefined &&
      typeof value.summary.filesAnalyzed !== "number"
    ) {
      return false
    }
  }
  return true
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


export const runPyrightDiagnostics = async (params: {
  readonly filePath: string
  readonly document: NotebookVirtualDocument
  readonly displayPath: string
  readonly where: string
  readonly directory: string
  readonly tempFile: string
  readonly pyrightPath?: string | undefined
  readonly pythonPath?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly warningSink?: WarningSink | undefined
  readonly record: (warning: Warning) => void
}): Promise<NotebookDiagnosticsResult> => {
  const { filePath, document, directory, tempFile } = params
  const options = params
  const record = params.record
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
  const invalidOutput = (
    reason: string,
    detail?: string
  ): NotebookDiagnosticsResult => {
    record({
      source: "python-probe",
      message: reason,
      ...(detail === undefined ? {} : { detail })
    })
    return { filePath, diagnostics: [], text: "", skipped: "invalid-output" }
  }
  const stderr = outputDetail(outcome.stderr)
  if (outcome.code === null) {
    return invalidOutput(
      "pyright exited without a status code",
      stderr.length === 0 ? undefined : `stderr: ${stderr}`
    )
  }
  if (outcome.code !== 0 && outcome.code !== 1) {
    return invalidOutput(
      `pyright exited with unexpected status ${outcome.code}`,
      stderr.length === 0 ? undefined : `stderr: ${stderr}`
    )
  }
  if (stderr.length > 0) {
    return invalidOutput("pyright wrote unexpected stderr output", stderr)
  }
  let parsedValue: unknown
  try {
    parsedValue = JSON.parse(outcome.stdout)
  } catch (error) {
    record({
      source: "python-probe",
      message: "pyright returned malformed JSON",
      detail: error instanceof Error ? error.message : String(error)
    })
    return { filePath, diagnostics: [], text: "", skipped: "invalid-output" }
  }
  if (!isPyrightOutput(parsedValue)) {
    return invalidOutput("pyright returned invalid JSON output shape")
  }
  const parsed = parsedValue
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
  const displayPath = options.displayPath ?? filePath
  return {
    filePath,
    diagnostics,
    text: formatDiagnostics(diagnostics, options.where ?? displayPath, filePath)
  }
}
