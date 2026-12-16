import {
  MAX_ATTACHMENT_SOURCE_CHARS,
  MAX_SOURCE_LINES,
  boundedSource
} from "./attachments-bound.js"

export const MAX_SEGMENTED_SOURCE_CHARS = 2_000_000
export const MAX_SEGMENTED_LINES = 50_000
export const MAX_SEGMENTED_SEGMENTS = 64

const BOM = 0xfeff
const TAB = 0x09
const LF = 0x0a
const CR = 0x0d
const SPACE = 0x20
const LESS_THAN = 0x3c
const GREATER_THAN = 0x3e
const EXCLAMATION = 0x21
const QUESTION = 0x3f
const DASH = 0x2d
const SLASH = 0x2f
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d
const BACKTICK = 0x60
const TILDE = 0x7e
const RAW_HTML_NAMES = ["pre", "script", "style", "textarea"] as const
const MAX_SEGMENTED_LIST_DEPTH = 512
const HTML_BLOCK_NAMES = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul"
])

export interface AttachmentSegment {
  readonly start: number
  readonly end: number
}

interface Boundary {
  readonly offset: number
  readonly line: number
}

interface FenceState {
  readonly type: "fence"
  readonly marker: number
  readonly size: number
}

type HtmlBlockKind = 1 | 2 | 3 | 4 | 5

interface HtmlState {
  readonly type: "html"
  readonly kind: HtmlBlockKind
}

type BlockState = FenceState | HtmlState | undefined

interface ListFrame {
  readonly contentIndent: number
  paragraphOpen: boolean
  hasContent: boolean
  fence: FenceState | undefined
}

interface LeadingWhitespace {
  readonly columns: number
  readonly index: number
}

interface ListMarker {
  readonly contentIndent: number
  readonly contentIndex: number
  readonly contentOffsetColumns: number
  readonly hasContent: boolean
  readonly ordered: boolean
  readonly startNumber: number | undefined
}

const isSpaceCode = (code: number): boolean => code === SPACE || code === TAB

const isLineEnding = (code: number): boolean => code === LF || code === CR

const isAsciiAlpha = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

const isAsciiDigit = (code: number): boolean => code >= 48 && code <= 57

const isAsciiAlphaNumeric = (code: number): boolean =>
  isAsciiAlpha(code) || isAsciiDigit(code)

const foldAscii = (code: number): number =>
  code >= 65 && code <= 90 ? code + 32 : code

const leadingWhitespace = (
  source: string,
  start: number,
  end: number
): LeadingWhitespace => {
  let index = start
  let column = 0
  while (index < end) {
    const code = source.charCodeAt(index)
    if (code === SPACE) {
      column += 1
    } else if (code === TAB) {
      column += 4 - (column % 4)
    } else {
      break
    }
    index += 1
  }
  return { columns: column, index }
}

const fencedOpenAt = (
  source: string,
  contentStart: number,
  end: number
): FenceState | undefined => {
  if (contentStart < 0) return undefined
  const marker = source.charCodeAt(contentStart)
  if (marker !== BACKTICK && marker !== TILDE) return undefined
  let index = contentStart + 1
  while (index < end && source.charCodeAt(index) === marker) index += 1
  const size = index - contentStart
  if (size < 3) return undefined
  if (marker === BACKTICK) {
    for (let rest = index; rest < end; rest += 1) {
      if (source.charCodeAt(rest) === BACKTICK) return undefined
    }
  }
  return { type: "fence", marker, size }
}

const fencedClosesAt = (
  source: string,
  contentStart: number,
  end: number,
  fence: FenceState
): boolean => {
  if (contentStart < 0) return false
  if (source.charCodeAt(contentStart) !== fence.marker) return false
  let index = contentStart + 1
  while (index < end && source.charCodeAt(index) === fence.marker) index += 1
  if (index - contentStart < fence.size) return false
  for (let rest = index; rest < end; rest += 1) {
    if (!isSpaceCode(source.charCodeAt(rest))) return false
  }
  return true
}

const matchesExact = (
  source: string,
  start: number,
  end: number,
  text: string
): boolean => {
  if (start + text.length > end) return false
  for (let offset = 0; offset < text.length; offset += 1) {
    if (source.charCodeAt(start + offset) !== text.charCodeAt(offset)) {
      return false
    }
  }
  return true
}

const matchesAsciiName = (
  source: string,
  start: number,
  end: number,
  name: string
): boolean => {
  if (start + name.length > end) return false
  for (let offset = 0; offset < name.length; offset += 1) {
    if (
      foldAscii(source.charCodeAt(start + offset)) !== name.charCodeAt(offset)
    ) {
      return false
    }
  }
  return true
}

const htmlOpenAt = (
  source: string,
  contentStart: number,
  end: number
): HtmlBlockKind | undefined => {
  if (contentStart < 0) return undefined
  if (source.charCodeAt(contentStart) !== LESS_THAN) return undefined
  const index = contentStart + 1
  if (
    source.charCodeAt(index) === EXCLAMATION &&
    source.charCodeAt(index + 1) === DASH &&
    source.charCodeAt(index + 2) === DASH
  ) {
    return 2
  }
  if (source.charCodeAt(index) === QUESTION) return 3
  if (
    source.charCodeAt(index) === EXCLAMATION &&
    source.charCodeAt(index + 1) === OPEN_BRACKET &&
    matchesExact(source, index + 2, end, "CDATA[")
  ) {
    return 5
  }
  if (
    source.charCodeAt(index) === EXCLAMATION &&
    isAsciiAlpha(source.charCodeAt(index + 1))
  ) {
    return 4
  }
  for (const name of RAW_HTML_NAMES) {
    if (!matchesAsciiName(source, index, end, name)) continue
    const boundary = index + name.length
    if (boundary >= end) return 1
    const code = source.charCodeAt(boundary)
    if (isSpaceCode(code) || code === GREATER_THAN) return 1
  }
  return undefined
}

const trailingSpaceOnly = (
  source: string,
  start: number,
  end: number
): boolean => {
  for (let index = start; index < end; index += 1) {
    if (!isSpaceCode(source.charCodeAt(index))) return false
  }
  return true
}

const completeClosingTagFrom = (
  source: string,
  start: number,
  end: number
): boolean => {
  let index = start
  while (index < end && isSpaceCode(source.charCodeAt(index))) index += 1
  if (index >= end || source.charCodeAt(index) !== GREATER_THAN) return false
  return trailingSpaceOnly(source, index + 1, end)
}

const completeOpenTagLine = (
  source: string,
  start: number,
  end: number
): boolean => {
  let index = start + 1
  if (index >= end || !isAsciiAlpha(source.charCodeAt(index))) return false
  index += 1
  while (index < end) {
    const code = source.charCodeAt(index)
    if (!isAsciiAlphaNumeric(code) && code !== DASH) break
    index += 1
  }
  while (true) {
    let spaces = 0
    while (index < end && isSpaceCode(source.charCodeAt(index))) {
      spaces += 1
      index += 1
    }
    if (index >= end) return false
    const code = source.charCodeAt(index)
    if (code === GREATER_THAN) {
      return trailingSpaceOnly(source, index + 1, end)
    }
    if (code === SLASH) {
      if (source.charCodeAt(index + 1) !== GREATER_THAN) return false
      return trailingSpaceOnly(source, index + 2, end)
    }
    if (spaces === 0) return false
    const first = source.charCodeAt(index)
    if (!isAsciiAlpha(first) && first !== 95 && first !== 58) return false
    index += 1
    while (index < end) {
      const attribute = source.charCodeAt(index)
      if (
        !isAsciiAlphaNumeric(attribute) &&
        attribute !== DASH &&
        attribute !== 46 &&
        attribute !== 58 &&
        attribute !== 95
      ) {
        break
      }
      index += 1
    }
    let probe = index
    while (probe < end && isSpaceCode(source.charCodeAt(probe))) probe += 1
    if (probe >= end || source.charCodeAt(probe) !== 61) continue
    index = probe + 1
    while (index < end && isSpaceCode(source.charCodeAt(index))) index += 1
    if (index >= end) return false
    const quote = source.charCodeAt(index)
    if (quote === 34 || quote === 39) {
      index += 1
      while (index < end && source.charCodeAt(index) !== quote) index += 1
      if (index >= end) return false
      index += 1
    } else {
      const valueStart = index
      while (index < end) {
        const valueCode = source.charCodeAt(index)
        if (
          isSpaceCode(valueCode) ||
          valueCode === 34 ||
          valueCode === 39 ||
          valueCode === 61 ||
          valueCode === LESS_THAN ||
          valueCode === GREATER_THAN ||
          valueCode === BACKTICK ||
          valueCode === SLASH
        ) {
          break
        }
        index += 1
      }
      if (index === valueStart) {
        if (
          source.charCodeAt(index) === SLASH &&
          source.charCodeAt(index + 1) === GREATER_THAN
        ) {
          continue
        }
        return false
      }
    }
  }
}

const htmlBlankOpenAt = (
  source: string,
  contentStart: number,
  end: number
): 6 | 7 | undefined => {
  if (contentStart < 0) return undefined
  if (source.charCodeAt(contentStart) !== LESS_THAN) return undefined
  let index = contentStart + 1
  let closing = false
  if (index < end && source.charCodeAt(index) === SLASH) {
    closing = true
    index += 1
  }
  if (index >= end || !isAsciiAlpha(source.charCodeAt(index))) return undefined
  let name = ""
  while (index < end) {
    const code = source.charCodeAt(index)
    if (!isAsciiAlphaNumeric(code) && code !== DASH) break
    if (name.length < 32) name += String.fromCharCode(foldAscii(code))
    index += 1
  }
  const boundaryCode = index < end ? source.charCodeAt(index) : undefined
  const selfClosing =
    boundaryCode === SLASH &&
    source.charCodeAt(index + 1) === GREATER_THAN
  const boundaryValid =
    boundaryCode === undefined ||
    isSpaceCode(boundaryCode) ||
    boundaryCode === GREATER_THAN ||
    selfClosing
  if (HTML_BLOCK_NAMES.has(name) && boundaryValid) return 6
  if (closing) {
    return completeClosingTagFrom(source, index, end) ? 7 : undefined
  }
  return completeOpenTagLine(source, contentStart, end) ? 7 : undefined
}

const containsSequence = (
  source: string,
  start: number,
  end: number,
  sequence: string
): boolean => {
  const length = sequence.length
  for (let index = start; index + length <= end; index += 1) {
    let matched = true
    for (let offset = 0; offset < length; offset += 1) {
      if (source.charCodeAt(index + offset) !== sequence.charCodeAt(offset)) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

const hasRawClosingTag = (
  source: string,
  start: number,
  end: number
): boolean => {
  for (let index = start; index + 1 < end; index += 1) {
    if (
      source.charCodeAt(index) !== LESS_THAN ||
      source.charCodeAt(index + 1) !== SLASH
    ) {
      continue
    }
    let name = ""
    let cursor = index + 2
    while (
      cursor < end &&
      name.length < 8 &&
      isAsciiAlpha(source.charCodeAt(cursor))
    ) {
      name += String.fromCharCode(foldAscii(source.charCodeAt(cursor)))
      cursor += 1
    }
    if (cursor >= end || source.charCodeAt(cursor) !== GREATER_THAN) continue
    if ((RAW_HTML_NAMES as ReadonlyArray<string>).includes(name)) return true
  }
  return false
}

type CdataState = 0 | 1 | 2

const cdataClosesFrom = (
  source: string,
  start: number,
  end: number
): boolean => {
  let state: CdataState = 0
  for (let index = start; index < end; index += 1) {
    const code = source.charCodeAt(index)
    if (state === 2 && code === GREATER_THAN) return true
    if (state === 1 && code === CLOSE_BRACKET) {
      state = 2
      continue
    }
    if (state === 0 && code === CLOSE_BRACKET) {
      state = 1
      continue
    }
    if (state === 2) {
      state = code === CLOSE_BRACKET ? 1 : 0
    } else if (state === 1) {
      state = 0
    }
  }
  return false
}

const htmlClosesOnLine = (
  source: string,
  start: number,
  end: number,
  kind: HtmlBlockKind
): boolean => {
  if (kind === 1) return hasRawClosingTag(source, start, end)
  if (kind === 2) return containsSequence(source, start, end, "-->")
  if (kind === 3) return containsSequence(source, start, end, "?>")
  if (kind === 4) return containsSequence(source, start, end, ">")
  return false
}

const isBlankLine = (source: string, start: number, end: number): boolean => {
  for (let index = start; index < end; index += 1) {
    if (!isSpaceCode(source.charCodeAt(index))) return false
  }
  return true
}

const isThematicBreak = (
  source: string,
  contentStart: number,
  end: number
): boolean => {
  if (contentStart < 0) return false
  const marker = source.charCodeAt(contentStart)
  if (marker !== 42 && marker !== 45 && marker !== 95) return false
  let count = 0
  for (let index = contentStart; index < end; index += 1) {
    const code = source.charCodeAt(index)
    if (isSpaceCode(code)) continue
    if (code !== marker) return false
    count += 1
  }
  return count >= 3
}

const isAtxHeading = (
  source: string,
  contentStart: number,
  end: number
): boolean => {
  if (contentStart < 0 || source.charCodeAt(contentStart) !== 35) return false
  let index = contentStart
  while (index < end && source.charCodeAt(index) === 35) index += 1
  const count = index - contentStart
  if (count < 1 || count > 6) return false
  return (
    index === end ||
    isSpaceCode(source.charCodeAt(index)) ||
    source.charCodeAt(index) === 35
  )
}

const trailingWhitespaceColumns = (
  source: string,
  start: number,
  end: number,
  startColumn: number
): { readonly columns: number; readonly index: number } => {
  let index = start
  let column = startColumn
  while (index < end) {
    const code = source.charCodeAt(index)
    if (code === SPACE) {
      column += 1
    } else if (code === TAB) {
      column += 4 - (column % 4)
    } else {
      break
    }
    index += 1
  }
  return { columns: column - startColumn, index }
}

const indexAtColumns = (
  source: string,
  start: number,
  end: number,
  startColumn: number,
  targetColumns: number
): number => {
  let index = start
  let column = startColumn
  while (index < end && column < targetColumns) {
    const code = source.charCodeAt(index)
    if (code === SPACE) {
      column += 1
    } else if (code === TAB) {
      column += 4 - (column % 4)
    } else {
      break
    }
    index += 1
  }
  return index
}

const parseListMarker = (
  source: string,
  contentStart: number,
  end: number,
  indentColumns: number
): ListMarker | undefined => {
  if (contentStart < 0 || contentStart >= end) return undefined
  if (isThematicBreak(source, contentStart, end)) return undefined
  const first = source.charCodeAt(contentStart)
  let markerWidth = 0
  let ordered = false
  let startNumber: number | undefined
  let afterMarker = contentStart
  if (first === 45 || first === 43 || first === 42) {
    markerWidth = 1
    afterMarker = contentStart + 1
  } else if (isAsciiDigit(first)) {
    let index = contentStart
    while (
      index < end &&
      isAsciiDigit(source.charCodeAt(index)) &&
      index - contentStart < 9
    ) {
      index += 1
    }
    const delimiter = index < end ? source.charCodeAt(index) : undefined
    if (delimiter !== 46 && delimiter !== 41) return undefined
    startNumber = Number(source.slice(contentStart, index))
    markerWidth = index - contentStart + 1
    ordered = true
    afterMarker = index + 1
  } else {
    return undefined
  }
  if (afterMarker < end && !isSpaceCode(source.charCodeAt(afterMarker))) {
    return undefined
  }
  const padding = trailingWhitespaceColumns(
    source,
    afterMarker,
    end,
    indentColumns + markerWidth
  )
  const padColumns = padding.columns
  const hasContent = padding.index < end
  const effectivePadding =
    padColumns === 0 || !hasContent
      ? 1
      : padColumns <= 4
        ? padColumns
        : 1
  const contentIndex =
    padColumns === 0
      ? afterMarker
      : padColumns <= 4
        ? padding.index
        : indexAtColumns(
            source,
            afterMarker,
            end,
            indentColumns + markerWidth,
            indentColumns + markerWidth + 1
          )
  const consumedPadding =
    padColumns > 4 && hasContent
      ? trailingWhitespaceColumns(
          source,
          afterMarker,
          contentIndex,
          indentColumns + markerWidth
        ).columns
      : effectivePadding
  const contentOffsetColumns = Math.max(0, consumedPadding - effectivePadding)
  return {
    contentIndent: indentColumns + markerWidth + effectivePadding,
    contentIndex,
    contentOffsetColumns,
    hasContent,
    ordered,
    startNumber
  }
}

const pushListFrames = (
  source: string,
  first: ListMarker,
  end: number,
  listStack: ListFrame[]
): boolean => {
  let marker: ListMarker | undefined = first
  let added = 0
  while (marker !== undefined) {
    added += 1
    if (added > MAX_SEGMENTED_LIST_DEPTH || listStack.length >= MAX_SEGMENTED_LIST_DEPTH) {
      return false
    }
    const frame: ListFrame = {
      contentIndent: marker.contentIndent,
      paragraphOpen: false,
      hasContent: true,
      fence: undefined
    }
    listStack.push(frame)
    const leading = leadingWhitespace(source, marker.contentIndex, end)
    const relativeColumns = marker.contentOffsetColumns + leading.columns
    if (leading.index >= end) {
      frame.hasContent = false
      return true
    }
    if (relativeColumns >= 4) return true
    const contentStart = leading.index
    const absoluteIndent = marker.contentIndent + relativeColumns
    const fence = fencedOpenAt(source, contentStart, end)
    if (fence !== undefined) {
      frame.fence = fence
      return true
    }
    if (
      htmlOpenAt(source, contentStart, end) !== undefined ||
      htmlBlankOpenAt(source, contentStart, end) !== undefined ||
      source.charCodeAt(contentStart) === GREATER_THAN ||
      isThematicBreak(source, contentStart, end) ||
      isAtxHeading(source, contentStart, end)
    ) {
      return true
    }
    marker = parseListMarker(source, contentStart, end, absoluteIndent)
    if (marker === undefined) {
      frame.paragraphOpen = true
      return true
    }
  }
  return true
}

const isBlockStarter = (
  source: string,
  leading: LeadingWhitespace,
  end: number
): boolean => {
  if (leading.columns >= 4) return true
  const contentStart = leading.index
  if (contentStart >= end) return false
  const code = source.charCodeAt(contentStart)
  if (code === GREATER_THAN) return true
  if (fencedOpenAt(source, contentStart, end) !== undefined) return true
  if (htmlOpenAt(source, contentStart, end) !== undefined) return true
  if (htmlBlankOpenAt(source, contentStart, end) === 6) return true
  if (isThematicBreak(source, contentStart, end)) return true
  if (isAtxHeading(source, contentStart, end)) return true
  return parseListMarker(source, contentStart, end, leading.columns) !== undefined
}

const segmentBoundaries = (
  source: string
): ReadonlyArray<Boundary> | undefined => {
  if (source.length > MAX_SEGMENTED_SOURCE_CHARS) return undefined
  const boundaries: Boundary[] = [{ offset: 0, line: 0 }]
  let lineStart = 0
  let lineNumber = 0
  let previousLineBlank = false
  let block: BlockState
  let htmlBlankBlock = false
  let paragraphOpen = false
  const listStack: ListFrame[] = []
  while (lineStart < source.length) {
    let lineEnd = lineStart
    while (
      lineEnd < source.length &&
      !isLineEnding(source.charCodeAt(lineEnd))
    ) {
      lineEnd += 1
    }
    const effectiveStart =
      lineStart === 0 && source.charCodeAt(0) === BOM ? 1 : lineStart
    const blank = isBlankLine(source, effectiveStart, lineEnd)
    if (
      previousLineBlank &&
      block === undefined &&
      !htmlBlankBlock &&
      !blank
    ) {
      const first = source.charCodeAt(effectiveStart)
      if (first !== SPACE && first !== TAB) {
        boundaries.push({ offset: lineStart, line: lineNumber })
        listStack.length = 0
        paragraphOpen = false
      }
    }
    if (blank) {
      if (block === undefined) {
        htmlBlankBlock = false
        while (listStack.length > 0 && !listStack[listStack.length - 1]!.hasContent) {
          listStack.pop()
        }
      }
      previousLineBlank = true
      paragraphOpen = false
      if (lineEnd < source.length) {
        const code = source.charCodeAt(lineEnd)
        const advance =
          code === CR && source.charCodeAt(lineEnd + 1) === LF ? 2 : 1
        lineStart = lineEnd + advance
        lineNumber += 1
        if (lineNumber + 1 > MAX_SEGMENTED_LINES) return undefined
      } else {
        lineStart = lineEnd
      }
      continue
    }
    const leading = leadingWhitespace(source, effectiveStart, lineEnd)
    const topStart =
      leading.columns <= 3 ? leading.index : -1
    if (block !== undefined) {
      if (block.type === "fence") {
        if (fencedClosesAt(source, topStart, lineEnd, block)) block = undefined
      } else if (block.kind === 5) {
        if (cdataClosesFrom(source, effectiveStart, lineEnd)) block = undefined
      } else if (htmlClosesOnLine(source, effectiveStart, lineEnd, block.kind)) {
        block = undefined
      }
      previousLineBlank = false
      if (lineEnd < source.length) {
        const code = source.charCodeAt(lineEnd)
        const advance =
          code === CR && source.charCodeAt(lineEnd + 1) === LF ? 2 : 1
        lineStart = lineEnd + advance
        lineNumber += 1
        if (lineNumber + 1 > MAX_SEGMENTED_LINES) return undefined
      } else {
        lineStart = lineEnd
      }
      continue
    }
    if (htmlBlankBlock) {
      previousLineBlank = false
      if (lineEnd < source.length) {
        const code = source.charCodeAt(lineEnd)
        const advance =
          code === CR && source.charCodeAt(lineEnd + 1) === LF ? 2 : 1
        lineStart = lineEnd + advance
        lineNumber += 1
        if (lineNumber + 1 > MAX_SEGMENTED_LINES) return undefined
      } else {
        lineStart = lineEnd
      }
      continue
    }
    let insideList = false
    if (listStack.length > 0) {
      const top = listStack[listStack.length - 1]!
      if (leading.columns < top.contentIndent) {
        const starter = isBlockStarter(source, leading, lineEnd)
        if (!starter && top.paragraphOpen) {
          previousLineBlank = false
          if (lineEnd < source.length) {
            const code = source.charCodeAt(lineEnd)
            const advance =
              code === CR && source.charCodeAt(lineEnd + 1) === LF ? 2 : 1
            lineStart = lineEnd + advance
            lineNumber += 1
            if (lineNumber + 1 > MAX_SEGMENTED_LINES) return undefined
          } else {
            lineStart = lineEnd
          }
          continue
        }
        while (
          listStack.length > 0 &&
          leading.columns < listStack[listStack.length - 1]!.contentIndent
        ) {
          listStack.pop()
        }
      }
      insideList =
        listStack.length > 0 &&
        leading.columns >= listStack[listStack.length - 1]!.contentIndent
    }
    if (insideList) {
      const frame = listStack[listStack.length - 1]!
      const relativeIndent = leading.columns - frame.contentIndent
      if (frame.fence !== undefined) {
        if (
          relativeIndent <= 3 &&
          fencedClosesAt(source, leading.index, lineEnd, frame.fence)
        ) {
          frame.fence = undefined
        }
        paragraphOpen = false
      } else {
        const marker = parseListMarker(
          source,
          leading.index,
          lineEnd,
          leading.columns
        )
        const frameFence =
          relativeIndent <= 3
            ? fencedOpenAt(source, leading.index, lineEnd)
            : undefined
        const frameHtml =
          relativeIndent <= 3 &&
          htmlOpenAt(source, leading.index, lineEnd) !== undefined
        const frameBlankKind =
          relativeIndent <= 3
            ? htmlBlankOpenAt(source, leading.index, lineEnd)
            : undefined
        const frameBlankOpens =
          frameBlankKind !== undefined &&
          (frameBlankKind === 6 || !frame.paragraphOpen)
        if (
          marker !== undefined &&
          (!frame.paragraphOpen ||
            (marker.hasContent &&
              (!marker.ordered || marker.startNumber === 1)))
        ) {
          frame.paragraphOpen = false
          frame.hasContent = true
          if (!pushListFrames(source, marker, lineEnd, listStack)) return undefined
        } else if (frameFence !== undefined) {
          frame.fence = frameFence
          frame.paragraphOpen = false
          frame.hasContent = true
        } else if (
          frameHtml ||
          frameBlankOpens ||
          source.charCodeAt(leading.index) === GREATER_THAN ||
          isThematicBreak(source, leading.index, lineEnd) ||
          isAtxHeading(source, leading.index, lineEnd)
        ) {
          frame.paragraphOpen = false
          frame.hasContent = true
        } else {
          frame.paragraphOpen = true
          frame.hasContent = true
        }
        paragraphOpen = false
      }
    } else {
      const marker = parseListMarker(
        source,
        topStart,
        lineEnd,
        leading.columns
      )
      const topFence =
        topStart >= 0 ? fencedOpenAt(source, topStart, lineEnd) : undefined
      const topHtml =
        topStart >= 0 ? htmlOpenAt(source, topStart, lineEnd) : undefined
      const topBlankHtml =
        topStart >= 0 ? htmlBlankOpenAt(source, topStart, lineEnd) : undefined
      const canInterrupt =
        marker !== undefined &&
        (!paragraphOpen ||
          (marker.hasContent &&
            (!marker.ordered || marker.startNumber === 1)))
      if (topFence !== undefined) {
        block = topFence
        paragraphOpen = false
      } else if (topHtml !== undefined) {
        block = { type: "html", kind: topHtml }
        paragraphOpen = false
      } else if (
        topBlankHtml !== undefined &&
        (topBlankHtml === 6 || !paragraphOpen)
      ) {
        htmlBlankBlock = true
        paragraphOpen = false
      } else if (
        canInterrupt &&
        marker !== undefined
      ) {
        if (!pushListFrames(source, marker, lineEnd, listStack)) return undefined
        paragraphOpen = false
      } else if (
        topStart >= 0 &&
        (source.charCodeAt(topStart) === GREATER_THAN ||
          isThematicBreak(source, topStart, lineEnd) ||
          isAtxHeading(source, topStart, lineEnd) ||
          leading.columns >= 4)
      ) {
        paragraphOpen = source.charCodeAt(topStart) === GREATER_THAN
      } else if (topStart >= 0) {
        paragraphOpen = true
      }
    }
    previousLineBlank = false
    if (lineEnd < source.length) {
      const code = source.charCodeAt(lineEnd)
      const advance =
        code === CR && source.charCodeAt(lineEnd + 1) === LF ? 2 : 1
      lineStart = lineEnd + advance
      lineNumber += 1
      if (lineNumber + 1 > MAX_SEGMENTED_LINES) return undefined
    } else {
      lineStart = lineEnd
    }
  }
  boundaries.push({ offset: source.length, line: lineNumber })
  return boundaries
}

export const segmentAttachmentSource = (
  source: string
): ReadonlyArray<AttachmentSegment> | undefined => {
  const boundaries = segmentBoundaries(source)
  if (boundaries === undefined) return undefined
  const segments: AttachmentSegment[] = []
  let startIndex = 0
  while (startIndex < boundaries.length - 1) {
    const start = boundaries[startIndex]!
    let best = -1
    for (
      let endIndex = startIndex + 1;
      endIndex < boundaries.length;
      endIndex += 1
    ) {
      const end = boundaries[endIndex]!
      if (end.offset - start.offset > MAX_ATTACHMENT_SOURCE_CHARS) break
      if (end.line - start.line + 1 > MAX_SOURCE_LINES) break
      best = endIndex
    }
    if (best < 0) return undefined
    const maxEnd = boundaries[best]!
    if (
      boundedSource(source.slice(start.offset, maxEnd.offset)) === undefined
    ) {
      let low = startIndex + 1
      let high = best - 1
      let found = -1
      while (low <= high) {
        const middle = (low + high) >> 1
        const candidate = boundaries[middle]!
        if (
          boundedSource(source.slice(start.offset, candidate.offset)) !==
          undefined
        ) {
          found = middle
          low = middle + 1
        } else {
          high = middle - 1
        }
      }
      if (found < 0) return undefined
      best = found
    }
    const end = boundaries[best]!
    const slice = source.slice(start.offset, end.offset)
    if (boundedSource(slice) === undefined) return undefined
    segments.push({ start: start.offset, end: end.offset })
    if (segments.length > MAX_SEGMENTED_SEGMENTS) return undefined
    startIndex = best
  }
  return segments
}
