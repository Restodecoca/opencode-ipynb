import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { ToolContext } from "../../src/tool.js"
import { makePathService } from "../../src/services/path/PathService.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { makePermissionService } from "../../src/services/PermissionService.js"
import { makeExportImpl, MAX_EXPORT_ATTACHMENT_CHARS, type ExportFormat } from "../../src/services/NotebookExportService.js"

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

const run = async <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> =>
  Effect.runPromise(effect as Effect.Effect<A, E, never>)

const exportCells = async (
  cells: ReadonlyArray<unknown>,
  format: ExportFormat,
  outputPath?: string
) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-audit-export-"))
  const filePath = path.join(directory, "notebook.ipynb")
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells
    })
  )
  try {
    const pathSvc = makePathService({ directory, worktree: directory, platform: process.platform })
    const service = makeExportImpl(
      pathSvc,
      makeNotebookFileService(),
      makePermissionService(context(directory))
    )
    const result = await run(
      service.export(filePath, {
        format,
        includeOutputs: false,
        includeErrors: true,
        outputPath,
        maxExportChars: 1_000_000
      })
    )
    return { result, directory, filePath }
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true })
    throw error
  }
}
describe("NotebookExportService > attachment expansion", () => {
  it("expands only image destinations outside code and leaves ordinary links alone", async () => {
    const source = [
      "![literal](attachment:literal.png)",
      "`![inline](attachment:inline.png)`",
      "```md",
      "![fenced](attachment:fenced.png)",
      "```",
      "- - ```md",
      "  ![nested-fenced](attachment:nested.png)",
      "  ```",
      "![real](<attachment:plot%20(1).png>)",
      '<img src="attachment:html.png">',
      '<image src="attachment:literal.png">',
      "[download](attachment:literal.png)"
    ].join("\n")
    const attachments = Object.fromEntries(
      ["literal.png", "inline.png", "fenced.png", "nested.png", "html.png", "plot (1).png"].map((name) => [
        name,
        { "image/png": "QUJD" }
      ])
    )

    let directory = ""
    try {
      const { result, directory: created } = await exportCells(
        [{ cell_type: "markdown", metadata: {}, source, attachments }],
        "markdown"
      )
      directory = created

      expect(result.rendered.match(/data:image\/png;base64,QUJD/g) ?? []).toHaveLength(4)
      expect(result.rendered).toContain("![literal](data:image/png;base64,QUJD)")
      expect(result.rendered).toContain("`![inline](attachment:inline.png)`")
      expect(result.rendered).toContain("![fenced](attachment:fenced.png)")
      expect(result.rendered).toContain("![nested-fenced](data:image/png;base64,QUJD)")
      expect(result.rendered).toContain("[download](attachment:literal.png)")
      expect(result.rendered).toContain("![real](data:image/png;base64,QUJD)")
      expect(result.rendered).toContain('<img src="data:image/png;base64,QUJD">')
      expect(result.rendered).toContain('<image src="attachment:literal.png">')
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > payload normalization", () => {
  it("accepts base64url and full data URIs", async () => {
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "markdown",
          metadata: {},
          source: "![a](attachment:a.png)\n![b](attachment:b.png)",
          attachments: {
            "a.png": { "image/png": "--8" },
            "b.png": { "image/png": "data:image/png;base64,QUJDRA==" }
          }
        }
      ],
      "markdown"
    )
    try {
      expect(result.rendered).toContain("data:image/png;base64,++8=")
      expect(result.rendered).toContain("data:image/png;base64,QUJDRA==")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > YAML controls", () => {
  it("escapes control characters in front matter", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-yaml-"))
    const file = path.join(dir, "n.ipynb")
    const out = path.join(dir, "out.md")
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "a\u0000b\u0080c\u0085d", name: "x", language: "python" }
        },
        cells: []
      })
    )
    try {
      const pathSvc = makePathService({ directory: dir, worktree: dir, platform: process.platform })
      const service = makeExportImpl(
        pathSvc,
        makeNotebookFileService(),
        makePermissionService(context(dir))
      )
      await run(
        service.export(file, {
          format: "markdown",
          includeOutputs: false,
          includeErrors: true,
          outputPath: out,
          maxExportChars: 60_000
        })
      )
      const text = fs.readFileSync(out, "utf8")
      expect(text).not.toContain("\u0000")
      expect(text).not.toContain("\u0080")
      expect(text).toContain("a\\x00b\\x80c\\Nd")
      expect(text).toContain('language: "python"')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > markdown cell line endings", () => {
  it("normalizes lone CR and CRLF to LF", async () => {
    const { result, directory } = await exportCells(
      [{ cell_type: "markdown", metadata: {}, source: "a\rb\r\nc\r" }],
      "markdown"
    )
    try {
      expect(result.rendered).toContain("a\nb\nc\n")
      expect(result.rendered).not.toContain("\r")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > markdown source preservation", () => {
  it("keeps leading indentation and code blocks in cell source", async () => {
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "markdown",
          metadata: {},
          source: "    ![x](attachment:x.png)\n\ntext\n"
        }
      ],
      "markdown"
    )
    try {
      expect(result.rendered).toContain("\n    ![x](attachment:x.png)")
      expect(result.rendered).not.toContain("\n![x](attachment:x.png)")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > attachment payload safety", () => {
  it("never interpolates a non-base64 payload into HTML or Markdown", async () => {
    const evilHtml = 'ZZ" onerror="globalThis.PWNED=1" data-x="'
    const evilMarkdown =
      "QUJD) [click](javascript:alert(1)) ![pixel](https://evil.example/x)\n\n# INJECTED"
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "markdown",
          metadata: {},
          source: '<img src="attachment:e.png">',
          attachments: { "e.png": { "image/png": evilHtml } }
        },
        {
          cell_type: "raw",
          metadata: {},
          source: "raw cell",
          attachments: { "evil.png": { "image/png": evilMarkdown } }
        }
      ],
      "markdown"
    )
    try {
      expect(result.rendered).not.toContain("onerror")
      expect(result.rendered).not.toContain("javascript:")
      expect(result.rendered).not.toContain("# INJECTED")
      expect(result.rendered).not.toContain("data:image")
      expect(result.rendered).toContain("invalid base64 payload")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > attachment budget", () => {
  it("bounds repeated attachment expansion before materializing the export", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-audit-budget-"))
    const filePath = path.join(directory, "notebook.ipynb")
    const out = path.join(directory, "out.md")
    const payload = "A".repeat(10_000)
    const source = Array.from(
      { length: 700 },
      (_, index) => `![plot ${index}](attachment:plot.png)`
    ).join("\n")
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            cell_type: "markdown",
            metadata: {},
            source,
            attachments: { "plot.png": { "image/png": payload } }
          }
        ]
      })
    )
    try {
      const pathSvc = makePathService({ directory, worktree: directory, platform: process.platform })
      const service = makeExportImpl(
        pathSvc,
        makeNotebookFileService(),
        makePermissionService(context(directory))
      )
      await run(
        service.export(filePath, {
          format: "markdown",
          includeOutputs: false,
          includeErrors: true,
          outputPath: out,
          maxExportChars: 1_000_000
        })
      )
      const written = fs.readFileSync(out, "utf8")
      expect(written).toContain("omitted: export size limit reached")
      expect(written.length).toBeLessThan(MAX_EXPORT_ATTACHMENT_CHARS + 200_000)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > attachment scanning budget", () => {
  it("bounds work for unclosed image starts instead of rescanning the rest of the cell", async () => {
    const source = "![".repeat(80_000)
    const started = process.cpuUsage()
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "markdown",
          metadata: {},
          source,
          attachments: { "plot.png": { "image/png": "QUJD" } }
        }
      ],
      "markdown"
    )
    try {
      const used = process.cpuUsage(started)
      const elapsed = (used.user + used.system) / 1000
      expect(result.rendered).not.toContain("data:image/png;base64")
      expect(elapsed).toBeLessThan(5_000)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > attachment edge cases", () => {
  it("does not expand escaped images or fences with an invalid backtick info string", async () => {
    const source = [
      "\\![escaped](attachment:escaped.png)",
      "<!-- unclosed",
      "![unclosed-comment](attachment:comment.png)"
    ].join("\n")
    const attachments = Object.fromEntries(
      ["escaped.png", "comment.png"].map((name) => [
        name,
        { "image/png": "QUJD" }
      ])
    )
    const { result, directory } = await exportCells(
      [{ cell_type: "markdown", metadata: {}, source, attachments }],
      "markdown"
    )
    try {
      expect(result.rendered).toContain("![escaped](attachment:escaped.png)")
      expect(result.rendered).toContain("![unclosed-comment](attachment:comment.png)")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("applies the documented 8000-character traceback cap in exports", async () => {
    const traceback = Array.from(
      { length: 400 },
      (_, index) => `frame ${index} ${"x".repeat(60)}`
    )
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "code",
          execution_count: 1,
          metadata: {},
          source: "raise ValueError('boom')",
          outputs: [
            {
              output_type: "error",
              ename: "ValueError",
              evalue: "boom",
              traceback
            }
          ]
        }
      ],
      "markdown"
    )
    try {
      expect(result.rendered).toContain("truncated")
      expect(result.rendered).not.toContain("frame 399")
      expect(result.rendered.length).toBeLessThan(20_000)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > raw attachment budget", () => {
  it("omits a raw-cell attachment that exceeds the cumulative budget", async () => {
    const payload = "A".repeat(6 * 1024 * 1024)
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "raw",
          metadata: {},
          source: "![big](attachment:big.png)",
          attachments: { "big.png": { "image/png": payload } }
        }
      ],
      "markdown"
    )
    try {
      expect(result.rendered).toContain("omitted: export size limit reached")
      expect(result.rendered).not.toContain("data:image/png;base64")
      expect(result.rendered.length).toBeLessThan(1_000_000)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > summary sanitization", () => {
  it("neutralizes active Markdown in summary first lines", async () => {
    const { result, directory } = await exportCells(
      [
        {
          cell_type: "markdown",
          metadata: {},
          source: "[click](javascript:alert(1)) and *bold*"
        }
      ],
      "summary"
    )
    try {
      expect(result.rendered).not.toContain("[click](javascript:alert(1))")
      expect(result.rendered).toContain("\\[click\\]")
      expect(result.rendered).toContain("\\*bold\\*")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > attachment names", () => {
  it("escapes generated raw-cell image labels instead of injecting Markdown", async () => {
    const name = "evil]\n\n![injected](https://evil.example/pixel.png)"
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-audit-name-"))
    const filePath = path.join(directory, "notebook.ipynb")
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            cell_type: "raw",
            metadata: {},
            source: "raw",
            attachments: { [name]: { "image/png": "QUJD" } }
          }
        ]
      })
    )
    try {
      const pathSvc = makePathService({ directory, worktree: directory, platform: process.platform })
      const service = makeExportImpl(
        pathSvc,
        makeNotebookFileService(),
        makePermissionService(context(directory))
      )
      const result = await run(
        service.export(filePath, {
          format: "markdown",
          includeOutputs: false,
          includeErrors: true,
          outputPath: undefined,
          maxExportChars: 1_000_000
        })
      )

      expect(result.rendered).not.toMatch(/^!\[injected\]/m)
      expect(result.rendered).not.toContain("evil]\n\n")
      expect(result.rendered).toContain("evil\\]")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("NotebookExportService > line endings", () => {
  it("writes Python output with lone CR normalized", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-audit-python-cr-"))
    const filePath = path.join(directory, "notebook.ipynb")
    const outputPath = path.join(directory, "notebook.py")
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{ cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: "a = 1\rb = 2" }]
      })
    )
    try {
      const pathSvc = makePathService({ directory, worktree: directory, platform: process.platform })
      const service = makeExportImpl(
        pathSvc,
        makeNotebookFileService(),
        makePermissionService(context(directory))
      )
      await run(
        service.export(filePath, {
          format: "python",
          includeOutputs: false,
          includeErrors: true,
          outputPath,
          maxExportChars: 1_000_000
        })
      )
      const written = fs.readFileSync(outputPath, "utf8")
      expect(written).not.toContain("\r")
      expect(written).toContain("a = 1\nb = 2")
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it("uses only the first physical line in summaries for CR, LF, and CRLF", async () => {
    let directory = ""
    try {
      const { result, directory: created } = await exportCells(
        [
          { cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: "first\rsecond" },
          { cell_type: "markdown", metadata: {}, source: "alpha\r\nbeta" },
          { cell_type: "raw", metadata: {}, source: "one\ntwo" }
        ],
        "summary"
      )
      directory = created
      expect(result.rendered).toContain("- [0] | first |")
      expect(result.rendered).toContain("- [1] | alpha")
      expect(result.rendered).toContain("- [2] | one")
      expect(result.rendered).not.toContain("\r")
      expect(result.rendered).not.toContain("second")
      expect(result.rendered).not.toContain("beta")
    } finally {
      if (directory) fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
