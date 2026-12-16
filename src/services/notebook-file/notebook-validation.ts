import { Effect } from "effect"
import {
  NotebookParseError,
  NotebookValidationError
} from "../../domain/errors.js"
import {
  NotebookSchema,
  applyNotebookDefaults,
  type NotebookRaw
} from "../../domain/notebook.js"
import { safeParseJson } from "../../utils/json.js"

export const validateNotebookShape = (
  value: unknown,
  filePath: string
): Effect.Effect<NotebookRaw, NotebookValidationError> =>
  Effect.gen(function* () {
    const parsed = NotebookSchema.safeParse(value)
    if (!parsed.success) {
      const describe = (
        issue: { path: PropertyKey[]; message: string; code?: string; errors?: unknown },
        prefix: string
      ): string[] => {
        const path = [prefix, ...issue.path.map(String)].filter(Boolean).join(".")
        if (issue.code === "invalid_union" && Array.isArray(issue.errors)) {
          const nested = (issue.errors as Array<Array<{ path: PropertyKey[]; message: string; code?: string; errors?: unknown }>>)
            .flat()
            .flatMap((inner) => describe(inner, path))
          return nested.length > 0 ? nested : [`${path || "<root>"}: ${issue.message}`]
        }
        return [`${path || "<root>"}: ${issue.message}`]
      }
      const issues = parsed.error.issues.flatMap((issue) => describe(issue, ""))
      return yield* new NotebookValidationError({
        message: "schema validation failed",
        filePath,
        issues
      })
    }
    const data = parsed.data
    if (data.nbformat < 4) {
      return yield* new NotebookValidationError({
        message: `unsupported nbformat ${data.nbformat} (must be >= 4)`,
        filePath,
        issues: [`nbformat ${data.nbformat} < 4`]
      })
    }
    for (const [idx, cell] of data.cells.entries()) {
      if (cell.cell_type === "code") {
        if (typeof cell.execution_count !== "number" && cell.execution_count !== null) {
          return yield* new NotebookValidationError({
            message: `code cell at index ${idx} has invalid execution_count`,
            filePath,
            issues: [`cells[${idx}].execution_count`]
          })
        }
      }
    }
    return data
  })

export const parseAndValidateNotebook = (
  text: string,
  filePath: string
): Effect.Effect<NotebookRaw, NotebookParseError | NotebookValidationError> =>
  Effect.gen(function* () {
    const raw = yield* safeParseJson(text, filePath)
    yield* validateNotebookShape(raw, filePath)
    return applyNotebookDefaults(raw)
  })
