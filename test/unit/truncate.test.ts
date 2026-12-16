import { describe, expect, it } from "bun:test"
import {
  codePointLength,
  firstLine,
  sliceCodePoints,
  truncate,
  truncatePreview,
  type TruncateHint
} from "../../src/utils/truncate.js"
import { formatHint } from "../../src/utils/i18n.js"

const OUTPUT_HINT = { key: "output", paramName: "maxOutputChars" } as const

describe("truncate > edge-case budgets", () => {
  it("maxChars=1 still surfaces the truncation hint", () => {
    const result = truncate("x".repeat(200), 1, OUTPUT_HINT)
    expect(result.truncated).toBe(true)
    expect(result.text).toContain("truncated")
    // No original content should sneak in when the hint alone fills the budget.
    expect(result.text.startsWith("x")).toBe(false)
  })

  it("maxChars=5 still surfaces the truncation hint", () => {
    const result = truncate("x".repeat(200), 5, OUTPUT_HINT)
    expect(result.truncated).toBe(true)
    expect(result.text).toContain("truncated")
  })

  it("maxChars=16 still surfaces the truncation hint", () => {
    const result = truncate("x".repeat(200), 16, OUTPUT_HINT)
    expect(result.truncated).toBe(true)
    expect(result.text).toContain("truncated")
  })

  it("maxChars=50 keeps some original content and the truncation hint", () => {
    const result = truncate("x".repeat(200), 50, OUTPUT_HINT)
    expect(result.truncated).toBe(true)
    expect(result.text).toContain("x")
    expect(result.text).toContain("truncated")
  })

  it("maxChars=200 keeps a lot of original content and the truncation hint", () => {
    const result = truncate("x".repeat(2000), 200, OUTPUT_HINT)
    expect(result.truncated).toBe(true)
    expect(result.text).toContain("x")
    expect(result.text).toContain("truncated")
  })

  it("does not prepend original text when the suffix alone fills the budget", () => {
    // The structured i18n hint is far longer than 1 char, so the suffix alone
    // would have pushed the old implementation past maxChars=1.
    const result = truncate("x".repeat(200), 1, OUTPUT_HINT)
    expect(result.finalLength).toBeGreaterThan(0)
    // The hint alone may exceed maxChars; what we assert is that we do not
    // also prepend the original text on top of the oversize hint.
    expect(result.text.startsWith("x")).toBe(false)
  })

  it("returns the full string when the text fits within maxChars", () => {
    const result = truncate("hello", 100, OUTPUT_HINT)
    expect(result.truncated).toBe(false)
    expect(result.text).toBe("hello")
  })

  it("returns an empty result for non-positive maxChars", () => {
    const result = truncate("hello", 0, OUTPUT_HINT)
    expect(result.text).toBe("")
    expect(result.truncated).toBe(true)
  })

  it("counts astral characters as one character instead of UTF-16 code units", () => {
    const result = truncate("😀", 1, OUTPUT_HINT)
    expect(result.truncated).toBe(false)
    expect(result.text).toBe("😀")
  })

  it("reports lengths in code points consistently with the budget", () => {
    const result = truncate("😀😀😀", 2, OUTPUT_HINT)
    expect(result.originalLength).toBe(3)
    expect(result.finalLength).toBe(Array.from(result.text).length)
  })

})

describe("truncatePreview > edge cases", () => {
  it("returns the literal suffix when maxChars=1", () => {
    expect(truncatePreview("x".repeat(200), 1)).toBe("\n... (truncated)")
  })

  it("returns a tiny preview when maxChars=16", () => {
    const out = truncatePreview("x".repeat(200), 16)
    expect(out.endsWith("\n... (truncated)")).toBe(true)
  })

  it("returns a normal preview when maxChars=80", () => {
    const out = truncatePreview("x".repeat(200), 80)
    expect(out.endsWith("\n... (truncated)")).toBe(true)
    expect(out.length).toBeLessThanOrEqual(80)
  })

  it("never splits an astral character at the preview boundary", () => {
    const out = truncatePreview("😀" + "x".repeat(17), 17)
    expect(out).toBe("😀\n... (truncated)")
    expect((out as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
  })
})

describe("truncate > defaults, boundaries, and structured suffixes", () => {
  it("uses the legacy default hint and places the suffix after a newline", () => {
    const suffix = "\n... (truncated, use maxOutputChars to increase)"
    const result = truncate("x".repeat(200), 80)
    expect(result.text).toBe("x".repeat(80 - suffix.length) + suffix)
    expect(result).toEqual({
      text: "x".repeat(80 - suffix.length) + suffix,
      truncated: true,
      originalLength: 200,
      finalLength: 80
    })
  })

  it("prefixes structured hints with a newline and falls back safely for null hints", () => {
    const structured = truncate("x".repeat(200), 100, OUTPUT_HINT)
    expect(structured.text).toContain("\n... (truncated")
    expect(structured.text.endsWith(formatHint("output", { paramName: "maxOutputChars", maxChars: 100 }))).toBe(true)
    const nullHint = truncate("x".repeat(200), 80, null as unknown as TruncateHint)
    expect(nullHint.text).toContain("\n... (null, use maxOutputChars to increase)")
  })

  it("handles empty input and non-positive budgets precisely", () => {
    expect(truncate("", 0, OUTPUT_HINT)).toEqual({
      text: "",
      truncated: false,
      originalLength: 0,
      finalLength: 0
    })
    expect(truncate("", -5, OUTPUT_HINT).truncated).toBe(false)
    expect(truncate("abc", 0, OUTPUT_HINT)).toEqual({
      text: "",
      truncated: true,
      originalLength: 3,
      finalLength: 0
    })
    expect(truncate("😀😀", 2, OUTPUT_HINT)).toEqual({
      text: "😀😀",
      truncated: false,
      originalLength: 2,
      finalLength: 2
    })
    const overflow = truncate("abc", 1, OUTPUT_HINT)
    expect(overflow.text).toBe("\n" + formatHint("output", { paramName: "maxOutputChars", maxChars: 1 }))
    expect(overflow.finalLength).toBe(codePointLength(overflow.text))
  })

  it("counts and slices Unicode code points directly", () => {
    expect(codePointLength("")).toBe(0)
    expect(codePointLength("😀a")).toBe(2)
    expect(sliceCodePoints("abc", -1)).toBe("")
    expect(sliceCodePoints("abc", 0)).toBe("")
    expect(sliceCodePoints("abc", 2)).toBe("ab")
    expect(sliceCodePoints("a😀b", 2)).toBe("a😀")
    expect(sliceCodePoints("abc", 10)).toBe("abc")
  })
})

describe("truncatePreview > non-positive and firstLine boundaries", () => {
  it("returns empty previews for non-positive limits", () => {
    expect(truncatePreview("hello", 0)).toBe("")
    expect(truncatePreview("hello", -1)).toBe("")
    expect(truncatePreview("hello", 5)).toBe("hello")
  })

  it("finds the first line break across supported separators", () => {
    expect(firstLine("single line")).toBe("single line")
    expect(firstLine("first\nsecond")).toBe("first")
    expect(firstLine("\nrest")).toBe("")
    expect(firstLine("a\r\nb")).toBe("a")
    expect(firstLine("a\rb")).toBe("a")
    expect(firstLine("a\vb")).toBe("a")
    expect(firstLine("a\fb")).toBe("a")
    expect(firstLine("a\x1cb")).toBe("a")
    expect(firstLine("a\x1db")).toBe("a")
    expect(firstLine("a\x1eb")).toBe("a")
    expect(firstLine("a\u0085b")).toBe("a")
    expect(firstLine("a\u2028b")).toBe("a")
    expect(firstLine("a\u2029b")).toBe("a")
  })
})
