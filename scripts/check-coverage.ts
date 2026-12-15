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

const summary = report.match(/^\s*All files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/m)
if (summary === null) {
  console.error("coverage: All files summary not found")
  process.exit(2)
}

const functions = Number(summary[1])
const lines = Number(summary[2])
const failures: string[] = []
if (!Number.isFinite(functions) || functions < threshold) {
  failures.push(`function coverage ${functions}% is below ${threshold}%`)
}
if (!Number.isFinite(lines) || lines < threshold) {
  failures.push(`line coverage ${lines}% is below ${threshold}%`)
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`coverage: ${failure}`)
  process.exit(1)
}

const reportedFiles = new Set<string>()
const FILE_ROW = /^\s*(src[\\/]\S+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/gm
for (let match = FILE_ROW.exec(report); match !== null; match = FILE_ROW.exec(report)) {
  const file = match[1]!.replace(/\\/g, "/")
  reportedFiles.add(file)
  const lines = Number(match[3])
  if (!Number.isFinite(lines) || lines < fileThreshold) {
    failures.push(
      `${file} line coverage ${lines}% is below the per-file floor ${fileThreshold}%`
    )
  }
}

{
  const sourceRoot = path.join(root, "src")
  const sourceFiles: string[] = []
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(absolute)
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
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
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`coverage: ${failure}`)
  process.exit(1)
}

console.log(
  `coverage: functions ${functions}%, lines ${lines}% (threshold ${threshold}%; per-file lines ${fileThreshold}%)`
)
