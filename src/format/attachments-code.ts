import type { MarkdownNode } from "./attachments-types.js"
import { scanHtmlAttribute } from "./attachments-html.js"

export interface CodeRange {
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

export const codeRanges = (source: string): CodeRange[] => {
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

export const astCodeRanges = (root: MarkdownNode): CodeRange[] => {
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

export const mergeCodeRanges = (ranges: ReadonlyArray<CodeRange>): CodeRange[] => {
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

export const insideCode = (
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

