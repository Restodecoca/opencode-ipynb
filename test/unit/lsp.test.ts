import { describe, expect, it } from "bun:test"
import {
  buildNotebookDocument,
  buildNotebookVirtualDocument,
  defaultNotebookCellUri,
  diffNotebookDocuments,
  makePositionMapper,
  toCellPosition,
  toVirtualPosition,
  type NotebookDocumentOpenParams
} from "../../src/lsp.js"
import type { NotebookRaw } from "../../src/domain/notebook.js"

const notebook = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {
    kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
    language_info: { name: "python", file_extension: ".py" }
  },
  cells: [
    { cell_type: "markdown", metadata: {}, source: "# Title" },
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: ["x = 1\n", "print(x)"]
    },
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: "y = 2"
    }
  ]
} as unknown as NotebookRaw

describe("notebook virtual document", () => {
  it("concatenates code cells and tracks their line ranges", () => {
    const document = buildNotebookVirtualDocument(notebook, {
      filePath: "/tmp/notebook.ipynb"
    })

    expect(document.filePath).toBe("/tmp/notebook.ipynb")
    expect(document.languageId).toBe("python")
    expect(document.kernelName).toBe("python3")
    expect(document.fileExtension).toBe(".py")
    expect(document.text).toBe("x = 1\nprint(x)\ny = 2")
    expect(document.cells).toEqual([
      {
        cellIndex: 1,
        cellType: "code",
        languageId: "python",
        text: "x = 1\nprint(x)",
        startLine: 0,
        endLine: 2,
        lineCount: 2
      },
      {
        cellIndex: 2,
        cellType: "code",
        languageId: "python",
        text: "y = 2",
        startLine: 2,
        endLine: 3,
        lineCount: 1
      }
    ])
  })

  it("can include markdown cells", () => {
    const document = buildNotebookVirtualDocument(notebook, {
      includeMarkdown: true
    })

    expect(document.text).toBe("# Title\nx = 1\nprint(x)\ny = 2")
    expect(document.cells[0]).toEqual({
      cellIndex: 0,
      cellType: "markdown",
      languageId: "markdown",
      text: "# Title",
      startLine: 0,
      endLine: 1,
      lineCount: 1
    })
  })

  it("exposes URIs and the configured environment for LSP clients", () => {
    const document = buildNotebookVirtualDocument(notebook, {
      filePath: "/tmp/notebook.ipynb",
      notebookUri: "file:///tmp/notebook.ipynb",
      cellUri: (cellIndex) => `file:///tmp/notebook.ipynb#cell=${cellIndex}`,
      pythonPath: "/opt/python"
    })

    expect(document.notebookUri).toBe("file:///tmp/notebook.ipynb")
    expect(document.pythonPath).toBe("/opt/python")
    expect(document.cells[0]?.uri).toBe("file:///tmp/notebook.ipynb#cell=1")
  })

  it("maps positions in both directions", () => {
    const document = buildNotebookVirtualDocument(notebook)

    expect(toCellPosition(document, 2, 4)).toEqual({
      cellIndex: 2,
      line: 0,
      character: 4
    })
    expect(toCellPosition(document, 99, 0)).toBeUndefined()
    expect(toVirtualPosition(document, 1, 1, 3)).toEqual({
      line: 1,
      character: 3
    })
    expect(toVirtualPosition(document, 2, 1, 0)).toBeUndefined()
  })

  it("binds the mapper to a document", () => {
    const document = buildNotebookVirtualDocument(notebook)
    const mapper = makePositionMapper(document)

    expect(mapper.toVirtualPosition(2, 0, 2)).toEqual({ line: 2, character: 2 })
    expect(mapper.toCellPosition(2, 2)).toEqual({
      cellIndex: 2,
      line: 0,
      character: 2
    })
  })

  it("normalizes CRLF and common language ids", () => {
    const document = buildNotebookVirtualDocument({
      metadata: {
        kernelspec: { name: "python3", language: "python" },
        language_info: { name: "python3" }
      },
      cells: [{ cell_type: "code", source: "a = 1\r\nb = 2" }]
    })

    expect(document.languageId).toBe("python")
    expect(document.fileExtension).toBe(".py")
    expect(document.text).toBe("a = 1\nb = 2")
    expect(toCellPosition(document, 1, 0)).toEqual({
      cellIndex: 0,
      line: 1,
      character: 0
    })
  })

  it("falls back to python when metadata has no language", () => {
    const document = buildNotebookVirtualDocument({
      ...notebook,
      metadata: {}
    } as NotebookRaw)
    expect(document.languageId).toBe("python")
  })

  it("keeps stable notebook cell ids in virtual cells when present", () => {
    const withIds = {
      ...notebook,
      cells: notebook.cells.map((cell, index) => ({
        ...cell,
        ...(index === 2 ? { id: "stable id" } : {})
      }))
    } as unknown as NotebookRaw
    const document = buildNotebookVirtualDocument(withIds, {
      notebookUri: "file:///tmp/notebook.ipynb",
      cellUri: (cellIndex) =>
        defaultNotebookCellUri(
          "file:///tmp/notebook.ipynb",
          withIds.cells[cellIndex]!,
          cellIndex
        )
    })
    expect(document.cells[1]?.id).toBe("stable id")
    expect(document.cells[1]?.uri).toBe(
      "file:///tmp/notebook.ipynb#cell=stable%20id"
    )
    expect(document.cells[0]?.id).toBeUndefined()
    expect(document.cells[0]?.uri).toBe(
      "file:///tmp/notebook.ipynb#cell=1"
    )
  })
})

describe("LSP notebookDocument synchronization", () => {
  const docNotebook = {
    metadata: {
      kernelspec: { name: "python3", language: "python" },
      language_info: { name: "python", file_extension: ".py" }
    },
    cells: [
      { id: "intro", cell_type: "markdown", source: "# Title" },
      {
        id: "first",
        cell_type: "code",
        source: ["x = 1\n", "print(x)"]
      },
      { id: "raw", cell_type: "raw", source: "raw text" },
      { id: "second", cell_type: "code", source: "y = 2" }
    ]
  } as unknown as NotebookRaw

  it("builds an LSP 3.17 notebook document with stable cell URIs and versions", () => {
    const snapshot = buildNotebookDocument(docNotebook, {
      filePath: "/tmp/notebook.ipynb",
      version: 4,
      cellVersion: 7,
      notebookType: "jupyter-notebook"
    })
    expect(snapshot.notebookDocument).toEqual({
      uri: "file:///tmp/notebook.ipynb",
      notebookType: "jupyter-notebook",
      version: 4,
      cells: [
        { kind: 1, document: { uri: "file:///tmp/notebook.ipynb#cell=intro" } },
        { kind: 2, document: { uri: "file:///tmp/notebook.ipynb#cell=first" } },
        { kind: 1, document: { uri: "file:///tmp/notebook.ipynb#cell=raw" } },
        { kind: 2, document: { uri: "file:///tmp/notebook.ipynb#cell=second" } }
      ]
    })
    expect(snapshot.cellTextDocuments).toEqual([
      {
        uri: "file:///tmp/notebook.ipynb#cell=intro",
        languageId: "markdown",
        version: 7,
        text: "# Title"
      },
      {
        uri: "file:///tmp/notebook.ipynb#cell=first",
        languageId: "python",
        version: 7,
        text: "x = 1\nprint(x)"
      },
      {
        uri: "file:///tmp/notebook.ipynb#cell=raw",
        languageId: "plaintext",
        version: 7,
        text: "raw text"
      },
      {
        uri: "file:///tmp/notebook.ipynb#cell=second",
        languageId: "python",
        version: 7,
        text: "y = 2"
      }
    ])
    expect(snapshot.virtualDocument.text).toBe(
      "# Title\nx = 1\nprint(x)\nraw text\ny = 2"
    )
  })

  it("supports code-only documents, custom URIs, and notebookUri/version defaults", () => {
    const codeOnly = buildNotebookDocument(docNotebook, {
      notebookUri: "notebook://demo",
      includeMarkdown: false,
      version: 0
    })
    expect(codeOnly.notebookDocument.uri).toBe("notebook://demo")
    expect(codeOnly.notebookDocument.version).toBe(0)
    expect(codeOnly.notebookDocument.cells.map((cell) => cell.kind)).toEqual([2, 2])
    expect(codeOnly.cellTextDocuments.map((cell) => cell.uri)).toEqual([
      "notebook://demo#cell=first",
      "notebook://demo#cell=second"
    ])
    const custom = buildNotebookDocument(docNotebook, {
      notebookUri: "notebook://custom",
      cellUri: (cellIndex) => `cell://${cellIndex}`,
      notebookType: "custom"
    })
    expect(custom.notebookDocument.notebookType).toBe("custom")
    expect(custom.notebookDocument.cells[0]?.document.uri).toBe("cell://0")
    expect(custom.cellTextDocuments[0]?.version).toBe(0)
  })

  it("rejects invalid notebook document options and duplicate cell URIs", () => {
    expect(() => buildNotebookDocument(docNotebook)).toThrow(
      "requires notebookUri or filePath"
    )
    expect(() =>
      buildNotebookDocument(docNotebook, { notebookUri: "n://x", version: -1 })
    ).toThrow(RangeError)
    expect(() =>
      buildNotebookDocument(docNotebook, { notebookUri: "n://x", version: 1.5 })
    ).toThrow(RangeError)
    expect(() =>
      buildNotebookDocument(docNotebook, { notebookUri: "n://x", cellVersion: -2 })
    ).toThrow(RangeError)
    expect(() =>
      buildNotebookDocument(docNotebook, {
        notebookUri: "n://x",
        cellUri: () => "same"
      })
    ).toThrow("duplicate notebook cell URI")
  })

  it("diffs only changed cell text when the structure is unchanged", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 1
    })
    const edited = {
      ...docNotebook,
      cells: docNotebook.cells.map((cell, index) =>
        index === 3 ? { ...cell, source: "y = 3" } : cell
      )
    } as unknown as NotebookRaw
    const next = buildNotebookDocument(edited, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 2
    })
    expect(diffNotebookDocuments(previous, next)).toEqual({
      notebookDocument: { uri: "file:///tmp/notebook.ipynb", version: 2 },
      change: {
        cells: {
          textContent: [
            {
              document: { uri: "file:///tmp/notebook.ipynb#cell=second" },
              changes: [{ text: "y = 3" }]
            }
          ]
        }
      }
    })
  })

  it("returns an empty change when nothing changed except the notebook version", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 1
    })
    const next = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 2
    })
    expect(diffNotebookDocuments(previous, next)).toEqual({
      notebookDocument: { uri: "file:///tmp/notebook.ipynb", version: 2 },
      change: {}
    })
  })

  it("emits structure changes with didOpen/didClose only for new and removed cell documents", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 1
    })
    const inserted = {
      ...docNotebook,
      cells: [
        docNotebook.cells[0]!,
        docNotebook.cells[1]!,
        { id: "inserted", cell_type: "code", source: "z = 0" },
        docNotebook.cells[2]!,
        { ...docNotebook.cells[3]!, source: "y = 9" }
      ]
    } as unknown as NotebookRaw
    const next = buildNotebookDocument(inserted, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 2
    })
    const change = diffNotebookDocuments(previous, next)
    expect(change.change.cells?.structure).toEqual({
      array: {
        start: 2,
        deleteCount: 0,
        cells: [
          {
            kind: 2,
            document: { uri: "file:///tmp/notebook.ipynb#cell=inserted" }
          }
        ]
      },
      didOpen: [
        {
          uri: "file:///tmp/notebook.ipynb#cell=inserted",
          languageId: "python",
          version: 2,
          text: "z = 0"
        }
      ]
    })
    expect(change.change.cells?.textContent).toEqual([
      {
        document: { uri: "file:///tmp/notebook.ipynb#cell=second" },
        changes: [{ text: "y = 9" }]
      }
    ])
  })

  it("emits didClose for removed cells and no textContent for new cells", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 1
    })
    const deleted = {
      ...docNotebook,
      cells: [
        docNotebook.cells[0]!,
        docNotebook.cells[1]!,
        { ...docNotebook.cells[3]!, source: "y = 5" },
        { id: "new", cell_type: "code", source: "w = 1" }
      ]
    } as unknown as NotebookRaw
    const next = buildNotebookDocument(deleted, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 3
    })
    const change = diffNotebookDocuments(previous, next)
    expect(change.change.cells?.structure?.array.start).toBe(2)
    expect(change.change.cells?.structure?.array.deleteCount).toBe(2)
    expect(change.change.cells?.structure?.didClose).toEqual([
      { uri: "file:///tmp/notebook.ipynb#cell=raw" }
    ])
    expect(change.change.cells?.structure?.didOpen).toEqual([
      {
        uri: "file:///tmp/notebook.ipynb#cell=new",
        languageId: "python",
        version: 3,
        text: "w = 1"
      }
    ])
    expect(change.change.cells?.textContent).toEqual([
      {
        document: { uri: "file:///tmp/notebook.ipynb#cell=second" },
        changes: [{ text: "y = 5" }]
      }
    ])
  })

  it("handles a kind change and a moved cell without closing its text document", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 1
    })
    const reordered = {
      ...docNotebook,
      cells: [
        docNotebook.cells[1]!,
        { ...docNotebook.cells[0]!, cell_type: "code" },
        docNotebook.cells[2]!,
        { ...docNotebook.cells[3]!, source: "changed" }
      ]
    } as unknown as NotebookRaw
    const next = buildNotebookDocument(reordered, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 2
    })
    const change = diffNotebookDocuments(previous, next)
    expect(change.change.cells?.structure?.didClose).toBeUndefined()
    expect(change.change.cells?.structure?.didOpen).toBeUndefined()
    expect(change.change.cells?.structure?.array.start).toBe(0)
    expect(change.change.cells?.textContent).toEqual([
      {
        document: { uri: "file:///tmp/notebook.ipynb#cell=second" },
        changes: [{ text: "changed" }]
      }
    ])
  })

  it("rejects malformed snapshots and invalid version transitions", () => {
    const snapshot = buildNotebookDocument(docNotebook, {
      notebookUri: "file:///tmp/notebook.ipynb",
      version: 2
    })
    const base = (version: number): NotebookDocumentOpenParams => ({
      ...snapshot,
      notebookDocument: { ...snapshot.notebookDocument, version }
    })
    expect(() => diffNotebookDocuments(base(2), base(2))).toThrow(RangeError)
    expect(() => diffNotebookDocuments(base(2), base(1))).toThrow(RangeError)
    const negative = base(-1)
    expect(() => diffNotebookDocuments(negative, base(2))).toThrow(RangeError)
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        notebookDocument: {
          ...snapshot.notebookDocument,
          uri: "file:///other.ipynb",
          version: 3
        }
      })
    ).toThrow("URIs differ")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3,
          cells: [
            ...snapshot.notebookDocument.cells,
            { kind: 2, document: { uri: "" } }
          ]
        }
      })
    ).toThrow("without a URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3,
          cells: [
            ...snapshot.notebookDocument.cells,
            { kind: 2, document: { uri: "duplicate" } },
            { kind: 2, document: { uri: "duplicate" } }
          ]
        }
      })
    ).toThrow("duplicate cell URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          ...snapshot.cellTextDocuments,
          {
            uri: "file:///extra",
            languageId: "python",
            version: 3,
            text: ""
          }
        ],
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3
        }
      })
    ).toThrow("without a notebook cell")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          ...snapshot.cellTextDocuments,
          snapshot.cellTextDocuments[0]!
        ],
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3
        }
      })
    ).toThrow("duplicate text document URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: snapshot.cellTextDocuments.slice(1),
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3
        }
      })
    ).toThrow("missing a text document")
  })
})
