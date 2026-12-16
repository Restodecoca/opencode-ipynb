import { type WarningSink, makeWarningSink } from "../../utils/warnings.js"
import type { ExecutionResult } from "./NotebookExecutionService.js"

export const makeExecutionResultTracker = (
  defaultSink: WarningSink | undefined,
  overrideSink: WarningSink | undefined
) => {
  const sink = makeWarningSink()
  const requestedSink = overrideSink ?? defaultSink
  const record = (warning: Parameters<WarningSink["add"]>[0]): void => {
    sink.add(warning)
    requestedSink?.add(warning)
  }
  const finish = (result: ExecutionResult): ExecutionResult => {
    const warnings = sink.drain()
    return warnings.length === 0 ? result : { ...result, warnings }
  }
  return { record, finish, requestedSink }
}
