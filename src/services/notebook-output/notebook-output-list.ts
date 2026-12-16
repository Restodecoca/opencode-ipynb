import { Effect } from "effect"
import { normalizeMimeValue } from "../../format/outputs.js"
import { imagePayloadBytes, isImageMime } from "../../utils/mime.js"
import type { CellRaw, CodeCellRaw } from "../../domain/cell.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { NotebookOutputServiceShape, OutputListEntry } from "./NotebookOutputService.js"

const DEFAULT_OUTPUT_LIST_LIMIT = 50
const MAX_OUTPUT_LIST_LIMIT = 500

const paginate = <T>(
  entries: ReadonlyArray<T>,
  offset: number | undefined,
  limit: number | undefined
): { page: ReadonlyArray<T>; total: number; offset: number; limit: number } => {
  const total = entries.length
  const effectiveOffset = Math.max(0, Math.floor(offset ?? 0))
  const rawLimit = limit ?? DEFAULT_OUTPUT_LIST_LIMIT
  if (rawLimit <= 0) {
    const page =
      effectiveOffset >= total
        ? []
        : entries.slice(effectiveOffset, effectiveOffset + MAX_OUTPUT_LIST_LIMIT)
    return {
      page,
      total,
      offset: effectiveOffset,
      limit: Math.max(0, Math.min(MAX_OUTPUT_LIST_LIMIT, total - effectiveOffset))
    }
  }
  const effectiveLimit = Math.min(Math.max(1, Math.floor(rawLimit)), MAX_OUTPUT_LIST_LIMIT)
  const page = effectiveOffset >= total ? [] : entries.slice(effectiveOffset, effectiveOffset + effectiveLimit)
  return { page, total, offset: effectiveOffset, limit: effectiveLimit }
}

export const makeListOutputs = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape
): NotebookOutputServiceShape["listOutputs"] =>
  (filePath, offset, limit) =>
  Effect.gen(function* () {
    const abs = yield* pathSvc.resolve(filePath)
    yield* pathSvc.ensureInsideWorktree(abs)
    yield* pathSvc.ensureExists(abs)
    const notebook = yield* fileSvc.read(abs)
    const entries: OutputListEntry[] = []
    for (let i = 0; i < notebook.cells.length; i++) {
      const cell = notebook.cells[i] as CellRaw
      if (cell.cell_type !== "code") {
        continue
      }
      const code = cell as CodeCellRaw
      let totalBytes = 0
      let hasImage = false
      let hasError = false
      for (const out of code.outputs) {
        if (out["output_type"] === "error") {
          hasError = true
          const ename = out["ename"]
          const evalue = out["evalue"]
          const traceback = out["traceback"]
          if (typeof ename === "string") totalBytes += Buffer.byteLength(ename, "utf8")
          if (typeof evalue === "string") totalBytes += Buffer.byteLength(evalue, "utf8")
          if (Array.isArray(traceback)) {
            for (const line of traceback) {
              if (typeof line === "string") totalBytes += Buffer.byteLength(line, "utf8")
            }
          }
        }
        const data = out["data"] as Record<string, unknown> | undefined
        if (data) {
          for (const [k, rawValue] of Object.entries(data)) {
            const v = normalizeMimeValue(k, rawValue)
            if (isImageMime(k)) {
              hasImage = true
              if (typeof v === "string") {
                totalBytes += imagePayloadBytes(k, v)
              }
            } else if (typeof v === "string") {
              totalBytes += Buffer.byteLength(v, "utf8")
            } else {
              totalBytes += Buffer.byteLength(JSON.stringify(v), "utf8")
            }
          }
        }
        const text = out["text"]
        if (typeof text === "string") {
          totalBytes += Buffer.byteLength(text, "utf8")
        } else if (Array.isArray(text)) {
          for (const t of text) {
            if (typeof t === "string") {
              totalBytes += Buffer.byteLength(t, "utf8")
            }
          }
        }
      }
      entries.push({
        cellIndex: i,
        cellType: "code",
        outputCount: code.outputs.length,
        hasError,
        hasImage,
        totalBytes
      })
    }
    const { page, total, offset: effOffset, limit: effLimit } = paginate(entries, offset, limit)
    return {
      displayPath: pathSvc.toDisplay(abs),
      entries: page,
      total,
      offset: effOffset,
      limit: effLimit
    }
  })
