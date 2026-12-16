const MAX_ATTACHMENT_SOURCE_CHARS = 2_000_000
const MAX_SOURCE_LINES = 50_000
const MAX_ANGLE_MARKERS = 16_384
const MAX_ANGLE_GUARD_CHARS = 300_000
const MAX_CONTAINER_MARKERS = 16_384
const MAX_CONTAINER_DEPTH = 512
const MAX_LINE_INDENT = 640
const MAX_INLINE_DELIMITERS = 16_384
const MAX_INLINE_RUN = 1_024
const MAX_INLINE_LINKS = 1_024
const MAX_IMAGE_MARKERS = 2_048

const isInlineDelimiter = (char: string): boolean =>
  char === "*" ||
  char === "_" ||
  char === "`" ||
  char === "[" ||
  char === "]"

const isSpace = (char: string | undefined): boolean =>
  char === " " || char === "\t"

const maxWhitespaceRunColumns = (
  source: string,
  start: number,
  end: number
): number => {
  let column = 0
  let run = 0
  let longest = 0
  for (let index = start; index < end; index += 1) {
    const char = source[index]!
    if (char === " ") {
      column += 1
      run += 1
    } else if (char === "\t") {
      const advance = 4 - (column % 4)
      column += advance
      run += advance
    } else {
      if (run > longest) longest = run
      run = 0
      column += 1
    }
  }
  return run > longest ? run : longest
}

const countContainerMarkers = (
  source: string,
  start: number,
  end: number
): number => {
  let markers = 0
  let index = start
  for (;;) {
    while (index < end && isSpace(source[index])) index += 1
    if (index >= end) break
    const char = source[index]!
    if (char === ">") {
      markers += 1
      index += 1
      if (isSpace(source[index])) index += 1
      continue
    }
    if (
      (char === "-" || char === "+" || char === "*") &&
      isSpace(source[index + 1])
    ) {
      markers += 1
      index += 2
      continue
    }
    if (char >= "0" && char <= "9") {
      let digitsEnd = index
      while (
        digitsEnd < end &&
        digitsEnd - index < 9 &&
        source[digitsEnd]! >= "0" &&
        source[digitsEnd]! <= "9"
      ) {
        digitsEnd += 1
      }
      const delimiter = source[digitsEnd]
      if (
        digitsEnd > index &&
        (delimiter === "." || delimiter === ")") &&
        isSpace(source[digitsEnd + 1])
      ) {
        markers += 1
        index = digitsEnd + 2
        continue
      }
    }
    break
  }
  return markers
}

export const boundedSource = (source: string): string | undefined => {
  if (source.length > MAX_ATTACHMENT_SOURCE_CHARS) return undefined
  let inlineLinks = 0
  let imageMarkers = 0
  for (let marker = 0; marker + 1 < source.length; marker += 1) {
    if (source[marker] === "]" && source[marker + 1] === "(") {
      inlineLinks += 1
      if (inlineLinks > MAX_INLINE_LINKS) return undefined
    }
    if (source[marker] === "!" && source[marker + 1] === "[") {
      imageMarkers += 1
      if (imageMarkers > MAX_IMAGE_MARKERS) return undefined
    }
  }
  let lines = 1
  let inlineDelimiters = 0
  let angleMarkers = 0
  let containerMarkers = 0
  let lineStart = 0
  let index = 0
  while (index <= source.length) {
    if (index === source.length) {
      if (index > lineStart) {
        const lineMarkers = countContainerMarkers(source, lineStart, index)
        if (
          lineMarkers > 0 &&
          maxWhitespaceRunColumns(source, lineStart, index) > MAX_LINE_INDENT
        ) {
          return undefined
        }
        if (lineMarkers > MAX_CONTAINER_DEPTH) return undefined
        containerMarkers += lineMarkers
        if (containerMarkers > MAX_CONTAINER_MARKERS) return undefined
      }
      break
    }
    const char = source[index]!
    const code = source.charCodeAt(index)
    if (code === 10 || code === 13) {
      const lineMarkers = countContainerMarkers(source, lineStart, index)
      if (
        lineMarkers > 0 &&
        maxWhitespaceRunColumns(source, lineStart, index) > MAX_LINE_INDENT
      ) {
        return undefined
      }
      if (lineMarkers > MAX_CONTAINER_DEPTH) return undefined
      containerMarkers += lineMarkers
      if (containerMarkers > MAX_CONTAINER_MARKERS) return undefined
      if (code === 13 && source.charCodeAt(index + 1) === 10) index += 1
      lines += 1
      if (lines > MAX_SOURCE_LINES) return undefined
      index += 1
      lineStart = index
      continue
    }
    if (char === "<") {
      angleMarkers += 1
      if (source.length > MAX_ANGLE_GUARD_CHARS && angleMarkers > MAX_ANGLE_MARKERS) {
        return undefined
      }
    }
    if (isInlineDelimiter(char)) {
      let runEnd = index + 1
      while (runEnd < source.length && source[runEnd] === char) {
        runEnd += 1
        if (runEnd - index > MAX_INLINE_RUN) return undefined
      }
      inlineDelimiters += runEnd - index
      if (inlineDelimiters > MAX_INLINE_DELIMITERS) return undefined
      index = runEnd
      continue
    }
    index += 1
  }
  return source
}

export const findTagEnd = (
  raw: string,
  start: number,
  limit: number = raw.length
): number => {
  let quote: string | undefined
  for (let index = start; index < limit; index += 1) {
    const char = raw[index]
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === ">") return index + 1
  }
  return -1
}
