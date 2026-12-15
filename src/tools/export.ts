import { sanitizeErrorText, sanitizeInline } from "../utils/markdown-safe.js"
import { z } from "zod"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import type { ToolContext } from "../tool.js"
import { buildServices } from "../services/index.js"
import { errorToMessage } from "../domain/errors.js"
import { DEFAULT_MAX_EXPORT_CHARS } from "../utils/limits.js"
import { assertReadPermission } from "./_readPermission.js"

const args = {
  filePath: z.string().describe("Absolute or relative path to the .ipynb file"),
  format: z
    .enum(["markdown", "python", "summary"])
    .describe("Export format: markdown, python, or summary"),
  style: z
    .enum(["plain", "percent"])
    .optional()
    .describe(
      "For python exports: plain keeps simple comment blocks; percent uses Jupytext percent markers including '# %% [markdown]' and '# %% [raw]' (default: plain)"
    ),
  includeOutputs: z.boolean().optional().default(false).describe("For markdown: include outputs"),
  includeErrors: z
    .boolean()
    .optional()
    .default(true)
    .describe("For markdown: include error tracebacks (default: true)"),
  outputPath: z
    .string()
    .optional()
    .describe(
      "Optional path to write the export to (.md, .markdown, .py, .txt or .rst); any other extension is refused so an export cannot overwrite configuration or key material. If omitted, returns content in the tool output."
    ),
  maxExportChars: z
    .number()
    .int()
    .positive()
    .optional()
    .default(DEFAULT_MAX_EXPORT_CHARS)
    .describe("Maximum characters returned in the tool output (default 60000, hard-capped at 120000). Files are written in full except error tracebacks (8000 characters each) and attachment images beyond a cumulative 4 MiB budget, which are omitted with a notice.")
}

export const exportArgsSchema = z.object(args).superRefine((input, ctx) => {
  if (input.style !== undefined && input.format !== "python") {
    ctx.addIssue({
      code: "custom",
      message: "style is only supported when format='python'",
      path: ["style"]
    })
  }
})

export const ipynbExportTool = tool({
  description:
    "Export a Jupyter Notebook to markdown, python, or a textual summary. Python supports plain or Jupytext percent style (use style=\"percent\" for round-trippable # %% [markdown]/[raw] markers). Markdown exports without outputs prepend YAML front matter. Optionally write the result to a file (after permission).",
  args,
  async execute(rawInput: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const parsed = exportArgsSchema.safeParse(rawInput)
    if (!parsed.success) {
      const message = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")
      return {
        title: `Export ${String(rawInput.filePath ?? "")} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
    const input = parsed.data
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      const readPath = await assertReadPermission(context, input.filePath)
      const result = await runToolEffect(
        services.export.export(readPath, {
          format: input.format,
          includeOutputs: input.includeOutputs ?? false,
          includeErrors: input.includeErrors ?? true,
          outputPath: input.outputPath,
          maxExportChars: input.maxExportChars,
          ...(input.style === undefined ? {} : { style: input.style })
        })
      )
      const head = result.writtenTo
        ? `Exported ${result.cellCount} cells from \`${sanitizeInline(result.displayPath)}\` to \`${sanitizeInline(result.writtenTo ?? "")}\` (${result.format}).`
        : `Exported ${result.cellCount} cells from \`${sanitizeInline(result.displayPath)}\` as ${result.format} (no file written).`
      const body = input.outputPath ? `${head}\n\n(File written successfully.)` : `${head}\n\n${result.rendered}`
      return {
        title: `Export ${input.filePath} as ${input.format}`,
        output: body,
        metadata: {
          filePath: result.absPath,
          format: result.format,
          cellCount: result.cellCount,
          writtenTo: result.writtenTo,
          style: result.style,
          length: result.rendered.length
        }
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: `Export ${input.filePath} as ${input.format} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
