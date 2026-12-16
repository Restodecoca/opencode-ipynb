import type { CellRaw } from "../../domain/cell.js"
import { cellSource, type NotebookRaw } from "../../domain/notebook.js"
import type { RunResponse } from "../../domain/execution.js"
import type { ExecutionRequest } from "./NotebookExecutionService.js"

export const skipReasonForCell = (cell: CellRaw): string | undefined => {
  if (cell.cell_type !== "code") return undefined
  if (!cellSource(cell).trim()) return "empty"
  const tags = cell.metadata["tags"]
  return Array.isArray(tags) && tags.includes("skip-execution")
    ? "skip-execution"
    : undefined
}

export const skippedWarmResponse = (
  notebook: NotebookRaw,
  request: ExecutionRequest
): RunResponse | undefined => {
  const total = notebook.cells.length
  let indexes: number[]
  if (request.mode === "all") {
    indexes = Array.from({ length: total }, (_, index) => index)
  } else if (request.mode === "cell" || request.mode === "from") {
    const index = request.cellIndex
    if (index === undefined || index < 0 || index >= total) return undefined
    indexes =
      request.mode === "cell"
        ? [index]
        : Array.from({ length: total - index }, (_, offset) => index + offset)
  } else {
    const start = request.start
    const end = request.end
    if (
      start === undefined ||
      end === undefined ||
      start < 0 ||
      end < 0 ||
      start > end ||
      start >= total
    ) {
      return undefined
    }
    const last = Math.min(end, total - 1)
    indexes = Array.from({ length: last - start + 1 }, (_, offset) => start + offset)
  }
  const codeIndexes = indexes.filter(
    (index) => notebook.cells[index]?.cell_type === "code"
  )
  if (codeIndexes.length === 0) {
    return {
      success: true,
      executedCells: [],
      durationMs: 0,
      saved: false,
      outputs: []
    }
  }
  if (
    codeIndexes.some((index) => {
      const cell = notebook.cells[index] as CellRaw
      return skipReasonForCell(cell) === undefined
    })
  ) {
    return undefined
  }
  return {
    success: true,
    executedCells: [],
    durationMs: 0,
    saved: false,
    outputs: codeIndexes.map((cellIndex) => ({
      cellIndex,
      status: "skipped" as const,
      durationMs: 0
    }))
  }
}

