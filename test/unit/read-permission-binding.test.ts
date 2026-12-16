import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ipynbEditTool } from "../../src/tools/edit.js"
import { ipynbCellDeleteTool } from "../../src/tools/cell_delete.js"
import { ipynbReadTool } from "../../src/tools/read.js"
import { ipynbOutputsTool } from "../../src/tools/outputs.js"
import { ipynbRunTool } from "../../src/tools/run.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import type { ToolContext } from "../../src/tool.js"
import { symlinkAvailable } from "../helpers.js"

const SECRET = "AWS_SECRET_ACCESS_KEY_BINDING_SUPERSECRET_999"
const brokenNotebook = `{ "cells": [ ${SECRET} `
const makeNotebook = (source: string): string =>
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" }
    },
    cells: [
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source
      }
    ]
  })

const outputOf = (result: unknown): string => {
  const record = result as { output?: string; content?: string }
  return record.output ?? record.content ?? ""
}

const context = (
  dir: string,
  asks: Array<{ permission: string; patterns: string[] }>,
  onAsk?: (permission: string) => void
): ToolContext =>
  ({
    sessionID: "t",
    messageID: "t",
    agent: "t",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async (request: { permission: string; patterns: string[] }) => {
      asks.push(request)
      onAsk?.(request.permission)
    }
  }) as unknown as ToolContext

describe("read permission is bound to the approved canonical file", () => {
  it("does not emit a permission-alias warning for a missing notebook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-read-missing-"))
    const warnings = makeWarningSink()
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      const result = await ipynbReadTool.execute(
        {
          filePath: path.join(dir, "missing.ipynb"),
          cellIndex: 0,
          includeOutputs: false,
          includeErrors: true,
          includeMetadata: false,
          includeImages: false,
          maxSourceChars: 12_000
        },
        {
          ...context(dir, asks),
          warningSink: warnings
        } as ToolContext
      )
      expect(outputOf(result)).toContain("Notebook not found")
      expect(warnings.drain()).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects a same-path replacement after the read was approved", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-inode-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, makeNotebook("a = 1"))
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      const replaced = await ipynbReadTool.execute(
        {
          filePath: file,
          cellIndex: 0,
          includeOutputs: false,
          includeErrors: true,
          includeMetadata: false,
          includeImages: false,
          maxSourceChars: 12_000
        },
        context(dir, asks, (permission) => {
          if (permission !== "read") return
          const next = path.join(dir, "next.ipynb")
          fs.writeFileSync(next, makeNotebook("b = 2"))
          fs.renameSync(next, file)
        })
      )
      const rendered = outputOf(replaced)
      expect(rendered).toContain("changed after the read was approved")
      expect(rendered).not.toContain("b = 2")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || !symlinkAvailable)(
    "rejects replacing the approved canonical path with a symlink during the prompt",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-canon-symlink-"))
      const approved = path.join(dir, "approved.ipynb")
      const secret = path.join(dir, "secret.ipynb")
      fs.writeFileSync(approved, makeNotebook("approved = 1"))
      fs.writeFileSync(secret, makeNotebook(SECRET))
      const asks: Array<{ permission: string; patterns: string[] }> = []
      try {
        const result = await ipynbReadTool.execute(
          {
            filePath: approved,
            cellIndex: 0,
            includeOutputs: false,
            includeErrors: true,
            includeMetadata: false,
            includeImages: false,
            maxSourceChars: 12_000
          },
          context(dir, asks, (permission) => {
            if (permission !== "read") return
            fs.rmSync(approved)
            fs.symlinkSync(secret, approved)
          })
        )
        const rendered = outputOf(result)
        expect(rendered).toContain("changed after the read was approved")
        expect(rendered).not.toContain(SECRET)
        expect(rendered).not.toContain("SECRET")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32" || !symlinkAvailable)(
    "rejects a pinned write when the approved path becomes a symlink during the read prompt",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-pinned-"))
      const approved = path.join(dir, "approved.ipynb")
      const secret = path.join(dir, "secret.ipynb")
      fs.writeFileSync(approved, makeNotebook("approved = 1"))
      const secretText = makeNotebook("SECRET_DELETE_PREVIEW_XYZ")
      fs.writeFileSync(secret, secretText)
      const asks: Array<{ permission: string; patterns: string[] }> = []
      try {
        const result = await ipynbCellDeleteTool.execute(
          { filePath: approved, cellIndex: 0 },
          context(dir, asks, (permission) => {
            if (permission !== "read") return
            fs.rmSync(approved)
            fs.symlinkSync(secret, approved)
          })
        )
        const rendered = outputOf(result)
        expect(rendered).toContain("changed after the read was approved")
        expect(JSON.stringify(result)).not.toContain("SECRET_DELETE_PREVIEW_XYZ")
        expect(fs.readFileSync(secret, "utf8")).toBe(secretText)
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32" || !symlinkAvailable)(
    "edits the approved target even if the alias is swapped during the prompt",
    async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-"))
    const real = path.join(dir, "a.ipynb")
    const other = path.join(dir, "b.ipynb")
    const alias = path.join(dir, "link.ipynb")
    fs.writeFileSync(real, makeNotebook("a = 1"))
    fs.writeFileSync(other, brokenNotebook)
    if (process.platform !== "win32") {
      fs.symlinkSync(real, alias)
    }
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      const result = await ipynbEditTool.execute(
        { filePath: alias, cellIndex: 0, source: "# approved", clearOutputs: "never" },
        context(dir, asks, (permission) => {
          if (permission === "read" && process.platform !== "win32") {
            fs.rmSync(alias)
            fs.symlinkSync(other, alias)
          }
        })
      )
      expect(outputOf(result)).toContain("Edited cell")
      expect(asks[0]?.permission).toBe("read")
      expect(fs.readFileSync(real, "utf8")).toContain("# approved")
      expect(fs.readFileSync(other, "utf8")).toBe(brokenNotebook)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    }
  )
})

describe("downstream permission patterns keep the approved alias", () => {
  it.skipIf(process.platform === "win32" || !symlinkAvailable)(
    "denies an edit rule written against the alias",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-alias-"))
      const real = path.join(dir, "a.ipynb")
      const alias = path.join(dir, "link.ipynb")
      fs.writeFileSync(real, makeNotebook("a = 1"))
      fs.symlinkSync(real, alias)
      const asks: Array<{ permission: string; patterns: string[] }> = []
      try {
        let surfaced = ""
        try {
          surfaced = outputOf(
            await ipynbEditTool.execute(
              {
                filePath: alias,
                cellIndex: 0,
                source: "# denied",
                clearOutputs: "never"
              },
              context(dir, asks, (permission) => {
                if (permission === "edit") {
                  const patterns = asks[asks.length - 1]?.patterns ?? []
                  if (patterns.includes(alias)) {
                    throw new Error("edit denied for the alias")
                  }
                }
              })
            )
          )
        } catch (error) {
          surfaced = error instanceof Error ? error.message : String(error)
        }
        const edit = asks.find((ask) => ask.permission === "edit")
        expect(edit?.patterns).toContain(alias)
        expect(surfaced).toContain("edit denied for the alias")
        expect(fs.readFileSync(real, "utf8")).not.toContain("# denied")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32" || !symlinkAvailable)(
    "denies a relative edit rule written against the relative alias",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-rel-"))
      const real = path.join(dir, "a.ipynb")
      const alias = path.join(dir, "link.ipynb")
      fs.writeFileSync(real, makeNotebook("a = 1"))
      fs.symlinkSync(real, alias)
      const asks: Array<{ permission: string; patterns: string[] }> = []
      try {
        let surfaced = ""
        try {
          surfaced = outputOf(
            await ipynbEditTool.execute(
              {
                filePath: "link.ipynb",
                cellIndex: 0,
                source: "# denied",
                clearOutputs: "never"
              },
              context(dir, asks, (permission) => {
                if (permission === "edit") {
                  const patterns = asks[asks.length - 1]?.patterns ?? []
                  if (patterns.includes("link.ipynb")) {
                    throw new Error("edit denied for the relative alias")
                  }
                }
              })
            )
          )
        } catch (error) {
          surfaced = error instanceof Error ? error.message : String(error)
        }
        const edit = asks.find((ask) => ask.permission === "edit")
        expect(edit?.patterns).toContain("link.ipynb")
        expect(surfaced).toContain("edit denied for the relative alias")
        expect(fs.readFileSync(real, "utf8")).not.toContain("# denied")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === "win32" || !symlinkAvailable)(
    "keeps absolute and normalized relative alias spellings",
    async () => {
      const cases: Array<{
        input: (dir: string, alias: string) => string
        forbidden: (dir: string, alias: string) => string
      }> = [
        {
          input: () => "link.ipynb",
          forbidden: (_dir, alias) => alias
        },
        { input: () => "./link.ipynb", forbidden: () => "link.ipynb" },
        { input: (_dir, alias) => alias, forbidden: () => "link.ipynb" }
      ]
      for (const entry of cases) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-bind-norm-"))
        const real = path.join(dir, "a.ipynb")
        const alias = path.join(dir, "link.ipynb")
        fs.writeFileSync(real, makeNotebook("a = 1"))
        fs.symlinkSync(real, alias)
        const asks: Array<{ permission: string; patterns: string[] }> = []
        const forbidden = entry.forbidden(dir, alias)
        const inputPath = entry.input(dir, alias)
        try {
          let surfaced = ""
          try {
            surfaced = outputOf(
              await ipynbEditTool.execute(
                {
                  filePath: inputPath,
                  cellIndex: 0,
                  source: "# denied",
                  clearOutputs: "never"
                },
                context(dir, asks, (permission) => {
                  if (permission !== "edit") return
                  const patterns = asks[asks.length - 1]?.patterns ?? []
                  if (patterns.includes(forbidden)) {
                    throw new Error("edit denied for the alias spelling")
                  }
                })
              )
            )
          } catch (error) {
            surfaced = error instanceof Error ? error.message : String(error)
          }
          const edit = asks.find((ask) => ask.permission === "edit")
          expect(edit?.patterns, inputPath).toContain(forbidden)
          expect(surfaced).toContain("edit denied for the alias spelling")
          expect(fs.readFileSync(real, "utf8")).not.toContain("# denied")
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
    }
  )
})

describe("read gates protect every path that parses the notebook", () => {
  it("ipynb_run asks for read before parsing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-run-gate-"))
    const file = path.join(dir, "broken.ipynb")
    fs.writeFileSync(file, brokenNotebook)
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      let surfaced = ""
      try {
        surfaced = outputOf(
          await ipynbRunTool.execute(
            { filePath: file, mode: "all", save: false, maxOutputChars: 1_000 },
            context(dir, asks, (permission) => {
              if (permission === "read") throw new Error("read denied by policy")
            })
          )
        )
      } catch (error) {
        surfaced = error instanceof Error ? error.message : String(error)
      }
      expect(surfaced).not.toContain(SECRET)
      expect(asks[0]?.permission).toBe("read")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("ipynb_outputs clear_all asks for read before parsing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-clear-gate-"))
    const file = path.join(dir, "broken.ipynb")
    fs.writeFileSync(file, brokenNotebook)
    const asks: Array<{ permission: string; patterns: string[] }> = []
    try {
      let surfaced = ""
      try {
        surfaced = outputOf(
          await ipynbOutputsTool.execute(
            { filePath: file, operation: "clear_all", includeImages: false },
            context(dir, asks, (permission) => {
              if (permission === "read") throw new Error("read denied by policy")
            })
          )
        )
      } catch (error) {
        surfaced = error instanceof Error ? error.message : String(error)
      }
      expect(surfaced).not.toContain(SECRET)
      expect(asks[0]?.permission).toBe("read")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
