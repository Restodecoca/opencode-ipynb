import { stripAnsi } from "./ansi.js"
import { codePointLength, sliceCodePoints } from "./truncate.js"

const wellFormed = (text: string): string => {
  const candidate = text as { toWellFormed?: () => string }
  return typeof candidate.toWellFormed === "function"
    ? candidate.toWellFormed()
    : text
}

const CONTROL_OR_BIDI =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g

export const sanitizeInline = (text: string): string =>
  wellFormed(stripAnsi(text))
    .replace(CONTROL_OR_BIDI, "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/[`<>]/g, "'")

export const sanitizeMarkdownInline = (text: string): string =>
  sanitizeInline(text)
    .replace(/&/g, "&amp;")
    .replace(/([\\[\]()*_~!])/g, "\\$1")

export const sanitizeErrorText = (text: string): string =>
  wellFormed(stripAnsi(text))
    .replace(CONTROL_OR_BIDI, "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "'")
    .replace(/([\\[\]*_~])/g, "\\$1")

const ATTACHMENT_UTF8_LIMIT = 240
const utf8Length = (text: string): number =>
  typeof TextEncoder === "function"
    ? new TextEncoder().encode(text).length
    : text.length

export const sanitizeAttachmentFilename = (name: string): string => {
  const basename = wellFormed(name).split(/[\\/]/).pop() ?? ""
  let cleaned = basename
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\u2028\u2029\uFEFF]/g, "")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
  if (cleaned === "" || /^\.+$/.test(cleaned)) return "attachment"
  let capped = sliceCodePoints(cleaned, 120)
  while (utf8Length(capped) > ATTACHMENT_UTF8_LIMIT) {
    capped = sliceCodePoints(capped, codePointLength(capped) - 1)
  }
  capped = capped.replace(/[. ]+$/g, "")
  if (capped === "" || /^\.+$/.test(capped)) return "attachment"
  const stem = capped.split(".")[0]!.replace(/[. ]+$/g, "").toUpperCase()
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]|CONIN\$|CONOUT\$)$/.test(stem)
    ? `_${capped}`
    : capped
}

const OPENER = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const CLOSER = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const MAX_FENCE = 32

interface OpenFence {
  readonly char: string
  readonly length: number
}

const scanOpenFence = (text: string): OpenFence | undefined => {
  let open: OpenFence | undefined
  for (const line of text.split("\n")) {
    if (open === undefined) {
      const opener = OPENER.exec(line)
      if (opener === null) continue
      const run = opener[1]!
      if (run[0] === "`" && opener[2]!.includes("`")) continue
      open = { char: run[0]!, length: Math.min(run.length, MAX_FENCE) }
    } else {
      const closer = CLOSER.exec(line)
      if (closer === null) continue
      const run = closer[1]!
      if (run[0] === open.char && run.length >= open.length) open = undefined
    }
  }
  return open
}

const wellFormedPrefix = (value: string): string => {
  let result = value
  if (result.length > 0) {
    const last = result.charCodeAt(result.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1)
  }
  return result
}

export const truncateMarkdown = (
  text: string,
  maxChars: number,
  hint: string
): string => {
  const normalized = wellFormed(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"))
  if (codePointLength(normalized) <= maxChars) return normalized
  const budget = Math.max(0, maxChars - codePointLength(hint) - MAX_FENCE * 2)
  let cut = sliceCodePoints(normalized, budget)
  cut = cut.replace(/`{33,}/g, "```").replace(/~{33,}/g, "~~~")
  const open = scanOpenFence(cut)
  const closing =
    open === undefined ? "" : `\n${open.char.repeat(open.length)}\n`
  const result = `${cut.replace(/\n$/, "")}${closing}${hint}`
  return wellFormedPrefix(
    codePointLength(result) <= maxChars ? result : sliceCodePoints(result, maxChars)
  )
}
