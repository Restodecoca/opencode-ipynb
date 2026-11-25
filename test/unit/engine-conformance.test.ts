import { describe, expect, it } from "bun:test"

const node = Bun.which("node")

const script = `
const order = ["b", "10", "2", "a", "01", "1", "4294967295", "4294967294"]
const indexed = {}
for (const key of order) indexed[key] = true
const astral = {}
astral["\\u{10000}b"] = 1
astral["\\u{FFFD}a"] = 2
const lone = "a\\uD800b\\uDC00c"
const result = {
  integerKeys: Object.keys(indexed),
  astralKeys: Object.keys(astral),
  wellFormed: lone.toWellFormed(),
  isWellFormed: lone.isWellFormed(),
  json: JSON.stringify(lone),
}
process.stdout.write(JSON.stringify(result))
`

const run = (executable: string): Record<string, unknown> => {
  const result = Bun.spawnSync([executable, "-e", script], {
    stdout: "pipe",
    stderr: "pipe"
  })
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString())
  }
  return JSON.parse(result.stdout.toString()) as Record<string, unknown>
}

describe("engine conformance for key order and UTF-16", () => {
  it.skipIf(node === null)("matches V8 and the Bun engine on Object.keys and toWellFormed", () => {
    const expected = {
      integerKeys: ["1", "2", "10", "4294967294", "b", "a", "01", "4294967295"],
      astralKeys: ["\u{10000}b", "\u{FFFD}a"],
      wellFormed: "a\uFFFDb\uFFFDc",
      isWellFormed: false,
      json: "\"a\\ud800b\\udc00c\""
    }
    const fromNode = run(node!)
    const fromBun = run(process.execPath)
    expect(fromNode).toEqual(expected)
    expect(fromBun).toEqual(expected)
  })
})
