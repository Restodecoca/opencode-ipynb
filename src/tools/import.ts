import { sanitizeErrorText, sanitizeInline } from "../utils/markdown-safe.js"
import { z } from "zod"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import type { ToolContext } from "../tool.js"
import { buildServices } from "../services/index.js"
import { errorToMessage } from "../domain/errors.js"
import { assertReadPermission } from "./_readPermission.js"

const args = {
  filePath: z.string().describe("Absolute or relative path to the source text file (Jupytext percent .py)"),
  outputPath: z.string().describe("Absolute or relative path to the new .ipynb file"),
  format: z
    .enum(["percent"])
    .optional()
    .describe("Input format: Jupytext percent markers '# %%', '# %% [markdown]', '# %% [raw]' (default: percent)"),
  kernel: z.string().min(1).optional().describe("Kernel name for metadata.kernelspec (default: metadata.kernelspec.name from the supplied metadata argument when present, otherwise python3; overwrite=true does not preserve the replaced notebook's metadata or kernelspec)"),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Optional notebook metadata object merged with the kernel metadata"),
  overwrite: z.boolean().optional().describe("Allow replacing an existing output notebook (default: false); replacement uses only this call's arguments and does not preserve existing metadata or kernelspec")
}

export const ipynbImportTool = tool({
  description:
    "Import a Jupytext percent-format Python script (# %% cells, # %% [markdown], # %% [raw]) into a new Jupyter Notebook (nbformat 4.5). Reads the source after permission, generates unique cell ids, asks edit permission before writing the output atomically, and refuses to overwrite unless overwrite=true.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      const readPath = await assertReadPermission(context, input.filePath)
      const result = await runToolEffect(
        services.import.importNotebook(readPath, {
          outputPath: input.outputPath,
          format: input.format ?? "percent",
          ...(input.kernel === undefined ? {} : { kernel: input.kernel }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          overwrite: input.overwrite ?? false
        })
      )
      const counts = result.cellCounts
      const output = `${result.overwritten ? "Replaced" : "Imported"} notebook \`${sanitizeInline(result.displayPath)}\` from \`${sanitizeInline(result.sourceDisplayPath)}\` with ${result.cellCount} cell(s) (code: ${counts.code}, markdown: ${counts.markdown}, raw: ${counts.raw}; kernel: ${sanitizeInline(result.kernel)}).`
      return {
        title: `Import ${input.filePath} to ${input.outputPath}`,
        output,
        metadata: {
          filePath: result.absPath,
          displayPath: result.displayPath,
          sourcePath: result.sourcePath,
          sourceDisplayPath: result.sourceDisplayPath,
          format: result.format,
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
        title: `Import ${input.filePath} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
