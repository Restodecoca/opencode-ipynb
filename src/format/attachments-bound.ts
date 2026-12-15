import {
  MAX_ATTACHMENT_SOURCE_CHARS,
  MAX_CONTAINER_DEPTH,
  MAX_CONTAINER_MARKERS,
  MAX_INLINE_DELIMITERS,
  MAX_LEADING_INDENT,
  MAX_SOURCE_LINES
} from "./attachments-limits.js"
import { isPunctuation, protectAttachmentSyntax } from "./attachments-protect.js"

export { findTagEnd } from "./attachments-scan.js"

interface BoundState {
  remaining: number
  markers: number
  backticks: number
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

