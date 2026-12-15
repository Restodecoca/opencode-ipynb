import { describe, expect, it } from "bun:test"
import { helperStderrWarnings, helperWarningForLine } from "../../src/utils/helper-warnings.js"

describe("helper stderr warnings", () => {
  it("parses helper warning lines and ignores ordinary stderr", () => {
    expect(helperWarningForLine("ordinary output")).toBeUndefined()
    const warning = helperWarningForLine("opencode-ipynb helper: running pip freeze: error")
    expect(warning?.source).toBe("python-probe")
    expect(warning?.detail).toBe("python helper: running pip freeze: error")
    expect(warning?.message).toContain("running pip freeze")
    expect(helperStderrWarnings("first\nopencode-ipynb helper: scope: boom\nlast")).toHaveLength(1)
  })
})
