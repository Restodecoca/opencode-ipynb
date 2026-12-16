import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { expandMarkdownAttachments } from "../../src/format/attachments/index.js"

interface SpecExample {
  readonly markdown: string
  readonly example: number
  readonly section: string
}

const examples = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "..", "fixtures", "commonmark-spec.json"),
    "utf8"
  )
) as SpecExample[]

const probe = "![probe](attachment:probe.png)"

const python =
  process.platform === "win32"
    ? Bun.which("python") ?? Bun.which("python3")
    : Bun.which("python3") ?? Bun.which("python")
const ciRequiresOracle = process.env.CI === "true" || process.env.CI === "1"
const referenceAvailable =
  python !== null &&
  Bun.spawnSync([python, "-c", "import markdown_it"], {
    stdout: "ignore",
    stderr: "ignore"
  }).exitCode === 0

const referenceProbe = (sources: ReadonlyArray<string>): boolean[] => {
  const script = `
import json, sys
from markdown_it import MarkdownIt
with open(sys.argv[1], encoding="utf-8") as handle:
    sources = json.load(handle)
md = MarkdownIt("commonmark")
print(json.dumps(['<img src="attachment:probe.png"' in md.render(s) for s in sources]))
`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-cm-oracle-"))
  const input = path.join(dir, "sources.json")
  try {
    fs.writeFileSync(input, JSON.stringify(sources), "utf8")
    const result = Bun.spawnSync([python!, "-c", script, input], {
      stdout: "pipe",
      stderr: "pipe"
    })
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString())
    }
    return JSON.parse(result.stdout.toString()) as boolean[]
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe("CommonMark 0.31.2 spec corpus", () => {
  it.skipIf(!referenceAvailable && !ciRequiresOracle)(
    "expands a trailing attachment exactly when markdown-it sees it",
    () => {
    expect(referenceAvailable).toBe(true)
    expect(examples).toHaveLength(652)
    const sources = examples.map((example) => `${example.markdown}\n\n${probe}\n`)
    const expectedAll = referenceProbe(sources)
    for (let index = 0; index < examples.length; index += 1) {
      const example = examples[index]!
      const source = sources[index]!
      const expected = expectedAll[index]!
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        if (name === "probe.png") calls += 1
        return name === "probe.png" ? "resolved:probe.png" : undefined
      })
      expect(calls, `example ${example.example}: ${example.section}`).toBe(
        expected ? 1 : 0
      )
      expect(rendered.includes("resolved:probe.png")).toBe(expected)
    }
    }
  )

  it.skipIf(!referenceAvailable && !ciRequiresOracle)("keeps an attachment in an inline code span inert", () => {
    expect(referenceAvailable).toBe(true)
    const sources = examples.map(
      (example) => `${example.markdown}\n\n\`${probe}\`\n`
    )
    const expectedAll = referenceProbe(sources)
    for (let index = 0; index < examples.length; index += 1) {
      const example = examples[index]!
      const source = sources[index]!
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        if (name === "probe.png") calls += 1
        return name === "probe.png" ? "resolved:probe.png" : undefined
      })
      expect(calls, `example ${example.example}: ${example.section}`).toBe(0)
      expect(rendered.includes("resolved:probe.png")).toBe(false)
      expect(expectedAll[index]).toBe(false)
    }
  })
})
