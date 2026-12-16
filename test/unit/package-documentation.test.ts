import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { z } from "zod"
import { ipynbOutputsTool } from "../../src/tools/outputs.js"
import { PluginOptionsSchema } from "../../src/plugin-options.js"

const root = path.resolve(__dirname, "..", "..")
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8")

describe("package and runtime documentation contract", () => {
  it("declares Bun-only metadata with the tested @opencode/plugin peer range", () => {
    const pkg = JSON.parse(read("package.json")) as {
      files: string[]
      engines: Record<string, string>
      peerDependencies: Record<string, string>
      devDependencies: Record<string, string>
      description: string
    }
    expect(pkg.files).toContain("THIRD_PARTY_NOTICES.md")
    expect(pkg.engines).toEqual({ bun: ">=1.4.4" })
    expect(pkg.engines.node).toBeUndefined()
    expect(pkg.description).toContain("Bun")
    expect(pkg.peerDependencies["@opencode/plugin"]).toBe("^2.4.0")
    expect(pkg.devDependencies["@opencode/plugin"]).toBe("2.4.1")
    const lock = read("bun.lock")
    expect(lock).toContain('"@opencode/plugin": "^2.4.0"')
    expect(lock).not.toContain('"@opencode/plugin": "^2.2.2"')
    expect(read("scripts/prepack-check.ts")).toContain('target: "bun"')
  })

  it("documents Bun-only runtime, peer range, notices and current fixture layout", () => {
    const readme = read("README.md")
    expect(readme).toContain("**Bun runtime only.**")
    expect(readme).toContain("build/test/packaging toolchain")
    expect(readme).not.toContain("build cleanup and test tooling")
    expect(readme).toContain("`bun build --target=bun`")
    expect(readme).toContain("`@opencode/plugin` `^2.4.0`")
    expect(readme).toContain("`ipynb_outputs read_error`")
    expect(readme).toContain("`maxOutputChars` (default 6 000) cap per-cell source/output")
    expect(readme).toContain("`cells.textContent` with `{ document: { uri, version }, changes: [{ text }] }`")
    for (const fixture of [
      "error-propagation.ipynb",
      "sales.ipynb",
      "commonmark-spec.json"
    ]) {
      expect(readme).toContain(fixture)
    }
    const changelog = read("CHANGELOG.md")
    const threeOneStart = changelog.indexOf("## 3.1.0")
    expect(threeOneStart).toBeGreaterThan(0)
    const currentChangelog = changelog.slice(0, threeOneStart)
    expect(currentChangelog).not.toContain("retries up to three times")
    expect(currentChangelog).not.toContain("greps `dist/index.js`")
    expect(currentChangelog).toContain("once without retries")
    expect(currentChangelog).toContain("without grepping `dist/index.js`")
    const threeZeroStart = changelog.indexOf("## 3.0.0")
    const twoZeroStart = changelog.indexOf("## 2.0.0")
    expect(threeZeroStart).toBeGreaterThan(threeOneStart)
    expect(twoZeroStart).toBeGreaterThan(threeZeroStart)
    const historicalChangelog = changelog.slice(threeZeroStart, twoZeroStart)
    expect(historicalChangelog).toContain("retries up to three times")
    expect(historicalChangelog).toContain("greps `dist/index.js`")
    const assurance = read("docs/assurance.md")
    const serializationRow =
      assurance.split("\n").find((line) => line.startsWith("| Write serialization |")) ??
      ""
    expect(serializationRow).toContain("test/unit/file-service-symlink.test.ts")
    expect(serializationRow).not.toContain("notebook-write-order.test.ts")
    expect(assurance).toContain("Bun-targeted and not Node-compatible")
    expect(assurance).toContain("test/unit/third-party-notices.test.ts")
    const architecture = read("docs/architecture.md")
    expect(architecture).toContain("not Node.js-compatible")
    expect(architecture).toContain("build/test/packaging toolchain")
    const contributing = read("docs/contributing.md")
    expect(contributing).toContain("Bun-only at runtime")
    expect(contributing).toContain("test/unit/third-party-notices.test.ts")
  })

  it("keeps install history, example dependency notes, and contributor test notes accurate", () => {
    const readme = read("README.md")
    expect(readme).toContain("The V2 line is published from `2.0.0` onward")
    expect(readme).not.toContain("The V2 line is published from `3.0.0` onward")
    expect(readme).not.toContain("stdlib-friendly")
    expect(readme).toContain(
      "requirements-test.txt   # CI/test deps (-r requirements.txt, pytest, numpy, matplotlib, scikit-learn, markdown-it-py)"
    )
    const contributing = read("docs/contributing.md")
    expect(contributing).not.toContain("`ipynb_create` rejection")
    expect(contributing).not.toContain("explicit 20 s timeout")
  })

  it("documents ipynb_outputs maxOutputChars and includeImages scope accurately", () => {
    const schema = z.toJSONSchema(z.object(ipynbOutputsTool.args), {
      io: "input"
    }) as {
      properties?: Record<
        string,
        { readonly description?: string; readonly type?: string }
      >
    }
    const maxOutput = schema.properties?.maxOutputChars?.description ?? ""
    expect(maxOutput).toContain("read")
    expect(maxOutput).toContain("read_error")
    expect(maxOutput).toContain("defaultMaxOutputChars")
    expect(maxOutput).toContain("6000")
    const includeImages = schema.properties?.includeImages?.description ?? ""
    expect(includeImages).toContain("read")
    expect(includeImages).toMatch(/ignored for other operations/i)
  })

  it("documents the defaultMaxOutputChars plugin option across read_error too", () => {
    const schema = z.toJSONSchema(PluginOptionsSchema, {
      io: "input"
    }) as {
      properties?: Record<string, { readonly description?: string }>
    }
    const description =
      schema.properties?.defaultMaxOutputChars?.description ?? ""
    expect(description).toContain("ipynb_read")
    expect(description).toContain("ipynb_outputs read")
    expect(description).toContain("read_error")
    expect(description).toContain("ipynb_run")
  })
})
