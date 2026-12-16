import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import * as path from "node:path"

export interface NativeStat {
  readonly dev: number
  readonly ino: number
  readonly devBig?: bigint | undefined
  readonly inoBig?: bigint | undefined
  readonly size: number
  readonly nlink: number
  readonly mode: number
  readonly uid: number
  readonly mtimeMs: number
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
}

export interface NativeFsAddon {
  openDir(target: string): bigint
  openDirAt(root: bigint, relative: string, create: boolean, mode?: number): bigint
  openTemp(dir: bigint, name: string, mode: number): bigint
  openExistingAt(dir: bigint, name: string): bigint
  closeHandle(handle: bigint): void
  writeAll(handle: bigint, data: Uint8Array): void
  readAll(handle: bigint, maxBytes?: number): Buffer
  fsyncFd(handle: bigint): void
  fchmodFd(handle: bigint, mode: number): void
  fstatFd(handle: bigint): NativeStat
  statAt(dir: bigint, name: string): NativeStat
  renameAt(dir: bigint, oldName: string, newName: string, replace: boolean): void
  unlinkAt(dir: bigint, name: string): void
  removeDirAt(dir: bigint, name: string): void
  listDir(dir: bigint): ReadonlyArray<string>
  dirPath(dir: bigint): string
  createJobObject(name?: string): bigint
  openJobObject(name: string): bigint
  assignProcessToJobObject(job: bigint, pid: number): void
  terminateJobObject(job: bigint, exitCode?: number): void
  closeJobObject(job: bigint): void
}

const SUPPORTED_TAGS = new Set([
  "linux-x64",
  "linux-arm64",
  "darwin",
  "win32-x64"
])

const nativeTag = (): string => {
  if (process.platform === "darwin") {
    if (process.arch !== "x64" && process.arch !== "arm64") {
      throw new Error(`unsupported platform for native filesystem addon: darwin-${process.arch}`)
    }
    return "darwin"
  }
  const tag = `${process.platform}-${process.arch}`
  if (!SUPPORTED_TAGS.has(tag)) {
    throw new Error(`unsupported platform for native filesystem addon: ${tag}`)
  }
  return tag
}

const packageRoot = (): string => {
  let current = path.resolve(import.meta.dir)
  for (;;) {
    if (existsSync(path.join(current, "package.json"))) return current
    const parent = path.dirname(current)
    if (parent === current) {
      throw new Error("could not locate the opencode-ipynb package root")
    }
    current = parent
  }
}

const loadAddon = (): NativeFsAddon => {
  const tag = nativeTag()
  const require = createRequire(import.meta.url)
  const candidate = path.join(
    packageRoot(),
    "native",
    "build",
    tag,
    "opencode_ipynb_native.node"
  )
  if (existsSync(candidate)) {
    return require(candidate) as NativeFsAddon
  }
  throw new Error(
    `native filesystem addon is not built; run "bun run build:native" (looked in: ${candidate})`
  )
}

let cached: NativeFsAddon | undefined

export const nativeFileSystem = (): NativeFsAddon => {
  if (cached === undefined) cached = loadAddon()
  return cached
}
