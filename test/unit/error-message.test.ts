import { describe, expect, it } from "bun:test"
import {
  CellIndexOutOfBoundsError,
  errorToMessage,
  isNotebookError,
  NotebookExecutionError,
  NotebookNotFoundError,
  NotebookNotImplementedError,
  NotebookParseError,
  NotebookValidationError,
  NotebookWriteError,
  PathOutsideWorktreeError,
  PermissionDeniedError,
  PythonRunnerError
} from "../../src/domain/errors.js"

describe("errorToMessage > NotebookValidation", () => {
  it("includes a compact preview of the issues", () => {
    const message = errorToMessage(
      new NotebookValidationError({
        message: "bad notebook",
        filePath: "/tmp/n.ipynb",
        issues: ["a", "b", "c", "d"]
      })
    )
    expect(message).toContain("4 issue(s)")
    expect(message).toContain("a; b; c")
    expect(message).toContain("+1 more")
  })

  it("omits the preview separator when there are no issues", () => {
    const message = errorToMessage(
      new NotebookValidationError({
        message: "bad notebook",
        filePath: "/tmp/n.ipynb",
        issues: []
      })
    )
    expect(message).toContain("0 issue(s)")
    expect(message).not.toContain(": )")
  })
})

describe("errorToMessage > all tagged errors", () => {
  it("formats each NotebookError variant", () => {
    expect(
      errorToMessage(
        new NotebookNotFoundError({ message: "missing", filePath: "/a.ipynb" })
      )
    ).toBe("Notebook not found: /a.ipynb (missing)")
    expect(
      errorToMessage(
        new NotebookParseError({ message: "bad json", filePath: "/b.ipynb" })
      )
    ).toBe("Failed to parse notebook /b.ipynb: bad json")
    expect(
      errorToMessage(
        new CellIndexOutOfBoundsError({
          message: "out of range",
          filePath: "/c.ipynb",
          cellIndex: 4,
          total: 0
        })
      )
    ).toBe("Cell index 4 is out of bounds (0..0) in /c.ipynb")
    expect(
      errorToMessage(
        new NotebookWriteError({ message: "disk full", filePath: "/d.ipynb" })
      )
    ).toBe("Failed to write notebook /d.ipynb: disk full")
    expect(
      errorToMessage(
        new NotebookExecutionError({
          message: "NameError: boom",
          filePath: "/e.ipynb",
          cellIndex: 2
        })
      )
    ).toBe("Execution failed in /e.ipynb at cell 2: NameError: boom")
    expect(
      errorToMessage(new PythonRunnerError({ message: "failed", detail: "stderr" }))
    ).toBe("Python runner error: failed (stderr)")
    expect(
      errorToMessage(
        new PermissionDeniedError({ message: "no", action: "shell" })
      )
    ).toBe('Permission denied for action "shell": no')
    expect(
      errorToMessage(
        new PathOutsideWorktreeError({
          message: "symlink",
          filePath: "/outside",
          worktree: "/work"
        })
      )
    ).toBe("Path /outside is outside worktree /work: symlink")
    expect(
      errorToMessage(
        new NotebookNotImplementedError({ message: "missing", feature: "warm" })
      )
    ).toBe("Not implemented yet: warm (missing)")
  })

  it("falls back for plain errors and arbitrary values", () => {
    expect(errorToMessage(new Error("plain"))).toBe("plain")
    expect(errorToMessage(42)).toBe("42")
    expect(isNotebookError(null)).toBe(false)
    expect(isNotebookError("error")).toBe(false)
    expect(isNotebookError({ _tag: 4 })).toBe(false)
  })
})
