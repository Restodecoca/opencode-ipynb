#!/usr/bin/env bun
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  NATIVE_PLATFORMS,
  hostNativeTag,
  verifyNativeFile
} from "./native-binary.mjs"

const root = path.resolve(import.meta.dir, "..")
const helperDir = path.join(root, "python", "ipynb_helper")
const helperFiles = fs
  .readdirSync(helperDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
  .map((entry) => `python/ipynb_helper/${entry.name}`)
  .sort()
const requireAllNative = process.env.OPENCODE_IPYNB_REQUIRE_ALL_NATIVE === "1"
const hostTag = hostNativeTag()
if (hostTag === undefined) {
  console.error(`prepack: unsupported host platform ${process.platform}-${process.arch}`)
  process.exit(1)
}
const hostBinary = NATIVE_PLATFORMS.find((entry) => entry.tag === hostTag)
if (hostBinary === undefined) {
  console.error(`prepack: missing native platform definition for ${hostTag}`)
  process.exit(1)
}
const allowedNativeFiles = new Set(NATIVE_PLATFORMS.map((entry) => entry.path))
const required = [
  "dist/index.js",
  "dist/index.d.ts",
  "dist/lsp.js",
  "dist/lsp.d.ts",
  "dist/rpc.js",
  "dist/rpc.d.ts",
  "server.js",
  "server.d.ts",
  "python/ipynb_runner.py",
  ...helperFiles,
  "python/requirements.txt",
  hostBinary.path,
  ...(requireAllNative ? NATIVE_PLATFORMS.map((entry) => entry.path) : []),
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md"
]

const failures: string[] = []
for (const entry of required) {
  if (!fs.existsSync(path.join(root, entry))) {
    failures.push(`${entry} is missing from the repository; run: bun run build`)
  }
}
for (const platform of NATIVE_PLATFORMS) {
  const file = path.join(root, platform.path)
  if (!fs.existsSync(file)) continue
  if (!requireAllNative && platform.tag !== hostTag) continue
  failures.push(
    ...verifyNativeFile(file, platform.tag, {
      requireUniversal: platform.tag === "darwin" && requireAllNative
    })
  )
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`prepack: ${failure}`)
  process.exit(1)
}

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-prepack-"))
try {
  let packed: string[] = []
  try {
    const output = execFileSync(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", temporary],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, npm_config_dry_run: "false" }
      }
    )
    const parsed = JSON.parse(output) as Array<{ files?: Array<{ path: string }>; filename?: string }>
    packed = (parsed[0]?.files ?? []).map((file) => file.path)
    const filename = parsed[0]?.filename
    if (filename === undefined) throw new Error("npm pack did not return a tarball filename")
    for (const entry of required) {
      if (!packed.includes(entry)) failures.push(`${entry} is not in the packed file set`)
    }
    for (const entry of packed) {
      if (!entry.startsWith("native/build/")) continue
      if (!allowedNativeFiles.has(entry)) {
        failures.push(`${entry} is an unexpected native artifact in the packed file set`)
      }
    }
    for (const forbidden of [".github/", "scripts/", "test/", "docs/"]) {
      if (packed.some((entry) => entry.startsWith(forbidden))) {
        failures.push(`${forbidden} must not be shipped`)
      }
    }
    execFileSync(process.execPath, [path.join(root, "scripts", "tarball-smoke.mjs"), path.join(temporary, filename)], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, npm_config_dry_run: "false" }
    })
  } catch (error) {
    failures.push(
      `package verification failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`prepack: ${failure}`)
    process.exitCode = 1
  } else {
    console.log(`prepack: ${packed.length} packed files; rebuilt artifacts and tarball imports verified`)
  }
} finally {
  fs.rmSync(temporary, { recursive: true, force: true })
}
