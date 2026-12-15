import { describe, expect, it } from "bun:test"
import { helperStderrWarnings, helperWarningForLine } from "../../src/utils/helper-warnings.js"
import { splitStderrChunk } from "../../src/services/kernel-process.js"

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
})
