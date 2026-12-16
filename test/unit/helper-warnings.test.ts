import { describe, expect, it } from "bun:test"
import { helperStderrWarnings, helperWarningForLine } from "../../src/utils/helper-warnings.js"
import { splitStderrChunk } from "../../src/services/kernel/kernel-process.js"

describe("helper stderr warnings", () => {
  it("parses helper warning lines and ignores ordinary stderr", () => {
    expect(helperWarningForLine("ordinary output")).toBeUndefined()
    const warning = helperWarningForLine("opencode-ipynb helper: running pip freeze: error")
    expect(warning?.source).toBe("python-probe")
    expect(warning?.detail).toBe("python helper: running pip freeze: error")
    expect(warning?.message).toContain("running pip freeze")
    expect(helperStderrWarnings("first\nopencode-ipynb helper: scope: boom\nlast")).toHaveLength(1)
  })

  it("buffers partial stderr chunks until a full line arrives", () => {
    const first = splitStderrChunk("", "opencode-ipynb helper: split ")
    expect(first.lines).toEqual([])
    expect(first.partial).toBe("opencode-ipynb helper: split ")
    const second = splitStderrChunk(first.partial, "warning\nnext\npart")
    expect(second.lines).toEqual(["opencode-ipynb helper: split warning", "next"])
    expect(second.partial).toBe("part")
    const crlf = splitStderrChunk("line\r", "\nnext\r\n")
    expect(crlf.lines).toEqual(["line", "next"])
    expect(crlf.partial).toBe("")
  })

  it("bounds partial stderr lines without a newline", () => {
    const first = splitStderrChunk("", "x".repeat(20), 8)
    expect(first.partial.length).toBeLessThanOrEqual(8)
    expect(first.lines.length).toBeGreaterThan(0)
    expect(first.lines.every((line) => line.length <= 8)).toBe(true)
    const second = splitStderrChunk(first.partial, "y".repeat(20), 8)
    expect(second.partial.length).toBeLessThanOrEqual(8)
    expect(second.lines.every((line) => line.length <= 8)).toBe(true)
  })

  it("keeps surrogate pairs intact when a line exceeds the rank limit", () => {
    const prefix = "a".repeat(7999)
    const withNewline = splitStderrChunk("", `${prefix}\u{1F600}\n`)
    expect(withNewline.lines).toEqual([prefix])
    const withoutNewline = splitStderrChunk("", `${prefix}\u{1F600}b`)
    expect(withoutNewline.lines).toEqual([prefix])
    expect(withoutNewline.partial).toBe("\u{1F600}b")
    const wellFormed = (value: string): boolean => {
      for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = value.charCodeAt(index + 1)
          if (!(next >= 0xdc00 && next <= 0xdfff)) return false
          index += 1
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return false
        }
      }
      return true
    }
    const tiny = splitStderrChunk("", "a\u{1F600}b\n", 2)
    for (const line of tiny.lines) {
      expect(wellFormed(line)).toBe(true)
    }
    expect(wellFormed(tiny.partial)).toBe(true)
    const acrossFirst = splitStderrChunk("", "aaaaaaa\uD83D", 8)
    expect(acrossFirst.lines).toEqual([])
    expect(acrossFirst.partial).toBe("aaaaaaa\uD83D")
    const acrossSecond = splitStderrChunk(acrossFirst.partial, "\uDE00zz", 8)
    expect(acrossSecond.lines).toEqual(["aaaaaaa"])
    expect(acrossSecond.partial).toBe("\u{1F600}zz")
    for (const line of acrossSecond.lines) expect(wellFormed(line)).toBe(true)
    expect(wellFormed(acrossSecond.partial)).toBe(true)
  })

  it("honors tiny maxPartial limits", () => {
    const split = splitStderrChunk("", "xxxxx", 1)
    expect(split.lines).toEqual(["x", "x", "x", "x"])
    expect(split.partial).toBe("x")
    const zero = splitStderrChunk("", "xx", 0)
    expect(zero.lines).toEqual(["x"])
    expect(zero.partial).toBe("x")
    const emoji = splitStderrChunk("", "\u{1F600}b", 1)
    expect(emoji.lines).toEqual(["\u{1F600}"])
    expect(emoji.partial).toBe("b")
  })
})
