import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { serializeNotebookForWrite } from "../../src/services/notebook-file-serialize.js"
import { buildNotebook } from "../../src/format/notebook-build.js"
import { DEFAULT_NOTEBOOK_FORMAT } from "../../src/utils/json.js"

describe("serializeNotebookForWrite", () => {
  it("rejects values that change when serialized", async () => {
    const built = buildNotebook({ cells: [] })
    const metadata = built.notebook.metadata as Record<string, unknown>
    metadata.value = Number.POSITIVE_INFINITY
    const exit = await Effect.runPromiseExit(
      serializeNotebookForWrite(
        built.notebook,
        "/tmp/notebook.ipynb",
        DEFAULT_NOTEBOOK_FORMAT,
        undefined
      )
    )
    expect(exit._tag).toBe("Failure")
  })

  it("serializes a plain notebook with fallback mode", async () => {
    const built = buildNotebook({ cells: [] })
    const rewrite = await Effect.runPromise(
      serializeNotebookForWrite(
        built.notebook,
        "/tmp/notebook.ipynb",
        DEFAULT_NOTEBOOK_FORMAT,
        undefined
      )
    )
    expect(rewrite.mode).toBe("fallback")
    expect(JSON.parse(rewrite.text)).toMatchObject({ nbformat: 4 })
  })
})
