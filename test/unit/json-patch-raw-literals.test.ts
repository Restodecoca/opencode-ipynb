import { describe, expect, it } from "bun:test"
import {
  rewriteNotebookTextDetailed,
  DEFAULT_NOTEBOOK_FORMAT
} from "../../src/utils/json.js"
import {
  jsonEqual,
  patchJsonTextDetailed,
  type JsonTextStyle
} from "../../src/utils/json-patch/index.js"

const literal = `{
 "cells": [
  {
   "cell_type": "markdown",
   "metadata": {
    "big": 12345678901234567890,
    "float": 1.0,
    "exp": 1e400,
    "negzero": -0,
    "escaped": "\\u0041\\n",
    "raw": "\\ud800"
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

const style: JsonTextStyle = {
  unit: " ",
  newline: "\n",
  itemSeparator: ",",
  keySeparator: ": ",
  ensureAscii: false
}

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
    expect(result.text).toContain('"float": 1.0')
    expect(result.text).toContain('"exp": 1e400')
    expect(result.text).toContain('"negzero": -0')
    expect(result.text).toContain('"escaped": "\\u0041\\n"')
    expect(result.text).toContain('"raw": "\\ud800"')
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
    expect(result.text).toContain('"float": 1.0')
    expect(result.text).toContain('"exp": 1e400')
    expect(result.text).toContain('"negzero": -0')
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
    const started = process.cpuUsage()
    const result = rewriteNotebookTextDetailed(
      text,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result.mode).toBe("patched")
    const used = process.cpuUsage(started)
    expect((used.user + used.system) / 1000).toBeLessThan(2_000)
  })

  it("changes only the target numeric span", () => {
    const text = `{
 "a": 12345678901234567890,
 "b": 12345678901234567891,
 "c": -0,
 "d": 1.0
}\n`
    const notebook = JSON.parse(text) as Record<string, unknown>
    notebook["b"] = 7
    notebook["c"] = 0
    const result = rewriteNotebookTextDetailed(
      text,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result).toEqual({
      text: `{
 "a": 12345678901234567890,
 "b": 7,
 "c": 0,
 "d": 1.0
}\n`,
      mode: "patched"
    })
  })

  it("preserves whitespace, CRLF and escaped strings around a scalar edit", () => {
    const text = `{\r\n  "a":  1e400,\r\n  "b":  1.0,\r\n  "c": "\\u0041",\r\n  "d":  2\r\n}\r\n`
    const notebook = JSON.parse(text) as Record<string, unknown>
    notebook["d"] = 3
    const result = rewriteNotebookTextDetailed(
      text,
      notebook,
      DEFAULT_NOTEBOOK_FORMAT
    )
    expect(result).toEqual({
      text: `{\r\n  "a":  1e400,\r\n  "b":  1.0,\r\n  "c": "\\u0041",\r\n  "d":  3\r\n}\r\n`,
      mode: "patched"
    })
  })

  it("distinguishes negative zero from zero and preserves raw negative zero", () => {
    expect(jsonEqual(-0, 0)).toBe(false)
    expect(jsonEqual(-0, -0)).toBe(true)
    expect(jsonEqual(Number.NaN, Number.NaN)).toBe(true)
    expect(jsonEqual(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(true)
    expect(patchJsonTextDetailed('{"n": -0}', { n: 0 }, { style }).text).toBe(
      '{"n": 0}'
    )
    expect(patchJsonTextDetailed('{"n": 0}', { n: -0 }, { style }).text).toBe(
      '{"n": -0}'
    )
    expect(
      patchJsonTextDetailed('{"n": -0.00}', JSON.parse('{"n": -0}'), { style }).text
    ).toBe('{"n": -0.00}')
  })

  it("preserves a raw 1e400 when the JS value stays Infinity", () => {
    const text = `{"a": 1e400, "b": 1}`
    const result = patchJsonTextDetailed(
      text,
      { a: Number.POSITIVE_INFINITY, b: 2 },
      { style }
    )
    expect(result.reason).toBeUndefined()
    expect(result.text).toBe(`{"a": 1e400, "b": 2}`)
  })

  it("rejects non-finite replacements instead of falling back", () => {
    const notebook = JSON.parse(literal) as Record<string, unknown>
    notebook["nonFinite"] = Number.POSITIVE_INFINITY
    expect(() =>
      rewriteNotebookTextDetailed(literal, notebook, DEFAULT_NOTEBOOK_FORMAT)
    ).toThrow(/cannot be serialized|cannot be represented/)
    const nan = patchJsonTextDetailed('{"a": 1}', { a: Number.NaN }, { style })
    expect(nan.text).toBeUndefined()
    expect(nan.reason).toBe("not-representable")
    const bigint = patchJsonTextDetailed('{"a": 1}', { a: 1n }, { style })
    expect(bigint.text).toBeUndefined()
    expect(bigint.reason).toBe("not-representable")
    const undef = patchJsonTextDetailed('{"a": 1}', { a: undefined }, { style })
    expect(undef.text).toBeUndefined()
    expect(undef.reason).toBe("not-representable")
  })

  it("classifies ASCII escaping size-limit failures without reporting too-deep", () => {
    const asciiStyle: JsonTextStyle = { ...style, ensureAscii: true }
    const result = patchJsonTextDetailed(
      '{"a": 1}',
      { a: "é" },
      { style: asciiStyle },
      2
    )
    expect(result.text).toBeUndefined()
    expect(result.reason).toBe("not-representable")
    expect(result.detail).toContain(
      "string escaping would exceed the supported size of 2 characters"
    )
    const keys = patchJsonTextDetailed(
      '{"a": 1}',
      { "é": 2 },
      { style: asciiStyle },
      2
    )
    expect(keys.reason).toBe("not-representable")
    expect(keys.detail).toContain("string escaping would exceed")
  })

  it("rejects invalid existing JSON explicitly instead of reserializing", () => {
    const notebook = JSON.parse(literal) as Record<string, unknown>
    expect(() =>
      rewriteNotebookTextDetailed("{ not json", notebook, DEFAULT_NOTEBOOK_FORMAT)
    ).toThrow(/cannot be serialized/)
  })
  it("preserves raw tokens when an array is both reordered and resized", () => {
    const big = JSON.parse("12345678901234567890") as number
    const reordered = patchJsonTextDetailed(
      '{"a":[12345678901234567890,2]}',
      { a: [2, big, 3] },
      { style }
    )
    expect(reordered.text).toBe(
      '{"a":[2,12345678901234567890,3]}'
    )
    const infinite = patchJsonTextDetailed(
      '{"a":[1e400,2]}',
      { a: [2, Infinity, 3] },
      { style }
    )
    expect(infinite.text).toBe('{"a":[2,1e400,3]}')
  })

  it("maps raw array tokens by occurrence when array length changes", () => {
    const escapes = patchJsonTextDetailed(
      '{"a": ["a", "\\u0061", 0, 9]}',
      { a: [2, "a", "a", "a", 8] },
      { style }
    )
    expect(escapes.text).toBe('{"a": [2,"a","\\u0061","a",8]}')
    const original = JSON.parse(
      '{"a": [12345678901234567890, 12345678901234567891, 0]}'
    ) as { a: number[] }
    const duplicated = original.a[0]!
    const numbers = patchJsonTextDetailed(
      '{"a": [12345678901234567890, 12345678901234567891, 0]}',
      { a: [1, duplicated, duplicated, 2] },
      { style }
    )
    expect(numbers.text).toBe(
      '{"a": [1,12345678901234567890,12345678901234567891,2]}'
    )
  })

})
