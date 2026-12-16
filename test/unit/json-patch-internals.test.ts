import { describe, expect, it } from "bun:test"
import {
  DepthExceededError,
  EscapedStringLimitError,
  JsonValueError,
  MAX_JSON_DEPTH,
  isPlainObject
} from "../../src/utils/json-patch/model.js"
import { canonicalJson, jsonEqual } from "../../src/utils/json-patch/equal.js"
import {
  childIndentForArray,
  childIndentForObject,
  encodeString,
  formatJsonValue,
  formatValue,
  isMultiline,
  jsonDepth
} from "../../src/utils/json-patch/format.js"
import {
  parseJsonDocument,
  parseLosslessJson,
  parseNode
} from "../../src/utils/json-patch/parse.js"
import type {
  ArrayNode,
  JsonNode,
  JsonTextStyle,
  Layout,
  ObjectNode
} from "../../src/utils/json-patch/model.js"

const STYLE: JsonTextStyle = {
  unit: " ",
  newline: "\n",
  itemSeparator: ", ",
  keySeparator: ": ",
  ensureAscii: false
}

const styleWith = (overrides: Partial<JsonTextStyle>): JsonTextStyle => ({
  ...STYLE,
  ...overrides
})

const layoutFor = (text: string, style: JsonTextStyle = STYLE): Layout => {
  const firstNewline = text.indexOf("\n")
  return {
    text,
    style,
    firstNewline,
    lastNewline: firstNewline === -1 ? -1 : text.lastIndexOf("\n")
  }
}

const parse = (text: string, from = 0, depth = 0, known?: unknown): JsonNode =>
  parseNode(text, from, depth, known)

const literalNode = (
  start: number,
  end: number,
  value: unknown = null
): JsonNode => ({
  kind: "literal",
  start,
  end,
  raw: "",
  value
})

const deepArrays = (depth: number): unknown => {
  let value: unknown = 0
  for (let index = 0; index < depth; index += 1) value = [value]
  return value
}

const deepArraysText = (depth: number): string =>
  `${"[".repeat(depth)}0${"]".repeat(depth)}`

const deepObjectsText = (depth: number): string =>
  `${'{"a":'.repeat(depth)}0${"}".repeat(depth)}`

const asciiEscaped = (value: string): string =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => {
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  })

const thrown = (action: () => unknown): unknown => {
  try {
    action()
    return undefined
  } catch (error) {
    return error
  }
}

describe("json-patch-model", () => {
  it("classifies plain objects including null-prototype records", () => {
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject(Object.create(null) as object)).toBe(true)
    expect(isPlainObject({ nested: { value: 1 } })).toBe(true)
    expect(isPlainObject([] as unknown as object)).toBe(false)
    expect(isPlainObject(new Date() as unknown as object)).toBe(false)
    expect(isPlainObject(new Map() as unknown as object)).toBe(false)
    expect(isPlainObject(Object.create({ inherited: true }) as object)).toBe(false)
  })

  it("exposes the depth limit and typed error classes", () => {
    expect(MAX_JSON_DEPTH).toBe(512)
    const depthError = new DepthExceededError("too deep")
    expect(depthError).toBeInstanceOf(RangeError)
    expect(depthError.message).toBe("too deep")
    const valueError = new JsonValueError("bad value")
    expect(valueError).toBeInstanceOf(TypeError)
    expect(valueError.message).toBe("bad value")
  })
})

describe("jsonEqual", () => {
  it("distinguishes numbers with Object.is semantics", () => {
    expect(jsonEqual(Number.NaN, Number.NaN)).toBe(true)
    expect(jsonEqual(-0, 0)).toBe(false)
    expect(jsonEqual(0, 0)).toBe(true)
    expect(jsonEqual(1, 1.0)).toBe(true)
    expect(jsonEqual(1, 2)).toBe(false)
    expect(jsonEqual(1, "1")).toBe(false)
    expect(jsonEqual(1, true)).toBe(false)
  })

  it("handles null, undefined, and mismatched primitive types without throwing", () => {
    expect(jsonEqual(null, null)).toBe(true)
    expect(jsonEqual(null, {})).toBe(false)
    expect(jsonEqual({}, null)).toBe(false)
    expect(jsonEqual(null, "x")).toBe(false)
    expect(jsonEqual(null, undefined)).toBe(false)
    expect(jsonEqual(undefined, "x")).toBe(false)
    expect(jsonEqual("a", "b")).toBe(false)
    expect(jsonEqual(true, false)).toBe(false)
  })

  it("compares arrays element by element and rejects mixed container types", () => {
    expect(jsonEqual([], {})).toBe(false)
    expect(jsonEqual({}, [])).toBe(false)
    expect(jsonEqual([], [])).toBe(true)
    expect(jsonEqual([1, 2], [1, 2])).toBe(true)
    expect(jsonEqual([1, 2], [1, 2, 3])).toBe(false)
    expect(jsonEqual([1, 2], [1, 3])).toBe(false)
    expect(jsonEqual([1, [2, { a: 3 }]], [1, [2, { a: 3 }]])).toBe(true)
    expect(jsonEqual([Number.NaN], [Number.NaN])).toBe(true)
    expect(jsonEqual([-0], [0])).toBe(false)
  })

  it("compares plain objects by own keys independent of key order", () => {
    expect(jsonEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(jsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(jsonEqual({ a: 1 }, { a: 2 })).toBe(false)
    expect(jsonEqual({ a: 1 }, { b: 1 })).toBe(false)
    expect(
      jsonEqual(Object.assign(Object.create(null) as object, { a: 1 }), {
        a: 1
      })
    ).toBe(true)
    expect(jsonEqual(new Date(0), new Date(0))).toBe(false)
    expect(jsonEqual(new Date(0), {})).toBe(false)
    expect(jsonEqual({}, new Date(0))).toBe(false)
    expect(jsonEqual(new Map(), new Map())).toBe(false)
  })
})

describe("canonicalJson", () => {
  it("encodes every JSON scalar distinctly", () => {
    expect(canonicalJson(null)).toBe("null")
    expect(canonicalJson('a"b')).toBe('"a\\"b"')
    expect(canonicalJson(true)).toBe("true")
    expect(canonicalJson(false)).toBe("false")
    expect(canonicalJson(Number.NaN)).toBe("number:NaN")
    expect(canonicalJson(-0)).toBe("number:-0")
    expect(canonicalJson(0)).toBe("number:0")
    expect(canonicalJson(Number.POSITIVE_INFINITY)).toBe("number:Infinity")
    expect(canonicalJson(Number.NEGATIVE_INFINITY)).toBe("number:-Infinity")
    expect(canonicalJson(1.25)).toBe("number:1.25")
  })

  it("encodes arrays and plain objects canonically", () => {
    expect(canonicalJson([])).toBe("[]")
    expect(canonicalJson([1, null, "x", -0])).toBe(
      '[number:1,null,"x",number:-0]'
    )
    expect(canonicalJson({})).toBe("{}")
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":number:1,"b":number:2}')
    expect(canonicalJson({ "é key": [true, false] })).toBe(
      '{"é key":[true,false]}'
    )
    expect(
      canonicalJson(Object.assign(Object.create(null) as object, { z: null }))
    ).toBe('{"z":null}')
  })

  it("rejects non-JSON primitives and non-plain objects with JsonValueError", () => {
    for (const [value, typeName] of [
      [undefined, "undefined"],
      [() => undefined, "function"],
      [Symbol("s"), "symbol"],
      [1n, "bigint"]
    ] as const) {
      const error = thrown(() => canonicalJson(value))
      expect(error).toBeInstanceOf(JsonValueError)
      expect((error as Error).message).toBe(
        `value of type ${typeName} cannot be represented in JSON`
      )
    }
    const dateError = thrown(() => canonicalJson(new Date(0)))
    expect(dateError).toBeInstanceOf(JsonValueError)
    expect((dateError as Error).message).toBe(
      "only plain objects can be represented in JSON"
    )
    const mapError = thrown(() => canonicalJson(new Map()))
    expect(mapError).toBeInstanceOf(JsonValueError)
    expect((mapError as Error).message).toBe(
      "only plain objects can be represented in JSON"
    )
    expect(thrown(() => canonicalJson([undefined]))).toBeInstanceOf(JsonValueError)
  })
})

describe("json-patch-format encodeString", () => {
  it("returns plain JSON unless ASCII escaping is requested for non-ASCII text", () => {
    expect(encodeString("plain", true)).toBe('"plain"')
    expect(encodeString("café", false)).toBe('"café"')
    expect(encodeString("café", true)).toBe(`"caf${"\\u00e9"}"`)
    expect(encodeString("\u007e\u007f\u0080\u009f", true)).toBe(
      '"~\\u007f\\u0080\\u009f"'
    )
    expect(encodeString("café 😀", true)).toBe(
      '"caf\\u00e9 \\ud83d\\ude00"'
    )
    expect(encodeString("日本語", true)).toBe('"\\u65e5\\u672c\\u8a9e"')
  })

  it("escapes across window boundaries and joins all chunks", () => {
    const long =
      "a".repeat(4095) +
      "é" +
      "b".repeat(4097) +
      "日" +
      "😀" +
      "c".repeat(5000) +
      "ß"
    expect(encodeString(long, true)).toBe(asciiEscaped(long))
    const dense = "é".repeat(3000)
    expect(encodeString(dense, true)).toBe(asciiEscaped(dense))
    expect(encodeString(dense, true)).not.toContain("é")
  })

  it("throws a dedicated limit error when ASCII escaping exceeds the configured size", () => {
    const error = thrown(() => encodeString("é", true, 2))
    expect(error).toBeInstanceOf(EscapedStringLimitError)
    expect(error).toBeInstanceOf(RangeError)
    expect(error).not.toBeInstanceOf(DepthExceededError)
    expect((error as EscapedStringLimitError).limit).toBe(2)
    expect((error as Error).message).toBe(
      "string escaping would exceed the supported size of 2 characters"
    )
    expect(encodeString("é", false, 2)).toBe('"é"')
    expect(encodeString("plain", true, 2)).toBe('"plain"')
  })
})

describe("json-patch-format formatValue", () => {
  it("formats scalars and rejects non-finite numbers", () => {
    const layout = layoutFor("")
    expect(formatValue(null, "", true, layout)).toBe("null")
    expect(formatValue(true, "", true, layout)).toBe("true")
    expect(formatValue(false, "", true, layout)).toBe("false")
    expect(formatValue(0, "", true, layout)).toBe("0")
    expect(formatValue(-0, "", true, layout)).toBe("-0")
    expect(formatValue(1.5, "", true, layout)).toBe("1.5")
    expect(formatValue("x", "", true, layout)).toBe('"x"')
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY
    ]) {
      const error = thrown(() => formatValue(value, "", true, layout))
      expect(error).toBeInstanceOf(JsonValueError)
      expect((error as Error).message).toBe(
        "non-finite numbers cannot be represented in JSON"
      )
    }
  })

  it("rejects unsupported primitive and object values with explicit errors", () => {
    const layout = layoutFor("")
    for (const [value, typeName] of [
      [undefined, "undefined"],
      [() => undefined, "function"],
      [Symbol("s"), "symbol"],
      [1n, "bigint"]
    ] as const) {
      const error = thrown(() => formatValue(value, "", true, layout))
      expect(error).toBeInstanceOf(JsonValueError)
      expect((error as Error).message).toBe(
        `value of type ${typeName} cannot be represented in JSON`
      )
    }
    const dateError = thrown(() => formatValue(new Date(0), "", true, layout))
    expect(dateError).toBeInstanceOf(JsonValueError)
    expect((dateError as Error).message).toBe(
      "only plain objects can be represented in JSON"
    )
    expect(thrown(() => formatValue([undefined], "", true, layout))).toBeInstanceOf(
      JsonValueError
    )
  })

  it("formats compact and multiline arrays and objects with the chosen indentation", () => {
    const compact = layoutFor("")
    expect(formatValue([], "", false, compact)).toBe("[]")
    expect(formatValue({}, "", false, compact)).toBe("{}")
    expect(formatValue([1, true, null], "", false, compact)).toBe(
      "[1, true, null]"
    )
    expect(
      formatValue({ a: [1, true], "b c": "x" }, "", false, compact)
    ).toBe('{"a": [1, true], "b c": "x"}')

    const multiline = layoutFor("")
    expect(formatValue([], "", true, multiline)).toBe("[]")
    expect(formatValue({}, "", true, multiline)).toBe("{}")
    expect(formatValue([1, true, null], "", true, multiline)).toBe(
      "[\n 1,\n true,\n null\n]"
    )
    expect(formatValue([["x"]], "", true, multiline)).toBe(
      '[\n [\n  "x"\n ]\n]'
    )
    const twoSpace = layoutFor(
      "",
      styleWith({
        unit: "  ",
        newline: "\r\n",
        itemSeparator: ",",
        keySeparator: ":"
      })
    )
    expect(formatValue({ a: 1, b: 2 }, "", true, twoSpace)).toBe(
      '{\r\n  "a":1,\r\n  "b":2\r\n}'
    )
    expect(formatValue({ outer: { inner: [1] } }, "", true, multiline)).toBe(
      '{\n "outer": {\n  "inner": [\n   1\n  ]\n }\n}'
    )
  })

  it("escapes keys and values when ensureAscii is enabled", () => {
    const style = styleWith({ ensureAscii: true })
    const layout = layoutFor("", style)
    expect(formatValue({ "é": "日" }, "", false, layout)).toBe(
      '{"\\u00e9": "\\u65e5"}'
    )
    expect(formatValue({ "é": "日" }, "", true, layout)).toBe(
      '{\n "\\u00e9": "\\u65e5"\n}'
    )
  })
})

describe("json-patch-format depth and layout helpers", () => {
  it("computes jsonDepth for scalars, containers, nesting, and the depth boundary", () => {
    expect(jsonDepth(null)).toBe(0)
    expect(jsonDepth(1)).toBe(0)
    expect(jsonDepth({})).toBe(0)
    expect(jsonDepth([])).toBe(0)
    expect(jsonDepth({ a: 1 })).toBe(1)
    expect(jsonDepth([1])).toBe(1)
    expect(jsonDepth([[1]])).toBe(2)
    expect(jsonDepth({ a: { b: [{ c: 1 }] } })).toBe(4)
    expect(jsonDepth(1, 3)).toBe(3)
    expect(jsonDepth({ a: { b: 1 }, c: 1 })).toBe(2)
    expect(jsonDepth(deepArrays(MAX_JSON_DEPTH))).toBe(MAX_JSON_DEPTH)
    expect(jsonDepth(deepArrays(MAX_JSON_DEPTH + 1))).toBe(MAX_JSON_DEPTH + 1)
  })

  it("formats values through formatJsonValue with depth and multiline enforcement", () => {
    expect(formatJsonValue({ a: [1, true], b: {} }, STYLE, false)).toBe(
      '{"a": [1, true], "b": {}}'
    )
    expect(formatJsonValue([1, 2], STYLE)).toBe("[\n 1,\n 2\n]")
    expect(
      formatJsonValue("é", styleWith({ ensureAscii: true }), false)
    ).toBe('"\\u00e9"')
    expect(formatJsonValue(deepArrays(MAX_JSON_DEPTH), STYLE, false)).toBe(
      `${"[".repeat(MAX_JSON_DEPTH)}0${"]".repeat(MAX_JSON_DEPTH)}`
    )
    const error = thrown(() =>
      formatJsonValue(deepArrays(MAX_JSON_DEPTH + 1), STYLE, false)
    )
    expect(error).toBeInstanceOf(DepthExceededError)
    expect((error as Error).message).toBe(
      `value nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
  })

  it("detects multiline nodes from layout offsets", () => {
    const text = "ab\ncd\nef"
    const layout = layoutFor(text)
    expect(isMultiline({ ...layout, firstNewline: -1 }, literalNode(0, 6))).toBe(
      false
    )
    expect(isMultiline(layout, literalNode(0, 2))).toBe(false)
    expect(isMultiline(layout, literalNode(0, 3))).toBe(true)
    expect(
      isMultiline({ ...layout, lastNewline: 2 }, literalNode(3, 5))
    ).toBe(false)
    expect(isMultiline(layout, literalNode(3, 5))).toBe(false)
    expect(isMultiline(layout, literalNode(3, 6))).toBe(true)
    expect(isMultiline(layout, literalNode(5, 6))).toBe(true)
    expect(isMultiline(layout, literalNode(2, 3))).toBe(true)
  })

  it("derives child indentation for arrays and objects", () => {
    const objectText = '{\n \t"a": 1\n}'
    const objectLayout = layoutFor(objectText)
    const objectNode = parse(objectText)
    expect(objectNode.kind).toBe("object")
    expect(childIndentForObject(objectLayout, objectNode as ObjectNode)).toBe(
      " \t"
    )
    expect(
      childIndentForObject(
        { ...objectLayout, firstNewline: -1 },
        objectNode as ObjectNode
      )
    ).toBe("")
    expect(
      childIndentForObject(objectLayout, {
        ...(objectNode as ObjectNode),
        entries: []
      })
    ).toBe("")
    expect(
      childIndentForObject(objectLayout, {
        ...(objectNode as ObjectNode),
        entries: []
      })
    ).toBe("")

    const arrayText = '[\n  "x",\n  "y"\n]'
    const arrayLayout = layoutFor(arrayText)
    const arrayNode = parse(arrayText)
    expect(arrayNode.kind).toBe("array")
    expect(childIndentForArray(arrayLayout, arrayNode as ArrayNode)).toBe("  ")
    expect(
      childIndentForArray(
        { ...arrayLayout, firstNewline: -1 },
        arrayNode as ArrayNode
      )
    ).toBe("")
    expect(
      childIndentForArray(arrayLayout, {
        ...(arrayNode as ArrayNode),
        items: []
      })
    ).toBe("")
    const inlinePrefix = '[{"a":1},\n 2]'
    const inlineNode = parse(inlinePrefix)
    expect(inlineNode.kind).toBe("array")
    expect(
      childIndentForArray(layoutFor(inlinePrefix), inlineNode as ArrayNode)
    ).toBe("")
    const inlineObject = '{"a": 1,\n "b": 2}'
    const inlineObjectNode = parse(inlineObject)
    expect(inlineObjectNode.kind).toBe("object")
    expect(
      childIndentForObject(
        layoutFor(inlineObject),
        inlineObjectNode as ObjectNode
      )
    ).toBe("")
  })
})

describe("json-patch-parse parseNode", () => {
  it("parses whitespace, strings, escapes, and scalar literals with exact spans", () => {
    expect(parse('  "abc"')).toEqual({
      kind: "literal",
      start: 2,
      end: 7,
      raw: '"abc"',
      value: undefined
    })
    expect(parse(" \t\n\r42")).toEqual({
      kind: "literal",
      start: 4,
      end: 6,
      raw: "42",
      value: undefined
    })
    expect(parse('"abc"', 0, 0, "known")).toEqual({
      kind: "literal",
      start: 0,
      end: 5,
      raw: '"abc"',
      value: "known"
    })
    for (const token of ["true", "false", "null"]) {
      expect(parse(` ${token}`)).toEqual({
        kind: "literal",
        start: 1,
        end: 1 + token.length,
        raw: token,
        value: undefined
      })
    }
    const escaped = JSON.stringify('a"b\\c')
    expect(parse(escaped)).toEqual({
      kind: "literal",
      start: 0,
      end: escaped.length,
      raw: escaped,
      value: undefined
    })
    expect(thrown(() => parse('"unterminated'))).toBeInstanceOf(SyntaxError)
    expect(() => parse('"unterminated')).toThrow("unterminated string")
  })

  it("parses number forms with boundary digits, fractions, and exponents", () => {
    for (const token of [
      "-12",
      "0",
      "10",
      "9",
      "90",
      "1.5",
      "0.09",
      "1e2",
      "1e9",
      "1E+2",
      "1e-2",
      "0.09e-09",
      "-0",
      "-0.25E+10"
    ]) {
      const node = parse(token)
      expect(node.kind).toBe("literal")
      if (node.kind !== "literal") throw new Error("expected literal")
      expect(node.raw).toBe(token)
      expect(node.end).toBe(token.length)
    }
  })

  it("parses arrays and objects with spans, escaped keys, and known values", () => {
    const arrayText = '[true, false, null, "x", 1.5, {"a": [1, 2]}]'
    const array = parse(arrayText)
    expect(array.kind).toBe("array")
    if (array.kind !== "array") throw new Error("expected array")
    expect(array.value).toEqual([])
    expect(
      array.items.map((item) => arrayText.slice(item.start, item.end))
    ).toEqual([
      "true",
      "false",
      "null",
      '"x"',
      "1.5",
      '{"a": [1, 2]}'
    ])

    const objectText = '{"a": {"b": [1,2]}, "c": 3, "a\\u0041": 2}'
    const known = { a: { b: [1, 2] }, c: 3, aA: 2 }
    const object = parse(objectText, 0, 0, known)
    expect(object.kind).toBe("object")
    if (object.kind !== "object") throw new Error("expected object")
    expect(object.value).toBe(known)
    expect(object.entries.map((entry) => entry.key)).toEqual(["a", "c", "aA"])
    expect(object.entries[0]?.value).toMatchObject({ kind: "object" })
    const first = object.entries[0]?.value
    if (first?.kind !== "object") throw new Error("expected nested object")
    expect(first.value).toBe(known.a)
    expect(first.entries[0]?.value.kind).toBe("array")
    expect(first.entries[0]?.value.value).toBe(known.a.b)
    expect(object.entries[1]?.value).toMatchObject({
      kind: "literal",
      raw: "3",
      value: 3
    })
    expect(object.entries[2]?.value).toMatchObject({
      kind: "literal",
      raw: "2",
      value: 2
    })
    expect(array.items[5]).toEqual({
      start: arrayText.indexOf("{"),
      end: arrayText.length - 1
    })

    expect(parse("{}")).toEqual({
      kind: "object",
      start: 0,
      end: 2,
      entries: [],
      value: {}
    })
    expect(parse("[]")).toEqual({
      kind: "array",
      start: 0,
      end: 2,
      items: [],
      value: []
    })
    const knownObject: Record<string, unknown> = { a: 1 }
    expect(parse("{}", 0, 0, knownObject).value).toBe(knownObject)
    expect(parse("{}", 0, 0, null).value).toEqual({})
    const knownArray: unknown[] = [1, 2]
    expect(parse("[]", 0, 0, knownArray).value).toBe(knownArray)
    expect(parse("[]", 0, 0, { a: 1 }).value).toEqual([])
    expect(parse("{}", 0, 0, knownArray).value).toEqual({})
  })

  it("rejects malformed containers with specific syntax errors", () => {
    expect(() => parse("[1 2]")).toThrow("expected , or ]")
    expect(() => parse('{"a": 1 "b": 2}')).toThrow("expected , or }")
    expect(() => parse('[{"a": 1 2}]')).toThrow("invalid container")
    expect(() => parse('[{"a": 1} 2]')).toThrow("expected , or ]")
    expect(() => parse("[1, 2")).toThrow(SyntaxError)
  })

  it("enforces the nesting depth limit in parseNode and skipped values", () => {
    expect(parse("0", 0, MAX_JSON_DEPTH).kind).toBe("literal")
    const nodeError = thrown(() => parse("0", 0, MAX_JSON_DEPTH + 1))
    expect(nodeError).toBeInstanceOf(DepthExceededError)
    expect((nodeError as Error).message).toBe(
      `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
    expect(parse(deepObjectsText(MAX_JSON_DEPTH)).kind).toBe("object")
    expect(thrown(() => parse(deepObjectsText(MAX_JSON_DEPTH + 1)))).toBeInstanceOf(
      DepthExceededError
    )
    expect(parse(deepArraysText(MAX_JSON_DEPTH)).kind).toBe("array")
    const valueError = thrown(() =>
      parse(deepArraysText(MAX_JSON_DEPTH + 1))
    )
    expect(valueError).toBeInstanceOf(DepthExceededError)
    expect((valueError as Error).message).toBe(
      `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
  })
})

describe("json-patch-parse parseJsonDocument", () => {
  it("parses values and shares known values with the lossless node tree", () => {
    const text = '{"a": [1, 2], "b": true}'
    const parsed = parseJsonDocument(text)
    expect(parsed.value).toEqual({ a: [1, 2], b: true })
    expect(parsed.root.kind).toBe("object")
    expect(parsed.root.value).toBe(parsed.value)
    if (parsed.root.kind !== "object") throw new Error("expected object")
    const value = parsed.value as { a: unknown[]; b: boolean }
    const first = parsed.root.entries[0]?.value
    expect(first?.kind).toBe("array")
    if (first?.kind !== "array") throw new Error("expected array")
    expect(first.value).toBe(value.a)
    expect(parsed.root.entries[1]?.value).toMatchObject({
      kind: "literal",
      raw: "true",
      value: true
    })
    expect(parseLosslessJson(text)).toEqual(parsed)
    expect(() => parseJsonDocument("{bad")).toThrow(SyntaxError)
  })
})
