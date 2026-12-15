const MAX_ATTACHMENT_SOURCE_CHARS = 1_000_000
const MAX_SOURCE_LINES = 10_000
const MAX_INLINE_DELIMITERS = 4_000
const MAX_CONTAINER_DEPTH = 64
const MAX_CONTAINER_MARKERS = 512
const MAX_LEADING_INDENT = 64
const MAX_PROTECTED_SPAN = 16_384
const MAX_PROTECT_SCAN = 8_000_000

const isPunctuation = (code: number): boolean =>
  (code >= 33 && code <= 47) ||
  (code >= 58 && code <= 64) ||
  (code >= 91 && code <= 96) ||
  (code >= 123 && code <= 126)

interface BoundState {
  remaining: number
  markers: number
  backticks: number
}

interface ScanBudget {
  remaining: number
}

const spendScan = (budget: ScanBudget | undefined, amount: number): boolean => {
  if (budget === undefined) return true
  budget.remaining -= amount
  return budget.remaining > 0
}

const codeSpanEnd = (
  source: string,
  start: number,
  limit: number,
  budget?: ScanBudget
): number | undefined => {
  let run = 1
  while (source[start + run] === "`") run += 1
  const searchLimit = Math.min(limit, start + run + MAX_PROTECTED_SPAN)
  if (!spendScan(budget, searchLimit - start)) return undefined
  let search = start + run
  while (search < searchLimit) {
    const next = source.indexOf("`", search)
    if (next < 0) return undefined
    let nextRun = 1
    while (source[next + nextRun] === "`") nextRun += 1
    if (nextRun === run) return next + run
    search = next + nextRun
  }
  return undefined
}

const findAltClose = (
  source: string,
  start: number,
  limit: number,
  budget?: ScanBudget
): number => {
  if (!spendScan(budget, limit - start)) return -1
  let depth = 1
  let index = start + 2
  while (index < limit) {
    const char = source[index]
    if (char === "\\") {
      index += 2
      continue
    }
    if (char === "`") {
      const end = codeSpanEnd(source, index, limit, budget)
      if (end !== undefined) {
        index = end
        continue
      }
      let run = 1
      while (source[index + run] === "`") run += 1
      index += run
      continue
    }
    if (char === "[") {
      depth += 1
    } else if (char === "]") {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  return -1
}

const matchingPairs = (
  source: string,
  open: string,
  close: string
): Int32Array => {
  const matches = new Int32Array(source.length)
  matches.fill(-1)
  const stack: number[] = []
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === "\\") {
      index += 1
      continue
    }
    if (char === open) {
      stack.push(index)
    } else if (char === close && stack.length > 0) {
      const start = stack.pop()!
      matches[start] = index
      matches[index] = start
    }
  }
  return matches
}

const protectAttachmentSyntax = (source: string): Uint8Array => {
  const length = source.length
  const strong = new Int32Array(length + 1)
  const soft = new Int32Array(length + 1)
  const mark = (start: number, end: number, keepEmphasis: boolean): void => {
    const from = Math.max(0, Math.min(length, start))
    const to = Math.max(0, Math.min(length, end))
    if (from >= to) return
    const differences = keepEmphasis ? soft : strong
    differences[from]! += 1
    differences[to]! -= 1
  }
  const budget: ScanBudget = { remaining: MAX_PROTECT_SCAN }
  const brackets = matchingPairs(source, "[", "]")
  const parens = matchingPairs(source, "(", ")")
  const nextAngle = new Int32Array(source.length + 1)
  const nextParen = new Int32Array(source.length + 1)
  nextAngle[source.length] = -1
  nextParen[source.length] = -1
  for (let index = source.length - 1; index >= 0; index -= 1) {
    nextAngle[index] = source[index] === ">" ? index : nextAngle[index + 1]!
    nextParen[index] = source[index] === ")" ? index : nextParen[index + 1]!
  }
  let position = 0
  while (position < source.length) {
    const start = source.indexOf("![", position)
    if (start < 0) break
    if (budget.remaining <= 0) break
    const altClose = findAltClose(
      source,
      start,
      Math.min(source.length, start + MAX_PROTECTED_SPAN + 1),
      budget
    )
    if (altClose < 0 || altClose - start > MAX_PROTECTED_SPAN) {
      position = start + 2
      continue
    }
    const after = altClose + 1
    let destinationEnd = after
    if (source[after] === "(") {
      let close = -1
      if (source[after + 1] === "<") {
        const angle = nextAngle[after + 2]!
        if (angle >= 0 && angle - after <= MAX_PROTECTED_SPAN) {
          const parenthesis = nextParen[angle + 1]!
          if (parenthesis >= 0 && parenthesis - after <= MAX_PROTECTED_SPAN) {
            close = parenthesis
          }
        }
      }
      if (close < 0) close = parens[after]!
      if (close < 0 || close - after > MAX_PROTECTED_SPAN) {
        position = start + 2
        continue
      }
      destinationEnd = close + 1
    } else if (source[after] === "[") {
      const close = brackets[after]!
      if (close < 0 || close - after > MAX_PROTECTED_SPAN) {
        position = start + 2
        continue
      }
      destinationEnd = close + 1
    }
    mark(start, start + 2, false)
    mark(start + 2, altClose, true)
    mark(altClose, altClose + 1, false)
    if (destinationEnd > after) mark(after, destinationEnd, false)
    position = start + 2
  }
  position = 0
  while (position < source.length) {
    const start = source.indexOf("<", position)
    if (start < 0) break
    if (source.startsWith("<!--", start)) {
      const close = source.indexOf("-->", start + 4)
      const end = close < 0 ? source.length : close + 3
      if (end - start <= MAX_PROTECTED_SPAN) mark(start, end, false)
      position = end
      continue
    }
    const next = source[start + 1]
    const declaration =
      source.startsWith("<!--", start) ||
      source.startsWith("<![CDATA[", start) ||
      /^<![A-Z]/.test(source.slice(start, start + 3)) ||
      source.startsWith("<?", start)
    if (
      next === undefined ||
      (!/[a-z/]/i.test(next) && !declaration)
    ) {
      position = start + 1
      continue
    }
    if (budget.remaining <= 0) break
    const end = findTagEnd(
      source,
      start + 1,
      start + 1 + MAX_PROTECTED_SPAN,
      budget
    )
    if (end < 0 || end - start > MAX_PROTECTED_SPAN) {
      position = start + 1
      continue
    }
    mark(start, end, false)
    position = end
  }
  position = 0
  while (position < source.length) {
    const start = source.indexOf("](", position)
    if (start < 0) break
    const open = start + 1
    const close = parens[open]!
    const bracket = brackets[start]!
    if (
      bracket >= 0 &&
      close >= 0 &&
      close - open <= MAX_PROTECTED_SPAN
    ) {
      mark(bracket, close + 1, false)
      position = close + 1
    } else {
      position = start + 2
    }
  }
  const containerPrefix =
    /^(?:[ \t]{0,3}>[ \t]?|[ \t]{0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)+/
  let lineOffset = 0
  for (const line of source.split(/(?<=\r\n|\r|\n)/)) {
    if (line.length <= 4_096) {
      const text = line.replace(/\r\n$|\r$|\n$/, "")
      const rest = text.replace(containerPrefix, "")
      if (/^[ \t]{0,3}\[[^\]\n]+\]:/.test(rest)) {
        mark(lineOffset, lineOffset + text.length, false)
      }
    }
    lineOffset += line.length
  }
  let codeIndex = 0
  while (codeIndex < source.length) {
    if (source[codeIndex] !== "`") {
      codeIndex += 1
      continue
    }
    if (budget.remaining <= 0) break
    const end = codeSpanEnd(source, codeIndex, source.length, budget)
    if (end === undefined) {
      let run = 1
      while (source[codeIndex + run] === "`") run += 1
      codeIndex += run
      continue
    }
    const content = source.slice(codeIndex, end)
    if (
      content.includes("![") ||
      content.includes("attachment:") ||
      /<img\b/i.test(content)
    ) {
      mark(codeIndex, end, false)
    }
    codeIndex = end
  }
  const flags = new Uint8Array(length)
  let strongDepth = 0
  let softDepth = 0
  for (let index = 0; index < length; index += 1) {
    strongDepth += strong[index]!
    softDepth += soft[index]!
    if (strongDepth > 0) {
      flags[index] = 1
      continue
    }
    if (softDepth <= 0) continue
    const char = source[index]
    if (char === "*" || char === "_" || char === "~") continue
    flags[index] = 1
  }
  return flags
}

const boundLine = (
  line: string,
  offset: number,
  protectedFlags: Uint8Array,
  state: BoundState
): string => {
  if (line.length === 0) return line
  let lineProtected = false
  for (let flagIndex = offset; flagIndex < offset + line.length; flagIndex += 1) {
    if (protectedFlags[flagIndex] === 1) {
      lineProtected = true
      break
    }
  }
  const chars = line.split("")
  let changed = false
  let columns = 0
  let index = 0
  while (index < chars.length) {
    const char = chars[index]!
    if (char === " ") {
      columns += 1
      if (columns > MAX_LEADING_INDENT && !lineProtected) {
        chars[index] = "\u00A0"
        changed = true
      }
      index += 1
      continue
    }
    if (char === "\t") {
      const next = (Math.floor(columns / 4) + 1) * 4
      if (next > MAX_LEADING_INDENT && !lineProtected) {
        chars[index] = "\u00A0"
        changed = true
      }
      columns = next
      index += 1
      continue
    }
    break
  }
  let forceAllMarkers = false
  if (lineProtected) {
    let blockquoteMarkers = 0
    for (const char of chars) {
      if (char === ">") blockquoteMarkers += 1
    }
    forceAllMarkers = blockquoteMarkers > 4_096
  }
  let markers = 0
  index = 0
  while (index < chars.length) {
    while (chars[index] === " " || chars[index] === "\t") index += 1
    if (chars[index] === ">") {
      if (protectedFlags[offset + index] === 1) {
        index += 1
        if (chars[index] === " " || chars[index] === "\t") index += 1
        continue
      }
      markers += 1
      const remaining = state.markers
      const limit = Math.min(MAX_CONTAINER_DEPTH, remaining)
      state.markers = Math.max(0, remaining - 1)
      if (
        (markers > limit && !(lineProtected && remaining > 0)) ||
        forceAllMarkers
      ) {
        chars[index] = "\u00A0"
        changed = true
      }
      index += 1
      if (chars[index] === " " || chars[index] === "\t") index += 1
      continue
    }
    if (protectedFlags[offset + index] === 1) break
    let end = index
    if (chars[end] === "-" || chars[end] === "+" || chars[end] === "*") {
      end += 1
    } else {
      while (chars[end] !== undefined && chars[end]! >= "0" && chars[end]! <= "9") {
        end += 1
      }
      if (end === index || (chars[end] !== "." && chars[end] !== ")")) break
      end += 1
    }
    if (chars[end] !== " " && chars[end] !== "\t") break
    markers += 1
    const remaining = state.markers
    const limit = Math.min(MAX_CONTAINER_DEPTH, remaining)
    state.markers = Math.max(0, remaining - 1)
    if (markers > limit && !(lineProtected && remaining > 0)) {
      const marker = chars[end - 1]!
      if (marker === "." || marker === ")") {
        chars[end - 1] = "\u00A0"
      } else {
        chars[index] = "\u00A0"
      }
      changed = true
    }
    while (chars[end] === " " || chars[end] === "\t") end += 1
    index = end
  }
  let run = 0
  let previous = ""
  for (let charIndex = 0; charIndex < chars.length; charIndex += 1) {
    const char = chars[charIndex]!
    if (protectedFlags[offset + charIndex] === 1) {
      previous = ""
      run = 0
      continue
    }
    const code = char.charCodeAt(0)
    if (isPunctuation(code) && char === previous) {
      run += 1
    } else {
      previous = isPunctuation(code) ? char : ""
      run = previous === "" ? 0 : 1
    }
    if (run > 64) {
      chars[charIndex] = " "
      changed = true
      continue
    }
    if (code === 96) {
      if (state.backticks > 0) {
        state.backticks -= 1
        continue
      }
      chars[charIndex] = " "
      changed = true
      continue
    }
    if (
      code !== 42 &&
      code !== 60 &&
      code !== 91 &&
      code !== 93 &&
      code !== 95 &&
      code !== 126
    ) {
      continue
    }
    if (state.remaining > 0) {
      state.remaining -= 1
      continue
    }
    chars[charIndex] = " "
    changed = true
  }
  return changed ? chars.join("") : line
}

export const boundedSource = (source: string): string | undefined => {
  if (source.length > MAX_ATTACHMENT_SOURCE_CHARS) return undefined
  let lines = 1
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index)
    if (code === 10) lines += 1
    else if (code === 13) {
      lines += 1
      if (source.charCodeAt(index + 1) === 10) index += 1
    }
    if (lines > MAX_SOURCE_LINES) return undefined
  }
  const state: BoundState = {
    remaining: MAX_INLINE_DELIMITERS,
    markers: MAX_CONTAINER_MARKERS,
    backticks: 256
  }
  const protectedFlags = protectAttachmentSyntax(source)
  let offset = 0
  const bounded = source
    .split(/(\r\n|\r|\n)/)
    .map((part) => {
      if (part === "\r\n" || part === "\r" || part === "\n") {
        offset += part.length
        return part
      }
      const line = boundLine(part, offset, protectedFlags, state)
      offset += part.length
      return line
    })
    .join("")
  if (bounded === source) return source
  let changed = 0
  for (let index = 0; index < source.length; index += 1) {
    if (bounded[index] !== source[index]) changed += 1
  }
  if (changed > 131_072) return undefined
  return bounded
}

export const findTagEnd = (
  raw: string,
  start: number,
  limit: number = raw.length,
  budget?: ScanBudget
): number => {
  if (!spendScan(budget, limit - start)) return -1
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

