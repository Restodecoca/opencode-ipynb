import { formatHint, type TruncationHintKey } from "../../utils/i18n.js"
import type { CellExecutionSummary, RunResponse } from "../../domain/execution.js"
import { MAX_RUN_RESPONSE_CHARS } from "../../utils/limits.js"

export const truncateText = (
  text: string | undefined,
  maxChars: number,
  locale?: string,
  hintKey: TruncationHintKey = "output"
): string | undefined => {
  if (text === undefined) return undefined
  if (maxChars <= 0) return ""
  if (text.length <= maxChars) return text
  const suffix = "\n" + formatHint(
    hintKey,
    { paramName: "maxOutputChars", maxChars },
    locale
  )
  if (suffix.length >= maxChars) return text.slice(0, maxChars)
  const budget = Math.max(0, maxChars - suffix.length)
  return text.slice(0, budget) + suffix
}

export const truncateTraceback = (tb: ReadonlyArray<string>, maxChars: number): ReadonlyArray<string> => {
  const joined = tb.join("\n")
  if (joined.length <= maxChars) return tb
  const truncated = truncateText(joined, maxChars) ?? ""
  return [truncated]
}

export const cellSummaryChars = (summary: CellExecutionSummary): number =>
  (summary.stdout?.length ?? 0) +
  (summary.stderr?.length ?? 0) +
  (summary.resultPreview?.length ?? 0) +
  (summary.errors?.reduce(
    (total, err) =>
      total +
      err.ename.length +
      err.evalue.length +
      err.traceback.reduce((sum, line) => sum + line.length, 0),
    0
  ) ?? 0) +
  (summary.displayData?.reduce(
    (total, item) => total + item.mime.length + 24,
    0
  ) ?? 0)

export const truncateCellSummary = (
  summary: CellExecutionSummary,
  maxOutputChars: number
): CellExecutionSummary => {
  let remaining = Math.max(0, maxOutputChars)
  const take = (text: string | undefined): string | undefined => {
    const value = truncateText(text, remaining, undefined, "output")
    remaining = Math.max(0, remaining - (value?.length ?? 0))
    return value
  }
  const stdout = take(summary.stdout)
  const stderr = take(summary.stderr)
  const resultPreview = take(summary.resultPreview)
  const errors = summary.errors?.map((err: { ename: string; evalue: string; traceback: ReadonlyArray<string> }) => {
    const ename = take(err.ename) ?? "Error"
    const evalue = take(err.evalue) ?? ""
    const traceback = [...truncateTraceback(err.traceback, remaining)]
    remaining = Math.max(
      0,
      remaining - traceback.reduce((sum, line) => sum + line.length, 0)
    )
    return { ename, evalue, traceback }
  })
  const maxDisplayItems = Math.min(50, Math.floor(remaining / 24))
  const displayData =
    summary.displayData === undefined || maxDisplayItems <= 0
      ? undefined
      : summary.displayData.slice(0, maxDisplayItems).map((item) => {
          const mime =
            take(
              item.mime.length > 200
                ? `${item.mime.slice(0, 200)}... (truncated)`
                : item.mime
            ) ?? ""
          remaining = Math.max(0, remaining - 24)
          return { ...item, mime }
        })
  return {
    cellIndex: summary.cellIndex,
    status: summary.status,
    ...(summary.executionCount !== undefined ? { executionCount: summary.executionCount } : {}),
    ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
    ...(stdout !== undefined ? { stdout } : {}),
    ...(stderr !== undefined ? { stderr } : {}),
    ...(resultPreview !== undefined ? { resultPreview } : {}),
    ...(displayData !== undefined ? { displayData } : {}),
    ...(errors !== undefined ? { errors } : {})
  }
}

export const truncateRunResponse = (
  response: RunResponse,
  maxOutputChars: number
): RunResponse => {
  const summaries = response.outputs.slice(0, 1_000)
  const perSummaryReserve = 200
  const totalBudget = Math.min(
    MAX_RUN_RESPONSE_CHARS,
    Math.max(0, maxOutputChars) * Math.max(1, summaries.length)
  )
  const available = Math.max(
    summaries.length,
    totalBudget - perSummaryReserve * summaries.length
  )
  const fairShare = Math.max(1, Math.floor(available / Math.max(1, summaries.length)))
  let remaining = available
  const outputs = summaries.map((summary, index) => {
    const cellsLeft = Math.max(1, summaries.length - index)
    const share = Math.max(1, Math.floor(remaining / cellsLeft))
    const truncated = truncateCellSummary(
      summary,
      Math.max(1, Math.min(fairShare, share))
    )
    remaining = Math.max(0, remaining - cellSummaryChars(truncated))
    return truncated
  })
  let errorBudget = Math.min(maxOutputChars, Math.max(0, remaining))
  let error: RunResponse["error"] | undefined
  if (response.error !== undefined) {
    const ename = truncateText(response.error.ename, errorBudget) ?? "Error"
    errorBudget = Math.max(0, errorBudget - ename.length)
    const evalue = truncateText(response.error.evalue, errorBudget) ?? ""
    errorBudget = Math.max(0, errorBudget - evalue.length)
    const traceback = [...truncateTraceback(response.error.traceback, errorBudget)]
    error = {
      kind: response.error.kind,
      cellIndex: response.error.cellIndex,
      ename,
      evalue,
      traceback
    }
  }
  return {
    success: response.success,
    executedCells: response.executedCells.slice(0, 10_000),
    durationMs: response.durationMs,
    ...(response.saved !== undefined ? { saved: response.saved } : {}),
    outputs,
    ...(error !== undefined ? { error } : {})
  }
}

