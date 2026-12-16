import { describe, expect, it, spyOn } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"
import { ipynbReadTool } from "../../src/tools/read.js"
import type { ToolContext } from "../../src/tool.js"

const fsp = fs.promises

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

const zeroIdentityHandle = (handle: fs.promises.FileHandle) => {
  const wrapped = Object.create(handle) as fs.promises.FileHandle
  Object.defineProperty(wrapped, "stat", {
    value: async () => {
      const stat = await handle.stat()
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        dev: 0,
        ino: 0
      })
    }
  })
  Object.defineProperty(wrapped, "read", {
    value: handle.read.bind(handle)
  })
  Object.defineProperty(wrapped, "close", {
    value: handle.close.bind(handle)
  })
  return wrapped
}

describe.skipIf(process.platform === "win32")("zero inode filesystems", () => {
  it.skipIf(process.platform !== "linux")(
    "reads a zero-identity file whose handle resolves inside the worktree",
    async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-zero-read-"))
    const file = path.join(dir, "n.ipynb")
    fs.writeFileSync(file, notebook("# A"))
    const originalOpen = fsp.open
    const openSpy = spyOn(fsp, "open").mockImplementation((async (...args: any[]) => {
      const handle = await (originalOpen as any)(...args)
      if (path.resolve(String(args[0])) !== path.resolve(file)) return handle
      return zeroIdentityHandle(handle)
    }) as typeof fsp.open)
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const read = await Effect.runPromise(svc.readWithText(file))
      expect(read.text).toContain("# A")
    } finally {
      openSpy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
    }
  )

  it.skipIf(process.platform !== "linux")(
    "rejects a zero-identity handle whose fd resolves outside after a swap",
    async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-zero-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-zero-swap-out-"))
    const sub = path.join(dir, "sub")
    const parked = path.join(dir, "sub-parked")
    fs.mkdirSync(sub)
    const file = path.join(sub, "n.ipynb")
    fs.writeFileSync(file, notebook("# INSIDE"))
    fs.writeFileSync(path.join(outside, "n.ipynb"), notebook("# OUTSIDE_SECRET"))
    const originalOpen = fsp.open
    let swapped = false
    const openSpy = spyOn(fsp, "open").mockImplementation((async (...args: any[]) => {
      const target = path.resolve(String(args[0]))
      if (!swapped && target === path.resolve(file)) {
        swapped = true
        fs.renameSync(sub, parked)
        fs.symlinkSync(outside, sub)
        const handle = await (originalOpen as any)(...args)
        fs.rmSync(sub)
        fs.renameSync(parked, sub)
        return zeroIdentityHandle(handle)
      }
      return (originalOpen as any)(...args)
    }) as typeof fsp.open)
    try {
      const svc = makeNotebookFileService({ worktree: dir })
      const exit = await Effect.runPromiseExit(svc.readWithText(file))
      expect(swapped).toBe(true)
      expect(exit._tag).toBe("Failure")
    } finally {
      openSpy.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
    }
  )

  it.skipIf(process.platform !== "linux")(
    "reads a zero-identity file approved by the read permission gate",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-zero-permission-"))
      const file = path.join(dir, "n.ipynb")
      fs.writeFileSync(file, notebook("secret = 1"))
      const originalStat = fsp.stat
      const originalOpen = fsp.open
      const zeroStat = <T extends object>(stat: T): T =>
        Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          dev: 0,
          ino: 0,
          devBig: 0n,
          inoBig: 0n
        })
      const statSpy = spyOn(fsp, "stat").mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const value = await (originalStat as any)(target, ...rest)
        if (path.resolve(String(target)) === path.resolve(file)) {
          return zeroStat(value)
        }
        return value
      }) as any)
      const openSpy = spyOn(fsp, "open").mockImplementation((async (
        target: fs.PathLike,
        ...rest: unknown[]
      ) => {
        const handle = await (originalOpen as any)(target, ...rest)
        if (path.resolve(String(target)) !== path.resolve(file)) return handle
        const wrapped = Object.create(handle) as fs.promises.FileHandle
        Object.defineProperty(wrapped, "stat", {
          value: async (options?: unknown) =>
            zeroStat(await handle.stat(options as never))
        })
        Object.defineProperty(wrapped, "read", {
          value: handle.read.bind(handle)
        })
        Object.defineProperty(wrapped, "close", {
          value: handle.close.bind(handle)
        })
        return wrapped
      }) as any)
      const context = {
        sessionID: "t",
        messageID: "t",
        agent: "t",
        directory: dir,
        worktree: dir,
        abort: new AbortController().signal,
        pluginScope: {},
        metadata: () => {},
        ask: async () => {}
      } as unknown as ToolContext
      try {
        const result = (await ipynbReadTool.execute(
          {
            filePath: file,
            cellIndex: 0,
            includeOutputs: false,
            includeErrors: true,
            includeMetadata: false,
            includeImages: false,
            maxSourceChars: 12_000
          },
          context
        )) as { output?: string }
        expect(result.output).toContain("secret = 1")
      } finally {
        statSpy.mockRestore()
        openSpy.mockRestore()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  )
})
