import { describe, expect, it } from "bun:test"
import {
  sanitizeAttachmentFilename,
  sanitizeErrorText,
  sanitizeInline,
  truncateMarkdown
} from "../../src/utils/markdown-safe.js"
import { formatOutputs } from "../../src/format/outputs.js"
import { sanitizeTerminal } from "../../src/utils/ansi.js"
import { cpuMsSince } from "../helpers.js"

const fenceCount = (text: string): number =>
  (text.match(/^[ ]{0,3}(?:`{3,}|~{3,})/gm) ?? []).length

describe("sanitizeAttachmentFilename", () => {
  it("strips bidi and zero-width characters, caps length, and avoids Windows device names", () => {
    expect(sanitizeAttachmentFilename("a\u202Eb\u200B.png")).toBe("ab.png")
    expect(sanitizeAttachmentFilename("CON.png")).toBe("_CON.png")
    expect(sanitizeAttachmentFilename("lpt9")).toBe("_lpt9")
    expect(sanitizeAttachmentFilename("x".repeat(500)).length).toBe(120)
    expect(sanitizeAttachmentFilename("..")).toBe("attachment")
    expect(sanitizeAttachmentFilename("x".repeat(119) + ".")).toBe("x".repeat(119))
    expect(sanitizeAttachmentFilename("CONIN$.png")).toBe("_CONIN$.png")
    const emojiName = sanitizeAttachmentFilename("😀".repeat(120))
    expect(Array.from(emojiName).length).toBeLessThanOrEqual(60)
    expect(new TextEncoder().encode(emojiName).length).toBeLessThanOrEqual(240)
  })
})

describe("sanitizeErrorText", () => {
  it("preserves operators and parentheses while neutralizing links and HTML", () => {
    const text = sanitizeErrorText("start <= end (5) [click](javascript:alert(1)) <img>")
    expect(text).toContain("start &lt;= end (5)")
    expect(text).not.toContain("[click](")
    expect(text).toContain("&lt;img&gt;")
  })
})

describe("sanitizeTerminal", () => {
  it("removes OSC, ESC, C0 and C1 but keeps newlines", () => {
    const out = sanitizeTerminal("a\u001b]0;x\u0007b\u001b[31mc\u0000d\u009be\nf")
    expect(out).toBe("abcde\nf")
  })
})

describe("sanitizeTerminal performance", () => {
  it("handles many unterminated OSC introducers without quadratic scans", () => {
    const text = ("\u001b]" + "a".repeat(100)).repeat(5_000)
    const started = process.cpuUsage()
    const out = sanitizeTerminal(text)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
    expect(out).not.toContain("\u001b")
  })

  it("strips a multi-megabyte unterminated OSC run in linear time", () => {
    const text = ("\u001b]" + "a".repeat(100)).repeat(40_000)
    const started = process.cpuUsage()
    const out = sanitizeTerminal(text)
    const elapsed = cpuMsSince(started)
    expect(out).not.toContain("\u001b")
    expect(elapsed).toBeLessThan(300)
  })
})

describe("sanitizeInline", () => {
  it("strips ANSI and control bytes", () => {
    const out = sanitizeInline("a\u001b[31mb\u0000c\n# d")
    expect(out).toBe("abc # d")
  })
})

describe("truncateMarkdown", () => {
  it("closes an open fence before appending the hint", () => {
    const text = "```python\n" + "x = 1\n".repeat(100)
    const out = truncateMarkdown(text, 200, "\n... (truncated)")
    expect(out.length).toBeLessThanOrEqual(210)
    expect(fenceCount(out) % 2).toBe(0)
    expect(out).toContain("truncated")
  })

  it("counts tilde and indented fences", () => {
    const text = "  ~~~python\n" + "x = 1\n".repeat(100)
    const out = truncateMarkdown(text, 200, "\n... (truncated)")
    expect(fenceCount(out) % 2).toBe(0)
    expect(out).toContain("~~~")
  })

  it("does not close an outer fence on a longer nested info-string fence", () => {
    const text = [
      "```md",
      "````python",
      ("x = 1\n").repeat(100),
      "````",
      "still inner",
      "```",
      "after"
    ].join("\n")
    const out = truncateMarkdown(text, 200, "\n... (truncated)")
    expect(out).toMatch(/\n```\n+\.\.\. \(truncated\)$/)
  })

  it("never exceeds maxChars for a pathological fence run", () => {
    const out = truncateMarkdown(
      "`".repeat(200_000),
      1_000,
      "\n... (truncated)"
    )
    expect(out.length).toBeLessThanOrEqual(1_000)
    expect(fenceCount(out) % 2).toBe(0)
  })

  it("handles CRLF fences and invalid backtick info strings", () => {
    const crlf = truncateMarkdown(
      "```python\r\n" + "x = 1\r\n".repeat(100),
      120,
      "\n... (truncated)"
    )
    expect(fenceCount(crlf) % 2).toBe(0)
    const invalid = truncateMarkdown(
      "``` foo`bar\n" + "x = 1\n".repeat(100),
      120,
      "\n... (truncated)"
    )
    expect(invalid.endsWith("... (truncated)")).toBe(true)
  })

  it("squashes a pathological fence run and strips the cut's trailing newline exactly", () => {
    const text = "`".repeat(40) + "\n" + "z".repeat(80)
    const out = truncateMarkdown(text, 114, "TRUNCATED")
    expect(out).toBe("```\n```\nTRUNCATED")
  })

  it("returns the normalized text unchanged when it fits", () => {
    expect(truncateMarkdown("a\rb", 10, "")).toBe("a\nb")
    expect(truncateMarkdown("a\r\nb", 10, "")).toBe("a\nb")
  })
})

describe("formatOutputs label safety", () => {
  it("sanitizes newlines in output MIME keys", () => {
    const out = formatOutputs(
      {
        cell_type: "code",
        execution_count: 1,
        metadata: {},
        source: "x",
        outputs: [
          {
            output_type: "display_data",
            data: { "application/x\n# INJECTED": { a: 1 } },
            metadata: {}
          }
        ]
      },
      { maxOutputChars: 4_000 }
    )
    expect(out).not.toMatch(/^# INJECTED/m)
    expect(out).not.toContain("\u001b")
  })

  it("neutralizes active Markdown in MIME labels and error values", () => {
    const payload = "[click](javascript:alert(1)) ![pixel](https://evil.example/x)"
    const out = formatOutputs(
      {
        cell_type: "code",
        execution_count: 1,
        metadata: {},
        source: "x",
        outputs: [
          {
            output_type: "display_data",
            data: { [`text/plain ${payload}`]: "value" },
            metadata: {}
          },
          {
            output_type: "error",
            ename: "Error",
            evalue: payload,
            traceback: []
          }
        ]
      },
      { maxOutputChars: 4_000 }
    )

    expect(out).not.toContain(payload)
    expect(out).toContain("\\[click\\]\\(javascript:alert\\(1\\)\\)")
    expect(out).toContain("\\!\\[pixel\\]")
  })
})

describe("formatOutputs control bytes", () => {
  it("strips terminal controls from streams and tracebacks", () => {
    const out = formatOutputs(
      {
        cell_type: "code",
        execution_count: 1,
        metadata: {},
        source: "x",
        outputs: [
          { output_type: "stream", name: "stdout", text: "a\u001b[31mb\u009b" },
          {
            output_type: "error",
            ename: "E",
            evalue: "v",
            traceback: ["tb\u001b]0;x\u0007"]
          }
        ]
      },
      { maxOutputChars: 4_000 }
    )
    expect(out).not.toContain("\u001b")
    expect(out).not.toContain("\u009b")
  })
})

describe("formatOutputs fence balance", () => {
  it("keeps fences balanced after the final truncation", () => {
    const out = formatOutputs(
      {
        cell_type: "code",
        execution_count: 1,
        metadata: {},
        source: "print('x')",
        outputs: [
          { output_type: "stream", name: "stdout", text: "y".repeat(2_000) }
        ]
      },
      { maxOutputChars: 200 }
    )
    expect(out.length).toBeLessThanOrEqual(220)
    expect(fenceCount(out) % 2).toBe(0)
  })
})

describe("truncateMarkdown never emits a lone surrogate", () => {
  it("keeps every budget a well-formed string", () => {
    const emoji = "\u{1F600}".repeat(50)
    const offenders: number[] = []
    for (let budget = 1; budget <= 140; budget += 1) {
      const result = truncateMarkdown(emoji, budget, "")
      if ((result as { isWellFormed?: () => boolean }).isWellFormed?.() === false) {
        offenders.push(budget)
      }
    }
    expect(offenders).toEqual([])
  })

  it("replaces a lone surrogate already present in the input", () => {
    const text = sanitizeInline("a\uD800b")
    expect(text).toBe("a\uFFFDb")
    expect((text as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
    const truncated = truncateMarkdown("a\uD800b", 100, "")
    expect(truncated).toBe("a\uFFFDb")
    expect((truncated as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
  })
})
