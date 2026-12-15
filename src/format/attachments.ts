import { decodeNamedCharacterReference } from "decode-named-character-reference"
import { fromMarkdown } from "mdast-util-from-markdown"
import { sanitizeMarkdownInline } from "../utils/markdown-safe.js"

export type AttachmentResolver = (name: string) => string | null | undefined

export const ATTACHMENT_OMIT_PREFIX = "__opencode_ipynb_omit__:"

const MAX_ATTACHMENT_SOURCE_CHARS = 1_000_000
const MAX_SOURCE_LINES = 10_000
const MAX_INLINE_DELIMITERS = 4_000
const MAX_CONTAINER_DEPTH = 64
const MAX_CONTAINER_MARKERS = 512
const MAX_LEADING_INDENT = 64
const MAX_PROTECTED_SPAN = 16_384
const MAX_PROTECT_SCAN = 8_000_000

const isPunctuation = (code: number): boolean =>
  (code >= 33 && code <= 47) ||
  (code >= 58 && code <= 64) ||
  (code >= 91 && code <= 96) ||
  (code >= 123 && code <= 126)

interface BoundState {
  remaining: number
  markers: number
  backticks: number
}

interface ScanBudget {
  remaining: number
}

const spendScan = (budget: ScanBudget | undefined, amount: number): boolean => {
  if (budget === undefined) return true
  budget.remaining -= amount
  return budget.remaining > 0
}

const codeSpanEnd = (
  source: string,
  start: number,
  limit: number,
  budget?: ScanBudget
): number | undefined => {
  let run = 1
  while (source[start + run] === "`") run += 1
  const searchLimit = Math.min(limit, start + run + MAX_PROTECTED_SPAN)
  if (!spendScan(budget, searchLimit - start)) return undefined
  let search = start + run
  while (search < searchLimit) {
    const next = source.indexOf("`", search)
    if (next < 0) return undefined
    let nextRun = 1
    while (source[next + nextRun] === "`") nextRun += 1
    if (nextRun === run) return next + run
    search = next + nextRun
  }
  return undefined
}

const findAltClose = (
  source: string,
  start: number,
  limit: number,
  budget?: ScanBudget
): number => {
  if (!spendScan(budget, limit - start)) return -1
  let depth = 1
  let index = start + 2
  while (index < limit) {
    const char = source[index]
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === "`") {
      const end = codeSpanEnd(source, index, limit, budget)
      if (end !== undefined) {
        index = end
        continue
      }
      let run = 1
      while (source[index + run] === "`") run += 1
      index += run
      continue
    }
    if (char === "[") {
      depth += 1
    } else if (char === "]") {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  return -1
}

const matchingPairs = (
  source: string,
  open: string,
  close: string
): Int32Array => {
  const matches = new Int32Array(source.length)
  matches.fill(-1)
  const stack: number[] = []
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === "\\") {
      index += 1
      continue
    }
    if (char === open) {
      stack.push(index)
    } else if (char === close && stack.length > 0) {
      const start = stack.pop()!
      matches[start] = index
      matches[index] = start
    }
  }
  return matches
}

const protectAttachmentSyntax = (source: string): Uint8Array => {
  const length = source.length
  const strong = new Int32Array(length + 1)
  const soft = new Int32Array(length + 1)
  const mark = (start: number, end: number, keepEmphasis: boolean): void => {
    const from = Math.max(0, Math.min(length, start))
    const to = Math.max(0, Math.min(length, end))
    if (from >= to) return
    const differences = keepEmphasis ? soft : strong
    differences[from]! += 1
    differences[to]! -= 1
  }
  const budget: ScanBudget = { remaining: MAX_PROTECT_SCAN }
  const brackets = matchingPairs(source, "[", "]")
  const parens = matchingPairs(source, "(", ")")
  const nextAngle = new Int32Array(source.length + 1)
  const nextParen = new Int32Array(source.length + 1)
  nextAngle[source.length] = -1
  nextParen[source.length] = -1
  for (let index = source.length - 1; index >= 0; index -= 1) {
    nextAngle[index] = source[index] === ">" ? index : nextAngle[index + 1]!
    nextParen[index] = source[index] === ")" ? index : nextParen[index + 1]!
  }
  let position = 0
  while (position < source.length) {
    const start = source.indexOf("![", position)
    if (start < 0) break
    if (budget.remaining <= 0) break
    const altClose = findAltClose(
      source,
      start,
      Math.min(source.length, start + MAX_PROTECTED_SPAN + 1),
      budget
    )
    if (altClose < 0 || altClose - start > MAX_PROTECTED_SPAN) {
      position = start + 2
      continue
    }
    const after = altClose + 1
    let destinationEnd = after
    if (source[after] === "(") {
      let close = -1
      if (source[after + 1] === "<") {
        const angle = nextAngle[after + 2]!
        if (angle >= 0 && angle - after <= MAX_PROTECTED_SPAN) {
          const parenthesis = nextParen[angle + 1]!
          if (parenthesis >= 0 && parenthesis - after <= MAX_PROTECTED_SPAN) {
            close = parenthesis
          }
        }
      }
      if (close < 0) close = parens[after]!
      if (close < 0 || close - after > MAX_PROTECTED_SPAN) {
        position = start + 2
        continue
      }
      destinationEnd = close + 1
    } else if (source[after] === "[") {
      const close = brackets[after]!
      if (close < 0 || close - after > MAX_PROTECTED_SPAN) {
        position = start + 2
        continue
      }
      destinationEnd = close + 1
    }
    mark(start, start + 2, false)
    mark(start + 2, altClose, true)
    mark(altClose, altClose + 1, false)
    if (destinationEnd > after) mark(after, destinationEnd, false)
    position = start + 2
  }
  position = 0
  while (position < source.length) {
    const start = source.indexOf("<", position)
    if (start < 0) break
    if (source.startsWith("<!--", start)) {
      const close = source.indexOf("-->", start + 4)
      const end = close < 0 ? source.length : close + 3
      if (end - start <= MAX_PROTECTED_SPAN) mark(start, end, false)
      position = end
      continue
    }
    const next = source[start + 1]
    const declaration =
      source.startsWith("<!--", start) ||
      source.startsWith("<![CDATA[", start) ||
      /^<![A-Z]/.test(source.slice(start, start + 3)) ||
      source.startsWith("<?", start)
    if (
      next === undefined ||
      (!/[a-z/]/i.test(next) && !declaration)
    ) {
      position = start + 1
      continue
    }
    if (budget.remaining <= 0) break
    const end = findTagEnd(
      source,
      start + 1,
      start + 1 + MAX_PROTECTED_SPAN,
      budget
    )
    if (end < 0 || end - start > MAX_PROTECTED_SPAN) {
      position = start + 1
      continue
    }
    mark(start, end, false)
    position = end
  }
  position = 0
  while (position < source.length) {
    const start = source.indexOf("](", position)
    if (start < 0) break
    const open = start + 1
    const close = parens[open]!
    const bracket = brackets[start]!
    if (
      bracket >= 0 &&
      close >= 0 &&
      close - open <= MAX_PROTECTED_SPAN
    ) {
      mark(bracket, close + 1, false)
      position = close + 1
    } else {
      position = start + 2
    }
  }
  const containerPrefix =
    /^(?:[ \t]{0,3}>[ \t]?|[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)+/
  let lineOffset = 0
  for (const line of source.split(/(?<=\r\n|\r|\n)/)) {
    if (line.length <= 4_096) {
      const text = line.replace(/\r\n$|\r$|\n$/, "")
      const rest = text.replace(containerPrefix, "")
      if (/^[ \t]{0,3}\[[^\]\n]+\]:/.test(rest)) {
        mark(lineOffset, lineOffset + text.length, false)
      }
    }
    lineOffset += line.length
  }
  let codeIndex = 0
  while (codeIndex < source.length) {
    if (source[codeIndex] !== "`") {
      codeIndex += 1
      continue
    }
    if (budget.remaining <= 0) break
    const end = codeSpanEnd(source, codeIndex, source.length, budget)
    if (end === undefined) {
      let run = 1
      while (source[codeIndex + run] === "`") run += 1
      codeIndex += run
      continue
    }
    const content = source.slice(codeIndex, end)
    if (
      content.includes("![") ||
      content.includes("attachment:") ||
      /<img\b/i.test(content)
    ) {
      mark(codeIndex, end, false)
    }
    codeIndex = end
  }
  const flags = new Uint8Array(length)
  let strongDepth = 0
  let softDepth = 0
  for (let index = 0; index < length; index += 1) {
    strongDepth += strong[index]!
    softDepth += soft[index]!
    if (strongDepth > 0) {
      flags[index] = 1
      continue
    }
    if (softDepth <= 0) continue
    const char = source[index]
    if (char === "*" || char === "_" || char === "~") continue
    flags[index] = 1
  }
  return flags
}

const boundLine = (
  line: string,
  offset: number,
  protectedFlags: Uint8Array,
  state: BoundState
): string => {
  if (line.length === 0) return line
  let lineProtected = false
  for (let flagIndex = offset; flagIndex < offset + line.length; flagIndex += 1) {
    if (protectedFlags[flagIndex] === 1) {
      lineProtected = true
      break
    }
  }
  const chars = line.split("")
  let changed = false
  let columns = 0
  let index = 0
  while (index < chars.length) {
    const char = chars[index]!
    if (char === " ") {
      columns += 1
      if (columns > MAX_LEADING_INDENT && !lineProtected) {
        chars[index] = "\u00A0"
        changed = true
      }
      index += 1
      continue
    }
    if (char === "\t") {
      const next = (Math.floor(columns / 4) + 1) * 4
      if (next > MAX_LEADING_INDENT && !lineProtected) {
        chars[index] = "\u00A0"
        changed = true
      }
      columns = next
      index += 1
      continue
    }
    break
  }
  let forceAllMarkers = false
  if (lineProtected) {
    let blockquoteMarkers = 0
    for (const char of chars) {
      if (char === ">") blockquoteMarkers += 1
    }
    forceAllMarkers = blockquoteMarkers > 4_096
  }
  let markers = 0
  index = 0
  while (index < chars.length) {
    while (chars[index] === " " || chars[index] === "\t") index += 1
    if (chars[index] === ">") {
      if (protectedFlags[offset + index] === 1) {
        index += 1
        if (chars[index] === " " || chars[index] === "\t") index += 1
        continue
      }
      markers += 1
      const remaining = state.markers
      const limit = Math.min(MAX_CONTAINER_DEPTH, remaining)
      state.markers = Math.max(0, remaining - 1)
      if (
        (markers > limit && !(lineProtected && remaining > 0)) ||
        forceAllMarkers
      ) {
        chars[index] = "\u00A0"
        changed = true
      }
      index += 1
      if (chars[index] === " " || chars[index] === "\t") index += 1
      continue
    }
    if (protectedFlags[offset + index] === 1) break
    let end = index
    if (chars[end] === "-" || chars[end] === "+" || chars[end] === "*") {
      end += 1
    } else {
      while (chars[end] !== undefined && chars[end]! >= "0" && chars[end]! <= "9") {
        end += 1
      }
      if (end === index || (chars[end] !== "." && chars[end] !== ")")) break
      end += 1
    }
    if (chars[end] !== " " && chars[end] !== "\t") break
    markers += 1
    const remaining = state.markers
    const limit = Math.min(MAX_CONTAINER_DEPTH, remaining)
    state.markers = Math.max(0, remaining - 1)
    if (markers > limit && !(lineProtected && remaining > 0)) {
      const marker = chars[end - 1]!
      if (marker === "." || marker === ")") {
        chars[end - 1] = "\u00A0"
      } else {
        chars[index] = "\u00A0"
      }
      changed = true
    }
    while (chars[end] === " " || chars[end] === "\t") end += 1
    index = end
  }
  let run = 0
  let previous = ""
  for (let charIndex = 0; charIndex < chars.length; charIndex += 1) {
    const char = chars[charIndex]!
    if (protectedFlags[offset + charIndex] === 1) {
      previous = ""
      run = 0
      continue
    }
    const code = char.charCodeAt(0)
    if (isPunctuation(code) && char === previous) {
      run += 1
    } else {
      previous = isPunctuation(code) ? char : ""
      run = previous === "" ? 0 : 1
    }
    if (run > 64) {
      chars[charIndex] = " "
      changed = true
      continue
    }
    if (code === 96) {
      if (state.backticks > 0) {
        state.backticks -= 1
        continue
      }
      chars[charIndex] = " "
      changed = true
      continue
    }
    if (
      code !== 42 &&
      code !== 60 &&
      code !== 91 &&
      code !== 93 &&
      code !== 95 &&
      code !== 126
    ) {
      continue
    }
    if (state.remaining > 0) {
      state.remaining -= 1
      continue
    }
    chars[charIndex] = " "
    changed = true
  }
  return changed ? chars.join("") : line
}

const boundedSource = (source: string): string | undefined => {
  if (source.length > MAX_ATTACHMENT_SOURCE_CHARS) return undefined
  let lines = 1
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index)
    if (code === 10) lines += 1
    else if (code === 13) {
      lines += 1
      if (source.charCodeAt(index + 1) === 10) index += 1
    }
    if (lines > MAX_SOURCE_LINES) return undefined
  }
  const state: BoundState = {
    remaining: MAX_INLINE_DELIMITERS,
    markers: MAX_CONTAINER_MARKERS,
    backticks: 256
  }
  const protectedFlags = protectAttachmentSyntax(source)
  let offset = 0
  const bounded = source
    .split(/(\r\n|\r|\n)/)
    .map((part) => {
      if (part === "\r\n" || part === "\r" || part === "\n") {
        offset += part.length
        return part
      }
      const line = boundLine(part, offset, protectedFlags, state)
      offset += part.length
      return line
    })
    .join("")
  if (bounded === source) return source
  let changed = 0
  for (let index = 0; index < source.length; index += 1) {
    if (bounded[index] !== source[index]) changed += 1
  }
  if (changed > 131_072) return undefined
  return bounded
}

const decodeAttachmentName = (
  raw: string,
  unescapeBackslashes = true
): string => {
  const unescaped = unescapeBackslashes
    ? raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
    : raw
  try {
    return decodeURIComponent(unescaped)
  } catch {
    return unescaped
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

const decodeHtmlEntities = (value: string): string =>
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

interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

interface Definition {
  readonly url: string
  readonly title?: string | null | undefined
  readonly urlStart?: number | undefined
  readonly urlEnd?: number | undefined
}

interface MarkdownNode {
  type: string
  position?: {
    start: { offset?: number }
    end: { offset?: number }
  }
  url?: string
  alt?: string
  title?: string | null
  identifier?: string
  value?: string
  children?: MarkdownNode[]
}

interface HtmlImageTag {
  readonly start: number
  readonly end: number
  readonly srcStart: number
  readonly srcEnd: number
  readonly value: string
  readonly quoted: boolean
}

const omitted = (name: string, reason: string): string =>
  `(attachment ${sanitizeMarkdownInline(name)} omitted: ${sanitizeMarkdownInline(reason)})`

const ALT_SPECIAL = /[\\`\[\]<>\&\*_~]/

const escapeAltText = (alt: string): string => {
  let out = ""
  for (let index = 0; index < alt.length; index += 1) {
    const char = alt[index]!
    if (char === "\r") {
      if (alt[index + 1] === "\n") index += 1
      out += "&#10;"
      continue
    }
    if (char === "\n") {
      out += "&#10;"
      continue
    }
    out += ALT_SPECIAL.test(char) ? `\\${char}` : char
  }
  return out
}

const inlineAlt = (alt: string): string => escapeAltText(alt)

const inlineTitle = (title: string): string => {
  let out = ""
  for (let index = 0; index < title.length; index += 1) {
    const char = title[index]!
    if (char === "\r") {
      if (title[index + 1] === "\n") index += 1
      out += "\n"
      continue
    }
    if (char === "\\" || char === '"' || char === "&") {
      out += `\\${char}`
      continue
    }
    out += char
  }
  return out
}

const replacementText = (
  name: string,
  resolved: string | null | undefined
): string | undefined => {
  if (resolved === undefined) return undefined
  if (resolved === null) return omitted(name, "unsupported image type")
  if (resolved.startsWith(ATTACHMENT_OMIT_PREFIX)) {
    return omitted(name, resolved.slice(ATTACHMENT_OMIT_PREFIX.length))
  }
  return undefined
}

const markdownDestination = (resolved: string): string =>
  /[()\s<>\\]/.test(resolved)
    ? `<${resolved
        .replace(/\\/g, "\\\\")
        .replace(/</g, "%3C")
        .replace(/>/g, "%3E")
        .replace(/[\r\n]+/g, "%0A")}>`
    : resolved

const definitionUrlSpan = (
  source: string,
  start: number,
  end: number
): { readonly start: number; readonly end: number } | undefined => {
  const raw = source.slice(start, end)
  const open = raw.indexOf("[")
  if (open < 0) return undefined
  let index = open + 1
  let labelEnd = -1
  while (index < raw.length) {
    const char = raw[index]
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === "[") return undefined
    if (char === "]") {
      if (raw[index + 1] === ":") {
        labelEnd = index
        break
      }
      return undefined
    }
    index += 1
  }
  if (labelEnd < 0) return undefined
  index = labelEnd + 2
  let atLineStart = false
  while (index < raw.length) {
    const char = raw[index]
    if (char === "\n" || char === "\r") {
      atLineStart = true
      index += 1
      continue
    }
    if (char === " " || char === "\t") {
      index += 1
      continue
    }
    if (atLineStart && char === ">") {
      index += 1
      if (raw[index] === " " || raw[index] === "\t") index += 1
      atLineStart = true
      continue
    }
    break
  }
  if (index >= raw.length) return undefined
  if (raw[index] === "<") {
    let close = index + 1
    while (close < raw.length) {
      const char = raw[close]
      if (char === "\\" && close + 1 < raw.length) {
        close += 2
        continue
      }
      if (char === ">") {
        return { start: start + index, end: start + close + 1 }
      }
      close += 1
    }
    return undefined
  }
  const urlStart = index
  while (index < raw.length && !/\s/.test(raw[index]!)) index += 1
  if (index === urlStart) return undefined
  return { start: start + urlStart, end: start + index }
}

const resolveImage = (
  node: MarkdownNode,
  resolve: AttachmentResolver,
  definitions: ReadonlyMap<string, Definition>,
  positionOffset: number,
  rewrittenDefinitions: Set<string>
): Replacement | undefined => {
  const definition =
    node.type === "imageReference" && node.identifier !== undefined
      ? definitions.get(node.identifier)
      : undefined
  if (
    node.type === "imageReference" &&
    node.identifier !== undefined &&
    rewrittenDefinitions.has(node.identifier)
  ) {
    return undefined
  }
  const url = node.type === "image" ? node.url : definition?.url
  if (url === undefined || !url.startsWith("attachment:")) {
    return undefined
  }
  const nodeStart = node.position?.start.offset
  const nodeEnd = node.position?.end.offset
  if (nodeStart === undefined || nodeEnd === undefined) return undefined
  const start = nodeStart + positionOffset
  const end = nodeEnd + positionOffset
  const name = decodeAttachmentName(url.slice("attachment:".length))
  const resolved = resolve(name)
  if (resolved === undefined) return undefined
  const omittedText = replacementText(name, resolved)
  if (omittedText !== undefined) {
    return { start, end, text: omittedText }
  }
  if (
    node.type === "imageReference" &&
    node.identifier !== undefined &&
    definition !== undefined &&
    definition.urlStart !== undefined &&
    definition.urlEnd !== undefined
  ) {
    rewrittenDefinitions.add(node.identifier)
    return {
      start: definition.urlStart,
      end: definition.urlEnd,
      text: markdownDestination(resolved as string)
    }
  }
  const title = node.type === "image" ? node.title : definition?.title
  const titleSuffix =
    title === undefined || title === null ? "" : ` "${inlineTitle(title)}"`
  const destination = markdownDestination(resolved as string)
  return {
    start,
    end,
    text: `![${inlineAlt(node.alt ?? "")}](${destination}${titleSuffix})`
  }
}

const findTagEnd = (
  raw: string,
  start: number,
  limit: number = raw.length,
  budget?: ScanBudget
): number => {
  if (!spendScan(budget, limit - start)) return -1
  let quote: string | undefined
  for (let index = start; index < limit; index += 1) {
    const char = raw[index]
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === ">") return index + 1
  }
  return -1
}

interface ScannedHtmlAttribute {
  readonly name: string
  readonly valueStart: number
  readonly valueEnd: number
  readonly quoted: boolean
}

const scanHtmlAttribute = (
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

const findHtmlImages = (raw: string): HtmlImageTag[] => {
  const images: HtmlImageTag[] = []
  const lowerRaw = raw.replace(/[A-Z]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 32)
  )
  let position = 0
  while (position < raw.length) {
    const open = raw.indexOf("<", position)
    if (open < 0) break
    if (raw.startsWith("<!--", open)) {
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
      const close = lowerRaw.indexOf(`</${rawElement[1]}>`, open + rawElement[0].length)
      position = close < 0 ? raw.length : close + rawElement[1]!.length + 3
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

const htmlImageReplacements = (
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
    const name = decodeAttachmentName(
      image.value.slice("attachment:".length),
      false
    )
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

interface CodeRange {
  readonly start: number
  readonly end: number
}



const isCompleteHtmlTag = (text: string): boolean => {
  if (text[0] !== "<") return false
  let index = 1
  if (text[index] === "/") index += 1
  const name = /[A-Za-z][A-Za-z0-9-]*/y
  name.lastIndex = index
  const match = name.exec(text)
  if (match === null) return false
  index += match[0].length
  for (;;) {
    while (index < text.length && /\s/.test(text[index]!)) index += 1
    if (text[index] === ">") return text.slice(index + 1).trim() === ""
    if (text[index] === "/" && text[index + 1] === ">") {
      return text.slice(index + 2).trim() === ""
    }
    if (text[index] === undefined) return false
    const scanned = scanHtmlAttribute(text, index, true)
    if (scanned === undefined) return false
    index = scanned.next
  }
}

const codeRanges = (source: string): CodeRange[] => {
  const ranges: CodeRange[] = []
  const prefix = /^(?:[ \t]{0,3}>[ \t]?|[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)+/
  const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/
  let fence:
    | {
        readonly char: string
        readonly length: number
        readonly start: number
        readonly requiredIndent: number
        readonly quoted: boolean
      }
    | undefined
  let offset = 0
  let html:
    | "comment"
    | "declaration"
    | "cdata"
    | "pi"
    | "block"
    | { readonly tag: string }
    | undefined
  for (const line of source.split(/(?<=\r\n|\r|\n)/)) {
    const text = line.replace(/\r\n$|\r$|\n$/, "")
    const stripped = text.replace(prefix, "")
    if (fence !== undefined) {
      const indent = /^ */.exec(text)?.[0].length ?? 0
      if (!fence.quoted && text.trim() !== "" && indent < fence.requiredIndent) {
        ranges.push({ start: fence.start, end: offset })
        fence = undefined
      } else {
        const closingIndent = Math.min(64, fence.requiredIndent + 3)
        const closer = new RegExp(
          `^[ \\t]{0,${closingIndent}}(${fence.char}{${fence.length},})[ \\t]*$`
        )
        const candidate = fence.quoted
          ? text.replace(/^(?:[ \t]{0,3}>[ \t]?)+/, "")
          : text
        let closingColumns = 0
        for (const char of /^[ \t]*/.exec(candidate)?.[0] ?? "") {
          closingColumns =
            char === "\t"
              ? (Math.floor(closingColumns / 4) + 1) * 4
              : closingColumns + 1
        }
        const close =
          closingColumns <= closingIndent ? closer.exec(candidate) : null
        if (close !== null) {
          ranges.push({ start: fence.start, end: offset + line.length })
          fence = undefined
        }
        offset += line.length
        continue
      }
    }
    if (html !== undefined) {
      if (html === "comment") {
        if (text.includes("-->") || text.includes("--!>")) html = undefined
      } else if (html === "declaration") {
        if (text.includes(">")) html = undefined
      } else if (html === "cdata") {
        if (text.includes("]]>")) html = undefined
      } else if (html === "pi") {
        if (text.includes("?>")) html = undefined
      } else if (html === "block") {
        if (text.trim() === "") html = undefined
      } else if (new RegExp(`</${html.tag}>`, "i").test(text)) {
        html = undefined
      }
      offset += line.length
      continue
    }
    const htmlStart = stripped.trimStart()
    if (htmlStart.startsWith("<!--")) {
      if (!htmlStart.includes("-->") && !htmlStart.includes("--!>")) {
        html = "comment"
      }
      offset += line.length
      continue
    }
    if (/^<!\[CDATA\[/i.test(htmlStart)) {
      if (!htmlStart.includes("]]>")) html = "cdata"
      offset += line.length
      continue
    }
    if (/^<\?/.test(htmlStart)) {
      if (!htmlStart.includes("?>")) html = "pi"
      offset += line.length
      continue
    }
    if (/^<![A-Z]/i.test(htmlStart)) {
      if (!htmlStart.includes(">")) html = "declaration"
      offset += line.length
      continue
    }
    const raw = /^<(script|style|pre|textarea|xmp|plaintext|template|iframe)\b/i.exec(htmlStart)
    if (raw !== null) {
      html = { tag: raw[1]!.toLowerCase() }
      offset += line.length
      continue
    }
    if (/^<\/?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)\b/i.test(htmlStart)) {
      html = "block"
      offset += line.length
      continue
    }
    if (isCompleteHtmlTag(htmlStart)) {
      html = "block"
      offset += line.length
      continue
    }
    const open = opener.exec(stripped)
    if (open !== null && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      fence = {
        char: open[1]![0]!,
        length: open[1]!.length,
        start: offset,
        requiredIndent: text.length - stripped.length,
        quoted: /^[ \t]{0,3}>/.test(text)
      }
      offset += line.length
      continue
    }
    offset += line.length
  }
  if (fence !== undefined) {
    ranges.push({ start: fence.start, end: source.length })
  }
  return ranges
}

const astCodeRanges = (root: MarkdownNode): CodeRange[] => {
  const ranges: CodeRange[] = []
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (
      (node.type === "code" || node.type === "inlineCode") &&
      start !== undefined &&
      end !== undefined
    ) {
      ranges.push({ start, end })
    }
    const children = node.children
    if (children !== undefined) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!)
      }
    }
  }
  return ranges
}

const mergeCodeRanges = (ranges: ReadonlyArray<CodeRange>): CodeRange[] => {
  const sorted = [...ranges].sort((left, right) => left.start - right.start)
  const merged: CodeRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: range.end }
      }
      continue
    }
    merged.push(range)
  }
  return merged
}

const insideCode = (
  offset: number | undefined,
  ranges: ReadonlyArray<CodeRange>
): boolean => {
  if (offset === undefined) return false
  let low = 0
  let high = ranges.length - 1
  let best = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (ranges[middle]!.start <= offset) {
      best = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best >= 0 && offset < ranges[best]!.end
}

const collectDefinitions = (
  root: MarkdownNode,
  out: Map<string, Definition>,
  code: ReadonlyArray<CodeRange>,
  positionOffset: number,
  source: string
): void => {
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const start = node.position?.start.offset
    if (
      node.type === "definition" &&
      node.identifier !== undefined &&
      node.url !== undefined &&
      !insideCode(start === undefined ? undefined : start + positionOffset, code) &&
      !out.has(node.identifier)
    ) {
      const nodeStart = node.position?.start.offset
      const nodeEnd = node.position?.end.offset
      const span =
        nodeStart === undefined || nodeEnd === undefined
          ? undefined
          : definitionUrlSpan(
              source,
              nodeStart + positionOffset,
              nodeEnd + positionOffset
            )
      out.set(node.identifier, {
        url: node.url,
        title: node.title,
        urlStart: span?.start,
        urlEnd: span?.end
      })
    }
    const children = node.children
    if (children !== undefined) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!)
      }
    }
  }
}

const collectReplacements = (
  root: MarkdownNode,
  source: string,
  resolve: AttachmentResolver,
  definitions: ReadonlyMap<string, Definition>,
  code: ReadonlyArray<CodeRange>,
  positionOffset: number
): Replacement[] => {
  const replacements: Replacement[] = []
  const rewrittenDefinitions = new Set<string>()
  const stack = [root]
  let rawTextTag: string | undefined
  while (stack.length > 0) {
    const node = stack.pop()!
    const start = node.position?.start.offset
    if (node.type === "html") {
      const value = (node.value ?? "").trimStart()
      const lower = value.toLowerCase()
      if (rawTextTag !== undefined) {
        if (lower.includes(`</${rawTextTag}`)) rawTextTag = undefined
      } else {
        const open =
          /^<(script|style|textarea|title|xmp|plaintext|template|iframe)\b/i.exec(
            value
          )
        if (open !== null) {
          const tag = open[1]!.toLowerCase()
          if (!lower.includes(`</${tag}`)) rawTextTag = tag
          else replacements.push(...htmlImageReplacements(node, source, resolve, positionOffset))
        } else if (!insideCode(start === undefined ? undefined : start + positionOffset, code)) {
          replacements.push(...htmlImageReplacements(node, source, resolve, positionOffset))
        }
      }
    } else if (
      rawTextTag === undefined &&
      !insideCode(start === undefined ? undefined : start + positionOffset, code)
    ) {
      if (node.type === "image" || node.type === "imageReference") {
        const replacement = resolveImage(
          node,
          resolve,
          definitions,
          positionOffset,
          rewrittenDefinitions
        )
        if (replacement !== undefined) replacements.push(replacement)
      }
    }
    const children = node.children
    if (children !== undefined) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!)
      }
    }
  }
  return replacements
}

export const expandMarkdownAttachments = (
  source: string,
  resolve: AttachmentResolver
): string => {
  const bounded = boundedSource(source)
  if (bounded === undefined) return source
  const positionOffset = source.startsWith("\uFEFF") ? 1 : 0
  const parseInput = bounded
  let root: MarkdownNode
  try {
    root = fromMarkdown(parseInput) as unknown as MarkdownNode
  } catch {
    return source
  }
  const parserCode = astCodeRanges(root).map((range) => ({
    start: range.start + positionOffset,
    end: range.end + positionOffset
  }))
  const code = mergeCodeRanges(
    bounded === source ? parserCode : parserCode.concat(codeRanges(source))
  )
  const definitions = new Map<string, Definition>()
  collectDefinitions(root, definitions, code, positionOffset, source)
  const replacements = collectReplacements(
    root,
    source,
    resolve,
    definitions,
    code,
    positionOffset
  )
  replacements.sort(
    (left, right) => left.start - right.start || left.end - right.end
  )
  const parts: string[] = []
  let cursor = 0
  for (const replacement of replacements) {
    if (replacement.start < cursor) continue
    parts.push(source.slice(cursor, replacement.start), replacement.text)
    cursor = replacement.end
  }
  parts.push(source.slice(cursor))
  return parts.join("")
}
