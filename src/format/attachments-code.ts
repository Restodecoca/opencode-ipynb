import type { MarkdownNode } from "./attachments-types.js"

export interface CodeRange {
  readonly start: number
  readonly end: number
}

export const astCodeRanges = (root: MarkdownNode): CodeRange[] => {
  const ranges: CodeRange[] = []
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (
      (node.type === "code" || node.type === "inlineCode") &&
      start !== undefined &&
      end !== undefined
    ) {
      ranges.push({ start, end })
    }
    const children = node.children
    if (children !== undefined) {
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!)
      }
    }
  }
  return ranges
}

export const mergeCodeRanges = (ranges: ReadonlyArray<CodeRange>): CodeRange[] => {
  const sorted = [...ranges].sort((left, right) => left.start - right.start)
  const merged: CodeRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && range.start <= last.end) {
      if (range.end > last.end) {
        merged[merged.length - 1] = { start: last.start, end: range.end }
      }
      continue
    }
    merged.push(range)
  }
  return merged
}

export const insideCode = (
  offset: number | undefined,
  ranges: ReadonlyArray<CodeRange>
): boolean => {
  if (offset === undefined) return false
  let low = 0
  let high = ranges.length - 1
  let best = -1
  while (low <= high) {
    const middle = (low + high) >>> 1
    if (ranges[middle]!.start <= offset) {
      best = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best >= 0 && offset < ranges[best]!.end
}
