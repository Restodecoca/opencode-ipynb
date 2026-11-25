import { describe, expect, it } from "bun:test"
import plugin, {
  buildNotebookVirtualDocument,
  makePositionMapper,
  NotebookRpc,
  sanitizeNotebookText
} from "../../src/index.js"

describe("public API entrypoint", () => {
  it("exports the plugin default and the documented helpers", () => {
    expect(plugin).toBeDefined()
    expect(typeof buildNotebookVirtualDocument).toBe("function")
    expect(typeof makePositionMapper).toBe("function")
    expect(typeof sanitizeNotebookText).toBe("function")
    expect(NotebookRpc).toBeDefined()
  })
})
