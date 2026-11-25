import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { loadNotebookDocument } from "../../src/load-document.js"
import { parsePluginOptions } from "../../src/plugin-options.js"

const notebook = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: "x = 1"
    }
  ]
}

const context = (dir: string, options: unknown) => ({
  directory: dir,
  worktree: dir,
  options: parsePluginOptions(options)
})

describe("loadNotebookDocument pythonPath", () => {
  it("keeps a valid configured interpreter", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-ok-"))
    const file = path.join(dir, "n.ipynb")
    const python = path.join(dir, "fake-python")
    fs.writeFileSync(file, JSON.stringify(notebook))
    fs.writeFileSync(python, "")
    fs.chmodSync(python, 0o755)
    try {
      const doc = await loadNotebookDocument(
        context(dir, { pythonPath: python }),
        file
      )
      expect(doc.pythonPath).toBe(python)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("omits an invalid interpreter instead of failing the document", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-bad-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify(notebook))
    try {
      const doc = await loadNotebookDocument(
        context(dir, { pythonPath: path.join(dir, "missing-python") }),
        file
      )
      expect(doc.pythonPath).toBeUndefined()
      expect(doc.text).toContain("x = 1")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("authorizes the canonical path before reading notebook bytes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-gate-"))
    const file = path.join(dir, "broken.ipynb")
    fs.writeFileSync(file, "{not json")
    const denial = new Error("canonical read denied")
    let authorizedPath: string | undefined
    try {
      let caught: unknown
      try {
        await loadNotebookDocument(
          {
            ...context(dir, {}),
            assertReadPermission: async (canonicalPath) => {
              authorizedPath = canonicalPath
              throw denial
            }
          },
          file
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBe(denial)
      expect(authorizedPath).toBe(fs.realpathSync(file))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns the canonical notebook path for an alias", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-alias-"))
    const file = path.join(dir, process.platform === "win32" ? "Real.ipynb" : "real.ipynb")
    const alias = path.join(dir, "alias.ipynb")
    const input = process.platform === "win32" ? file.toLowerCase() : alias
    fs.writeFileSync(file, JSON.stringify(notebook))
    if (process.platform !== "win32") {
      try {
        fs.symlinkSync(file, alias)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") {
          fs.rmSync(dir, { recursive: true, force: true })
          return
        }
        throw error
      }
    }
    try {
      const doc = await loadNotebookDocument(context(dir, {}), input)
      expect(doc.filePath).toBe(fs.realpathSync(file))
      expect(doc.notebookUri).toBe(pathToFileURL(fs.realpathSync(file)).href)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
