import * as path from "node:path"
import { z } from "zod"
import { CellIndexOutOfBoundsError, errorToMessage } from "../domain/errors.js"
import type { KernelConnection } from "../domain/execution.js"
import { buildServices, type NotebookServices } from "../services/index.js"
import { rethrowPermissionDenied, runToolEffect, tool, type ToolContext } from "../tool.js"
import { MAX_RUN_RESPONSE_CHARS } from "../utils/limits.js"
import { sanitizeErrorText } from "../utils/markdown-safe.js"
import { truncate } from "../utils/truncate.js"
import { assertReadPermission } from "./_readPermission.js"
import { resolveToolOptions } from "./_resolveOptions.js"

const common = {
  filePath: z.string().min(1).describe("Notebook whose persistent kernel to use."),
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  maxOutputChars: z.number().int().positive().max(MAX_RUN_RESPONSE_CHARS).optional()
}
const limit = z.number().int().min(1).max(200).optional()
const index = z.number().int().nonnegative().optional()

export const executeRuntime = async (
  services: NotebookServices,
  context: ToolContext,
  input: z.infer<z.ZodObject<typeof common>>,
  runtime: Record<string, unknown>,
  connection?: KernelConnection,
  authorizedPath?: string
) => {
  const options = resolveToolOptions(context)
  if (!options.warmKernel) throw new Error("Enable warmKernel in the plugin options to use persistent kernels.")
  if (services.pythonPathError) throw new Error(`Invalid pythonPath: ${services.pythonPathError}`)
  const maxOutputChars = Math.min(input.maxOutputChars ?? options.defaultMaxOutputChars, MAX_RUN_RESPONSE_CHARS)
  const filePath = authorizedPath ?? await assertReadPermission(context, input.filePath)
  const result = await runToolEffect(services.execution.execute(filePath, {
    mode: "runtime",
    runtime,
    ...(connection === undefined ? {} : { connection }),
    cellIndex: undefined,
    start: undefined,
    end: undefined,
    kernel: undefined,
    workingDirectory: undefined,
    save: false,
    timeoutMs: input.timeoutMs ?? options.defaultTimeoutMs,
    maxOutputChars
  }, {
    signal: context.abort,
    aliasPath: path.resolve(context.directory, input.filePath),
    ...(context.warningSink === undefined ? {} : { warningSink: context.warningSink })
  }))
  if (result.response.runtime === undefined) throw new Error("Kernel helper did not return runtime data.")
  return { result, runtime: result.response.runtime, maxOutputChars }
}

const runtimeTool = (action: string, description: string, extra: z.ZodRawShape = {}) => {
  const args = { ...extra, ...common }
  const schema = z.object(args)
  const title = `ipynb_${action}`
  return tool({
    description: `${description} Requires warmKernel=true. Does not write the notebook.`,
    args,
    async execute(rawInput, context) {
      try {
        const input = schema.parse(rawInput)
        const { filePath, timeoutMs, maxOutputChars, ...params } = input
        const options: Record<string, unknown> = { ...params, action }
        if (action === "debug" && ["start", "breakpoints"].includes(String(options.operation)) && options.cellIndex === undefined) {
          throw new Error(`${options.operation} requires cellIndex`)
        }
        const services = buildServices(context, { warningSink: context.warningSink })
        let authorizedPath: string | undefined
        if (action === "watch" && (options.start === undefined || options.end === undefined)) {
          if (!resolveToolOptions(context).warmKernel) {
            throw new Error("Enable warmKernel in the plugin options to use persistent kernels.")
          }
          authorizedPath = await assertReadPermission(context, filePath)
          let totalCells = 0
          try {
            const first = await runToolEffect(services.read.readCell(authorizedPath, 0, {
              includeOutputs: false,
              includeErrors: false,
              includeMetadata: false,
              maxSourceChars: 1,
              maxOutputChars: 1
            }))
            totalCells = first.totalCells
          } catch (error) {
            if (!(error instanceof CellIndexOutOfBoundsError) || error.total !== 0) throw error
          }
          if (totalCells === 0) {
            if (options.start !== undefined || options.end !== undefined) {
              throw new Error("watch requires at least one cell when start or end is explicit")
            }
            const empty = { executedCells: [], matchedCell: null }
            return {
              title,
              output: `\`\`\`json\n${JSON.stringify(empty)}\n\`\`\``,
              metadata: { filePath: authorizedPath, durationMs: 0, truncated: false }
            }
          }
          if (options.start === undefined) options.start = 0
          if (options.end === undefined) options.end = totalCells - 1
        }
        if (action === "watch" && Number(options.start) > Number(options.end)) {
          throw new Error("start must not exceed end")
        }
        const response = await executeRuntime(services, context, { filePath, timeoutMs, maxOutputChars }, options, undefined, authorizedPath)
        const { result, runtime } = response
        const data = result.executedCells.length ? { ...runtime, executedCells: result.executedCells } : runtime
        const text = JSON.stringify(data).replace(/`/g, "\\u0060")
        const rendered = truncate(text, response.maxOutputChars)
        return {
          title,
          output: `\`\`\`json\n${rendered.text}\n\`\`\``,
          metadata: {
            filePath: result.absPath,
            durationMs: result.durationMs,
            truncated: rendered.truncated,
            ...(typeof runtime.status === "string" ? { status: runtime.status } : {})
          }
        }
      } catch (error) {
        rethrowPermissionDenied(error)
        const message = errorToMessage(error)
        return { title: `${title} (error)`, output: `Error: ${sanitizeErrorText(message)}`, metadata: { error: true, message } }
      }
    }
  })
}

export const runtimeTools = {
  ipynb_variables: runtimeTool("variables", "Inspect live variables, types, shapes and bounded previews.", {
    name: z.string().optional().describe("Filter variable names by substring."),
    limit
  }),
  ipynb_eval: runtimeTool("eval", "Run scratch Python in this kernel and return its output. Changes to variables persist.", {
    code: z.string().min(1).describe("Python code or expression to execute.")
  }),
  ipynb_state: runtimeTool("state", "Compare current cells to their last executions and identify potentially stale results."),
  ipynb_profile: runtimeTool("profile", "Report per-cell timings from recent executions in this kernel.", { limit }),
  ipynb_history: runtimeTool("history", "List recent notebook and scratch executions in order.", { limit }),
  ipynb_watch: runtimeTool("watch", "Execute cells in order until a Python expression is true. The optional range is inclusive and zero-based.", {
    expression: z.string().min(1).describe("Python condition evaluated after each executed cell."),
    start: index,
    end: index
  }),
  ipynb_debug: runtimeTool("debug", "Inspect the latest exception (postmortem) or debug a cell interactively. Start executes the cell and returns on pause or completion. Resume or stop to release it.", {
    operation: z.enum(["postmortem", "start", "breakpoints", "status", "stack", "variables", "next", "stepIn", "stepOut", "continue", "stop"]),
    cellIndex: index.describe("Zero-based cell to execute or set breakpoints on."),
    lines: z.array(z.number().int().positive()).max(200).optional().describe("One-based breakpoint lines. An empty list clears them."),
    frameId: index,
    variablesReference: index,
    limit
  })
}
