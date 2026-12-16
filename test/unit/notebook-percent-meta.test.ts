import { describe, expect, it } from "bun:test"
import {
  parsePercentMarkerValue,
  parsePercentMetadataObject,
  setMetadataLiteral,
  setMetadataPath
} from "../../src/format/notebook/percent-meta.js"

describe("notebook percent metadata setters", () => {
  it("rejects forbidden keys in literal and path setters", () => {
    const metadata: Record<string, unknown> = {}
    expect(() => setMetadataLiteral(metadata, "__proto__", true)).toThrow(
      "forbidden percent marker metadata key"
    )
    expect(() => setMetadataLiteral(metadata, "a.constructor", true)).toThrow(
      "forbidden percent marker metadata key"
    )
    expect(() => setMetadataPath(metadata, "a.prototype.b", true)).toThrow(
      "forbidden percent marker metadata key"
    )
    expect(metadata).toEqual({})
  })

  it("rejects forbidden keys nested inside literal and path values", () => {
    const metadata: Record<string, unknown> = {}
    expect(() =>
      setMetadataLiteral(metadata, "safe", {
        nested: [{ ["__proto__"]: true }]
      })
    ).toThrow("forbidden percent marker metadata key")
    expect(() =>
      setMetadataPath(metadata, "safe", { nested: [{ constructor: 1 }] })
    ).toThrow("forbidden percent marker metadata key")
    expect("polluted" in {}).toBe(false)
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined()
  })

  it("reuses nested objects and replaces scalar or array intermediates", () => {
    const metadata: Record<string, unknown> = {}
    setMetadataLiteral(metadata, "title", "demo")
    setMetadataPath(metadata, "slideshow.slide_type", "slide")
    setMetadataPath(metadata, "slideshow.notes", "keep")
    setMetadataPath(metadata, "..", "ignored")
    expect(metadata).toEqual({
      title: "demo",
      slideshow: { slide_type: "slide", notes: "keep" }
    })

    const replaced: Record<string, unknown> = { a: null, b: [1, 2] }
    setMetadataPath(replaced, "a.child", 1)
    setMetadataPath(replaced, "b.child", 2)
    expect(replaced).toEqual({ a: { child: 1 }, b: { child: 2 } })
  })
})

describe("parsePercentMarkerValue", () => {
  it("parses plain scalars and trimmed tokens", () => {
    expect(parsePercentMarkerValue(" true ")).toBe(true)
    expect(parsePercentMarkerValue("True")).toBe(true)
    expect(parsePercentMarkerValue("false")).toBe(false)
    expect(parsePercentMarkerValue("False")).toBe(false)
    expect(parsePercentMarkerValue("null")).toBeNull()
    expect(parsePercentMarkerValue("None")).toBeNull()
    expect(parsePercentMarkerValue("-12.5e2")).toBe(-1250)
    expect(parsePercentMarkerValue("  plain text  ")).toBe("plain text")
  })

  it("parses string escapes including unicode, hex, octal, and continuations", () => {
    expect(parsePercentMarkerValue('"a\\nb\\t\\u00e9\\x41\\U0001F600"')).toBe(
      "a\nb\téA😀"
    )
    expect(parsePercentMarkerValue("'it\\'s'")).toBe("it's")
    expect(parsePercentMarkerValue('"\\123"')).toBe("S")
    expect(parsePercentMarkerValue('"line\\\ncontinued"')).toBe("linecontinued")
    expect(parsePercentMarkerValue('"\\v\\a\\/"')).toBe("\v\x07/")
  })

  it("parses arrays and objects including trailing commas and nesting", () => {
    expect(parsePercentMarkerValue("[ ]")).toEqual([])
    expect(parsePercentMarkerValue("[1,]")).toEqual([1])
    expect(parsePercentMarkerValue("[1, 2, [true, None]]")).toEqual([
      1,
      2,
      [true, null]
    ])
    expect(parsePercentMarkerValue("{}")).toEqual({})
    expect(parsePercentMarkerValue('{"a": 1, "b": [2, 3],}')).toEqual({
      a: 1,
      b: [2, 3]
    })
  })

  it("rejects malformed literals and reports the wrapping context", () => {
    expect(() => parsePercentMarkerValue('"\\u12G4"')).toThrow(
      "invalid unicode escape in string"
    )
    expect(() => parsePercentMarkerValue('"\\U00110000"')).toThrow(
      "invalid unicode escape in string"
    )
    expect(() => parsePercentMarkerValue('"\\U0000D800"')).toThrow(
      "invalid unicode escape in string"
    )
    expect(() => parsePercentMarkerValue('"\\q"')).toThrow(
      "invalid escape sequence"
    )
    expect(() => parsePercentMarkerValue('"a" "b"')).toThrow(
      "unexpected character"
    )
    expect(() => parsePercentMarkerValue("[1 2]")).toThrow(
      "expected ',' or ']' in list"
    )
    expect(() => parsePercentMarkerValue('{"a": 1 "b": 2}')).toThrow(
      "expected ',' or '}' in object"
    )
    expect(() => parsePercentMarkerValue('{"a" 1}')).toThrow(
      "expected ':' after object key"
    )
    expect(() => parsePercentMarkerValue("{a: 1}")).toThrow(
      "expected quoted object key"
    )
    expect(() => parsePercentMarkerValue("[")).toThrow("unexpected end of input")
    expect(() => parsePercentMarkerValue("'unterminated")).toThrow(
      "unterminated string"
    )
    expect(() => parsePercentMarkerValue("1e999")).toThrow(
      "non-finite numeric literal"
    )
    expect(() => parsePercentMarkerValue('{"a": [}')).toThrow(
      /^invalid percent marker metadata value/
    )
  })

  it("rethrows forbidden keys from object literals without wrapping", () => {
    expect(() => parsePercentMarkerValue('{"__proto__": 1}')).toThrow(
      "forbidden percent marker metadata key"
    )
    try {
      parsePercentMarkerValue('{"a": {"constructor": 1}}')
      expect.unreachable()
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "forbidden percent marker metadata key constructor"
      )
    }
  })
})

describe("parsePercentMetadataObject", () => {
  it("parses object literals", () => {
    expect(parsePercentMetadataObject("{}")).toEqual({})
    expect(parsePercentMetadataObject('{"a": [1, true, null], "b": {"c": 2}}')).toEqual({
      a: [1, true, null],
      b: { c: 2 }
    })
  })

  it("rejects non-object values with an object-specific error", () => {
    expect(() => parsePercentMetadataObject("[1]")).toThrow(
      "expected an object"
    )
    expect(() => parsePercentMetadataObject("1")).toThrow("expected an object")
    expect(() => parsePercentMetadataObject("null")).toThrow(
      "expected an object"
    )
    expect(() => parsePercentMetadataObject("'text'")).toThrow(
      "expected an object"
    )
  })

  it("propagates forbidden-key errors and wraps parse errors", () => {
    expect(() => parsePercentMetadataObject('{"__proto__": {}}')).toThrow(
      "forbidden percent marker metadata key"
    )
    expect(() => parsePercentMetadataObject('{"a": }')).toThrow(
      /^invalid percent marker metadata object/
    )
  })
})
