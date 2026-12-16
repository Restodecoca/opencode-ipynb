import { afterEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  MAX_DIAGNOSTIC_TEMP_AGE_MS,
  scavengeStaleDiagnosticTemps
} from "../../src/diagnostic-temp.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { setPinnedDirHooks } from "../native-fs-hooks.js"

afterEach(() => {
  setPinnedDirHooks(undefined)
})

const canTestDirectoryPermissions =
  process.platform !== "win32" &&
  !(typeof process.getuid === "function" && process.getuid() === 0)

const staleTemp = (dir: string, hex: string): string => {
  const file = path.join(dir, `opencode-ipynb-diag-${hex}.py`)
  fs.writeFileSync(file, "stale")
  fs.chmodSync(file, 0o600)
  const old = new Date(Date.now() - MAX_DIAGNOSTIC_TEMP_AGE_MS - 60_000)
  fs.utimesSync(file, old, old)
  return file
}

describe("scavengeStaleDiagnosticTemps error handling", () => {
  it("is silent when the directory does not exist", async () => {
    const sink = makeWarningSink()
    const missing = path.join(
      os.tmpdir(),
      `ipynb-diag-missing-${process.pid}-${Date.now()}`
    )
    await scavengeStaleDiagnosticTemps(missing, { warningSink: sink })
    expect(sink.drain()).toEqual([])
  })

  it.skipIf(process.platform === "win32")("fails closed for a non-temporary anchor when an ancestor is swapped", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-nontmp-"))
    const fakeTmp = path.join(base, "tmp")
    fs.mkdirSync(fakeTmp)
    const previousTmp = process.env.TMPDIR
    process.env.TMPDIR = fakeTmp
    const work = path.join(base, "work")
    const rootA = path.join(work, "a")
    const abc = path.join(rootA, "b", "c")
    fs.mkdirSync(abc, { recursive: true })
    const outside = path.join(base, "out")
    const outsideDir = path.join(outside, "b", "c")
    fs.mkdirSync(outsideDir, { recursive: true })
    const stale = staleTemp(outsideDir, "0123456789abcdef")
    fs.renameSync(rootA, path.join(work, "a-parked"))
    fs.symlinkSync(outside, rootA)
    const sink = makeWarningSink()
    try {
      await scavengeStaleDiagnosticTemps(abc, { warningSink: sink })
      expect(fs.existsSync(stale)).toBe(true)
      expect(sink.drain().length).toBeGreaterThan(0)
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("warns and returns when listing the pinned directory fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-list-fail-"))
    const sink = makeWarningSink()
    const failure = Object.assign(new Error("list boom"), { code: "EIO" })
    setPinnedDirHooks({
      list: () => {
        throw failure
      }
    })
    try {
      await scavengeStaleDiagnosticTemps(dir, { warningSink: sink })
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({
        source: "temp-unlink",
        message: "list boom"
      })
      expect(warnings[0]?.detail).toContain("listing")
      expect(warnings[0]?.detail).toContain(dir)
      expect(warnings[0]?.detail).toContain("EIO")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!canTestDirectoryPermissions)(
    "warns when a directory cannot be opened for lack of permission",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-open-fail-"))
      const sink = makeWarningSink()
      fs.chmodSync(dir, 0o000)
      try {
        await scavengeStaleDiagnosticTemps(dir, { warningSink: sink })
        const warnings = sink.drain()
        expect(warnings).toHaveLength(1)
        expect(warnings[0]?.source).toBe("temp-unlink")
        expect(warnings[0]?.detail).toContain("listing")
        expect(warnings[0]?.detail).toContain(dir)
      } finally {
        fs.chmodSync(dir, 0o755)
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(!canTestDirectoryPermissions)(
    "does not scan outside when the directory path is swapped to a symlink before open",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-root-swap-"))
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), "ipynb-diag-root-swap-out-")
      )
      const sub = path.join(root, "sub")
      const parked = path.join(root, "sub-parked")
      fs.mkdirSync(sub)
      const outsideTemp = staleTemp(outside, "0123456789abcdef")
      fs.renameSync(sub, parked)
      fs.symlinkSync(outside, sub)
      const sink = makeWarningSink()
      try {
        await scavengeStaleDiagnosticTemps(sub, { warningSink: sink })
        expect(fs.existsSync(outsideTemp)).toBe(true)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
        fs.rmSync(outside, { recursive: true, force: true })
      }
    }
  )

  it("warns about a stat failure and continues with other stale files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-stat-fail-"))
    const failing = staleTemp(dir, "0123456789abcdef")
    const removable = staleTemp(dir, "fedcba9876543210")
    const sink = makeWarningSink()
    setPinnedDirHooks({
      stat: (pinned, name) => {
        if (name === path.basename(failing)) {
          throw Object.assign(new Error("stat boom"), { code: "EIO" })
        }
        return pinned.stat(name)
      }
    })
    try {
      await scavengeStaleDiagnosticTemps(dir, { warningSink: sink })
      expect(fs.existsSync(failing)).toBe(true)
      expect(fs.existsSync(removable)).toBe(false)
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.message).toBe("stat boom")
      expect(warnings[0]?.detail).toContain(`inspecting ${failing}`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("warns when unlinking a stale file fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-unlink-fail-"))
    const target = staleTemp(dir, "0123456789abcdef")
    const sink = makeWarningSink()
    setPinnedDirHooks({
      unlink: () => {
        throw Object.assign(new Error("unlink boom"), { code: "EIO" })
      }
    })
    try {
      await scavengeStaleDiagnosticTemps(dir, { warningSink: sink })
      expect(fs.existsSync(target)).toBe(true)
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.message).toBe("unlink boom")
      expect(warnings[0]?.detail).toContain(
        `removing stale diagnostics temp ${target}`
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
