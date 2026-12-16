import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ToolContext } from "../../src/tool.js"
import { makeCleanImpl } from "../../src/services/NotebookCleanService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"

const context = (directory: string): ToolContext =>
  ({
    sessionID: "test",
    messageID: "test",
    agent: "test",
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {}
  }) as unknown as ToolContext

describe("NotebookCleanService > output data safety", () => {
  it("strips uppercase image MIME types and preserves an own __proto__ key", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-audit-clean-"))
    const filePath = path.join(directory, "notebook.ipynb")
    const notebook = JSON.parse(`{
      "nbformat": 4,
      "nbformat_minor": 5,
      "metadata": {},
      "cells": [{
        "cell_type": "code",
        "execution_count": null,
        "metadata": {},
        "outputs": [{
          "output_type": "display_data",
          "metadata": {},
          "data": {
            "IMAGE/PNG": "${"A".repeat(400)}",
            "IMAGE/JPEG": "${"B".repeat(400)}",
            "__proto__": {"keep": true}
          }
        }],
        "source": "display()"
      }]
    }`) as unknown
    fs.writeFileSync(filePath, JSON.stringify(notebook))
    try {
      const pathSvc = makePathService({ directory, worktree: directory, platform: process.platform })
      const clean = makeCleanImpl(
        pathSvc,
        makeNotebookFileService(),
        makePermissionService(context(directory))
      )
      const result = await Effect.runPromise(
        clean.clean(filePath, {
          clearOutputs: false,
          clearExecutionCount: false,
          stripWidgetState: false,
          stripLargeImages: true,
          normalizeSource: false,
          largeImageThresholdBytes: 100
        })
      )
      const cell = result.notebook.cells[0]
      if (cell?.cell_type !== "code") throw new Error("expected code cell")
      const data = cell.outputs[0]?.["data"] as Record<string, unknown>
      expect(result.removedImages).toBe(2)
      expect(Object.prototype.hasOwnProperty.call(data, "__proto__")).toBe(true)
      expect(data["__proto__"]).toEqual({ keep: true })
      expect(data["IMAGE/PNG"]).toBeUndefined()
      expect(({} as { keep?: unknown }).keep).toBeUndefined()
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
