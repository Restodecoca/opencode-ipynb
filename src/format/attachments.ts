import { sanitizeMarkdownInline } from "../utils/markdown-safe.js"

export type AttachmentResolver = (name: string) => string | null | undefined

export const ATTACHMENT_OMIT_PREFIX = "__opencode_ipynb_omit__:"

const decodeAttachmentName = (raw: string): string => {
  const unescaped = raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1")
  try {
    return decodeURIComponent(unescaped)
  } catch {
    return unescaped
  }
}

const skippedDestination = (
  text: string,
  openParen: number
): { readonly start: number; readonly end: number; readonly closeParen: number } | undefined => {
  let pos = openParen + 1
  while (text[pos] === " " || text[pos] === "\t") pos += 1
  const start = pos
  if (text[pos] === "<") {
    pos += 1
    const destinationStart = pos
    while (pos < text.length && text[pos] !== ">") {
      if (text[pos] === "\\") pos += 1
      pos += 1
    }
    if (text[pos] !== ">") return undefined
    return {
      start: destinationStart,
      end: pos,
      closeParen: findCloseParen(text, pos + 1)
    }
  }

  let depth = 0
  while (pos < text.length) {
    const char = text[pos]
    if (char === "\\") {
      pos += 2
      continue
    }
    if (char === " " || char === "\t" || char === "\n") break
    if (char === "(") depth += 1
    if (char === ")") {
      if (depth === 0) return { start, end: pos, closeParen: pos }
      depth -= 1
    }
    pos += 1
  }
  if (depth !== 0) return undefined
  return { start, end: pos, closeParen: findCloseParen(text, pos) }
}

const findCloseParen = (text: string, from: number): number => {
  let pos = from
  while (text[pos] === " " || text[pos] === "\t") pos += 1
  if (text[pos] === '"' || text[pos] === "'") {
    const quote = text[pos]
    pos += 1
    while (pos < text.length && text[pos] !== quote) {
      if (text[pos] === "\\") pos += 1
      pos += 1
    }
    if (text[pos] !== quote) return -1
    pos += 1
    while (text[pos] === " " || text[pos] === "\t") pos += 1
  }
  return text[pos] === ")" ? pos : -1
}

const imageAt = (
  text: string,
  start: number,
  resolve: AttachmentResolver
): { readonly end: number; readonly replacement: string } | undefined => {
  let pos = start + 2
  let depth = 1
  while (pos < text.length) {
    if (text[pos] === "\\") {
      pos += 2
      continue
    }
    if (text[pos] === "[") depth += 1
    if (text[pos] === "]") {
      depth -= 1
      if (depth === 0) break
    }
    pos += 1
  }
  if (depth !== 0 || text[pos + 1] !== "(") return undefined
  const destination = skippedDestination(text, pos + 1)
  if (destination === undefined || destination.closeParen < 0) return undefined
  const rawName = text.slice(destination.start, destination.end)
  if (!rawName.startsWith("attachment:")) return undefined
  const name = decodeAttachmentName(rawName.slice("attachment:".length))
  const resolved = resolve(name)
  if (resolved === undefined) return undefined
  if (resolved === null) {
    return {
      end: destination.closeParen + 1,
      replacement: `(attachment ${sanitizeMarkdownInline(name)} omitted: unsupported image type)`
    }
  }
  if (resolved.startsWith(ATTACHMENT_OMIT_PREFIX)) {
    return {
      end: destination.closeParen + 1,
      replacement: `(attachment ${sanitizeMarkdownInline(name)} omitted: ${resolved.slice(ATTACHMENT_OMIT_PREFIX.length)})`
    }
  }
  return {
    end: destination.closeParen + 1,
    replacement:
      text.slice(start, destination.start) +
      resolved +
      text.slice(destination.end, destination.closeParen + 1)
  }
}

const htmlImageAt = (
  text: string,
  start: number,
  resolve: AttachmentResolver
): { readonly end: number; readonly replacement: string } | undefined => {
  const after = text[start + 4]
  if (after !== undefined && !/[\s/>]/.test(after)) return undefined
  let pos = start + 4
  let quote = ""
  while (pos < text.length) {
    const char = text[pos]
    if (quote !== "") {
      if (char === quote) quote = ""
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === ">") {
      break
    }
    pos += 1
  }
  if (text[pos] !== ">") return undefined
  const tag = text.slice(start, pos + 1)
  const src = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag)
  if (src === null) return undefined
  const rawDestination = src[1] ?? src[2] ?? src[3] ?? ""
  const decodedDestination = rawDestination.replace(/&amp;/gi, "&")
  if (!decodedDestination.startsWith("attachment:")) return undefined
  const name = decodeAttachmentName(decodedDestination.slice("attachment:".length))
  const resolved = resolve(name)
  if (resolved === undefined) return undefined
  if (resolved === null) {
    return {
      end: pos + 1,
      replacement: `(attachment ${sanitizeMarkdownInline(name)} omitted: unsupported image type)`
    }
  }
  if (resolved.startsWith(ATTACHMENT_OMIT_PREFIX)) {
    return {
      end: pos + 1,
      replacement: `(attachment ${sanitizeMarkdownInline(name)} omitted: ${resolved.slice(ATTACHMENT_OMIT_PREFIX.length)})`
    }
  }
  const valueOffset = src.index + src[0].indexOf(rawDestination)
  return {
    end: pos + 1,
    replacement: tag.slice(0, valueOffset) + resolved + tag.slice(valueOffset + rawDestination.length)
  }
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const LIST_MARKER = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/
const BLOCK_PREFIX = /^(?: {0,3}>[ \t]?)+/

const stripBlockPrefix = (line: string): string => {
  let stripped = line.replace(BLOCK_PREFIX, "")
  stripped = stripped.replace(LIST_MARKER, "")
  return stripped
}

export const expandMarkdownAttachments = (
  source: string,
  resolve: AttachmentResolver
): string => {
  let result = ""
  let cursor = 0
  let pos = 0
  let atLineStart = true
  let fence: { readonly char: string; readonly length: number } | undefined

  const lineEndAt = (from: number): number => {
    const end = source.indexOf("\n", from)
    return end < 0 ? source.length : end
  }

  while (pos < source.length) {
    if (atLineStart) {
      const end = lineEndAt(pos)
      const line = source.slice(pos, end)
      const stripped = stripBlockPrefix(line)
      if (fence !== undefined) {
        const closer = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(stripped)
        if (
          closer !== null &&
          closer[1]![0] === fence.char &&
          closer[1]!.length >= fence.length
        ) {
          fence = undefined
        }
        pos = end < source.length ? end + 1 : end
        continue
      }
      const opener = FENCE.exec(stripped)
      if (opener !== null) {
        const run = opener[1]!
        fence = { char: run[0]!, length: run.length }
        pos = end < source.length ? end + 1 : end
        continue
      }
      if (/^(?: {4}|\t)/.test(stripped)) {
        pos = end < source.length ? end + 1 : end
        continue
      }
      atLineStart = false
    }

    if (source.startsWith("<!--", pos)) {
      const end = source.indexOf("-->", pos + 4)
      pos = end < 0 ? source.length : end + 3
      continue
    }

    if (source[pos] === "`") {
      let runEnd = pos + 1
      while (source[runEnd] === "`") runEnd += 1
      const run = source.slice(pos, runEnd)
      const close = source.indexOf(run, runEnd)
      pos = close < 0 ? runEnd : close + run.length
      continue
    }

    const expanded = source.startsWith("![", pos)
      ? imageAt(source, pos, resolve)
      : source.slice(pos, pos + 4).toLowerCase() === "<img"
        ? htmlImageAt(source, pos, resolve)
        : undefined
    if (expanded !== undefined) {
      result += source.slice(cursor, pos) + expanded.replacement
      cursor = expanded.end
      pos = expanded.end
      continue
    }

    if (source[pos] === "\n") atLineStart = true
    pos += 1
  }
  return result + source.slice(cursor)
}
