import { describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { replaceFile } from "../../src/utils/atomic-replace.js"
import { makeWarningSink } from "../../src/utils/warnings.js"

const withTempDir = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("replaceFile", () => {
  it("renames the temp file over the target", async () => {
    await withTempDir(async (dir) => {
      const temp = path.join(dir, "new.tmp")
      const target = path.join(dir, "notebook.ipynb")
      fs.writeFileSync(temp, "new")
      fs.writeFileSync(target, "old")
      await replaceFile(temp, target)
      expect(fs.readFileSync(target, "utf8")).toBe("new")
      expect(fs.existsSync(temp)).toBe(false)
    })
  })

  it("creates the target when it does not exist yet", async () => {
    await withTempDir(async (dir) => {
      const temp = path.join(dir, "new.tmp")
      const target = path.join(dir, "fresh.ipynb")
      fs.writeFileSync(temp, "content")
      await replaceFile(temp, target)
      expect(fs.readFileSync(target, "utf8")).toBe("content")
    })
  })

  it("rejects instead of deleting both copies when the rename fails", async () => {
    await withTempDir(async (dir) => {
      const temp = path.join(dir, "new.tmp")
      const target = path.join(dir, "notebook.ipynb")
      fs.writeFileSync(temp, "new")
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(target, "inner"), "keep")
      const sink = makeWarningSink()
      await expect(replaceFile(temp, target, sink)).rejects.toBeDefined()
      expect(fs.existsSync(path.join(target, "inner"))).toBe(true)
    })
  })

  it("backs up and restores the target when the Windows replacement fails", async () => {
    await withTempDir(async (dir) => {
      const temp = path.join(dir, "new.tmp")
      const target = path.join(dir, "notebook.ipynb")
      fs.writeFileSync(temp, "new")
      fs.writeFileSync(target, "old")
      const original = fs.promises.rename
      let targetMoved = false
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        const source = path.resolve(String(from))
        const destination = path.resolve(String(to))
        if (source === path.resolve(temp) && destination === path.resolve(target)) {
          if (!targetMoved) {
            return Promise.reject(
              Object.assign(new Error("locked"), { code: "EPERM" })
            )
          }
          return Promise.reject(
            Object.assign(new Error("disk full"), { code: "EIO" })
          )
        }
        if (source === path.resolve(target) && destination.endsWith(".bak")) {
          targetMoved = true
        }
        return original(from, to)
      }) as unknown as typeof fs.promises.rename)
      try {
        const sink = makeWarningSink()
        await expect(replaceFile(temp, target, sink, "win32")).rejects.toBeDefined()
        expect(fs.readFileSync(target, "utf8")).toBe("old")
        expect(sink.drain()).toEqual([])
      } finally {
        spy.mockRestore()
      }
    })
  })

  it("reports when it cannot move the target aside", async () => {
    await withTempDir(async (dir) => {
      const temp = path.join(dir, "new.tmp")
      const target = path.join(dir, "notebook.ipynb")
      fs.writeFileSync(temp, "new")
      fs.writeFileSync(target, "old")
      const original = fs.promises.rename
      let firstAttempt = true
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        if (firstAttempt) {
          firstAttempt = false
          return Promise.reject(
            Object.assign(new Error("locked"), { code: "EPERM" })
          )
        }
        if (path.resolve(String(from)) === path.resolve(target)) {
          return Promise.reject(
            Object.assign(new Error("locked"), { code: "EPERM" })
          )
        }
        return original(from, to)
      }) as unknown as typeof fs.promises.rename)
      try {
        const sink = makeWarningSink()
        await replaceFile(temp, target, sink, "win32")
        expect(sink.drain().length).toBeGreaterThan(0)
      } finally {
        spy.mockRestore()
      }
    })
  })

  it("reports a leftover backup when restoring the original fails", async () => {
    await withTempDir(async (dir) => {
      const temp = path.join(dir, "new.tmp")
      const target = path.join(dir, "notebook.ipynb")
      fs.writeFileSync(temp, "new")
      fs.writeFileSync(target, "old")
      const original = fs.promises.rename
      let movedAside = false
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: fs.PathLike,
        to: fs.PathLike
      ) => {
        const source = path.resolve(String(from))
        const destination = path.resolve(String(to))
        if (source === path.resolve(temp) && destination === path.resolve(target)) {
          return Promise.reject(
            Object.assign(new Error("locked"), { code: "EPERM" })
          )
        }
        if (source === path.resolve(target) && destination.endsWith(".bak")) {
          movedAside = true
          return original(from, to)
        }
        if (movedAside && source.endsWith(".bak") && destination === path.resolve(target)) {
          return Promise.reject(
            Object.assign(new Error("restore locked"), { code: "EPERM" })
          )
        }
        return original(from, to)
      }) as unknown as typeof fs.promises.rename)
      try {
        const sink = makeWarningSink()
        await expect(replaceFile(temp, target, sink, "win32")).rejects.toBeDefined()
        const warnings = sink.drain()
        expect(warnings.some((warning) => warning.detail?.includes("restore failed"))).toBe(
          true
        )
        expect(fs.readdirSync(dir).some((entry) => entry.endsWith(".bak"))).toBe(true)
      } finally {
        spy.mockRestore()
      }
    })
  })
})
