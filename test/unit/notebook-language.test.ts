import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { formatCellMarkdownDetailed } from "../../src/format/markdown.js"
import { formatNotebookAsMarkdown } from "../../src/format/notebook/index.js"
import {
  makeExportImpl,
  makeNotebookFileService,
  makePathService,
  makePermissionService,
  makeReadImpl
} from "../../src/services/index.js"
import type { ToolContext } from "../../src/tool.js"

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

const writeNotebook = (
  directory: string,
  metadata: Record<string, unknown>
): string => {
  const file = path.join(directory, "n.ipynb")
  fs.writeFileSync(
    file,
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata,
      cells: [
        {
          cell_type: "code",
          execution_count: null,
          metadata: {},
          outputs: [],
          source: "value <- 1"
        }
      ]
    })
  )
  return file
}

const readRendered = async (file: string, directory: string): Promise<string> => {
  const read = makeReadImpl(
    makePathService({ directory, worktree: directory, platform: process.platform }),
    makeNotebookFileService()
  )
  const result = await Effect.runPromise(read.readCell(file, 0))
  return result.rendered
}

const exportRendered = async (file: string, directory: string): Promise<string> => {
  const pathSvc = makePathService({
    directory,
    worktree: directory,
    platform: process.platform
  })
  const service = makeExportImpl(
    pathSvc,
    makeNotebookFileService(),
    makePermissionService(context(directory))
  )
  const result = await Effect.runPromise(
    service.export(file, {
      format: "markdown",
      includeOutputs: false,
      includeErrors: true,
      outputPath: undefined,
      maxExportChars: 60_000
    })
  )
  return result.rendered
}

describe("notebook code fence language", () => {
  it("defaults cell markdown fences to python", async () => {
    const formatted = await formatCellMarkdownDetailed(
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" },
      0
    )
    expect(formatted.rendered).toContain("```python")
    const exported = formatNotebookAsMarkdown({
      cells: [{ cell_type: "code", source: "x = 1" }]
    })
    expect(exported).toContain("```python")
  })

  it("uses the explicit fence language and sanitizes unsafe values", async () => {
    const formatted = await formatCellMarkdownDetailed(
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x <- 1" },
      0,
      { language: "R" }
    )
    expect(formatted.rendered).toContain("```R")
    expect(formatted.rendered).not.toContain("```python")
    const unsafe = await formatCellMarkdownDetailed(
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" },
      0,
      { language: "python\n```evil" }
    )
    expect(unsafe.rendered).toContain("```python-evil")
    expect(unsafe.rendered).not.toContain("```evil")
    const invalid = await formatCellMarkdownDetailed(
      { cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "x = 1" },
      0,
      { language: "```\n\t" }
    )
    expect(invalid.rendered).toContain("```python")
  })

  it("threads language_info and kernelspec language through read markdown", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-language-read-"))
    try {
      const rFile = writeNotebook(dir, { language_info: { name: "R" } })
      const rRead = await readRendered(rFile, dir)
      expect(rRead).toContain("```R")
      expect(rRead).not.toContain("```python")

      const juliaFile = writeNotebook(dir, {
        kernelspec: { name: "julia-1.10", display_name: "Julia", language: "julia" }
      })
      const juliaRead = await readRendered(juliaFile, dir)
      expect(juliaRead).toContain("```julia")
      expect(juliaRead).not.toContain("```python")

      const sqlFile = writeNotebook(dir, {
        kernelspec: { name: "sql", display_name: "SQL", language: "sql" }
      })
      const sqlRead = await readRendered(sqlFile, dir)
      expect(sqlRead).toContain("```sql")

      const pythonFile = writeNotebook(dir, {})
      const pythonRead = await readRendered(pythonFile, dir)
      expect(pythonRead).toContain("```python")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("threads notebook language through markdown export", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-language-export-"))
    try {
      const rFile = writeNotebook(dir, { language_info: { name: "R" } })
      const rExport = await exportRendered(rFile, dir)
      expect(rExport).toContain("```R")
      expect(rExport).not.toContain("```python")

      const juliaFile = writeNotebook(dir, { language_info: { name: "julia" } })
      const juliaExport = await exportRendered(juliaFile, dir)
      expect(juliaExport).toContain("```julia")
      expect(juliaExport).not.toContain("```python")

      const sqlFile = writeNotebook(dir, {
        kernelspec: { name: "sql", display_name: "SQL", language: "sql" }
      })
      const sqlExport = await exportRendered(sqlFile, dir)
      expect(sqlExport).toContain("```sql")

      const pythonFile = writeNotebook(dir, { language_info: { name: "python" } })
      const pythonExport = await exportRendered(pythonFile, dir)
      expect(pythonExport).toContain("```python")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
