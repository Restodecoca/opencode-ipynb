import { fromMarkdown } from "mdast-util-from-markdown"
import type {
  AttachmentResolver,
  Definition,
  MarkdownNode,
  Replacement
} from "./attachments-types.js"
import { boundedSource } from "./attachments-bound.js"
import { definitionUrlSpan, resolveImage } from "./attachments-markdown.js"
import { htmlImageReplacements } from "./attachments-html.js"
import {
  astCodeRanges,
  codeRanges,
  insideCode,
  mergeCodeRanges,
  type CodeRange
} from "./attachments-code.js"

export { ATTACHMENT_OMIT_PREFIX } from "./attachments-types.js"
export type { AttachmentResolver } from "./attachments-types.js"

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
