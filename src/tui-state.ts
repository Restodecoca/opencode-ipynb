import type { KernelItem } from "./rpc.js"
import { sanitizeInline } from "./utils/markdown-safe.js"

export function isKernelEventForSession(sessionID: string, eventSessionID: string): boolean {
  return sessionID === eventSessionID
}

export function visibleKernel(
  kernel: KernelItem | undefined,
  filePath: string | undefined
): KernelItem | undefined {
  return kernel !== undefined && filePath !== undefined && kernel.filePath === filePath
    ? kernel
    : undefined
}

export function kernelSidebarText(kernel: KernelItem): string {
  const file = kernel.filePath.split(/[\\/]/).at(-1) ?? kernel.filePath
  return `${sanitizeInline(file)} · ${kernel.status === "disconnected" ? "disconnected" : "connected"} · ${kernel.kind}`
}

export function kernelStatusText(kernel: KernelItem): string {
  const file = kernel.filePath.split(/[\\/]/).at(-1) ?? kernel.filePath
  const version = kernel.languageVersion
    ? `${kernel.language ?? "Python"} ${kernel.languageVersion}`
    : kernel.language
  const instance = kernel.kernelSession
    ? `#${kernel.kernelSession.slice(0, 12)}`
    : kernel.kernelId
      ? `#${kernel.kernelId.slice(0, 12)}`
      : undefined
  return [
    sanitizeInline(file),
    version === undefined ? undefined : sanitizeInline(version),
    instance === undefined ? undefined : sanitizeInline(instance),
    kernel.kind,
    kernel.status
  ].filter((part): part is string => Boolean(part)).join(" · ")
}
