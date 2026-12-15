import { sanitizeMarkdownInline } from "../utils/markdown-safe.js"
import type { AttachmentResolver, Definition, MarkdownNode, Replacement } from "./attachments-types.js"
import { ATTACHMENT_OMIT_PREFIX } from "./attachments-types.js"
import { decodeAttachmentNameResult } from "./attachments-entities.js"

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

export const replacementText = (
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

export const definitionUrlSpan = (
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

export const resolveImage = (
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
  const decoded = decodeAttachmentNameResult(url.slice("attachment:".length))
  if (!decoded.ok) return undefined
  const name = decoded.value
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

