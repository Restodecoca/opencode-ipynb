import { describe, expect, it } from "bun:test"

const node = Bun.which("node")

const sharedScript = `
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

const temporalScript = `
const date = Temporal.PlainDate.from("2020-01-31")
const zoned = Temporal.ZonedDateTime.from("2020-01-01T00:00[America/New_York]").withTimeZone("UTC")
const result = {
  addMonths: date.add({months: 1}).toString(),
  sinceDays: date.since("2020-01-01").days,
  zoned: zoned.toString(),
  duration: Temporal.Duration.from({years: 1, months: 2, weeks: 3}).toString(),
  instant: Temporal.Instant.fromEpochMilliseconds(0).toString(),
  timeWrap: Temporal.PlainTime.from("23:59:59.999999999").add({nanoseconds: 1}).toString(),
  durationTotal: Temporal.Duration.from({hours: 1}).total({unit: "minutes"}),
}
process.stdout.write(JSON.stringify(result))
`

const run = (
  executable: string,
  script: string,
  flags: ReadonlyArray<string> = []
): Record<string, unknown> => {
  const result = Bun.spawnSync([executable, ...flags, "-e", script], {
    stdout: "pipe",
    stderr: "pipe"
  })
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString())
  }
  return JSON.parse(result.stdout.toString()) as Record<string, unknown>
}

const temporalProbe = "process.stdout.write(typeof Temporal)"
const nodeTemporal =
  node !== null &&
  Bun.spawnSync([node, "--harmony-temporal", "-e", temporalProbe], {
    stdout: "pipe",
    stderr: "pipe"
  }).stdout.toString() === "object"
const bunTemporal =
  Bun.spawnSync([process.execPath, "-e", temporalProbe], {
    stdout: "pipe",
    stderr: "pipe"
  }).stdout.toString() === "object"

describe("engine conformance for key order, UTF-16, and Temporal", () => {
  it.skipIf(node === null)("matches V8 and the Bun engine on Object.keys and toWellFormed", () => {
    const expected = {
      integerKeys: ["1", "2", "10", "4294967294", "b", "a", "01", "4294967295"],
      astralKeys: ["\u{10000}b", "\u{FFFD}a"],
      wellFormed: "a\uFFFDb\uFFFDc",
      isWellFormed: false,
      json: "\"a\\ud800b\\udc00c\""
    }
    const fromNode = run(node!, sharedScript)
    const fromBun = run(process.execPath, sharedScript)
    expect(fromNode).toEqual(expected)
    expect(fromBun).toEqual(expected)
  })

  it.skipIf(!nodeTemporal || !bunTemporal)(
    "matches V8 and the Bun engine on Temporal operations",
    () => {
      const expected = {
        addMonths: "2020-02-29",
        sinceDays: 30,
        zoned: "2020-01-01T05:00:00+00:00[UTC]",
        duration: "P1Y2M3W",
        instant: "1970-01-01T00:00:00Z",
        timeWrap: "00:00:00",
        durationTotal: 60
      }
      const fromNode = run(node!, temporalScript, ["--harmony-temporal"])
      const fromBun = run(process.execPath, temporalScript)
      expect(fromNode).toEqual(expected)
      expect(fromBun).toEqual(expected)
    }
  )
})
