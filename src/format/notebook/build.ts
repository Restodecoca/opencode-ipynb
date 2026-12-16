import { randomUUID } from "node:crypto"
import type {
  CellRaw,
  CodeCellRaw,
  MarkdownCellRaw,
  RawCellRaw
} from "../../domain/cell.js"
import {
  NotebookSchema,
  type NotebookRaw
} from "../../domain/notebook.js"

export type CreateCellType = "code" | "markdown" | "raw"

export interface CreateCellSpec {
  readonly cellType: CreateCellType
  readonly source: string
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly tags?: ReadonlyArray<string> | undefined
}

export interface NotebookBuildSpec {
  readonly kernel?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly cells: ReadonlyArray<CreateCellSpec>
}

export interface NotebookBuildResult {
  readonly notebook: NotebookRaw
  readonly kernel: string
  readonly hasCodeCells: boolean
  readonly cellCounts: Readonly<Record<CreateCellType, number>>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const displayNameFor = (kernel: string): string => {
  const lower = kernel.toLowerCase()
  if (lower === "python3") return "Python 3"
  const match = /^python(\d+(?:\.\d+)*)$/.exec(lower)
  return match === null ? kernel : `Python ${match[1]}`
}

const languageFor = (kernel: string): string | undefined => {
  const lower = kernel.toLowerCase()
  if (lower.startsWith("python")) return "python"
  if (lower === "ir") return "R"
  return undefined
}

const cellMetadataFor = (cell: CreateCellSpec): Record<string, unknown> => {
  const metadata: Record<string, unknown> = { ...(cell.metadata ?? {}) }
  if (cell.tags !== undefined) metadata.tags = [...cell.tags]
  return metadata
}

const buildCell = (cell: CreateCellSpec): CellRaw => {
  const id = randomUUID()
  const metadata = cellMetadataFor(cell)
  if (cell.cellType === "code") {
    const built: CodeCellRaw = {
      cell_type: "code",
      execution_count: null,
      id,
      metadata,
      outputs: [],
      source: cell.source
    }
    return built
  }
  if (cell.cellType === "markdown") {
    const built: MarkdownCellRaw = {
      cell_type: "markdown",
      id,
      metadata,
      source: cell.source
    }
    return built
  }
  const built: RawCellRaw = {
    cell_type: "raw",
    id,
    metadata,
    source: cell.source
  }
  return built
}

export const buildNotebook = (spec: NotebookBuildSpec): NotebookBuildResult => {
  const sourceMetadata = spec.metadata ?? {}
  const metadata: Record<string, unknown> = { ...sourceMetadata }
  const existingKernelSpec = isRecord(metadata.kernelspec) ? metadata.kernelspec : {}
  const requestedKernel = spec.kernel?.trim()
  const existingKernelName =
    typeof existingKernelSpec.name === "string" ? existingKernelSpec.name.trim() : ""
  const kernel = requestedKernel !== undefined && requestedKernel.length > 0
    ? requestedKernel
    : existingKernelName.length > 0
      ? existingKernelName
      : "python3"
  const explicitKernel = requestedKernel !== undefined && requestedKernel.length > 0
  const existingLanguage =
    typeof existingKernelSpec.language === "string" ? existingKernelSpec.language : undefined
  const inferredLanguage = languageFor(kernel)
  const language = explicitKernel
    ? inferredLanguage ??
      (requestedKernel?.toLowerCase() === existingKernelName.toLowerCase()
        ? existingLanguage
        : undefined)
    : existingLanguage ?? inferredLanguage
  const existingDisplay =
    typeof existingKernelSpec.display_name === "string" && !explicitKernel
      ? existingKernelSpec.display_name
      : undefined
  const kernelspec: Record<string, unknown> = {
    ...existingKernelSpec,
    name: kernel,
    display_name: existingDisplay ?? displayNameFor(kernel)
  }
  if (language === undefined) {
    delete kernelspec.language
  } else {
    kernelspec.language = language
  }
  metadata.kernelspec = kernelspec
  const existingLanguageInfo = isRecord(metadata.language_info)
    ? metadata.language_info
    : undefined
  const existingLanguageInfoName =
    typeof existingLanguageInfo?.name === "string" ? existingLanguageInfo.name : undefined
  if (language !== undefined) {
    if (
      existingLanguageInfo === undefined ||
      existingLanguageInfoName?.toLowerCase() !== language.toLowerCase()
    ) {
      metadata.language_info =
        language === "python"
          ? { name: "python", file_extension: ".py" }
          : { name: language }
    }
  } else if (
    explicitKernel &&
    existingLanguageInfo !== undefined &&
    existingLanguageInfoName?.toLowerCase() !== kernel.toLowerCase()
  ) {
    delete metadata.language_info
  }
  const cells = spec.cells.map(buildCell)
  const cellCounts: Record<CreateCellType, number> = {
    code: 0,
    markdown: 0,
    raw: 0
  }
  for (const cell of cells) cellCounts[cell.cell_type] += 1
  const notebook = NotebookSchema.parse({
    nbformat: 4,
    nbformat_minor: 5,
    metadata,
    cells
  })
  return {
    notebook,
    kernel,
    hasCodeCells: cellCounts.code > 0,
    cellCounts
  }
}
