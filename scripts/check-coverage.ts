#!/usr/bin/env bun
import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const reportPath = process.argv[2]
if (reportPath === undefined) {
  console.error("coverage: usage: bun run scripts/check-coverage.ts <report-file>")
  process.exit(2)
}

const threshold = Number(process.env.COVERAGE_THRESHOLD ?? "90")
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
  console.error(`coverage: COVERAGE_THRESHOLD must be between 0 and 100, got ${threshold}`)
  process.exit(2)
}

const fileThreshold = Number(process.env.COVERAGE_FILE_THRESHOLD ?? "70")
if (!Number.isFinite(fileThreshold) || fileThreshold < 0 || fileThreshold > 100) {
  console.error(
    `coverage: COVERAGE_FILE_THRESHOLD must be between 0 and 100, got ${fileThreshold}`
  )
  process.exit(2)
}

let report: string
try {
  report = fs.readFileSync(reportPath, "utf8").replace(/\u001b\[[0-9;]*m/g, "")
} catch (error) {
  console.error(`coverage: cannot read ${reportPath}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

type LcovRecord = {
  readonly file: string
  readonly functionsFound?: number
  readonly functionsHit?: number
  readonly linesFound?: number
  readonly linesHit?: number
}

const parseLcov = (text: string): LcovRecord[] => {
  const records: LcovRecord[] = []
  let current: {
    file?: string
    functionsFound?: number
    functionsHit?: number
    linesFound?: number
    linesHit?: number
  } = {}
  const parseNumber = (prefix: string, line: string): number | undefined => {
    if (!line.startsWith(prefix)) return undefined
    const value = Number(line.slice(prefix.length).trim())
    return Number.isInteger(value) && value >= 0 ? value : undefined
  }
  const finish = (): void => {
    if (current.file === undefined) return
    records.push({
      file: current.file,
      functionsFound: current.functionsFound,
      functionsHit: current.functionsHit,
      linesFound: current.linesFound,
      linesHit: current.linesHit
    })
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith("SF:")) {
      current = { file: line.slice(3) }
    } else if (line === "end_of_record") {
      finish()
      current = {}
    } else {
      const fnf = parseNumber("FNF:", line)
      if (fnf !== undefined) current.functionsFound = fnf
      const fnh = parseNumber("FNH:", line)
      if (fnh !== undefined) current.functionsHit = fnh
      const lf = parseNumber("LF:", line)
      if (lf !== undefined) current.linesFound = lf
      const lh = parseNumber("LH:", line)
      if (lh !== undefined) current.linesHit = lh
    }
  }
  finish()
  return records
}

const normalizeFile = (file: string): string => {
  const normalized = file.replace(/\\/g, "/")
  if (path.isAbsolute(file)) {
    return path.relative(root, file).replace(/\\/g, "/")
  }
  return normalized.replace(/^\.\//, "")
}

const records = parseLcov(report)
const parsedFiles = new Map<string, LcovRecord>()
const failures: string[] = []
for (const record of records) {
  const file = normalizeFile(record.file)
  if (!file.startsWith("src/")) continue
  if (
    record.functionsFound === undefined ||
    record.functionsHit === undefined ||
    record.linesFound === undefined ||
    record.linesHit === undefined
  ) {
    failures.push(`${file} has an incomplete lcov coverage record`)
    continue
  }
  if (parsedFiles.has(file)) {
    failures.push(`${file} has duplicate lcov coverage records`)
    continue
  }
  parsedFiles.set(file, record)
}
if (parsedFiles.size === 0) {
  console.error("coverage: no src/ coverage records found")
  process.exit(1)
}

let functionsFound = 0
let functionsHit = 0
let linesFound = 0
let linesHit = 0
for (const [file, record] of parsedFiles) {
  functionsFound += record.functionsFound!
  functionsHit += record.functionsHit!
  linesFound += record.linesFound!
  linesHit += record.linesHit!
  const fileLines =
    record.linesFound === 0 ? 100 : (record.linesHit! / record.linesFound!) * 100
  if (fileLines < fileThreshold) {
    failures.push(
      `${file} line coverage ${fileLines.toFixed(2)}% is below the per-file floor ${fileThreshold}%`
    )
  }
}

const functions = functionsFound === 0 ? 100 : (functionsHit / functionsFound) * 100
const lines = linesFound === 0 ? 100 : (linesHit / linesFound) * 100
if (functions < threshold) {
  failures.push(`src function coverage ${functions.toFixed(2)}% is below ${threshold}%`)
}
if (lines < threshold) {
  failures.push(`src line coverage ${lines.toFixed(2)}% is below ${threshold}%`)
}

const reportedFiles = new Set(parsedFiles.keys())
const sourceRoot = path.join(root, "src")
const sourceFiles: string[] = []
const walk = (directory: string): void => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      walk(absolute)
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
    ) {
      sourceFiles.push(
        path.relative(root, absolute).replace(/\\/g, "/")
      )
    }
  }
}
walk(sourceRoot)
for (const file of sourceFiles) {
  if (!reportedFiles.has(file)) {
    failures.push(
      `${file} was never loaded by a test and has no coverage row`
    )
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`coverage: ${failure}`)
  process.exit(1)
}

console.log(
  `coverage: src functions ${functions.toFixed(2)}%, lines ${lines.toFixed(2)}% (threshold ${threshold}%; per-file lines ${fileThreshold}%)`
)
