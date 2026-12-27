import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { requirePythonExecutable } from "../helpers.js"
import {
  NATIVE_ADDON_EXPORTS,
  verifyNativeAddonExports
} from "../../scripts/native-exports.mjs"
import { npmInvocation } from "../../scripts/npm-command.mjs"

const root = path.resolve(__dirname, "..", "..")
const bun = process.execPath
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8")
const yaml = (file: string): Record<string, any> =>
  Bun.YAML.parse(read(file)) as Record<string, any>

const temporaryRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-tooling-"))

type GateCoverageRow = {
  readonly file: string
  readonly fnf?: number
  readonly fnh?: number
  readonly lf?: number
  readonly lh?: number
}

const collectSourceFiles = (): string[] => {
  const files: string[] = []
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(absolute)
      else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
        files.push(path.relative(root, absolute).replace(/\\/g, "/"))
      }
    }
  }
  walk(path.join(root, "src"))
  return files.sort()
}

const formatLcov = (rows: ReadonlyArray<GateCoverageRow>): string =>
  rows
    .map((row) =>
      [
        `SF:${row.file}`,
        `FNF:${row.fnf ?? 10}`,
        `FNH:${row.fnh ?? row.fnf ?? 10}`,
        `LF:${row.lf ?? 100}`,
        `LH:${row.lh ?? row.lf ?? 100}`,
        "end_of_record"
      ].join("\n")
    )
    .join("\n") + "\n"

const runCoverageCheck = (
  contents: string,
  env: NodeJS.ProcessEnv
): ReturnType<typeof spawnSync> => {
  const dir = temporaryRoot()
  try {
    const report = path.join(dir, "lcov.info")
    fs.writeFileSync(report, contents)
    return spawnSync(bun, [path.join(root, "scripts", "check-coverage.ts"), report], {
      cwd: root,
      encoding: "utf8",
      env
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("release dependency policy", () => {
  it("pins a zod release with the constrained-collection fix", () => {
    const pkg = JSON.parse(read("package.json")) as {
      devDependencies: Record<string, string>
    }
    expect(pkg.devDependencies.zod).toBe("4.6.7")
  })

  it("rebuilds before checking the package and smoke-tests the packed tarball", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(pkg.scripts.prepack).toBe(
      "bun run build:native && bun run build && bun run scripts/prepack-check.ts"
    )
    expect(pkg.devDependencies["node-gyp"]).toBe("13.2.0")
    expect(read("scripts/prepack-check.ts")).toContain("tarball-smoke.mjs")
    expect(read("scripts/prepack-check.ts")).not.toContain("staleMarkers")
    expect(read("scripts/build-native.mjs")).not.toMatch(/npm_config_nodedir\s*:/)
  })

  it("invokes npm portably in prepack and tarball smoke", () => {
    expect(npmInvocation(["pack", "--json"], "linux", undefined)).toEqual({
      command: "npm",
      args: ["pack", "--json"]
    })
    expect(
      npmInvocation(["install", "pkg.tgz"], "win32", "C:\\Windows\\System32\\cmd.exe")
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "npm.cmd", "install", "pkg.tgz"]
    })
    expect(npmInvocation(["pack"], "win32", "")).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", "npm.cmd", "pack"]
    })
    for (const script of ["scripts/prepack-check.ts", "scripts/tarball-smoke.mjs"]) {
      const source = read(script)
      expect(source).toContain("npmInvocation")
      expect(source).not.toMatch(/execFileSync\(\s*"npm"/)
    }
  })

  it("clears stale Python mutation cache without swallowing deletion failures", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>
    }
    const script = pkg.scripts["test:mutation:python"]
    expect(script).toContain("pathlib.Path('mutants')")
    expect(script).toContain("shutil.rmtree(p)")
    expect(script).not.toContain("ignore_errors=True")
  })

  it("checks configured mutation-module metadata behaviorally", () => {
    const pyproject = read("pyproject.toml")
    const block = /only_mutate\s*=\s*\[(.*?)\]/s.exec(pyproject)
    expect(block).not.toBeNull()
    const modules = [...(block?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]!
    )
    expect(modules.length).toBeGreaterThan(0)
    const invoke = (setup: (dir: string, stats: string) => void) => {
      const dir = temporaryRoot()
      try {
        const stats = path.join(dir, "mutmut-cicd-stats.json")
        fs.writeFileSync(
          stats,
          JSON.stringify({ total: 10, killed: 10, survived: 0, no_tests: 0 })
        )
        setup(dir, stats)
        return spawnSync(
          requirePythonExecutable(),
          [path.join(root, "scripts", "check-mutation.py")],
          {
            cwd: root,
            encoding: "utf8",
            env: { ...process.env, MUTATION_STATS: stats }
          }
        )
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
    const missing = invoke((dir) => {
      fs.mkdirSync(path.join(dir, "python", "ipynb_helper"), { recursive: true })
    })
    expect(missing.status).not.toBe(0)
    expect(String(missing.stderr)).toContain("mutation metadata missing")
    expect(String(missing.stderr)).toContain(modules[0]!)
    const empty = invoke((dir) => {
      for (const module of modules) {
        const target = path.join(dir, `${module}.meta`)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, "")
      }
    })
    expect(empty.status).not.toBe(0)
    expect(String(empty.stderr)).toContain(modules[0]!)
    const present = invoke((dir) => {
      for (const module of modules) {
        const target = path.join(dir, `${module}.meta`)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, "{}")
      }
    })
    expect(present.status).toBe(0)
  })

  it("derives the shipped helper file list from python/ipynb_helper/*.py", () => {
    const helperFiles = fs
      .readdirSync(path.join(root, "python", "ipynb_helper"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
      .map((entry) => `python/ipynb_helper/${entry.name}`)
      .sort()
    expect(helperFiles.length).toBeGreaterThan(0)
    for (const script of ["scripts/prepack-check.ts", "scripts/tarball-smoke.mjs"]) {
      const source = read(script)
      expect(source).toContain("readdirSync")
      expect(source).toContain('endsWith(".py")')
      expect(source).toContain("python/ipynb_runner.py")
      expect(source).toContain("python/requirements.txt")
      expect(source).not.toContain("python/ipynb_helper/__init__.py")
    }
  })
})

describe("source hygiene", () => {
  it("keeps src free of explanatory line and block comments", () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return walk(full)
        return entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
          ? [full]
          : []
      })
    const offenders: string[] = []
    for (const file of walk(path.join(root, "src"))) {
      const lines = fs.readFileSync(file, "utf8").split("\n")
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!.trim()
        if (line.startsWith("//") || line.startsWith("/*") || line.startsWith("/**")) {
          offenders.push(`${path.relative(root, file)}:${index + 1}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})

describe("coverage gate", () => {
  const sourceFiles = (): string[] => {
    const files: string[] = []
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name)
        if (entry.isDirectory()) walk(absolute)
        else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
          files.push(path.relative(root, absolute).replace(/\\/g, "/"))
        }
      }
    }
    walk(path.join(root, "src"))
    return files.sort()
  }
  type CoverageRow = {
    readonly file: string
    readonly fnf?: number
    readonly fnh?: number
    readonly lf?: number
    readonly lh?: number
  }
  const lcov = (rows: ReadonlyArray<CoverageRow>): string =>
    rows
      .map((row) =>
        [
          `SF:${row.file}`,
          `FNF:${row.fnf ?? 10}`,
          `FNH:${row.fnh ?? row.fnf ?? 10}`,
          `LF:${row.lf ?? 100}`,
          `LH:${row.lh ?? row.lf ?? 100}`,
          "end_of_record"
        ].join("\n")
      )
      .join("\n") + "\n"
  const sourceRows = (
    overrides?: (file: string) => Partial<CoverageRow>
  ): CoverageRow[] =>
    sourceFiles().map((file) => ({ file, ...(overrides?.(file) ?? {}) }))
  const check = (contents: string): ReturnType<typeof spawnSync> => {
    const dir = temporaryRoot()
    try {
      const report = path.join(dir, "lcov.info")
      fs.writeFileSync(report, contents)
      return spawnSync(bun, [path.join(root, "scripts", "check-coverage.ts"), report], {
        cwd: root,
        encoding: "utf8"
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it("rejects a report whose source function coverage is below the threshold", () => {
    const result = check(
      lcov(sourceRows(() => ({ fnf: 100, fnh: 79, lf: 100, lh: 95 })))
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain("function coverage")
  })

  it("accepts a report meeting both thresholds", () => {
    const result = check(lcov(sourceRows()))
    expect(result.status).toBe(0)
  })

  it("rejects a report with no src rows", () => {
    const result = check(
      lcov([{ file: "test/helpers.ts", fnf: 10, fnh: 10, lf: 100, lh: 100 }])
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain(
      "no src/ coverage records found"
    )
  })

  it("rejects a source file below the per-file floor even when the aggregate passes", () => {
    const result = check(
      lcov(
        sourceRows((file) =>
          file === "src/services/path/PathService.ts" ? { lf: 100, lh: 12 } : {}
        )
      )
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain(
      "per-file floor"
    )
  })

  it("computes the aggregate over src rows and ignores test helpers", () => {
    const result = check(
      lcov([
        ...sourceRows(() => ({ fnf: 100, fnh: 90, lf: 100, lh: 90 })),
        { file: "test/helpers.ts", fnf: 100, fnh: 0, lf: 100, lh: 0 }
      ])
    )
    expect(result.status).toBe(0)
    expect(String(result.stdout)).toContain("src functions 90.00%, lines 90.00%")
  })

  it("rejects duplicate source records instead of letting a later row overwrite an earlier one", () => {
    const rows = sourceRows()
    const duplicate = rows[0]!
    const result = check(
      lcov([
        { ...duplicate, lf: 100, lh: 0 },
        ...rows,
        { ...duplicate, lf: 100, lh: 100 }
      ])
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain(
      "duplicate lcov coverage records"
    )
  })

  it("rejects a missing or malformed source record", () => {
    const valid = lcov(sourceRows())
    const withoutOne = valid.replace(
      "SF:" + sourceFiles()[0] + "\n",
      "SF:src/missing-file.ts\n"
    )
    const missing = check(withoutOne)
    expect(missing.status).not.toBe(0)
    expect(String(missing.stdout) + String(missing.stderr)).toContain(
      "was never loaded by a test"
    )
    const malformed = check(
      lcov(sourceRows()).replace("LF:100\nLH:100\n", "")
    )
    expect(malformed.status).not.toBe(0)
    expect(String(malformed.stdout) + String(malformed.stderr)).toContain(
      "incomplete lcov coverage record"
    )
  })
})

describe("native binary validation", () => {
  const elf = (machine: number): Buffer => {
    const buffer = Buffer.alloc(64)
    buffer.set([0x7f, 0x45, 0x4c, 0x46], 0)
    buffer[4] = 2
    buffer[5] = 1
    buffer.writeUInt16LE(3, 16)
    buffer.writeUInt16LE(machine, 18)
    return buffer
  }
  const pe = (machine: number, optionalMagic = 0x20b): Buffer => {
    const buffer = Buffer.alloc(0x80)
    buffer.writeUInt16LE(0x5a4d, 0)
    buffer.writeUInt32LE(0x40, 0x3c)
    buffer.writeUInt32LE(0x00004550, 0x40)
    buffer.writeUInt16LE(machine, 0x44)
    buffer.writeUInt16LE(optionalMagic, 0x58)
    return buffer
  }
  const machoSlice = (cpu: number, minVersion: number): Buffer => {
    const buffer = Buffer.alloc(64)
    buffer.writeUInt32LE(0xfeedfacf, 0)
    buffer.writeUInt32LE(cpu, 4)
    buffer.writeUInt32LE(0, 8)
    buffer.writeUInt32LE(6, 12)
    buffer.writeUInt32LE(1, 16)
    buffer.writeUInt32LE(24, 20)
    buffer.writeUInt32LE(0x32, 32)
    buffer.writeUInt32LE(24, 36)
    buffer.writeUInt32LE(1, 40)
    buffer.writeUInt32LE(minVersion, 44)
    buffer.writeUInt32LE(0, 48)
    buffer.writeUInt32LE(0, 52)
    return buffer
  }
  const version = (major: number, minor = 0): number =>
    (major << 16) | (minor << 8)
  const universal = (minVersion = version(11)): Buffer => {
    const x64 = machoSlice(0x01000007, minVersion)
    const arm64 = machoSlice(0x0100000c, minVersion)
    const header = Buffer.alloc(8 + 2 * 20)
    header.writeUInt32BE(0xcafebabe, 0)
    header.writeUInt32BE(2, 4)
    const entries = [x64, arm64]
    const cpus = [0x01000007, 0x0100000c]
    let offset = header.length
    for (let index = 0; index < entries.length; index += 1) {
      const base = 8 + index * 20
      header.writeUInt32BE(cpus[index]!, base)
      header.writeUInt32BE(0, base + 4)
      header.writeUInt32BE(offset, base + 8)
      header.writeUInt32BE(entries[index]!.length, base + 12)
      header.writeUInt32BE(0, base + 16)
      offset += entries[index]!.length
    }
    return Buffer.concat([header, x64, arm64])
  }

  it("keeps the native export manifest identical to the C export table", () => {
    const cSource = read("native/src/opencode_ipynb_native.c")
    const init = /static napi_value init\([\s\S]*?napi_property_descriptor properties\[\] = \{([\s\S]*?)\n  \};/.exec(
      cSource
    )
    expect(init).not.toBeNull()
    const entries = [
      ...init![1]!.matchAll(
        /\{"([^"]+)", NULL, (js_[a-z0-9_]+), NULL, NULL, NULL, napi_default, NULL\}/g
      )
    ].map((match) => ({ name: match[1]!, handler: match[2]! }))
    expect(entries.length).toBe(21)
    expect(entries.map((entry) => entry.name)).toEqual([
      ...NATIVE_ADDON_EXPORTS
    ])
    expect(new Set(NATIVE_ADDON_EXPORTS).size).toBe(
      NATIVE_ADDON_EXPORTS.length
    )
    for (const entry of entries) {
      expect(
        cSource,
        entry.handler
      ).toContain(
        `static napi_value ${entry.handler}(napi_env env, napi_callback_info info)`
      )
    }
  })

  it("checks every manifest export as a function at runtime", () => {
    const complete = Object.fromEntries(
      NATIVE_ADDON_EXPORTS.map((name) => [name, () => undefined])
    )
    expect(verifyNativeAddonExports(complete)).toEqual([])
    const missing = { ...complete }
    delete missing[NATIVE_ADDON_EXPORTS[0]!]
    expect(verifyNativeAddonExports(missing)).toContain(
      `loaded addon is missing ${NATIVE_ADDON_EXPORTS[0]}`
    )
    const wrongType = {
      ...complete,
      [NATIVE_ADDON_EXPORTS[1]!]: "not a function"
    }
    expect(verifyNativeAddonExports(wrongType)).toContain(
      `loaded addon is missing ${NATIVE_ADDON_EXPORTS[1]}`
    )
    expect(read("scripts/verify-native.mjs")).toContain(
      "verifyNativeAddonExports"
    )
    expect(read("scripts/tarball-smoke.mjs")).toContain(
      "NATIVE_ADDON_EXPORTS"
    )
  })

  it("keeps executable shebang scripts executable on POSIX", () => {
    for (const script of [
      "scripts/verify-native.mjs",
      "scripts/tarball-smoke.mjs"
    ]) {
      expect(read(script).startsWith("#!/usr/bin/env ")).toBe(true)
      if (process.platform !== "win32") {
        expect(
          fs.statSync(path.join(root, script)).mode & 0o111,
          script
        ).not.toBe(0)
      }
    }
  })

  it("validates architecture, fat slices and deployment target", async () => {
    const { validateNativeBuffer, MACOS_DEPLOYMENT_TARGET } = await import(
      "../../scripts/native-binary.mjs"
    )
    expect(MACOS_DEPLOYMENT_TARGET).toBe("11.0")
    expect(validateNativeBuffer(elf(62), "linux-x64")).toEqual([])
    expect(validateNativeBuffer(elf(183), "linux-arm64")).toEqual([])
    expect(validateNativeBuffer(elf(62), "linux-arm64").join(" ")).toContain(
      "does not match"
    )
    expect(validateNativeBuffer(pe(0x8664), "win32-x64")).toEqual([])
    expect(validateNativeBuffer(pe(0xaa64), "win32-x64").join(" ")).toContain(
      "does not match"
    )
    expect(validateNativeBuffer(pe(0x8664, 0x10b), "win32-x64").join(" ")).toContain(
      "not PE32+"
    )
    const truncatedPe = pe(0x8664).subarray(0, 88)
    expect(validateNativeBuffer(truncatedPe, "win32-x64").join(" ")).toContain(
      "outside the file"
    )
    expect(
      validateNativeBuffer(universal(), "darwin", { requireUniversal: true })
    ).toEqual([])
    expect(
      validateNativeBuffer(universal(version(12)), "darwin", {
        requireUniversal: true
      }).join(" ")
    ).toContain("exceeds 11.0")
    expect(
      validateNativeBuffer(machoSlice(0x01000007, version(11)), "darwin", {
        requireUniversal: false
      })
    ).toEqual([])
    expect(
      validateNativeBuffer(machoSlice(0x01000007, version(11)), "darwin", {
        requireUniversal: true
      }).join(" ")
    ).toContain("must be a universal")
    const missingArm64 = Buffer.alloc(8 + 20 + 64)
    missingArm64.writeUInt32BE(0xcafebabe, 0)
    missingArm64.writeUInt32BE(1, 4)
    missingArm64.writeUInt32BE(0x01000007, 8)
    missingArm64.writeUInt32BE(0, 12)
    missingArm64.writeUInt32BE(28, 16)
    missingArm64.writeUInt32BE(64, 20)
    missingArm64.writeUInt32BE(0, 24)
    machoSlice(0x01000007, version(11)).copy(missingArm64, 28)
    expect(
      validateNativeBuffer(missingArm64, "darwin", { requireUniversal: true }).join(
        " "
      )
    ).toContain("missing arm64 slice")
  })
})

describe("CI release gates", () => {
  it("runs the suite once and preserves the failing log", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const steps = ci.jobs.test.steps as Array<{ name?: string; run?: string }>
    const test = steps.find((step) => step.name === "Test with coverage")
    expect(test?.run).toContain("bun test --coverage")
    expect(test?.run).not.toMatch(/while|attempt|retry/i)
    const artifacts = steps.find((step) => step.name === "Upload coverage and test log")
    expect(artifacts?.name).toBe("Upload coverage and test log")
  })

  it("gates functions as well as lines", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const steps = ci.jobs.test.steps as Array<{
      name?: string
      run?: string
      env?: Record<string, string>
    }>
    const coverage = steps.find((step) => step.name === "Check coverage thresholds")
    expect(coverage?.run).toContain("bun run scripts/check-coverage.ts coverage/lcov.info")
    expect(coverage?.env?.COVERAGE_THRESHOLD).toBeUndefined()
    expect(coverage?.env?.COVERAGE_FILE_THRESHOLD).toBeUndefined()
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.COVERAGE_THRESHOLD
    delete env.COVERAGE_FILE_THRESHOLD
    const files = collectSourceFiles()
    expect(files.length).toBeGreaterThan(0)
    const rows = (overrides?: (file: string) => Partial<GateCoverageRow>): GateCoverageRow[] =>
      files.map((file) => ({ file, ...(overrides?.(file) ?? {}) }))
    const failedFunctions = runCoverageCheck(
      formatLcov(rows(() => ({ fnf: 1000, fnh: 899, lf: 1000, lh: 1000 }))),
      env
    )
    expect(failedFunctions.status).not.toBe(0)
    expect(String(failedFunctions.stderr) + String(failedFunctions.stdout)).toContain(
      "function coverage"
    )
    const failedLines = runCoverageCheck(
      formatLcov(rows(() => ({ fnf: 1000, fnh: 1000, lf: 1000, lh: 899 }))),
      env
    )
    expect(failedLines.status).not.toBe(0)
    expect(String(failedLines.stderr) + String(failedLines.stdout)).toContain(
      "line coverage"
    )
    const passed = runCoverageCheck(formatLcov(rows()), env)
    expect(passed.status).toBe(0)
    expect(String(passed.stdout)).toContain("threshold 90%; per-file lines 70%")
  })

  it("includes tsx source files in the coverage gate", () => {
    const files = collectSourceFiles()
    expect(files).toContain("src/tui.tsx")
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.COVERAGE_THRESHOLD
    delete env.COVERAGE_FILE_THRESHOLD
    const rows = files
      .filter((file) => file !== "src/tui.tsx")
      .map((file) => ({ file }))
    const result = runCoverageCheck(formatLcov(rows), env)
    expect(result.status).not.toBe(0)
    const output = String(result.stderr) + String(result.stdout)
    expect(output).toContain("src/tui.tsx was never loaded by a test and has no coverage row")
  })

  it("skips the slow lock benchmark in every job that runs bun test", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const jobs = ci.jobs as Record<
      string,
      {
        env?: Record<string, string>
        steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>
      }
    >
    let checked = 0
    for (const [jobName, job] of Object.entries(jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.run?.includes("bun test")) continue
        checked += 1
        const value = step.env?.SKIP_LOCK_BENCH ?? job.env?.SKIP_LOCK_BENCH
        expect(value, `${jobName}/${step.name}`).toBe("1")
      }
    }
    expect(checked).toBeGreaterThanOrEqual(5)
    const publish = yaml(".github/workflows/publish.yml")
    const publishStep = (publish.jobs.publish.steps as Array<{
      name?: string
      run?: string
      env?: Record<string, string>
    }>).find((step) => step.run?.includes("bun test"))
    expect(publishStep?.env?.SKIP_LOCK_BENCH).toBe("1")
  })

  it("pins third-party GitHub Actions to full commit SHAs", () => {
    for (const file of [
      ".github/workflows/ci.yml",
      ".github/workflows/mutation.yml",
      ".github/workflows/publish.yml",
      ".github/actions/setup-test-env/action.yml"
    ]) {
      const content = read(file)
      const refs = [...content.matchAll(/uses:\s*([^\s#]+)/g)].map(
        (match) => match[1]!
      )
      expect(refs.length, file).toBeGreaterThan(0)
      for (const ref of refs) {
        if (ref.startsWith("./")) continue
        expect(ref, `${file}: ${ref}`).toMatch(/^[^@]+@[0-9a-f]{40}$/)
      }
    }
  })

  it("configures Ruff lint rules in pyproject and runs the configured lint in CI", () => {
    const pyproject = read("pyproject.toml")
    expect(pyproject).toContain("[tool.ruff]")
    expect(pyproject).toContain('target-version = "py310"')
    expect(pyproject).toContain("[tool.ruff.lint]")
    const selectBlock = /\[tool\.ruff\.lint\][\s\S]*?select\s*=\s*\[([^\]]*)\]/.exec(
      pyproject
    )
    expect(
      [...(selectBlock?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1])
    ).toEqual(["F", "E9", "B", "PIE", "RET", "ASYNC"])
    expect(pyproject).toContain("[tool.ruff.lint.per-file-ignores]")
    expect(pyproject).toContain('"python/tests/*" = ["B023"]')
    const ci = yaml(".github/workflows/ci.yml")
    const lintStep = (ci.jobs.test.steps as Array<{ name?: string; run?: string }>).find(
      (step) => step.name === "Lint the Python helper"
    )
    expect(lintStep?.run).toContain("python -m ruff check python/")
    expect(lintStep?.run).not.toContain("--select")
    expect(lintStep?.run).not.toContain("pip install")
    expect(read("python/requirements-test.txt")).toContain("ruff==0.17.5")
  })

  it("runs mutation off pull requests and gates releases on both mutation suites", () => {
    const ci = yaml(".github/workflows/ci.yml")
    expect(ci.jobs.mutation).toBeUndefined()
    expect(JSON.stringify(ci)).not.toContain("test:mutation")
    const mutation = yaml(".github/workflows/mutation.yml")
    expect(mutation.on.push.branches).toEqual(["main"])
    expect(mutation.on.pull_request).toBeUndefined()
    expect(Array.isArray(mutation.on.schedule)).toBe(true)
    expect(mutation.on.workflow_dispatch).toBeDefined()
    const jobs = mutation.jobs as Record<
      string,
      {
        name?: string
        "runs-on"?: string
        needs?: unknown
        steps?: Array<{ name?: string; run?: string; uses?: string }>
      }
    >
    const entries = Object.values(jobs)
    expect(entries.map((job) => job.name).sort()).toEqual([
      "Mutation tests (Python)",
      "Mutation tests (TypeScript)"
    ])
    const typescriptJob = entries.find(
      (job) => job.name === "Mutation tests (TypeScript)"
    )
    const pythonJob = entries.find((job) => job.name === "Mutation tests (Python)")
    expect(typescriptJob?.["runs-on"]).toBe("ubuntu-latest")
    expect(pythonJob?.["runs-on"]).toBe("ubuntu-latest")
    expect(typescriptJob?.needs).toBeUndefined()
    expect(pythonJob?.needs).toBeUndefined()
    expect(
      typescriptJob?.steps?.some((step) => step.run?.includes("test:mutation:ts"))
    ).toBe(true)
    expect(
      typescriptJob?.steps?.some((step) => step.run?.includes("test:mutation:python"))
    ).toBe(false)
    expect(
      pythonJob?.steps?.some((step) => step.run?.includes("test:mutation:python"))
    ).toBe(true)
    expect(
      pythonJob?.steps?.some((step) => step.run?.includes("test:mutation:ts"))
    ).toBe(false)

    const policy = JSON.parse(read(".github/branch-protection.json")) as {
      required_status_checks: { checks: Array<{ context: string }> }
    }
    const protectedContexts = policy.required_status_checks.checks.map(
      (check) => check.context
    )
    expect(protectedContexts).not.toContain("Mutation tests")
    expect(protectedContexts).not.toContain("Mutation tests (TypeScript)")
    expect(protectedContexts).not.toContain("Mutation tests (Python)")

    const gateScript = read("scripts/check-release-gates.py")
    expect(gateScript).toContain('"Mutation tests (TypeScript)"')
    expect(gateScript).toContain('"Mutation tests (Python)"')
    const result = spawnSync(
      requirePythonExecutable(),
      [
        "-c",
        [
          "import importlib.util, json",
          "spec = importlib.util.spec_from_file_location('g', 'scripts/check-release-gates.py')",
          "m = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(m)",
          "policy = {'required_status_checks': {'checks': [{'context': 'Gate'}]}}",
          "print(json.dumps(m.release_contexts(policy)))",
          "print(json.dumps(m.release_contexts({'required_status_checks': {'checks': []}})))"
        ].join("\n")
      ],
      { cwd: root, encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    const lines = result.stdout.trim().replace(/\r\n/g, "\n").split("\n")
    expect(JSON.parse(lines[0]!)).toEqual([
      "Gate",
      "Mutation tests (TypeScript)",
      "Mutation tests (Python)"
    ])
    expect(JSON.parse(lines[1]!)).toEqual([])
    expect(String(result.stdout)).toContain('"Mutation tests (TypeScript)"')
    const assurance = read("docs/assurance.md")
    expect(assurance).toContain("mutation.yml")
    expect(assurance).toContain("Mutation tests (TypeScript)")
    expect(assurance).toContain("Mutation tests (Python)")
    const readme = read("README.md")
    expect(readme).toContain("mutation.yml")
    const contributing = read("docs/contributing.md")
    expect(contributing).toContain("mutation.yml")
  })

  it("uses the composite test environment action in test and platform jobs", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const action = yaml(".github/actions/setup-test-env/action.yml")
    expect(action.inputs["install-pyright"].default).toBe("true")
    expect(action.inputs["install-python-test-deps"].default).toBe("true")
    expect(action.inputs["build-native"].default).toBe("true")
    const setupSteps = action.runs.steps as Array<{ name?: string; uses?: string }>
    for (const name of [
      "Setup Bun",
      "Setup Node.js",
      "Install Node dependencies",
      "Build native addon"
    ]) {
      expect(setupSteps.some((step) => step.name === name), name).toBe(true)
    }
    const expected: Record<string, string> = {
      test: "3.12",
      "platform-windows": "3.12",
      "platform-macos": "3.12",
      "platform-linux-310": "3.10",
      "platform-linux-313": "3.13"
    }
    for (const [id, pythonVersion] of Object.entries(expected)) {
      const job = ci.jobs[id] as {
        steps: Array<{ uses?: string; with?: Record<string, string> }>
      }
      expect(job, id).toBeDefined()
      const setup = job.steps.find(
        (step) => step.uses === "./.github/actions/setup-test-env"
      )
      expect(setup, id).toBeDefined()
      expect(setup?.with?.["python-version"], id).toBe(pythonVersion)
      expect(setup?.with?.["install-pyright"] ?? "true", id).toBe("true")
      expect(setup?.with?.["install-python-test-deps"] ?? "true", id).toBe("true")
      expect(setup?.with?.["build-native"] ?? "true", id).toBe("true")
    }
  })

  it("installs Python and pyright on every Windows/macOS job", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const action = yaml(".github/actions/setup-test-env/action.yml")
    const setupSteps = action.runs.steps as Array<{
      name?: string
      uses?: string
      run?: string
    }>
    expect(
      setupSteps.some((step) => step.uses?.startsWith("actions/setup-python@"))
    ).toBe(true)
    expect(
      setupSteps.some((step) => step.run?.includes("requirements-test.txt"))
    ).toBe(true)
    expect(setupSteps.some((step) => step.run?.includes("pyright@"))).toBe(true)
    for (const id of ["platform-windows", "platform-macos"]) {
      const job = ci.jobs[id] as {
        steps: Array<{ name?: string; uses?: string; run?: string }>
      }
      expect(job).toBeDefined()
      expect(
        job.steps.some((step) => step.uses === "./.github/actions/setup-test-env")
      ).toBe(true)
      expect(
        job.steps.some(
          (step) =>
            step.run?.includes("python -m pytest python/tests") === true
        )
      ).toBe(true)
    }
  })

  it("runs Python pytest in every platform job", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const action = yaml(".github/actions/setup-test-env/action.yml")
    const setupSteps = action.runs.steps as Array<{
      name?: string
      uses?: string
      run?: string
    }>
    expect(
      setupSteps.some((step) => step.uses?.startsWith("actions/setup-python@"))
    ).toBe(true)
    expect(
      setupSteps.some((step) => step.run?.includes("requirements-test.txt"))
    ).toBe(true)
    for (const id of [
      "platform-windows",
      "platform-macos",
      "platform-linux-310",
      "platform-linux-313"
    ]) {
      const job = ci.jobs[id] as {
        steps: Array<{ name?: string; run?: string; uses?: string }>
      }
      expect(job).toBeDefined()
      expect(
        job.steps.some(
          (step) =>
            step.run?.includes("python -m pytest python/tests") === true
        ),
        id
      ).toBe(true)
      expect(
        job.steps.some((step) => step.uses === "./.github/actions/setup-test-env"),
        id
      ).toBe(true)
    }
  })

  it("names every CI job exactly as branch protection requires", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const policy = JSON.parse(read(".github/branch-protection.json")) as {
      required_status_checks: { checks: Array<{ context: string; app_id: number }> }
    }
    const jobNames = Object.values(
      ci.jobs as Record<string, { name?: string }>
    ).map((job) => job.name)
    for (const check of policy.required_status_checks.checks) {
      expect(jobNames).toContain(check.context)
      expect(check.app_id).toBe(15368)
    }
    for (const job of Object.values(
      ci.jobs as Record<string, { name?: string; strategy?: unknown }>
    )) {
      expect(job.strategy).toBeUndefined()
      expect(typeof job.name).toBe("string")
    }
  })

  it("rejects an empty required-check policy", () => {
    const result = spawnSync(
      requirePythonExecutable(),
      [
        "-c",
        [
          "import importlib.util",
          "spec = importlib.util.spec_from_file_location('g', 'scripts/check-release-gates.py')",
          "m = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(m)",
          "print(m.evaluate_gates([], [], [15368]))",
          "print(m.evaluate_gates([], m.release_contexts({'required_status_checks': {'checks': []}}), [15368]))"
        ].join("\n")
      ],
      { cwd: root, encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("contexts is empty")
  })

  it("enforces each required check's policy app id", () => {
    const result = spawnSync(
      requirePythonExecutable(),
      [
        "-c",
        [
          "import importlib.util",
          "spec = importlib.util.spec_from_file_location('g', 'scripts/check-release-gates.py')",
          "m = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(m)",
          "checks = [{'name': 'Gate', 'status': 'completed', 'conclusion': 'success', 'id': 1, 'started_at': '2026-01-01', 'app': {'id': 42}}]",
          "checks_wrong = [{'name': 'Gate', 'status': 'completed', 'conclusion': 'success', 'id': 1, 'started_at': '2026-01-01', 'app': {'id': 15368}}]",
          "print(m.evaluate_gates(checks, ['Gate'], [42, 15368], {'Gate': 42}))",
          "print(m.evaluate_gates(checks_wrong, ['Gate'], [42, 15368], {'Gate': 42}))",
          "print(m.evaluate_gates(checks, ['Gate'], [15368], {'Gate': 42}))"
        ].join("\n")
      ],
      { cwd: root, encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    const lines = result.stdout.trim().replace(/\r\n/g, "\n").split("\n")
    expect(lines[0]).toBe("[]")
    expect(lines[1]).toContain("no trusted check run")
    expect(lines[2]).toContain("not in allowed_check_app_ids")
  })

  it("accepts only commits on the default branch history", () => {
    const result = spawnSync(
      requirePythonExecutable(),
      [
        "-c",
        [
          "import importlib.util",
          "spec = importlib.util.spec_from_file_location('g', 'scripts/check-release-gates.py')",
          "m = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(m)",
          "print([m.commit_status_is_on_default(s) for s in ['identical', 'behind', 'ahead', 'diverged']])"
        ].join("\n")
      ],
      { cwd: root, encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    expect(result.stdout.trim().replace(/\r\n/g, "\n")).toBe("[True, True, False, False]")
  })

  it("keeps branch protection in the boolean shape the API accepts", () => {
    const policy = JSON.parse(read(".github/branch-protection.json")) as Record<string, unknown>
    for (const key of [
      "enforce_admins",
      "required_linear_history",
      "allow_force_pushes",
      "allow_deletions",
      "block_creations",
      "required_conversation_resolution",
      "lock_branch",
      "allow_fork_syncing"
    ]) {
      expect(typeof policy[key]).toBe("boolean")
    }
    expect(policy["required_signatures"]).toBeUndefined()
    expect("restrictions" in policy && policy["restrictions"] === null).toBe(true)
  })

  it("does not publish a prerelease to the latest tag", () => {
    const publish = yaml(".github/workflows/publish.yml")
    expect(publish.jobs.publish.if).toContain("prerelease")
  })

  it("verifies the exact release commit passed every required gate before publishing", () => {
    const publish = yaml(".github/workflows/publish.yml")
    const steps = publish.jobs.publish.steps as Array<{ name?: string; run?: string }>
    const gate = steps.find((step) => step.name === "Verify commit passed all release gates")
    expect(gate?.run).toContain("scripts/check-release-gates.py")
    const policy = JSON.parse(read(".github/branch-protection.json")) as {
      required_status_checks: {
        strict: boolean
        checks: Array<{ context: string; app_id: number }>
      }
    }
    expect(policy.required_status_checks.strict).toBe(true)
    expect(
      policy.required_status_checks.checks.map((check) => check.context)
    ).toEqual(
      expect.arrayContaining([
        "Typecheck, test, build, pack",
        "Windows typecheck and tests",
        "macOS typecheck and tests",
        "Dependency audit"
      ])
    )
    expect(
      policy.required_status_checks.checks.map((check) => check.context)
    ).not.toContain("Mutation tests")
    expect(
      policy.required_status_checks.checks.map((check) => check.context)
    ).not.toContain("Mutation tests (TypeScript)")
    expect(
      policy.required_status_checks.checks.map((check) => check.context)
    ).not.toContain("Mutation tests (Python)")
    expect(
      policy.required_status_checks.checks.map((check) => check.context)
    ).not.toContain("TLA+ models and Lean proofs")
    expect(
      policy.required_status_checks.checks.every(
        (check) => check.app_id === 15368
      )
    ).toBe(true)
  })

  it("prepares Node and Python and runs ast-grep before publishing checks", () => {
    const publish = yaml(".github/workflows/publish.yml")
    const steps = publish.jobs.publish.steps as Array<{
      name?: string
      run?: string
      uses?: string
    }>
    const indexOf = (name: string) => steps.findIndex((step) => step.name === name)
    expect(indexOf("Setup Node.js")).toBeGreaterThan(-1)
    expect(indexOf("Setup Node.js")).toBeLessThan(
      indexOf("Verify tag matches package version")
    )
    expect(indexOf("Setup Python")).toBeLessThan(
      indexOf("Verify commit passed all release gates")
    )
    expect(
      steps.some((step) => step.run?.includes("lint:ast-grep"))
    ).toBe(true)
    expect(
      steps.some((step) => step.run?.includes("test:ast-grep"))
    ).toBe(true)
  })

  it("builds and ships native addons for every supported release platform", () => {
    const publish = yaml(".github/workflows/publish.yml")
    const nativeJob = publish.jobs["build-native"] as {
      strategy?: { matrix?: { include?: Array<{ tag?: string }> } }
      steps?: Array<{ name?: string; run?: string; uses?: string }>
    }
    expect(nativeJob).toBeDefined()
    expect(
      (nativeJob.strategy?.matrix?.include ?? [])
        .map((entry) => entry.tag)
        .sort()
    ).toEqual(["darwin", "linux-arm64", "linux-x64", "win32-x64"])
    expect(
      nativeJob.steps?.some((step) => step.run?.includes("build-native.mjs --stage"))
    ).toBe(true)
    expect(
      nativeJob.steps?.some((step) =>
        step.run?.includes("build-native-linux-container.sh")
      )
    ).toBe(true)
    expect(
      nativeJob.steps?.some(
        (step) =>
          step.run?.includes("verify-native.mjs") &&
          step.run?.includes("matrix.tag")
      )
    ).toBe(true)
    expect(read("scripts/build-native-linux-container.sh")).toContain("manylinux_2_28")
    expect(read("scripts/build-native-linux-container.sh")).toContain("@sha256:")
    expect(read("scripts/build-native-linux-container.sh")).toContain("sha256sum -c -")
    const publishJob = publish.jobs.publish as {
      needs?: string | string[]
      env?: Record<string, string>
      steps?: Array<{ name?: string; run?: string; uses?: string }>
    }
    expect(publishJob.needs).toBe("build-native")
    expect(publishJob.env?.OPENCODE_IPYNB_REQUIRE_ALL_NATIVE).toBe("1")
    expect(nativeJob.steps?.some((step) => step.uses?.startsWith("actions/setup-python@")))
      .toBe(true)
    expect(
      publishJob.steps?.some((step) => step.uses?.startsWith("actions/download-artifact@"))
    ).toBe(true)
    expect(
      publishJob.steps?.some((step) => step.run?.includes("scripts/prepack-check.ts"))
    ).toBe(true)
    expect(
      publishJob.steps?.some((step) => step.run?.includes("bun run prepack"))
    ).toBe(false)
    const pkg = JSON.parse(read("package.json")) as { files: string[] }
    for (const pathEntry of [
      "native/build/linux-x64/opencode_ipynb_native.node",
      "native/build/linux-arm64/opencode_ipynb_native.node",
      "native/build/darwin/opencode_ipynb_native.node",
      "native/build/win32-x64/opencode_ipynb_native.node"
    ]) {
      expect(pkg.files).toContain(pathEntry)
    }
    expect(pkg.files).not.toContain("native/build/*.node")
    expect(pkg.files).not.toContain("native/build/**/*.node")
    expect(read("scripts/prepack-check.ts")).toContain("OPENCODE_IPYNB_REQUIRE_ALL_NATIVE")
    expect(read("scripts/build-native.mjs")).toContain("MACOS_DEPLOYMENT_TARGET")
    expect(read("scripts/build-native.mjs")).toContain("-mmacosx-version-min=")
  })

  it("resolves the addon from the package root without probing parent node_modules", () => {
    const dir = temporaryRoot()
    try {
      const packageRoot = path.join(dir, "node_modules", "opencode-ipynb")
      const distDir = path.join(packageRoot, "dist")
      fs.mkdirSync(distDir, { recursive: true })
      fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "opencode-ipynb" }))
      const modulePath = path.join(distDir, "native-fs-addon.ts")
      fs.copyFileSync(path.join(root, "src", "utils", "fs", "native-fs-addon.ts"), modulePath)
      const tag =
        process.platform === "darwin"
          ? "darwin"
          : `${process.platform}-${process.arch}`
      const built = path.join(root, "native", "build", tag, "opencode_ipynb_native.node")
      expect(fs.existsSync(built)).toBe(true)
      const fakeParent = path.join(dir, "node_modules", "native", "build", tag)
      fs.mkdirSync(fakeParent, { recursive: true })
      fs.copyFileSync(built, path.join(fakeParent, "opencode_ipynb_native.node"))
      const result = spawnSync(
        bun,
        [
          "-e",
          `const { pathToFileURL } = await import("node:url"); const mod = await import(pathToFileURL(${JSON.stringify(modulePath)}).href); mod.nativeFileSystem();`
        ],
        { cwd: root, encoding: "utf8" }
      )
      expect(result.status).not.toBe(0)
      expect(String(result.stderr)).toContain("native filesystem addon is not built")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reruns Python mutation results when non-mutated helper modules change", () => {
    const pyproject = read("pyproject.toml")
    expect(pyproject).toContain('on_dependency_change = "rerun"')
    expect(pyproject).toContain("cache_invalidation_files = [")
    expect(pyproject).toContain('"python/ipynb_runner.py"')
    expect(pyproject).toContain('"python/ipynb_helper/*.py"')
  })

  it("audits dependencies in CI", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const security = ci.jobs.security.steps as Array<{ run?: string }>
    expect(security.some((step) => step.run?.includes("bun audit"))).toBe(true)
  })
})

describe("formal verification removal", () => {
  it("keeps specification and proof directories, scripts, and tooling absent", () => {
    expect(fs.existsSync(path.join(root, "specs"))).toBe(false)
    expect(fs.existsSync(path.join(root, "proofs"))).toBe(false)
    expect(fs.readdirSync(root).filter((entry) => entry.startsWith("scripts-vac"))).toEqual([])
    expect(fs.existsSync(path.join(root, "scripts", "check-lean.py"))).toBe(false)
    expect(fs.existsSync(path.join(root, "scripts", "vacuity-probes.py"))).toBe(false)
  })

  it("keeps formal verification out of CI and branch protection", () => {
    const ci = yaml(".github/workflows/ci.yml")
    expect(ci.jobs.formal).toBeUndefined()
    const serializedCi = JSON.stringify(ci)
    expect(serializedCi).not.toMatch(/\bTLA\b|\bLean\b|tla2tools|setup-java|lean-action|specs|proofs/i)
    const policy = JSON.parse(read(".github/branch-protection.json")) as {
      required_status_checks: { checks: Array<{ context: string; app_id: number }> }
    }
    const contexts = policy.required_status_checks.checks.map((check) => check.context)
    expect(contexts).not.toContain("TLA+ models and Lean proofs")
    expect(JSON.stringify(policy)).not.toMatch(/\bTLA\b|\bLean\b|\bformal\b/i)
  })

  it("ships an executable evidence runner without formal tooling", () => {
    const scriptPath = path.join(root, "scripts-verify.sh")
    if (process.platform !== "win32") {
      expect(fs.statSync(scriptPath).mode & 0o111).not.toBe(0)
    }
    if (process.platform !== "win32") {
      const syntax = spawnSync("bash", ["-n", scriptPath], { cwd: root, encoding: "utf8" })
      expect(syntax.status).toBe(0)
    }
    const script = read("scripts-verify.sh")
    expect(script).not.toMatch(/\bTLA\b|\bLean\b|\blake\b|\btlc\b|\bjava\b|TLA_JAR|specs\/|proofs\//i)
    for (const phase of [
      "bun run typecheck",
      "bun run typecheck:tui",
      "bun run typecheck:tests",
      "bun run lint:ast-grep",
      "bun run test:ast-grep",
      "ruff check python",
      "bun test --coverage",
      "check-coverage.ts",
      "pytest python/tests",
      "bench-writes.ts",
      "bench:hotpaths",
      "test:mutation:ts",
      "test:mutation:python"
    ]) {
      expect(script).toContain(phase)
    }
  })
})

describe("executable assurance documentation", () => {
  it("documents the guarantees matrix and boundaries instead of models", () => {
    const assurance = read("docs/assurance.md")
    expect(assurance).toContain("## Guarantees matrix")
    expect(assurance).toContain("test/unit/")
    expect(assurance).toContain("not")
    expect(assurance).toContain("recheck")
    expect(assurance).toContain("rename")
    expect(assurance).toContain("Kernel")
    expect(assurance).not.toMatch(/\bTLA\b|\bLean\b|specs\/|proofs\/|vacuity/i)
    expect(read("README.md")).toContain("docs/assurance.md")
  })

  it("keeps stale formal claims out of the public and contributor docs", () => {
    for (const file of ["README.md", "docs/contributing.md", "docs/architecture.md"]) {
      expect(read(file)).not.toMatch(/\bTLA\b|\bLean\b|specs\/|proofs\/|vacuity/i)
    }
  })
})

describe("community and security files", () => {
  it("documents private vulnerability reporting, issue forms, and PR verification", () => {
    const security = read("SECURITY.md")
    expect(security).toContain("Report a vulnerability")
    expect(security).toContain("security/advisories/new")
    const bug = yaml(".github/ISSUE_TEMPLATE/bug_report.yml")
    expect(bug.name).toContain("Bug")
    expect(JSON.stringify(bug.body)).toContain("ipynb_doctor")
    expect(JSON.stringify(bug.body)).toContain("Bun")
    expect(JSON.stringify(bug.body)).toContain("Python")
    const feature = yaml(".github/ISSUE_TEMPLATE/feature_request.yml")
    expect(feature.name).toContain("Feature")
    const template = read(".github/pull_request_template.md")
    expect(template).toContain("Verification")
    expect(template).toContain("bun test")
    expect(template).toContain(".venv/bin/python -m ruff check python/")
    const contributing = read("docs/contributing.md")
    expect(contributing).toContain("`SECURITY.md`")
    expect(contributing).toContain(".venv/bin/python -m ruff check python/")
  })
})
