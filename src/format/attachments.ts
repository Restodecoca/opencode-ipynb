import { fromMarkdown } from "mdast-util-from-markdown"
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

interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

interface MarkdownNode {
  type: string
  position?: {
    start: { offset?: number }
    end: { offset?: number }
  }
  url?: string
  alt?: string
  identifier?: string
  value?: string
  children?: MarkdownNode[]
}

const omitted = (name: string, reason: string): string =>
  `(attachment ${sanitizeMarkdownInline(name)} omitted: ${reason})`

const inlineAlt = (alt: string): string =>
  alt.replace(/[\r\n]+/g, " ").replace(/[\[\]]/g, "\\$&")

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
  definitions: ReadonlyMap<string, string>
): Replacement | undefined => {
  const url =
    node.type === "image"
      ? node.url
      : node.type === "imageReference" && node.identifier !== undefined
        ? definitions.get(node.identifier)
        : undefined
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
  return {
    start,
    end,
    text: omittedText ?? `![${inlineAlt(node.alt ?? "")}](${resolved as string})`
  }
}

const htmlImageReplacements = (
  node: MarkdownNode,
  resolve: AttachmentResolver
): Replacement[] => {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (node.type !== "html" || node.value === undefined || start === undefined || end === undefined) {
    return []
  }
  const tags = [...node.value.matchAll(/<img\b[^>]*>/gi)]
  if (tags.length === 0) return []
  const remainder = node.value.replace(/<img\b[^>]*>/gi, "").trim()
  if (remainder !== "") return []
  const replacements: Replacement[] = []
  for (const tag of tags) {
    const source = tag[0]
    const tagStart = start + tag.index!
    const src = /(\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(source)
    if (src === null) continue
    const rawValue = src[2] ?? src[3] ?? src[4] ?? ""
    if (!rawValue.startsWith("attachment:")) continue
    const name = decodeAttachmentName(rawValue.slice("attachment:".length))
    const resolved = resolve(name)
    if (resolved === undefined) continue
    const omittedText = replacementText(name, resolved)
    if (omittedText !== undefined) {
      replacements.push({ start: tagStart, end: tagStart + source.length, text: omittedText })
      continue
    }
    const valueOffset = src.index + src[1]!.length + (src[2] !== undefined || src[3] !== undefined ? 1 : 0)
    replacements.push({
      start: tagStart + valueOffset,
      end: tagStart + valueOffset + rawValue.length,
      text: resolved as string
    })
  }
  return replacements
}

const collectDefinitions = (
  node: MarkdownNode,
  out: Map<string, string>
): void => {
  if (node.type === "definition" && node.identifier !== undefined && node.url !== undefined) {
    out.set(node.identifier, node.url)
  }
  for (const child of node.children ?? []) collectDefinitions(child, out)
}

const visit = (
  node: MarkdownNode,
  resolve: AttachmentResolver,
  definitions: ReadonlyMap<string, string>,
  out: Replacement[]
): void => {
  if (node.type === "image" || node.type === "imageReference") {
    const replacement = resolveImage(node, resolve, definitions)
    if (replacement !== undefined) out.push(replacement)
  } else if (node.type === "html") {
    out.push(...htmlImageReplacements(node, resolve))
  }
  for (const child of node.children ?? []) visit(child, resolve, definitions, out)
}

export const expandMarkdownAttachments = (
  source: string,
  resolve: AttachmentResolver
): string => {
  let root: MarkdownNode
  try {
    root = fromMarkdown(source) as unknown as MarkdownNode
  } catch {
    return source
  }
  const definitions = new Map<string, string>()
  collectDefinitions(root, definitions)
  const replacements: Replacement[] = []
  visit(root, resolve, definitions, replacements)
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
