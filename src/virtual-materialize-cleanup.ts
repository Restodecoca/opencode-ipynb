import { randomBytes } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { openStableDir } from "./utils/stable-dir.js"
import { isMissingPathError } from "./utils/fs-errors.js"
import { pathInside } from "./utils/paths.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"
import {
  activeSidecars,
  contentHash,
  defaultSidecarScope,
  LEGACY_DIRECTORY,
  LEGACY_FILE,
  MAX_AGE_MS,
  readSidecar,
  trackedByOtherScope,
  type CleanupOptions
} from "./virtual-materialize-sidecar.js"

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
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
      sink?.add(warningFrom("sidecar-cleanup", error, `removing ${real}`))
    }
  })
  await fsp.rmdir(path.dirname(real)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
      sink?.add(
        warningFrom("sidecar-cleanup", error, `removing ${path.dirname(real)}`)
      )
    }
  })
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
  const owned = activeSidecars.get(scope)
  const tracked = owned?.get(rootReal)
  if (owned !== undefined && tracked !== undefined) {
    const snapshot = [...tracked.entries()]
    const failed = new Set<string>()
    await Promise.all(
      snapshot.map(async ([file, expectedHash]) => {
        if (trackedByOtherScope(scope, file)) return
        const parentReal = await fsp
          .realpath(path.dirname(file))
          .catch((error: unknown) => {
            if (!isMissingPathError(error)) {
              sink?.add(
                warningFrom("sidecar-cleanup", error, `resolving ${path.dirname(file)}`)
              )
            }
            return undefined
          })
        if (parentReal === undefined || !pathInside(rootReal, parentReal)) return
        const stable = await openStableDir(parentReal, sink)
        if (stable.kind === "changed") {
          failed.add(file)
          return
        }
        const stableDir = stable.kind === "stable" ? stable.dir : undefined
        const target = path.join(stableDir?.path ?? parentReal, path.basename(file))
        try {
          const stat = await fsp.lstat(target).catch((error: unknown) => {
            if (!isMissingPathError(error)) {
              sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${target}`))
            }
            return undefined
          })
          if (stat === undefined || stat.isDirectory()) return
          const content = await readSidecar(target, sink)
          if (content === undefined) {
            failed.add(file)
            return
          }
          if (contentHash(content) !== expectedHash) return
          const quarantineName = `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`
          const quarantine = path.join(path.dirname(target), quarantineName)
          const moved = await fsp.rename(target, quarantine).then(
            () => true,
            (error: unknown) => {
              if (!isMissingPathError(error)) {
                sink?.add(
                  warningFrom("sidecar-cleanup", error, `quarantining ${target}`)
                )
                return false
              }
              return null
            }
          )
          if (moved === null) return
          if (!moved) {
            failed.add(file)
            return
          }
          const quarantined = await readSidecar(quarantine, sink)
          if (
            quarantined === undefined ||
            contentHash(quarantined) !== expectedHash
          ) {
            await fsp.rename(quarantine, target).then(
              () => true,
              (error: unknown) => {
                sink?.add(
                  warningFrom(
                    "sidecar-cleanup",
                    error,
                    `restoring ${target} from ${quarantine}`
                  )
                )
                return false
              }
            )
            failed.add(file)
            return
          }
          const removed = await fsp.rm(quarantine, { force: true }).then(
            () => true,
            (error: unknown) => {
              sink?.add(
                warningFrom("sidecar-cleanup", error, `removing ${quarantine}`)
              )
              return false
            }
          )
          if (!removed) {
            const restored = await fsp.rename(quarantine, target).then(
              () => true,
              (error: unknown) => {
                sink?.add(
                  warningFrom(
                    "sidecar-cleanup",
                    error,
                    `restoring ${target} from ${quarantine}`
                  )
                )
                return false
              }
            )
            if (!restored) {
              let durableQuarantine = quarantine
              if (stableDir !== undefined) {
                const currentDir = await stableDir
                  .readPath()
                  .catch((error: unknown) => {
                    sink?.add(
                      warningFrom(
                        "sidecar-cleanup",
                        error,
                        `resolving the pinned directory for ${target}`
                      )
                    )
                    return undefined
                  })
                if (
                  currentDir !== undefined &&
                  pathInside(rootReal, currentDir)
                ) {
                  durableQuarantine = path.join(currentDir, quarantineName)
                }
              }
              tracked.set(durableQuarantine, expectedHash)
            }
            failed.add(file)
          }
        } finally {
          await stableDir?.close().catch((error: unknown) => {
            sink?.add(
              warningFrom("sidecar-cleanup", error, `closing ${parentReal}`)
            )
          })
        }
      })
    )
    const latest = owned.get(rootReal) ?? tracked
    for (const [file] of snapshot) {
      if (!failed.has(file)) latest.delete(file)
    }
    if (latest.size === 0) owned.delete(rootReal)
    if (owned.size === 0) activeSidecars.delete(scope)
  }
  await cleanupLegacyDirectory(rootReal, sink)
}
