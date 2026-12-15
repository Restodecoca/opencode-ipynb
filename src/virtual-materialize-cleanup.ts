import { randomBytes } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { isMissingPathError } from "./utils/fs-errors.js"
import { MAX_NOTEBOOK_BYTES } from "./utils/limits.js"
import {
  openPinnedDirectoryNative,
  type NativePinnedDirectory,
  type NativeStat
} from "./utils/native-fs.js"
import { pathInside } from "./utils/paths.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"
import {
  activeSidecars,
  contentHash,
  defaultSidecarScope,
  LEGACY_DIRECTORY,
  LEGACY_FILE,
  MAX_AGE_MS,
  QUARANTINE_FILE,
  SIDECAR_FILE,
  trackedByOtherScope,
  type CleanupOptions
} from "./virtual-materialize-sidecar.js"
import {
  isLeaseOwnerAlive,
  leaseFileForToken,
  ownerIdentityFor,
  readOwnerLeases,
  relativeSidecarPath,
  removeEmptyLeaseRegistry,
  removeLeaseFile,
  resolveLeaseSidecarPath,
  writeOwnedLease,
  type LoadedSidecarLease,
  type SidecarLeaseEntry
} from "./virtual-materialize-lease.js"

const cleanupLegacyDirectory = async (
  rootReal: string,
  sink: WarningSink | undefined
): Promise<void> => {
  const directory = path.join(rootReal, LEGACY_DIRECTORY)
  const stat = await fsp.lstat(directory).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${directory}`))
    }
    return undefined
  })
  if (stat === undefined) return
  if (stat.isSymbolicLink()) {
    await fsp.rm(directory, { force: true })
    return
  }
  const real = await fsp.realpath(directory).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${directory}`))
    }
    return undefined
  })
  if (real === undefined || !pathInside(rootReal, real)) {
    throw new Error(`Refusing to clean a materialized directory outside the worktree`)
  }
  const now = Date.now()
  const entries = await fsp.readdir(real, { withFileTypes: true }).catch((error: unknown) => {
    sink?.add(warningFrom("sidecar-cleanup", error, `listing ${real}`))
    return []
  })
  await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          (LEGACY_FILE.test(entry.name) || entry.name.endsWith(".tmp"))
      )
      .map(async (entry) => {
        const file = path.join(real, entry.name)
        const info = await fsp.stat(file).catch((error: unknown) => {
          if (!isMissingPathError(error)) {
            sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
          }
          return undefined
        })
        if (info !== undefined && now - info.mtimeMs > MAX_AGE_MS) {
          await fsp.rm(file, { force: true }).catch((error: unknown) => {
            sink?.add(warningFrom("sidecar-cleanup", error, `removing ${file}`))
          })
        }
      })
  )
  await fsp.rmdir(real).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOTEMPTY" && code !== "ENOENT") {
      sink?.add(warningFrom("sidecar-cleanup", error, `removing ${real}`))
    }
  })
  await fsp.rmdir(path.dirname(real)).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== "ENOTEMPTY" && code !== "ENOENT") {
      sink?.add(
        warningFrom("sidecar-cleanup", error, `removing ${path.dirname(real)}`)
      )
    }
  })
}

type SidecarRemoval = "removed" | "skipped" | "failed"

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

export const sidecarCleanupOps = {
  stat: async (dir: NativePinnedDirectory, name: string): Promise<NativeStat> =>
    dir.stat(name),
  read: async (dir: NativePinnedDirectory, name: string): Promise<Buffer> =>
    dir.read(name),
  rename: async (
    dir: NativePinnedDirectory,
    oldName: string,
    newName: string,
    replace: boolean
  ): Promise<void> => {
    dir.rename(oldName, newName, replace)
  },
  unlink: async (dir: NativePinnedDirectory, name: string): Promise<void> => {
    dir.unlink(name)
  }
}

const readPinnedSidecar = async (
  dir: NativePinnedDirectory,
  name: string,
  displayPath: string,
  sink: WarningSink | undefined
): Promise<string | undefined> => {
  let stat: NativeStat
  try {
    stat = await sidecarCleanupOps.stat(dir, name)
  } catch (error) {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${displayPath}`))
    }
    return undefined
  }
  if (stat.isDirectory) {
    throw new Error(`Refusing to replace a directory: ${displayPath}`)
  }
  if (!stat.isFile || stat.nlink > 1 || stat.size > MAX_NOTEBOOK_BYTES) {
    return undefined
  }
  let bytes: Buffer
  try {
    bytes = await sidecarCleanupOps.read(dir, name)
  } catch (error) {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `reading ${displayPath}`))
    }
    return undefined
  }
  if (bytes.length > MAX_NOTEBOOK_BYTES || bytes.length !== stat.size) {
    return undefined
  }
  try {
    return utf8Decoder.decode(bytes)
  } catch (error) {
    sink?.add(warningFrom("sidecar-cleanup", error, `decoding ${displayPath}`))
    return undefined
  }
}

const removeSidecarTarget = async (params: {
  readonly rootReal: string
  readonly file: string
  readonly expectedHash: string
  readonly sink: WarningSink | undefined
  readonly tracked: Map<string, string>
}): Promise<SidecarRemoval> => {
  const { rootReal, file, expectedHash, sink, tracked } = params
  const parent = path.dirname(file)
  const parentReal = await fsp.realpath(parent).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${parent}`))
    }
    return undefined
  })
  if (parentReal === undefined || !pathInside(rootReal, parentReal)) return "skipped"
  let dir: NativePinnedDirectory
  try {
    dir = await openPinnedDirectoryNative(rootReal, parentReal, {
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
  } catch (error) {
    if (isMissingPathError(error)) return "skipped"
    sink?.add(
      warningFrom("sidecar-cleanup", error, `opening pinned directory ${parentReal}`)
    )
    return "failed"
  }
  const base = path.basename(file)
  const target = path.join(parentReal, base)
  try {
    let stat: NativeStat
    try {
      stat = await sidecarCleanupOps.stat(dir, base)
    } catch (error) {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${target}`))
      }
      return "skipped"
    }
    if (stat.isDirectory) return "skipped"
    const content = await readPinnedSidecar(dir, base, target, sink)
    if (content === undefined) return "failed"
    if (contentHash(content) !== expectedHash) return "skipped"
    const quarantineName = `.${base}.${randomBytes(6).toString("hex")}.tmp`
    const quarantine = path.join(parentReal, quarantineName)
    const restoreQuarantine = async (): Promise<boolean> => {
      try {
        await sidecarCleanupOps.rename(dir, quarantineName, base, false)
        return true
      } catch (error) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            error,
            `restoring ${target} from ${quarantine}`
          )
        )
        let durableQuarantine = quarantine
        try {
          const currentDir = dir.dirPath()
          if (pathInside(rootReal, currentDir)) {
            durableQuarantine = path.join(currentDir, quarantineName)
          }
        } catch (pathError) {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              pathError,
              `resolving the pinned directory for ${target}`
            )
          )
        }
        tracked.set(durableQuarantine, expectedHash)
        return false
      }
    }
    try {
      await sidecarCleanupOps.rename(dir, base, quarantineName, false)
    } catch (error) {
      if (isMissingPathError(error)) return "skipped"
      sink?.add(warningFrom("sidecar-cleanup", error, `quarantining ${target}`))
      return "failed"
    }
    const quarantined = await readPinnedSidecar(dir, quarantineName, quarantine, sink)
    if (quarantined === undefined || contentHash(quarantined) !== expectedHash) {
      await restoreQuarantine()
      return "failed"
    }
    try {
      await sidecarCleanupOps.unlink(dir, quarantineName)
    } catch (error) {
      sink?.add(warningFrom("sidecar-cleanup", error, `removing ${quarantine}`))
      await restoreQuarantine()
      return "failed"
    }
    return "removed"
  } finally {
    try {
      dir.close()
    } catch (error) {
      sink?.add(warningFrom("sidecar-cleanup", error, `closing ${parentReal}`))
    }
  }
}

const leaseEntriesFromTracked = (
  rootReal: string,
  tracked: ReadonlyMap<string, string>
): ReadonlyArray<SidecarLeaseEntry> => {
  const entries: SidecarLeaseEntry[] = []
  for (const [safeTarget, hash] of tracked) {
    const base = path.basename(safeTarget)
    if (!SIDECAR_FILE.test(base) && !QUARANTINE_FILE.test(base)) continue
    const relative = relativeSidecarPath(rootReal, safeTarget)
    if (relative === undefined) continue
    entries.push({ path: relative, hash })
  }
  return entries
}

export const cleanupVirtualDocuments = async (
  worktree: string,
  options?: CleanupOptions
): Promise<void> => {
  const sink = options?.warningSink
  const rootReal = await fsp.realpath(worktree).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${worktree}`))
    }
    return undefined
  })
  if (rootReal === undefined) return
  const scope = options?.scope ?? defaultSidecarScope
  const identity = await ownerIdentityFor(scope, sink)
  const loadedLeases = await readOwnerLeases(rootReal, sink)
  const ownToken = identity.token
  const liveReferences = new Set<string>()
  const staleLeases: LoadedSidecarLease[] = []
  let ownLeasePresent = false
  for (const loaded of loadedLeases) {
    if (loaded.lease.token === ownToken) {
      ownLeasePresent = true
      continue
    }
    if (await isLeaseOwnerAlive(loaded.lease, sink)) {
      for (const entry of loaded.lease.sidecars) {
        const resolved = resolveLeaseSidecarPath(rootReal, entry.path)
        if (resolved !== undefined) liveReferences.add(resolved)
      }
    } else {
      staleLeases.push(loaded)
    }
  }

  const owned = activeSidecars.get(scope)
  const tracked = owned?.get(rootReal)
  const snapshot: Array<{ readonly file: string; readonly resolved: string; readonly hash: string }> = []
  const seen = new Set<string>()
  if (tracked !== undefined) {
    for (const [file, hash] of tracked) {
      const resolved = path.resolve(file)
      if (seen.has(resolved)) continue
      seen.add(resolved)
      snapshot.push({ file, resolved, hash })
    }
  }
  if (ownLeasePresent) {
    const ownLease = loadedLeases.find(
      (loaded) => loaded.lease.token === ownToken
    )
    if (ownLease !== undefined) {
      for (const entry of ownLease.lease.sidecars) {
        const resolved = resolveLeaseSidecarPath(rootReal, entry.path)
        if (resolved === undefined || seen.has(resolved)) continue
        seen.add(resolved)
        snapshot.push({ file: resolved, resolved, hash: entry.hash })
      }
    }
  }
  const failed = new Set<string>()
  const workingTracked = tracked ?? new Map<string, string>()
  await Promise.all(
    snapshot.map(async (item) => {
      if (liveReferences.has(item.resolved)) return
      if (trackedByOtherScope(scope, item.file)) return
      const result = await removeSidecarTarget({
        rootReal,
        file: item.file,
        expectedHash: item.hash,
        sink,
        tracked: workingTracked
      })
      if (result === "failed") failed.add(item.resolved)
    })
  )

  const snapshotResolved = new Set(snapshot.map((item) => item.resolved))
  if (tracked !== undefined) {
    for (const key of [...tracked.keys()]) {
      const resolved = path.resolve(key)
      if (!snapshotResolved.has(resolved)) continue
      if (!failed.has(resolved)) tracked.delete(key)
    }
    if (tracked.size === 0) owned?.delete(rootReal)
    if (owned !== undefined && owned.size === 0) activeSidecars.delete(scope)
  }

  const processedByStale = new Set<string>()
  const failedStale: Array<LoadedSidecarLease> = []
  for (const loaded of staleLeases) {
    let retry = false
    for (const entry of loaded.lease.sidecars) {
      const resolved = resolveLeaseSidecarPath(rootReal, entry.path)
      if (resolved === undefined) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            new Error("ignoring an unsafe sidecar lease entry"),
            loaded.file
          )
        )
        continue
      }
      if (
        liveReferences.has(resolved) ||
        failed.has(resolved) ||
        processedByStale.has(resolved)
      ) {
        continue
      }
      const result = await removeSidecarTarget({
        rootReal,
        file: resolved,
        expectedHash: entry.hash,
        sink,
        tracked: new Map()
      })
      if (result === "failed") {
        retry = true
      } else if (result === "removed") {
        processedByStale.add(resolved)
      }
    }
    if (retry) {
      failedStale.push(loaded)
    } else {
      await removeLeaseFile(loaded.file, sink)
    }
  }

  const leaseTracked = new Map(
    tracked !== undefined ? tracked : failed.size > 0 ? workingTracked : []
  )
  if (failed.size > 0) {
    for (const item of snapshot) {
      if (failed.has(item.resolved) && !leaseTracked.has(item.file)) {
        leaseTracked.set(item.file, item.hash)
      }
    }
  }
  const remaining = leaseEntriesFromTracked(rootReal, leaseTracked)
  if (remaining.length > 0) {
    await writeOwnedLease(rootReal, identity, remaining, sink)
  } else if (ownLeasePresent) {
    await removeLeaseFile(leaseFileForToken(rootReal, ownToken), sink)
  }
  if (failedStale.length === 0) {
    await removeEmptyLeaseRegistry(rootReal, sink)
  }
  await cleanupLegacyDirectory(rootReal, sink)
}
