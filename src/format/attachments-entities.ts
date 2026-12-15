import { decodeNamedCharacterReference } from "decode-named-character-reference"

export const decodeAttachmentName = (
  raw: string,
  unescapeBackslashes = true
): string => {
  const unescaped = unescapeBackslashes
    ? raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
    : raw
  const decoded = decodeURIComponentOrResult(unescaped)
  return decoded.ok ? decoded.value : unescaped
}

const decodeURIComponentOrResult = (
  value: string
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: unknown } => {
  try {
    return { ok: true, value: decodeURIComponent(value) }
  } catch (error) {
    return { ok: false, error }
  }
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

