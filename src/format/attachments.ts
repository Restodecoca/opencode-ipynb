import { fromMarkdown } from "mdast-util-from-markdown"
import type {
  AttachmentResolver,
  Definition,
  MarkdownNode,
  Replacement
} from "./attachments-types.js"
import { boundedSource } from "./attachments-bound.js"
import { segmentAttachmentSource } from "./attachments-segment.js"
import { definitionUrlSpan, resolveImage } from "./attachments-markdown.js"
import { htmlImageReplacements } from "./attachments-html.js"
import {
  astCodeRanges,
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
  positionOffset: number,
  rewrittenDefinitions: Set<string>,
  rawTextState: { current: string | undefined }
): Replacement[] => {
  const replacements: Replacement[] = []
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const start = node.position?.start.offset
    if (node.type === "html") {
      const value = (node.value ?? "").trimStart()
      const lower = value.toLowerCase()
      if (rawTextState.current !== undefined) {
        if (lower.includes(`</${rawTextState.current}`)) rawTextState.current = undefined
      } else {
        const open =
          /^<(script|style|textarea|title|xmp|plaintext|template|iframe)\b/i.exec(
            value
          )
        if (open !== null) {
          const tag = open[1]!.toLowerCase()
          if (!lower.includes(`</${tag}`)) rawTextState.current = tag
          else replacements.push(...htmlImageReplacements(node, source, resolve, positionOffset))
        } else if (!insideCode(start === undefined ? undefined : start + positionOffset, code)) {
          replacements.push(...htmlImageReplacements(node, source, resolve, positionOffset))
        }
      }
    } else if (
      rawTextState.current === undefined &&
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

type MarkdownOptions = NonNullable<Parameters<typeof fromMarkdown>[1]>
type MarkdownExtension = NonNullable<
  NonNullable<MarkdownOptions>["extensions"]
>[number]

const parserIdentifier = (identifier: string): string =>
  identifier
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase()

class SeededIdentifiers extends Array<string> {
  readonly #seen = new Set<string>()

  constructor(identifiers: ReadonlyArray<string>) {
    super()
    for (const identifier of identifiers) {
      this.#seen.add(identifier)
      super.push(identifier)
    }
  }

  override push(...items: string[]): number {
    for (const item of items) {
      this.#seen.add(item)
      super.push(item)
    }
    return this.length
  }

  override includes(searchElement: string, _fromIndex?: number): boolean {
    return this.#seen.has(searchElement)
  }
}

const seedDefinedExtension = (
  identifiers: ReadonlyArray<string>
): MarkdownExtension => {
  let seeded = false
  return {
    document: {
      null: {
        tokenize(_effects, _ok, nok) {
          if (!seeded) {
            seeded = true
            this.parser.defined = new SeededIdentifiers(identifiers)
          }
          return nok
        }
      }
    }
  }
}

const parseMarkdownRoot = (
  source: string,
  definedIdentifiers?: ReadonlyArray<string>
): MarkdownNode => {
  if (definedIdentifiers === undefined) {
    return fromMarkdown(source) as unknown as MarkdownNode
  }
  return fromMarkdown(source, {
    extensions: [seedDefinedExtension(definedIdentifiers)]
  }) as unknown as MarkdownNode
}

const segmentOffset = (source: string, start: number): number =>
  start + (start === 0 && source.startsWith("\uFEFF") ? 1 : 0)

const rootCodeRanges = (
  root: MarkdownNode,
  offset: number
): CodeRange[] =>
  mergeCodeRanges(
    astCodeRanges(root).map((range) => ({
      start: range.start + offset,
      end: range.end + offset
    }))
  )

const applyReplacements = (
  source: string,
  replacements: Replacement[]
): string => {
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

const expandFullSource = (
  source: string,
  resolve: AttachmentResolver
): string => {
  const positionOffset = segmentOffset(source, 0)
  const root = parseMarkdownRoot(source)
  const code = rootCodeRanges(root, positionOffset)
  const definitions = new Map<string, Definition>()
  collectDefinitions(root, definitions, code, positionOffset, source)
  const replacements = collectReplacements(
    root,
    source,
    resolve,
    definitions,
    code,
    positionOffset,
    new Set<string>(),
    { current: undefined }
  )
  return applyReplacements(source, replacements)
}

const expandSegmentedSource = (
  source: string,
  segments: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  resolve: AttachmentResolver
): string => {
  const definitions = new Map<string, Definition>()
  for (const segment of segments) {
    const offset = segmentOffset(source, segment.start)
    const root = parseMarkdownRoot(source.slice(segment.start, segment.end))
    const code = rootCodeRanges(root, offset)
    collectDefinitions(root, definitions, code, offset, source)
  }
  const definedIdentifiers = Array.from(definitions.keys(), parserIdentifier)
  const rewrittenDefinitions = new Set<string>()
  const rawTextState: { current: string | undefined } = { current: undefined }
  const replacements: Replacement[] = []
  for (const segment of segments) {
    const offset = segmentOffset(source, segment.start)
    const root = parseMarkdownRoot(
      source.slice(segment.start, segment.end),
      definedIdentifiers
    )
    const code = rootCodeRanges(root, offset)
    replacements.push(
      ...collectReplacements(
        root,
        source,
        resolve,
        definitions,
        code,
        offset,
        rewrittenDefinitions,
        rawTextState
      )
    )
  }
  return applyReplacements(source, replacements)
}

export const expandMarkdownAttachments = (
  source: string,
  resolve: AttachmentResolver
): string => {
  const bounded = boundedSource(source)
  if (bounded !== undefined) return expandFullSource(source, resolve)
  const segments = segmentAttachmentSource(source)
  if (segments === undefined) return source
  return expandSegmentedSource(source, segments, resolve)
}
