import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeWarningSink } from "../../src/utils/warnings.js"
import {
  isLeaseOwnerAlive,
  leaseFileForToken,
  ownerIdentityFor,
  readOwnerLeases,
  relativeSidecarPath,
  removeEmptyLeaseRegistry,
  removeLeaseFile,
  resolveLeaseSidecarPath,
  syncScopeLease,
  writeOwnedLease
} from "../../src/virtual-materialize/lease.js"
import { activeSidecars, contentHash } from "../../src/virtual-materialize/sidecar.js"
import { setBeforeRenameHook } from "../native-write-hooks.js"

const withTemp = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lease-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const ownersDir = (root: string): string =>
  path.join(root, ".opencode", "ipynb-lsp", "owners")

const makeOwnersDir = (root: string): string => {
  const dir = ownersDir(root)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

const leaseContent = (
  token: string,
  overrides: Record<string, unknown> = {}
): string =>
  JSON.stringify({
    version: 1,
    token,
    pid: process.pid,
    start: "xdeadbeef",
    sidecars: [],
    ...overrides
  })

describe("sidecar ownership leases", () => {
  it("rejects paths outside the root and invalid relative names", async () => {
    await withTemp(async (dir) => {
      expect(relativeSidecarPath(dir, dir)).toBeUndefined()
      expect(relativeSidecarPath(dir, path.join(dir, "..", "outside"))).toBeUndefined()
      expect(relativeSidecarPath(dir, path.join(dir, "sub", "a.py"))).toBe("sub/a.py")
      expect(resolveLeaseSidecarPath(dir, "")).toBeUndefined()
      expect(resolveLeaseSidecarPath(dir, path.resolve(dir, "x"))).toBeUndefined()
      expect(resolveLeaseSidecarPath(dir, "../x.py")).toBeUndefined()
      expect(resolveLeaseSidecarPath(dir, "sub/not-a-sidecar.txt")).toBeUndefined()
      const name = "opencode-ipynb-lsp-0123456789abcdef.py"
      expect(resolveLeaseSidecarPath(dir, `sub/${name}`)).toBe(
        path.join(dir, "sub", name)
      )
    })
  })

  it("reports unsafe registry paths instead of following them", async () => {
    await withTemp(async (dir) => {
      const sink = makeWarningSink()
      fs.writeFileSync(path.join(dir, ".opencode"), "file")
      expect(await readOwnerLeases(dir, sink)).toEqual([])
      expect(sink.drain().length).toBeGreaterThan(0)
      if (process.platform !== "win32") {
        const other = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lease-out-"))
        try {
          fs.rmSync(path.join(dir, ".opencode"), { force: true })
          fs.symlinkSync(other, path.join(dir, ".opencode"))
          const exit = await writeOwnedLease(
            dir,
            await ownerIdentityFor({}, sink),
            [],
            sink
          )
          expect(exit).toBe(false)
        } finally {
          fs.rmSync(other, { recursive: true, force: true })
        }
      }
    })
  })

  it.skipIf(process.platform === "win32")("does not follow a swapped registry symlink during reads or cleanup", async () => {
    await withTemp(async (dir) => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lease-swap-"))
      try {
        const registry = makeOwnersDir(dir)
        const token = "321-xdeadbeef-0123456789abcdef"
        const file = path.join(registry, `${token}.json`)
        fs.writeFileSync(file, leaseContent(token))
        const sink = makeWarningSink()
        const loaded = await readOwnerLeases(dir, sink)
        expect(loaded).toHaveLength(1)
        const outsideOwners = path.join(outside, "ipynb-lsp", "owners")
        fs.mkdirSync(outsideOwners, { recursive: true })
        const outsideLease = path.join(outsideOwners, `${token}.json`)
        fs.writeFileSync(outsideLease, leaseContent(token))
        fs.rmSync(path.join(dir, ".opencode"), { recursive: true })
        fs.symlinkSync(outside, path.join(dir, ".opencode"))
        expect(await readOwnerLeases(dir, sink)).toEqual([])
        expect(await removeLeaseFile(loaded[0]!.file, sink)).toBe(false)
        await removeEmptyLeaseRegistry(dir, sink)
        expect(fs.existsSync(outsideLease)).toBe(true)
        expect(sink.drain().length).toBeGreaterThanOrEqual(3)
      } finally {
        fs.rmSync(outside, { recursive: true, force: true })
      }
    })
  })

  it("writes, updates, validates and lists leases", async () => {
    await withTemp(async (dir) => {
      const sink = makeWarningSink()
      const identity = await ownerIdentityFor({}, sink)
      expect(
        await writeOwnedLease(
          dir,
          identity,
          [{ path: "sub/a.py", hash: contentHash("x") }],
          sink
        )
      ).toBe(true)
      expect(
        await writeOwnedLease(
          dir,
          identity,
          [{ path: "sub/b.py", hash: contentHash("y") }],
          sink
        )
      ).toBe(true)
      const loaded = await readOwnerLeases(dir, sink)
      expect(loaded).toHaveLength(1)
      expect(loaded[0]?.lease.sidecars).toHaveLength(1)
      expect(loaded[0]?.lease.sidecars[0]?.path).toBe("sub/b.py")
      expect(sink.drain()).toEqual([])
    })
  })

  it("rejects malformed leases and unsafe lease files with warnings", async () => {
    await withTemp(async (dir) => {
      const sink = makeWarningSink()
      const registry = makeOwnersDir(dir)
      const cases: Array<[string, string | Buffer]> = [
        ["123-x-0123456789abcdef.json", "not json"],
        ["124-x-0123456789abcdef.json", JSON.stringify({ version: 2 })],
        ["125-x-0123456789abcdef.json", JSON.stringify(null)],
        [
          "126-x-0123456789abcdef.json",
          JSON.stringify({
            version: 1,
            token: "wrong",
            pid: 1,
            start: "x1",
            sidecars: []
          })
        ],
        [
          "127-x-0123456789abcdef.json",
          JSON.stringify({
            version: 1,
            token: "127-x-0123456789abcdef",
            pid: -1,
            start: "x1",
            sidecars: []
          })
        ],
        [
          "128-x-0123456789abcdef.json",
          JSON.stringify({
            version: 1,
            token: "128-x-0123456789abcdef",
            pid: 1,
            start: "BAD",
            sidecars: []
          })
        ],
        [
          "129-x-0123456789abcdef.json",
          JSON.stringify({
            version: 1,
            token: "129-x-0123456789abcdef",
            pid: 1,
            start: "x1",
            sidecars: [null]
          })
        ],
        [
          "130-x-0123456789abcdef.json",
          JSON.stringify({
            version: 1,
            token: "130-x-0123456789abcdef",
            pid: 1,
            start: "x1",
            sidecars: [{ path: "a", hash: "bad" }]
          })
        ]
      ]
      for (const [name, body] of cases) {
        fs.writeFileSync(path.join(registry, name), body)
      }
      const dirEntry = path.join(registry, "131-x-0123456789abcdef.json")
      fs.mkdirSync(dirEntry)
      if (process.platform !== "win32") {
        const target = path.join(dir, "target.json")
        fs.writeFileSync(target, leaseContent("ignored"))
        fs.symlinkSync(target, path.join(registry, "132-x-0123456789abcdef.json"))
      }
      fs.writeFileSync(
        path.join(registry, "133-x-0123456789abcdef.json"),
        Buffer.alloc(600 * 1024, 0x20)
      )
      expect(await readOwnerLeases(dir, sink)).toEqual([])
      const warnings = sink.drain()
      expect(warnings.length).toBeGreaterThanOrEqual(8)
      expect(warnings.every((warning) => warning.source === "sidecar-cleanup")).toBe(true)
    })
  })

  it("refuses an unsafe lease target and handles lease removal helpers", async () => {
    await withTemp(async (dir) => {
      const sink = makeWarningSink()
      const registry = makeOwnersDir(dir)
      const identity = await ownerIdentityFor({}, sink)
      const target = path.join(registry, `${identity.token}.json`)
      if (process.platform !== "win32") {
        const decoy = path.join(dir, "decoy")
        fs.writeFileSync(decoy, "keep")
        fs.symlinkSync(decoy, target)
        expect(await writeOwnedLease(dir, identity, [], sink)).toBe(false)
        expect(fs.readFileSync(decoy, "utf8")).toBe("keep")
      }
      expect(await removeLeaseFile(path.join(registry, "missing.json"), sink)).toBe(true)
      expect(await removeLeaseFile(target, sink)).toBe(true)
      fs.mkdirSync(path.join(registry, "directory.json"))
      expect(await removeLeaseFile(path.join(registry, "directory.json"), sink)).toBe(false)
      expect(await removeEmptyLeaseRegistry(dir, sink)).toBeUndefined()
      fs.rmSync(path.join(registry, "directory.json"), { recursive: true })
      fs.rmSync(registry, { recursive: true })
      fs.rmSync(path.dirname(registry), { recursive: true })
      await removeEmptyLeaseRegistry(dir, sink)
    })
  })

  it("serializes concurrent lease updates in one scope", async () => {
    await withTemp(async (dir) => {
      const sink = makeWarningSink()
      const scope = {}
      const firstSidecar = path.join(
        dir,
        "a",
        "opencode-ipynb-lsp-0123456789abcdef.py"
      )
      const secondSidecar = path.join(
        dir,
        "b",
        "opencode-ipynb-lsp-fedcba9876543210.py"
      )
      const tracked = new Map([[firstSidecar, contentHash("first")]])
      const owned = new Map([[path.resolve(dir), tracked]])
      activeSidecars.set(scope, owned)
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let entered: () => void = () => {}
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve
      })
      let paused = false
      setBeforeRenameHook(async (target) => {
        if (!paused && target.includes("owners") && target.endsWith(".json")) {
          paused = true
          entered()
          await gate
        }
      })
      try {
        const first = syncScopeLease(scope, dir, sink)
        await enteredPromise
        tracked.set(secondSidecar, contentHash("second"))
        const second = syncScopeLease(scope, dir, sink)
        release()
        await Promise.all([first, second])
      } finally {
        setBeforeRenameHook(undefined)
        activeSidecars.delete(scope)
      }
      const loaded = await readOwnerLeases(dir, sink)
      expect(loaded[0]?.lease.sidecars).toHaveLength(2)
      expect(loaded[0]?.lease.sidecars.map((entry) => entry.path).sort()).toEqual([
        path.join("a", "opencode-ipynb-lsp-0123456789abcdef.py").replace(/\\/g, "/"),
        path.join("b", "opencode-ipynb-lsp-fedcba9876543210.py").replace(/\\/g, "/")
      ])
    })
  })

  it("syncs tracked sidecars, removes empty leases, and checks owner liveness", async () => {
    await withTemp(async (dir) => {
      const sink = makeWarningSink()
      const scope = {}
      await syncScopeLease(scope, dir, sink)
      const identity = await ownerIdentityFor(scope, sink)
      expect(fs.existsSync(leaseFileForToken(dir, identity.token))).toBe(false)
      const sidecar = path.join(dir, "sub", "opencode-ipynb-lsp-0123456789abcdef.py")
      const tracked = new Map([[sidecar, contentHash("body")]])
      const owned = new Map([[path.resolve(dir), tracked]])
      activeSidecars.set(scope, owned)
      await syncScopeLease(scope, dir, sink)
      expect(fs.existsSync(leaseFileForToken(dir, identity.token))).toBe(true)
      const loaded = await readOwnerLeases(dir, sink)
      expect(loaded[0]?.lease.sidecars[0]?.path).toContain("opencode-ipynb-lsp-")
      expect(await isLeaseOwnerAlive({ pid: process.pid, start: identity.start }, sink)).toBe(true)
      expect(await isLeaseOwnerAlive({ pid: process.pid, start: "xother" }, sink)).toBe(false)
      expect(await isLeaseOwnerAlive({ pid: 0, start: "x" }, sink)).toBe(false)
      expect(await isLeaseOwnerAlive({ pid: 999_999_999, start: "s1" }, sink)).toBe(false)
      activeSidecars.delete(scope)
    })
  })
})
