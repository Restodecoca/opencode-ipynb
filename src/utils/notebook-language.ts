export interface NotebookLanguageMetadata {
  readonly language_info?: unknown
  readonly kernelspec?: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const metadataLanguage = (
  metadata: NotebookLanguageMetadata | undefined
): string | undefined => {
  if (metadata === undefined) return undefined
  const info = metadata.language_info
  if (isRecord(info) && typeof info.name === "string") {
    const trimmed = info.name.trim()
    if (trimmed.length > 0) return trimmed
  }
  const spec = metadata.kernelspec
  if (isRecord(spec) && typeof spec.language === "string") {
    const trimmed = spec.language.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

export const fenceLanguage = (language: string | undefined): string => {
  if (language === undefined) return "python"
  const trimmed = language.trim()
  if (trimmed.length === 0) return "python"
  const lower = trimmed.toLowerCase()
  if (lower === "python3" || lower === "python 3" || lower === "ipython") {
    return "python"
  }
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_+#.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return cleaned.length > 0 ? cleaned : "python"
}

export const notebookFenceLanguage = (
  metadata: NotebookLanguageMetadata | undefined
): string => fenceLanguage(metadataLanguage(metadata))
