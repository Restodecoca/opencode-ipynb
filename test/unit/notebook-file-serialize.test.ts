import { describe, expect, it } from "bun:test"
import { Cause, Effect } from "effect"
import { serializeNotebookForWrite } from "../../src/services/notebook-file/notebook-file-serialize.js"
import { buildNotebook } from "../../src/format/notebook/build.js"
import { NotebookValidationError } from "../../src/domain/errors.js"
import { DEFAULT_NOTEBOOK_FORMAT } from "../../src/utils/json.js"
import type { NotebookRaw } from "../../src/domain/notebook.js"

const existing = `{
 "cells": [
  {
   "cell_type": "markdown",
   "metadata": { "big": 12345678901234567890, "exp": 1e400, "negzero": -0, "float": 1.0 },
   "source": ["# A"]
  }
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 5
}
`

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

  it("patches an existing notebook without fallback mode or literal loss", async () => {
    const notebook = JSON.parse(existing) as {
      cells: Array<{ source: string[] }>
    }
    notebook.cells[0]!.source = ["# B"]
    const rewrite = await Effect.runPromise(
      serializeNotebookForWrite(
        notebook as unknown as NotebookRaw,
        "/tmp/notebook.ipynb",
        DEFAULT_NOTEBOOK_FORMAT,
        existing
      )
    )
    expect(rewrite.mode).toBe("patched")
    expect(rewrite.text).toContain("12345678901234567890")
    expect(rewrite.text).toContain('"exp": 1e400')
    expect(rewrite.text).toContain('"negzero": -0')
    expect(rewrite.text).toContain('"float": 1.0')
    expect(rewrite.text).toContain('"# B"')
  })

  it("returns a validation error for an unsafe existing notebook patch", async () => {
    const notebook = JSON.parse(existing) as {
      cells: Array<{ source: string[] }>
      metadata: Record<string, unknown>
    }
    notebook.metadata["bad"] = Number.POSITIVE_INFINITY
    const exit = await Effect.runPromiseExit(
      serializeNotebookForWrite(
        notebook as unknown as NotebookRaw,
        "/tmp/notebook.ipynb",
        DEFAULT_NOTEBOOK_FORMAT,
        existing
      )
    )
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const error = Cause.findErrorOption(exit.cause)
      const value = error._tag === "Some" ? error.value : undefined
      expect(value).toBeInstanceOf(NotebookValidationError)
      expect((value as { message?: string }).message ?? "").toContain(
        "cannot be serialized"
      )
    }
  })

  it("returns a validation error for malformed existing JSON instead of rewriting", async () => {
    const notebook = JSON.parse(existing) as unknown as NotebookRaw
    const exit = await Effect.runPromiseExit(
      serializeNotebookForWrite(
        notebook,
        "/tmp/notebook.ipynb",
        DEFAULT_NOTEBOOK_FORMAT,
        "{ not json"
      )
    )
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const error = Cause.findErrorOption(exit.cause)
      const value = error._tag === "Some" ? error.value : undefined
      expect(value).toBeInstanceOf(NotebookValidationError)
      expect((value as { message?: string }).message ?? "").toContain(
        "not valid JSON"
      )
    }
  })
})
