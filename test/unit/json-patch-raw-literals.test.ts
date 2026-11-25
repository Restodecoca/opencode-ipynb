import { describe, expect, it } from "bun:test"
import {
  rewriteNotebookTextDetailed,
  DEFAULT_NOTEBOOK_FORMAT
} from "../../src/utils/json.js"

const literal = `{
 "cells": [
  {
   "cell_type": "markdown",
   "metadata": {
    "big": 12345678901234567890,
    "version": 1.0,
    "escaped": "\\\\u0041"
   },
   "source": ["first"]
  },
  {
   "cell_type": "markdown",
   "metadata": { "tag": "b" },
   "source": ["second"]
  }
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 4
}
`

describe("JSON patch preserves raw literals", () => {
  it("keeps untouched literals when several array items change", () => {
    const notebook = JSON.parse(literal) as {
      cells: Array<{ source: string[] }>
    }
    notebook.cells[0]!.source = ["first changed"]
    notebook.cells[1]!.source = ["second changed"]
    const result = rewriteNotebookTextDetailed(
      literal,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result.mode).toBe("patched")
    expect(result.text).toContain("12345678901234567890")
    expect(result.text).toContain('"version": 1.0')
    expect(result.text).toContain('"escaped": "\\\\u0041"')
    expect(result.text).not.toContain("12345678901234567000")
  })

  it("preserves literals when a cell is moved", () => {
    const notebook = JSON.parse(literal) as { cells: unknown[] }
    notebook.cells.reverse()
    const result = rewriteNotebookTextDetailed(
      literal,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result.mode).toBe("patched")
    expect(result.text).toContain("12345678901234567890")
    expect(result.text).toContain('"version": 1.0')
  })

  it("moves a large cell array without quadratic matching", () => {
    const cells = Array.from({ length: 20_000 }, (_, index) => ({
      cell_type: "code",
      execution_count: null,
      metadata: { id: index },
      outputs: [],
      source: [`s${index}`]
    }))
    const text = JSON.stringify(
      { cells, metadata: {}, nbformat: 4, nbformat_minor: 4 },
      null,
      1
    )
    const notebook = JSON.parse(text) as { cells: unknown[] }
    notebook.cells.push(notebook.cells.shift())
    const started = performance.now()
    const result = rewriteNotebookTextDetailed(
      text,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result.mode).toBe("patched")
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("reports verification failure instead of returning unverified JSON", () => {
    const notebook = JSON.parse(literal) as Record<string, unknown>
    notebook["nonFinite"] = Infinity
    const result = rewriteNotebookTextDetailed(
      literal,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result.mode).toBe("fallback")
    expect(result.reason).toBe("verification-failed")
  })
})
