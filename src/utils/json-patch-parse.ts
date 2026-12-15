import {
  DepthExceededError,
  MAX_JSON_DEPTH,
  type ItemSpan,
  type JsonNode,
  type LiteralNode,
  type ObjectEntry
} from "./json-patch-model.js"

const isWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

const skipWhitespace = (text: string, from: number): number => {
  let pos = from
  const length = text.length
  while (pos < length && isWhitespace(text.charCodeAt(pos))) pos += 1
  return pos
}

const skipString = (text: string, start: number): number => {
  const length = text.length
  let pos = start + 1
  while (pos < length) {
    const code = text.charCodeAt(pos)
    if (code === 0x22) return pos + 1
    if (code === 0x5c) {
      pos += 2
      continue
    }
    pos += 1
  }
  throw new SyntaxError("unterminated string")
}

const skipNumber = (text: string, start: number): number => {
  const length = text.length
  let pos = start
  let code = text.charCodeAt(pos)
  if (code === 0x2d) {
    pos += 1
    code = text.charCodeAt(pos)
  }
  if (code === 0x30) {
    pos += 1
  } else {
    while (pos < length) {
      code = text.charCodeAt(pos)
      if (code < 0x30 || code > 0x39) break
      pos += 1
    }
  }
  if (text.charCodeAt(pos) === 0x2e) {
    pos += 1
    while (pos < length) {
      code = text.charCodeAt(pos)
      if (code < 0x30 || code > 0x39) break
      pos += 1
    }
  }
  code = text.charCodeAt(pos)
  if (code === 0x65 || code === 0x45) {
    pos += 1
    code = text.charCodeAt(pos)
    if (code === 0x2b || code === 0x2d) pos += 1
    while (pos < length) {
      code = text.charCodeAt(pos)
      if (code < 0x30 || code > 0x39) break
      pos += 1
    }
  }
  return pos
}

const skipScalar = (text: string, start: number): number => {
  const code = text.charCodeAt(start)
  if (code === 0x22) return skipString(text, start)
  if (code === 0x74) return start + 4
  if (code === 0x66) return start + 5
  if (code === 0x6e) return start + 4
  return skipNumber(text, start)
}

const skipValue = (text: string, from: number, depth = 0): number => {
  if (depth > MAX_JSON_DEPTH) {
    throw new DepthExceededError(
      `notebook nesting exceeds the supported depth of ${MAX_JSON_DEPTH}`
    )
  }
  const start = skipWhitespace(text, from)
  const code = text.charCodeAt(start)
  if (code !== 0x7b && code !== 0x5b) return skipScalar(text, start)
  const close = code === 0x7b ? 0x7d : 0x5d
  let pos = skipWhitespace(text, start + 1)
  if (text.charCodeAt(pos) === close) return pos + 1
  for (;;) {
    if (code === 0x7b) {
      pos = skipString(text, skipWhitespace(text, pos))
      pos = skipWhitespace(text, pos) + 1
    }
    pos = skipValue(text, pos, depth + 1)
    pos = skipWhitespace(text, pos)
    const next = text.charCodeAt(pos)
    if (next === 0x2c) {
      pos += 1
      continue
    }
    if (next === close) return pos + 1
    throw new SyntaxError("invalid container")
  }
}

const literalNode = (
  text: string,
  start: number,
  end: number,
  known: unknown
): LiteralNode => ({
  kind: "literal",
  start,
  end,
  raw: text.slice(start, end),
  value: known
})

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
  const code = text.charCodeAt(start)
  if (code === 0x22) {
    return literalNode(text, start, skipString(text, start), known)
  }
  if (code === 0x7b) {
    const entries: ObjectEntry[] = []
    const recordKnown =
      typeof known === "object" && known !== null && !Array.isArray(known)
        ? (known as Record<string, unknown>)
        : undefined
    let pos = skipWhitespace(text, start + 1)
    if (text.charCodeAt(pos) === 0x7d) {
      const end = pos + 1
      return {
        kind: "object",
        start,
        end,
        entries,
        value: recordKnown ?? {}
      }
    }
    for (;;) {
      const keyStart = skipWhitespace(text, pos)
      const keyEnd = skipString(text, keyStart)
      const rawKey = text.slice(keyStart + 1, keyEnd - 1)
      const key = rawKey.includes("\\")
        ? (JSON.parse(text.slice(keyStart, keyEnd)) as string)
        : rawKey
      const childStart = skipWhitespace(text, keyEnd) + 1
      const childKnown = recordKnown === undefined ? undefined : recordKnown[key]
      const child = parseNode(
        text,
        skipWhitespace(text, childStart),
        depth + 1,
        childKnown
      )
      entries.push({ key, keyStart, value: child })
      pos = skipWhitespace(text, child.end)
      const next = text.charCodeAt(pos)
      if (next === 0x2c) {
        pos += 1
        continue
      }
      if (next === 0x7d) {
        const end = pos + 1
        return { kind: "object", start, end, entries, value: recordKnown ?? {} }
      }
      throw new SyntaxError("expected , or }")
    }
  }
  if (code === 0x5b) {
    const items: ItemSpan[] = []
    let pos = skipWhitespace(text, start + 1)
    if (text.charCodeAt(pos) === 0x5d) {
      const end = pos + 1
      return {
        kind: "array",
        start,
        end,
        items,
        value: Array.isArray(known) ? known : []
      }
    }
    for (;;) {
      const valueStart = skipWhitespace(text, pos)
      const valueEnd = skipValue(text, valueStart, depth + 1)
      items.push({ start: valueStart, end: valueEnd })
      pos = skipWhitespace(text, valueEnd)
      const next = text.charCodeAt(pos)
      if (next === 0x2c) {
        pos += 1
        continue
      }
      if (next === 0x5d) {
        const end = pos + 1
        return {
          kind: "array",
          start,
          end,
          items,
          value: Array.isArray(known) ? known : []
        }
      }
      throw new SyntaxError("expected , or ]")
    }
  }
  return literalNode(text, start, skipScalar(text, start), known)
}

export interface ParsedJsonDocument {
  readonly root: JsonNode
  readonly value: unknown
}

export const parseJsonDocument = (text: string): ParsedJsonDocument => {
  const value = JSON.parse(text) as unknown
  const root = parseNode(text, 0, 0, value)
  return { root, value }
}

export const parseLosslessJson = parseJsonDocument
