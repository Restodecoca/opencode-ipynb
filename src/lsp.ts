import { pathToFileURL } from "node:url"

export interface NotebookLike {
  readonly metadata: {
    readonly language_info?: unknown
    readonly kernelspec?: unknown
  }
  readonly cells: ReadonlyArray<{
    readonly id?: unknown
    readonly cell_type: string
    readonly source: string | ReadonlyArray<string>
  }>
}

export interface NotebookCellDocument {
  readonly cellIndex: number
  readonly cellType: "code" | "markdown" | "raw"
  readonly languageId: string
  readonly text: string
  readonly id?: string
  readonly uri?: string
  readonly startLine: number
  readonly endLine: number
  readonly lineCount: number
}

export interface NotebookVirtualDocument {
  readonly filePath: string
  readonly notebookUri?: string
  readonly languageId: string
  readonly fileExtension?: string
  readonly kernelName?: string
  readonly pythonPath?: string
  readonly text: string
  readonly cells: ReadonlyArray<NotebookCellDocument>
}

export interface CellPosition {
  readonly cellIndex: number
  readonly line: number
  readonly character: number
}

export interface VirtualPosition {
  readonly line: number
  readonly character: number
}

export interface VirtualDocumentOptions {
  readonly filePath?: string
  readonly includeMarkdown?: boolean
  readonly pythonPath?: string
  readonly notebookUri?: string
  readonly cellUri?: (cellIndex: number) => string
}

export interface PositionMapper {
  readonly toCellPosition: (line: number, character: number) => CellPosition | undefined
  readonly toVirtualPosition: (
    cellIndex: number,
    line: number,
    character: number
  ) => VirtualPosition | undefined
}

export type NotebookCellKind = 1 | 2

export interface LspNotebookCell {
  readonly kind: NotebookCellKind
  readonly document: {
    readonly uri: string
  }
}

export interface LspNotebookDocument {
  readonly uri: string
  readonly notebookType: string
  readonly version: number
  readonly cells: ReadonlyArray<LspNotebookCell>
}

export interface LspTextDocumentItem {
  readonly uri: string
  readonly languageId: string
  readonly version: number
  readonly text: string
}

export interface NotebookDocumentOpenParams {
  readonly notebookDocument: LspNotebookDocument
  readonly cellTextDocuments: ReadonlyArray<LspTextDocumentItem>
}

export interface NotebookDocumentSnapshot extends NotebookDocumentOpenParams {
  readonly virtualDocument: NotebookVirtualDocument
}

export interface NotebookDocumentOptions extends VirtualDocumentOptions {
  readonly notebookType?: string
  readonly version?: number
  readonly cellVersion?: number
}

export interface NotebookDocumentCellStructureChange {
  readonly array: {
    readonly start: number
    readonly deleteCount: number
    readonly cells: ReadonlyArray<LspNotebookCell>
  }
  readonly didOpen?: ReadonlyArray<LspTextDocumentItem>
  readonly didClose?: ReadonlyArray<{ readonly uri: string }>
}

export interface NotebookDocumentTextContentChange {
  readonly document: { readonly uri: string }
  readonly changes: ReadonlyArray<{ readonly text: string }>
}

export interface NotebookDocumentChangeEvent {
  readonly cells?: {
    readonly structure?: NotebookDocumentCellStructureChange
    readonly textContent?: ReadonlyArray<NotebookDocumentTextContentChange>
  }
}

export interface DidChangeNotebookDocumentParams {
  readonly notebookDocument: {
    readonly uri: string
    readonly version: number
  }
  readonly change: NotebookDocumentChangeEvent
}

const languageIdFor = (notebook: NotebookLike): string => {
  const languageInfo = notebook.metadata.language_info as
    | { name?: unknown }
    | undefined
  const kernelspec = notebook.metadata.kernelspec as
    | { language?: unknown }
    | undefined
  const name =
    (typeof languageInfo?.name === "string" && languageInfo.name) ||
    (typeof kernelspec?.language === "string" && kernelspec.language) ||
    "python"
  return normalizeLanguageId(name)
}

const normalizeLanguageId = (name: string): string => {
  const value = name.trim().toLowerCase()
  if (value === "python3" || value === "python 3" || value === "ipython") {
    return "python"
  }
  return value
}

const defaultExtensionFor = (languageId: string): string | undefined => {
  switch (languageId) {
    case "python":
      return ".py"
    case "r":
      return ".r"
    case "julia":
      return ".jl"
    case "javascript":
      return ".js"
    case "typescript":
      return ".ts"
    default:
      return undefined
  }
}

const kernelNameFor = (notebook: NotebookLike): string | undefined => {
  const kernelspec = notebook.metadata.kernelspec as
    | { name?: unknown }
    | undefined
  return typeof kernelspec?.name === "string" && kernelspec.name.length > 0
    ? kernelspec.name
    : undefined
}

const fileExtensionFor = (notebook: NotebookLike): string | undefined => {
  const languageInfo = notebook.metadata.language_info as
    | { file_extension?: unknown }
    | undefined
  if (
    typeof languageInfo?.file_extension === "string" &&
    languageInfo.file_extension.length > 0
  ) {
    return languageInfo.file_extension
  }
  return defaultExtensionFor(languageIdFor(notebook))
}

const normalizeSource = (source: string): string =>
  source.replace(/\r\n?/g, "\n")

const sourceOf = (cell: NotebookLike["cells"][number]): string =>
  normalizeSource(
    typeof cell.source === "string" ? cell.source : cell.source.join("")
  )

const cellType = (cell: NotebookLike["cells"][number]): NotebookCellDocument["cellType"] => {
  switch (cell.cell_type) {
    case "code":
    case "markdown":
    case "raw":
      return cell.cell_type
    default:
      return "code"
  }
}

const cellDocumentId = (
  cell: NotebookLike["cells"][number]
): string | undefined =>
  typeof cell.id === "string" && cell.id.length > 0 ? cell.id : undefined

export const defaultNotebookCellUri = (
  notebookUri: string,
  cell: NotebookLike["cells"][number],
  cellIndex: number
): string => {
  const id = cellDocumentId(cell)
  return `${notebookUri}#cell=${id === undefined ? cellIndex : encodeURIComponent(id)}`
}

const languageIdForCell = (
  type: NotebookCellDocument["cellType"],
  notebookLanguage: string
): string => {
  if (type === "markdown") return "markdown"
  if (type === "raw") return "plaintext"
  return notebookLanguage
}

export const buildNotebookVirtualDocument = (
  notebook: NotebookLike,
  options: VirtualDocumentOptions = {}
): NotebookVirtualDocument => {
  const blocks: string[] = []
  const cells: NotebookCellDocument[] = []
  const languageId = languageIdFor(notebook)
  const kernelName = kernelNameFor(notebook)
  const fileExtension = fileExtensionFor(notebook)
  let nextLine = 0

  notebook.cells.forEach((cell, cellIndex) => {
    const type = cellType(cell)
    if (type !== "code" && options.includeMarkdown !== true) return
    const source = sourceOf(cell)
    const lineCount = source.split("\n").length
    const startLine = nextLine
    const uri = options.cellUri?.(cellIndex)
    const id = cellDocumentId(cell)
    blocks.push(source)
    cells.push({
      cellIndex,
      cellType: type,
      languageId: languageIdForCell(type, languageId),
      text: source,
      ...(id === undefined ? {} : { id }),
      ...(uri === undefined ? {} : { uri }),
      startLine,
      endLine: startLine + lineCount,
      lineCount
    })
    nextLine = startLine + lineCount
  })

  return {
    filePath: options.filePath ?? "",
    ...(options.notebookUri === undefined ? {} : { notebookUri: options.notebookUri }),
    languageId,
    ...(fileExtension === undefined ? {} : { fileExtension }),
    ...(kernelName === undefined ? {} : { kernelName }),
    ...(options.pythonPath === undefined ? {} : { pythonPath: options.pythonPath }),
    text: blocks.join("\n"),
    cells
  }
}

const validateVersion = (version: number, label: string): void => {
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`)
  }
}

const notebookUriFor = (options: NotebookDocumentOptions): string => {
  if (options.notebookUri !== undefined && options.notebookUri.length > 0) {
    return options.notebookUri
  }
  if (options.filePath !== undefined && options.filePath.length > 0) {
    return pathToFileURL(options.filePath).href
  }
  throw new Error("buildNotebookDocument requires notebookUri or filePath")
}

export const buildNotebookDocument = (
  notebook: NotebookLike,
  options: NotebookDocumentOptions = {}
): NotebookDocumentSnapshot => {
  const notebookUri = notebookUriFor(options)
  const version = options.version ?? 0
  const cellVersion = options.cellVersion ?? version
  validateVersion(version, "notebook version")
  validateVersion(cellVersion, "cell version")
  const virtualDocument = buildNotebookVirtualDocument(notebook, {
    ...options,
    includeMarkdown: options.includeMarkdown ?? true,
    notebookUri,
    cellUri: (cellIndex) =>
      options.cellUri?.(cellIndex) ??
      defaultNotebookCellUri(notebookUri, notebook.cells[cellIndex]!, cellIndex)
  })
  const lspCells: LspNotebookCell[] = virtualDocument.cells.map((cell) => ({
    kind: cell.cellType === "code" ? 2 : 1,
    document: {
      uri: cell.uri!
    }
  }))
  const uris = new Set<string>()
  for (const cell of lspCells) {
    if (uris.has(cell.document.uri)) {
      throw new Error(`duplicate notebook cell URI: ${cell.document.uri}`)
    }
    uris.add(cell.document.uri)
  }
  const cellTextDocuments: LspTextDocumentItem[] = virtualDocument.cells.map(
    (cell) => ({
      uri: cell.uri!,
      languageId: cell.languageId,
      version: cellVersion,
      text: cell.text
    })
  )
  return {
    notebookDocument: {
      uri: notebookUri,
      notebookType: options.notebookType ?? "jupyter-notebook",
      version,
      cells: lspCells
    },
    cellTextDocuments,
    virtualDocument
  }
}

const sameStructureCell = (
  previous: LspNotebookCell,
  next: LspNotebookCell
): boolean =>
  previous.kind === next.kind &&
  previous.document.uri === next.document.uri

const textDocumentsFor = (
  params: NotebookDocumentOpenParams,
  label: string
): Map<string, string> => {
  const cells = params.notebookDocument.cells
  const cellUris = new Set<string>()
  for (const cell of cells) {
    if (cell.document.uri.length === 0) {
      throw new Error(`${label} contains a cell without a URI`)
    }
    if (cellUris.has(cell.document.uri)) {
      throw new Error(`${label} contains duplicate cell URI: ${cell.document.uri}`)
    }
    cellUris.add(cell.document.uri)
  }
  const texts = new Map<string, string>()
  for (const document of params.cellTextDocuments) {
    if (texts.has(document.uri)) {
      throw new Error(`${label} contains duplicate text document URI: ${document.uri}`)
    }
    if (!cellUris.has(document.uri)) {
      throw new Error(
        `${label} contains a text document without a notebook cell: ${document.uri}`
      )
    }
    texts.set(document.uri, document.text)
  }
  for (const uri of cellUris) {
    if (!texts.has(uri)) {
      throw new Error(`${label} is missing a text document for cell ${uri}`)
    }
  }
  return texts
}

export const diffNotebookDocuments = (
  previous: NotebookDocumentOpenParams,
  next: NotebookDocumentOpenParams
): DidChangeNotebookDocumentParams => {
  if (previous.notebookDocument.uri !== next.notebookDocument.uri) {
    throw new Error("notebook document URIs differ")
  }
  const previousVersion = previous.notebookDocument.version
  const nextVersion = next.notebookDocument.version
  validateVersion(previousVersion, "previous notebook version")
  validateVersion(nextVersion, "next notebook version")
  if (nextVersion <= previousVersion) {
    throw new RangeError("next notebook version must be greater than the previous version")
  }
  const previousTexts = textDocumentsFor(previous, "previous notebook document")
  const nextTexts = textDocumentsFor(next, "next notebook document")
  const nextDocuments = new Map(
    next.cellTextDocuments.map((document) => [document.uri, document])
  )
  const previousCells = previous.notebookDocument.cells
  const nextCells = next.notebookDocument.cells

  let prefix = 0
  while (
    prefix < previousCells.length &&
    prefix < nextCells.length &&
    sameStructureCell(previousCells[prefix]!, nextCells[prefix]!)
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < previousCells.length - prefix &&
    suffix < nextCells.length - prefix &&
    sameStructureCell(
      previousCells[previousCells.length - 1 - suffix]!,
      nextCells[nextCells.length - 1 - suffix]!
    )
  ) {
    suffix += 1
  }
  const previousMiddle = previousCells.slice(prefix, previousCells.length - suffix)
  const nextMiddle = nextCells.slice(prefix, nextCells.length - suffix)
  const structureChanged =
    previousMiddle.length > 0 || nextMiddle.length > 0

  const nextUris = new Set(nextCells.map((cell) => cell.document.uri))
  const previousUris = new Set(previousCells.map((cell) => cell.document.uri))
  const didClose = structureChanged
    ? previousMiddle
        .map((cell) => cell.document.uri)
        .filter((uri) => !nextUris.has(uri))
        .map((uri) => ({ uri }))
    : []
  const didOpen = structureChanged
    ? nextMiddle
        .map((cell) => cell.document.uri)
        .filter((uri) => !previousUris.has(uri))
        .map((uri) => {
          const document = nextDocuments.get(uri)!
          return {
            uri,
            languageId: document.languageId,
            version: document.version,
            text: document.text
          }
        })
    : []
  const textContent: NotebookDocumentTextContentChange[] = []
  for (const cell of nextCells) {
    const uri = cell.document.uri
    const oldText = previousTexts.get(uri)
    const newText = nextTexts.get(uri)!
    if (oldText !== undefined && oldText !== newText) {
      textContent.push({
        document: { uri },
        changes: [{ text: newText }]
      })
    }
  }
  const cellsChange: {
    structure?: NotebookDocumentCellStructureChange
    textContent?: ReadonlyArray<NotebookDocumentTextContentChange>
  } = {}
  if (structureChanged) {
    cellsChange.structure = {
      array: {
        start: prefix,
        deleteCount: previousMiddle.length,
        cells: nextMiddle
      },
      ...(didOpen.length === 0 ? {} : { didOpen }),
      ...(didClose.length === 0 ? {} : { didClose })
    }
  }
  if (textContent.length > 0) {
    cellsChange.textContent = textContent
  }
  return {
    notebookDocument: {
      uri: next.notebookDocument.uri,
      version: nextVersion
    },
    change:
      structureChanged || textContent.length > 0
        ? { cells: cellsChange }
        : {}
  }
}

const cellCoveringLine = (
  cells: ReadonlyArray<NotebookCellDocument>,
  line: number
): NotebookCellDocument | undefined => {
  let low = 0
  let high = cells.length - 1
  let candidate: NotebookCellDocument | undefined
  while (low <= high) {
    const mid = (low + high) >> 1
    const cell = cells[mid]!
    if (cell.startLine <= line) {
      candidate = cell
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return candidate !== undefined && line < candidate.endLine ? candidate : undefined
}

const cellPositionOfIndex = (
  cells: ReadonlyArray<NotebookCellDocument>,
  cellIndex: number
): number => {
  let low = 0
  let high = cells.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const cell = cells[mid]!
    if (cell.cellIndex === cellIndex) return mid
    if (cell.cellIndex < cellIndex) {
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return -1
}

export const cellsAroundIndex = (
  document: NotebookVirtualDocument,
  cellIndex: number
):
  | {
      readonly current: NotebookCellDocument
      readonly previous: NotebookCellDocument | undefined
    }
  | undefined => {
  const position = cellPositionOfIndex(document.cells, cellIndex)
  if (position < 0) return undefined
  return {
    current: document.cells[position]!,
    previous: position > 0 ? document.cells[position - 1] : undefined
  }
}

export const toCellPosition = (
  document: NotebookVirtualDocument,
  line: number,
  character: number
): CellPosition | undefined => {
  const cell = cellCoveringLine(document.cells, line)
  if (!cell) return undefined
  return {
    cellIndex: cell.cellIndex,
    line: line - cell.startLine,
    character
  }
}

export const toVirtualPosition = (
  document: NotebookVirtualDocument,
  cellIndex: number,
  line: number,
  character: number
): VirtualPosition | undefined => {
  const position = cellPositionOfIndex(document.cells, cellIndex)
  const cell = position >= 0 ? document.cells[position] : undefined
  if (!cell || line < 0 || line >= cell.lineCount) return undefined
  return { line: cell.startLine + line, character }
}

export const makePositionMapper = (
  document: NotebookVirtualDocument
): PositionMapper => ({
  toCellPosition: (line, character) => toCellPosition(document, line, character),
  toVirtualPosition: (cellIndex, line, character) =>
    toVirtualPosition(document, cellIndex, line, character)
})
