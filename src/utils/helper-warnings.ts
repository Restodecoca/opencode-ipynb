import { type Warning, warningFrom } from "./warnings.js"

const HELPER_WARNING_PREFIX = "opencode-ipynb helper: "

export const helperWarningForLine = (line: string): Warning | undefined => {
  if (!line.startsWith(HELPER_WARNING_PREFIX)) return undefined
  return warningFrom(
    "python-probe",
    new Error(line.slice(HELPER_WARNING_PREFIX.length)),
    "python helper"
  )
}

export const helperStderrWarnings = (stderr: string): ReadonlyArray<Warning> =>
  stderr
    .split(/\r?\n/)
    .map(helperWarningForLine)
    .filter((warning): warning is Warning => warning !== undefined)
