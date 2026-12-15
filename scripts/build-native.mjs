#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { MACOS_DEPLOYMENT_TARGET } from "./native-binary.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const source = join(root, "native", "src", "opencode_ipynb_native.c")
const platformTag =
  process.platform === "darwin"
    ? "darwin"
    : `${process.platform}-${process.arch}`
const outDir = join(root, "native", "build", platformTag)
const out = join(outDir, "opencode_ipynb_native.node")
const stageFlag = process.argv.indexOf("--stage")
const stageDir =
  stageFlag >= 0 && process.argv[stageFlag + 1] !== undefined
    ? resolve(process.argv[stageFlag + 1])
    : undefined
const stage = () => {
  if (stageDir === undefined) return
  mkdirSync(stageDir, { recursive: true })
  copyFileSync(out, join(stageDir, "opencode_ipynb_native.node"))
}
mkdirSync(outDir, { recursive: true })
const nodeRoot = resolve(dirname(process.execPath), "..")
const includeDir = process.env.NODE_INCLUDE_DIR ?? join(nodeRoot, "include", "node")
if (process.platform === "win32") {
  const require = createRequire(import.meta.url)
  const nodeGyp = require.resolve("node-gyp/bin/node-gyp.js")
  const env = { ...process.env }
  delete env.npm_config_nodedir
  const result = spawnSync(process.execPath, [nodeGyp, "rebuild", "--directory", join(root, "native")], {
    cwd: root,
    stdio: "inherit",
    env
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
  const built = join(root, "native", "build", "Release", "opencode_ipynb_native.node")
  if (!existsSync(built)) {
    console.error(`native: expected ${built} after node-gyp rebuild`)
    process.exit(1)
  }
  mkdirSync(outDir, { recursive: true })
  copyFileSync(built, out)
  stage()
  console.log(`native: built ${out}`)
  process.exit(0)
}
const compiler = process.env.CC ?? "cc"
const macUniversal = process.env.OPENCODE_IPYNB_MACOS_UNIVERSAL === "1"
const args = [
  "-shared", "-fPIC", "-O2", "-std=c11",
  `-I${includeDir}`,
  "-DNODE_GYP_MODULE_NAME=opencode_ipynb_native",
  source,
  "-o", out,
  ...(process.platform === "darwin"
    ? [
        ...(macUniversal ? ["-arch", "x86_64", "-arch", "arm64"] : []),
        `-mmacosx-version-min=${MACOS_DEPLOYMENT_TARGET}`,
        "-undefined", "dynamic_lookup"
      ]
    : ["-ldl"])
]
const result = spawnSync(compiler, args, { stdio: "inherit" })
if (result.status !== 0) process.exit(result.status ?? 1)
stage()
console.log(`native: built ${out}`)
