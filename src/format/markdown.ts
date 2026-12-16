import { truncate } from "../utils/truncate.js"
import { cellSource } from "../domain/notebook.js"
import type { CellRaw, CodeCellRaw, MarkdownCellRaw, RawCellRaw } from "../domain/cell.js"
import { formatOutputs, formatOutputsDetailed, boundJsonValue, normalizeMimeValue, type FormattedOutput, type OutputFormatOptions } from "./outputs.js"
import type { ToolAttachment } from "../tool.js"
import { formatAttachment } from "../utils/attachments.js"
import { isAttachableImageMime } from "../utils/mime.js"
import { codeFence } from "../utils/fence.js"
import { sanitizeTerminal } from "../utils/ansi.js"
import { truncateMarkdown } from "../utils/markdown-safe.js"
import { sanitizeAttachmentFilename } from "../utils/markdown-safe.js"
import { fenceLanguage } from "../utils/notebook-language.js"

export interface MarkdownReadOptions {
  readonly includeOutputs: boolean
  readonly includeErrors: boolean
  readonly includeMetadata: boolean
  readonly maxSourceChars: number
  readonly includeFullTraceback?: boolean | undefined
  readonly saveImages?: boolean | undefined
  readonly language?: string | undefined
  readonly output: Partial<OutputFormatOptions>
}

export interface FormattedCell {
  readonly rendered: string
  readonly attachments: ReadonlyArray<ToolAttachment>
}

const defaultReadOpts = (override: Partial<MarkdownReadOptions> = {}): MarkdownReadOptions => {
  const merged: MarkdownReadOptions = {
    includeOutputs: false,
    includeErrors: true,
    includeMetadata: false,
    maxSourceChars: 12_000,
    includeFullTraceback: undefined,
    saveImages: undefined,
    output: {},
    ...override
  }
  const outputOverrides: { -readonly [K in keyof OutputFormatOptions]?: OutputFormatOptions[K] } = {
    ...merged.output
  }
  if (merged.saveImages !== undefined) {
    outputOverrides.saveImages = merged.saveImages
  }
  if (merged.includeFullTraceback !== undefined) {
    outputOverrides.includeFullTraceback = merged.includeFullTraceback
  }
  if (Object.keys(outputOverrides).length === 0) {
    return merged
  }
  return {
    ...merged,
    output: outputOverrides
  }
}

interface CellCollector {
  attachments: ToolAttachment[]
}

const formatMetadata = (metadata: unknown, maxChars: number) =>
  truncate(
    JSON.stringify(boundJsonValue(metadata, Math.max(1, maxChars * 2)), null, 2),
    maxChars,
    {
      key: "json",
      paramName: "maxSourceChars"
    }
  )

const appendMetadata = (
  lines: string[],
  metadata: unknown,
  maxChars: number
): void => {
  const formatted = formatMetadata(metadata, maxChars)
  const fence = codeFence(formatted.text)
  lines.push("Metadata:")
  lines.push(`${fence}json`)
  lines.push(formatted.text)
  lines.push(fence)
}

const formatCodePreamble = (
  cell: CodeCellRaw,
  index: number,
  opts: MarkdownReadOptions
): string[] => {
  const lines: string[] = []
  lines.push(`### Cell [${index}]`)
  lines.push(`Type: code`)
  lines.push(`Execution: ${cell.execution_count ?? "not run"}`)
  if (opts.includeMetadata && Object.keys(cell.metadata).length > 0) {
    appendMetadata(lines, cell.metadata, opts.maxSourceChars)
  }
  const source = cellSource(cell)
  const t = truncate(sanitizeTerminal(source), opts.maxSourceChars, {
    key: "source",
    paramName: "maxSourceChars"
  })
  lines.push("")
  lines.push("Source:")
  const fence = codeFence(t.text)
  lines.push(`${fence}${fenceLanguage(opts.language)}`)
  lines.push(t.text)
  lines.push(fence)
  return lines
}

const visibleOutputs = (
  cell: CodeCellRaw,
  includeErrors: boolean
): Record<string, unknown>[] =>
  includeErrors
    ? cell.outputs
    : cell.outputs.filter((output) => output["output_type"] !== "error")

const errorOutputs = (
  cell: CodeCellRaw
): Record<string, unknown>[] =>
  cell.outputs.filter((output) => output["output_type"] === "error")

const appendOutputSection = (
  lines: string[],
  label: "Outputs" | "Errors",
  rendered: string
): void => {
  lines.push("")
  lines.push(`${label}:`)
  lines.push("")
  lines.push(rendered)
}

const formatCodeCell = (
  cell: CodeCellRaw,
  index: number,
  opts: MarkdownReadOptions
): string => {
  const lines = formatCodePreamble(cell, index, opts)
  if (opts.includeOutputs) {
    const formatted = formatOutputs(
      { ...cell, outputs: visibleOutputs(cell, opts.includeErrors) },
      opts.output
    )
    if (formatted && formatted !== "(no output)") {
      appendOutputSection(lines, "Outputs", formatted)
    }
  } else if (opts.includeErrors) {
    const errOutputs = errorOutputs(cell)
    if (errOutputs.length > 0) {
      appendOutputSection(
        lines,
        "Errors",
        formatOutputs(
          { ...cell, outputs: errOutputs },
          {
            ...opts.output,
            maxOutputChars: opts.output.maxOutputChars ?? 6_000
          }
        )
      )
    }
  }
  return lines.join("\n")
}

const formatCodeCellDetailed = async (
  cell: CodeCellRaw,
  index: number,
  opts: MarkdownReadOptions,
  collector: CellCollector
): Promise<string> => {
  const lines = formatCodePreamble(cell, index, opts)
  if (opts.includeOutputs) {
    const formatted: FormattedOutput = await formatOutputsDetailed(
      { ...cell, outputs: visibleOutputs(cell, opts.includeErrors) },
      opts.output
    )
    if (formatted.rendered && formatted.rendered !== "(no output)") {
      appendOutputSection(lines, "Outputs", formatted.rendered)
    }
    collector.attachments.push(...formatted.attachments)
  } else if (opts.includeErrors) {
    const errOutputs = errorOutputs(cell)
    if (errOutputs.length > 0) {
      const formatted: FormattedOutput = await formatOutputsDetailed(
        { ...cell, outputs: errOutputs },
        { ...opts.output, maxOutputChars: opts.output.maxOutputChars ?? 6_000 }
      )
      appendOutputSection(lines, "Errors", formatted.rendered)
      collector.attachments.push(...formatted.attachments)
    }
  }
  return lines.join("\n")
}

const formatTextCell = (
  cell: MarkdownCellRaw | RawCellRaw,
  index: number,
  opts: MarkdownReadOptions,
  type: "markdown" | "raw",
  fenced: boolean
): string => {
  const lines: string[] = []
  lines.push(`### Cell [${index}]`)
  lines.push(`Type: ${type}`)
  if (opts.includeMetadata && Object.keys(cell.metadata).length > 0) {
    appendMetadata(lines, cell.metadata, opts.maxSourceChars)
  }
  const source = cellSource(cell)
  const text = truncateMarkdown(
    sanitizeTerminal(source),
    opts.maxSourceChars,
    "\n... (source truncated, use maxSourceChars to increase)"
  )
  lines.push("")
  if (fenced) {
    const fence = codeFence(text)
    lines.push(fence)
    lines.push(text)
    lines.push(fence)
  } else {
    lines.push(text)
  }
  return lines.join("\n")
}

const shouldCollectCellAttachments = (opts: MarkdownReadOptions): boolean => {
  const includeImages = opts.output.includeImages
  if (includeImages === true) return true
  if (includeImages === false) return false
  return opts.saveImages === true || opts.output.saveImages === true
}

const collectCellAttachments = (
  cell: MarkdownCellRaw | RawCellRaw,
  opts: MarkdownReadOptions,
  collector: CellCollector
): void => {
  if (
    !shouldCollectCellAttachments(opts) ||
    cell.attachments === undefined
  ) {
    return
  }
  for (const [name, data] of Object.entries(cell.attachments)) {
    if (data === null || typeof data !== "object") continue
    for (const [mime, rawValue] of Object.entries(
      data as Record<string, unknown>
    )) {
      const value = normalizeMimeValue(mime, rawValue)
      if (isAttachableImageMime(mime) && typeof value === "string") {
        collector.attachments.push(
          formatAttachment(mime, value, sanitizeAttachmentFilename(name))
        )
      }
    }
  }
}

export const formatCellMarkdown = (
  cell: CellRaw,
  index: number,
  optsInput: Partial<MarkdownReadOptions> = {}
): string => {
  const opts = defaultReadOpts(optsInput)
  if (cell.cell_type === "code") {
    return formatCodeCell(cell, index, opts)
  }
  if (cell.cell_type === "markdown") {
    return formatTextCell(cell, index, opts, "markdown", false)
  }
  return formatTextCell(cell, index, opts, "raw", true)
}

export const formatCellMarkdownDetailed = async (
  cell: CellRaw,
  index: number,
  optsInput: Partial<MarkdownReadOptions> = {}
): Promise<FormattedCell> => {
  const opts = defaultReadOpts(optsInput)
  const collector: CellCollector = { attachments: [] }
  if (cell.cell_type === "code") {
    const rendered = await formatCodeCellDetailed(cell, index, opts, collector)
    return { rendered, attachments: collector.attachments }
  }
  const rendered =
    cell.cell_type === "markdown"
      ? formatTextCell(cell, index, opts, "markdown", false)
      : formatTextCell(cell, index, opts, "raw", true)
  collectCellAttachments(cell, opts, collector)
  return { rendered, attachments: collector.attachments }
}
