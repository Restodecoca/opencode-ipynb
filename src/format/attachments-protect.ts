import {
  MAX_PROTECT_SCAN,
  MAX_PROTECTED_SPAN,
  type ScanBudget,
  spendScan
} from "./attachments-limits.js"
import { findTagEnd } from "./attachments-scan.js"

export const isPunctuation = (code: number): boolean =>
  (code >= 33 && code <= 47) ||
  (code >= 58 && code <= 64) ||
  (code >= 91 && code <= 96) ||
  (code >= 123 && code <= 126)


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

export const protectAttachmentSyntax = (source: string): Uint8Array => {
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

