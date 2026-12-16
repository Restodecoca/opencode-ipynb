import { describe, expect, it } from "bun:test"
import { pathToFileURL } from "node:url"
import {
  buildNotebookDocument,
  buildNotebookDocumentOpenParams,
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

  it("ignores whitespace-only language metadata and falls back consistently", () => {
    const whitespaceOnly = {
      metadata: {
        kernelspec: { name: "python3", language: " \t " },
        language_info: { name: "\n  " }
      },
      cells: [{ cell_type: "code", source: "x = 1" }]
    } as unknown as NotebookRaw
    const fromKernelSpec = buildNotebookVirtualDocument({
      metadata: {
        kernelspec: { name: "ir", language: "  r  " },
        language_info: { name: "   " }
      },
      cells: [{ cell_type: "code", source: "x <- 1" }]
    } as unknown as NotebookRaw)
    expect(fromKernelSpec.languageId).toBe("r")
    expect(fromKernelSpec.fileExtension).toBe(".r")
    expect(fromKernelSpec.cells[0]?.languageId).toBe("r")

    const fallback = buildNotebookVirtualDocument(whitespaceOnly)
    expect(fallback.languageId).toBe("python")
    expect(fallback.fileExtension).toBe(".py")
    expect(fallback.cells[0]?.languageId).toBe("python")

    const whitespaceExtension = buildNotebookVirtualDocument({
      metadata: {
        kernelspec: { name: "python3", language: "python" },
        language_info: { name: "python", file_extension: " \t " }
      },
      cells: [{ cell_type: "code", source: "x = 1" }]
    } as unknown as NotebookRaw)
    expect(whitespaceExtension.languageId).toBe("python")
    expect(whitespaceExtension.fileExtension).toBe(".py")

    const snapshot = buildNotebookDocument(whitespaceOnly, {
      notebookUri: "notebook://whitespace-language"
    })
    expect(snapshot.virtualDocument.languageId).toBe("python")
    expect(snapshot.cellTextDocuments[0]?.languageId).toBe("python")
    expect(snapshot.cellTextDocuments[0]?.languageId).not.toBe("")
  })

  it("keeps legacy index cell URIs in virtual documents and exposes stable URIs separately", () => {
    const withIds = {
      ...notebook,
      cells: notebook.cells.map((cell, index) => ({
        ...cell,
        ...(index === 2 ? { id: "stable id" } : {})
      }))
    } as unknown as NotebookRaw
    const uri = "file:///tmp/notebook.ipynb"
    const document = buildNotebookVirtualDocument(withIds, {
      notebookUri: uri,
      cellUri: (cellIndex) => `${uri}#cell=${cellIndex}`
    })
    expect(document.cells[0]?.uri).toBe(`${uri}#cell=1`)
    expect("id" in (document.cells[1] ?? {})).toBe(false)
    expect(
      defaultNotebookCellUri(uri, withIds.cells[2]!, 2)
    ).toBe(`${uri}#cell-id=stable%20id`)
    expect(
      defaultNotebookCellUri(uri, withIds.cells[0]!, 0)
    ).toBe(`${uri}#cell-index=0`)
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
  const notebookUri = pathToFileURL("/tmp/notebook.ipynb").href
  const introUri = `${notebookUri}#cell-id=intro`
  const firstUri = `${notebookUri}#cell-id=first`
  const rawUri = `${notebookUri}#cell-id=raw`
  const secondUri = `${notebookUri}#cell-id=second`

  it("builds an LSP 3.17 notebook document with string document URIs and versions", () => {
    const snapshot = buildNotebookDocument(docNotebook, {
      filePath: "/tmp/notebook.ipynb",
      version: 4,
      cellVersion: 7,
      notebookType: "jupyter-notebook"
    })
    expect(snapshot.notebookDocument).toEqual({
      uri: notebookUri,
      notebookType: "jupyter-notebook",
      version: 4,
      cells: [
        { kind: 1, document: introUri },
        { kind: 2, document: firstUri },
        { kind: 1, document: rawUri },
        { kind: 2, document: secondUri }
      ]
    })
    expect(snapshot.cellTextDocuments).toEqual([
      {
        uri: introUri,
        languageId: "markdown",
        version: 7,
        text: "# Title"
      },
      {
        uri: firstUri,
        languageId: "python",
        version: 7,
        text: "x = 1\nprint(x)"
      },
      {
        uri: rawUri,
        languageId: "plaintext",
        version: 7,
        text: "raw text"
      },
      {
        uri: secondUri,
        languageId: "python",
        version: 7,
        text: "y = 2"
      }
    ])
    expect(snapshot.virtualDocument.text).toBe(
      "# Title\nx = 1\nprint(x)\nraw text\ny = 2"
    )
    expect(snapshot.virtualDocument.cells.map((cell) => cell.uri)).toEqual([
      introUri,
      firstUri,
      rawUri,
      secondUri
    ])
  })

  it("builds open params without the concatenated virtual document", () => {
    const open = buildNotebookDocumentOpenParams(docNotebook, {
      notebookUri,
      version: 3
    })
    expect(open.notebookDocument.uri).toBe(notebookUri)
    expect(open.notebookDocument.version).toBe(3)
    expect("virtualDocument" in open).toBe(false)
    expect(open.notebookDocument.cells[0]).toEqual({
      kind: 1,
      document: introUri
    })
    expect(open.cellTextDocuments[0]?.version).toBe(3)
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
      "notebook://demo#cell-id=first",
      "notebook://demo#cell-id=second"
    ])
    const custom = buildNotebookDocument(docNotebook, {
      notebookUri: "notebook://custom",
      cellUri: (cellIndex) => `cell://${cellIndex}`,
      notebookType: "custom"
    })
    expect(custom.notebookDocument.notebookType).toBe("custom")
    expect(custom.notebookDocument.cells[0]?.document).toBe("cell://0")
    expect(custom.cellTextDocuments[0]?.version).toBe(0)
  })

  it("disambiguates duplicate ids and numeric ids that overlap fallback indexes", () => {
    const overlapping = {
      metadata: { language_info: { name: "python" } },
      cells: [
        { id: "1", cell_type: "code", source: "a = 1" },
        { cell_type: "code", source: "b = 2" }
      ]
    } as unknown as NotebookRaw
    const overlap = buildNotebookDocument(overlapping, { notebookUri })
    expect(overlap.notebookDocument.cells.map((cell) => cell.document)).toEqual([
      `${notebookUri}#cell-id=1`,
      `${notebookUri}#cell-index=1`
    ])
    const duplicateIds = {
      metadata: { language_info: { name: "python" } },
      cells: [
        { id: "dup", cell_type: "code", source: "a = 1" },
        { id: "dup", cell_type: "code", source: "b = 2" },
        { cell_type: "code", source: "c = 3" }
      ]
    } as unknown as NotebookRaw
    const duplicate = buildNotebookDocument(duplicateIds, { notebookUri })
    expect(duplicate.notebookDocument.cells.map((cell) => cell.document)).toEqual([
      `${notebookUri}#cell-id=dup`,
      `${notebookUri}#cell-index=1`,
      `${notebookUri}#cell-index=2`
    ])
  })

  it("rejects invalid notebook document options and duplicate custom cell URIs", () => {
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
        version: 2_147_483_648
      })
    ).toThrow(RangeError)
    expect(() =>
      buildNotebookDocument(docNotebook, {
        notebookUri: "n://x",
        notebookType: ""
      })
    ).toThrow("notebookType must not be empty")
    expect(() =>
      buildNotebookDocument(docNotebook, {
        notebookUri: "n://x",
        cellUri: () => "same"
      })
    ).toThrow("duplicate notebook cell URI")
    expect(() =>
      buildNotebookDocument(docNotebook, {
        notebookUri: "n://x",
        cellUri: () => ""
      })
    ).toThrow("cell URI must not be empty")
  })

  it("diffs only changed cell text with a versioned text document identifier", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 1
    })
    const edited = {
      ...docNotebook,
      cells: docNotebook.cells.map((cell, index) =>
        index === 3 ? { ...cell, source: "y = 3" } : cell
      )
    } as unknown as NotebookRaw
    const next = buildNotebookDocument(edited, {
      notebookUri,
      version: 2
    })
    expect(diffNotebookDocuments(previous, next)).toEqual({
      notebookDocument: { uri: notebookUri, version: 2 },
      change: {
        cells: {
          textContent: [
            {
              document: { uri: secondUri, version: 2 },
              changes: [{ text: "y = 3" }]
            }
          ]
        }
      }
    })
  })

  it("returns an empty change when nothing changed except the notebook version", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 1
    })
    const next = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 2
    })
    expect(diffNotebookDocuments(previous, next)).toEqual({
      notebookDocument: { uri: notebookUri, version: 2 },
      change: {}
    })
  })

  it("emits structure changes with string cell URIs and didOpen/didClose only for new/removed documents", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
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
      notebookUri,
      version: 2
    })
    const change = diffNotebookDocuments(previous, next)
    const insertedUri = `${notebookUri}#cell-id=inserted`
    expect(change.change.cells?.structure).toEqual({
      array: {
        start: 2,
        deleteCount: 0,
        cells: [{ kind: 2, document: insertedUri }]
      },
      didOpen: [
        {
          uri: insertedUri,
          languageId: "python",
          version: 2,
          text: "z = 0"
        }
      ]
    })
    expect(change.change.cells?.textContent).toEqual([
      {
        document: { uri: secondUri, version: 2 },
        changes: [{ text: "y = 9" }]
      }
    ])
  })

  it("emits didClose for removed cells and no textContent for new cells", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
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
      notebookUri,
      version: 3
    })
    const change = diffNotebookDocuments(previous, next)
    const newUri = `${notebookUri}#cell-id=new`
    expect(change.change.cells?.structure?.array.start).toBe(2)
    expect(change.change.cells?.structure?.array.deleteCount).toBe(2)
    expect(change.change.cells?.structure?.didClose).toEqual([
      { uri: rawUri }
    ])
    expect(change.change.cells?.structure?.didOpen).toEqual([
      {
        uri: newUri,
        languageId: "python",
        version: 3,
        text: "w = 1"
      }
    ])
    expect(change.change.cells?.textContent).toEqual([
      {
        document: { uri: secondUri, version: 3 },
        changes: [{ text: "y = 5" }]
      }
    ])
  })

  it("emits cells.data and versioned text updates for kind and language changes", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 1
    })
    const converted = {
      ...docNotebook,
      cells: docNotebook.cells.map((cell, index) =>
        index === 0 ? { ...cell, cell_type: "code" } : cell
      )
    } as unknown as NotebookRaw
    const next = buildNotebookDocument(converted, {
      notebookUri,
      version: 2
    })
    expect(diffNotebookDocuments(previous, next)).toEqual({
      notebookDocument: { uri: notebookUri, version: 2 },
      change: {
        cells: {
          data: [{ kind: 2, document: introUri }],
          textContent: [
            {
              document: { uri: introUri, version: 2 },
              changes: [{ text: "# Title" }]
            }
          ]
        }
      }
    })
    const rawToMarkdown = {
      ...docNotebook,
      cells: docNotebook.cells.map((cell, index) =>
        index === 2 ? { ...cell, cell_type: "markdown" } : cell
      )
    } as unknown as NotebookRaw
    const convertedRaw = buildNotebookDocument(rawToMarkdown, {
      notebookUri,
      version: 2
    })
    expect(diffNotebookDocuments(previous, convertedRaw)).toEqual({
      notebookDocument: { uri: notebookUri, version: 2 },
      change: {
        cells: {
          data: [{ kind: 1, document: rawUri }],
          textContent: [
            {
              document: { uri: rawUri, version: 2 },
              changes: [{ text: "raw text" }]
            }
          ]
        }
      }
    })
  })

  it("handles a moved cell and reports kind/language changes through data", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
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
      notebookUri,
      version: 2
    })
    const change = diffNotebookDocuments(previous, next)
    expect(change.change.cells?.structure?.didClose).toBeUndefined()
    expect(change.change.cells?.structure?.didOpen).toBeUndefined()
    expect(change.change.cells?.structure?.array).toEqual({
      start: 0,
      deleteCount: 2,
      cells: [
        { kind: 2, document: firstUri },
        { kind: 2, document: introUri }
      ]
    })
    expect(change.change.cells?.data).toEqual([
      { kind: 2, document: introUri }
    ])
    expect(change.change.cells?.textContent).toEqual([
      {
        document: { uri: introUri, version: 2 },
        changes: [{ text: "# Title" }]
      },
      {
        document: { uri: secondUri, version: 2 },
        changes: [{ text: "changed" }]
      }
    ])
  })

  it("rejects cell document version regressions and missing bumps on changes", () => {
    const previous = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 1,
      cellVersion: 5
    })
    const edited = {
      ...docNotebook,
      cells: docNotebook.cells.map((cell, index) =>
        index === 3 ? { ...cell, source: "y = 3" } : cell
      )
    } as unknown as NotebookRaw
    const sameVersion = buildNotebookDocument(edited, {
      notebookUri,
      version: 2,
      cellVersion: 5
    })
    expect(() => diffNotebookDocuments(previous, sameVersion)).toThrow(
      "must increase when its content changes"
    )
    const decreased = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 2,
      cellVersion: 4
    })
    expect(() => diffNotebookDocuments(previous, decreased)).toThrow(
      "must not decrease"
    )
  })

  it("rejects malformed snapshots and invalid version transitions", () => {
    const snapshot = buildNotebookDocument(docNotebook, {
      notebookUri,
      version: 2
    })
    const base = (version: number): NotebookDocumentOpenParams => ({
      notebookDocument: { ...snapshot.notebookDocument, version },
      cellTextDocuments: snapshot.cellTextDocuments
    })
    expect(() => diffNotebookDocuments(base(2), base(2))).toThrow(RangeError)
    expect(() => diffNotebookDocuments(base(2), base(1))).toThrow(RangeError)
    expect(() => diffNotebookDocuments(base(-1), base(2))).toThrow(RangeError)
    expect(() =>
      diffNotebookDocuments(snapshot, {
        notebookDocument: { ...snapshot.notebookDocument, uri: "file:///other.ipynb", version: 3 },
        cellTextDocuments: snapshot.cellTextDocuments
      })
    ).toThrow("URIs differ")
    expect(() =>
      diffNotebookDocuments(
        {
          notebookDocument: { ...snapshot.notebookDocument, uri: "" },
          cellTextDocuments: snapshot.cellTextDocuments
        },
        {
          notebookDocument: { ...snapshot.notebookDocument, uri: "", version: 3 },
          cellTextDocuments: snapshot.cellTextDocuments
        }
      )
    ).toThrow("notebook URI must not be empty")
    expect(() =>
      diffNotebookDocuments(
        {
          notebookDocument: { ...snapshot.notebookDocument, notebookType: "" },
          cellTextDocuments: snapshot.cellTextDocuments
        },
        {
          notebookDocument: {
            ...snapshot.notebookDocument,
            notebookType: "",
            version: 3
          },
          cellTextDocuments: snapshot.cellTextDocuments
        }
      )
    ).toThrow("notebookType must not be empty")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3,
          cells: [
            ...snapshot.notebookDocument.cells,
            { kind: 3 as 1 | 2, document: "bad-kind" }
          ]
        },
        cellTextDocuments: snapshot.cellTextDocuments
      })
    ).toThrow("invalid kind")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3,
          cells: [...snapshot.notebookDocument.cells, { kind: 2, document: "" }]
        },
        cellTextDocuments: snapshot.cellTextDocuments
      })
    ).toThrow("without a URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        notebookDocument: {
          ...snapshot.notebookDocument,
          version: 3,
          cells: [
            ...snapshot.notebookDocument.cells,
            { kind: 2, document: "duplicate" },
            { kind: 2, document: "duplicate" }
          ]
        },
        cellTextDocuments: snapshot.cellTextDocuments
      })
    ).toThrow("duplicate cell URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          ...snapshot.cellTextDocuments,
          { uri: "file:///extra", languageId: "python", version: 3, text: "" }
        ],
        notebookDocument: { ...snapshot.notebookDocument, version: 3 }
      })
    ).toThrow("without a notebook cell")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          ...snapshot.cellTextDocuments,
          snapshot.cellTextDocuments[0]!
        ],
        notebookDocument: { ...snapshot.notebookDocument, version: 3 }
      })
    ).toThrow("duplicate text document URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          { ...snapshot.cellTextDocuments[0]!, languageId: "" },
          ...snapshot.cellTextDocuments.slice(1)
        ],
        notebookDocument: { ...snapshot.notebookDocument, version: 3 }
      })
    ).toThrow("without a languageId")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          { ...snapshot.cellTextDocuments[0]!, version: -1 },
          ...snapshot.cellTextDocuments.slice(1)
        ],
        notebookDocument: { ...snapshot.notebookDocument, version: 3 }
      })
    ).toThrow(RangeError)
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: [
          { ...snapshot.cellTextDocuments[0]!, uri: "" },
          ...snapshot.cellTextDocuments.slice(1)
        ],
        notebookDocument: { ...snapshot.notebookDocument, version: 3 }
      })
    ).toThrow("without a URI")
    expect(() =>
      diffNotebookDocuments(snapshot, {
        ...snapshot,
        cellTextDocuments: snapshot.cellTextDocuments.slice(1),
        notebookDocument: { ...snapshot.notebookDocument, version: 3 }
      })
    ).toThrow("missing a text document")
  })
})
