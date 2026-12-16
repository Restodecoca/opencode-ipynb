import type { ToolAttachment } from "../tool.js"
import { canonicalBase64Payload } from "./mime.js"

const EXTENSION_BY_MIME = new Map<string, string>([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/gif", "gif"],
  ["image/svg+xml", "svg"],
  ["image/webp", "webp"],
  ["image/bmp", "bmp"]
])

export const pickExtensionForMime = (mime: string): string | undefined => {
  return EXTENSION_BY_MIME.get(mime.toLowerCase())
}

export const formatAttachment = (
  mime: string,
  payload: string,
  filename?: string
): ToolAttachment => {
  const ext = pickExtensionForMime(mime)
  const isRawSvg =
    mime.toLowerCase() === "image/svg+xml" &&
    (payload.includes("<svg") || payload.includes("<?xml"))
  const base64 = isRawSvg
    ? Buffer.from(payload, "utf8").toString("base64")
    : canonicalBase64Payload(payload)
  return {
    type: "file",
    mime,
    url: `data:${mime};base64,${base64}`,
    filename: filename ?? `image${ext ? `.${ext}` : ""}`
  }
}
