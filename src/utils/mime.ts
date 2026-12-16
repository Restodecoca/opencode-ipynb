const ATTACHABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp"
])

export const isImageMime = (mime: string): boolean =>
  mime.toLowerCase().startsWith("image/")

export const normalizeBase64Payload = (value: string): string => {
  const trimmed = value.trim()
  const dataUri = /^data:[^,]*;base64,/i.exec(trimmed)
  const payload = dataUri === null ? trimmed : trimmed.slice(dataUri[0].length)
  return payload
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/")
}

export const canonicalBase64Payload = (value: string): string => {
  const normalized = normalizeBase64Payload(value)
  const unpadded = normalized.replace(/=+$/, "")
  const remainder = unpadded.length % 4
  if (remainder === 1) return normalized
  return remainder === 0 ? unpadded : `${unpadded}${"=".repeat(4 - remainder)}`
}

export const estimateBase64Bytes = (data: string): number => {
  const payload = normalizeBase64Payload(data)
  if (!payload) {
    return 0
  }
  const len = payload.length
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((len * 3) / 4) - padding)
}

export const imagePayloadBytes = (mime: string, value: string): number =>
  mime.toLowerCase() === "image/svg+xml" && value.trimStart().startsWith("<")
    ? Buffer.byteLength(value, "utf8")
    : estimateBase64Bytes(value)

export const humanBytes = (n: number): string => {
  if (n < 1024) {
    return `${n} B`
  }
  if (n < 1024 * 1024) {
    return `${(n / 1024).toFixed(1)} KB`
  }
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

export const isAttachableImageMime = (mime: string): boolean =>
  ATTACHABLE_IMAGE_MIMES.has(mime.toLowerCase())
