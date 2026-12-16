export const METADATA_OBJECT_START =
  /^\{\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*:/
const METADATA_OBJECT_START_AT = new RegExp(
  METADATA_OBJECT_START.source.slice(1),
  "y"
)

export const isMetadataObjectStart = (text: string, index: number): boolean => {
  METADATA_OBJECT_START_AT.lastIndex = index
  return METADATA_OBJECT_START_AT.test(text)
}

const NUMBER_VALUE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

const isForbiddenMetadataSegment = (segment: string): boolean =>
  segment === "__proto__" || segment === "constructor" || segment === "prototype"

const hasForbiddenMetadataKey = (key: string): boolean =>
  key.split(".").some(isForbiddenMetadataSegment)

const isForbiddenKeyError = (error: unknown): boolean =>
  error instanceof Error &&
  error.message.startsWith("forbidden percent marker metadata key")

const assertSafeMetadataValue = (value: unknown): void => {
  if (Array.isArray(value)) {
    for (const item of value) assertSafeMetadataValue(item)
    return
  }
  if (value === null || typeof value !== "object") return
  for (const [key, nested] of Object.entries(value)) {
    if (hasForbiddenMetadataKey(key)) {
      throw new Error(`forbidden percent marker metadata key ${key}`)
    }
    assertSafeMetadataValue(nested)
  }
}

const defineMetadataValue = (
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  })
}

export const setMetadataLiteral = (
  metadata: Record<string, unknown>,
  key: string,
  value: unknown
): void => {
  if (hasForbiddenMetadataKey(key)) {
    throw new Error(`forbidden percent marker metadata key ${key}`)
  }
  assertSafeMetadataValue(value)
  defineMetadataValue(metadata, key, value)
}

export const setMetadataPath = (
  metadata: Record<string, unknown>,
  key: string,
  value: unknown
): void => {
  const segments = key.split(".").filter((segment) => segment.length > 0)
  if (segments.length === 0) return
  if (segments.some(isForbiddenMetadataSegment)) {
    throw new Error(`forbidden percent marker metadata key ${key}`)
  }
  assertSafeMetadataValue(value)
  let current = metadata
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!
    if (index === segments.length - 1) {
      defineMetadataValue(current, segment, value)
      return
    }
    const existing = Object.prototype.hasOwnProperty.call(current, segment)
      ? current[segment]
      : undefined
    if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) {
      current = existing as Record<string, unknown>
    } else {
      const next: Record<string, unknown> = {}
      defineMetadataValue(current, segment, next)
      current = next
    }
  }
}

const unicodeEscape = (text: string, start: number, digits: number): number => {
  const hex = text.slice(start, start + digits)
  if (hex.length !== digits || !new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(hex)) {
    throw new Error(`invalid unicode escape in string`)
  }
  const code = Number.parseInt(hex, 16)
  if (digits === 8 && (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))) {
    throw new Error(`invalid unicode escape in string`)
  }
  return code
}

const ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\",
  '"': '"',
  "'": "'",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  a: "\x07"
}

class PercentLiteralParser {
  private index = 0

  constructor(private readonly text: string) {}

  parseComplete(): unknown {
    this.skipWhitespace()
    const value = this.parseValue()
    this.skipWhitespace()
    if (this.index < this.text.length) {
      throw new Error(`unexpected character ${JSON.stringify(this.text[this.index])}`)
    }
    return value
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length && /\s/.test(this.text[this.index]!)) {
      this.index += 1
    }
  }

  private parseValue(): unknown {
    this.skipWhitespace()
    const char = this.text[this.index]
    if (char === undefined) throw new Error("unexpected end of input")
    if (char === '"' || char === "'") return this.parseString()
    if (char === "[") return this.parseArray()
    if (char === "{") return this.parseObject()
    return this.parseScalar()
  }

  private parseString(): string {
    const quote = this.text[this.index]!
    this.index += 1
    let out = ""
    while (this.index < this.text.length) {
      const char = this.text[this.index]!
      this.index += 1
      if (char === quote) return out
      if (char !== "\\") {
        if (char === "\n" || char === "\r") throw new Error("unterminated string")
        out += char
        continue
      }
      const escape = this.text[this.index]
      if (escape === undefined) throw new Error("unterminated escape")
      this.index += 1
      if (escape === "u" || escape === "U" || escape === "x") {
        const digits = escape === "u" ? 4 : escape === "U" ? 8 : 2
        const code = unicodeEscape(this.text, this.index, digits)
        this.index += digits
        out += digits === 8 ? String.fromCodePoint(code) : String.fromCharCode(code)
        continue
      }
      if (escape === "\n") continue
      if (escape >= "0" && escape <= "7") {
        let code = Number.parseInt(escape, 8)
        let digits = 1
        while (
          digits < 3 &&
          this.index < this.text.length &&
          this.text[this.index]! >= "0" &&
          this.text[this.index]! <= "7"
        ) {
          code = code * 8 + Number.parseInt(this.text[this.index]!, 8)
          this.index += 1
          digits += 1
        }
        out += String.fromCodePoint(code)
        continue
      }
      const mapped = ESCAPES[escape]
      if (mapped === undefined) {
        throw new Error(`invalid escape sequence \\${escape}`)
      }
      out += mapped
    }
    throw new Error("unterminated string")
  }

  private parseArray(): unknown[] {
    this.index += 1
    const values: unknown[] = []
    this.skipWhitespace()
    if (this.text[this.index] === "]") {
      this.index += 1
      return values
    }
    for (;;) {
      values.push(this.parseValue())
      this.skipWhitespace()
      const char = this.text[this.index]
      if (char === ",") {
        this.index += 1
        this.skipWhitespace()
        if (this.text[this.index] === "]") {
          this.index += 1
          return values
        }
        continue
      }
      if (char === "]") {
        this.index += 1
        return values
      }
      throw new Error("expected ',' or ']' in list")
    }
  }

  private parseObject(): Record<string, unknown> {
    this.index += 1
    const values: Record<string, unknown> = {}
    this.skipWhitespace()
    if (this.text[this.index] === "}") {
      this.index += 1
      return values
    }
    for (;;) {
      this.skipWhitespace()
      const quote = this.text[this.index]
      if (quote !== '"' && quote !== "'") throw new Error("expected quoted object key")
      const key = this.parseString()
      if (hasForbiddenMetadataKey(key)) {
        throw new Error(`forbidden percent marker metadata key ${key}`)
      }
      this.skipWhitespace()
      if (this.text[this.index] !== ":") throw new Error("expected ':' after object key")
      this.index += 1
      const value = this.parseValue()
      defineMetadataValue(values, key, value)
      this.skipWhitespace()
      const char = this.text[this.index]
      if (char === ",") {
        this.index += 1
        this.skipWhitespace()
        if (this.text[this.index] === "}") {
          this.index += 1
          return values
        }
        continue
      }
      if (char === "}") {
        this.index += 1
        return values
      }
      throw new Error("expected ',' or '}' in object")
    }
  }

  private parseScalar(): unknown {
    const start = this.index
    while (this.index < this.text.length && !/[\s,\]}]/.test(this.text[this.index]!)) {
      this.index += 1
    }
    const token = this.text.slice(start, this.index)
    if (token.length === 0) throw new Error("unsupported literal")
    if (token === "true" || token === "True") return true
    if (token === "false" || token === "False") return false
    if (token === "null" || token === "None") return null
    if (NUMBER_VALUE.test(token)) {
      const parsed = Number(token)
      if (!Number.isFinite(parsed)) {
        throw new Error(`non-finite numeric literal ${token}`)
      }
      return parsed
    }
    throw new Error(`unsupported literal ${token}`)
  }
}

const parseLiteral = (raw: string): unknown => new PercentLiteralParser(raw).parseComplete()

export const parsePercentMarkerValue = (raw: string): unknown => {
  const trimmed = raw.trim()
  if (
    trimmed.startsWith("\"") ||
    trimmed.startsWith("'") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("{")
  ) {
    try {
      return parseLiteral(trimmed)
    } catch (error) {
      if (isForbiddenKeyError(error)) throw error
      throw new Error(
        `invalid percent marker metadata value ${trimmed}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  if (trimmed === "true" || trimmed === "True") return true
  if (trimmed === "false" || trimmed === "False") return false
  if (trimmed === "null" || trimmed === "None") return null
  if (NUMBER_VALUE.test(trimmed)) {
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      throw new Error(`non-finite numeric literal ${trimmed}`)
    }
    return parsed
  }
  return trimmed
}

export const parsePercentMetadataObject = (raw: string): Record<string, unknown> => {
  try {
    const parsed = parseLiteral(raw)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected an object")
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    if (isForbiddenKeyError(error)) throw error
    throw new Error(
      `invalid percent marker metadata object ${raw}: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}
