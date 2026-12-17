import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"

const root = path.resolve(__dirname, "..", "..")
const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.resolve(root, file), "utf8")) as Record<string, unknown>

describe("Effect version alignment", () => {
  it("uses one patched Effect 4 runtime for the plugin and the OpenCode SDK", () => {
    const pkg = readJson("package.json")
    const dev = pkg.devDependencies as Record<string, string>
    const installedPath = path.resolve(root, "node_modules/effect/package.json")
    const installed = readJson("node_modules/effect/package.json")
    const sdkPath = path.resolve(root, "node_modules/@opencode/plugin/package.json")
    const sdk = readJson("node_modules/@opencode/plugin/package.json")

    expect(dev.effect).toBe("4.1.5")
    expect(installed.version).toBe(dev.effect)
    expect(sdk.dependencies).toEqual(expect.objectContaining({ effect: expect.any(String) }))
    expect(fs.realpathSync.native(Bun.resolveSync("effect/package.json", path.dirname(sdkPath)))).toBe(
      fs.realpathSync.native(installedPath)
    )
  })
})
