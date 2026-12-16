import { describe, expect, it } from "bun:test"
import plugin, {
  buildNotebookDocument,
  buildNotebookDocumentOpenParams,
  buildNotebookVirtualDocument,
  defaultNotebookCellUri,
  diffNotebookDocuments,
  makePositionMapper,
  NotebookRpc,
  sanitizeNotebookText
} from "../../src/index.js"

describe("public API entrypoint", () => {
  it("exports the plugin default and the documented helpers", () => {
    expect(plugin).toBeDefined()
    expect(typeof buildNotebookVirtualDocument).toBe("function")
    expect(typeof buildNotebookDocument).toBe("function")
    expect(typeof buildNotebookDocumentOpenParams).toBe("function")
    expect(typeof defaultNotebookCellUri).toBe("function")
    expect(typeof diffNotebookDocuments).toBe("function")
    expect(typeof makePositionMapper).toBe("function")
    expect(typeof sanitizeNotebookText).toBe("function")
    expect(NotebookRpc).toBeDefined()
  })
})
