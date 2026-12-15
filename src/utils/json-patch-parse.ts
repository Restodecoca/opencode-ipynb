import {
  DepthExceededError,
  MAX_JSON_DEPTH,
  type ItemSpan,
  type JsonNode,
  type ObjectEntry
} from "./json-patch-model.js"

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y

const isWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

const skipWhitespace = (text: string, from: number): number => {
  let pos = from
  while (pos < text.length && isWhitespace(text.charCodeAt(pos))) pos += 1
  return pos
}

const parseStringSpan = (text: string, start: number): number => {
  let pos = start + 1
  while (pos < text.length) {
    const char = text[pos]
    if (char === "\\") {
      pos += 2
      continue
    }
    if (char === '"') return pos + 1
    pos += 1
  }
  throw new SyntaxError("unterminated string")
}

const skipScalar = (text: string, from: number): number => {
  const char = text[from]
  if (char === '"') return parseStringSpan(text, from)
  for (const literal of ["true", "false", "null"] as const) {
    if (text.startsWith(literal, from)) return from + literal.length
  }
  NUMBER.lastIndex = from
  const match = NUMBER.exec(text)
  if (match !== null) return from + match[0].length
  throw new SyntaxError(`unexpected token at ${from}`)
}

const skipValue = (text: string, from: number, depth = 0): number => {
  if (depth > MAX_JSON_DEPTH) {
    throw new DepthExceededError(
      `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
  }
  const start = skipWhitespace(text, from)
  const char = text[start]
  if (char !== "{" && char !== "[") return skipScalar(text, start)
  const close = char === "{" ? "}" : "]"
  let pos = skipWhitespace(text, start + 1)
  if (text[pos] === close) return pos + 1
  for (;;) {
    if (char === "{") {
      const keyEnd = parseStringSpan(text, skipWhitespace(text, pos))
      pos = skipWhitespace(text, keyEnd)
      pos = skipWhitespace(text, pos + 1)
    }
    pos = skipWhitespace(text, skipValue(text, pos, depth + 1))
    if (text[pos] === ",") {
      pos = skipWhitespace(text, pos + 1)
      continue
    }
    if (text[pos] === close) return pos + 1
    throw new SyntaxError(`expected , or ${close}`)
  }
}

export const parseNode = (
  text: string,
  from: number,
  depth = 0,
  known?: unknown
): JsonNode => {
  if (depth > MAX_JSON_DEPTH) {
    throw new DepthExceededError(
      `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
  }
  const start = skipWhitespace(text, from)
  const char = text[start]
  if (char === '"') {
    const end = parseStringSpan(text, start)
    return { kind: "literal", start, end, value: known }
  }
  if (char === "{") {
    const entries: ObjectEntry[] = []
    let pos = skipWhitespace(text, start + 1)
    if (text[pos] === "}") {
      return {
        kind: "object",
        start,
        end: pos + 1,
        entries,
        value: (known ?? {}) as Record<string, unknown>
      }
    }
    for (;;) {
      const keyStart = skipWhitespace(text, pos)
      const keyEnd = parseStringSpan(text, keyStart)
      const rawKey = text.slice(keyStart + 1, keyEnd - 1)
      const key = rawKey.indexOf("\\") === -1 ? rawKey : (JSON.parse(text.slice(keyStart, keyEnd)) as string)
      pos = skipWhitespace(text, keyEnd)
      pos = skipWhitespace(text, pos + 1)
      const childKnown =
        typeof known === "object" && known !== null && !Array.isArray(known)
          ? (known as Record<string, unknown>)[key]
          : undefined
      const value = parseNode(text, pos, depth + 1, childKnown)
      entries.push({ key, keyStart, value })
      pos = skipWhitespace(text, value.end)
      if (text[pos] === ",") {
        pos += 1
        continue
      }
      if (text[pos] === "}") {
        return {
          kind: "object",
          start,
          end: pos + 1,
          entries,
          value: (known ?? {}) as Record<string, unknown>
        }
      }
      throw new SyntaxError("expected , or } in object")
    }
  }
  if (char === "[") {
    const items: ItemSpan[] = []
    let pos = skipWhitespace(text, start + 1)
    if (text[pos] === "]") {
      return {
        kind: "array",
        start,
        end: pos + 1,
        items,
        value: (known ?? []) as ReadonlyArray<unknown>
      }
    }
    for (;;) {
      const valueStart = skipWhitespace(text, pos)
      const valueEnd = skipValue(text, valueStart, depth + 1)
      items.push({ start: valueStart, end: valueEnd })
      pos = skipWhitespace(text, valueEnd)
      if (text[pos] === ",") {
        pos += 1
        continue
      }
      if (text[pos] === "]") {
        return {
          kind: "array",
          start,
          end: pos + 1,
          items,
          value: (known ?? []) as ReadonlyArray<unknown>
        }
      }
      throw new SyntaxError("expected , or ] in array")
    }
  }
  for (const literal of ["true", "false", "null"] as const) {
    if (text.startsWith(literal, start)) {
      return { kind: "literal", start, end: start + literal.length, value: known }
    }
  }
  NUMBER.lastIndex = start
  const match = NUMBER.exec(text)
  if (match !== null) {
    return { kind: "literal", start, end: start + match[0].length, value: known }
  }
  throw new SyntaxError(`unexpected token at ${start}`)
}

