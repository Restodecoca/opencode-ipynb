import {
  DepthExceededError,
  EscapedStringLimitError,
  JsonValueError,
  MAX_JSON_DEPTH,
  isPlainObject,
  type ArrayNode,
  type JsonNode,
  type JsonTextStyle,
  type Layout,
  type ObjectNode
} from "./model.js"

const ESCAPE_WINDOW = 4096

const HEX = Array.from({ length: 0x10000 }, (_, code) =>
  code < 0x7f ? undefined : `\\u${code.toString(16).padStart(4, "0")}`
)

const escapeWindow = (chunk: string): string => {
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < chunk.length; index += 1) {
    const replacement = HEX[chunk.charCodeAt(index)]
    if (replacement === undefined) continue
    if (start < index) parts.push(chunk.slice(start, index))
    parts.push(replacement)
    start = index + 1
  }
  if (start === 0) return chunk
  parts.push(chunk.slice(start))
  return parts.join("")
}

const NON_ASCII = /[\u007f-\uffff]/

const MAX_ESCAPED_STRING = 64 * 1024 * 1024

export const encodeString = (
  value: string,
  ensureAscii: boolean,
  maxEscapedLength = MAX_ESCAPED_STRING
): string => {
  const json = JSON.stringify(value)
  if (!ensureAscii || !NON_ASCII.test(json)) return json
  if (json.length > maxEscapedLength) {
    throw new EscapedStringLimitError(maxEscapedLength)
  }
  const parts: string[] = []
  for (let offset = 0; offset < json.length; offset += ESCAPE_WINDOW) {
    const chunk = json.slice(offset, offset + ESCAPE_WINDOW)
    parts.push(NON_ASCII.test(chunk) ? escapeWindow(chunk) : chunk)
  }
  return parts.join("")
}

const lineStart = (text: string, pos: number): number => {
  let index = pos
  while (index > 0 && text[index - 1] !== "\n") index -= 1
  return index
}

const indentAt = (text: string, pos: number): string => {
  const start = lineStart(text, pos)
  const prefix = text.slice(start, pos)
  return /^[ \t]*$/.test(prefix) ? prefix : ""
}

export const isMultiline = (layout: Layout, node: JsonNode): boolean => {
  if (layout.firstNewline === -1) return false
  if (node.end <= layout.firstNewline || node.start > layout.lastNewline) {
    return false
  }
  return layout.text.indexOf("\n", node.start) < node.end
}

export const childIndentForArray = (layout: Layout, node: ArrayNode): string => {
  const first = node.items[0]
  if (first === undefined || !isMultiline(layout, node)) return ""
  return indentAt(layout.text, first.start)
}

export const childIndentForObject = (layout: Layout, node: ObjectNode): string => {
  const first = node.entries[0]
  if (first === undefined || !isMultiline(layout, node)) return ""
  return indentAt(layout.text, first.keyStart)
}

const formatNumber = (value: number): string => {
  if (!Number.isFinite(value)) {
    throw new JsonValueError(
      "non-finite numbers cannot be represented in JSON"
    )
  }
  if (Object.is(value, -0)) return "-0"
  return JSON.stringify(value)
}

export const formatValue = (
  value: unknown,
  indent: string,
  multiline: boolean,
  layout: Layout
): string => {
  const { style } = layout
  const childIndent = `${indent}${style.unit}`
  const separator = multiline ? `,${style.newline}` : style.itemSeparator
  if (value === null) return "null"
  if (typeof value === "number") return formatNumber(value)
  if (typeof value === "boolean") return String(value)
  if (typeof value === "string") {
    return encodeString(value, style.ensureAscii, layout.maxEscapedStringLength)
  }
  if (typeof value !== "object") {
    throw new JsonValueError(
      `value of type ${typeof value} cannot be represented in JSON`
    )
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]"
    const rendered = Array.from({ length: value.length }, (_, index) =>
      formatValue(value[index], childIndent, multiline, layout)
    )
    if (!multiline) {
      return `[${rendered.join(style.itemSeparator)}]`
    }
    return `[${style.newline}${rendered
      .map((item) => `${childIndent}${item}`)
      .join(separator)}${style.newline}${indent}]`
  }
  if (!isPlainObject(value)) {
    throw new JsonValueError("only plain objects can be represented in JSON")
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) return "{}"
  const rendered = keys.map(
    (key) =>
      `${encodeString(
        key,
        style.ensureAscii,
        layout.maxEscapedStringLength
      )}${style.keySeparator}${formatValue(
        record[key],
        childIndent,
        multiline,
        layout
      )}`
  )
  if (!multiline) return `{${rendered.join(style.itemSeparator)}}`
  return `{${style.newline}${rendered
    .map((entry) => `${childIndent}${entry}`)
    .join(separator)}${style.newline}${indent}}`
}

export const jsonDepth = (value: unknown, depth = 0): number => {
  if (depth > MAX_JSON_DEPTH) return depth
  if (value === null || typeof value !== "object") return depth
  let deepest = depth
  const children = Array.isArray(value)
    ? value
    : Object.values(value as Record<string, unknown>)
  for (const child of children) {
    const childDepth = jsonDepth(child, depth + 1)
    if (childDepth > deepest) deepest = childDepth
    if (deepest > MAX_JSON_DEPTH) return deepest
  }
  return deepest
}

export const formatJsonValue = (
  value: unknown,
  style: JsonTextStyle,
  multiline = true
): string => {
  if (jsonDepth(value) > MAX_JSON_DEPTH) {
    throw new DepthExceededError(
      `value nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
  }
  return formatValue(value, "", multiline, {
    text: "",
    style,
    firstNewline: -1,
    lastNewline: -1
  })
}
