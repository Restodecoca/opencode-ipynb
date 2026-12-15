import { spawnSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const source = join(root, "native", "src", "opencode_ipynb_native.c")
const platformTag =
  process.platform === "darwin"
    ? "darwin"
    : `${process.platform}-${process.arch}`
const binary = join(
  root,
  "native",
  "build",
  platformTag,
  "opencode_ipynb_native.node"
)
const stale =
  !existsSync(binary) ||
  (existsSync(source) && statSync(source).mtimeMs > statSync(binary).mtimeMs)
if (stale) {
  const result = spawnSync("node", [join(root, "scripts", "build-native.mjs")], {
    cwd: root,
    stdio: "inherit"
  })
  if (result.status !== 0) {
    throw new Error(`native addon build failed with status ${result.status}`)
  }
}
