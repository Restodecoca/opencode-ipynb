import type { NotebookVirtualDocument } from "./lsp.js"

const PYTHON_CELL_MAGICS = new Set([
  "time",
  "capture",
  "prun",
  "timeit",
  "debug",
  "python",
  "python3",
  "py"
])

type PythonStringState =
  | { readonly kind: "triple"; readonly quote: string }
  | { readonly kind: "continued"; readonly quote: '"' | "'" }

interface PythonLineScan {
  readonly next: PythonStringState | undefined
  readonly outside: string
  readonly continued: boolean
}

const scanPythonLine = (
  line: string,
  initial: PythonStringState | undefined
): PythonLineScan => {
  let state = initial
  let outside = ""
  let index = 0
  let stringContinued = false
  while (index < line.length) {
    const char = line[index]!
    if (state?.kind === "triple") {
      if (char === "\\") {
        const step = index + 1 < line.length ? 2 : 1
        outside += " ".repeat(step)
        index += step
        continue
      }
      if (line.startsWith(state.quote, index)) {
        outside += "   "
        index += 3
        state = undefined
        continue
      }
      outside += " "
      index += 1
      continue
    }
    if (state?.kind === "continued") {
      if (char === "\\") {
        if (index + 1 < line.length) {
          outside += "  "
          index += 2
          continue
        }
        outside += " "
        index += 1
        stringContinued = true
        continue
      }
      outside += " "
      if (char === state.quote) state = undefined
      index += 1
      continue
    }
    if (char === "#") {
      outside += " ".repeat(line.length - index)
      index = line.length
      continue
    }
    if (char === '"' || char === "'") {
      const triple = char.repeat(3)
      if (line.startsWith(triple, index)) {
        outside += "   "
        index += 3
        state = { kind: "triple", quote: triple }
        continue
      }
      outside += " "
      index += 1
      state = { kind: "continued", quote: char }
      continue
    }
    outside += char
    index += 1
  }
  if (state?.kind === "continued" && !stringContinued) state = undefined
  const code = outside.endsWith("\r") ? outside.slice(0, -1) : outside
  return {
    next: state,
    outside,
    continued: state === undefined && code.endsWith("\\")
  }
}

export const sanitizeNotebookText = (document: NotebookVirtualDocument): string => {
  if (document.languageId !== "python") return document.text
  const lines = document.text.split("\n")
  for (const cell of document.cells) {
    if (cell.cellType !== "code") continue
    const first = lines[cell.startLine] ?? ""
    const magic = /^\s*%%([A-Za-z_][\w-]*)/.exec(first)?.[1]?.toLowerCase()
    const blankWhole = magic !== undefined && !PYTHON_CELL_MAGICS.has(magic)
    const replaceWithPass = (current: string): string => {
      const indent = /^\s*/.exec(current)?.[0] ?? ""
      return (indent + "pass").padEnd(current.length, " ")
    }
    let state: PythonStringState | undefined
    let continuedLine = false
    for (let line = cell.startLine; line < cell.endLine; line++) {
      const current = lines[line]
      if (current === undefined) continue
      if (blankWhole) {
        lines[line] = "pass".padEnd(current.length, " ")
        continue
      }
      const startedInString = state !== undefined
      const scan = scanPythonLine(current, state)
      if (startedInString || continuedLine) {
        state = scan.next
        continuedLine = scan.continued
        continue
      }
      if (/^\s*[%!]/.test(current) || /^\s*[^=#]+=\s*[%!]/.test(current)) {
        lines[line] = replaceWithPass(current)
        state = undefined
        continuedLine = false
        continue
      }
      const code = scan.outside
      const suffix = /\?{1,2}\s*$/.exec(code)
      const suffixAtRawEnd =
        suffix !== null &&
        /^\s*(?:#.*)?$/.test(
          current.slice(suffix.index + suffix[0].trimEnd().length)
        )
      if (/^(\s*)\?{1,2}/.test(code) || suffixAtRawEnd) {
        lines[line] = replaceWithPass(current)
        state = undefined
        continuedLine = false
        continue
      }
      state = scan.next
      continuedLine = scan.continued
    }
  }
  return lines.join("\n")
}

