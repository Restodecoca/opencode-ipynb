import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { permissionAliases } from "../../src/services/PermissionService.js"

describe("permissionAliases", () => {
  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("returns both the lexical and real path for a symlink alias", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-perm-alias-"))
    const real = path.join(dir, "real.ipynb")
    const alias = path.join(dir, "alias.ipynb")
    fs.writeFileSync(real, "{}")
    fs.symlinkSync(real, alias)
    try {
      const paths = await permissionAliases(alias, [dir])
      expect(paths).toContain(alias)
      // The real alias comes back resolved; on macOS the temp dir itself is a
      // symlink (/tmp -> /private/tmp), so the resolved spelling differs.
      expect(paths).toContain(fs.realpathSync.native(real))
      expect(paths).toContain("alias.ipynb")
      expect(paths).toContain("real.ipynb")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("resolves the real parent for a new file under a symlinked directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-perm-dir-"))
    const real = path.join(root, "real")
    const link = path.join(root, "link")
    fs.mkdirSync(real)
    fs.symlinkSync(real, link)
    try {
      const paths = await permissionAliases(path.join(link, "new.ipynb"))
      expect(paths).toHaveLength(2)
      // The file does not exist yet, so resolve its parent: on macOS the temp
      // dir itself is a symlink (/tmp -> /private/tmp) and a lexical compare
      // reports a spurious mismatch.
      expect(fs.realpathSync.native(path.dirname(paths[1]!))).toBe(fs.realpathSync.native(real))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform === "win32")("emits relative aliases when the base root is itself a symlink", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-perm-root-"))
    const real = path.join(root, "real")
    const link = path.join(root, "link")
    fs.mkdirSync(real)
    fs.symlinkSync(real, link)
    const file = path.join(real, "secret.ipynb")
    fs.writeFileSync(file, "{}")
    try {
      const paths = await permissionAliases(file, [link, link])
      expect(paths).toContain("secret.ipynb")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("resolves a not-yet-existing file through a symlinked ancestor", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-perm-deep-"))
    const real = path.join(root, "real")
    const link = path.join(root, "link")
    fs.mkdirSync(real)
    fs.symlinkSync(real, link)
    const file = path.join(link, "new", "out.py")
    try {
      const paths = await permissionAliases(file, [root])
      expect(paths).toContain(file)
      // The file does not exist yet, but its parent does: expect the resolved
      // spelling of the parent (macOS spells the temp dir through a symlink).
      expect(paths).toContain(path.join(fs.realpathSync.native(real), "new", "out.py"))
      expect(paths).toContain(path.join("real", "new", "out.py"))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

})
