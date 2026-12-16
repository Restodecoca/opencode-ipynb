import { randomBytes } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { isMissingPathError } from "../utils/fs/fs-errors.js"
import { pathInside } from "../utils/paths.js"
import {
  isNativeErrorCode,
  openPinnedDirectoryNative,
  type NativePinnedDirectory,
  type NativeStat,
  writeFileAtRootNative
} from "../utils/fs/native-fs.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import { throwIfCancelled } from "../utils/abort.js"
import {
  activeSidecars,
  QUARANTINE_FILE,
  SIDECAR_FILE
} from "./sidecar.js"

export interface SidecarLeaseEntry {
  readonly path: string
  readonly hash: string
}

export interface SidecarLease {
  readonly version: 1
  readonly token: string
  readonly pid: number
  readonly start: string
  readonly sidecars: ReadonlyArray<SidecarLeaseEntry>
}

export interface LoadedSidecarLease {
  readonly file: string
  readonly lease: SidecarLease
}

export interface OwnerIdentity {
  readonly token: string
  readonly pid: number
  readonly start: string
}

const LEASE_FILE = /^(\d+)-([a-z][a-z0-9]*)-([0-9a-f]{16})\.json$/
const HASH = /^[0-9a-f]{64}$/
const MAX_LEASE_BYTES = 512 * 1024
const REGISTRY_SEGMENTS = [".opencode", "ipynb-lsp", "owners"] as const

const ownerIdentities = new WeakMap<object, Promise<OwnerIdentity>>()
let selfStartPromise: Promise<string> | undefined

const parseProcStart = (stat: string): string | undefined => {
  const close = stat.lastIndexOf(")")
  if (close < 0) return undefined
  const fields = stat.slice(close + 2).trim().split(/\s+/)
  return fields[19]
}

const readProcStart = async (
  pid: number,
  sink: WarningSink | undefined
): Promise<
  | { readonly kind: "found"; readonly start: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error" }
> => {
  if (process.platform !== "linux") return { kind: "missing" }
  try {
    const raw = await fsp.readFile(`/proc/${pid}/stat`, "utf8")
    const start = parseProcStart(raw)
    return start === undefined ? { kind: "error" } : { kind: "found", start }
  } catch (error) {
    if (isMissingPathError(error)) return { kind: "missing" }
    sink?.add(
      warningFrom("sidecar-cleanup", error, `reading /proc/${pid}/stat`)
    )
    return { kind: "error" }
  }
}

const selfStartIdentity = (
  sink: WarningSink | undefined
): Promise<string> => {
  if (process.platform !== "linux") {
    selfStartPromise ??= Promise.resolve(
      `x${randomBytes(6).toString("hex")}`
    )
    return selfStartPromise
  }
  selfStartPromise ??= (async () => {
    const result = await readProcStart(process.pid, sink)
    return result.kind === "found"
      ? `s${result.start}`
      : `x${randomBytes(6).toString("hex")}`
  })()
  return selfStartPromise
}

export const ownerIdentityFor = async (
  scope: object,
  sink?: WarningSink
): Promise<OwnerIdentity> => {
  const existing = ownerIdentities.get(scope)
  if (existing !== undefined) return existing
  const identity = (async (): Promise<OwnerIdentity> => {
    const start = await selfStartIdentity(sink)
    return {
      token: `${process.pid}-${start}-${randomBytes(8).toString("hex")}`,
      pid: process.pid,
      start
    }
  })()
  ownerIdentities.set(scope, identity)
  return identity
}

export const leaseFileForToken = (rootReal: string, token: string): string =>
  path.join(rootReal, ...REGISTRY_SEGMENTS, `${token}.json`)

type RegistryOpen =
  | { readonly kind: "opened"; readonly dir: NativePinnedDirectory }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" }

const closePinned = (
  dir: NativePinnedDirectory,
  sink: WarningSink | undefined
): void => {
  try {
    dir.close()
  } catch (error) {
    sink?.add(
      warningFrom("sidecar-cleanup", error, "closing sidecar lease directory")
    )
  }
}

const registryDirectoryPath = (rootReal: string): string =>
  path.join(rootReal, ...REGISTRY_SEGMENTS)

const openRegistryDirectory = async (
  rootReal: string,
  sink: WarningSink | undefined,
  create: boolean
): Promise<RegistryOpen> => {
  const directory = registryDirectoryPath(rootReal)
  try {
    const dir = await openPinnedDirectoryNative(rootReal, directory, {
      create,
      mode: 0o700,
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
    return { kind: "opened", dir }
  } catch (error) {
    if (!create && isNativeErrorCode(error, "ENOENT")) {
      return { kind: "missing" }
    }
    const reported = isNativeErrorCode(error, "ENOTDIR")
      ? new Error("sidecar lease path is not a directory")
      : error
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        reported,
        `inspecting sidecar lease directory ${directory}`
      )
    )
    return { kind: "failed" }
  }
}

export const relativeSidecarPath = (
  rootReal: string,
  target: string
): string | undefined => {
  const resolved = path.resolve(target)
  if (!pathInside(rootReal, resolved) || resolved === path.resolve(rootReal)) {
    return undefined
  }
  const relative = path.relative(rootReal, resolved)
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return undefined
  }
  return relative.split(path.sep).join("/")
}

export const resolveLeaseSidecarPath = (
  rootReal: string,
  relative: string
): string | undefined => {
  if (
    typeof relative !== "string" ||
    relative.length === 0 ||
    path.isAbsolute(relative)
  ) {
    return undefined
  }
  const resolved = path.resolve(rootReal, relative)
  if (!pathInside(rootReal, resolved) || resolved === path.resolve(rootReal)) {
    return undefined
  }
  const base = path.basename(resolved)
  if (!SIDECAR_FILE.test(base) && !QUARANTINE_FILE.test(base)) return undefined
  return resolved
}

const validateLease = (value: unknown, expectedToken: string): SidecarLease | undefined => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined
  }
  const record = value as Record<string, unknown>
  if (record.version !== 1) return undefined
  if (record.token !== expectedToken) return undefined
  if (
    typeof record.pid !== "number" ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0
  ) {
    return undefined
  }
  if (typeof record.start !== "string" || !/^[a-z][a-z0-9]*$/.test(record.start)) {
    return undefined
  }
  if (!Array.isArray(record.sidecars)) return undefined
  const sidecars: SidecarLeaseEntry[] = []
  for (const item of record.sidecars) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return undefined
    }
    const entry = item as Record<string, unknown>
    if (typeof entry.path !== "string" || typeof entry.hash !== "string") {
      return undefined
    }
    if (!HASH.test(entry.hash)) return undefined
    sidecars.push({ path: entry.path, hash: entry.hash })
  }
  return {
    version: 1,
    token: expectedToken,
    pid: record.pid,
    start: record.start,
    sidecars
  }
}

const leaseLocks = new Map<string, Promise<void>>()

const withLeaseLock = async <T>(
  key: string,
  task: () => Promise<T>
): Promise<T> => {
  const previous = leaseLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(
    () => gate,
    () => gate
  )
  leaseLocks.set(key, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (leaseLocks.get(key) === tail) leaseLocks.delete(key)
  }
}

const pendingQuarantines = new Map<string, Map<string, string>>()

const pendingLeaseKey = (rootReal: string, token: string): string =>
  `${path.resolve(rootReal)}\0${token}`

const ensurePendingQuarantineMap = (
  rootReal: string,
  token: string
): Map<string, string> => {
  const key = pendingLeaseKey(rootReal, token)
  const existing = pendingQuarantines.get(key)
  if (existing !== undefined) return existing
  const created = new Map<string, string>()
  pendingQuarantines.set(key, created)
  return created
}

export const pendingQuarantineEntries = (
  rootReal: string,
  token: string
): ReadonlyArray<SidecarLeaseEntry> => {
  const pending = pendingQuarantines.get(pendingLeaseKey(rootReal, token))
  if (pending === undefined) return []
  return [...pending.entries()].map(([entryPath, hash]) => ({
    path: entryPath,
    hash
  }))
}

const withPendingEntries = (
  rootReal: string,
  token: string,
  entries: ReadonlyArray<SidecarLeaseEntry>
): ReadonlyArray<SidecarLeaseEntry> => {
  const merged = new Map<string, string>()
  for (const entry of entries) merged.set(entry.path, entry.hash)
  for (const entry of pendingQuarantineEntries(rootReal, token)) {
    merged.set(entry.path, entry.hash)
  }
  return [...merged.entries()].map(([entryPath, hash]) => ({
    path: entryPath,
    hash
  }))
}

const writeOwnedLeaseUnlocked = async (
  rootReal: string,
  identity: OwnerIdentity,
  entries: ReadonlyArray<SidecarLeaseEntry>,
  sink: WarningSink | undefined,
  signal?: AbortSignal
): Promise<boolean> => {
  throwIfCancelled(signal)
  const registry = await openRegistryDirectory(rootReal, sink, true)
  if (registry.kind !== "opened") return false
  closePinned(registry.dir, sink)
  const sidecars = withPendingEntries(rootReal, identity.token, entries)
    .slice()
    .sort((left, right) => left.path.localeCompare(right.path))
  const data = JSON.stringify({
    version: 1,
    token: identity.token,
    pid: identity.pid,
    start: identity.start,
    sidecars
  } satisfies SidecarLease)
  const target = path.join(
    registryDirectoryPath(rootReal),
    `${identity.token}.json`
  )
  try {
    throwIfCancelled(signal)
    await writeFileAtRootNative({
      rootPath: rootReal,
      targetPath: target,
      content: data,
      mode: 0o600,
      directoryMode: 0o700,
      noFollowFinal: true,
      beforeRename: () => throwIfCancelled(signal),
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
    return true
  } catch (error) {
    if (signal?.aborted === true) throw error
    sink?.add(
      warningFrom("sidecar-cleanup", error, `writing sidecar lease ${target}`)
    )
    return false
  }
}

export const writeOwnedLease = (
  rootReal: string,
  identity: OwnerIdentity,
  entries: ReadonlyArray<SidecarLeaseEntry>,
  sink: WarningSink | undefined,
  signal?: AbortSignal
): Promise<boolean> =>
  withLeaseLock(path.resolve(leaseFileForToken(rootReal, identity.token)), () => {
    throwIfCancelled(signal)
    return writeOwnedLeaseUnlocked(rootReal, identity, entries, sink, signal)
  })

const readLeaseEntriesForToken = async (
  rootReal: string,
  token: string,
  sink: WarningSink | undefined
): Promise<ReadonlyArray<SidecarLeaseEntry> | undefined> => {
  const registry = await openRegistryDirectory(rootReal, sink, false)
  if (registry.kind === "missing") return []
  if (registry.kind !== "opened") return undefined
  const dir = registry.dir
  const name = `${token}.json`
  const file = path.join(registryDirectoryPath(rootReal), name)
  try {
    let stat: NativeStat
    try {
      stat = await dir.stat(name)
    } catch (error) {
      if (isMissingPathError(error)) return []
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
      return undefined
    }
    if (stat.isSymbolicLink || !stat.isFile || stat.nlink > 1) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error("refusing an unsafe sidecar lease file"),
          file
        )
      )
      return undefined
    }
    if (stat.size > MAX_LEASE_BYTES) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error(`sidecar lease exceeds ${MAX_LEASE_BYTES} bytes`),
          file
        )
      )
      return undefined
    }
    let bytes: Buffer
    try {
      bytes = await dir.read(name, MAX_LEASE_BYTES)
    } catch (error) {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `reading ${file}`))
      }
      return undefined
    }
    if (bytes.length !== stat.size) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error("sidecar lease changed while it was being read"),
          file
        )
      )
      return undefined
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString("utf8"))
    } catch (error) {
      sink?.add(warningFrom("sidecar-cleanup", error, `parsing ${file}`))
      return undefined
    }
    const lease = validateLease(parsed, token)
    if (lease === undefined) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error("invalid sidecar lease contents"),
          file
        )
      )
      return undefined
    }
    return lease.sidecars
  } finally {
    closePinned(dir, sink)
  }
}

export const retainPendingQuarantine = (
  rootReal: string,
  identity: OwnerIdentity,
  entry: SidecarLeaseEntry
): void => {
  ensurePendingQuarantineMap(rootReal, identity.token).set(entry.path, entry.hash)
}

export const releasePendingQuarantine = (
  rootReal: string,
  identity: OwnerIdentity,
  relativePath: string
): void => {
  const key = pendingLeaseKey(rootReal, identity.token)
  const pending = pendingQuarantines.get(key)
  if (pending === undefined) return
  pending.delete(relativePath)
  if (pending.size === 0) pendingQuarantines.delete(key)
}

const restorePendingMap = (
  rootReal: string,
  token: string,
  previous: ReadonlyMap<string, string>
): void => {
  const key = pendingLeaseKey(rootReal, token)
  if (previous.size === 0) {
    pendingQuarantines.delete(key)
    return
  }
  pendingQuarantines.set(key, new Map(previous))
}

export const registerPendingQuarantines = (
  rootReal: string,
  identity: OwnerIdentity,
  entries: ReadonlyArray<SidecarLeaseEntry>,
  sink: WarningSink | undefined
): Promise<boolean> =>
  withLeaseLock(path.resolve(leaseFileForToken(rootReal, identity.token)), async () => {
    const current = await readLeaseEntriesForToken(rootReal, identity.token, sink)
    if (current === undefined) return false
    const pending = ensurePendingQuarantineMap(rootReal, identity.token)
    const previous = new Map(pending)
    for (const entry of entries) pending.set(entry.path, entry.hash)
    const wrote = await writeOwnedLeaseUnlocked(rootReal, identity, current, sink)
    if (!wrote) restorePendingMap(rootReal, identity.token, previous)
    return wrote
  })

export const updatePendingQuarantines = (
  rootReal: string,
  identity: OwnerIdentity,
  removedPaths: ReadonlyArray<string>,
  entries: ReadonlyArray<SidecarLeaseEntry>,
  sink: WarningSink | undefined
): Promise<boolean> =>
  withLeaseLock(path.resolve(leaseFileForToken(rootReal, identity.token)), async () => {
    const current = await readLeaseEntriesForToken(rootReal, identity.token, sink)
    if (current === undefined) return false
    const pending = ensurePendingQuarantineMap(rootReal, identity.token)
    const previous = new Map(pending)
    for (const removed of removedPaths) pending.delete(removed)
    for (const entry of entries) pending.set(entry.path, entry.hash)
    const retained = current.filter(
      (entry) => !removedPaths.includes(entry.path)
    )
    const wrote = await writeOwnedLeaseUnlocked(rootReal, identity, retained, sink)
    if (!wrote) restorePendingMap(rootReal, identity.token, previous)
    return wrote
  })

export const readOwnerLeases = async (
  rootReal: string,
  sink: WarningSink | undefined
): Promise<ReadonlyArray<LoadedSidecarLease>> => {
  const registry = await openRegistryDirectory(rootReal, sink, false)
  if (registry.kind !== "opened") return []
  const dir = registry.dir
  try {
    let entries: ReadonlyArray<string>
    try {
      entries = await dir.list()
    } catch (error) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          error,
          `listing ${registryDirectoryPath(rootReal)}`
        )
      )
      return []
    }
    const loaded: LoadedSidecarLease[] = []
    for (const name of entries) {
      if (LEASE_FILE.exec(name) === null) continue
      const file = path.join(registryDirectoryPath(rootReal), name)
      let stat: NativeStat
      try {
        stat = await dir.stat(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
        }
        continue
      }
      if (stat.isSymbolicLink || !stat.isFile || stat.nlink > 1) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            new Error("refusing an unsafe sidecar lease file"),
            file
          )
        )
        continue
      }
      if (stat.size > MAX_LEASE_BYTES) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            new Error(`sidecar lease exceeds ${MAX_LEASE_BYTES} bytes`),
            file
          )
        )
        continue
      }
      let bytes: Buffer
      try {
        bytes = await dir.read(name, MAX_LEASE_BYTES)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(warningFrom("sidecar-cleanup", error, `reading ${file}`))
        }
        continue
      }
      if (bytes.length !== stat.size) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            new Error("sidecar lease changed while it was being read"),
            file
          )
        )
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(bytes.toString("utf8"))
      } catch (error) {
        sink?.add(warningFrom("sidecar-cleanup", error, `parsing ${file}`))
        continue
      }
      const expectedToken = name.slice(0, -".json".length)
      const lease = validateLease(parsed, expectedToken)
      if (lease === undefined) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            new Error("invalid sidecar lease contents"),
            file
          )
        )
        continue
      }
      loaded.push({ file, lease })
    }
    return loaded
  } finally {
    closePinned(dir, sink)
  }
}

const removeLeaseFileInRoot = async (
  rootReal: string,
  name: string,
  sink: WarningSink | undefined
): Promise<boolean> => {
  const registry = await openRegistryDirectory(rootReal, sink, false)
  if (registry.kind === "missing") return true
  if (registry.kind === "failed") return false
  const dir = registry.dir
  try {
    try {
      await dir.unlink(name)
      return true
    } catch (error) {
      if (isMissingPathError(error)) return true
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          error,
          `removing sidecar lease ${path.join(registryDirectoryPath(rootReal), name)}`
        )
      )
      return false
    }
  } finally {
    closePinned(dir, sink)
  }
}

const parseLeaseFilePath = (
  file: string
): { readonly rootReal: string; readonly name: string } | undefined => {
  const absolute = path.resolve(file)
  const owners = path.dirname(absolute)
  const lsp = path.dirname(owners)
  const opencode = path.dirname(lsp)
  const rootReal = path.dirname(opencode)
  if (
    path.basename(owners) !== "owners" ||
    path.basename(lsp) !== "ipynb-lsp" ||
    path.basename(opencode) !== ".opencode"
  ) {
    return undefined
  }
  const name = path.basename(absolute)
  if (name.length === 0 || name === "." || name === "..") return undefined
  return { rootReal, name }
}

const removeLeaseFileUnlocked = async (
  file: string,
  sink: WarningSink | undefined
): Promise<boolean> => {
  const parsed = parseLeaseFilePath(file)
  if (parsed === undefined) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        new Error("invalid sidecar lease path"),
        file
      )
    )
    return false
  }
  return removeLeaseFileInRoot(parsed.rootReal, parsed.name, sink)
}

export const removeLeaseFile = (
  file: string,
  sink: WarningSink | undefined
): Promise<boolean> =>
  withLeaseLock(path.resolve(file), () => removeLeaseFileUnlocked(file, sink))

export const syncScopeLease = async (
  scope: object,
  rootReal: string,
  sink: WarningSink | undefined,
  signal?: AbortSignal
): Promise<void> => {
  throwIfCancelled(signal)
  const identity = await ownerIdentityFor(scope, sink)
  const file = leaseFileForToken(rootReal, identity.token)
  await withLeaseLock(path.resolve(file), async () => {
    throwIfCancelled(signal)
    const tracked = activeSidecars.get(scope)?.get(rootReal)
    const entries: SidecarLeaseEntry[] = []
    if (tracked !== undefined) {
      for (const [safeTarget, hash] of tracked) {
        const base = path.basename(safeTarget)
        if (!SIDECAR_FILE.test(base) && !QUARANTINE_FILE.test(base)) continue
        const relative = relativeSidecarPath(rootReal, safeTarget)
        if (relative === undefined) continue
        entries.push({ path: relative, hash })
      }
    }
    throwIfCancelled(signal)
    if (withPendingEntries(rootReal, identity.token, entries).length === 0) {
      await removeLeaseFileInRoot(rootReal, `${identity.token}.json`, sink)
      return
    }
    await writeOwnedLeaseUnlocked(rootReal, identity, entries, sink, signal)
  })
}

export const isLeaseOwnerAlive = async (
  lease: Pick<SidecarLease, "pid" | "start">,
  sink: WarningSink | undefined
): Promise<boolean> => {
  if (!Number.isSafeInteger(lease.pid) || lease.pid <= 0) return false
  const selfStart = await selfStartIdentity(sink)
  if (lease.pid === process.pid) return lease.start === selfStart
  if (process.platform === "linux" && lease.start.startsWith("s")) {
    const result = await readProcStart(lease.pid, sink)
    if (result.kind === "found") return `s${result.start}` === lease.start
    if (result.kind === "missing") return false
    return true
  }
  try {
    process.kill(lease.pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    if (code === "EPERM") return true
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        error,
        `checking sidecar lease owner process ${lease.pid}`
      )
    )
    return true
  }
}

export const removeEmptyLeaseRegistry = async (
  rootReal: string,
  sink: WarningSink | undefined
): Promise<void> => {
  const parentPath = path.join(rootReal, ".opencode", "ipynb-lsp")
  let parent: NativePinnedDirectory
  try {
    parent = await openPinnedDirectoryNative(rootReal, parentPath, {
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
  } catch (error) {
    if (isNativeErrorCode(error, "ENOENT")) return
    const reported = isNativeErrorCode(error, "ENOTDIR")
      ? new Error("sidecar lease path is not a directory")
      : error
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        reported,
        `inspecting sidecar lease path ${parentPath}`
      )
    )
    return
  }
  try {
    try {
      await parent.removeDir("owners")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") return
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          error,
          `removing ${registryDirectoryPath(rootReal)}`
        )
      )
    }
  } finally {
    closePinned(parent, sink)
  }
}
