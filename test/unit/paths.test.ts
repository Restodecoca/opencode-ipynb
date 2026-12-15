import { describe, expect, it } from "bun:test"
import * as os from "node:os"
import * as path from "node:path"
import {
  absoluteDriveRoot,
  hasIpynbExtension,
  isAbsolutePath,
  makeRelative,
  normalizeSlashes,
  pathInside,
  resolveAgainstBase,
  toForwardSlashes
} from "../../src/utils/paths.js"

const identity = (value: string): string => value

describe("normalizeSlashes", () => {
  it("converts slashes according to the target platform", () => {
    expect(normalizeSlashes("C:/work/a\\b", "win32")).toBe("C:\\work\\a\\b")
    expect(normalizeSlashes("a\\b/c", "linux")).toBe("a/b/c")
    expect(normalizeSlashes("a\\b/c", "darwin")).toBe("a/b/c")
    expect(normalizeSlashes("plain", "linux")).toBe("plain")
  })

  it("uses the host platform when no platform is supplied", () => {
    const expected = process.platform === "win32" ? "a\\b\\c" : "a/b/c"
    expect(normalizeSlashes("a\\b/c")).toBe(expected)
  })
})

describe("absoluteDriveRoot", () => {
  it("turns a bare drive letter into a root only on win32", () => {
    expect(absoluteDriveRoot("C:", "win32")).toBe("C:\\")
    expect(absoluteDriveRoot("z:", "win32")).toBe("z:\\")
    expect(absoluteDriveRoot("C:\\", "win32")).toBe("C:\\")
    expect(absoluteDriveRoot("C:/", "win32")).toBe("C:/")
    expect(absoluteDriveRoot("C:folder", "win32")).toBe("C:folder")
    expect(absoluteDriveRoot("CD:", "win32")).toBe("CD:")
    expect(absoluteDriveRoot("1:", "win32")).toBe("1:")
    expect(absoluteDriveRoot("C:", "linux")).toBe("C:")
    expect(absoluteDriveRoot("C:", "darwin")).toBe("C:")
    expect(absoluteDriveRoot("", "win32")).toBe("")
  })
})

describe("isAbsolutePath", () => {
  it("recognizes POSIX, drive, and UNC absolute paths", () => {
    expect(isAbsolutePath("/")).toBe(true)
    expect(isAbsolutePath("/tmp/notebook.ipynb")).toBe(true)
    expect(isAbsolutePath("C:\\work\\notebook.ipynb")).toBe(true)
    expect(isAbsolutePath("C:/work/notebook.ipynb")).toBe(true)
    expect(isAbsolutePath("\\\\server\\share\\notebook.ipynb")).toBe(true)
  })

  it("rejects empty, drive-relative, and plain relative paths", () => {
    expect(isAbsolutePath("")).toBe(false)
    expect(isAbsolutePath("C:")).toBe(false)
    expect(isAbsolutePath("C:relative.ipynb")).toBe(false)
    expect(isAbsolutePath("\\work\\notebook.ipynb")).toBe(false)
    expect(isAbsolutePath("notes/notebook.ipynb")).toBe(false)
    expect(isAbsolutePath("notes/C:/notebook.ipynb")).toBe(false)
    expect(isAbsolutePath("notes/a\\b/notebook.ipynb")).toBe(false)
    expect(isAbsolutePath("./notebook.ipynb")).toBe(false)
    expect(isAbsolutePath("..\\notebook.ipynb")).toBe(false)
  })
})

describe("hasIpynbExtension", () => {
  it("matches .ipynb case-insensitively and rejects other names", () => {
    expect(hasIpynbExtension("notebook.ipynb")).toBe(true)
    expect(hasIpynbExtension("NOTES.IPYNB")).toBe(true)
    expect(hasIpynbExtension("/tmp/Mixed.IpYnB")).toBe(true)
    expect(hasIpynbExtension(".ipynb")).toBe(true)
    expect(hasIpynbExtension("")).toBe(false)
    expect(hasIpynbExtension("notebook.ipynb.bak")).toBe(false)
    expect(hasIpynbExtension("notebook.py")).toBe(false)
    expect(hasIpynbExtension("ipynb")).toBe(false)
    expect(hasIpynbExtension("notebook.ipynb ")).toBe(false)
  })
})

describe("resolveAgainstBase", () => {
  it("keeps absolute inputs as resolved paths", () => {
    expect(
      resolveAgainstBase({
        inputPath: "/outside/notebook.ipynb",
        base: "/base",
        platform: "linux",
        resolveAbsolute: identity
      })
    ).toBe("/outside/notebook.ipynb")
    expect(
      resolveAgainstBase({
        inputPath: "C:\\outside\\notebook.ipynb",
        base: "/base",
        platform: "win32",
        resolveAbsolute: identity
      })
    ).toBe("C:\\outside\\notebook.ipynb")
  })

  it("resolves relative inputs directly when the base is empty", () => {
    expect(
      resolveAgainstBase({
        inputPath: "notebook.ipynb",
        base: "",
        platform: "linux",
        resolveAbsolute: identity
      })
    ).toBe("notebook.ipynb")
  })

  it("joins relative inputs against the base with one platform separator", () => {
    expect(
      resolveAgainstBase({
        inputPath: "child.ipynb",
        base: "/base",
        platform: "linux",
        resolveAbsolute: identity
      })
    ).toBe("/base/child.ipynb")
    expect(
      resolveAgainstBase({
        inputPath: "child.ipynb",
        base: "/base/",
        platform: "linux",
        resolveAbsolute: identity
      })
    ).toBe("/base/child.ipynb")
    expect(
      resolveAgainstBase({
        inputPath: "nested/child.ipynb",
        base: "/",
        platform: "darwin",
        resolveAbsolute: identity
      })
    ).toBe("/nested/child.ipynb")
    expect(
      resolveAgainstBase({
        inputPath: "child.ipynb",
        base: "C:\\base",
        platform: "win32",
        resolveAbsolute: identity
      })
    ).toBe("C:\\base\\child.ipynb")
    expect(
      resolveAgainstBase({
        inputPath: "child.ipynb",
        base: "C:\\base\\",
        platform: "win32",
        resolveAbsolute: identity
      })
    ).toBe("C:\\base\\child.ipynb")
  })

  it("uses the host platform separator and the default resolver", () => {
    const base = path.join(os.tmpdir(), "ipynb-resolve-base")
    const sep = process.platform === "win32" ? "\\" : "/"
    expect(
      resolveAgainstBase({
        inputPath: "child.ipynb",
        base,
        resolveAbsolute: identity
      })
    ).toBe(`${base}${sep}child.ipynb`)
    expect(
      resolveAgainstBase({
        inputPath: "child.ipynb",
        base
      })
    ).toBe(path.resolve(base, "child.ipynb"))
    expect(
      resolveAgainstBase({
        inputPath: "/absolute/child.ipynb",
        base,
        platform: process.platform
      })
    ).toBe(path.resolve("/absolute/child.ipynb"))
  })
})

describe("makeRelative", () => {
  it("returns the target by default", () => {
    expect(makeRelative("/base", "/base/child.ipynb")).toBe("/base/child.ipynb")
    expect(makeRelative("", "target")).toBe("target")
  })

  it("delegates to the supplied relative function", () => {
    expect(
      makeRelative("from", "to", {
        platform: "linux",
        relativeFn: (from, to) => `${from}->${to}`
      })
    ).toBe("from->to")
  })
})

describe("toForwardSlashes", () => {
  it("replaces every backslash and leaves other characters intact", () => {
    expect(toForwardSlashes("C:\\work\\nested/notebook.ipynb")).toBe(
      "C:/work/nested/notebook.ipynb"
    )
    expect(toForwardSlashes("already/forward")).toBe("already/forward")
    expect(toForwardSlashes("")).toBe("")
  })
})

describe("pathInside", () => {
  it("accepts the root itself and nested paths", () => {
    const root = path.join(os.tmpdir(), "ipynb-path-inside-root")
    expect(pathInside(root, root)).toBe(true)
    expect(pathInside(root, path.join(root, "nested", "file.ipynb"))).toBe(true)
    expect(pathInside(`${root}${path.sep}`, path.join(root, "file.ipynb"))).toBe(true)
    expect(pathInside(root, path.join(root, "..notes.ipynb"))).toBe(true)
  })

  it("rejects parent, sibling-prefix, and outside paths", () => {
    const root = path.join(os.tmpdir(), "ipynb-path-inside-root")
    expect(pathInside(root, path.dirname(root))).toBe(false)
    expect(pathInside(root, `${root}-sibling`)).toBe(false)
    expect(pathInside(root, path.join(root, "..", "other", "file.ipynb"))).toBe(false)
    expect(pathInside(root, path.resolve(os.tmpdir(), "other.ipynb"))).toBe(false)
  })
})
