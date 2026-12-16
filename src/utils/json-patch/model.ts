export interface JsonTextStyle {
  readonly newline: "\n" | "\r\n"
  readonly itemSeparator: string
  readonly keySeparator: string
  readonly ensureAscii: boolean
  readonly unit: string
}

export interface LiteralNode {
  readonly kind: "literal"
  readonly start: number
  readonly end: number
  readonly raw: string
  readonly value: unknown
}

export interface ItemSpan {
  readonly start: number
  readonly end: number
}

export interface ArrayNode {
  readonly kind: "array"
  readonly start: number
  readonly end: number
  readonly items: ReadonlyArray<ItemSpan>
  readonly value: ReadonlyArray<unknown>
}

export interface ObjectEntry {
  readonly key: string
  readonly keyStart: number
  readonly value: JsonNode
}

export interface ObjectNode {
  readonly kind: "object"
  readonly start: number
  readonly end: number
  readonly entries: ReadonlyArray<ObjectEntry>
  readonly value: Record<string, unknown>
}

export type JsonNode = LiteralNode | ArrayNode | ObjectNode

export const MAX_JSON_DEPTH = 512

export class DepthExceededError extends RangeError {}

export class JsonValueError extends TypeError {}

export class EscapedStringLimitError extends RangeError {
  readonly limit: number

  constructor(limit: number) {
    super(
      `string escaping would exceed the supported size of ${limit} characters`
    )
    this.name = "EscapedStringLimitError"
    this.limit = limit
  }
}

export interface Layout {
  readonly text: string
  readonly style: JsonTextStyle
  readonly firstNewline: number
  readonly lastNewline: number
  readonly maxEscapedStringLength?: number
}

export interface Edit {
  readonly start: number
  readonly end: number
  readonly text: string
}

export const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
