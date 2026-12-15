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

const isSpaceCode = (code: number): boolean => code === SPACE || code === TAB

const isLineEnding = (code: number): boolean => code === LF || code === CR

const isAsciiAlpha = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

const foldAscii = (code: number): number =>
  code >= 65 && code <= 90 ? code + 32 : code

const topLevelContentStart = (
  source: string,
  start: number,
  end: number
): number => {
  let index = start
  let spaces = 0
  while (index < end && source.charCodeAt(index) === SPACE && spaces < 3) {
    index += 1
    spaces += 1
  }
  if (index >= end) return -1
  const code = source.charCodeAt(index)
  if (isSpaceCode(code)) return -1
  return index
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

const segmentBoundaries = (
  source: string
): ReadonlyArray<Boundary> | undefined => {
  if (source.length > MAX_SEGMENTED_SOURCE_CHARS) return undefined
  const boundaries: Boundary[] = [{ offset: 0, line: 0 }]
  let lineStart = 0
  let lineNumber = 0
  let previousLineBlank = false
  let block: BlockState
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
    if (previousLineBlank && block === undefined && lineEnd > lineStart) {
      const first = source.charCodeAt(lineStart)
      if (first !== SPACE && first !== TAB && first !== BOM) {
        boundaries.push({ offset: lineStart, line: lineNumber })
      }
    }
    const contentStart = topLevelContentStart(source, effectiveStart, lineEnd)
    if (block === undefined) {
      if (contentStart >= 0) {
        const fence = fencedOpenAt(source, contentStart, lineEnd)
        if (fence !== undefined) {
          block = fence
        } else {
          const kind = htmlOpenAt(source, contentStart, lineEnd)
          if (kind !== undefined) {
            const closed =
              kind === 5
                ? cdataClosesFrom(source, contentStart + 9, lineEnd)
                : htmlClosesOnLine(source, lineStart, lineEnd, kind)
            if (!closed) block = { type: "html", kind }
          }
        }
      }
    } else if (block.type === "fence") {
      if (fencedClosesAt(source, contentStart, lineEnd, block)) block = undefined
    } else if (block.kind === 5) {
      if (cdataClosesFrom(source, lineStart, lineEnd)) block = undefined
    } else if (htmlClosesOnLine(source, lineStart, lineEnd, block.kind)) {
      block = undefined
    }
    previousLineBlank = isBlankLine(source, effectiveStart, lineEnd)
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
    const end = boundaries[best]!
    const slice = source.slice(start.offset, end.offset)
    if (boundedSource(slice) === undefined) return undefined
    segments.push({ start: start.offset, end: end.offset })
    if (segments.length > MAX_SEGMENTED_SEGMENTS) return undefined
    startIndex = best
  }
  return segments
}
