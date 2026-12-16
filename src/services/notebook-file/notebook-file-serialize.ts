import { Effect } from "effect"
import { NotebookValidationError } from "../../domain/errors.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import {
  MAX_JSON_DEPTH,
  stringifyNotebook,
  rewriteNotebookTextDetailed,
  type NotebookFormat,
  type RewriteResult
} from "../../utils/json.js"
import { JsonPatchFailure, jsonEqual } from "../../utils/json-patch/index.js"
import { EscapedStringLimitError } from "../../utils/json-patch/model.js"
import { parseJsonDocument } from "../../utils/json-patch/parse.js"
import { MAX_NOTEBOOK_BYTES } from "../../utils/limits.js"

const failureFor = (
  error: unknown,
  filePath: string
): NotebookValidationError => {
  if (error instanceof NotebookValidationError) return error
  if (error instanceof JsonPatchFailure) {
    if (error.reason === "too-deep") {
      return new NotebookValidationError({
        message: `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`,
        filePath,
        issues: ["reduce the nesting of the metadata or output values and retry"]
      })
    }
    if (error.reason === "parse-failed") {
      return new NotebookValidationError({
        message: "the existing notebook is not valid JSON; refusing to rewrite it",
        filePath,
        issues: [
          "repair the existing JSON syntax or remove the file explicitly and retry"
        ]
      })
    }
    if (error.reason === "verification-failed") {
      return new NotebookValidationError({
        message: "the notebook cannot be serialized without changing its values",
        filePath,
        issues: [
          "remove numbers outside the finite IEEE-754 range and other values JSON cannot represent, then retry"
        ]
      })
    }
    const detail = error.detail ?? error.message
    if (detail.includes("non-finite")) {
      return new NotebookValidationError({
        message: "the notebook cannot be serialized without changing its values",
        filePath,
        issues: [
          "remove numbers outside the finite IEEE-754 range and other values JSON cannot represent, then retry"
        ]
      })
    }
    return new NotebookValidationError({
      message: `the notebook cannot be serialized to JSON: ${detail}`,
      filePath,
      issues: [
        "remove values JSON cannot represent (undefined, BigInt, cyclic references) and retry"
      ]
    })
  }
  if (error instanceof RangeError && !(error instanceof EscapedStringLimitError)) {
    return new NotebookValidationError({
      message: `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`,
      filePath,
      issues: ["reduce the nesting of the metadata or output values and retry"]
    })
  }
  const detail = error instanceof Error ? error.message : String(error)
  if (detail.includes("non-finite")) {
    return new NotebookValidationError({
      message: "the notebook cannot be serialized without changing its values",
      filePath,
      issues: [
        "remove values JSON cannot represent (non-finite numbers, Date, Map, Set, BigInt, functions, symbols) and retry"
      ]
    })
  }
  return new NotebookValidationError({
    message: `the notebook cannot be serialized to JSON: ${detail}`,
    filePath,
    issues: [
      "remove values JSON cannot represent (undefined, BigInt, cyclic references) and retry"
    ]
  })
}

export const serializeNotebookForWrite = (
  notebook: NotebookRaw,
  filePath: string,
  format: NotebookFormat,
  previousText: string | undefined
): Effect.Effect<RewriteResult, NotebookValidationError> =>
  Effect.gen(function* () {
    const rewrite = yield* Effect.try({
      try: () => {
        if (previousText === undefined) {
          const text = stringifyNotebook(notebook, format)
          const verified = parseJsonDocument(text)
          if (!jsonEqual(verified.value, notebook)) {
            throw new NotebookValidationError({
              message:
                "the notebook cannot be serialized without changing its values",
              filePath,
              issues: [
                "remove values JSON cannot represent (non-finite numbers, Date, Map, Set, BigInt, functions, symbols) and retry"
              ]
            })
          }
          return { text, mode: "fallback" } satisfies RewriteResult
        }
        return rewriteNotebookTextDetailed(previousText, notebook, format)
      },
      catch: (error) => failureFor(error, filePath)
    })
    const serialized = rewrite.text
    if (Buffer.byteLength(serialized, "utf8") > MAX_NOTEBOOK_BYTES) {
      return yield* new NotebookValidationError({
        message: `refusing to write a notebook larger than ${MAX_NOTEBOOK_BYTES} bytes`,
        filePath,
        issues: ["split the notebook or reduce large outputs"]
      })
    }
    return rewrite
  })
