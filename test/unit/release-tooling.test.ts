import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const root = path.resolve(__dirname, "..", "..")
const bun = process.execPath
const python =
  process.platform === "win32"
    ? Bun.which("python") ?? Bun.which("python3")
    : Bun.which("python3") ?? Bun.which("python")
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8")
const yaml = (file: string): Record<string, any> =>
  Bun.YAML.parse(read(file)) as Record<string, any>

const temporaryRoot = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-tooling-"))

const executable = (file: string, source: string): void => {
  fs.writeFileSync(file, source, { mode: 0o755 })
}

describe("release dependency policy", () => {
  it("pins a zod release with the constrained-collection fix", () => {
    const pkg = JSON.parse(read("package.json")) as {
      devDependencies: Record<string, string>
    }
    expect(pkg.devDependencies.zod).toBe("4.6.7")
  })

  it("rebuilds before checking the package and smoke-tests the packed tarball", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
    expect(pkg.scripts.prepack).toContain("bun run build")
    expect(pkg.scripts.prepack).toContain("scripts/prepack-check.ts")
    expect(read("scripts/prepack-check.ts")).toContain("tarball-smoke.mjs")
    expect(read("scripts/prepack-check.ts")).not.toContain("staleMarkers")
  })
})

describe.skipIf(process.platform === "win32")("TLC exit handling", () => {
  it("fails when TLC prints a state count but exits nonzero", () => {
    const dir = temporaryRoot()
    try {
      fs.mkdirSync(path.join(dir, "specs"))
      fs.mkdirSync(path.join(dir, "proofs"))
      fs.writeFileSync(path.join(dir, "specs", "Good.cfg"), "SPECIFICATION Spec\n")
      fs.writeFileSync(path.join(dir, "specs", "Good.tla"), "---- MODULE Good ----\nSpec == TRUE\n====\n")
      fs.copyFileSync(path.join(root, "scripts-verify.sh"), path.join(dir, "scripts-verify.sh"))
      fs.mkdirSync(path.join(dir, "scripts"))
      fs.writeFileSync(path.join(dir, "scripts", "check-lean.py"), "#!/usr/bin/env python3\n", {
        mode: 0o755
      })
      fs.writeFileSync(path.join(dir, "scripts-vacuity.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      const bin = path.join(dir, "bin")
      fs.mkdirSync(bin)
      executable(path.join(bin, "lake"), "#!/bin/sh\nexit 0\n")
      executable(
        path.join(bin, "tlc"),
        "#!/bin/sh\necho '   1 states generated'\nexit 1\n"
      )
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }
      delete env.TLA_JAR
      const result = spawnSync("bash", [path.join(dir, "scripts-verify.sh")], {
        cwd: dir,
        env,
        encoding: "utf8"
      })
      expect(result.status).not.toBe(0)
      expect(result.stdout + result.stderr).toMatch(/TLC.*exit|FAIL Good/)
      expect(result.stdout + result.stderr).not.toContain("all checks passed")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("vacuity tooling", () => {
  it.skipIf(process.platform === "win32")("uses tlc from PATH when TLA_JAR is absent", () => {
    const dir = temporaryRoot()
    try {
      fs.mkdirSync(path.join(dir, "specs"))
      fs.cpSync(path.join(root, "specs"), path.join(dir, "specs"), { recursive: true })
      fs.copyFileSync(path.join(root, "scripts-vacuity.sh"), path.join(dir, "scripts-vacuity.sh"))
      fs.mkdirSync(path.join(dir, "scripts"))
      fs.copyFileSync(
        path.join(root, "scripts", "vacuity-probes.py"),
        path.join(dir, "scripts", "vacuity-probes.py")
      )
      const bin = path.join(dir, "bin")
      fs.mkdirSync(bin)
      const log = path.join(dir, "tlc-called")
      executable(
        path.join(bin, "tlc"),
        `#!/bin/sh\necho called >> ${JSON.stringify(log)}\necho 'Error: probe failed' >&2\nexit 1\n`
      )
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }
      delete env.TLA_JAR
      const result = spawnSync("bash", [path.join(dir, "scripts-vacuity.sh")], {
        cwd: dir,
        env,
        encoding: "utf8"
      })
      expect(fs.existsSync(log)).toBe(true)
      expect(result.stdout + result.stderr).not.toContain("unbound variable")
      expect(result.status).not.toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("checks that every configured invariant has an inventory entry", () => {
    const result = spawnSync(python ?? "python3", [path.join(root, "scripts", "vacuity-probes.py"), "--check"], {
      cwd: root,
      encoding: "utf8"
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("vacuity inventory")
  })

  it("rejects an invariant added to a cfg without a reachability probe", () => {
    const dir = temporaryRoot()
    try {
      fs.cpSync(path.join(root, "specs"), path.join(dir, "specs"), { recursive: true })
      fs.copyFileSync(
        path.join(root, "scripts", "vacuity-probes.py"),
        path.join(dir, "vacuity-probes.py")
      )
      const cfg = path.join(dir, "specs", "KernelWarningRing.cfg")
      fs.appendFileSync(cfg, "\nINVARIANT\n  NewDomainRule\n")
      const result = spawnSync(python ?? "python3", [path.join(dir, "vacuity-probes.py"), "--check"], {
        cwd: dir,
        encoding: "utf8"
      })
      expect(result.status).not.toBe(0)
      expect(result.stdout + result.stderr).toContain("NewDomainRule")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Lean audit extraction", () => {
  it("finds private and attributed theorem declarations", () => {
    const dir = temporaryRoot()
    try {
      const proofDir = path.join(dir, "proofs", "OpencodeIpynb")
      fs.mkdirSync(proofDir, { recursive: true })
      fs.writeFileSync(
        path.join(proofDir, "Sample.lean"),
        "@[simp] private theorem hidden : True := by trivial\nnoncomputable lemma visible : True := by trivial\ntheorem Edit.leBool_eq_true : True := by trivial\ntheorem NoOverlap.perm : True := by trivial\nlocal theorem localName : True := by trivial\nscoped lemma scopedName : True := by trivial\n"
      )
      const result = spawnSync(
        python ?? "python3",
        [
          "-c",
          [
            "import importlib.util, pathlib",
            "spec = importlib.util.spec_from_file_location('leancheck', 'scripts/check-lean.py')",
            "module = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(module)",
            "import json",
            `print(json.dumps(module.theorem_names(pathlib.Path(${JSON.stringify(dir)}))))`
          ].join("\n")
        ],
        { cwd: root, encoding: "utf8" }
      )
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual([
        "OpencodeIpynb.hidden",
        "OpencodeIpynb.visible",
        "OpencodeIpynb.Edit.leBool_eq_true",
        "OpencodeIpynb.NoOverlap.perm",
        "OpencodeIpynb.localName",
        "OpencodeIpynb.scopedName"
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("source hygiene", () => {
  it("keeps src free of explanatory line and block comments", () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return walk(full)
        return entry.isFile() && entry.name.endsWith(".ts") ? [full] : []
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
  const sourceRows = (): string[] => {
    const rows: string[] = []
    const walk = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name)
        if (entry.isDirectory()) walk(absolute)
        else if (entry.isFile() && entry.name.endsWith(".ts")) {
          rows.push(
            `${path.relative(root, absolute).replace(/\\/g, "/")} | 100.00 | 100.00 |`
          )
        }
      }
    }
    walk(path.join(root, "src"))
    return rows
  }
  const report = (all: string, extra: ReadonlyArray<string> = []): string =>
    ["File | % Funcs | % Lines", all, ...sourceRows(), ...extra].join("\n")

  const check = (contents: string): ReturnType<typeof spawnSync> => {
    const dir = temporaryRoot()
    try {
      const report = path.join(dir, "coverage.txt")
      fs.writeFileSync(report, contents)
      return spawnSync(bun, [path.join(root, "scripts", "check-coverage.ts"), report], {
        cwd: root,
        encoding: "utf8"
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it("rejects a report whose function coverage is below the threshold", () => {
    const result = check(
      "File | % Funcs | % Lines\nAll files | 79.99 | 95.00\n"
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain("function coverage")
  })

  it("accepts a report meeting both thresholds", () => {
    const result = check(report("All files | 80.00 | 80.00"))
    expect(result.status).toBe(0)
  })

  it("rejects a report with no src rows", () => {
    const result = check(
      "File | % Funcs | % Lines\nAll files | 100.00 | 100.00\n"
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain(
      "was never loaded by a test"
    )
  })

  it("rejects a source file below the per-file floor even when the aggregate passes", () => {
    const result = check(
      report("All files | 95.00 | 95.00", [
        "src/services/untested.ts | 100.00 | 12.00 |"
      ])
    )
    expect(result.status).not.toBe(0)
    expect(String(result.stdout) + String(result.stderr)).toContain(
      "per-file floor"
    )
  })

  it("does not apply the per-file floor to test helpers", () => {
    const result = check(
      report("All files | 95.00 | 95.00", ["test/helpers.ts | 100.00 | 10.00 |"])
    )
    expect(result.status).toBe(0)
  })

  it("rejects a missing or malformed summary", () => {
    expect(check("no summary here\n").status).not.toBe(0)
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
    const steps = ci.jobs.test.steps as Array<{ name?: string; run?: string }>
    const coverage = steps.find((step) => step.name === "Check coverage thresholds")
    expect(coverage?.run).toContain("scripts/check-coverage.ts")
  })

  it("installs Python and pyright on every Windows/macOS job", () => {
    const ci = yaml(".github/workflows/ci.yml")
    for (const id of ["platform-windows", "platform-macos"]) {
      const job = ci.jobs[id] as {
        steps: Array<{ name?: string; uses?: string; run?: string }>
      }
      expect(job).toBeDefined()
      expect(
        job.steps.some((step) => step.uses?.startsWith("actions/setup-python@"))
      ).toBe(true)
      expect(
        job.steps.some((step) => step.run?.includes("requirements-test.txt"))
      ).toBe(true)
      expect(job.steps.some((step) => step.run?.includes("pyright@"))).toBe(true)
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
      python ?? "python3",
      [
        "-c",
        [
          "import importlib.util",
          "spec = importlib.util.spec_from_file_location('g', 'scripts/check-release-gates.py')",
          "m = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(m)",
          "print(m.evaluate_gates([], [], [15368]))"
        ].join("\n")
      ],
      { cwd: root, encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("contexts is empty")
  })

  it("enforces each required check's policy app id", () => {
    const result = spawnSync(
      python ?? "python3",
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
    const lines = result.stdout.trim().split("\n")
    expect(lines[0]).toBe("[]")
    expect(lines[1]).toContain("no trusted check run")
    expect(lines[2]).toContain("not in allowed_check_app_ids")
  })

  it("accepts only commits on the default branch history", () => {
    const result = spawnSync(
      python ?? "python3",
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
    expect(result.stdout.trim()).toBe("[True, True, False, False]")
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
        "TLA+ models and Lean proofs",
        "Windows typecheck and tests",
        "macOS typecheck and tests",
        "Dependency audit"
      ])
    )
    expect(
      policy.required_status_checks.checks.every(
        (check) => check.app_id === 15368
      )
    ).toBe(true)
  })

  it("pins the TLA+ jar and prepares Node and Python before publishing checks", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const formalSteps = ci.jobs.formal.steps as Array<{
      name?: string
      run?: string
      uses?: string
    }>
    expect(
      formalSteps.some((step) => step.uses?.startsWith("actions/setup-python@"))
    ).toBe(true)
    const tla = formalSteps.find((step) => step.name === "Install TLA+ tools")
    expect(tla?.run).toContain("sha256sum -c -")
    expect(tla?.run).toContain("tla2tools.jar")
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

  it("audits dependencies and configures Dependabot", () => {
    const ci = yaml(".github/workflows/ci.yml")
    const security = ci.jobs.security.steps as Array<{ run?: string }>
    expect(security.some((step) => step.run?.includes("bun audit"))).toBe(true)
    const dependabot = yaml(".github/dependabot.yml")
    expect(dependabot.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ "package-ecosystem": "npm" }),
        expect.objectContaining({ "package-ecosystem": "github-actions" }),
        expect.objectContaining({ "package-ecosystem": "pip" })
      ])
    )
  })
})

describe("formal assurance coverage", () => {
  it("models both changing and no-op checked saves", () => {
    const save = read("specs/NotebookExecutionSave.tla")
    expect(save).toContain("SaveNoOpChecked")
    expect(save).toContain("NoOpKeepsVersion")
    expect(read("specs/NotebookExecutionSaveNoRecheck.tla")).toContain("SaveWithoutRecheck")
  })

  it("models request identity, abort isolation, death recovery, settlement, and queued shutdown", () => {
    const kernel = read("specs/KernelProtocol.tla")
    expect(kernel).toContain("ResponseIdentity")
    expect(kernel).toContain("AbortIsolation")
    expect(kernel).toContain("KernelDeathRecovery")
    expect(kernel).toContain("ShutdownPreempts")
    expect(kernel).toContain("Settled")
    expect(kernel).toContain("ShutdownAborts")
    expect(fs.existsSync(path.join(root, "specs", "KernelProtocolNoIdentity.expect"))).toBe(true)
    expect(
      fs.existsSync(path.join(root, "specs", "KernelProtocolShutdownDelivers.expect"))
    ).toBe(true)
  })

  it("proves the truncation length bound, raw UTF-16 trimming, and fence closure", () => {
    const markdown = read("proofs/OpencodeIpynb/MarkdownSafe.lean")
    expect(markdown).toContain("truncated_length_bound")
    expect(markdown).toContain("closingFenceBalances")
    const utf16 = read("proofs/OpencodeIpynb/Utf16.lean")
    expect(utf16).toContain("trimTrailingHigh_last_not_high")
    expect(utf16).toContain("trimTrailingHigh_length_le")
    expect(utf16).toContain("toWellFormed_wellFormed")
    expect(utf16).toContain("toWellFormed_length")
    const fence = read("proofs/OpencodeIpynb/Fence.lean")
    expect(fence).toContain("openFence_backtick_info")
    expect(fence).toContain("openFence_indented")
    expect(fence).toContain("scanFence_append_closing")
  })

  it("defines the JavaScript UTF-16 comparator and the non-index Object.keys bridge", () => {
    const sorted = read("proofs/OpencodeIpynb/InsertSorted.lean")
    expect(sorted).toContain("javascriptGt")
    expect(sorted).toContain("insertSortedBy_firstGreater")
    const keys = read("proofs/OpencodeIpynb/JsObjectKeys.lean")
    expect(keys).toContain("objectKeys_eq_creationOrder_of_no_index")
    expect(keys).toContain("objectKeys_insertSorted_sorted")
    expect(keys).toContain("objectKeys_spec")
    expect(keys).toContain("objectKeys_indices_sorted")
  })

  it("sorts arbitrary edits and accepts exactly the non-overlapping lists", () => {
    const edits = read("proofs/OpencodeIpynb/ApplyEdits.lean")
    expect(edits).toContain("sortEdits")
    expect(edits).toContain("sortEdits_ordered")
    expect(edits).toContain("sortEdits_perm")
    expect(edits).toContain("applyEdits_sortEdits_accepts_iff")
    expect(edits).toContain("applyEditsChecked_sortEdits_accepts_iff")
  })

  it("documents the models' assumptions and non-equivalence", () => {
    const assurance = read("docs/assurance.md")
    expect(assurance).toContain("not")
    expect(assurance).toContain("recheck")
    expect(assurance).toContain("rename")
    expect(assurance).toContain("KernelProtocol")
    expect(read("README.md")).toContain("docs/assurance.md")
  })
})
