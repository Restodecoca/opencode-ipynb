import { sanitizeErrorText, sanitizeInline } from "../utils/markdown-safe.js"
import { codeFence } from "../utils/fence.js"
import { z } from "zod"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import type { ToolContext } from "../tool.js"
import { buildServices } from "../services/index.js"
import { errorToMessage } from "../domain/errors.js"
import { assertReadPermission } from "./_readPermission.js"

const args = {
  filePath: z.string().describe("Absolute or relative path to the .ipynb file"),
  cellIndex: z
    .number()
    .int()
    .nonnegative()
    .describe("0-based index of the cell to delete")
}

export const ipynbCellDeleteTool = tool({
  description:
    "Delete a cell from a Jupyter Notebook by index. Asks permission before writing. Returns the deleted cell's type, a short preview of its source, and the new total cell count.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      const readPath = await assertReadPermission(context, input.filePath)
      const result = await runToolEffect(
        services.edit.deleteCell(readPath, input.cellIndex)
      )
      const lines: string[] = []
      lines.push(
        `Deleted ${result.deletedType} cell at index [${result.deletedIndex}] from \`${sanitizeInline(result.displayPath)}\`.`
      )
      lines.push(`Total cells: ${result.totalCells}`)
      lines.push("")
      lines.push("**Deleted source (preview):**")
      const fence = codeFence(result.deletedPreview)
      lines.push(fence)
      lines.push(result.deletedPreview)
      lines.push(fence)
      return {
        title: `Delete cell ${input.cellIndex} of ${input.filePath}`,
        output: lines.join("\n"),
        metadata: {
          filePath: result.absPath,
          deletedIndex: result.deletedIndex,
          deletedType: result.deletedType,
          totalCells: result.totalCells,
          writeMode: result.writeMode,
          writeModeReason: result.writeModeReason
        }
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: `Delete cell ${input.cellIndex} of ${input.filePath} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
