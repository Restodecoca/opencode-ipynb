import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  isNativeErrorCode,
  openPinnedDirectoryNative,
  resolveNativeRoot,
  resolveNativeTarget,
  writeFileAtRootNative
} from "../../src/utils/fs/native-fs.js"
import { nativeFileSystem } from "../../src/utils/fs/native-fs-addon.js"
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

  it("exposes full-precision bigint stat identities", async () => {
    await withTemp(async (dir) => {
      const file = path.join(dir, "identity.txt")
      fs.writeFileSync(file, "identity")
      const addon = nativeFileSystem()
      const root = addon.openDir(dir)
      try {
        const stat = addon.statAt(root, "identity.txt")
        expect(typeof stat.inoBig).toBe("bigint")
        expect(typeof stat.devBig).toBe("bigint")
        const nodeStat = fs.statSync(file, { bigint: true })
        expect(stat.inoBig).toBe(nodeStat.ino)
        expect(stat.devBig).toBe(nodeStat.dev)
      } finally {
        addon.closeHandle(root)
      }
    })
  })

  it("rejects invalid mode and boolean arguments in native operations", async () => {
    await withTemp(async (dir) => {
      const addon = nativeFileSystem()
      const root = addon.openDir(dir)
      const openDirAt = addon.openDirAt as unknown as (...args: unknown[]) => bigint
      const openTemp = addon.openTemp as unknown as (...args: unknown[]) => bigint
      const renameAt = addon.renameAt as unknown as (...args: unknown[]) => void
      try {
        expect(
          isNativeErrorCode(
            captureError(() => openDirAt(root, "sub", "true")),
            "EINVAL"
          )
        ).toBe(true)
        expect(
          isNativeErrorCode(
            captureError(() => openTemp(root, "bad-mode.txt", -1)),
            "EINVAL"
          )
        ).toBe(true)
        expect(
          isNativeErrorCode(
            captureError(() => openTemp(root, "bad-mode2.txt", "600")),
            "EINVAL"
          )
        ).toBe(true)
        expect(
          isNativeErrorCode(
            captureError(() => renameAt(root, "missing.txt", "next.txt", "true")),
            "EINVAL"
          )
        ).toBe(true)
        expect(
          fs
            .readdirSync(dir)
            .filter((name) => name.startsWith("bad-mode"))
        ).toEqual([])
      } finally {
        addon.closeHandle(root)
      }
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
        expect(target).toBe(path.join(fs.realpathSync.native(real), "nested", "notes.md"))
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

const captureError = (action: () => unknown): unknown => {
  try {
    action()
    return undefined
  } catch (error) {
    return error
  }
}

const captureAsyncError = async (
  action: () => Promise<unknown>
): Promise<unknown> => {
  try {
    await action()
    return undefined
  } catch (error) {
    return error
  }
}

describe("native filesystem NUL rejection", () => {
  it("rejects embedded NUL in writeFileAtRootNative paths before touching files", async () => {
    await withTemp(async (dir) => {
      const victim = path.join(dir, "victim.ipynb")
      fs.writeFileSync(victim, "ORIGINAL")
      const targetError = await captureAsyncError(() =>
        writeFileAtRootNative({
          rootPath: dir,
          targetPath: `${victim}\u0000-other.ipynb`,
          content: "REPLACED"
        })
      )
      expect(isNativeErrorCode(targetError, "EINVAL")).toBe(true)
      const rootError = await captureAsyncError(() =>
        writeFileAtRootNative({
          rootPath: `${dir}\u0000-other`,
          targetPath: path.join(dir, "new.ipynb"),
          content: "NEW"
        })
      )
      expect(isNativeErrorCode(rootError, "EINVAL")).toBe(true)
      expect(fs.readFileSync(victim, "utf8")).toBe("ORIGINAL")
      expect(fs.readdirSync(dir)).toEqual(["victim.ipynb"])
    })
  })

  it("rejects embedded NUL in resolveNativeRoot and resolveNativeTarget", async () => {
    await withTemp(async (dir) => {
      const victim = path.join(dir, "victim.txt")
      fs.writeFileSync(victim, "ORIGINAL")
      const rootError = await captureAsyncError(() =>
        resolveNativeRoot(`${dir}\u0000-other`)
      )
      expect(isNativeErrorCode(rootError, "EINVAL")).toBe(true)
      const targetError = await captureAsyncError(() =>
        resolveNativeTarget(dir, `${victim}\u0000-other`)
      )
      expect(isNativeErrorCode(targetError, "EINVAL")).toBe(true)
      const configuredRootError = await captureAsyncError(() =>
        resolveNativeTarget(`${dir}\u0000-other`, victim)
      )
      expect(isNativeErrorCode(configuredRootError, "EINVAL")).toBe(true)
      expect(fs.readFileSync(victim, "utf8")).toBe("ORIGINAL")
      expect(fs.readdirSync(dir)).toEqual(["victim.txt"])
    })
  })

  it("rejects embedded NUL in pinned directory operations", async () => {
    await withTemp(async (dir) => {
      fs.writeFileSync(path.join(dir, "victim.txt"), "KEEP")
      fs.mkdirSync(path.join(dir, "sub"))
      const openRootError = await captureAsyncError(() =>
        openPinnedDirectoryNative(`${dir}\u0000-other`, dir)
      )
      expect(isNativeErrorCode(openRootError, "EINVAL")).toBe(true)
      const openDirError = await captureAsyncError(() =>
        openPinnedDirectoryNative(dir, `${dir}\u0000-other`)
      )
      expect(isNativeErrorCode(openDirError, "EINVAL")).toBe(true)
      const pinned = await openPinnedDirectoryNative(dir, dir)
      try {
        const operations: ReadonlyArray<() => unknown> = [
          () => pinned.stat("victim.txt\u0000-other"),
          () => pinned.read("victim.txt\u0000-other"),
          () => pinned.rename("victim.txt\u0000-other", "moved.txt", true),
          () => pinned.rename("victim.txt", "moved\u0000-other.txt", true),
          () => pinned.unlink("victim.txt\u0000-other"),
          () => pinned.removeDir("sub\u0000-other"),
          () => pinned.openDir("sub\u0000-other")
        ]
        for (const operation of operations) {
          expect(isNativeErrorCode(captureError(operation), "EINVAL")).toBe(true)
        }
      } finally {
        pinned.close()
      }
      expect(fs.readFileSync(path.join(dir, "victim.txt"), "utf8")).toBe("KEEP")
      expect(fs.readdirSync(dir).sort()).toEqual(["sub", "victim.txt"])
    })
  })

  it.skipIf(process.platform === "win32")("rejects a symlink root with trailing slash or dot components", async () => {
    await withTemp(async (dir) => {
      const addon = nativeFileSystem()
      const realDir = path.join(dir, "real")
      const link = path.join(dir, "link")
      fs.mkdirSync(realDir)
      fs.symlinkSync(realDir, link)
      expect(() => addon.openDir(link)).toThrow()
      for (const suffix of ["/", "/.", "/.."]) {
        expect(() => addon.openDir(link + suffix)).toThrow()
      }
      const root = addon.openDir(realDir)
      addon.closeHandle(root)
    })
  })

  it.skipIf(process.platform === "win32")("rejects embedded NUL in every POSIX addon path operation", async () => {
    await withTemp(async (dir) => {
      const addon = nativeFileSystem()
      const victimName = "victim.txt"
      fs.writeFileSync(path.join(dir, victimName), "KEEP")
      fs.mkdirSync(path.join(dir, "sub"))
      const root = addon.openDir(dir)
      try {
        const operations: ReadonlyArray<() => unknown> = [
          () => addon.openDir(`${dir}\u0000-other`),
          () => addon.openDirAt(root, "sub\u0000-other", true),
          () => addon.openTemp(root, `${victimName}\u0000-other`, 0o600),
          () => addon.openExistingAt(root, `${victimName}\u0000-other`),
          () => addon.statAt(root, `${victimName}\u0000-other`),
          () => addon.renameAt(root, `${victimName}\u0000-other`, "moved.txt", true),
          () => addon.renameAt(root, victimName, "moved\u0000-other.txt", true),
          () => addon.unlinkAt(root, `${victimName}\u0000-other`),
          () => addon.removeDirAt(root, "sub\u0000-other")
        ]
        for (const operation of operations) {
          expect(isNativeErrorCode(captureError(operation), "EINVAL")).toBe(true)
        }
      } finally {
        addon.closeHandle(root)
      }
      expect(fs.readFileSync(path.join(dir, victimName), "utf8")).toBe("KEEP")
      expect(fs.readdirSync(dir).sort()).toEqual(["sub", victimName])
      expect(fs.readdirSync(path.join(dir, "sub"))).toEqual([])
    })
  })

  it.skipIf(process.platform !== "win32")("rejects embedded NUL in Windows job names", () => {
    const addon = nativeFileSystem()
    const operations: ReadonlyArray<() => unknown> = [
      () => addon.createJobObject("Local\\job\u0000-other"),
      () => addon.openJobObject("Local\\job\u0000-other")
    ]
    for (const operation of operations) {
      expect(isNativeErrorCode(captureError(operation), "EINVAL")).toBe(true)
    }
  })

  it.skipIf(process.platform === "win32")("writes basenames at the filesystem component limit with a bounded temp name", async () => {
    await withTemp(async (dir) => {
      const names = [`${"a".repeat(249)}.ipynb`, `${"é".repeat(124)}.ipynb`]
      for (const name of names) {
        expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(255)
        const target = path.join(dir, name)
        const result = await writeFileAtRootNative({
          rootPath: dir,
          targetPath: target,
          content: "ok"
        })
        expect(result.size).toBe(2)
        expect(fs.readFileSync(target, "utf8")).toBe("ok")
      }
      expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([])
    })
  })
})
