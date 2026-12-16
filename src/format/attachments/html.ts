import type { HtmlImageTag, MarkdownNode, Replacement, AttachmentResolver } from "./types.js"
import { findTagEnd } from "./bound.js"
import { decodeAttachmentNameResult, decodeHtmlEntities } from "./entities.js"
import { replacementText } from "./markdown.js"

interface ScannedHtmlAttribute {
  readonly name: string
  readonly valueStart: number
  readonly valueEnd: number
  readonly quoted: boolean
}

export const scanHtmlAttribute = (
  tag: string,
  start: number,
  strict: boolean
):
  | {
      readonly attribute: ScannedHtmlAttribute | undefined
      readonly next: number
    }
  | undefined => {
  let index = start
  while (index < tag.length && /\s/.test(tag[index]!)) index += 1
  if (index >= tag.length || tag[index] === "/" || tag[index] === ">") {
    return undefined
  }
  const nameStart = index
  while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index += 1
  if (strict && index === nameStart) return undefined
  const name = tag.slice(nameStart, index).toLowerCase()
  while (index < tag.length && /\s/.test(tag[index]!)) index += 1
  if (tag[index] !== "=") return { attribute: undefined, next: index }
  index += 1
  while (index < tag.length && /\s/.test(tag[index]!)) index += 1
  const quote = tag[index]
  const quoted = quote === '"' || quote === "'"
  let valueStart: number
  let valueEnd: number
  if (quoted) {
    valueStart = index + 1
    valueEnd = tag.indexOf(quote, valueStart)
    if (valueEnd < 0) return undefined
    index = valueEnd + 1
  } else {
    valueStart = index
    while (index < tag.length && !/[\s>]/.test(tag[index]!)) index += 1
    valueEnd = index
    if (strict && valueEnd === valueStart) return undefined
  }
  return {
    attribute: { name, valueStart, valueEnd, quoted },
    next: index
  }
}

const parseSrcAttribute = (
  tag: string
): {
  readonly start: number
  readonly end: number
  readonly value: string
  readonly quoted: boolean
} | undefined => {
  let index = 4
  while (index < tag.length) {
    if (tag[index] === "/") {
      index += 1
      continue
    }
    const scanned = scanHtmlAttribute(tag, index, false)
    if (scanned === undefined) return undefined
    index = scanned.next
    const attribute = scanned.attribute
    if (attribute?.name !== "src") continue
    return {
      start: attribute.valueStart,
      end: attribute.valueEnd,
      value: decodeHtmlEntities(tag.slice(attribute.valueStart, attribute.valueEnd)),
      quoted: attribute.quoted
    }
  }
  return undefined
}

const lowerAscii = (text: string): string =>
  text.replace(/[A-Z]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 32)
  )

const rawCloseBoundary = (text: string, index: number): boolean => {
  if (index >= text.length) return true
  return /[\s/>]/.test(text[index]!)
}

export const containsRawTextClose = (text: string, tag: string): boolean => {
  const lower = lowerAscii(text)
  const needle = `</${tag.toLowerCase()}`
  let from = 0
  for (;;) {
    const found = lower.indexOf(needle, from)
    if (found < 0) return false
    if (rawCloseBoundary(lower, found + needle.length)) return true
    from = found + needle.length
  }
}

const findRawTextClose = (
  raw: string,
  lowerRaw: string,
  tag: string,
  start: number
): number => {
  const needle = `</${tag}`
  let from = start
  for (;;) {
    const found = lowerRaw.indexOf(needle, from)
    if (found < 0) return raw.length
    if (rawCloseBoundary(lowerRaw, found + needle.length)) {
      const end = findTagEnd(raw, found + needle.length)
      return end < 0 ? raw.length : end
    }
    from = found + needle.length
  }
}

const findHtmlImages = (raw: string): HtmlImageTag[] => {
  const images: HtmlImageTag[] = []
  const lowerRaw = lowerAscii(raw)
  let position = 0
  while (position < raw.length) {
    const open = raw.indexOf("<", position)
    if (open < 0) break
    if (raw.startsWith("<!--", open)) {
      if (raw[open + 4] === ">") {
        position = open + 5
        continue
      }
      if (raw.startsWith("->", open + 4)) {
        position = open + 6
        continue
      }
      const close = raw.indexOf("-->", open + 4)
      const closeBang = raw.indexOf("--!>", open + 4)
      if (close < 0 && closeBang < 0) position = raw.length
      else if (close < 0) position = closeBang + 4
      else if (closeBang < 0 || close < closeBang) position = close + 3
      else position = closeBang + 4
      continue
    }
    const lower = lowerRaw.slice(open, open + 12)
    const rawElement = /^<(script|style|textarea|title|xmp|plaintext|template|iframe)\b/.exec(lower)
    if (rawElement !== null) {
      position = findRawTextClose(
        raw,
        lowerRaw,
        rawElement[1]!,
        open + rawElement[0].length
      )
      continue
    }
    const after = raw[open + 4]
    if (
      lower.startsWith("<img") &&
      (after === undefined || after === ">" || after === "/" || /\s/.test(after))
    ) {
      const end = findTagEnd(raw, open + 4)
      if (end < 0) break
      const tag = raw.slice(open, end)
      const src = parseSrcAttribute(tag)
      if (src !== undefined && src.value.startsWith("attachment:")) {
        images.push({
          start: open,
          end,
          srcStart: open + src.start,
          srcEnd: open + src.end,
          value: src.value,
          quoted: src.quoted
        })
      }
      position = end
      continue
    }
    if (/^<\/?[a-z!?]/i.test(lower)) {
      const end = findTagEnd(raw, open + 1)
      position = end < 0 ? raw.length : end
      continue
    }
    position = open + 1
  }
  return images
}

const escapeHtmlAttribute = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")

interface StrippedHtml {
  readonly text: string
  readonly map: ReadonlyArray<number>
}

const stripBlockquoteMarkers = (raw: string): StrippedHtml => {
  const prefix = /^(?:[ \t]{0,3}>[ \t]?)+/
  const parts: string[] = []
  const map: number[] = []
  let index = 0
  while (index < raw.length) {
    let lineEnd = raw.indexOf("\n", index)
    lineEnd = lineEnd < 0 ? raw.length : lineEnd + 1
    const line = raw.slice(index, lineEnd)
    const match = prefix.exec(line)
    const skip = match?.[0].length ?? 0
    for (let cursor = skip; cursor < line.length; cursor += 1) {
      map.push(index + cursor)
      parts.push(line[cursor]!)
    }
    index = lineEnd
  }
  map.push(raw.length)
  return { text: parts.join(""), map }
}

const mappedOffset = (map: ReadonlyArray<number>, index: number): number =>
  map[Math.min(index, map.length - 1)] ?? 0

export const htmlImageReplacements = (
  node: MarkdownNode,
  source: string,
  resolve: AttachmentResolver,
  positionOffset: number
): Replacement[] => {
  const nodeStart = node.position?.start.offset
  const nodeEnd = node.position?.end.offset
  if (node.type !== "html" || nodeStart === undefined || nodeEnd === undefined) {
    return []
  }
  const start = nodeStart + positionOffset
  const end = nodeEnd + positionOffset
  const raw = source.slice(start, end)
  let stripped: StrippedHtml | undefined
  if (/(?:^|\n)[ \t]{0,3}>/.test(raw)) {
    const candidate = stripBlockquoteMarkers(raw)
    const expected = (node.value ?? "").replace(/\r\n?/g, "\n")
    if (candidate.text.replace(/\r\n?/g, "\n") === expected) {
      stripped = candidate
    }
  }
  const text = stripped?.text ?? raw
  const mapOffset = (index: number): number =>
    stripped === undefined ? index : mappedOffset(stripped.map, index)
  const replacements: Replacement[] = []
  for (const image of findHtmlImages(text)) {
    const decoded = decodeAttachmentNameResult(
      image.value.slice("attachment:".length),
      false
    )
    if (!decoded.ok) continue
    const name = decoded.value
    const resolved = resolve(name)
    if (resolved === undefined) continue
    const imageStart = start + mapOffset(image.start)
    const imageEnd = start + mapOffset(image.end - 1) + 1
    const omittedText = replacementText(name, resolved)
    if (omittedText !== undefined) {
      replacements.push({
        start: imageStart,
        end: imageEnd,
        text: omittedText
      })
      continue
    }
    const escaped = escapeHtmlAttribute(resolved as string)
    replacements.push({
      start: start + mapOffset(image.srcStart),
      end: start + mapOffset(image.srcEnd - 1) + 1,
      text: image.quoted ? escaped : `"${escaped}"`
    })
  }
  return replacements
}

