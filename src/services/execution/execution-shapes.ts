import { Effect } from "effect"
import { CellIndexOutOfBoundsError } from "../../domain/errors.js"
import type { CellRaw, CodeCellRaw } from "../../domain/cell.js"
import type { CellExecutionSummary } from "../../domain/execution.js"
import { splitSourceLines, type NotebookRaw } from "../../domain/notebook.js"

const SPLIT_TEXT_MIMES = new Set([
  "application/javascript",
  "image/svg+xml"
])

const isSplittableMime = (key: string): boolean =>
  key.startsWith("text/") || SPLIT_TEXT_MIMES.has(key)

export type TextShape = "arrays" | "strings"

const shapeOfValue = (value: unknown): TextShape | undefined => {
  if (typeof value === "string") return "strings"
  if (Array.isArray(value)) return "arrays"
  return undefined
}

export const textShapeOfCell = (cell: CellRaw, fallback: TextShape): TextShape => {
  const evidences: TextShape[] = []
  if (cell.cell_type === "code") {
    for (const output of (cell as CodeCellRaw).outputs) {
      const text = shapeOfValue(output["text"])
      if (text !== undefined) evidences.push(text)
      const data = output["data"]
      if (data !== null && typeof data === "object" && !Array.isArray(data)) {
        for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
          if (!isSplittableMime(key)) continue
          const shape = shapeOfValue(value)
          if (shape !== undefined) evidences.push(shape)
        }
      }
    }
  }
  if (evidences.length > 0) {
    const arrays = evidences.filter((shape) => shape === "arrays").length
    return arrays * 2 >= evidences.length ? "arrays" : "strings"
  }
  if (Array.isArray(cell.source)) return "arrays"
  if (typeof cell.source === "string") return "strings"
  return fallback
}

export interface OutputTextShapes {
  readonly text: TextShape | undefined
  readonly data: ReadonlyMap<string, TextShape>
}

export type CellValueShapes = ReadonlyArray<OutputTextShapes>

export const captureValueShapes = (cell: CellRaw): CellValueShapes => {
  if (cell.cell_type !== "code") return []
  return (cell as CodeCellRaw).outputs.map((output) => {
    const data = new Map<string, TextShape>()
    const bundle = output["data"]
    if (bundle !== null && typeof bundle === "object" && !Array.isArray(bundle)) {
      for (const [key, value] of Object.entries(bundle as Record<string, unknown>)) {
        if (!isSplittableMime(key)) continue
        const shape = shapeOfValue(value)
        if (shape !== undefined) data.set(key, shape)
      }
    }
    return { text: shapeOfValue(output["text"]), data }
  })
}

const restoreDataShapes = (
  output: Record<string, unknown>,
  previous: OutputTextShapes | undefined,
  cellShape: TextShape
): Record<string, unknown> => {
  const outputType = output["output_type"]
  if (outputType !== "execute_result" && outputType !== "display_data") return output
  const data = output["data"]
  if (data === null || typeof data !== "object" || Array.isArray(data)) return output
  let next: Record<string, unknown> | undefined
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!isSplittableMime(key) || typeof value !== "string") continue
    if ((previous?.data.get(key) ?? cellShape) !== "arrays") continue
    if (next === undefined) next = { ...(data as Record<string, unknown>) }
    next[key] = splitSourceLines(value)
  }
  if (next === undefined) return output
  return { ...output, data: next }
}

export const restoreValueShapes = (
  outputs: ReadonlyArray<Record<string, unknown>>,
  previous: CellValueShapes | undefined,
  cellShape: TextShape
): Array<Record<string, unknown>> =>
  outputs.map((output, index) => {
    const prior = previous?.[index]
    if (typeof output["text"] === "string" && (prior?.text ?? cellShape) === "arrays") {
      return restoreDataShapes(
        { ...output, text: splitSourceLines(output["text"] as string) },
        prior,
        cellShape
      )
    }
    return restoreDataShapes(output, prior, cellShape)
  })

export const notebookTextShape = (notebook: NotebookRaw): TextShape => {
  const shapes = notebook.cells.map((cell) => textShapeOfCell(cell as CellRaw, "strings"))
  const arrays = shapes.filter((shape) => shape === "arrays").length
  return arrays * 2 >= shapes.length ? "arrays" : "strings"
}

export const notebookUsesLineArrays = (notebook: NotebookRaw): boolean =>
  notebookTextShape(notebook) === "arrays"

export const buildPersistedOutputs = (
  summary: CellExecutionSummary
): Array<Record<string, unknown>> => {
  if (summary.rawOutputs !== undefined && summary.rawOutputs.length > 0) {
    const raw = summary.rawOutputs.filter(
      (output) =>
        output !== null &&
        typeof output === "object" &&
        typeof (output as { output_type?: unknown }).output_type === "string"
    )
    if (raw.length > 0) return raw.map((output) => ({ ...output }))
  }
  const outputs: Array<Record<string, unknown>> = []
  if (summary.stdout !== undefined) {
    outputs.push({
      output_type: "stream",
      name: "stdout",
      text: summary.stdout
    })
  }
  if (summary.stderr !== undefined) {
    outputs.push({
      output_type: "stream",
      name: "stderr",
      text: summary.stderr
    })
  }
  if (summary.resultPreview !== undefined) {
    outputs.push({
      output_type: "execute_result",
      execution_count: summary.executionCount ?? null,
      data: { "text/plain": summary.resultPreview },
      metadata: {}
    })
  }
  if (summary.displayData !== undefined && summary.displayData.length > 0) {
    for (const item of summary.displayData) {
      outputs.push({
        output_type: "display_data",
        data: { [item.mime]: `(${item.sizeBytes} bytes, omitted by plugin)` },
        metadata: {}
      })
    }
  }
  if (summary.errors !== undefined && summary.errors.length > 0) {
    for (const err of summary.errors) {
      outputs.push({
        output_type: "error",
        ename: err.ename,
        evalue: err.evalue,
        traceback: [...err.traceback]
      })
    }
  }
  return outputs
}

export interface MergeShapeInputs {
  readonly fallback: TextShape
  readonly beforeShapes: ReadonlyMap<number, TextShape> | undefined
  readonly beforeValueShapes: ReadonlyMap<number, CellValueShapes> | undefined
}

export const mergeExecutedOutputs = (
  filePath: string,
  cells: ReadonlyArray<CellRaw>,
  executedCells: ReadonlyArray<number>,
  summaries: ReadonlyArray<CellExecutionSummary>,
  shapes: MergeShapeInputs
): Effect.Effect<Map<number, CodeCellRaw>, CellIndexOutOfBoundsError> =>
  Effect.gen(function* () {
    const summaryByIndex = new Map<number, CellExecutionSummary>()
    for (const summary of summaries) {
      if (!summaryByIndex.has(summary.cellIndex)) {
        summaryByIndex.set(summary.cellIndex, summary)
      }
    }
    const merged = new Map<number, CodeCellRaw>()
    for (const idx of executedCells) {
      if (idx < 0 || idx >= cells.length) {
        return yield* new CellIndexOutOfBoundsError({
          message: `runner reported executed cell ${idx} but notebook has ${cells.length} cells`,
          filePath,
          cellIndex: idx,
          total: cells.length
        })
      }
      const cell = cells[idx] as CellRaw
      if (cell.cell_type !== "code") continue
      const summary = summaryByIndex.get(idx)
      if (summary === undefined) continue
      const next: CodeCellRaw = {
        ...cell,
        outputs: restoreValueShapes(
          summary.rawOutputs ?? buildPersistedOutputs(summary),
          shapes.beforeValueShapes?.get(idx),
          shapes.beforeShapes?.get(idx) ?? shapes.fallback
        ) as CodeCellRaw["outputs"],
        execution_count:
          summary.executionCount !== undefined && summary.executionCount !== null
            ? summary.executionCount
            : null
      }
      merged.set(idx, next)
    }
    return merged
  })

