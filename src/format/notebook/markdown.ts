import { codeFence } from "../../utils/fence.js"
import { fenceLanguage } from "../../utils/notebook-language.js"

export const normalizeNewlines = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")

export interface MarkdownCellInput {
  readonly cell_type: "code" | "markdown" | "raw"
  readonly source: string
  readonly attachments?: ReadonlyArray<string> | undefined
}

export interface FormatMarkdownOptions {
  readonly includeOutputs?: boolean | undefined
  readonly wrapOutputsInDetails?: boolean | undefined
  readonly renderCellOutputs?: ((cellIndex: number) => string | undefined) | undefined
  readonly language?: string | undefined
}

const renderCell = (
  cell: MarkdownCellInput,
  cellIndex: number,
  options: FormatMarkdownOptions
): string[] => {
  const out: string[] = []
  if (cell.cell_type === "markdown") {
    out.push(normalizeNewlines(cell.source).replace(/\n$/, ""))
  } else if (cell.cell_type === "code") {
    const source = normalizeNewlines(cell.source).replace(/\n$/, "")
    const fence = codeFence(source)
    out.push(`${fence}${fenceLanguage(options.language)}`)
    out.push(source)
    out.push(fence)
  } else {
    const source = normalizeNewlines(cell.source).replace(/\n$/, "")
    const fence = codeFence(source)
    out.push(fence)
    out.push(source)
    out.push(fence)
    if (cell.attachments !== undefined && cell.attachments.length > 0) {
      out.push("")
      out.push(...cell.attachments)
    }
  }
  if (
    options.wrapOutputsInDetails &&
    cell.cell_type === "code" &&
    options.renderCellOutputs
  ) {
    const outputsText = options.renderCellOutputs(cellIndex)
    if (outputsText && outputsText !== "(no output)") {
      out.push("")
      out.push("<details>")
      out.push(`<summary>Outputs</summary>`)
      out.push("")
      out.push(outputsText)
      out.push("")
      out.push("</details>")
    }
  }
  out.push("")
  return out
}

export const formatNotebookAsMarkdown = (params: {
  cells: ReadonlyArray<MarkdownCellInput>
  includeOutputs?: boolean | undefined
  wrapOutputsInDetails?: boolean | undefined
  renderCellOutputs?: ((cellIndex: number) => string | undefined) | undefined
  language?: string | undefined
}): string => {
  const options: FormatMarkdownOptions = {
    includeOutputs: params.includeOutputs ?? false,
    wrapOutputsInDetails: params.wrapOutputsInDetails ?? false,
    renderCellOutputs: params.renderCellOutputs,
    language: params.language
  }
  const out: string[] = []
  params.cells.forEach((cell, idx) => {
    out.push(...renderCell(cell, idx, options))
  })
  return out.join("\n").replace(/\n+$/, "") + "\n"
}
