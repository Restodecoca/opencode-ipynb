import { describe, expect, it } from "bun:test"
import * as path from "node:path"
import {
  clearReadIdentities,
  consumeReadIdentity,
  recordReadIdentity
} from "../../src/utils/fs/read-identity.js"
import {
  clearPermissionAliases,
  permissionAliases,
  recordPermissionAlias
} from "../../src/services/PermissionService.js"

describe("scoped session state", () => {
  it("isolates approved read identities between plugin scopes", () => {
    const a = {}
    const b = {}
    const file = path.resolve("/tmp/scoped-read.ipynb")
    recordReadIdentity(file, 12, 34, a)
    expect(consumeReadIdentity(file, b)).toBeUndefined()
    expect(consumeReadIdentity(file)).toBeUndefined()
    expect(consumeReadIdentity(file, a)).toEqual({ dev: 12, ino: 34 })
    expect(consumeReadIdentity(file, a)).toBeUndefined()
  })

  it("clears only the requested scope", () => {
    const a = {}
    const b = {}
    const fileA = path.resolve("/tmp/scoped-clear-a.ipynb")
    const fileB = path.resolve("/tmp/scoped-clear-b.ipynb")
    recordReadIdentity(fileA, 1, 2, a)
    recordReadIdentity(fileB, 1, 2, b)
    clearReadIdentities(a)
    expect(consumeReadIdentity(fileA, a)).toBeUndefined()
    expect(consumeReadIdentity(fileB, b)).toEqual({ dev: 1, ino: 2 })
  })

  it("isolates approved permission alias spellings between plugin scopes", async () => {
    const a = {}
    const b = {}
    const rootA = path.resolve("/tmp/scoped-alias-a")
    const rootB = path.resolve("/tmp/scoped-alias-b")
    const canonical = path.resolve("/tmp/scoped-alias-real.ipynb")
    recordPermissionAlias(canonical, "alias.ipynb", rootA, a)
    recordPermissionAlias(canonical, "alias.ipynb", rootB, b)
    const aliasesA = await permissionAliases(canonical, [rootA], { scope: a })
    const aliasesB = await permissionAliases(canonical, [rootB], { scope: b })
    expect(aliasesA).toContain("alias.ipynb")
    expect(aliasesB).toContain("alias.ipynb")
    clearPermissionAliases(a)
    const afterClearA = await permissionAliases(canonical, [rootA], { scope: a })
    const afterClearB = await permissionAliases(canonical, [rootB], { scope: b })
    expect(afterClearA).not.toContain("alias.ipynb")
    expect(afterClearB).toContain("alias.ipynb")
  })
})
