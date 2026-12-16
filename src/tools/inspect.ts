import { sanitizeErrorText } from "../utils/markdown-safe.js"
import { z } from "zod"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import { Effect } from "effect"
import type { ToolContext } from "../tool.js"
import { buildServices, type NotebookServices } from "../services/index.js"
import {
  formatInspectSummary,
  analyzeMissingPackagesForPython,
  type MissingPackageCheck
} from "../services/NotebookInspectService.js"
import { errorToMessage, NotebookValidationError, PermissionDeniedError } from "../domain/errors.js"
import { isCancelled } from "../utils/abort.js"
import { assertReadPermission } from "./_readPermission.js"
import { permissionAliases } from "../services/PermissionService.js"
import { pythonInterpreterResources } from "../services/python/PythonService.js"
import { MAX_DIAGNOSTICS_METADATA } from "../utils/limits.js"
import type { WarningSink } from "../utils/warnings.js"

const args = {
  filePath: z.string().describe("Absolute or relative path to the .ipynb file"),
  includeMetadata: z.boolean().optional().describe("Include metadata summary in the output"),
  includeOutputsSummary: z
    .boolean()
    .optional()
    .default(true)
    .describe("Include per-cell output summary in the table"),
  maxCells: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of cells to include in the table (default 200)"),
  checkMissingPackages: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "If true, attempt to detect code cells that import packages which are not installed in the user's Python environment. Requires a working Python interpreter (see ipynb_doctor). Off by default to keep inspect fast."
    )
}

const assertNotCancelled = (
  signal: AbortSignal | undefined,
  filePath: string
): Effect.Effect<void, NotebookValidationError> =>
  Effect.suspend(() =>
    isCancelled(signal)
      ? Effect.fail(
          new NotebookValidationError({
            message: "the request was cancelled; nothing was changed",
            filePath,
            issues: ["the tool call was cancelled by the host"]
          })
        )
      : Effect.void
  )

const run = (
  services: NotebookServices,
  input: z.infer<z.ZodObject<typeof args>>,
  signal?: AbortSignal,
  warningSink?: WarningSink
) =>
  Effect.gen(function* () {
    yield* assertNotCancelled(signal, input.filePath)
    const summary = yield* services.inspect.inspect(input.filePath, {
      includeMetadata: input.includeMetadata ?? false,
      includeOutputsSummary: input.includeOutputsSummary ?? true,
      maxCells: input.maxCells ?? 200
    })
    yield* assertNotCancelled(signal, summary.filePath)
    let missingPackageWarnings: ReadonlyArray<string> = []
    let missingPackageCheck: MissingPackageCheck =
      input.checkMissingPackages === true ? "checked" : "not-requested"
    if (input.checkMissingPackages === true) {
      const probe = yield* services.python.probe({
        warningSink,
        ...(signal === undefined ? {} : { signal })
      })
      yield* assertNotCancelled(signal, summary.filePath)
      if (probe.from === "none") {
        const message =
          "Cannot check missing packages: no Python interpreter was found. Set the plugin `pythonPath` option or OPENCODE_IPYNB_PYTHON, or install `python` on PATH. See ipynb_doctor for details."
        return {
          error: true as const,
          message,
          metadata: {
            filePath: summary.filePath,
            displayPath: summary.displayPath,
            totalCells: summary.totalCells,
            truncated: summary.truncated,
            missingPackageCheck: "unavailable" as const,
            missingPackagesChecked: false,
            missingPackageWarnings: []
          }
        }
      }
      if (
        !pythonInterpreterResources(services.pythonPath).includes(
          probe.pythonPath
        )
      ) {
        yield* services.permission.ask({
          kind: "shell",
          action: "ipynb_inspect_python",
          patterns: [probe.pythonPath],
          always: [probe.pythonPath],
          metadata: { filePath: summary.filePath, pythonPath: probe.pythonPath }
        })
        yield* assertNotCancelled(signal, summary.filePath)
      }
      missingPackageWarnings = yield* analyzeMissingPackagesForPython(
        summary.notebook,
        probe.pythonPath,
        services.python.checkImport,
        services.python.checkImports,
        signal,
        warningSink
      )
      yield* assertNotCancelled(signal, summary.filePath)
      missingPackageCheck = "checked"
    }
    return {
      error: false as const,
      output: formatInspectSummary({
        ...summary,
        missingPackageWarnings,
        missingPackageCheck
      }),
      metadata: {
        filePath: summary.filePath,
        displayPath: summary.displayPath,
        totalCells: summary.totalCells,
        truncated: summary.truncated,
        missingPackageCheck,
        missingPackagesChecked: missingPackageCheck === "checked",
        missingPackageWarnings: (() => {
          let bytes = 0
          const out: string[] = []
          for (const warning of missingPackageWarnings.slice(
            0,
            MAX_DIAGNOSTICS_METADATA
          )) {
            if (bytes + warning.length > 200_000) break
            bytes += warning.length
            out.push(warning)
          }
          return out
        })()
      }
    }
  })

export const ipynbInspectTool = tool({
  description:
    "Inspect a Jupyter Notebook (.ipynb) and return a compact summary (kernel, language, cell counts, output/error/large-output stats, cell table) without dumping the full JSON.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      const readPath = await assertReadPermission(context, input.filePath)
      context.abort.throwIfAborted()
      if (
        input.checkMissingPackages === true &&
        services.pythonPathError !== undefined
      ) {
        const message = `Invalid pythonPath: ${services.pythonPathError}`
        return {
          title: `Inspect ${input.filePath} (error)`,
          output: `Error: ${sanitizeErrorText(message)}`,
          metadata: {
            error: true,
            message,
            missingPackageCheck: "unavailable",
            missingPackagesChecked: false
          }
        }
      }
      if (input.checkMissingPackages === true) {
        const configured = services.pythonPath
        const patterns = await permissionAliases(input.filePath, [
          context.directory,
          context.worktree
        ], { scope: context.pluginScope })
        try {
          await context.ask({
            permission: "shell",
            patterns: [
              ...pythonInterpreterResources(configured),
              ...patterns
            ],
            always: [...patterns],
            metadata: {
              filePath: input.filePath,
              action: "ipynb_inspect_missing_packages"
            }
          })
        } catch (err) {
          throw new PermissionDeniedError({
            message: err instanceof Error ? err.message : String(err),
            action: "shell",
            cause: err
          })
        }
        context.abort.throwIfAborted()
      }
      const result = await runToolEffect(
        run(services, { ...input, filePath: readPath }, context.abort, context.warningSink)
      )
      if (result.error) {
        return {
          title: `Inspect ${input.filePath} (error)`,
          output: `Error: ${sanitizeErrorText(result.message)}`,
          metadata: { ...result.metadata, error: true, message: result.message }
        }
      }
      return {
        title: `Inspect ${input.filePath}`,
        output: result.output,
        metadata: result.metadata
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: `Inspect ${input.filePath} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
