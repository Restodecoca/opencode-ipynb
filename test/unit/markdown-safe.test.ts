import { describe, expect, it } from "bun:test"
import {
  sanitizeAttachmentFilename,
  sanitizeErrorText,
  sanitizeInline,
  sanitizeMarkdownInline,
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

describe("sanitizeAttachmentFilename > edge cases", () => {
  it("handles empty paths, replacements, trimming, and trailing dot runs", () => {
    expect(sanitizeAttachmentFilename("")).toBe("attachment")
    expect(sanitizeAttachmentFilename("/")).toBe("attachment")
    expect(sanitizeAttachmentFilename("dir/sub/file.png")).toBe("file.png")
    expect(sanitizeAttachmentFilename("C:\\dir\\CON.txt")).toBe("_CON.txt")
    expect(sanitizeAttachmentFilename("  spaced.png  ")).toBe("spaced.png")
    expect(sanitizeAttachmentFilename('a<b>c:d"e|f?g*h.png')).toBe("a_b_c_d_e_f_g_h.png")
    expect(sanitizeAttachmentFilename("name....")).toBe("name")
    expect(sanitizeAttachmentFilename("a".repeat(116) + "....")).toBe("a".repeat(116))
    expect(sanitizeAttachmentFilename(".".repeat(120) + "a")).toBe("attachment")
    expect(sanitizeAttachmentFilename("...")).toBe("attachment")
    expect(sanitizeAttachmentFilename("\u202E\u200B")).toBe("attachment")
  })

  it("caps reserved Windows device names with exact anchors and suffix rules", () => {
    expect(sanitizeAttachmentFilename("CONSOLE.txt")).toBe("CONSOLE.txt")
    expect(sanitizeAttachmentFilename("XCON.txt")).toBe("XCON.txt")
    expect(sanitizeAttachmentFilename("COM0")).toBe("COM0")
    expect(sanitizeAttachmentFilename("COM1")).toBe("_COM1")
    expect(sanitizeAttachmentFilename("COM9.txt")).toBe("_COM9.txt")
    expect(sanitizeAttachmentFilename("LPT1.log")).toBe("_LPT1.log")
    expect(sanitizeAttachmentFilename("CON   .png")).toBe("_CON   .png")
    expect(sanitizeAttachmentFilename("C ON.png")).toBe("C ON.png")
    expect(sanitizeAttachmentFilename("aux.TXT")).toBe("_aux.TXT")
    expect(sanitizeAttachmentFilename("nul")).toBe("_nul")
    expect(sanitizeAttachmentFilename("prn.data")).toBe("_prn.data")
    expect(sanitizeAttachmentFilename("CONOUT$.log")).toBe("_CONOUT$.log")
    expect(sanitizeAttachmentFilename("CONIN$")).toBe("_CONIN$")
  })

  it("caps names at 240 UTF-8 bytes exactly", () => {
    const emojiName = sanitizeAttachmentFilename("😀".repeat(120))
    expect(emojiName).toBe("😀".repeat(60))
    expect(new TextEncoder().encode(emojiName).length).toBe(240)
    expect(Array.from(emojiName).length).toBe(60)
    const mixed = sanitizeAttachmentFilename("a" + "😀".repeat(100))
    expect(new TextEncoder().encode(mixed).length).toBeLessThanOrEqual(240)
    expect((mixed as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
  })
})

describe("sanitizeInline and markdown inline escaping", () => {
  it("strips the full control and bidi ranges, preserves tabs, and collapses newlines", () => {
    const controls = [
      "\u0000",
      "\u0008",
      "\u000B",
      "\u000C",
      "\u000E",
      "\u001F",
      "\u007F",
      "\u0085",
      "\u009F",
      "\u061C",
      "\u200B",
      "\u200F",
      "\u202A",
      "\u202E",
      "\u2060",
      "\u2066",
      "\u2069",
      "\uFEFF"
    ].join("")
    expect(sanitizeInline(`a${controls}b\tc`)).toBe("ab\tc")
    expect(sanitizeInline("a\r\n\u2028\u2029\nb")).toBe("a b")
    expect(sanitizeInline("`a<b>c`")).toBe("'a'b'c'")
    expect(sanitizeInline("plain & text")).toBe("plain & text")
    expect(sanitizeInline("\u001b[31mred\u001b[0m")).toBe("red")
  })

  it("escapes html entities and markdown punctuation in inline markdown", () => {
    expect(sanitizeMarkdownInline("a & b")).toBe("a &amp; b")
    expect(sanitizeMarkdownInline("`x<y>`")).toBe("'x'y''")
    expect(sanitizeMarkdownInline("[x](y) *z* _q_ ~w~ !v\\")).toBe(
      "\\[x\\]\\(y\\) \\*z\\* \\_q\\_ \\~w\\~ \\!v\\\\"
    )
  })
})

describe("mutation survivor behavioral guards", () => {
  it("preserves leading-dot attachment names", () => {
    expect(sanitizeAttachmentFilename(".hidden.png")).toBe(".hidden.png")
    expect(sanitizeAttachmentFilename("..hidden")).toBe("..hidden")
  })

  it("recognizes only fence openers at line start and closed tilde fences", () => {
    const inline = truncateMarkdown("foo ```\n" + "x".repeat(200), 140, "HINT")
    expect(inline).toContain("foo ```")
    expect(inline.match(/```/g)?.length).toBe(1)
    const closed = truncateMarkdown(
      "~~~\ncode\n~~~\nafter" + "x".repeat(200),
      140,
      "HINT"
    )
    expect(closed).toContain("after")
    expect(closed).not.toMatch(/~~~\nHINT$/)
  })

  it("does not split the U+10000 surrogate pair at any budget", () => {
    const text = "\u{10000}".repeat(50)
    for (let budget = 1; budget <= 140; budget += 1) {
      const result = truncateMarkdown(text, budget, "")
      expect(
        (result as { isWellFormed?: () => boolean }).isWellFormed?.()
      ).toBe(true)
    }
  })
})

describe("sanitizeErrorText > escaping and control coverage", () => {
  it("neutralizes html and markdown while preserving operators and parentheses", () => {
    expect(sanitizeErrorText("a & <b> `c` [d](e)\\ *f* _g_ ~h~ (i)!")).toBe(
      "a &amp; &lt;b&gt; 'c' \\[d\\](e)\\\\ \\*f\\* \\_g\\_ \\~h\\~ (i)!"
    )
  })

  it("removes controls, strips ANSI, and collapses newline runs", () => {
    const controls = [
      "\u0000",
      "\u0008",
      "\u000B",
      "\u000C",
      "\u000E",
      "\u001F",
      "\u007F",
      "\u0085",
      "\u009F",
      "\u061C",
      "\u200B",
      "\u200F",
      "\u202A",
      "\u202E",
      "\u2060",
      "\u2066",
      "\u2069",
      "\uFEFF"
    ].join("")
    expect(sanitizeErrorText(`a${controls}b\tc`)).toBe("ab\tc")
    expect(sanitizeErrorText("a\r\n\u2028\u2029\nb")).toBe("a b")
    expect(sanitizeErrorText("\u001b[31merr\u001b[0m")).toBe("err")
  })
})

describe("truncateMarkdown > fence and boundary behavior", () => {
  const hint = "HINT"
  const cutFor = (text: string, maxChars: number): string =>
    Array.from(text)
      .slice(0, Math.max(0, maxChars - hint.length - 64))
      .join("")

  it("treats exact fit as unchanged and clips an oversized hint", () => {
    expect(truncateMarkdown("abc", 3, "")).toBe("abc")
    expect(truncateMarkdown("abcdef", 3, hint)).toBe("HIN")
    expect(truncateMarkdown("abcdef", 4, hint)).toBe("HINT")
  })

  it("does not inject text when there is no open fence and preserves ordinary tildes", () => {
    const plain = "abcdef".repeat(40)
    const plainHint = "\n... (truncated)"
    expect(truncateMarkdown(plain, 140, plainHint)).toBe(
      plain.slice(0, 140 - plainHint.length - 64) + plainHint
    )
    const tilde = "a~b" + "x".repeat(200)
    const truncated = truncateMarkdown(tilde, 140, "\n... (truncated)")
    expect(truncated.startsWith("a~b")).toBe(true)
    expect(truncated).not.toContain("a~~~b")
  })

  it("squashes long tilde fences and closes an unmatched tilde fence", () => {
    const text = "~".repeat(100) + "\n" + "x".repeat(100)
    expect(truncateMarkdown(text, 140, hint)).toBe("~~~\n~~~\nHINT")
  })

  it("closes only fences that are still open after scanning the cut", () => {
    const closed = "```\ncode\n```\nafter" + "x".repeat(200)
    const closedOut = truncateMarkdown(closed, 140, hint)
    expect(closedOut).toBe(cutFor(closed, 140) + hint)

    const shorter = "````\ncode\n```\nafter" + "x".repeat(200)
    expect(truncateMarkdown(shorter, 140, hint)).toBe(
      cutFor(shorter, 140).replace(/\n$/, "") + "\n````\n" + hint
    )

    const mismatched = "```js\ncode\n~~~\nafter" + "x".repeat(200)
    expect(truncateMarkdown(mismatched, 140, hint)).toBe(
      cutFor(mismatched, 140).replace(/\n$/, "") + "\n```\n" + hint
    )

    const trailing = "```\ncode\n``` trailing\nafter" + "x".repeat(200)
    expect(truncateMarkdown(trailing, 140, hint)).toBe(
      cutFor(trailing, 140).replace(/\n$/, "") + "\n```\n" + hint
    )

    const spacedCloser = "  ```\ncode\n  ```   \nafter" + "x".repeat(200)
    expect(truncateMarkdown(spacedCloser, 140, hint)).toBe(
      cutFor(spacedCloser, 140) + hint
    )

    const tooIndented = "```\ncode\n    ```\nafter" + "x".repeat(200)
    expect(truncateMarkdown(tooIndented, 140, hint)).toBe(
      cutFor(tooIndented, 140).replace(/\n$/, "") + "\n```\n" + hint
    )
  })

  it("ignores invalid backtick info strings and accepts tilde info strings with backticks", () => {
    const invalid = "``` foo`bar\n" + "x".repeat(200)
    expect(truncateMarkdown(invalid, 140, hint)).toBe(
      cutFor(invalid, 140) + hint
    )
    const tildeInfo = "~~~ foo`bar\n" + "x".repeat(200)
    expect(truncateMarkdown(tildeInfo, 140, hint)).toBe(
      cutFor(tildeInfo, 140).replace(/\n$/, "") + "\n~~~\n" + hint
    )
  })
})
