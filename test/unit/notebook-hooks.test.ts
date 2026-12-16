import { describe, expect, it } from "bun:test"
import {
  appendResultText,
  changedNotebook,
  changesCode
} from "../../src/notebook-hooks.js"

describe("notebook hooks", () => {
  it("detects changed notebooks by tool and metadata", () => {
    expect(changedNotebook("ipynb_read", {}, {})).toBe(false)
    expect(changedNotebook("ipynb_edit", {}, { error: true })).toBe(false)
    expect(changedNotebook("ipynb_edit", {}, { changed: false })).toBe(false)
    expect(changedNotebook("ipynb_edit", {}, { changed: true })).toBe(true)
    expect(changedNotebook("ipynb_cell_insert", {}, undefined)).toBe(true)
    expect(changedNotebook("ipynb_outputs", { operation: "list" }, {})).toBe(false)
    expect(
      changedNotebook(
        "ipynb_outputs",
        { operation: "clear_cell" },
        { removedOutputs: 0, removedExecutionCounts: 0 }
      )
    ).toBe(false)
    expect(
      changedNotebook(
        "ipynb_outputs",
        { operation: "clear_all" },
        { removedExecutionCounts: 2 }
      )
    ).toBe(true)
    expect(changedNotebook("ipynb_run", { save: false }, { executedCells: [0] })).toBe(false)
    expect(changedNotebook("ipynb_run", { save: true }, { executedCells: [] })).toBe(false)
    expect(changedNotebook("ipynb_run", { save: true }, { executedCells: [1] })).toBe(true)
    expect(changedNotebook("ipynb_run", { save: true }, {})).toBe(true)
    expect(changedNotebook("ipynb_clean", {}, { affectedCells: 0 })).toBe(false)
    expect(
      changedNotebook("ipynb_clean", {}, { removedWidgets: 1, removedImages: 2 })
    ).toBe(true)
    expect(
      changedNotebook("ipynb_cell_move", { fromIndex: 1, toIndex: 1 }, {})
    ).toBe(false)
    expect(
      changedNotebook("ipynb_cell_move", { fromIndex: 1, toIndex: 2 }, { toIndex: 3 })
    ).toBe(true)
    expect(
      changedNotebook("ipynb_cell_move", { fromIndex: 1, toIndex: 2 }, {})
    ).toBe(true)
  })

  it("reports code changes for code-cell operations only", () => {
    expect(changesCode("ipynb_edit", { cellType: "code" })).toBe(true)
    expect(changesCode("ipynb_edit", { cellType: "code", sourceChanged: true })).toBe(true)
    expect(changesCode("ipynb_edit", { cellType: "code", sourceChanged: false })).toBe(false)
    expect(changesCode("ipynb_edit", { cellType: "markdown", sourceChanged: true })).toBe(false)
    expect(changesCode("ipynb_cell_insert", { cellType: "markdown" })).toBe(false)
    expect(changesCode("ipynb_cell_delete", { deletedType: "code" })).toBe(true)
    expect(changesCode("ipynb_cell_move", { cellType: "code" })).toBe(true)
    expect(changesCode("ipynb_clean", { cellType: "code" })).toBe(false)
  })

  it("appends warning text to string, block-array, and empty results", () => {
    const fromString = { content: "body" }
    appendResultText(fromString, "warning")
    expect(fromString.content).toBe("body\n\nwarning")

    const fromBlocks = {
      content: [{ type: "text" as const, text: "body" }]
    }
    appendResultText(fromBlocks, "warning")
    expect(fromBlocks.content).toEqual([
      { type: "text", text: "body" },
      { type: "text", text: "\n\nwarning" }
    ])

    const fromEmpty: { content?: string } = {}
    appendResultText(fromEmpty, "warning")
    expect(fromEmpty.content).toBe("warning")
  })
})
