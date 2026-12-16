import { decodeNamedCharacterReference } from "decode-named-character-reference"

const HEX_PAIR = /^[0-9a-fA-F]{2}$/
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true })
const utf8Encoder = new TextEncoder()

export type AttachmentNameDecodeError =
  | {
      readonly kind: "malformed-percent-escape"
      readonly index: number
      readonly escape: string
    }
  | {
      readonly kind: "invalid-utf8"
      readonly index: number
      readonly bytes: ReadonlyArray<number>
    }

export interface AttachmentNameDecodeResult {
  readonly value: string
  readonly ok: boolean
  readonly error?: AttachmentNameDecodeError | undefined
}

const decodePercentEncodedResult = (
  value: string
): { readonly value: string; readonly error?: AttachmentNameDecodeError } => {
  if (!value.includes("%")) return { value }
  let out = ""
  let index = 0
  while (index < value.length) {
    if (value[index] === "%") {
      const bytes: number[] = []
      let cursor = index
      while (cursor < value.length && value[cursor] === "%") {
        const pair = value.slice(cursor + 1, cursor + 3)
        if (pair.length !== 2 || !HEX_PAIR.test(pair)) {
          return {
            value,
            error: {
              kind: "malformed-percent-escape",
              index: cursor,
              escape: value.slice(cursor, cursor + 3)
            }
          }
        }
        bytes.push(Number.parseInt(pair, 16))
        cursor += 3
      }
      const encodedBytes = Uint8Array.from(bytes)
      const decoded = utf8.decode(encodedBytes)
      const roundTrip = utf8Encoder.encode(decoded)
      if (
        roundTrip.length !== encodedBytes.length ||
        encodedBytes.some((byte, byteIndex) => byte !== roundTrip[byteIndex])
      ) {
        return {
          value,
          error: { kind: "invalid-utf8", index, bytes }
        }
      }
      out += decoded
      index = cursor
      continue
    }
    out += value[index]
    index += 1
  }
  return { value: out }
}

export const decodeAttachmentNameResult = (
  raw: string,
  unescapeBackslashes = true
): AttachmentNameDecodeResult => {
  const unescaped = unescapeBackslashes
    ? raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
    : raw
  const decoded = decodePercentEncodedResult(unescaped)
  if (decoded.error === undefined) return { ok: true, value: decoded.value }
  return { ok: false, value: decoded.value, error: decoded.error }
}

export const decodeAttachmentName = (
  raw: string,
  unescapeBackslashes = true
): string => decodeAttachmentNameResult(raw, unescapeBackslashes).value

const C1_REPLACEMENTS: ReadonlyArray<number | undefined> = (() => {
  const mapped: Array<number | undefined> = new Array(0x20).fill(undefined)
  const values = [
    0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
    0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178
  ]
  values.forEach((value, index) => {
    mapped[index] = value
  })
  return mapped
})()

const decodeNumericReference = (code: number): string => {
  if (
    !Number.isFinite(code) ||
    code === 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  ) {
    return "\uFFFD"
  }
  if (code >= 0x80 && code <= 0x9f) {
    const mapped = C1_REPLACEMENTS[code - 0x80]
    if (mapped !== undefined) return String.fromCodePoint(mapped)
  }
  return String.fromCodePoint(code)
}

export const decodeHtmlEntities = (value: string): string =>
  value.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|([a-z][a-z0-9]*);)/gi,
    (match, hex, decimal, name) => {
      if (hex !== undefined) {
        return decodeNumericReference(Number.parseInt(String(hex), 16))
      }
      if (decimal !== undefined) {
        return decodeNumericReference(Number.parseInt(String(decimal), 10))
      }
      const decoded = decodeNamedCharacterReference(String(name))
      return decoded === false ? match : decoded
    }
  )

