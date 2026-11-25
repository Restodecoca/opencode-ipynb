import MarkdownIt from "markdown-it"
import { sanitizeMarkdownInline } from "../utils/markdown-safe.js"

export type AttachmentResolver = (name: string) => string | null | undefined

interface ScanBudget {
  left: number
}

const spend = (budget: ScanBudget): boolean => {
  budget.left -= 1
  return budget.left >= 0
}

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
  openParen: number,
  budget: ScanBudget
): { readonly start: number; readonly end: number; readonly closeParen: number } | undefined => {
  let pos = openParen + 1
  while (text[pos] === " " || text[pos] === "\t") {
    if (!spend(budget)) return undefined
    pos += 1
  }
  const start = pos
  if (text[pos] === "<") {
    pos += 1
    const destinationStart = pos
    while (pos < text.length && text[pos] !== ">") {
      if (!spend(budget)) return undefined
      if (text[pos] === "\\") pos += 1
      pos += 1
    }
    if (text[pos] !== ">") return undefined
    return {
      start: destinationStart,
      end: pos,
      closeParen: findCloseParen(text, pos + 1, budget)
    }
  }

  let depth = 0
  while (pos < text.length) {
    if (!spend(budget)) return undefined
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
  return { start, end: pos, closeParen: findCloseParen(text, pos, budget) }
}

const findCloseParen = (text: string, from: number, budget: ScanBudget): number => {
  let pos = from
  while (text[pos] === " " || text[pos] === "\t") {
    if (!spend(budget)) return -1
    pos += 1
  }
  if (text[pos] === '"' || text[pos] === "'") {
    const quote = text[pos]
    pos += 1
    while (pos < text.length && text[pos] !== quote) {
      if (!spend(budget)) return -1
      if (text[pos] === "\\") pos += 1
      pos += 1
    }
    if (text[pos] !== quote) return -1
    pos += 1
    while (text[pos] === " " || text[pos] === "\t") {
      if (!spend(budget)) return -1
      pos += 1
    }
  }
  return text[pos] === ")" ? pos : -1
}

const imageAt = (
  text: string,
  start: number,
  resolve: AttachmentResolver,
  budget: ScanBudget
): { readonly end: number; readonly replacement: string } | undefined => {
  let pos = start + 2
  let depth = 1
  while (pos < text.length) {
    if (!spend(budget)) return undefined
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
  const destination = skippedDestination(text, pos + 1, budget)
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
  resolve: AttachmentResolver,
  budget: ScanBudget
): { readonly end: number; readonly replacement: string } | undefined => {
  const after = text[start + 4]
  if (after !== undefined && !/[\s/>]/.test(after)) return undefined
  let pos = start + 4
  let quote = ""
  while (pos < text.length) {
    if (!spend(budget)) return undefined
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

const referenceLabel = (label: string): string =>
  label.trim().replace(/\s+/g, " ").toLowerCase()

const collectReferences = (source: string): Map<string, string> => {
  const refs = new Map<string, string>()
  const lines = source.split("\n")
  let fence: { readonly char: string; readonly length: number } | undefined
  let inComment = false
  for (const line of lines) {
    if (inComment) {
      if (line.includes("-->")) inComment = false
      continue
    }
    if (fence !== undefined) {
      const closer = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line)
      if (
        closer !== null &&
        closer[1]![0] === fence.char &&
        closer[1]!.length >= fence.length
      ) {
        fence = undefined
      }
      continue
    }
    const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (opener !== null) {
      const run = opener[1]!
      fence = { char: run[0]!, length: run.length }
      continue
    }
    if (line.includes("<!--") && !line.slice(line.indexOf("<!--") + 4).includes("-->")) {
      inComment = true
      continue
    }
    if (/^(?: {4}|\t)/.test(line)) continue
    const match = /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/.exec(line)
    if (match === null) continue
    const destination = match[2] ?? match[3] ?? ""
    if (!destination.startsWith("attachment:")) continue
    refs.set(
      referenceLabel(match[1]!),
      decodeAttachmentName(destination.slice("attachment:".length))
    )
  }
  return refs
}

const referenceImageAt = (
  text: string,
  start: number,
  refs: ReadonlyMap<string, string>,
  resolve: AttachmentResolver,
  budget: ScanBudget
): { readonly end: number; readonly replacement: string } | undefined => {
  if (!spend(budget)) return undefined
  let pos = start + 2
  let depth = 1
  while (pos < text.length) {
    if (!spend(budget)) return undefined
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
  if (depth !== 0) return undefined
  const alt = text.slice(start + 2, pos)
  let label = alt
  let end = pos + 1
  if (text[pos + 1] === "(") return undefined
  if (text[pos + 1] === "[") {
    let close = pos + 2
    while (close < text.length && text[close] !== "]") {
      if (!spend(budget)) return undefined
      close += 1
    }
    if (close >= text.length) return undefined
    const explicit = text.slice(pos + 2, close)
    label = explicit === "" ? alt : explicit
    end = close + 1
  }
  const name = refs.get(referenceLabel(label))
  if (name === undefined) return undefined
  const resolved = resolve(name)
  if (resolved === undefined) return undefined
  if (resolved === null || resolved.startsWith(ATTACHMENT_OMIT_PREFIX)) {
    const reason =
      resolved === null
        ? "unsupported image type"
        : resolved.slice(ATTACHMENT_OMIT_PREFIX.length)
    return {
      end,
      replacement: `(attachment ${sanitizeMarkdownInline(name)} omitted: ${reason})`
    }
  }
  return { end, replacement: `![${alt}](${resolved})` }
}

const markdown = new MarkdownIt("commonmark")

const blockedLineRanges = (
  source: string
): ReadonlyArray<{ readonly start: number; readonly end: number }> => {
  const starts = [0]
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1)
  }
  const ranges: Array<{ start: number; end: number }> = []
  for (const token of markdown.parse(source, {})) {
    if (token.map === null) continue
    if (token.type !== "fence" && token.type !== "code_block" && token.type !== "html_block") {
      continue
    }
    if (token.type === "html_block") {
      const imageOnly = token.content
        .split("\n")
        .every((line) => line.trim() === "" || /^<img\b[^>]*>$/i.test(line.trim()))
      if (imageOnly) continue
    }
    const start = starts[token.map[0]!] ?? 0
    const end = starts[token.map[1]!] ?? source.length
    ranges.push({ start, end })
  }
  return ranges
}

const HTML_BLOCK_TAG =
  /^ {0,3}<\/?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i
const HTML_COMPLETE_TAG = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:\s[^>]*)?\/?>\s*$/

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const LIST_MARKER = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/
const BLOCK_PREFIX = /^(?: {0,3}>[ \t]?)+/

const stripBlockPrefix = (line: string): string => {
  let stripped = line
  for (;;) {
    const next = stripped.replace(BLOCK_PREFIX, "").replace(LIST_MARKER, "")
    if (next === stripped) return stripped
    stripped = next
  }
}

export const expandMarkdownAttachments = (
  source: string,
  resolve: AttachmentResolver
): string => {
  const segments: string[] = []
  const blocked = blockedLineRanges(source)
  const references = collectReferences(source)
  const budget: ScanBudget = { left: 8_000_000 }
  let cursor = 0
  let pos = 0
  let atLineStart = true
  let listIndent = 0
  let htmlBlock: { readonly untilBlank: boolean; readonly close: RegExp } | undefined
  let fence: { readonly char: string; readonly length: number } | undefined

  const lineEndAt = (from: number): number => {
    const end = source.indexOf("\n", from)
    return end < 0 ? source.length : end
  }

  while (pos < source.length) {
    if (atLineStart) {
      const blockedRange = blocked.find((range) => pos >= range.start && pos < range.end)
      if (blockedRange !== undefined) {
        pos = blockedRange.end
        continue
      }
      const end = lineEndAt(pos)
      const line = source.slice(pos, end)
      if (htmlBlock !== undefined) {
        if (htmlBlock.untilBlank ? line.trim() === "" : htmlBlock.close.test(line)) {
          htmlBlock = undefined
        }
        pos = end < source.length ? end + 1 : end
        continue
      }
      const stripped = stripBlockPrefix(line)
      const marker = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/.exec(line)
      if (marker !== null) {
        listIndent = marker[0].length
      } else if (line.trim() !== "" && !/^\s/.test(line) && !line.startsWith(">")) {
        listIndent = 0
      }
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
      if (opener !== null && !(opener[1]![0] === "`" && opener[2]!.includes("`"))) {
        const run = opener[1]!
        fence = { char: run[0]!, length: run.length }
        pos = end < source.length ? end + 1 : end
        continue
      }
      const leading = /^ */.exec(line)?.[0].length ?? 0
      const relativeIndent = Math.max(0, leading - listIndent)
      if (relativeIndent >= 4 || line.startsWith("\t")) {
        pos = end < source.length ? end + 1 : end
        continue
      }
      const rawBlock = /^ {0,3}<(script|pre|style|textarea)\b/i.exec(line)
      if (rawBlock !== null) {
        htmlBlock = {
          untilBlank: false,
          close: new RegExp(`</${rawBlock[1]}>`, "i")
        }
        pos = end < source.length ? end + 1 : end
        continue
      }
      if (/^ {0,3}<![A-Z]/.test(line)) {
        htmlBlock = { untilBlank: false, close: />/ }
        pos = end < source.length ? end + 1 : end
        continue
      }
      if (/^ {0,3}<\?/.test(line)) {
        htmlBlock = { untilBlank: false, close: /\?>/ }
        pos = end < source.length ? end + 1 : end
        continue
      }
      if (/^ {0,3}<!\[CDATA\[/.test(line)) {
        htmlBlock = { untilBlank: false, close: /\]\]>/ }
        pos = end < source.length ? end + 1 : end
        continue
      }
      if (HTML_BLOCK_TAG.test(line)) {
        htmlBlock = { untilBlank: true, close: /$^/ }
        pos = end < source.length ? end + 1 : end
        continue
      }
      const completeTag = HTML_COMPLETE_TAG.exec(line)
      if (completeTag !== null && completeTag[1]!.toLowerCase() !== "img") {
        htmlBlock = { untilBlank: true, close: /$^/ }
        pos = end < source.length ? end + 1 : end
        continue
      }
      atLineStart = false
    }

    if (source[pos] === "\\") {
      pos += 2
      continue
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
      ? imageAt(source, pos, resolve, budget) ??
        (references.size === 0
          ? undefined
          : referenceImageAt(source, pos, references, resolve, budget))
      : source.slice(pos, pos + 4).toLowerCase() === "<img"
        ? htmlImageAt(source, pos, resolve, budget)
        : undefined
    if (expanded !== undefined) {
      segments.push(source.slice(cursor, pos), expanded.replacement)
      cursor = expanded.end
      pos = expanded.end
      continue
    }

    if (source[pos] === "\n") atLineStart = true
    pos += 1
  }
  segments.push(source.slice(cursor))
  return segments.join("")
}
