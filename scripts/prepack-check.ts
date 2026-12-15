#!/usr/bin/env bun
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const root = path.resolve(import.meta.dir, "..")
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
  "python/ipynb_helper/__init__.py",
  "python/ipynb_helper/env.py",
  "python/ipynb_helper/one_shot.py",
  "python/ipynb_helper/outputs.py",
  "python/ipynb_helper/processes.py",
  "python/ipynb_helper/protocol.py",
  "python/ipynb_helper/runtime.py",
  "python/ipynb_helper/serve_loop.py",
  "python/ipynb_helper/serve_request.py",
  "python/ipynb_helper/state.py",
  "python/ipynb_helper/validation.py",
  "python/requirements.txt",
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
    for (const forbidden of [".github/", "scripts/", "specs/", "proofs/", "test/", "docs/"]) {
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
