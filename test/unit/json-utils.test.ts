import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import {
  DEFAULT_NOTEBOOK_FORMAT,
  detectNotebookFormat,
  rewriteNotebookTextDetailed,
  safeParseJson,
  stringifyNotebook
} from "../../src/utils/json.js"
import { JsonPatchFailure } from "../../src/utils/json-patch/index.js"

describe("safeParseJson", () => {
  it("parses valid JSON", async () => {
    const value = await Effect.runPromise(
      safeParseJson('{"cells": [], "nbformat": 4}', "/tmp/notebook.ipynb")
    )
    expect(value).toEqual({ cells: [], nbformat: 4 })
  })

  it("reports invalid JSON as a NotebookParseError with the file path", async () => {
    const error = await Effect.runPromise(
      safeParseJson("{ not json", "/tmp/broken.ipynb").pipe(Effect.flip)
    )
    expect(error._tag).toBe("NotebookParse")
    if (error._tag === "NotebookParse") {
      expect(error.filePath).toBe("/tmp/broken.ipynb")
      expect(error.message.length).toBeGreaterThan(0)
    }
  })
})

describe("notebook format helpers", () => {
  it("uses a single space when the second line is not indented", () => {
    const format = detectNotebookFormat('{\n"cells": [],\n"metadata": {}\n}\n')
    expect(format.unit).toBe(" ")
  })

  it("detects a tab indent", () => {
    const format = detectNotebookFormat('{\n\t"cells": []\n}\n')
    expect(format.unit).toBe("\t")
  })

  it("writes a trailing newline by default and omits it when requested", () => {
    const notebook = { cells: [], metadata: {}, nbformat: 4 }
    expect(stringifyNotebook(notebook).endsWith("\n")).toBe(true)
    expect(
      stringifyNotebook(notebook, {
        ...DEFAULT_NOTEBOOK_FORMAT,
        trailingNewline: false
      }).endsWith("\n")
    ).toBe(false)
  })
})

describe("rewriteNotebookTextDetailed", () => {
  it("throws JsonPatchFailure with the parse failure detail for malformed previous text", () => {
    expect(() =>
      rewriteNotebookTextDetailed(
        "{ not json",
        { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 },
        DEFAULT_NOTEBOOK_FORMAT
      )
    ).toThrow(JsonPatchFailure)
    try {
      rewriteNotebookTextDetailed(
        "{ not json",
        { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 },
        DEFAULT_NOTEBOOK_FORMAT
      )
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(JsonPatchFailure)
      if (error instanceof JsonPatchFailure) {
        expect(error.reason).toBe("parse-failed")
        expect(typeof error.detail).toBe("string")
        expect(error.detail?.length).toBeGreaterThan(0)
      }
    }
  })
})
