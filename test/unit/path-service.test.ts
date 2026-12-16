import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makePathService } from "../../src/services/path/PathService.js"
import { setBeforeRenameHook } from "../native-write-hooks.js"

const FIXTURES = path.resolve(__dirname, "..", "fixtures")

const runOrThrow = async <A, E>(
  effect: Effect.Effect<A, E, never>
): Promise<A> => Effect.runPromise(effect as Effect.Effect<A, E, never>)

describe("PathService.resolve", () => {
  it("of a relative path joins against the directory on Linux/macOS and on Windows", async () => {
    if (process.platform === "win32") {
      const pathSvc = makePathService({
        directory: "C:\\foo",
        worktree: "C:\\foo",
        platform: "win32"
      })
      const result = await runOrThrow(pathSvc.resolve("simple.ipynb"))
      expect(result).toBe("C:\\foo\\simple.ipynb")
    } else {
      const pathSvc = makePathService({
        directory: "/foo",
        worktree: "/foo",
        platform: "linux"
      })
      const result = await runOrThrow(pathSvc.resolve("simple.ipynb"))
      expect(result).toBe("/foo/simple.ipynb")
    }
  })

  it("of an absolute path returns it normalized (POSIX on POSIX, Windows-style on Windows)", async () => {
    if (process.platform === "win32") {
      const pathSvc = makePathService({
        directory: "C:\\foo",
        worktree: "C:\\foo",
        platform: "win32"
      })
      const result = await runOrThrow(pathSvc.resolve("C:\\foo\\bar.ipynb"))
      expect(result).toBe("C:\\foo\\bar.ipynb")
    } else {
      const pathSvc = makePathService({
        directory: "/foo",
        worktree: "/foo",
        platform: "linux"
      })
      const result = await runOrThrow(pathSvc.resolve("/abs/file.ipynb"))
      expect(result).toBe("/abs/file.ipynb")
    }
  })

  it("of an absolute path with .. segments collapses them (Windows and POSIX)", async () => {
    if (process.platform === "win32") {
      const pathSvc = makePathService({
        directory: "C:\\foo",
        worktree: "C:\\foo",
        platform: "win32"
      })
      const result = await runOrThrow(pathSvc.resolve("C:\\foo\\..\\bar.ipynb"))
      expect(result).toBe("C:\\bar.ipynb")
    } else {
      const pathSvc = makePathService({
        directory: "/foo",
        worktree: "/foo",
        platform: "linux"
      })
      const result = await runOrThrow(pathSvc.resolve("/foo/../bar.ipynb"))
      expect(result).toBe("/bar.ipynb")
    }
  })
})

describe("PathService.relative", () => {
  it("of a path inside the worktree returns a clean relative path with no leading ..", async () => {
    const pathSvc = makePathService({
      directory: FIXTURES,
      worktree: FIXTURES,
      platform: process.platform
    })
    const inside = path.join(FIXTURES, "simple.ipynb")
    const result = await runOrThrow(pathSvc.relative(inside))
    expect(result.startsWith("..")).toBe(false)
    expect(result.endsWith("simple.ipynb")).toBe(true)
  })

  it("of a path outside the worktree returns a path that starts with .. (prefix check, cross-platform)", async () => {
    const pathSvc = makePathService({
      directory: FIXTURES,
      worktree: FIXTURES,
      platform: process.platform
    })
    const outside = path.resolve(FIXTURES, "..", "evil.ipynb")
    const result = await runOrThrow(pathSvc.relative(outside))
    expect(result.startsWith("..")).toBe(true)
    expect(result.endsWith("evil.ipynb")).toBe(true)
  })
})

describe("PathService.ensureInsideWorktree", () => {
  it("rejects a path outside the worktree by default and accepts it when allowOutsideWorktree: true", async () => {
    const worktree = FIXTURES
    const outside = path.join(worktree, "..", "..", "evil.ipynb")

    const pathSvcDefault = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    const defaultResult = await Effect.runPromise(
      pathSvcDefault.ensureInsideWorktree(outside).pipe(Effect.flip)
    )
    expect((defaultResult as { _tag?: string })._tag).toBe("PathOutsideWorktree")

    const pathSvcAllowed = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform,
      allowOutsideWorktree: true
    })
    const allowedResult = await Effect.runPromise(
      pathSvcAllowed.ensureInsideWorktree(outside)
    )
    expect(allowedResult).toBeUndefined()
  })

  it.skipIf(process.platform === "win32")("rejects a symlink inside the worktree that points outside", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-link-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-out-"))
    const target = path.join(outside, "secret.ipynb")
    const link = path.join(worktree, "link.ipynb")
    fs.writeFileSync(target, "{}")
    fs.symlinkSync(target, link)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const err = await Effect.runPromise(
        pathSvc.ensureInsideWorktree(link).pipe(Effect.flip)
      )
      expect((err as { _tag?: string })._tag).toBe("PathOutsideWorktree")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("rejects a nonexistent target under a symlinked ancestor", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-ancestor-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-ancestor-out-"))
    fs.symlinkSync(outside, path.join(worktree, "escape"))
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const err = await Effect.runPromise(
        pathSvc.ensureInsideWorktree(path.join(worktree, "escape", "new", "file.ipynb")).pipe(Effect.flip)
      )
      expect((err as { _tag?: string })._tag).toBe("PathOutsideWorktree")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("rejects a dangling symlink whose target is outside", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-dangling-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-dangling-out-"))
    const link = path.join(worktree, "dangling.ipynb")
    fs.symlinkSync(path.join(outside, "missing.ipynb"), link)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const err = await Effect.runPromise(
        pathSvc.ensureInsideWorktree(link).pipe(Effect.flip)
      )
      expect((err as { _tag?: string })._tag).toBe("PathOutsideWorktree")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("accepts an inside name that starts with two dots", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-path-dots-"))
    const file = path.join(worktree, "..notes.ipynb")
    fs.writeFileSync(file, "{}")
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromise(pathSvc.ensureInsideWorktree(file))
      expect(result).toBeUndefined()
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "win32")("rejects Windows paths on a different drive", async () => {
    const pathSvc = makePathService({
      directory: "C:\\work",
      worktree: "C:\\work",
      platform: "win32"
    })

    const err = await Effect.runPromise(
      pathSvc.ensureInsideWorktree("D:\\secret\\x.ipynb").pipe(Effect.flip)
    )
    expect((err as { _tag?: string })._tag).toBe("PathOutsideWorktree")
  })
})

describe("PathService.ensureIpynb", () => {
  it("flags a non-.ipynb path with warned: true and accepts .ipynb paths with warned: false (case-insensitive)", async () => {
    const pathSvc = makePathService({
      directory: FIXTURES,
      worktree: FIXTURES,
      platform: process.platform
    })

    const notIpynb = await runOrThrow(
      pathSvc.ensureIpynb(path.join(FIXTURES, "simple.txt"))
    )
    expect(notIpynb.warned).toBe(true)

    const ipynb = await runOrThrow(
      pathSvc.ensureIpynb(path.join(FIXTURES, "simple.ipynb"))
    )
    expect(ipynb.warned).toBe(false)

    const upperIpynb = await runOrThrow(
      pathSvc.ensureIpynb(path.join(FIXTURES, "simple.IPYNB"))
    )
    expect(upperIpynb.warned).toBe(false)
  })
})

describe("PathService.toDisplay", () => {
  it("returns forward slashes on every platform", () => {
    const pathSvc = makePathService({
      directory: "/foo",
      worktree: "/foo",
      platform: process.platform
    })
    const result = pathSvc.toDisplay("foo\\bar.ipynb")
    expect(result.includes("\\")).toBe(false)
    expect(result.endsWith("bar.ipynb")).toBe(true)
  })
})


  it.skipIf(process.platform === "win32")("does not rewrite backslashes in POSIX filenames", async () => {
    const pathSvc = makePathService({
      directory: "/foo",
      worktree: "/foo",
      platform: process.platform
    })
    expect(await Effect.runPromise(pathSvc.resolve("a\\b.ipynb"))).toBe(
      "/foo/a\\b.ipynb"
    )
  })

describe("PathService.writeFileSafe", () => {
  it.skipIf(process.platform === "win32")("rejects a target symlink that escapes the worktree", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-safe-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-safe-out-"))
    const target = path.join(outside, "keep.txt")
    const link = path.join(worktree, "out.txt")
    fs.writeFileSync(target, "outside")
    fs.symlinkSync(target, link)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromiseExit(pathSvc.writeFileSafe(link, "inside"))
      expect(result._tag).toBe("Failure")
      expect(fs.readFileSync(target, "utf8")).toBe("outside")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("refuses a symlink when noFollowFinal is requested", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-nofollow-"))
    const target = path.join(worktree, "target.txt")
    const link = path.join(worktree, "link.txt")
    fs.writeFileSync(target, "ORIGINAL")
    fs.symlinkSync(target, link)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromiseExit(
        pathSvc.writeFileSafe(link, "NEW", { noFollowFinal: true })
      )
      expect(result._tag).toBe("Failure")
      expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("rejects a path beneath a non-directory parent", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-notdir-"))
    const blocker = path.join(worktree, "blocker")
    fs.writeFileSync(blocker, "file")
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromiseExit(
        pathSvc.writeFileSafe(path.join(blocker, "notes.md"), "content")
      )
      expect(result._tag).toBe("Failure")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("refuses to overwrite a directory", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-dir-"))
    const target = path.join(worktree, "dir")
    fs.mkdirSync(target)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromiseExit(
        pathSvc.writeFileSafe(target, "NEW")
      )
      expect(result._tag).toBe("Failure")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("writes through a symlink whose target stays inside the worktree", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-safe-"))
    const target = path.join(worktree, "target.txt")
    const link = path.join(worktree, "link.txt")
    fs.writeFileSync(target, "old")
    fs.symlinkSync(target, link)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      await runOrThrow(pathSvc.writeFileSafe(link, "new"))
      expect(fs.readFileSync(target, "utf8")).toBe("new")
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("keeps the rename in the original directory when the parent is swapped after revalidation", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-dirfd-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-dirfd-out-"))
    const sub = path.join(worktree, "sub")
    const parked = path.join(worktree, "sub-parked")
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(sub, "notes.md"), "ORIGINAL")
    fs.writeFileSync(path.join(outside, "notes.md"), "OUTSIDE")
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    setBeforeRenameHook(() => {
      if (fs.existsSync(sub) && !fs.lstatSync(sub).isSymbolicLink()) {
        fs.renameSync(sub, parked)
        fs.symlinkSync(outside, sub)
      }
    })
    try {
      await runOrThrow(pathSvc.writeFileSafe(path.join(sub, "notes.md"), "SECRET"))
      expect(fs.readFileSync(path.join(outside, "notes.md"), "utf8")).toBe("OUTSIDE")
      expect(fs.readFileSync(path.join(parked, "notes.md"), "utf8")).toBe("SECRET")
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it("refuses to write and reports cancellation when the signal is already aborted", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-abort-"))
    const target = path.join(worktree, "notes.md")
    const controller = new AbortController()
    controller.abort()
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform,
      signal: controller.signal
    })
    try {
      const error = await Effect.runPromise(
        pathSvc.writeFileSafe(target, "CONTENT").pipe(Effect.flip)
      )
      expect((error as { _tag?: string })._tag).toBe("NotebookValidation")
      expect(fs.existsSync(target)).toBe(false)
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("checks the path-service signal even when an unaborted explicit signal is provided", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-path-signal-"))
    const target = path.join(worktree, "notes.md")
    fs.writeFileSync(target, "ORIGINAL")
    const pathController = new AbortController()
    pathController.abort()
    const explicitController = new AbortController()
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform,
      signal: pathController.signal
    })
    try {
      const error = await Effect.runPromise(
        pathSvc
          .writeFileSafe(target, "NEW", { signal: explicitController.signal })
          .pipe(Effect.flip)
      )
      expect((error as { _tag?: string })._tag).toBe("NotebookValidation")
      expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("checks the explicit signal when the path-service signal is unaborted", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-explicit-signal-"))
    const target = path.join(worktree, "notes.md")
    fs.writeFileSync(target, "ORIGINAL")
    const pathController = new AbortController()
    const explicitController = new AbortController()
    explicitController.abort()
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform,
      signal: pathController.signal
    })
    try {
      const error = await Effect.runPromise(
        pathSvc
          .writeFileSafe(target, "NEW", { signal: explicitController.signal })
          .pipe(Effect.flip)
      )
      expect((error as { _tag?: string })._tag).toBe("NotebookValidation")
      expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("checks every signal in beforeRename and keeps the original file", async () => {
    for (const abortWhich of ["path", "explicit"] as const) {
      const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-multi-rename-"))
      const target = path.join(worktree, "notes.md")
      fs.writeFileSync(target, "ORIGINAL")
      const pathController = new AbortController()
      const explicitController = new AbortController()
      setBeforeRenameHook(() => {
        if (abortWhich === "path") pathController.abort()
        else explicitController.abort()
      })
      const pathSvc = makePathService({
        directory: worktree,
        worktree,
        platform: process.platform,
        signal: pathController.signal
      })
      try {
        const error = await Effect.runPromise(
          pathSvc
            .writeFileSafe(target, "NEW", { signal: explicitController.signal })
            .pipe(Effect.flip)
        )
        expect((error as { _tag?: string })._tag).toBe("NotebookValidation")
        expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL")
        expect(fs.readdirSync(worktree).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
      } finally {
        setBeforeRenameHook(undefined)
        fs.rmSync(worktree, { recursive: true, force: true })
      }
    }
  })

  it("keeps the existing file and cleans temp files when aborted before rename", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-abort-rename-"))
    const target = path.join(worktree, "notes.md")
    fs.writeFileSync(target, "ORIGINAL")
    const controller = new AbortController()
    setBeforeRenameHook(() => {
      controller.abort()
    })
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform,
      signal: controller.signal
    })
    try {
      const error = await Effect.runPromise(
        pathSvc.writeFileSafe(target, "NEW").pipe(Effect.flip)
      )
      expect((error as { _tag?: string })._tag).toBe("NotebookValidation")
      expect(fs.readFileSync(target, "utf8")).toBe("ORIGINAL")
      expect(fs.readdirSync(worktree).filter((entry) => entry.endsWith(".tmp"))).toEqual([])
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(worktree, { recursive: true, force: true })
    }
  })

  it("refuses to write through a hard link to a file outside the worktree", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-hardlink-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-hardlink-out-"))
    const outsideFile = path.join(outside, "notes.md")
    const link = path.join(worktree, "notes.md")
    fs.writeFileSync(outsideFile, "OUTSIDE")
    fs.linkSync(outsideFile, link)
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromiseExit(
        pathSvc.writeFileSafe(link, "SECRET")
      )
      expect(result._tag).toBe("Failure")
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("OUTSIDE")
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("rejects an ancestor symlink outside the worktree", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-safe-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-write-safe-out-"))
    fs.symlinkSync(outside, path.join(worktree, "escape"))
    const pathSvc = makePathService({
      directory: worktree,
      worktree,
      platform: process.platform
    })
    try {
      const result = await Effect.runPromiseExit(
        pathSvc.writeFileSafe(path.join(worktree, "escape", "newdir", "out.txt"), "x")
      )
      expect(result._tag).toBe("Failure")
      expect(fs.readdirSync(outside)).toEqual([])
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("symlinked worktree roots", () => {
  it("writes an export when only the worktree root is a symlink", async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-symlink-root-"))
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-symlink-link-")), "root")
    fs.symlinkSync(real, link)
    const file = path.join(real, "notes.md")
    try {
      const svc = makePathService({
        directory: real,
        worktree: link,
        platform: process.platform
      })
      await expect(runOrThrow(svc.writeFileSafe(file, "EXPORT"))).resolves.toBeUndefined()
      expect(fs.readFileSync(file, "utf8")).toBe("EXPORT")
    } finally {
      fs.rmSync(real, { recursive: true, force: true })
      fs.rmSync(path.dirname(link), { recursive: true, force: true })
    }
  })

  it("writes an export when the write directory itself is a symlink", async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-symlink-dir-"))
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-symlink-dir-link-")), "root")
    fs.symlinkSync(real, link)
    const file = path.join(link, "notes.md")
    try {
      const svc = makePathService({
        directory: link,
        worktree: link,
        platform: process.platform
      })
      await expect(runOrThrow(svc.writeFileSafe(file, "EXPORT"))).resolves.toBeUndefined()
      expect(fs.readFileSync(path.join(real, "notes.md"), "utf8")).toBe("EXPORT")
    } finally {
      fs.rmSync(real, { recursive: true, force: true })
      fs.rmSync(path.dirname(link), { recursive: true, force: true })
    }
  })
})
