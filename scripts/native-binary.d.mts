export const MACOS_DEPLOYMENT_TARGET: string
export interface NativePlatform {
  readonly tag: string
  readonly path: string
  readonly format: "elf" | "macho" | "pe"
  readonly arch: "x64" | "arm64" | "universal"
}
export const NATIVE_PLATFORMS: ReadonlyArray<NativePlatform>
export const SUPPORTED_NATIVE_TAGS: ReadonlySet<string>
export const hostNativeTag: (
  platform?: string,
  arch?: string
) => string | undefined
export const validateNativeBuffer: (
  buffer: Buffer,
  tag: string,
  options?: { readonly requireUniversal?: boolean }
) => ReadonlyArray<string>
export const verifyNativeFile: (
  file: string,
  tag: string,
  options?: { readonly requireUniversal?: boolean }
) => ReadonlyArray<string>
