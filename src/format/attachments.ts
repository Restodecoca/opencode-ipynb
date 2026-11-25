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
const MAX_PROTECTED_SPAN = 4_096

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

const codeSpanEnd = (
  source: string,
  start: number,
  limit: number
): number | undefined => {
  let run = 1
  while (source[start + run] === "`") run += 1
  const searchLimit = Math.min(limit, start + run + MAX_PROTECTED_SPAN)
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
  limit: number
): number => {
  let depth = 1
  let index = start + 2
  while (index < limit) {
    const char = source[index]
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === "`") {
      const end = codeSpanEnd(source, index, limit)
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
  const flags = new Uint8Array(source.length)
  const mark = (start: number, end: number, keepEmphasis: boolean): void => {
    for (let index = start; index < end && index < source.length; index += 1) {
      const char = source[index]
      if (keepEmphasis && (char === "*" || char === "_" || char === "~")) continue
      flags[index] = 1
    }
  }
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
    const altClose = findAltClose(
      source,
      start,
      Math.min(source.length, start + MAX_PROTECTED_SPAN + 1)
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
    const end = findTagEnd(source, start + 1, start + 1 + MAX_PROTECTED_SPAN)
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
  let lineOffset = 0
  for (const line of source.split(/(?<=\r\n|\r|\n)/)) {
    if (line.length <= 4_096) {
      const text = line.replace(/\r\n$|\r$|\n$/, "")
      const definition =
        /^(?:[ \t]{0,3}>[ \t]?|[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)*[ \t]{0,3}\[[^\]\n]+\]:/.exec(
          text
        )
      if (definition !== null) {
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
    const end = codeSpanEnd(source, codeIndex, source.length)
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
  return flags
}

const boundLine = (
  line: string,
  offset: number,
  protectedFlags: Uint8Array,
  state: BoundState
): string => {
  if (line.length === 0) return line
  const chars = line.split("")
  let changed = false
  let columns = 0
  let index = 0
  while (index < chars.length) {
    const char = chars[index]!
    if (char === " ") {
      columns += 1
      if (columns > MAX_LEADING_INDENT) {
        chars[index] = "\u00A0"
        changed = true
      }
      index += 1
      continue
    }
    if (char === "\t") {
      const next = (Math.floor(columns / 4) + 1) * 4
      if (next > MAX_LEADING_INDENT) {
        chars[index] = "\u00A0"
        changed = true
      }
      columns = next
      index += 1
      continue
    }
    break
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
      const limit = Math.min(MAX_CONTAINER_DEPTH, state.markers)
      state.markers = Math.max(0, state.markers - 1)
      if (markers > limit) {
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
    const limit = Math.min(MAX_CONTAINER_DEPTH, state.markers)
    state.markers = Math.max(0, state.markers - 1)
    if (markers > limit) {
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
  return source
    .split(/(\r\n|\r|\n)/)
    .map((part) => {
      if (part === "\r\n" || part === "\r" || part === "\n") {
        offset += part.length
        return part
      }
      const bounded = boundLine(part, offset, protectedFlags, state)
      offset += part.length
      return bounded
    })
    .join("")
}

const decodeAttachmentName = (raw: string): string => {
  const unescaped = raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
  try {
    return decodeURIComponent(unescaped)
  } catch {
    return unescaped
  }
}

const decodeHtmlEntities = (value: string): string =>
  value.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]*));/gi, (match, hex, decimal, name) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    if (decimal !== undefined) {
      const code = Number.parseInt(decimal, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match
    }
    const decoded = decodeNamedCharacterReference(String(name))
    return decoded === false ? match : decoded
  })

interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

interface Definition {
  readonly url: string
  readonly title?: string | null | undefined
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
}

const omitted = (name: string, reason: string): string =>
  `(attachment ${sanitizeMarkdownInline(name)} omitted: ${reason})`

const inlineAlt = (alt: string): string =>
  alt
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/[\[\]]/g, "\\$&")

const inlineTitle = (title: string): string =>
  title
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')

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

const resolveImage = (
  node: MarkdownNode,
  resolve: AttachmentResolver,
  definitions: ReadonlyMap<string, Definition>
): Replacement | undefined => {
  const definition =
    node.type === "imageReference" && node.identifier !== undefined
      ? definitions.get(node.identifier)
      : undefined
  const url = node.type === "image" ? node.url : definition?.url
  if (url === undefined || !url.startsWith("attachment:")) {
    return undefined
  }
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (start === undefined || end === undefined) return undefined
  const name = decodeAttachmentName(url.slice("attachment:".length))
  const resolved = resolve(name)
  if (resolved === undefined) return undefined
  const omittedText = replacementText(name, resolved)
  if (omittedText !== undefined) {
    return { start, end, text: omittedText }
  }
  const title = node.type === "image" ? node.title : definition?.title
  const titleSuffix =
    title === undefined || title === null ? "" : ` "${inlineTitle(title)}"`
  const destination = /[()\s<>]/.test(resolved as string)
    ? `<${(resolved as string)
        .replace(/\\/g, "\\\\")
        .replace(/</g, "%3C")
        .replace(/>/g, "%3E")
        .replace(/[\r\n]+/g, "%0A")}>`
    : (resolved as string)
  return {
    start,
    end,
    text: `![${inlineAlt(node.alt ?? "")}](${destination}${titleSuffix})`
  }
}

const findTagEnd = (
  raw: string,
  start: number,
  limit: number = raw.length
): number => {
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

const parseSrcAttribute = (
  tag: string
): { readonly start: number; readonly end: number; readonly value: string } | undefined => {
  let index = 4
  while (index < tag.length) {
    while (index < tag.length && /\s/.test(tag[index]!)) index += 1
    if (index >= tag.length || tag[index] === "/" || tag[index] === ">") return undefined
    const nameStart = index
    while (index < tag.length && !/[\s=/>]/.test(tag[index]!)) index += 1
    const name = tag.slice(nameStart, index).toLowerCase()
    while (index < tag.length && /\s/.test(tag[index]!)) index += 1
    if (tag[index] !== "=") continue
    index += 1
    while (index < tag.length && /\s/.test(tag[index]!)) index += 1
    let start: number
    let end: number
    const quote = tag[index]
    if (quote === '"' || quote === "'") {
      start = index + 1
      end = tag.indexOf(quote, start)
      if (end < 0) return undefined
      index = end + 1
    } else {
      start = index
      while (index < tag.length && !/[\s>]/.test(tag[index]!)) index += 1
      end = index
    }
    if (name === "src") {
      return { start, end, value: decodeHtmlEntities(tag.slice(start, end)) }
    }
  }
  return undefined
}

const findHtmlImages = (raw: string): HtmlImageTag[] => {
  const images: HtmlImageTag[] = []
  const lowerRaw = raw.toLowerCase()
  let position = 0
  while (position < raw.length) {
    const open = raw.indexOf("<", position)
    if (open < 0) break
    if (raw.startsWith("<!--", open)) {
      const close = raw.indexOf("-->", open + 4)
      position = close < 0 ? raw.length : close + 3
      continue
    }
    const lower = lowerRaw.slice(open, open + 10)
    const rawElement = /^<(script|style|textarea|title)\b/.exec(lower)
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
          value: src.value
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

const htmlImageReplacements = (
  node: MarkdownNode,
  source: string,
  resolve: AttachmentResolver
): Replacement[] => {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (node.type !== "html" || start === undefined || end === undefined) return []
  const raw = source.slice(start, end)
  const replacements: Replacement[] = []
  for (const image of findHtmlImages(raw)) {
    const name = decodeAttachmentName(image.value.slice("attachment:".length))
    const resolved = resolve(name)
    if (resolved === undefined) continue
    const omittedText = replacementText(name, resolved)
    if (omittedText !== undefined) {
      replacements.push({
        start: start + image.start,
        end: start + image.end,
        text: omittedText
      })
      continue
    }
    replacements.push({
      start: start + image.srcStart,
      end: start + image.srcEnd,
      text: resolved as string
    })
  }
  return replacements
}

interface CodeRange {
  readonly start: number
  readonly end: number
}



const codeRanges = (source: string): CodeRange[] => {
  const ranges: CodeRange[] = []
  const prefix = /^(?:[ \t]{0,3}>[ \t]?|[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)+/
  const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/
  const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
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
  let html: "comment" | "block" | { readonly tag: string } | undefined
  for (const line of source.split(/(?<=\r\n|\r|\n)/)) {
    const text = line.replace(/\r\n$|\r$|\n$/, "")
    const stripped = text.replace(prefix, "")
    if (fence !== undefined) {
      const indent = /^ */.exec(text)?.[0].length ?? 0
      if (!fence.quoted && text.trim() !== "" && indent < fence.requiredIndent) {
        ranges.push({ start: fence.start, end: offset })
        fence = undefined
      } else {
        const close = closer.exec(text.replace(/^(?:[ \t]{0,3}>[ \t]?)+/, ""))
        if (
          close !== null &&
          close[1]![0] === fence.char &&
          close[1]!.length >= fence.length
        ) {
          ranges.push({ start: fence.start, end: offset + line.length })
          fence = undefined
        }
        offset += line.length
        continue
      }
    }
    if (html !== undefined) {
      if (html === "comment") {
        if (text.includes("-->")) html = undefined
      } else if (html === "block") {
        if (text.trim() === "") html = undefined
      } else if (new RegExp(`</${html.tag}>`, "i").test(text)) {
        html = undefined
      }
      offset += line.length
      continue
    }
    const trimmed = text.trimStart()
    if (trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) html = "comment"
      offset += line.length
      continue
    }
    const raw = /^<(script|style|pre|textarea)\b/i.exec(trimmed)
    if (raw !== null) {
      html = { tag: raw[1]!.toLowerCase() }
      offset += line.length
      continue
    }
    if (/^<\/?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)\b/i.test(trimmed)) {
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

const insideCode = (
  offset: number | undefined,
  ranges: ReadonlyArray<CodeRange>
): boolean =>
  offset !== undefined &&
  ranges.some((range) => offset >= range.start && offset < range.end)

const collectDefinitions = (
  root: MarkdownNode,
  out: Map<string, Definition>,
  code: ReadonlyArray<CodeRange>
): void => {
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (
      node.type === "definition" &&
      node.identifier !== undefined &&
      node.url !== undefined &&
      !insideCode(node.position?.start.offset, code) &&
      !out.has(node.identifier)
    ) {
      out.set(node.identifier, { url: node.url, title: node.title })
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
  code: ReadonlyArray<CodeRange>
): Replacement[] => {
  const replacements: Replacement[] = []
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const start = node.position?.start.offset
    if (!insideCode(start, code)) {
      if (node.type === "image" || node.type === "imageReference") {
        const replacement = resolveImage(node, resolve, definitions)
        if (replacement !== undefined) replacements.push(replacement)
      } else if (node.type === "html") {
        replacements.push(...htmlImageReplacements(node, source, resolve))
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
  let root: MarkdownNode
  try {
    root = fromMarkdown(bounded) as unknown as MarkdownNode
  } catch {
    return source
  }
  const parserCode = astCodeRanges(root)
  const code =
    bounded === source ? parserCode : parserCode.concat(codeRanges(source))
  const definitions = new Map<string, Definition>()
  collectDefinitions(root, definitions, code)
  const replacements = collectReplacements(
    root,
    source,
    resolve,
    definitions,
    code
  )
  replacements.sort((left, right) => right.start - left.start)
  let result = source
  let lastStart = Number.POSITIVE_INFINITY
  for (const replacement of replacements) {
    if (replacement.end > lastStart) continue
    result =
      result.slice(0, replacement.start) +
      replacement.text +
      result.slice(replacement.end)
    lastStart = replacement.start
  }
  return result
}
