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
  readonly document: string
  readonly metadata?: Record<string, unknown>
}

export interface LspNotebookDocument {
  readonly uri: string
  readonly notebookType: string
  readonly version: number
  readonly cells: ReadonlyArray<LspNotebookCell>
  readonly metadata?: Record<string, unknown>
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
  readonly document: {
    readonly uri: string
    readonly version: number
  }
  readonly changes: ReadonlyArray<{ readonly text: string }>
}

export interface NotebookDocumentChangeEvent {
  readonly cells?: {
    readonly structure?: NotebookDocumentCellStructureChange
    readonly data?: ReadonlyArray<LspNotebookCell>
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

const nonBlankString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined

const languageIdFor = (notebook: NotebookLike): string => {
  const languageInfo = notebook.metadata.language_info as
    | { name?: unknown }
    | undefined
  const kernelspec = notebook.metadata.kernelspec as
    | { language?: unknown }
    | undefined
  const name =
    nonBlankString(languageInfo?.name) ??
    nonBlankString(kernelspec?.language) ??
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
  if (typeof languageInfo?.file_extension === "string") {
    const extension = languageInfo.file_extension.trim()
    if (extension.length > 0) return extension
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
  return id === undefined
    ? `${notebookUri}#cell-index=${cellIndex}`
    : `${notebookUri}#cell-id=${encodeURIComponent(id)}`
}

const languageIdForCell = (
  type: NotebookCellDocument["cellType"],
  notebookLanguage: string
): string => {
  if (type === "markdown") return "markdown"
  if (type === "raw") return "plaintext"
  return notebookLanguage
}

interface SourceCell {
  readonly cellIndex: number
  readonly cellType: NotebookCellDocument["cellType"]
  readonly languageId: string
  readonly text: string
}

const countLines = (text: string): number => {
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1
  }
  return lines
}

const sourceCells = (
  notebook: NotebookLike,
  includeMarkdown: boolean
): ReadonlyArray<SourceCell> => {
  const languageId = languageIdFor(notebook)
  const records: SourceCell[] = []
  notebook.cells.forEach((cell, cellIndex) => {
    const type = cellType(cell)
    if (type !== "code" && !includeMarkdown) return
    const text = sourceOf(cell)
    records.push({
      cellIndex,
      cellType: type,
      languageId: languageIdForCell(type, languageId),
      text
    })
  })
  return records
}

export const buildNotebookVirtualDocument = (
  notebook: NotebookLike,
  options: VirtualDocumentOptions = {}
): NotebookVirtualDocument => {
  const cells: NotebookCellDocument[] = []
  const languageId = languageIdFor(notebook)
  const kernelName = kernelNameFor(notebook)
  const fileExtension = fileExtensionFor(notebook)
  let nextLine = 0
  const records = sourceCells(notebook, options.includeMarkdown === true)
  for (const record of records) {
    const startLine = nextLine
    const uri = options.cellUri?.(record.cellIndex)
    const lineCount = countLines(record.text)
    cells.push({
      cellIndex: record.cellIndex,
      cellType: record.cellType,
      languageId: record.languageId,
      text: record.text,
      ...(uri === undefined ? {} : { uri }),
      startLine,
      endLine: startLine + lineCount,
      lineCount
    })
    nextLine = startLine + lineCount
  }
  return {
    filePath: options.filePath ?? "",
    ...(options.notebookUri === undefined ? {} : { notebookUri: options.notebookUri }),
    languageId,
    ...(fileExtension === undefined ? {} : { fileExtension }),
    ...(kernelName === undefined ? {} : { kernelName }),
    ...(options.pythonPath === undefined ? {} : { pythonPath: options.pythonPath }),
    text: records.map((record) => record.text).join("\n"),
    cells
  }
}

const MAX_LSP_INTEGER = 2_147_483_647

const validateVersion = (version: number, label: string): void => {
  if (
    !Number.isSafeInteger(version) ||
    version < 0 ||
    version > MAX_LSP_INTEGER
  ) {
    throw new RangeError(`${label} must be an integer between 0 and ${MAX_LSP_INTEGER}`)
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

interface NotebookDocumentParts {
  readonly open: NotebookDocumentOpenParams
  readonly records: ReadonlyArray<SourceCell>
  readonly uris: ReadonlyArray<string>
  readonly notebookUri: string
  readonly directory: {
    readonly languageId: string
    readonly fileExtension?: string | undefined
    readonly kernelName?: string | undefined
    readonly pythonPath?: string | undefined
  }
}

const buildNotebookDocumentParts = (
  notebook: NotebookLike,
  options: NotebookDocumentOptions
): NotebookDocumentParts => {
  const notebookUri = notebookUriFor(options)
  const notebookType = options.notebookType ?? "jupyter-notebook"
  if (notebookType.length === 0) {
    throw new Error("notebookType must not be empty")
  }
  const version = options.version ?? 0
  const cellVersion = options.cellVersion ?? version
  validateVersion(version, "notebook version")
  validateVersion(cellVersion, "cell version")
  const records = sourceCells(notebook, options.includeMarkdown ?? true)
  const usedUris = new Set<string>()
  const uris = records.map((record) => {
    const custom = options.cellUri?.(record.cellIndex)
    const preferred =
      custom ??
      defaultNotebookCellUri(
        notebookUri,
        notebook.cells[record.cellIndex]!,
        record.cellIndex
      )
    if (preferred.length === 0) {
      throw new Error("notebook cell URI must not be empty")
    }
    if (!usedUris.has(preferred)) {
      usedUris.add(preferred)
      return preferred
    }
    if (custom !== undefined) {
      throw new Error(`duplicate notebook cell URI: ${preferred}`)
    }
    const fallback = `${notebookUri}#cell-index=${record.cellIndex}`
    if (usedUris.has(fallback)) {
      throw new Error(`duplicate notebook cell URI: ${fallback}`)
    }
    usedUris.add(fallback)
    return fallback
  })
  const lspCells: ReadonlyArray<LspNotebookCell> = records.map((record, index) => ({
    kind: record.cellType === "code" ? 2 : 1,
    document: uris[index]!
  }))
  const cellTextDocuments: ReadonlyArray<LspTextDocumentItem> = records.map(
    (record, index) => ({
      uri: uris[index]!,
      languageId: record.languageId,
      version: cellVersion,
      text: record.text
    })
  )
  return {
    open: {
      notebookDocument: {
        uri: notebookUri,
        notebookType,
        version,
        cells: lspCells
      },
      cellTextDocuments
    },
    records,
    uris,
    notebookUri,
    directory: {
      languageId: languageIdFor(notebook),
      fileExtension: fileExtensionFor(notebook),
      kernelName: kernelNameFor(notebook),
      pythonPath: options.pythonPath
    }
  }
}

export const buildNotebookDocumentOpenParams = (
  notebook: NotebookLike,
  options: NotebookDocumentOptions = {}
): NotebookDocumentOpenParams => buildNotebookDocumentParts(notebook, options).open

export const buildNotebookDocument = (
  notebook: NotebookLike,
  options: NotebookDocumentOptions = {}
): NotebookDocumentSnapshot => {
  const parts = buildNotebookDocumentParts(notebook, options)
  const cells: NotebookCellDocument[] = []
  let nextLine = 0
  parts.records.forEach((record, index) => {
    const startLine = nextLine
    const lineCount = countLines(record.text)
    cells.push({
      cellIndex: record.cellIndex,
      cellType: record.cellType,
      languageId: record.languageId,
      text: record.text,
      uri: parts.uris[index]!,
      startLine,
      endLine: startLine + lineCount,
      lineCount
    })
    nextLine = startLine + lineCount
  })
  return {
    ...parts.open,
    virtualDocument: {
      filePath: options.filePath ?? "",
      notebookUri: parts.notebookUri,
      languageId: parts.directory.languageId,
      ...(parts.directory.fileExtension === undefined
        ? {}
        : { fileExtension: parts.directory.fileExtension }),
      ...(parts.directory.kernelName === undefined
        ? {}
        : { kernelName: parts.directory.kernelName }),
      ...(parts.directory.pythonPath === undefined
        ? {}
        : { pythonPath: parts.directory.pythonPath }),
      text: parts.records.map((record) => record.text).join("\n"),
      cells
    }
  }
}

interface NotebookTextState {
  readonly cells: ReadonlyArray<LspNotebookCell>
  readonly documents: ReadonlyMap<string, LspTextDocumentItem>
}

const validateNotebookTextState = (
  params: NotebookDocumentOpenParams,
  label: string
): NotebookTextState => {
  const uri = params.notebookDocument.uri
  if (typeof uri !== "string" || uri.length === 0) {
    throw new Error(`${label} notebook URI must not be empty`)
  }
  if (
    typeof params.notebookDocument.notebookType !== "string" ||
    params.notebookDocument.notebookType.length === 0
  ) {
    throw new Error(`${label} notebookType must not be empty`)
  }
  const cellUris = new Set<string>()
  for (const cell of params.notebookDocument.cells) {
    if (cell.kind !== 1 && cell.kind !== 2) {
      throw new Error(`${label} contains a cell with an invalid kind`)
    }
    if (typeof cell.document !== "string" || cell.document.length === 0) {
      throw new Error(`${label} contains a cell without a URI`)
    }
    if (cellUris.has(cell.document)) {
      throw new Error(`${label} contains duplicate cell URI: ${cell.document}`)
    }
    cellUris.add(cell.document)
  }
  const documents = new Map<string, LspTextDocumentItem>()
  for (const document of params.cellTextDocuments) {
    if (typeof document.uri !== "string" || document.uri.length === 0) {
      throw new Error(`${label} contains a text document without a URI`)
    }
    if (documents.has(document.uri)) {
      throw new Error(`${label} contains duplicate text document URI: ${document.uri}`)
    }
    if (!cellUris.has(document.uri)) {
      throw new Error(
        `${label} contains a text document without a notebook cell: ${document.uri}`
      )
    }
    if (
      typeof document.languageId !== "string" ||
      document.languageId.length === 0
    ) {
      throw new Error(
        `${label} contains a text document without a languageId: ${document.uri}`
      )
    }
    if (typeof document.text !== "string") {
      throw new Error(`${label} contains a text document without text: ${document.uri}`)
    }
    validateVersion(document.version, `${label} cell document version`)
    documents.set(document.uri, document)
  }
  for (const cellUri of cellUris) {
    if (!documents.has(cellUri)) {
      throw new Error(`${label} is missing a text document for cell ${cellUri}`)
    }
  }
  return { cells: params.notebookDocument.cells, documents }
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
  const previousState = validateNotebookTextState(previous, "previous notebook document")
  const nextState = validateNotebookTextState(next, "next notebook document")
  for (const [uri, nextDocument] of nextState.documents) {
    const previousDocument = previousState.documents.get(uri)
    if (previousDocument === undefined) continue
    if (nextDocument.version < previousDocument.version) {
      throw new RangeError(
        `cell text document version for ${uri} must not decrease`
      )
    }
    if (
      (nextDocument.text !== previousDocument.text ||
        nextDocument.languageId !== previousDocument.languageId) &&
      nextDocument.version <= previousDocument.version
    ) {
      throw new RangeError(
        `cell text document version for ${uri} must increase when its content changes`
      )
    }
  }
  const previousCells = previousState.cells
  const nextCells = nextState.cells

  let prefix = 0
  while (
    prefix < previousCells.length &&
    prefix < nextCells.length &&
    previousCells[prefix]!.document === nextCells[prefix]!.document
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < previousCells.length - prefix &&
    suffix < nextCells.length - prefix &&
    previousCells[previousCells.length - 1 - suffix]!.document ===
      nextCells[nextCells.length - 1 - suffix]!.document
  ) {
    suffix += 1
  }
  const previousMiddle = previousCells.slice(prefix, previousCells.length - suffix)
  const nextMiddle = nextCells.slice(prefix, nextCells.length - suffix)
  const structureChanged =
    previousMiddle.length > 0 || nextMiddle.length > 0

  const nextUris = new Set(nextCells.map((cell) => cell.document))
  const previousUris = new Set(previousCells.map((cell) => cell.document))
  const didClose = structureChanged
    ? previousMiddle
        .map((cell) => cell.document)
        .filter((uri) => !nextUris.has(uri))
        .map((uri) => ({ uri }))
    : []
  const didOpen = structureChanged
    ? nextMiddle
        .map((cell) => cell.document)
        .filter((uri) => !previousUris.has(uri))
        .map((uri) => ({ ...nextState.documents.get(uri)! }))
    : []
  const previousByUri = new Map(
    previousCells.map((cell) => [cell.document, cell])
  )
  const data: LspNotebookCell[] = []
  for (const cell of nextCells) {
    const previousCell = previousByUri.get(cell.document)
    if (previousCell === undefined) continue
    const previousDocument = previousState.documents.get(cell.document)!
    const nextDocument = nextState.documents.get(cell.document)!
    if (
      previousCell.kind !== cell.kind ||
      previousDocument.languageId !== nextDocument.languageId
    ) {
      data.push(cell)
    }
  }
  const textContent: NotebookDocumentTextContentChange[] = []
  for (const cell of nextCells) {
    const previousDocument = previousState.documents.get(cell.document)
    if (previousDocument === undefined) continue
    const nextDocument = nextState.documents.get(cell.document)!
    if (
      previousDocument.text !== nextDocument.text ||
      previousDocument.languageId !== nextDocument.languageId
    ) {
      textContent.push({
        document: {
          uri: cell.document,
          version: nextDocument.version
        },
        changes: [{ text: nextDocument.text }]
      })
    }
  }
  const cellsChange: {
    structure?: NotebookDocumentCellStructureChange
    data?: ReadonlyArray<LspNotebookCell>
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
  if (data.length > 0) cellsChange.data = data
  if (textContent.length > 0) cellsChange.textContent = textContent
  return {
    notebookDocument: {
      uri: next.notebookDocument.uri,
      version: nextVersion
    },
    change:
      structureChanged || data.length > 0 || textContent.length > 0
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
