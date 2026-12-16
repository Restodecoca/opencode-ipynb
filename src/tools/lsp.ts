import {
  sanitizeErrorText,
  sanitizeMarkdownInline,
  truncateMarkdown
} from "../utils/markdown-safe.js"
import { z } from "zod"
import {
  rethrowPermissionDenied,
  tool,
  type ToolContext
} from "../tool.js"
import {
  checkPyrightAvailability,
  confineRootForWorktree,
  diagnoseNotebook,
  diagnosticFallbackTempPath,
  diagnosticTempPath,
  probePyrightCommand
} from "../notebook-diagnostics.js"
import { loadNotebookDocument } from "../load-document.js"
import {
  materializeVirtualDocument,
  materializedPath,
  sidecarLeasePath
} from "../virtual-materialize/index.js"
import { probePythonPath } from "../plugin-options.js"
import { resolveToolOptions } from "./_resolveOptions.js"
import { errorToMessage, PermissionDeniedError } from "../domain/errors.js"
import { assertReadPermission } from "./_readPermission.js"
import { permissionAliases } from "../services/PermissionService.js"
import { isExecutableFile } from "../utils/fs/fs-probe.js"
import { MAX_READ_RESPONSE_CHARS } from "../utils/limits.js"
import { capDiagnosticMetadata } from "../utils/metadata.js"

const PYRIGHT_NOT_FOUND_MESSAGE =
  "pyright was not found. Install it (for example `uv tool install pyright` or `npm i -g pyright`) or set the plugin `pyrightPath` option."

const PYRIGHT_NOT_EXECUTABLE_MESSAGE =
  "pyright could not be executed. Check that the configured `pyrightPath` points to an executable file and that its permissions allow execution."

const args = {
  filePath: z.string().describe("Absolute or relative path to the .ipynb file"),
  operation: z
    .enum(["diagnostics", "materialize"])
    .optional()
    .default("diagnostics")
    .describe(
      "diagnostics runs pyright and maps errors to cells; materialize writes the notebook's virtual .py into the project so the lsp tool from opencode-v2-lsp-support can answer hover, goToDefinition, findReferences, and documentSymbol per cell"
    ),
  maxOutputChars: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of output characters to return (default 6000)")
}

export const ipynbLspTool = tool({
  description:
    "Run on-demand Python diagnostics (pyright) on a Jupyter Notebook, or materialize its virtual Python document for LSP navigation. Diagnostics are mapped back to cell/line positions. With operation='materialize', the tool writes a small .py sidecar next to the notebook and returns its path plus the cell-to-line map; then call the lsp tool from opencode-v2-lsp-support (hover, goToDefinition, findReferences, documentSymbol) on that path using 1-based line/character positions.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    context.abort.throwIfAborted()
    const pluginOpts = resolveToolOptions(context)
    const confineRoot = await confineRootForWorktree(
      context.worktree,
      context.warningSink
    )
    try {
      const approvedPath = await assertReadPermission(context, input.filePath)
      context.abort.throwIfAborted()
      let pythonPath: string | undefined
      if (input.operation !== "materialize") {
        const pythonProbe = probePythonPath(pluginOpts)
        if (!pythonProbe.ok) {
          const message = pythonProbe.error.message
          return {
            title: `ipynb_lsp ${input.filePath} (error)`,
            output: truncateMarkdown(
              `Error: ${sanitizeErrorText(`Invalid pythonPath: ${message}`)}`,
              Math.min(
                input.maxOutputChars ?? 6_000,
                MAX_READ_RESPONSE_CHARS
              ),
              "\n... (truncated)"
            ),
            metadata: { error: true, message }
          }
        }
        pythonPath = pythonProbe.path
      }
      const document = await loadNotebookDocument(
        {
          directory: context.directory,
          worktree: context.worktree,
          allowOutsideWorktree: pluginOpts.allowOutsideWorktree === true,
          options: pluginOpts,
          scope: context.pluginScope,
          warningSink: context.warningSink,
          resolvePython: input.operation !== "materialize",
          assertReadPermission: async (canonicalPath) => {
            if (canonicalPath !== approvedPath) {
              await assertReadPermission(context, canonicalPath)
              context.abort.throwIfAborted()
            }
          }
        },
        approvedPath
      )
      context.abort.throwIfAborted()
      const absolute = document.filePath
      if (document.languageId !== "python") {
        return {
          title: `ipynb_lsp ${input.filePath}`,
          output: truncateMarkdown(
            `ipynb_lsp currently supports Python notebooks only (detected language: ${sanitizeMarkdownInline(document.languageId)}).`,
            Math.min(
              input.maxOutputChars ?? 6_000,
              MAX_READ_RESPONSE_CHARS
            ),
            "\n... (truncated)"
          ),
          metadata: { filePath: absolute, notebookDiagnostics: [], skipped: "unsupported-language" }
        }
      }
      if (input.operation === "materialize") {
        context.abort.throwIfAborted()
        const materializeLspPaths = await permissionAliases(
          absolute,
          [context.directory, context.worktree],
          { scope: context.pluginScope }
        )
        try {
          await context.ask({
            permission: "lsp",
            patterns: [...materializeLspPaths],
            always: [...materializeLspPaths],
            metadata: { filePath: absolute, operation: "materialize" }
          })
        } catch (err) {
          throw new PermissionDeniedError({
            message: err instanceof Error ? err.message : String(err),
            action: "lsp",
            cause: err
          })
        }
        context.abort.throwIfAborted()
        const virtualPath = materializedPath(absolute, context.directory)
        const sidecarPaths = await permissionAliases(
          virtualPath,
          [context.directory, context.worktree],
          { scope: context.pluginScope }
        )
        const leasePath = await sidecarLeasePath(context.directory, {
          ...(context.warningSink === undefined
            ? {}
            : { warningSink: context.warningSink }),
          ...(context.pluginScope === undefined
            ? {}
            : { scope: context.pluginScope })
        })
        const leasePaths =
          leasePath === undefined
            ? []
            : await permissionAliases(leasePath, [context.directory, context.worktree], {
                scope: context.pluginScope
              })
        const editPaths = [...new Set([...sidecarPaths, ...leasePaths])]
        try {
          await context.ask({
            permission: "edit",
            patterns: editPaths,
            always: editPaths,
            metadata: { filePath: absolute, operation: "materialize" }
          })
        } catch (err) {
          throw new PermissionDeniedError({
            message: err instanceof Error ? err.message : String(err),
            action: "edit",
            cause: err
          })
        }
        context.abort.throwIfAborted()
        const materialized = await materializeVirtualDocument(
          document,
          context.directory,
          {
            signal: context.abort,
            ...(context.warningSink === undefined
              ? {}
              : { warningSink: context.warningSink }),
            ...(context.pluginScope === undefined
              ? {}
              : { scope: context.pluginScope })
          }
        )
        const lines = [
          `Virtual Python document: ${sanitizeMarkdownInline(materialized.path)}`,
          "Call the lsp tool from opencode-v2-lsp-support with this path. Positions are 1-based.",
          "Cell map:"
        ]
        for (const cell of materialized.cells) {
          const range =
            cell.startLine === cell.endLine
              ? `line ${cell.startLine}`
              : `lines ${cell.startLine}-${cell.endLine}`
          lines.push(`- cell ${cell.cellIndex} (${cell.cellType}): ${range}`)
        }
        const text = lines.join("\n")
        const max = Math.min(
          input.maxOutputChars ?? 6_000,
          MAX_READ_RESPONSE_CHARS
        )
        const output = truncateMarkdown(
          text,
          max,
          max >= MAX_READ_RESPONSE_CHARS
            ? "\n... (truncated: hard response limit reached)"
            : "\n... (truncated, use maxOutputChars to increase)"
        )
        return {
          title: `ipynb_lsp materialize ${input.filePath}`,
          output,
          metadata: {
            filePath: absolute,
            virtualPath: materialized.path,
            cells: materialized.cells.slice(0, 1_000),
            ...(materialized.warnings === undefined ||
            materialized.warnings.length === 0
              ? {}
              : { notebookWarnings: materialized.warnings })
          }
        }
      }
      const lspPaths = await permissionAliases(
        absolute,
        [context.directory, context.worktree],
        { scope: context.pluginScope }
      )
      try {
        await context.ask({
          permission: "lsp",
          patterns: [...lspPaths],
          always: [...lspPaths],
          metadata: { filePath: absolute, operation: "diagnostics" }
        })
      } catch (err) {
        throw new PermissionDeniedError({
          message: err instanceof Error ? err.message : String(err),
          action: "lsp",
          cause: err
        })
      }
      context.abort.throwIfAborted()
      const pyrightProbe = probePyrightCommand(pluginOpts.pyrightPath)
      const pyrightBinary = pyrightProbe.ok ? pyrightProbe.command : undefined
      const pyrightExists =
        pyrightBinary !== undefined && isExecutableFile(pyrightBinary)
      if (
        pyrightExists &&
        pyrightBinary !== undefined &&
        !lspPaths.includes(pyrightBinary)
      ) {
        const binaryPaths = await permissionAliases(
          pyrightBinary,
          [context.directory, context.worktree],
          { scope: context.pluginScope }
        )
        try {
          await context.ask({
            permission: "lsp",
            patterns: [...binaryPaths],
            always: [...binaryPaths],
            metadata: { filePath: absolute, operation: "diagnostics-pyright" }
          })
        } catch (err) {
          throw new PermissionDeniedError({
            message: err instanceof Error ? err.message : String(err),
            action: "lsp",
            cause: err
          })
        }
        context.abort.throwIfAborted()
      }
      const pyrightAvailability = await checkPyrightAvailability(
        pluginOpts.pyrightPath,
        pluginOpts.diagnosticsTimeoutMs,
        context.abort,
        context.warningSink === undefined ? undefined : { warningSink: context.warningSink }
      )
      context.abort.throwIfAborted()
      if (!pyrightAvailability.ok) {
        const skipped = pyrightAvailability.skipped
        return {
          title: `ipynb_lsp ${input.filePath}`,
          output:
            skipped === "pyright-not-found"
              ? PYRIGHT_NOT_FOUND_MESSAGE
              : skipped === "pyright-not-executable"
                ? PYRIGHT_NOT_EXECUTABLE_MESSAGE
                : skipped === "timeout"
                  ? `Diagnostics timed out after ${pluginOpts.diagnosticsTimeoutMs}ms; no conclusion was reached.`
                  : "Diagnostics were aborted; no conclusion was reached.",
          metadata: {
            filePath: absolute,
            notebookDiagnostics: [],
            skipped,
            ...(skipped === "pyright-not-found" ? {} : { error: true })
          }
        }
      }
      const tempFile = diagnosticTempPath(absolute)
      const fallbackTemp = diagnosticFallbackTempPath(absolute)
      const tempPaths = await permissionAliases(
        tempFile,
        [context.directory, context.worktree],
        { scope: context.pluginScope }
      )
      try {
        await context.ask({
          permission: "edit",
          patterns: [...tempPaths],
          always: [...tempPaths],
          metadata: { filePath: absolute, operation: "diagnostics-temp" }
        })
      } catch (err) {
        throw new PermissionDeniedError({
          message: err instanceof Error ? err.message : String(err),
          action: "edit",
          cause: err
        })
      }
      context.abort.throwIfAborted()
      const fallbackPaths = await permissionAliases(
        fallbackTemp,
        [context.directory, context.worktree],
        { scope: context.pluginScope }
      )
      const result = await diagnoseNotebook({
        filePath: absolute,
        document,
        displayPath: input.filePath,
        tempFilePath: tempFile,
        ownedTempFile: true,
        confineRoot,
        ...(context.warningSink === undefined
          ? {}
          : { warningSink: context.warningSink }),
        requestFallbackPermission: async () => {
          try {
            await context.ask({
              permission: "edit",
              patterns: [...fallbackPaths],
              always: [...fallbackPaths],
              metadata: {
                filePath: absolute,
                operation: "diagnostics-temp-fallback"
              }
            })
          } catch (err) {
            context.abort.throwIfAborted()
            throw new PermissionDeniedError({
              message: err instanceof Error ? err.message : String(err),
              action: "edit",
              cause: err
            })
          }
          context.abort.throwIfAborted()
        },
        ...(pythonPath === undefined ? {} : { pythonPath }),
        pyrightPath: pluginOpts.pyrightPath,
        timeoutMs: pluginOpts.diagnosticsTimeoutMs,
        signal: context.abort
      })
      if (result.skipped !== undefined) {
        const message =
          result.skipped === "pyright-not-found"
            ? PYRIGHT_NOT_FOUND_MESSAGE
            : result.skipped === "pyright-not-executable"
              ? PYRIGHT_NOT_EXECUTABLE_MESSAGE
              : result.skipped === "timeout"
              ? `Diagnostics timed out after ${pluginOpts.diagnosticsTimeoutMs}ms; no conclusion was reached.`
              : result.skipped === "aborted"
                ? "Diagnostics were aborted; no conclusion was reached."
                : result.skipped === "not-analyzed"
                  ? "pyright analyzed zero files. Its configuration likely excludes this sidecar; adjust `exclude`/`include` so diagnostics are meaningful."
                  : result.skipped === "temp-unwritable"
                    ? "Neither the notebook directory nor the system temp directory is writable for the diagnostics temp file."
                    : result.skipped === "unsafe-shell-command"
                      ? "Diagnostics were skipped: the pyright command or one of its arguments contains characters a shell would reinterpret (for example % or &). Rename pyright, or the notebook directory, so the command line is free of shell metacharacters."
                      : "Diagnostics failed (pyright returned invalid output or could not run); no conclusion was reached."
        return {
          title: `ipynb_lsp ${input.filePath}`,
          output: message,
          metadata: {
            filePath: absolute,
            notebookDiagnostics: [],
            skipped: result.skipped,
            error: result.skipped !== "pyright-not-found",
            ...(result.warnings === undefined
              ? {}
              : { warnings: result.warnings })
          }
        }
      }
      const max = Math.min(
        input.maxOutputChars ?? 6_000,
        MAX_READ_RESPONSE_CHARS
      )
      const output =
        truncateMarkdown(
          result.text,
          max,
          max >= MAX_READ_RESPONSE_CHARS
            ? "\n... (truncated: hard response limit reached)"
            : "\n... (truncated, use maxOutputChars to increase)"
        ) || "No errors found."
      return {
        title: `ipynb_lsp ${input.filePath}`,
        output,
        metadata: {
          filePath: absolute,
          notebookDiagnostics: capDiagnosticMetadata(result.diagnostics),
          ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
          ...(result.skipped === undefined ? {} : { skipped: result.skipped })
        }
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: `ipynb_lsp ${input.filePath} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
