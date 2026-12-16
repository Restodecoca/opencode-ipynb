import { describe, expect, it, spyOn } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { realpathWithRetry } from "../../src/utils/fs/realpath.js"
import { cpuMsSince } from "../helpers.js"

const notebook = { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }

const deepDir = (root: string, depth: number): string => {
  let dir = root
  for (let index = 0; index < depth; index += 1) dir = path.join(dir, `d${index}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const countRealpaths = (onCall: (target: string) => void): (() => void) => {
  const original = fs.promises.realpath
  const spy = spyOn(fs.promises, "realpath").mockImplementation(((
    target: fs.PathLike,
    ...rest: unknown[]
  ) => {
    onCall(path.resolve(String(target)))
    return (original as unknown as (...args: never[]) => Promise<string>)(
      target as never,
      ...(rest as never[])
    )
  }) as unknown as typeof fs.promises.realpath)
  return () => spy.mockRestore()
}

describe("realpath retry cost", () => {
  it.skipIf(process.platform === "win32")("does not spend the retry budget on a path whose parent already exists", async () => {
    // The budget below is calibrated on Linux; win32 file APIs have a different
    // fixed cost per call, so the same threshold is not meaningful there.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-realpath-cost-"))
    const attempts = new Map<string, number>()
    const restore = countRealpaths((target) => {
      attempts.set(target, (attempts.get(target) ?? 0) + 1)
    })
    try {
      const dir = deepDir(root, 64)
      const missing = path.join(dir, "new.ipynb")
      const started = process.cpuUsage()
      for (let index = 0; index < 20; index += 1) {
        await expect(realpathWithRetry(missing)).rejects.toMatchObject({ code: "ENOENT" })
      }
      expect(cpuMsSince(started)).toBeLessThan(100)
      expect(attempts.get(path.resolve(missing))).toBe(20)
    } finally {
      restore()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("keys a lock for a missing notebook without retrying its realpath", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lock-missing-"))
    const missing = path.resolve(root, "new.ipynb")
    const targetAttempts: number[] = []
    const restore = countRealpaths((target) => {
      if (target === missing) targetAttempts.push(1)
    })
    try {
      const service = makeNotebookFileService({ worktree: root })
      const result = await Effect.runPromise(
        service.withFileLock(missing, Effect.succeed("locked"))
      )
      expect(result).toBe("locked")
      expect(targetAttempts).toHaveLength(1)
    } finally {
      restore()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("creates a new notebook deep in the worktree within a CPU budget", async () => {
    for (const depth of [8, 64]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-deep-write-"))
      try {
        const dir = deepDir(root, depth)
        const service = makeNotebookFileService({ worktree: root })
        const started = process.cpuUsage()
        const exit = await Effect.runPromiseExit(
          service.writeAtomic(path.join(dir, "new.ipynb"), notebook as never)
        )
        const cpuMs = cpuMsSince(started)
        expect(exit._tag).toBe("Success")
        expect(cpuMs).toBeLessThan(100)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    }
  })
})
