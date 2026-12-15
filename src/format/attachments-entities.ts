import { decodeNamedCharacterReference } from "decode-named-character-reference"

const HEX_PAIR = /^[0-9a-fA-F]{2}$/
const utf8 = new TextDecoder("utf-8")

const decodePercentBytes = (value: string, start: number): { readonly text: string; readonly next: number } => {
  const bytes: number[] = []
  let cursor = start
  while (cursor + 2 < value.length + 1 && value[cursor] === "%") {
    const pair = value.slice(cursor + 1, cursor + 3)
    if (!HEX_PAIR.test(pair)) break
    bytes.push(Number.parseInt(pair, 16))
    cursor += 3
  }
  return { text: utf8.decode(Uint8Array.from(bytes)), next: cursor }
}

const decodePercentEncoded = (value: string): string => {
  if (!value.includes("%")) return value
  let out = ""
  let index = 0
  while (index < value.length) {
    if (value[index] === "%") {
      const decoded = decodePercentBytes(value, index)
      if (decoded.next > index) {
        out += decoded.text
        index = decoded.next
        continue
      }
    }
    out += value[index]
    index += 1
  }
  return out
}

export const decodeAttachmentName = (
  raw: string,
  unescapeBackslashes = true
): string => {
  const unescaped = unescapeBackslashes
    ? raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
    : raw
  return decodePercentEncoded(unescaped)
}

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

