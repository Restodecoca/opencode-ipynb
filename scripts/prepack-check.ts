#!/usr/bin/env bun
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const helperDir = path.join(root, "python", "ipynb_helper")
const helperFiles = fs
  .readdirSync(helperDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
  .map((entry) => `python/ipynb_helper/${entry.name}`)
  .sort()
const releaseBinaries: ReadonlyArray<{ readonly path: string; readonly magic: ReadonlyArray<number> }> = [
  {
    path: "native/build/linux-x64/opencode_ipynb_native.node",
    magic: [0x7f, 0x45, 0x4c, 0x46]
  },
  {
    path: "native/build/linux-arm64/opencode_ipynb_native.node",
    magic: [0x7f, 0x45, 0x4c, 0x46]
  },
  {
    path: "native/build/win32-x64/opencode_ipynb_native.node",
    magic: [0x4d, 0x5a]
  }
]
const requireAllNative = process.env.OPENCODE_IPYNB_REQUIRE_ALL_NATIVE === "1"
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
  "native/build/opencode_ipynb_native.node",
  ...(requireAllNative
    ? [
        ...releaseBinaries.map((entry) => entry.path),
        "native/build/darwin/opencode_ipynb_native.node"
      ]
    : []),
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
if (requireAllNative) {
  for (const entry of releaseBinaries) {
    const file = path.join(root, entry.path)
    if (!fs.existsSync(file)) continue
    const header = fs.readFileSync(file).subarray(0, entry.magic.length)
    if (!header.equals(Buffer.from(entry.magic))) {
      failures.push(`${entry.path} does not match the expected binary format`)
    }
  }
  const darwin = path.join(root, "native/build/darwin/opencode_ipynb_native.node")
  if (fs.existsSync(darwin)) {
    const header = fs.readFileSync(darwin).subarray(0, 4)
    const thinMachO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe])
    const fatMachO = Buffer.from([0xca, 0xfe, 0xba, 0xbe])
    if (!header.equals(thinMachO) && !header.equals(fatMachO)) {
      failures.push("native/build/darwin/opencode_ipynb_native.node does not match the expected binary format")
    }
  }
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
