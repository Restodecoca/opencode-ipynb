import { sanitizeErrorText, sanitizeInline } from "../utils/markdown-safe.js"
import { z } from "zod"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import type { ToolContext } from "../tool.js"
import { buildServices } from "../services/index.js"
import { errorToMessage } from "../domain/errors.js"

const cell = z.object({
  cellType: z
    .enum(["code", "markdown", "raw"])
    .optional()
    .describe("Cell type: code (default), markdown, or raw"),
  source: z.string().optional().describe("Cell source; omit or use an empty string for an empty cell"),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Optional per-cell metadata object"),
  tags: z.array(z.string()).optional().describe("Optional cell tags stored as metadata.tags")
})

const args = {
  filePath: z.string().describe("Absolute or relative path to the new .ipynb file"),
  cells: z
    .array(cell)
    .optional()
    .describe("Initial cells in order; each gets a unique nbformat 4.5 id (default: [])"),
  kernel: z.string().min(1).optional().describe("Kernel name for metadata.kernelspec (default: metadata.kernelspec.name from the supplied metadata argument when present, otherwise python3; overwrite=true does not preserve the replaced notebook's metadata or kernelspec)"),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Optional notebook metadata object merged with the kernel metadata"),
  overwrite: z.boolean().optional().describe("Allow replacing an existing notebook (default: false); replacement uses only this call's arguments and does not preserve existing metadata or kernelspec")
}

export const ipynbCreateTool = tool({
  description:
    "Create a new Jupyter Notebook (nbformat 4.5) with optional code, markdown, and raw cells, per-cell metadata/tags, and a kernel. Generates unique cell ids, validates the notebook, asks permission before writing, writes atomically, and refuses to overwrite an existing file unless overwrite=true.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      const cells = (input.cells ?? []).map((entry) => ({
        cellType: entry.cellType ?? ("code" as const),
        source: entry.source ?? "",
        ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
        ...(entry.tags === undefined ? {} : { tags: entry.tags })
      }))
      const result = await runToolEffect(
        services.create.create(input.filePath, {
          cells,
          ...(input.kernel === undefined ? {} : { kernel: input.kernel }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          overwrite: input.overwrite ?? false
        })
      )
      const counts = result.cellCounts
      const output = `${result.overwritten ? "Replaced" : "Created"} notebook \`${sanitizeInline(result.displayPath)}\` with ${result.cellCount} cell(s) (code: ${counts.code}, markdown: ${counts.markdown}, raw: ${counts.raw}; kernel: ${sanitizeInline(result.kernel)}).`
      return {
        title: `Create ${input.filePath}`,
        output,
        metadata: {
          filePath: result.absPath,
          displayPath: result.displayPath,
          cellCount: result.cellCount,
          cellCounts: counts,
          kernel: result.kernel,
          hasCodeCells: result.hasCodeCells,
          overwritten: result.overwritten,
          writeMode: result.writeMode,
          writeModeReason: result.writeModeReason
        }
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: `Create ${input.filePath} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
