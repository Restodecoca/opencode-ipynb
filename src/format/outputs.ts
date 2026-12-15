import { codePointLength, sliceCodePoints, truncate, truncatePreview } from "../utils/truncate.js"
import {
  humanBytes,
  isAttachableImageMime,
  isImageMime,
  imagePayloadBytes
} from "../utils/mime.js"
import { sanitizeTerminal } from "../utils/ansi.js"
import { codeFence } from "../utils/fence.js"
import { sanitizeInline, sanitizeMarkdownInline, truncateMarkdown } from "../utils/markdown-safe.js"
import { formatAttachment } from "../utils/attachments.js"
import { detectOutputKind } from "../domain/output.js"
import type { CellRaw } from "../domain/cell.js"
import type { NotebookRaw } from "../domain/notebook.js"
import { analyzeExecutionOrder } from "../utils/execution-order.js"
import type { ToolAttachment } from "../tool.js"
import { MAX_JSON_DEPTH } from "../utils/json-patch.js"

export interface OutputFormatOptions {
  readonly includeImages: boolean
  readonly hardCap?: boolean | undefined
  readonly saveImages?: boolean | undefined
  readonly maxOutputChars: number
  readonly maxTracebackChars: number
  readonly includeFullTraceback?: boolean | undefined
}

const defaultOpts = (override: Partial<OutputFormatOptions> = {}): OutputFormatOptions => ({
  includeImages: false,
  maxOutputChars: 6_000,
  maxTracebackChars: 8_000,
  ...override
})

const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null"

const wellFormedText = (text: string): string => {
  const candidate = text as { toWellFormed?: () => string }
  return typeof candidate.toWellFormed === "function"
    ? candidate.toWellFormed()
    : text
}

export interface FormattedOutput {
  readonly rendered: string
  readonly attachments: ReadonlyArray<ToolAttachment>
}

const imageNotice = (mime: string, value: string): string => {
  const bytes = imagePayloadBytes(mime, value)
  return `${sanitizeMarkdownInline(mime)}, ${humanBytes(bytes)}, omitted by default`
}

const boundedForSanitize = (text: string, max: number): string =>
  text.length <= max * 2 + 256 ? text : text.slice(0, max * 2 + 256)

const defineOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  })
}

export const boundJsonValue = (
  value: unknown,
  budget: number,
  depth = 0
): unknown => {
  if (budget <= 0 || depth > MAX_JSON_DEPTH) return "…"
  if (typeof value === "string") {
    return codePointLength(value) <= budget ? value : `${sliceCodePoints(value, budget)}…`
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    let left = budget
    for (const item of value) {
      if (left <= 0) {
        out.push(`… (${value.length - out.length} more items)`)
        break
      }
      const bounded = boundJsonValue(item, Math.max(1, left), depth + 1)
      out.push(bounded)
      left -= jsonText(bounded).length
    }
    return out
  }
  if (value !== null && typeof value === "object") {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString()
    }
    if (value instanceof Map) {
      return boundJsonValue(Object.fromEntries(value), budget, depth)
    }
    if (value instanceof Set) {
      return boundJsonValue([...value], budget, depth)
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    const out: Record<string, unknown> = {}
    let left = budget
    for (const key of keys) {
      if (left <= 0) {
        out["…"] = `${keys.length - Object.keys(out).length} more keys`
        break
      }
      const keyBudget = Math.max(1, left - 1)
      const boundedKey =
        codePointLength(key) <= keyBudget ? key : `${sliceCodePoints(key, keyBudget)}…`
      const bounded = boundJsonValue(
        record[key],
        Math.max(1, left - codePointLength(boundedKey) - 2),
        depth + 1
      )
      defineOwn(out, boundedKey, bounded)
      left -= codePointLength(jsonText(boundedKey)) + codePointLength(jsonText(bounded)) + 1
    }
    return out
  }
  return value
}

const formatStream = (text: string, max: number): string => {
  const t = truncate(sanitizeTerminal(boundedForSanitize(text, max)), max, {
    key: "stream",
    paramName: "maxOutputChars"
  })
  const fence = codeFence(t.text)
  return `${fence}\n${t.text}\n${fence}`
}

const outputTextToString = (value: unknown): string =>
  Array.isArray(value) ? value.map(String).join("") : String(value ?? "")

export const normalizeMimeValue = (mime: string, value: unknown): unknown => {
  if (!Array.isArray(value) || !value.every((part) => typeof part === "string")) {
    return value
  }
  const isJson =
    mime === "application/json" ||
    (mime.startsWith("application/") && mime.endsWith("+json"))
  return isJson ? value : outputTextToString(value)
}

const shouldSaveImage = (optsInput: Partial<OutputFormatOptions>): boolean => {
  if (optsInput.includeImages === true) {
    return true
  }
  if (optsInput.includeImages === undefined && optsInput.saveImages === true) {
    return true
  }
  return false
}

const formatDisplay = (
  data: Record<string, unknown>,
  opts: OutputFormatOptions
): string => {
  const lines: string[] = []
  for (const [mime, rawValue] of Object.entries(data)) {
    const value = normalizeMimeValue(mime, rawValue)
    if (isImageMime(mime)) {
      if (typeof value === "string") {
        if (opts.includeImages) {
          lines.push(
            `- ${sanitizeMarkdownInline(mime)}: (base64 omitted; use ipynb_read with includeImages=true for attachments)`
          )
        } else {
          lines.push(`- ${imageNotice(mime, value)}`)
        }
      } else {
        lines.push(`- ${sanitizeMarkdownInline(mime)}: (unsupported value type)`)
      }
    } else if (typeof value === "string") {
      const text = outputTextToString(value)
      const t = truncate(
        sanitizeTerminal(boundedForSanitize(text, opts.maxOutputChars)),
        opts.maxOutputChars,
        {
          key: "output",
          paramName: "maxOutputChars"
        }
      )
      lines.push(`- ${sanitizeMarkdownInline(mime)}:`)
      const fence = codeFence(t.text)
      lines.push(fence)
      lines.push(t.text)
      lines.push(fence)
    } else {
      const t = truncate(
        JSON.stringify(boundJsonValue(value, Math.max(1, opts.maxOutputChars * 2)), null, 2),
        opts.maxOutputChars,
        { key: "json", paramName: "maxOutputChars" }
      )
      const fence = codeFence(t.text)
      lines.push(`- ${sanitizeMarkdownInline(mime)}:`)
      lines.push(`${fence}json`)
      lines.push(t.text)
      lines.push(fence)
    }
  }
  return lines.join("\n")
}

interface DisplayCollector {
  attachments: ToolAttachment[]
}

const formatDisplayWithAttachments = async (
  data: Record<string, unknown>,
  opts: OutputFormatOptions,
  optsInput: Partial<OutputFormatOptions>,
  collector: DisplayCollector
): Promise<string> => {
  const lines: string[] = []
  for (const [mime, rawValue] of Object.entries(data)) {
    const value = normalizeMimeValue(mime, rawValue)
    if (isImageMime(mime)) {
      if (typeof value === "string") {
        if (shouldSaveImage(optsInput) && isAttachableImageMime(mime)) {
          const att = formatAttachment(mime, value)
          collector.attachments.push(att)
          lines.push(
            `- ${sanitizeMarkdownInline(mime)}: (attached as image, ${humanBytes(imagePayloadBytes(mime, value))})`
          )
        } else if (shouldSaveImage(optsInput)) {
          lines.push(
            `- ${sanitizeMarkdownInline(mime)}: (SVG cannot be attached; open the notebook output directly)`
          )
        } else {
          lines.push(`- ${imageNotice(mime, value)}`)
        }
      } else {
        lines.push(`- ${sanitizeMarkdownInline(mime)}: (unsupported value type)`)
      }
    } else if (typeof value === "string") {
      const text = outputTextToString(value)
      const t = truncate(
        sanitizeTerminal(boundedForSanitize(text, opts.maxOutputChars)),
        opts.maxOutputChars,
        {
          key: "output",
          paramName: "maxOutputChars"
        }
      )
      lines.push(`- ${sanitizeMarkdownInline(mime)}:`)
      const fence = codeFence(t.text)
      lines.push(fence)
      lines.push(t.text)
      lines.push(fence)
    } else {
      const t = truncate(
        JSON.stringify(boundJsonValue(value, Math.max(1, opts.maxOutputChars * 2)), null, 2),
        opts.maxOutputChars,
        { key: "json", paramName: "maxOutputChars" }
      )
      const fence = codeFence(t.text)
      lines.push(`- ${sanitizeMarkdownInline(mime)}:`)
      lines.push(`${fence}json`)
      lines.push(t.text)
      lines.push(fence)
    }
  }
  return lines.join("\n")
}

const formatError = (
  ename: string,
  evalue: string,
  traceback: ReadonlyArray<string>,
  maxChars: number,
  includeFullTraceback?: boolean
): string => {
  const cleaned = traceback.map(sanitizeTerminal).join("\n").trim()
  const lines: string[] = [
    `**${sanitizeMarkdownInline(ename)}**: ${sanitizeMarkdownInline(evalue)}`
  ]
  if (cleaned.length === 0) {
    return lines.join("\n")
  }
  if (includeFullTraceback) {
    lines.push("")
    const fence = codeFence(cleaned)
    lines.push(fence)
    lines.push(cleaned)
    lines.push(fence)
  } else {
    const t = truncate(cleaned, maxChars, { key: "hard", paramName: "" })
    lines.push("")
    const fence = codeFence(t.text)
    lines.push(fence)
    lines.push(t.text)
    lines.push(fence)
  }
  return lines.join("\n")
}

export const formatOutputs = (
  cell: CellRaw,
  optsInput: Partial<OutputFormatOptions> = {}
): string => {
  const opts = defaultOpts(optsInput)
  if (cell.cell_type !== "code") {
    return ""
  }
  const sections: string[] = []
  const stdoutParts: string[] = []
  const stderrParts: string[] = []
  const displaySections: string[] = []
  const resultSections: string[] = []
  const errorSections: string[] = []

  for (const out of cell.outputs) {
    const kind = detectOutputKind(out)
    if (kind === "stream") {
      const name = String(out["name"] ?? "")
      const text = outputTextToString(out["text"])
      if (name === "stderr") {
        stderrParts.push(text)
      } else {
        stdoutParts.push(text)
      }
    } else if (kind === "display_data") {
      const data = (out["data"] as Record<string, unknown> | undefined) ?? {}
      displaySections.push(formatDisplay(data, opts))
    } else if (kind === "execute_result") {
      const data = (out["data"] as Record<string, unknown> | undefined) ?? {}
      resultSections.push(formatDisplay(data, opts))
    } else if (kind === "error") {
      const ename = String(out["ename"] ?? "Error")
      const evalue = String(out["evalue"] ?? "")
      const traceback = Array.isArray(out["traceback"])
        ? (out["traceback"] as ReadonlyArray<unknown>).filter(
            (line): line is string => typeof line === "string"
          )
        : []
      errorSections.push(formatError(ename, evalue, traceback, opts.maxTracebackChars, opts.includeFullTraceback))
    }
  }

  const stdout = stdoutParts.join("")
  const stderr = stderrParts.join("")

  if (stdout) {
    sections.push(`- **stdout**:\n${formatStream(stdout, opts.maxOutputChars)}`)
  }
  if (stderr) {
    sections.push(`- **stderr**:\n${formatStream(stderr, opts.maxOutputChars)}`)
  }
  for (const d of displaySections) {
    sections.push(`- **display_data**:\n${d}`)
  }
  for (const r of resultSections) {
    sections.push(`- **execute_result**:\n${r}`)
  }
  for (const e of errorSections) {
    sections.push(`- **error**:\n${e}`)
  }

  if (sections.length === 0) {
    return "(no output)"
  }
  const rendered = sections.join("\n\n")
  return opts.includeFullTraceback === true
    ? wellFormedText(rendered.replace(/\r\n?/g, "\n"))
    : truncateMarkdown(
        rendered,
        opts.maxOutputChars,
        opts.hardCap === true
          ? "\n... (truncated: hard response limit reached)"
          : "\n... (truncated, use maxOutputChars to increase)"
      )
}

export const formatOutputsDetailed = async (
  cell: CellRaw,
  optsInput: Partial<OutputFormatOptions> = {}
): Promise<FormattedOutput> => {
  const opts = defaultOpts(optsInput)
  if (cell.cell_type !== "code") {
    return { rendered: "", attachments: [] }
  }
  const sections: string[] = []
  const stdoutParts: string[] = []
  const stderrParts: string[] = []
  const displaySections: string[] = []
  const resultSections: string[] = []
  const errorSections: string[] = []
  const collector: DisplayCollector = { attachments: [] }

  for (const out of cell.outputs) {
    const kind = detectOutputKind(out)
    if (kind === "stream") {
      const name = String(out["name"] ?? "")
      const text = outputTextToString(out["text"])
      if (name === "stderr") {
        stderrParts.push(text)
      } else {
        stdoutParts.push(text)
      }
    } else if (kind === "display_data") {
      const data = (out["data"] as Record<string, unknown> | undefined) ?? {}
      displaySections.push(await formatDisplayWithAttachments(data, opts, optsInput, collector))
    } else if (kind === "execute_result") {
      const data = (out["data"] as Record<string, unknown> | undefined) ?? {}
      resultSections.push(await formatDisplayWithAttachments(data, opts, optsInput, collector))
    } else if (kind === "error") {
      const ename = String(out["ename"] ?? "Error")
      const evalue = String(out["evalue"] ?? "")
      const traceback = Array.isArray(out["traceback"])
        ? (out["traceback"] as ReadonlyArray<unknown>).filter(
            (line): line is string => typeof line === "string"
          )
        : []
      errorSections.push(formatError(ename, evalue, traceback, opts.maxTracebackChars, opts.includeFullTraceback))
    }
  }

  const stdout = stdoutParts.join("")
  const stderr = stderrParts.join("")

  if (stdout) {
    sections.push(`- **stdout**:\n${formatStream(stdout, opts.maxOutputChars)}`)
  }
  if (stderr) {
    sections.push(`- **stderr**:\n${formatStream(stderr, opts.maxOutputChars)}`)
  }
  for (const d of displaySections) {
    sections.push(`- **display_data**:\n${d}`)
  }
  for (const r of resultSections) {
    sections.push(`- **execute_result**:\n${r}`)
  }
  for (const e of errorSections) {
    sections.push(`- **error**:\n${e}`)
  }

  if (sections.length === 0) {
    return { rendered: "(no output)", attachments: collector.attachments }
  }
  const rendered = sections.join("\n\n")
  return {
    rendered:
      opts.includeFullTraceback === true
        ? wellFormedText(rendered.replace(/\r\n?/g, "\n"))
        : truncateMarkdown(
            rendered,
            opts.maxOutputChars,
            opts.hardCap === true
              ? "\n... (truncated: hard response limit reached)"
              : "\n... (truncated, use maxOutputChars to increase)"
          ),
    attachments: collector.attachments
  }
}

export const formatNotebookDiagnostics = (notebook: NotebookRaw, filePath: string): string => {
  const lines: string[] = []
  lines.push(`Notebook: \`${sanitizeInline(filePath)}\``)
  lines.push(`nbformat: ${notebook.nbformat}${notebook.nbformat_minor !== undefined ? `.${notebook.nbformat_minor}` : ""}`)
  const ks = notebook.metadata.kernelspec
  if (ks) {
    lines.push(
      `kernel: ${sanitizeMarkdownInline(String(ks.display_name ?? ks.name ?? "?"))}`
    )
  }
  const li = notebook.metadata.language_info
  if (li) {
    lines.push(`language: ${sanitizeMarkdownInline(String(li.name))}`)
  }
  const codeCells = notebook.cells.filter((c) => c.cell_type === "code")
  const mdCells = notebook.cells.filter((c) => c.cell_type === "markdown")
  const rawCells = notebook.cells.filter((c) => c.cell_type === "raw")
  const withOutputs = codeCells.filter((c) => c.outputs.length > 0).length
  const withErrors = codeCells.filter((c) => c.outputs.some((o) => o["output_type"] === "error")).length
  const missingExec = codeCells.filter(
    (c) => c.execution_count === null || c.execution_count === undefined
  ).length
  const outOfOrder = analyzeExecutionOrder(notebook).length > 0 ? "yes" : "no"

  lines.push(`total cells: ${notebook.cells.length}`)
  lines.push(`code cells: ${codeCells.length}`)
  lines.push(`markdown cells: ${mdCells.length}`)
  lines.push(`raw cells: ${rawCells.length}`)
  lines.push(`cells with outputs: ${withOutputs}`)
  lines.push(`cells with errors: ${withErrors}`)
  lines.push(`execution counts missing: ${missingExec}`)
  lines.push(`execution counts out of order: ${outOfOrder}`)

  return lines.join("\n")
}

export const formatSourcePreview = (source: string, max: number): string => truncatePreview(source, max)
