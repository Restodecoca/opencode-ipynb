import { formatHint, type TruncationHintKey } from "./i18n.js"

export interface TruncateResult {
  readonly text: string
  readonly truncated: boolean
  readonly originalLength: number
  readonly finalLength: number
}

export interface TruncateHintSpec {
  readonly key: TruncationHintKey
  readonly paramName: string
  readonly locale?: string | undefined
}

export type TruncateHint = string | TruncateHintSpec

const isStructuredHint = (hint: TruncateHint): hint is TruncateHintSpec =>
  typeof hint === "object" && hint !== null

export const codePointLength = (text: string): number => {
  let count = 0
  for (const _char of text) count += 1
  return count
}

export const sliceCodePoints = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return ""
  let count = 0
  let end = 0
  for (const char of text) {
    if (count === maxChars) break
    count += 1
    end += char.length
  }
  return text.slice(0, end)
}

const buildSuffix = (hint: TruncateHint, maxChars: number): string => {
  if (isStructuredHint(hint)) {
    return "\n" + formatHint(
      hint.key,
      { paramName: hint.paramName, maxChars },
      hint.locale
    )
  }
  return `\n... (${hint}, use maxOutputChars to increase)`
}

export const truncate = (text: string, maxChars: number, hint: TruncateHint = "truncated"): TruncateResult => {
  const originalLength = codePointLength(text)
  if (maxChars <= 0) {
    return { text: "", truncated: codePointLength(text) > 0, originalLength, finalLength: 0 }
  }
  if (codePointLength(text) <= maxChars) {
    return {
      text,
      truncated: false,
      originalLength,
      finalLength: originalLength
    }
  }
  const suffix = buildSuffix(hint, maxChars)
  const budget = Math.max(0, maxChars - codePointLength(suffix))
  if (budget === 0) {
    return {
      text: suffix,
      truncated: true,
      originalLength,
      finalLength: codePointLength(suffix)
    }
  }
  const result = sliceCodePoints(text, budget) + suffix
  return {
    text: result,
    truncated: true,
    originalLength,
    finalLength: codePointLength(result)
  }
}

export const truncatePreview = (text: string, maxChars: number): string => {
  if (maxChars <= 0) {
    return ""
  }
  if (codePointLength(text) <= maxChars) {
    return text
  }
  const suffix = "\n... (truncated)"
  return sliceCodePoints(text, Math.max(0, maxChars - codePointLength(suffix))) + suffix
}

export const firstLine = (text: string): string => {
  const match = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/.exec(text)
  if (match === null) {
    return text
  }
  return text.slice(0, match.index)
}
