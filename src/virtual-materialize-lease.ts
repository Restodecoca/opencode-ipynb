import { randomBytes } from "node:crypto"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { isMissingPathError } from "./utils/fs-errors.js"
import { pathInside } from "./utils/paths.js"
import { writeFileAtRootNative } from "./utils/native-fs.js"
import { type WarningSink, warningFrom } from "./utils/warnings.js"
import {
  activeSidecars,
  QUARANTINE_FILE,
  SIDECAR_FILE
} from "./virtual-materialize-sidecar.js"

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

const inspectRegistryDir = async (
  rootReal: string,
  sink: WarningSink | undefined,
  create: boolean
): Promise<string | undefined> => {
  let current = rootReal
  for (const segment of REGISTRY_SEGMENTS) {
    const next = path.join(current, segment)
    let stat = await fsp.lstat(next).catch((error: unknown) => {
      if (isMissingPathError(error)) return undefined
      sink?.add(
        warningFrom("sidecar-cleanup", error, `inspecting sidecar lease path ${next}`)
      )
      return undefined
    })
    if (stat === undefined) {
      if (!create) return undefined
      const created = await fsp.mkdir(next, { mode: 0o700 }).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return true
          sink?.add(
            warningFrom(
              "sidecar-cleanup",
              error,
              `creating sidecar lease directory ${next}`
            )
          )
          return false
        }
      )
      if (!created) return undefined
      stat = await fsp.lstat(next).catch((error: unknown) => {
        sink?.add(
          warningFrom(
            "sidecar-cleanup",
            error,
            `inspecting sidecar lease directory ${next}`
          )
        )
        return undefined
      })
      if (stat === undefined) return undefined
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error("sidecar lease path is not a directory"),
          next
        )
      )
      return undefined
    }
    const real = await fsp.realpath(next).catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `resolving ${next}`))
      return undefined
    })
    if (real === undefined || !pathInside(rootReal, real)) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error("sidecar lease directory resolves outside the session root"),
          next
        )
      )
      return undefined
    }
    current = next
  }
  return current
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

const writeOwnedLeaseUnlocked = async (
  rootReal: string,
  identity: OwnerIdentity,
  entries: ReadonlyArray<SidecarLeaseEntry>,
  sink: WarningSink | undefined
): Promise<boolean> => {
  const dir = await inspectRegistryDir(rootReal, sink, true)
  if (dir === undefined) return false
  const sidecars = [...new Map(entries.map((entry) => [entry.path, entry.hash])).entries()]
    .map(([relative, hash]) => ({ path: relative, hash }))
    .sort((left, right) => left.path.localeCompare(right.path))
  const data = JSON.stringify({
    version: 1,
    token: identity.token,
    pid: identity.pid,
    start: identity.start,
    sidecars
  } satisfies SidecarLease)
  const target = path.join(dir, `${identity.token}.json`)
  try {
    await writeFileAtRootNative({
      rootPath: rootReal,
      targetPath: target,
      content: data,
      mode: 0o600,
      noFollowFinal: true,
      notify: (context, error) => {
        sink?.add(warningFrom("sidecar-cleanup", error, context))
      }
    })
    return true
  } catch (error) {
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
  sink: WarningSink | undefined
): Promise<boolean> =>
  withLeaseLock(path.resolve(leaseFileForToken(rootReal, identity.token)), () =>
    writeOwnedLeaseUnlocked(rootReal, identity, entries, sink)
  )

export const readOwnerLeases = async (
  rootReal: string,
  sink: WarningSink | undefined
): Promise<ReadonlyArray<LoadedSidecarLease>> => {
  const dir = await inspectRegistryDir(rootReal, sink, false)
  if (dir === undefined) return []
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    sink?.add(warningFrom("sidecar-cleanup", error, `listing ${dir}`))
    return []
  })
  const loaded: LoadedSidecarLease[] = []
  for (const entry of entries) {
    const match = LEASE_FILE.exec(entry.name)
    if (match === null) continue
    const file = path.join(dir, entry.name)
    if (!entry.isFile()) {
      sink?.add(
        warningFrom(
          "sidecar-cleanup",
          new Error("sidecar lease path is not a regular file"),
          file
        )
      )
      continue
    }
    const stat = await fsp.lstat(file).catch((error: unknown) => {
      if (!isMissingPathError(error)) {
        sink?.add(warningFrom("sidecar-cleanup", error, `inspecting ${file}`))
      }
      return undefined
    })
    if (stat === undefined) continue
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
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
    const raw = await fsp.readFile(file, "utf8").catch((error: unknown) => {
      sink?.add(warningFrom("sidecar-cleanup", error, `reading ${file}`))
      return undefined
    })
    if (raw === undefined) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      sink?.add(warningFrom("sidecar-cleanup", error, `parsing ${file}`))
      continue
    }
    const expectedToken = entry.name.slice(0, -".json".length)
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
}

const removeLeaseFileUnlocked = async (
  file: string,
  sink: WarningSink | undefined
): Promise<boolean> => {
  try {
    await fsp.unlink(file)
    return true
  } catch (error) {
    if (isMissingPathError(error)) return true
    sink?.add(warningFrom("sidecar-cleanup", error, `removing sidecar lease ${file}`))
    return false
  }
}

export const removeLeaseFile = (
  file: string,
  sink: WarningSink | undefined
): Promise<boolean> =>
  withLeaseLock(path.resolve(file), () => removeLeaseFileUnlocked(file, sink))

export const syncScopeLease = async (
  scope: object,
  rootReal: string,
  sink: WarningSink | undefined
): Promise<void> => {
  const identity = await ownerIdentityFor(scope, sink)
  const file = leaseFileForToken(rootReal, identity.token)
  await withLeaseLock(path.resolve(file), async () => {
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
    if (entries.length === 0) {
      await removeLeaseFileUnlocked(file, sink)
      return
    }
    await writeOwnedLeaseUnlocked(rootReal, identity, entries, sink)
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
  const dir = await inspectRegistryDir(rootReal, sink, false)
  if (dir === undefined) return
  await fsp.rmdir(dir).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") return
    sink?.add(warningFrom("sidecar-cleanup", error, `removing ${dir}`))
  })
}
