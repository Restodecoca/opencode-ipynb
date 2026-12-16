import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { verifyThirdPartyNotices } from "../../scripts/third-party-notices.mjs"

const root = path.resolve(__dirname, "..", "..")
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8")

interface BundledPackage {
  readonly name: string
  readonly version: string
  readonly license: string
  readonly licenseText: string
}

const licenseFileFor = (packageDir: string): string => {
  const rank = (name: string): number => {
    const lower = name.toLowerCase()
    if (lower === "license" || lower === "license.md" || lower === "license.txt") return 0
    if (lower.startsWith("license")) return 1
    if (lower.startsWith("copying")) return 2
    return 3
  }
  const files = fs
    .readdirSync(packageDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /^(licen[cs]e|copying|notice)([-._]|$)/i.test(entry.name)
    )
    .map((entry) => entry.name)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  if (files.length === 0) {
    throw new Error(`no license, copying, or notice file in ${packageDir}`)
  }
  return files[0]!
}

const licenseField = (pkg: Record<string, unknown>): string => {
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
  throw new Error(`${String(pkg.name)} has no SPDX license field`)
}

const bundledPackages = async (): Promise<BundledPackage[]> => {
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
    throw new Error(
      `bun build failed: ${build.logs.map((log) => String(log)).join("; ")}`
    )
  }
  const dirs = new Map<string, string>()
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
    dirs.set(packageDir, name)
  }
  return [...dirs.entries()]
    .map(([packageDir, name]): BundledPackage => {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(packageDir, "package.json"), "utf8")
      ) as Record<string, unknown>
      if (typeof pkg.version !== "string") {
        throw new Error(`${name} has no version field`)
      }
      const licenseFile = licenseFileFor(packageDir)
      return {
        name,
        version: pkg.version,
        license: licenseField(pkg),
        licenseText: fs
          .readFileSync(path.join(packageDir, licenseFile), "utf8")
          .replace(/\r\n/g, "\n")
          .trimEnd()
      }
    })
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) ||
        a.version.localeCompare(b.version) ||
        a.license.localeCompare(b.license)
    )
}

describe("third-party notices", () => {
  it(
    "lists every bundled package with exact version and reproduces its license text",
    async () => {
      const packages = await bundledPackages()
      expect(packages.length).toBe(29)
      expect(packages.map((pkg) => pkg.name)).not.toContain("effect")

      const notices = read("THIRD_PARTY_NOTICES.md").replace(/\r\n/g, "\n")
      const inventory = /^## Bundled packages[^\n]*\n([\s\S]*?)^## License texts/m.exec(
        notices
      )
      expect(inventory).not.toBeNull()
      const listed = [...inventory![1]!.matchAll(/^- `([^`]+)` (\S+) — (.+)$/gm)].map(
        (match) => `${match[1]}@${match[2]} (${match[3]})`
      )
      expect(listed).toEqual(
        packages.map((pkg) => `${pkg.name}@${pkg.version} (${pkg.license})`)
      )
      expect(verifyThirdPartyNotices(notices, packages)).toEqual([])
      expect(notices).not.toContain("node_modules/<package>")
      expect(notices).not.toContain("upstream repository")
    },
    20_000
  )

  it(
    "binds each package version and SPDX identifier to its own license section",
    async () => {
      const packages = await bundledPackages()
      const notices = read("THIRD_PARTY_NOTICES.md").replace(/\r\n/g, "\n")
      expect(verifyThirdPartyNotices(notices, packages)).toEqual([])

      const wrongHeader = notices.replace(
        "## Bundled packages (29)",
        "## Bundled packages (28)"
      )
      expect(wrongHeader).not.toBe(notices)
      expect(
        verifyThirdPartyNotices(wrongHeader, packages).join(" ")
      ).toContain("header lists 28 packages")

      const debug = packages.find((pkg) => pkg.name === "debug")
      expect(debug).toBeDefined()
      const debugReference = `- \`debug\` ${debug!.version} (${debug!.license})`
      expect(notices).toContain(debugReference)

      const wrongVersion = notices.replace(
        debugReference,
        `- \`debug\` 9.9.9 (${debug!.license})`
      )
      expect(
        verifyThirdPartyNotices(wrongVersion, packages).join(" ")
      ).toContain("unknown package debug")

      const missingSection = notices.replace(`${debugReference}\n`, "")
      expect(
        verifyThirdPartyNotices(missingSection, packages).join(" ")
      ).toContain("does not associate debug@")

      const corruptedText = notices.replace(
        debug!.licenseText,
        debug!.licenseText.replace(
          "Permission is hereby granted",
          "Permission is denied"
        )
      )
      expect(corruptedText).not.toBe(notices)
      const withTextElsewhere = corruptedText.replace(
        "# Third-party notices",
        `# Third-party notices\n\n${debug!.licenseText}`
      )
      expect(
        verifyThirdPartyNotices(withTextElsewhere, packages).join(" ")
      ).toContain("does not match debug@")
    },
    20_000
  )

  it("ships and verifies the notices in the package and tarball smoke test", () => {
    const pkg = JSON.parse(read("package.json")) as { files: string[] }
    expect(pkg.files).toContain("THIRD_PARTY_NOTICES.md")
    const prepack = read("scripts/prepack-check.ts")
    expect(prepack).toContain("verifyThirdPartyNotices")
    expect(prepack).toContain("bundledThirdPartyPackages")
    expect(prepack).toContain("./third-party-notices.mjs")
    const smoke = read("scripts/tarball-smoke.mjs")
    expect(smoke).toContain("THIRD_PARTY_NOTICES.md")
    expect(smoke).toContain("installed THIRD_PARTY_NOTICES.md does not match")
    expect(smoke.startsWith("#!/usr/bin/env bun\n")).toBe(true)
    expect(smoke).toContain("process.versions.bun === undefined")
  })
})
