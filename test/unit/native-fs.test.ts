import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  isNativeErrorCode,
  openPinnedDirectoryNative,
  resolveNativeTarget,
  writeFileAtRootNative
} from "../../src/utils/fs/native-fs.js"
import { MAX_NOTEBOOK_BYTES } from "../../src/utils/limits.js"

const withTemp = async (fn: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-native-fs-"))
  try {
    await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("native filesystem writes", () => {
  it("creates nested directories atomically and preserves content", async () => {
    await withTemp(async (dir) => {
      const target = path.join(dir, "a", "b", "notes.md")
      const result = await writeFileAtRootNative({
        rootPath: dir,
        targetPath: target,
        content: "hello"
      })
      expect(fs.readFileSync(target, "utf8")).toBe("hello")
      expect(result.size).toBe(5)
      expect(fs.readdirSync(path.dirname(target)).filter((name) => name.endsWith(".tmp"))).toEqual([])
    })
  })

  it("verifies writes larger than the notebook read cap without failing after rename", async () => {
    await withTemp(async (dir) => {
      const target = path.join(dir, "large-export.md")
      const content = Buffer.alloc(MAX_NOTEBOOK_BYTES + 1, 0x61)
      const result = await writeFileAtRootNative({
        rootPath: dir,
        targetPath: target,
        content
      })
      expect(result.size).toBe(content.length)
      expect(fs.statSync(target).size).toBe(content.length)
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([])
    })
  })

  it("rejects createOnly atomically when a competing file appears before rename", async () => {
    await withTemp(async (dir) => {
      const target = path.join(dir, "race.ipynb")
      let hooked = false
      let error: unknown
      try {
        await writeFileAtRootNative({
          rootPath: dir,
          targetPath: target,
          content: "ours",
          createOnly: true,
          beforeRename: () => {
            hooked = true
            fs.writeFileSync(target, "COMPETITOR")
          }
        })
      } catch (caught) {
        error = caught
      }
      expect(hooked).toBe(true)
      expect(isNativeErrorCode(error, "EEXIST")).toBe(true)
      expect(fs.readFileSync(target, "utf8")).toBe("COMPETITOR")
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([])
    })
  })

  it.skipIf(process.platform === "win32")("refuses a symlink final target when noFollowFinal is set", async () => {
    await withTemp(async (dir) => {
      const target = path.join(dir, "target.txt")
      const link = path.join(dir, "link.txt")
      fs.writeFileSync(target, "ORIGINAL")
      fs.symlinkSync(target, link)
      const exit = await writeFileAtRootNative({
        rootPath: dir,
        targetPath: link,
        content: "NEW",
        noFollowFinal: true
      }).then(
        () => "ok",
        (caught) => caught
      )
      expect(isNativeErrorCode(exit, "ELOOP")).toBe(true)
      expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL")
    })
  })

  it.skipIf(process.platform === "win32")("resolves targets under symlinked roots without escaping", async () => {
    await withTemp(async (dir) => {
      const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-native-real-"))
      const link = path.join(dir, "root")
      fs.symlinkSync(real, link)
      try {
        const target = await resolveNativeTarget(link, path.join(link, "nested", "notes.md"))
        expect(target).toBe(path.join(fs.realpathSync(real), "nested", "notes.md"))
        await expect(
          resolveNativeTarget(real, path.join(real, "..", "escape.txt"))
        ).rejects.toMatchObject({ code: "EXDEV" })
      } finally {
        fs.rmSync(real, { recursive: true, force: true })
      }
    })
  })

  it("lists and removes directories through pinned handles", async () => {
    await withTemp(async (dir) => {
      fs.mkdirSync(path.join(dir, "empty"), { recursive: true })
      fs.writeFileSync(path.join(dir, "notes.txt"), "hello")
      const pinned = await openPinnedDirectoryNative(dir, dir)
      try {
        expect([...pinned.list()].sort()).toEqual(["empty", "notes.txt"])
        expect(pinned.stat("notes.txt").mtimeMs).toBeGreaterThan(0)
        pinned.removeDir("empty")
        expect(fs.existsSync(path.join(dir, "empty"))).toBe(false)
        expect(() => pinned.removeDir("missing")).not.toThrow()
      } finally {
        pinned.close()
      }
    })
  })

  it.skipIf(process.platform === "win32")("writes through a root reached by a symlinked ancestor", async () => {
    await withTemp(async (dir) => {
      const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-native-root-real-"))
      const link = path.join(dir, "link")
      const sub = path.join(real, "sub")
      fs.mkdirSync(sub)
      fs.symlinkSync(real, link)
      try {
        const root = path.join(link, "sub")
        const target = path.join(root, "note.txt")
        await writeFileAtRootNative({
          rootPath: root,
          targetPath: target,
          content: "through-link"
        })
        expect(fs.readFileSync(path.join(sub, "note.txt"), "utf8")).toBe(
          "through-link"
        )
        const pinned = await openPinnedDirectoryNative(root, root)
        try {
          expect(pinned.read("note.txt").toString("utf8")).toBe("through-link")
        } finally {
          pinned.close()
        }
      } finally {
        fs.rmSync(real, { recursive: true, force: true })
      }
    })
  })

  it("rejects a directory target without replacing it", async () => {
    await withTemp(async (dir) => {
      const target = path.join(dir, "dir")
      fs.mkdirSync(target)
      const error = await writeFileAtRootNative({
        rootPath: dir,
        targetPath: target,
        content: "x"
      }).then(
        () => undefined,
        (caught) => caught
      )
      expect(isNativeErrorCode(error, "EISDIR")).toBe(true)
      expect(fs.statSync(target).isDirectory()).toBe(true)
      expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    })
  })

  it.skipIf(
    process.platform === "win32" ||
      (typeof process.getuid === "function" && process.getuid() === 0)
  )("reports a temp cleanup failure through notify", async () => {
    await withTemp(async (dir) => {
      const target = path.join(dir, "blocked.txt")
      const notified: string[] = []
      let failure: unknown
      try {
        await writeFileAtRootNative({
          rootPath: dir,
          targetPath: target,
          content: "x",
          beforeRename: () => {
            fs.chmodSync(dir, 0o500)
            throw new Error("stop before rename")
          },
          notify: (context) => notified.push(context)
        })
      } catch (error) {
        failure = error
      } finally {
        fs.chmodSync(dir, 0o700)
      }
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toContain("stop before rename")
      expect(notified).toContain("removing the failed temp file")
    })
  })
})
