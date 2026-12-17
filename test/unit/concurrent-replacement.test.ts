import { describe, expect, it } from "bun:test"
import { Cause, Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { NotebookValidationError } from "../../src/domain/errors.js"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { setAfterRenameHook } from "../native-write-hooks.js"
import { samePhysicalPath } from "../helpers.js"

const notebook = (source: string): string =>
  `${JSON.stringify(
    {
      cells: [{ cell_type: "markdown", metadata: {}, source: [source] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5
    },
    null,
    1
  )}\n`

describe("concurrent replacement detection", () => {
  it.skipIf(process.platform === "win32")("reports the loss when another process deletes the notebook after our rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-deleted-"))
    const file = path.join(dir, "n.ipynb")
    const before = notebook("# A")
    fs.writeFileSync(file, before)
    const format = {
      unit: " ",
      newline: "\n" as const,
      itemSeparator: ", ",
      keySeparator: ": ",
      ensureAscii: false,
      trailingNewline: true
    }
    setAfterRenameHook(() => {
      fs.rmSync(file, { force: true })
    })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, JSON.parse(notebook("# OURS")) as never, {
          format,
          previousText: before
        })
      )
      expect(exit._tag).toBe("Failure")
      if (exit._tag === "Failure") {
        const error = Cause.findErrorOption(exit.cause)
        const value = error._tag === "Some" ? error.value : undefined
        expect((value as { message?: string }).message ?? "").toContain("disappeared")
      }
      expect(fs.existsSync(file)).toBe(false)
    } finally {
      setAfterRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports a lost write when another writer rewrites the file in place", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-inplace-"))
    const file = path.join(dir, "n.ipynb")
    const before = notebook("# A")
    fs.writeFileSync(file, before)
    const format = {
      unit: " ",
      newline: "\n" as const,
      itemSeparator: ", ",
      keySeparator: ": ",
      ensureAscii: false,
      trailingNewline: true
    }
    let inodeBefore: number | undefined
    let inodeAfter: number | undefined
    setAfterRenameHook((target) => {
      if (samePhysicalPath(target, file)) {
        inodeBefore = fs.statSync(file).ino
        fs.writeFileSync(file, notebook("# IN-PLACE"))
        inodeAfter = fs.statSync(file).ino
      }
    })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(file, JSON.parse(notebook("# OURS")) as never, {
          format,
          previousText: before
        })
      )
      expect(inodeBefore).toBe(inodeAfter)
      expect(exit._tag).toBe("Failure")
      if (exit._tag === "Failure") {
        const error = Cause.findErrorOption(exit.cause)
        expect(error._tag === "Some" ? error.value : undefined).toBeInstanceOf(
          NotebookValidationError
        )
      }
      expect(fs.readFileSync(file, "utf8")).toBe(notebook("# IN-PLACE"))
    } finally {
      setAfterRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports a lost write when another writer replaces the file after our rename", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lost-"))
    const file = path.join(dir, "n.ipynb")
    const before = notebook("# A")
    fs.writeFileSync(file, before)
    const format = {
      unit: " ",
      newline: "\n" as const,
      itemSeparator: ", ",
      keySeparator: ": ",
      ensureAscii: false,
      trailingNewline: true
    }
    setAfterRenameHook((target) => {
      if (samePhysicalPath(target, file)) {
        const competitor = path.join(dir, "competitor.tmp")
        fs.writeFileSync(competitor, notebook("# COMPETITOR"))
        fs.renameSync(competitor, file)
      }
    })
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const exit = await Effect.runPromiseExit(
        svc.writeAtomic(
          file,
          JSON.parse(notebook("# OURS")) as never,
          { format, previousText: before }
        )
      )
      expect(exit._tag).toBe("Failure")
      if (exit._tag === "Failure") {
        const error = Cause.findErrorOption(exit.cause)
        expect(error._tag === "Some" ? error.value : undefined).toBeInstanceOf(
          NotebookValidationError
        )
      }
      expect(fs.readFileSync(file, "utf8")).toBe(notebook("# COMPETITOR"))
    } finally {
      setAfterRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
