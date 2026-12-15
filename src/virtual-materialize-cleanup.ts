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
  MAX_WRITE_TEMP_SCAN_DEPTH,
  MAX_WRITE_TEMP_SCAN_ENTRIES
} from "./write-temp-recovery.js"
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
  pendingQuarantineEntries,
  readOwnerLeases,
  registerPendingQuarantines,
  relativeSidecarPath,
  releasePendingQuarantine,
  removeEmptyLeaseRegistry,
  removeLeaseFile,
  resolveLeaseSidecarPath,
  retainPendingQuarantine,
  updatePendingQuarantines,
  writeOwnedLease,
  type LoadedSidecarLease,
  type OwnerIdentity,
  type SidecarLeaseEntry
} from "./virtual-materialize-lease.js"

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })
const MAX_QUARANTINE_SEARCH_INSPECTED = 15_000

type SidecarRemoval = "removed" | "skipped" | "failed"

const cleanupLegacyDirectory = async (
  rootReal: string,
  sink: WarningSink | undefined
): Promise<void> => {
  const directory = path.join(rootReal, LEGACY_DIRECTORY)
  const notify = (context: string, error: unknown): void => {
    sink?.add(warningFrom("sidecar-cleanup", error, context))
  }
  let rootDir: NativePinnedDirectory
  try {
    rootDir = await openPinnedDirectoryNative(rootReal, rootReal, { notify })
  } catch (error) {
    if (!isMissingPathError(error)) {
      notify(`inspecting ${directory}`, error)
    }
    return
  }
  let opencodeDir: NativePinnedDirectory | undefined
  let legacyDir: NativePinnedDirectory | undefined
  try {
    let opencodeStat: NativeStat
    try {
      opencodeStat = await rootDir.stat(".opencode")
    } catch (error) {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${directory}`))
      }
      return
    }
    if (opencodeStat.isSymbolicLink) {
      throw new Error(`Refusing to clean a materialized directory outside the worktree`)
    }
    if (!opencodeStat.isDirectory) return
    try {
      opencodeDir = await openPinnedDirectoryNative(
        rootReal,
        path.join(rootReal, ".opencode"),
        { notify }
      )
    } catch (error) {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${directory}`))
      }
      return
    }
    let legacyStat: NativeStat
    try {
      legacyStat = await opencodeDir.stat("ipynb-lsp")
    } catch (error) {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${directory}`))
      }
      return
    }
    if (legacyStat.isSymbolicLink) {
      await opencodeDir.unlink("ipynb-lsp")
      return
    }
    if (!legacyStat.isDirectory) return
    legacyDir = await openPinnedDirectoryNative(rootReal, directory, { notify })
    const now = Date.now()
    let entries: ReadonlyArray<string>
    try {
      entries = await legacyDir.list()
    } catch (error) {
      sink?.add(warningFrom("sidecar-cleanup", error, `listing ${directory}`))
      entries = []
    }
    for (const name of entries) {
      if (!LEGACY_FILE.test(name) && !name.endsWith(".tmp")) continue
      const file = path.join(directory, name)
      let info: NativeStat
      try {
        info = await legacyDir.stat(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
        }
        continue
      }
      if (!info.isFile || now - info.mtimeMs <= MAX_AGE_MS) continue
      try {
        await legacyDir.unlink(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          sink?.add(warningFrom("sidecar-cleanup", error, `removing ${file}`))
        }
      }
    }
    legacyDir.close()
    legacyDir = undefined
    try {
      await opencodeDir.removeDir("ipynb-lsp")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOTEMPTY" && code !== "ENOENT") {
        sink?.add(warningFrom("sidecar-cleanup", error, `removing ${directory}`))
      }
    }
    opencodeDir.close()
    opencodeDir = undefined
    try {
      await rootDir.removeDir(".opencode")
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOTEMPTY" && code !== "ENOENT") {
        sink?.add(
          warningFrom("sidecar-cleanup", error, `removing ${path.dirname(directory)}`)
        )
      }
    }
  } finally {
    for (const [label, dir] of [
      ["legacy", legacyDir],
      ["opencode", opencodeDir],
      ["root", rootDir]
    ] as const) {
      if (dir === undefined) continue
      try {
        dir.close()
      } catch (error) {
        sink?.add(
          warningFrom("sidecar-cleanup", error, `closing ${label} directory handle`)
        )
      }
    }
  }
}

type PinnedSidecarRead =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "skipped" }
  | { readonly kind: "failed" }

const readPinnedSidecar = async (
  dir: NativePinnedDirectory,
  name: string,
  displayPath: string,
  sink: WarningSink | undefined
): Promise<PinnedSidecarRead> => {
  let stat: NativeStat
  try {
    stat = await dir.stat(name)
  } catch (error) {
    if (isMissingPathError(error)) return { kind: "skipped" }
    sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${displayPath}`))
    return { kind: "failed" }
  }
  if (stat.isDirectory) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        new Error("refusing to remove a directory sidecar entry"),
        displayPath
      )
    )
    return { kind: "failed" }
  }
  if (!stat.isFile) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        new Error("refusing a non-regular sidecar entry"),
        displayPath
      )
    )
    return { kind: "skipped" }
  }
  if (stat.nlink > 1) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        new Error("refusing a hardlinked sidecar entry"),
        displayPath
      )
    )
    return { kind: "skipped" }
  }
  if (stat.size > MAX_NOTEBOOK_BYTES) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        new Error(`sidecar entry exceeds ${MAX_NOTEBOOK_BYTES} bytes`),
        displayPath
      )
    )
    return { kind: "skipped" }
  }
  let bytes: Buffer
  try {
    bytes = await dir.read(name)
  } catch (error) {
    if (isMissingPathError(error)) return { kind: "skipped" }
    sink?.add(warningFrom("sidecar-cleanup", error, `reading ${displayPath}`))
    return { kind: "failed" }
  }
  if (bytes.length > MAX_NOTEBOOK_BYTES || bytes.length !== stat.size) {
    sink?.add(
      warningFrom(
        "sidecar-cleanup",
        new Error("sidecar entry changed while it was being read"),
        displayPath
      )
    )
    return { kind: "failed" }
  }
  try {
    return { kind: "text", text: utf8Decoder.decode(bytes) }
  } catch (error) {
    sink?.add(warningFrom("sidecar-cleanup", error, `decoding ${displayPath}`))
    return { kind: "failed" }
  }
}

const findMovedQuarantinePath = async (
  rootReal: string,
  base: string,
  sink: WarningSink | undefined
): Promise<string | undefined> => {
  const notify = (context: string, error: unknown): void => {
    sink?.add(warningFrom("sidecar-cleanup", error, context))
  }
  let root: NativePinnedDirectory
  try {
    root = await openPinnedDirectoryNative(rootReal, rootReal, { notify })
  } catch (error) {
    if (!isMissingPathError(error)) {
      notify(`opening ${rootReal} to find a moved quarantine`, error)
    }
    return undefined
  }
  let entriesSeen = 0
  let inspectedEntries = 0
  let depthWarned = false
  let entriesWarned = false
  let inspectedWarned = false
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined
  const scan = async (
    dir: NativePinnedDirectory,
    depth: number
  ): Promise<string | undefined> => {
    let dirPath: string
    try {
      dirPath = dir.dirPath()
    } catch (error) {
      notify(`resolving a directory while finding ${base}`, error)
      return undefined
    }
    let names: ReadonlyArray<string>
    try {
      names = await dir.list()
    } catch (error) {
      notify(`listing ${dirPath} while finding ${base}`, error)
      return undefined
    }
    for (const name of names) {
      if (inspectedEntries >= MAX_QUARANTINE_SEARCH_INSPECTED) {
        if (!inspectedWarned) {
          inspectedWarned = true
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              new Error(
                `quarantine search inspected-entry limit (${MAX_QUARANTINE_SEARCH_INSPECTED}) reached`
              ),
              dirPath
            )
          )
        }
        return undefined
      }
      inspectedEntries += 1
      const entryPath = path.join(dirPath, name)
      if (name === base) {
        if (entriesSeen >= MAX_WRITE_TEMP_SCAN_ENTRIES) {
          if (!entriesWarned) {
            entriesWarned = true
            sink?.add(
              warningFrom(
                "sidecar-cleanup",
                new Error(`quarantine search entry limit (${MAX_WRITE_TEMP_SCAN_ENTRIES}) reached`),
                dirPath
              )
            )
          }
          return undefined
        }
        entriesSeen += 1
        let stat: NativeStat
        try {
          stat = await dir.stat(name)
        } catch (error) {
          if (!isMissingPathError(error)) {
            notify(`inspecting moved quarantine ${entryPath}`, error)
          }
          continue
        }
        if (
          !stat.isSymbolicLink &&
          stat.isFile &&
          stat.nlink === 1 &&
          (uid === undefined || stat.uid === uid)
        ) {
          return entryPath
        }
        continue
      }
      let stat: NativeStat
      try {
        stat = await dir.stat(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          notify(`inspecting ${entryPath} while finding ${base}`, error)
        }
        continue
      }
      if (stat.isSymbolicLink || !stat.isDirectory) continue
      if (entriesSeen >= MAX_WRITE_TEMP_SCAN_ENTRIES) {
        if (!entriesWarned) {
          entriesWarned = true
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              new Error(`quarantine search entry limit (${MAX_WRITE_TEMP_SCAN_ENTRIES}) reached`),
              dirPath
            )
          )
        }
        return undefined
      }
      entriesSeen += 1
      if (depth >= MAX_WRITE_TEMP_SCAN_DEPTH) {
        if (!depthWarned) {
          depthWarned = true
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              new Error(`quarantine search depth limit (${MAX_WRITE_TEMP_SCAN_DEPTH}) reached`),
              entryPath
            )
          )
        }
        continue
      }
      let child: NativePinnedDirectory
      try {
        child = dir.openDir(name)
      } catch (error) {
        if (!isMissingPathError(error)) {
          notify(`opening ${entryPath} while finding ${base}`, error)
        }
        continue
      }
      try {
        const found = await scan(child, depth + 1)
        if (found !== undefined) return found
      } finally {
        try {
          child.close()
        } catch (error) {
          notify(`closing ${entryPath} while finding ${base}`, error)
        }
      }
    }
    return undefined
  }
  try {
    return await scan(root, 0)
  } finally {
    try {
      root.close()
    } catch (error) {
      notify(`closing ${rootReal} while finding ${base}`, error)
    }
  }
}

const removeSidecarTarget = async (params: {
  readonly rootReal: string
  readonly file: string
  readonly expectedHash: string
  readonly sink: WarningSink | undefined
  readonly tracked: Map<string, string>
  readonly identity: OwnerIdentity
  readonly markOwnLeaseDirty: () => void
  readonly relocated?: boolean | undefined
}): Promise<SidecarRemoval> => {
  const {
    rootReal,
    file,
    expectedHash,
    sink,
    tracked,
    identity,
    markOwnLeaseDirty
  } = params
  const parent = path.dirname(file)
  const base = path.basename(file)
  const targetIsQuarantine = QUARANTINE_FILE.test(base)
  let targetRelative = targetIsQuarantine
    ? relativeSidecarPath(rootReal, path.resolve(file))
    : undefined
  const releaseTargetPending = (): void => {
    if (targetRelative === undefined) return
    releasePendingQuarantine(rootReal, identity, targetRelative)
  }
  const relocate = async (): Promise<SidecarRemoval | undefined> => {
    if (!targetIsQuarantine || params.relocated === true) return undefined
    const moved = await findMovedQuarantinePath(rootReal, base, sink)
    if (moved === undefined || path.resolve(moved) === path.resolve(file)) {
      return undefined
    }
    return await removeSidecarTarget({
      ...params,
      file: moved,
      relocated: true
    })
  }
  const parentReal = await fsp.realpath(parent).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${parent}`))
    }
    return undefined
  })
  if (parentReal === undefined || !pathInside(rootReal, parentReal)) {
    releaseTargetPending()
    return (await relocate()) ?? "skipped"
  }
  let dir: NativePinnedDirectory
  try {
    dir = await openPinnedDirectoryNative(rootReal, parentReal, {
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
  } catch (error) {
    if (isMissingPathError(error)) {
      releaseTargetPending()
      return (await relocate()) ?? "skipped"
    }
    sink?.add(
      warningFrom("sidecar-cleanup", error, `opening pinned directory ${parentReal}`)
    )
    return "failed"
  }
  const target = path.join(parentReal, base)
  targetRelative = targetIsQuarantine
    ? relativeSidecarPath(rootReal, target)
    : undefined
  try {
    let stat: NativeStat
    try {
      stat = await dir.stat(base)
    } catch (error) {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${target}`))
      } else {
        releaseTargetPending()
        const relocated = await relocate()
        if (relocated !== undefined) return relocated
      }
      return "skipped"
    }
    if (stat.isDirectory) {
      releaseTargetPending()
      return "skipped"
    }
    const content = await readPinnedSidecar(dir, base, target, sink)
    if (content.kind === "skipped") {
      releaseTargetPending()
      return "skipped"
    }
    if (content.kind === "failed") return "failed"
    if (contentHash(content.text) !== expectedHash) {
      releaseTargetPending()
      return "skipped"
    }
    if (targetRelative !== undefined) {
      retainPendingQuarantine(rootReal, identity, {
        path: targetRelative,
        hash: expectedHash
      })
    }
    const quarantineMatch = QUARANTINE_FILE.exec(base)
    const quarantineBase = quarantineMatch?.[1] ?? base
    const quarantineName = `.${quarantineBase}.${randomBytes(6).toString("hex")}.tmp`
    const quarantine = path.join(parentReal, quarantineName)
    const plannedRelative = relativeSidecarPath(rootReal, quarantine)
    const registerPlanned = async (): Promise<boolean> => {
      if (plannedRelative === undefined) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            new Error("refusing to journal a quarantine path outside the session directory"),
            quarantine
          )
        )
        return false
      }
      const entries: SidecarLeaseEntry[] = [
        { path: plannedRelative, hash: expectedHash }
      ]
      if (targetRelative !== undefined && targetRelative !== plannedRelative) {
        entries.push({ path: targetRelative, hash: expectedHash })
      }
      markOwnLeaseDirty()
      const registered = await registerPendingQuarantines(
        rootReal,
        identity,
        entries,
        sink
      )
      if (!registered) {
        releasePendingQuarantine(rootReal, identity, plannedRelative)
        releaseTargetPending()
      }
      return registered
    }
    let effectivePlannedRelative = plannedRelative
    const restoreQuarantine = async (): Promise<"restored" | "moved" | "failed"> => {
      let restoreCandidateRelative: string | undefined
      try {
        const candidateDir = dir.dirPath()
        if (!pathInside(rootReal, candidateDir)) {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              new Error("restoring parent directory escaped the session directory"),
              target
            )
          )
          return "failed"
        }
        const candidate = path.join(candidateDir, base)
        const candidateRelative = relativeSidecarPath(rootReal, candidate)
        if (
          candidateRelative !== undefined &&
          candidateRelative !== plannedRelative &&
          candidateRelative !== effectivePlannedRelative
        ) {
          markOwnLeaseDirty()
          const registered = await registerPendingQuarantines(
            rootReal,
            identity,
            [{ path: candidateRelative, hash: expectedHash }],
            sink
          )
          if (!registered) return "failed"
          restoreCandidateRelative = candidateRelative
        }
      } catch (pathError) {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            pathError,
            `resolving restore path for ${target}`
          )
        )
        return "failed"
      }
      try {
        await dir.rename(quarantineName, base, false)
        if (plannedRelative !== undefined) {
          releasePendingQuarantine(rootReal, identity, plannedRelative)
        }
        if (
          effectivePlannedRelative !== undefined &&
          effectivePlannedRelative !== plannedRelative
        ) {
          releasePendingQuarantine(rootReal, identity, effectivePlannedRelative)
        }
        if (restoreCandidateRelative !== undefined) {
          releasePendingQuarantine(rootReal, identity, restoreCandidateRelative)
        }
        try {
          const currentDir = dir.dirPath()
          if (!pathInside(rootReal, currentDir)) {
            sink?.add(
              warningFrom(
                "sidecar-cleanup",
                new Error("restored sidecar directory escaped the session directory"),
                target
              )
            )
            return "restored"
          }
          const restored = path.join(currentDir, base)
          if (path.resolve(restored) === path.resolve(target)) return "restored"
          for (const key of [...tracked.keys()]) {
            if (path.resolve(key) === path.resolve(target)) tracked.delete(key)
          }
          tracked.set(restored, expectedHash)
          markOwnLeaseDirty()
          if (targetRelative !== undefined) {
            releasePendingQuarantine(rootReal, identity, targetRelative)
            const restoredRelative = relativeSidecarPath(rootReal, restored)
            if (
              restoredRelative !== undefined &&
              restoredRelative !== targetRelative
            ) {
              retainPendingQuarantine(rootReal, identity, {
                path: restoredRelative,
                hash: expectedHash
              })
            }
          }
          return "moved"
        } catch (pathError) {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              pathError,
              `resolving restored sidecar path for ${target}`
            )
          )
          return "restored"
        }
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
        releaseTargetPending()
        const durableRelative = relativeSidecarPath(rootReal, durableQuarantine)
        if (durableRelative === undefined) {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              new Error("refusing to track a quarantine path outside the session directory"),
              durableQuarantine
            )
          )
        } else {
          const removedPaths = [
            plannedRelative,
            effectivePlannedRelative,
            targetRelative,
            restoreCandidateRelative
          ].filter(
            (value): value is string =>
              value !== undefined && value !== durableRelative
          )
          markOwnLeaseDirty()
          const updated = await updatePendingQuarantines(
            rootReal,
            identity,
            removedPaths,
            [{ path: durableRelative, hash: expectedHash }],
            sink
          )
          if (!updated) {
            sink?.add(
              warningFrom(
                "sidecar-cleanup",
                new Error("failed to update durable quarantine journal after restore failure"),
                durableQuarantine
              )
            )
          }
        }
        tracked.set(durableQuarantine, expectedHash)
        return "failed"
      }
    }
    if (!(await registerPlanned())) return "failed"
    try {
      await dir.rename(base, quarantineName, false)
    } catch (error) {
      if (isMissingPathError(error)) {
        if (plannedRelative !== undefined) {
          releasePendingQuarantine(rootReal, identity, plannedRelative)
        }
        releaseTargetPending()
        return "skipped"
      }
      sink?.add(warningFrom("sidecar-cleanup", error, `quarantining ${target}`))
      return "failed"
    }
    try {
      const actualRelative = relativeSidecarPath(
        rootReal,
        path.join(dir.dirPath(), quarantineName)
      )
      if (
        actualRelative !== undefined &&
        actualRelative !== plannedRelative
      ) {
        markOwnLeaseDirty()
        const movedJournal = await updatePendingQuarantines(
          rootReal,
          identity,
          plannedRelative === undefined ? [] : [plannedRelative],
          [{ path: actualRelative, hash: expectedHash }],
          sink
        )
        if (!movedJournal) {
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              new Error("failed to update durable quarantine journal after directory move"),
              path.join(dir.dirPath(), quarantineName)
            )
          )
        }
        effectivePlannedRelative = actualRelative
      }
    } catch (pathError) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          pathError,
          `resolving quarantine path for ${target}`
        )
      )
    }
    const quarantined = await readPinnedSidecar(dir, quarantineName, quarantine, sink)
    if (
      quarantined.kind !== "text" ||
      contentHash(quarantined.text) !== expectedHash
    ) {
      const restored = await restoreQuarantine()
      if (restored === "moved") return "skipped"
      return "failed"
    }
    try {
      await dir.unlink(quarantineName)
    } catch (error) {
      sink?.add(warningFrom("sidecar-cleanup", error, `removing ${quarantine}`))
      const restored = await restoreQuarantine()
      if (restored === "moved") return "skipped"
      return "failed"
    }
    if (plannedRelative !== undefined) {
      releasePendingQuarantine(rootReal, identity, plannedRelative)
    }
    if (
      effectivePlannedRelative !== undefined &&
      effectivePlannedRelative !== plannedRelative
    ) {
      releasePendingQuarantine(rootReal, identity, effectivePlannedRelative)
    }
    releaseTargetPending()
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
  let ownLeaseDirty = false
  const markOwnLeaseDirty = (): void => {
    ownLeaseDirty = true
  }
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
  for (const entry of pendingQuarantineEntries(rootReal, ownToken)) {
    const resolved = resolveLeaseSidecarPath(rootReal, entry.path)
    if (resolved === undefined || seen.has(resolved)) continue
    seen.add(resolved)
    snapshot.push({ file: resolved, resolved, hash: entry.hash })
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
        tracked: workingTracked,
        identity,
        markOwnLeaseDirty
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
  const restoreTracked = new Map<string, string>()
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
        tracked: restoreTracked,
        identity,
        markOwnLeaseDirty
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

  const leaseTracked = new Map(workingTracked)
  if (failed.size > 0) {
    for (const item of snapshot) {
      if (failed.has(item.resolved) && !leaseTracked.has(item.file)) {
        leaseTracked.set(item.file, item.hash)
      }
    }
  }
  for (const [file, hash] of restoreTracked) {
    if (!leaseTracked.has(file)) leaseTracked.set(file, hash)
  }
  const remaining = leaseEntriesFromTracked(rootReal, leaseTracked)
  const pending = pendingQuarantineEntries(rootReal, ownToken)
  if (remaining.length > 0 || pending.length > 0) {
    const wroteLease = await writeOwnedLease(rootReal, identity, remaining, sink)
    if (!wroteLease && restoreTracked.size > 0) {
      let ownedTracked = activeSidecars.get(scope)
      if (ownedTracked === undefined) {
        ownedTracked = new Map()
        activeSidecars.set(scope, ownedTracked)
      }
      let rootTracked = ownedTracked.get(rootReal)
      if (rootTracked === undefined) {
        rootTracked = new Map()
        ownedTracked.set(rootReal, rootTracked)
      }
      for (const [file, hash] of restoreTracked) {
        rootTracked.set(file, hash)
      }
    }
  } else if (ownLeasePresent || ownLeaseDirty) {
    await removeLeaseFile(leaseFileForToken(rootReal, ownToken), sink)
  }
  if (failedStale.length === 0) {
    await removeEmptyLeaseRegistry(rootReal, sink)
  }
  await cleanupLegacyDirectory(rootReal, sink)
}
