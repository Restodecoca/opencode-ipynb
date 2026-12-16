import { randomUUID } from "node:crypto"
import type { CellRaw, CodeCellRaw, MarkdownCellRaw, RawCellRaw, Source } from "../../domain/cell.js"
import { formatSourceLike } from "../../domain/notebook.js"
import type { CellType } from "./NotebookEditService.js"

export const buildNewCell = (
  cellType: CellType,
  source: string,
  nbformatMinor: number,
  previousSource: Source | undefined
): CellRaw => {
  const id = nbformatMinor >= 5 ? { id: randomUUID() } : {}
  const shaped =
    previousSource === undefined ? source : formatSourceLike(previousSource, source)
  if (cellType === "code") {
    const cell: CodeCellRaw = {
      cell_type: "code",
      execution_count: null,
      ...id,
      metadata: {},
      outputs: [],
      source: shaped
    }
    return cell
  }
  if (cellType === "markdown") {
    const cell: MarkdownCellRaw = {
      cell_type: "markdown",
      ...id,
      metadata: {},
      source: shaped
    }
    return cell
  }
  const cell: RawCellRaw = {
    cell_type: "raw",
    ...id,
    metadata: {},
    source: shaped
  }
  return cell
}
