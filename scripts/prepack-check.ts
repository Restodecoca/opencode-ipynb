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

const licenseFileFor = (packageDir: string): string | undefined => {
  const rank = (name: string): number => {
    const lower = name.toLowerCase()
    if (lower === "license" || lower === "license.md" || lower === "license.txt") return 0
    if (lower.startsWith("license")) return 1
    if (lower.startsWith("copying")) return 2
    return 3
  }
  return fs
    .readdirSync(packageDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /^(licen[cs]e|copying|notice)([-._]|$)/i.test(entry.name)
    )
    .map((entry) => entry.name)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0]
}

const packageLicense = (pkg: Record<string, unknown>): string | undefined => {
  if (typeof pkg.license === "string") return pkg.license
  const license = pkg.license
  if (
    license !== null &&
    typeof license === "object" &&
    "type" in license &&
    typeof (license as { type?: unknown }).type === "string"
  ) {
    return (license as { type: string }).type
  }
  return undefined
}

const bundledThirdPartyPackages = async () => {
  const build = await Bun.build({
    entrypoints: [
      path.join(root, "src", "index.ts"),
      path.join(root, "src", "lsp.ts"),
      path.join(root, "src", "rpc.ts")
    ],
    target: "bun",
    external: ["effect", "effect/*"],
    metafile: true
  })
  if (!build.success || build.metafile === undefined) {
    const details = build.logs.map((log) => String(log)).join("; ")
    throw new Error(`bun build did not report metafile inputs: ${details}`)
  }
  const packageDirs = new Map<string, string>()
  for (const input of Object.keys(build.metafile.inputs)) {
    const normalized = input.replace(/\\/g, "/")
    const matches = [...normalized.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)]
    const last = matches[matches.length - 1]
    if (last === undefined || last.index === undefined) continue
    const name = last[1]
    if (name === undefined) continue
    const packageDir = path.resolve(
      root,
      normalized.slice(0, last.index + last[0].length)
    )
    packageDirs.set(packageDir, name)
  }
  const packages: Array<{
    name: string
    version: string
    license: string
    licenseText: string
  }> = []
  for (const [packageDir, name] of packageDirs) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(packageDir, "package.json"), "utf8")
    ) as Record<string, unknown>
    const license = packageLicense(pkg)
    if (license === undefined) {
      throw new Error(`${name} has no SPDX license field`)
    }
    if (typeof pkg.version !== "string") {
      throw new Error(`${name} has no version field`)
    }
    const licenseFile = licenseFileFor(packageDir)
    if (licenseFile === undefined) {
      throw new Error(`${name} has no license, copying, or notice file`)
    }
    packages.push({
      name,
      version: pkg.version,
      license,
      licenseText: fs
        .readFileSync(path.join(packageDir, licenseFile), "utf8")
        .replace(/\r\n/g, "\n")
        .trimEnd()
    })
  }
  return packages.sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version) ||
      a.license.localeCompare(b.license)
  )
}

const verifyThirdPartyNotices = (
  notices: string,
  packages: ReadonlyArray<{
    name: string
    version: string
    license: string
    licenseText: string
  }>
): string[] => {
  const failures: string[] = []
  const normalizedNotices = notices.replace(/\r\n/g, "\n")
  const inventory = /^## Bundled packages[^\n]*\n([\s\S]*?)^## License texts/m.exec(
    normalizedNotices
  )
  if (inventory === null) {
    return ["THIRD_PARTY_NOTICES.md is missing the Bundled packages section"]
  }
  const listed = [...inventory[1]!.matchAll(/^- `([^`]+)` (\S+) — (.+)$/gm)].map(
    (match) => `${match[1]}@${match[2]} (${match[3]})`
  )
  const expected = packages.map(
    (entry) => `${entry.name}@${entry.version} (${entry.license})`
  )
  const missing = expected.filter((entry) => !listed.includes(entry))
  const extra = listed.filter((entry) => !expected.includes(entry))
  if (missing.length > 0) {
    failures.push(
      `THIRD_PARTY_NOTICES.md is missing bundled packages: ${missing.join(", ")}`
    )
  }
  if (extra.length > 0) {
    failures.push(
      `THIRD_PARTY_NOTICES.md lists packages that are not bundled: ${extra.join(", ")}`
    )
  }
  if (new Set(listed).size !== listed.length) {
    failures.push("THIRD_PARTY_NOTICES.md lists duplicate bundled packages")
  }
  for (const entry of packages) {
    const reference = `- \`${entry.name}\` ${entry.version} (${entry.license})`
    if (!normalizedNotices.includes(reference)) {
      failures.push(
        `THIRD_PARTY_NOTICES.md does not associate ${entry.name}@${entry.version} with its license text`
      )
    }
    if (!normalizedNotices.includes(entry.licenseText)) {
      failures.push(
        `THIRD_PARTY_NOTICES.md is missing the license text for ${entry.name}@${entry.version}`
      )
    }
  }
  return failures
}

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
try {
  const packages = await bundledThirdPartyPackages()
  const notices = fs.readFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), "utf8")
  failures.push(...verifyThirdPartyNotices(notices, packages))
  console.log(
    `prepack: verified third-party notices for ${packages.length} bundled packages`
  )
} catch (error) {
  failures.push(
    `third-party notice verification failed: ${error instanceof Error ? error.message : String(error)}`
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
