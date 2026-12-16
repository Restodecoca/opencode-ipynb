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
const instant = Temporal.Instant.from("2020-03-08T06:30:00Z")
const plainDateTime = Temporal.PlainDateTime.from("2020-01-31T23:30:00")
const result = {
  addMonths: date.add({months: 1}).toString(),
  sinceDays: date.since("2020-01-01").days,
  zoned: zoned.toString(),
  duration: Temporal.Duration.from({years: 1, months: 2, weeks: 3}).toString(),
  instant: Temporal.Instant.fromEpochMilliseconds(0).toString(),
  timeWrap: Temporal.PlainTime.from("23:59:59.999999999").add({nanoseconds: 1}).toString(),
  durationTotal: Temporal.Duration.from({hours: 1}).total({unit: "minutes"}),
  plainDateTime: plainDateTime.add({hours: 2}).toString(),
  plainYearMonth: Temporal.PlainYearMonth.from("2020-01-31").add({months: 13}).toString(),
  dstBefore: instant.toZonedDateTimeISO("America/New_York").toString(),
  dstAfter: instant.add({hours: 1}).toZonedDateTimeISO("America/New_York").toString(),
  roundDuration: Temporal.Duration.from({minutes: 90}).round({largestUnit: "hour"}).toString(),
  plainDateWith: date.with({month: 2}).toString(),
  plainTimeUntil: Temporal.PlainTime.from("10:00").until("11:30").toString(),
  instantEpoch: Temporal.Instant.from("2020-01-01T00:00:00Z").epochMilliseconds,
}
process.stdout.write(JSON.stringify(result))
`

const expectedTemporal = {
  addMonths: "2020-02-29",
  sinceDays: 30,
  zoned: "2020-01-01T05:00:00+00:00[UTC]",
  duration: "P1Y2M3W",
  instant: "1970-01-01T00:00:00Z",
  timeWrap: "00:00:00",
  durationTotal: 60,
  plainDateTime: "2020-02-01T01:30:00",
  plainYearMonth: "2021-02",
  dstBefore: "2020-03-08T01:30:00-05:00[America/New_York]",
  dstAfter: "2020-03-08T03:30:00-04:00[America/New_York]",
  roundDuration: "PT1H30M",
  plainDateWith: "2020-02-29",
  plainTimeUntil: "PT1H30M",
  instantEpoch: 1577836800000
}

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
const probe = (executable: string, flags: ReadonlyArray<string> = []): boolean => {
  const result = Bun.spawnSync([executable, ...flags, "-e", temporalProbe], {
    stdout: "pipe",
    stderr: "pipe"
  })
  return result.exitCode === 0 && result.stdout.toString() === "object"
}

const nodeTemporal = node !== null && probe(node, ["--harmony-temporal"])
const bunTemporal = probe(process.execPath)
const bunVersion = (process.versions.bun ?? "0.0.0")
  .split(".")
  .map((part) => Number.parseInt(part, 10))
const bunMeetsEngine =
  (bunVersion[0] ?? 0) > 1 ||
  ((bunVersion[0] ?? 0) === 1 &&
    ((bunVersion[1] ?? 0) > 4 ||
      ((bunVersion[1] ?? 0) === 4 && (bunVersion[2] ?? 0) >= 4)))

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

  it.skipIf(!bunMeetsEngine || node === null)("detects Temporal in both engines", () => {
    expect(nodeTemporal).toBe(true)
    expect(bunTemporal).toBe(true)
  })

  it.skipIf(!nodeTemporal)("matches the Node/V8 Temporal operations", () => {
    expect(run(node!, temporalScript, ["--harmony-temporal"])).toEqual(
      expectedTemporal
    )
  })

  it.skipIf(!bunTemporal)("matches the Bun Temporal operations", () => {
    expect(run(process.execPath, temporalScript)).toEqual(expectedTemporal)
  })
})
