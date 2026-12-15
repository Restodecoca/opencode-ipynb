import { Effect } from "effect"
import { NotebookValidationError } from "../domain/errors.js"
import type { NotebookRaw } from "../domain/notebook.js"
import {
  MAX_JSON_DEPTH,
  stringifyNotebook,
  rewriteNotebookTextDetailed,
  type NotebookFormat,
  type RewriteResult
} from "../utils/json.js"
import { jsonEqual } from "../utils/json-patch.js"
import { MAX_NOTEBOOK_BYTES } from "../utils/limits.js"

export const serializeNotebookForWrite = (
  notebook: NotebookRaw,
  filePath: string,
  format: NotebookFormat,
  previousText: string | undefined
): Effect.Effect<RewriteResult, NotebookValidationError> =>
  Effect.gen(function* () {
    const rewrite = yield* Effect.try({
      try: () =>
        previousText === undefined
          ? ({ text: stringifyNotebook(notebook, format), mode: "fallback" } satisfies RewriteResult)
          : rewriteNotebookTextDetailed(previousText, notebook, format),
      catch: (error) =>
        new NotebookValidationError({
          message:
            error instanceof RangeError
              ? `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
              : `the notebook cannot be serialized to JSON: ${error instanceof Error ? error.message : String(error)}`,
          filePath,
          issues: [
            error instanceof RangeError
              ? "reduce the nesting of the metadata or output values and retry"
              : "remove values JSON cannot represent (undefined, BigInt, cyclic references) and retry"
          ]
        })
    })
    if (rewrite.reason === "too-deep") {
      return yield* new NotebookValidationError({
        message: `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`,
        filePath,
        issues: [
          "reduce the nesting of the metadata or output values and retry"
        ]
      })
    }
    if (rewrite.mode === "fallback" && rewrite.reason === "verification-failed") {
      return yield* new NotebookValidationError({
        message:
          "the notebook cannot be serialized without changing its values",
        filePath,
        issues: [
          "remove numbers outside the finite IEEE-754 range and other values JSON cannot represent, then retry"
        ]
      })
    }
    const serialized = rewrite.text
    if (rewrite.mode === "fallback") {
      let verified = false
      try {
        verified = jsonEqual(JSON.parse(serialized), notebook)
      } catch (error) {
        return yield* new NotebookValidationError({
          message:
            "the notebook cannot be serialized without changing its values",
          filePath,
          issues: [
            `serialized notebook is not valid JSON: ${
              error instanceof Error ? error.message : String(error)
            }`
          ]
        })
      }
      if (!verified) {
        return yield* new NotebookValidationError({
          message:
            "the notebook cannot be serialized without changing its values",
          filePath,
          issues: [
            "remove values JSON cannot represent (non-finite numbers, Date, Map, Set, BigInt, functions, symbols) and retry"
          ]
        })
      }
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_NOTEBOOK_BYTES) {
      return yield* new NotebookValidationError({
        message: `refusing to write a notebook larger than ${MAX_NOTEBOOK_BYTES} bytes`,
        filePath,
        issues: ["split the notebook or reduce large outputs"]
      })
    }
    return rewrite
  })
