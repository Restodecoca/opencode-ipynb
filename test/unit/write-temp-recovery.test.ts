import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { runStartupMaintenance } from "../../src/plugin-maintenance.js"
import { mkfifoAvailable, samePhysicalPath } from "../helpers.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import {
  MAX_WRITE_TEMP_SCAN_DEPTH,
  MAX_WRITE_TEMP_SCAN_ENTRIES,
  WRITE_TEMP_FILE,
  WRITE_TEMP_MAX_AGE_MS,
  scavengeStaleWriteTemps
} from "../../src/write-temp-recovery.js"
import { setPinnedDirHooks } from "../native-fs-hooks.js"

const tempName = (
  base: string,
  pid = 4242,
  hex = "0123456789abcdef"
): string => `.${base}.${pid}.${hex}.tmp`

const ageFile = (file: string, ageMs: number): void => {
  const time = new Date(Date.now() - ageMs)
  fs.utimesSync(file, time, time)
}

const withTemp = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-temp-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("stale write temp recovery", () => {
  it("matches only the active-write temp file format", () => {
    expect(WRITE_TEMP_FILE.test(tempName("note.ipynb"))).toBe(true)
    expect(WRITE_TEMP_FILE.test(".opencode-ipynb-lsp-0123456789abcdef.py.0123456789ab.tmp")).toBe(false)
    expect(WRITE_TEMP_FILE.test("note.ipynb.4242.0123456789abcdef.tmp")).toBe(false)
    expect(WRITE_TEMP_MAX_AGE_MS).toBe(60 * 60 * 1000)
    expect(MAX_WRITE_TEMP_SCAN_DEPTH).toBeGreaterThan(0)
    expect(MAX_WRITE_TEMP_SCAN_ENTRIES).toBeGreaterThan(0)
  })

  it("removes stale temps in nested directories and preserves fresh or unrelated files", async () => {
    await withTemp(async (dir) => {
      fs.mkdirSync(path.join(dir, "a", "b"), { recursive: true })
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true })
      fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true })
      const rootStale = path.join(dir, tempName("note.ipynb", 111, "1111111111111111"))
      const rootFresh = path.join(dir, tempName("fresh.ipynb", 222, "2222222222222222"))
      const nestedStale = path.join(
        dir,
        "a",
        "b",
        tempName("deep.ipynb", 333, "3333333333333333")
      )
      const gitStale = path.join(dir, ".git", tempName("skip.ipynb", 444, "4444444444444444"))
      const modulesStale = path.join(
        dir,
        "node_modules",
        tempName("skip.ipynb", 555, "5555555555555555")
      )
      const unrelated = path.join(dir, ".opencode-ipynb-lsp-0123456789abcdef.py.0123456789ab.tmp")
      for (const file of [
        rootStale,
        nestedStale,
        gitStale,
        modulesStale,
        unrelated
      ]) {
        fs.writeFileSync(file, "old")
        ageFile(file, WRITE_TEMP_MAX_AGE_MS + 60_000)
      }
      fs.writeFileSync(rootFresh, "new")
      const sink = makeWarningSink()
      await scavengeStaleWriteTemps(dir, { warningSink: sink })
      expect(fs.existsSync(rootStale)).toBe(false)
      expect(fs.existsSync(nestedStale)).toBe(false)
      expect(fs.existsSync(rootFresh)).toBe(true)
      expect(fs.existsSync(gitStale)).toBe(true)
      expect(fs.existsSync(modulesStale)).toBe(true)
      expect(fs.existsSync(unrelated)).toBe(true)
      expect(sink.drain()).toEqual([])
    })
  })

  it.skipIf(process.platform === "win32")("does not scavenge outside when an ancestor of the directory is swapped", async () => {
    await withTemp(async (base) => {
      const work = path.join(base, "work")
      const rootA = path.join(work, "a")
      const ab = path.join(rootA, "b")
      fs.mkdirSync(ab, { recursive: true })
      const outside = path.join(base, "outside")
      fs.mkdirSync(path.join(outside, "b"), { recursive: true })
      const stale = path.join(
        outside,
        "b",
        tempName("outside.ipynb", 616, "6161616161616161")
      )
      fs.writeFileSync(stale, "old")
      ageFile(stale, WRITE_TEMP_MAX_AGE_MS + 60_000)
      fs.renameSync(rootA, path.join(work, "a-parked"))
      fs.symlinkSync(outside, rootA)
      const sink = makeWarningSink()
      await scavengeStaleWriteTemps(ab, { warningSink: sink })
      expect(fs.existsSync(stale)).toBe(true)
    })
  })

  it.skipIf(process.platform === "win32" || !mkfifoAvailable)("skips symlinked, hardlinked and non-regular temp entries", async () => {
    await withTemp(async (dir) => {
      const victim = path.join(dir, "victim.txt")
      fs.writeFileSync(victim, "keep")
      const oldTime = new Date(Date.now() - WRITE_TEMP_MAX_AGE_MS - 60_000)
      ageFile(victim, WRITE_TEMP_MAX_AGE_MS + 60_000)
      const symlinkTemp = path.join(dir, tempName("link.ipynb", 1, "aaaaaaaaaaaaaaaa"))
      fs.symlinkSync(victim, symlinkTemp)
      if (typeof fs.lutimesSync === "function") {
        fs.lutimesSync(symlinkTemp, oldTime, oldTime)
      }
      const hardlinkTemp = path.join(dir, tempName("hard.ipynb", 2, "bbbbbbbbbbbbbbbb"))
      const hardlinkPeer = path.join(dir, "peer.txt")
      fs.writeFileSync(hardlinkTemp, "old")
      fs.linkSync(hardlinkTemp, hardlinkPeer)
      ageFile(hardlinkTemp, WRITE_TEMP_MAX_AGE_MS + 60_000)
      const directoryTemp = path.join(dir, tempName("dir.ipynb", 3, "cccccccccccccccc"))
      fs.mkdirSync(directoryTemp)
      fs.utimesSync(directoryTemp, oldTime, oldTime)
      const fifoTemp = path.join(dir, tempName("fifo.ipynb", 4, "dddddddddddddddd"))
      const fifo = spawnSync("mkfifo", [fifoTemp], { encoding: "utf8" })
      if (fifo.status !== 0) {
        throw new Error(`mkfifo failed: ${fifo.stderr}`)
      }
      ageFile(fifoTemp, WRITE_TEMP_MAX_AGE_MS + 60_000)
      const sink = makeWarningSink()
      await scavengeStaleWriteTemps(dir, { warningSink: sink })
      expect(fs.existsSync(victim)).toBe(true)
      expect(fs.readFileSync(victim, "utf8")).toBe("keep")
      expect(fs.lstatSync(symlinkTemp).isSymbolicLink()).toBe(true)
      expect(fs.existsSync(hardlinkTemp)).toBe(true)
      expect(fs.existsSync(hardlinkPeer)).toBe(true)
      expect(fs.statSync(directoryTemp).isDirectory()).toBe(true)
      expect(fs.statSync(fifoTemp).isFIFO()).toBe(true)
      expect(sink.drain()).toEqual([])
    })
  })

  it("stops at the configured depth and entry bounds with explicit warnings", async () => {
    await withTemp(async (dir) => {
      fs.mkdirSync(path.join(dir, "one", "two"), { recursive: true })
      const deep = path.join(dir, "one", "two", tempName("deep.ipynb", 7, "7777777777777777"))
      fs.writeFileSync(deep, "old")
      ageFile(deep, WRITE_TEMP_MAX_AGE_MS + 60_000)
      const depthSink = makeWarningSink()
      await scavengeStaleWriteTemps(dir, { warningSink: depthSink, maxDepth: 1 })
      const depthWarnings = depthSink.drain()
      expect(fs.existsSync(deep)).toBe(true)
      expect(depthWarnings).toHaveLength(1)
      expect(depthWarnings[0]?.source).toBe("temp-unlink")
      expect(depthWarnings[0]?.message).toContain("depth limit")
    })
    await withTemp(async (dir) => {
      const first = path.join(dir, tempName("a.ipynb", 8, "8888888888888888"))
      const second = path.join(dir, tempName("b.ipynb", 9, "9999999999999999"))
      for (const file of [first, second]) {
        fs.writeFileSync(file, "old")
        ageFile(file, WRITE_TEMP_MAX_AGE_MS + 60_000)
      }
      const entrySink = makeWarningSink()
      await scavengeStaleWriteTemps(dir, { warningSink: entrySink, maxEntries: 1 })
      const entryWarnings = entrySink.drain()
      expect(entryWarnings).toHaveLength(1)
      expect(entryWarnings[0]?.source).toBe("temp-unlink")
      expect(entryWarnings[0]?.message).toContain("entry limit")
      expect(Number(fs.existsSync(first)) + Number(fs.existsSync(second))).toBe(1)
    })
  })

  it("reports unlink and listing failures through the warning sink", async () => {
    await withTemp(async (dir) => {
      const blocked = path.join(dir, tempName("blocked.ipynb", 10, "eeeeeeeeeeeeeeee"))
      fs.writeFileSync(blocked, "old")
      ageFile(blocked, WRITE_TEMP_MAX_AGE_MS + 60_000)
      setPinnedDirHooks({
        unlink: async (pinned, name) => {
          if (name === path.basename(blocked)) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" })
          }
          pinned.unlink(name)
        }
      })
      const sink = makeWarningSink()
      try {
        await scavengeStaleWriteTemps(dir, { warningSink: sink })
      } finally {
        setPinnedDirHooks(undefined)
      }
      expect(fs.existsSync(blocked)).toBe(true)
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.source).toBe("temp-unlink")
      expect(warnings[0]?.detail).toContain(path.basename(blocked))
    })
    await withTemp(async (dir) => {
      const nested = path.join(dir, "nested")
      fs.mkdirSync(nested)
      setPinnedDirHooks({
        list: async (pinned) => {
          if (samePhysicalPath(pinned.dirPath(), nested)) {
            throw Object.assign(new Error("denied"), { code: "EACCES" })
          }
          return pinned.list()
        }
      })
      const sink = makeWarningSink()
      try {
        await scavengeStaleWriteTemps(dir, { warningSink: sink })
      } finally {
        setPinnedDirHooks(undefined)
      }
      expect(fs.existsSync(nested)).toBe(true)
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.source).toBe("temp-unlink")
      expect(warnings[0]?.message).toContain("denied")
      expect(warnings[0]?.detail).toContain(path.basename(nested))
    })
  })

  it.skipIf(process.platform === "win32")("does not escape when the session root is swapped for a symlink", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-temp-root-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-temp-root-out-"))
    const parked = `${dir}-parked`
    try {
      fs.mkdirSync(path.join(dir, "child"))
      fs.mkdirSync(path.join(outside, "child"))
      const outsideTemp = path.join(
        outside,
        "child",
        tempName("outside.ipynb", 12, "1212121212121212")
      )
      fs.writeFileSync(outsideTemp, "outside")
      ageFile(outsideTemp, WRITE_TEMP_MAX_AGE_MS + 60_000)
      let swapped = false
      setPinnedDirHooks({
        list: async (pinned) => {
          const names = await pinned.list()
          if (!swapped && samePhysicalPath(pinned.dirPath(), dir)) {
            swapped = true
            fs.renameSync(dir, parked)
            fs.symlinkSync(outside, dir)
          }
          return names
        }
      })
      const sink = makeWarningSink()
      try {
        await scavengeStaleWriteTemps(dir, { warningSink: sink })
      } finally {
        setPinnedDirHooks(undefined)
      }
      expect(swapped).toBe(true)
      expect(fs.existsSync(outsideTemp)).toBe(true)
    } finally {
      try {
        if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir)
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(parked, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("runs from startup maintenance", async () => {
    await withTemp(async (dir) => {
      const stale = path.join(dir, tempName("startup.ipynb", 11, "ffffffffffffffff"))
      fs.writeFileSync(stale, "old")
      ageFile(stale, WRITE_TEMP_MAX_AGE_MS + 60_000)
      const sink = makeWarningSink()
      await runStartupMaintenance(dir, {}, sink)
      expect(fs.existsSync(stale)).toBe(false)
      expect(sink.drain()).toEqual([])
    })
  })
})
