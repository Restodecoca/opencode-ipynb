import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { loadNotebookDocument } from "../../src/load-document.js"
import { parsePluginOptions } from "../../src/plugin-options.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { symlinkAvailable } from "../helpers.js"

const originalPython = process.env.OPENCODE_IPYNB_PYTHON
beforeEach(() => {
  delete process.env.OPENCODE_IPYNB_PYTHON
})
afterEach(() => {
  if (originalPython === undefined) delete process.env.OPENCODE_IPYNB_PYTHON
  else process.env.OPENCODE_IPYNB_PYTHON = originalPython
})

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
      expect(authorizedPath).toBe(fs.realpathSync.native(file))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps legacy index cell URIs in document output even when cells have ids", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-cellid-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...notebook,
        cells: [{ ...notebook.cells[0], id: "cell id" }]
      })
    )
    try {
      const doc = await loadNotebookDocument(context(dir, {}), file)
      const notebookUri = pathToFileURL(fs.realpathSync.native(file)).href
      expect("id" in (doc.cells[0] ?? {})).toBe(false)
      expect(doc.cells[0]?.uri).toBe(`${notebookUri}#cell=0`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "win32" && !symlinkAvailable)("returns the canonical notebook path for an alias", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-alias-"))
    const file = path.join(dir, process.platform === "win32" ? "Real.ipynb" : "real.ipynb")
    const alias = path.join(dir, "alias.ipynb")
    const input = process.platform === "win32" ? file.toLowerCase() : alias
    fs.writeFileSync(file, JSON.stringify(notebook))
    if (process.platform !== "win32") {
      fs.symlinkSync(file, alias)
    }
    try {
      const doc = await loadNotebookDocument(context(dir, {}), input)
      expect(doc.filePath).toBe(fs.realpathSync.native(file))
      expect(doc.notebookUri).toBe(pathToFileURL(fs.realpathSync.native(file)).href)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("reports an invalid interpreter to the warning sink and still loads", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-warn-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify(notebook))
    const sink = makeWarningSink()
    try {
      const doc = await loadNotebookDocument(
        {
          ...context(dir, { pythonPath: path.join(dir, "missing-python") }),
          warningSink: sink
        },
        file
      )
      expect(doc.pythonPath).toBeUndefined()
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.source).toBe("python-probe")
      expect(warnings[0]?.detail).toContain("missing-python")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("forwards the warning sink to the notebook file service", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-loaddoc-sink-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, JSON.stringify(notebook))
    const sink = makeWarningSink()
    const realDir = fs.realpathSync.native(dir)
    const original = fs.promises.realpath
    const spy = spyOn(fs.promises, "realpath").mockImplementation(((
      target: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (path.resolve(String(target)) === path.resolve(realDir)) {
        return Promise.reject(
          Object.assign(new Error("worktree realpath denied"), { code: "EACCES" })
        )
      }
      return (original as unknown as (...args: unknown[]) => Promise<string>)(
        target,
        ...rest
      )
    }) as unknown as typeof fs.promises.realpath)
    try {
      const doc = await loadNotebookDocument(
        { ...context(realDir, {}), warningSink: sink },
        file
      )
      expect(doc.text).toContain("x = 1")
      const warnings = sink.drain()
      expect(warnings.some((warning) => warning.source === "path-resolution")).toBe(true)
    } finally {
      spy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
