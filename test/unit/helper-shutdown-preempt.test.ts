import { expect, it } from "bun:test"
import { describeIf, realHelperEnabled, requirePythonExecutable } from "../helpers.js"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const helper = path.resolve("python", "ipynb_runner.py")

const notebook = (source: string): string =>
  JSON.stringify({
    cells: [
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source
      }
    ],
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python", file_extension: ".py" }
    },
    nbformat: 4,
    nbformat_minor: 5
  })

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const startServe = async (
  dir: string,
  source: string
): Promise<{
  readonly child: ReturnType<typeof Bun.spawn>
  readonly writer: import("bun").FileSink
  readonly ready: string
}> => {
  const file = path.join(dir, "n.ipynb")
  fs.writeFileSync(file, notebook(source))
  const child = Bun.spawn([requirePythonExecutable(), helper], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe"
  })
  const writer = child.stdin as import("bun").FileSink
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const readyPromise = (async (): Promise<string> => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw new Error("helper exited before ready")
      buffer += decoder.decode(value, { stream: true })
      const line = buffer.split("\n").find((candidate) => candidate.includes('"ready"'))
      if (line !== undefined) return line
    }
  })()
  writer.write(`${JSON.stringify({ mode: "serve", filePath: file, timeoutMs: 300_000 })}\n`)
  writer.flush()
  const ready = await readyPromise
  return { child, writer, ready }
}

const waitExit = async (
  child: ReturnType<typeof Bun.spawn>,
  timeoutMs: number
): Promise<number | "timeout"> =>
  Promise.race([
    child.exited,
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs))
  ])

describeIf(realHelperEnabled(), "queued shutdown preempts a running cell", () => {
  it.skipIf(process.platform === "win32")("returns promptly and reaps the kernel instead of waiting for the cell", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-shutdown-preempt-"))
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      const started = await startServe(dir, "import time\ntime.sleep(120)\nprint(1)")
      child = started.child
      expect(started.ready).toContain('"ready"')
      started.writer.write(
        `${JSON.stringify({ id: 1, mode: "cell", cellIndex: 0, timeoutMs: 300_000 })}\n`
      )
      started.writer.flush()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      const before = Date.now()
      started.writer.write(`${JSON.stringify({ mode: "shutdown" })}\n`)
      started.writer.flush()
      const exitCode = await waitExit(child, 25_000)
      const elapsed = Date.now() - before
      expect(exitCode).not.toBe("timeout")
      expect(elapsed).toBeLessThan(25_000)
      expect(child.pid).toBeDefined()
      expect(alive(child.pid)).toBe(false)
    } finally {
      try {
        child?.kill("SIGKILL")
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 180_000)

  it.skipIf(process.platform === "win32")("preempts a queued cell when shutdown arrives in the same stdin burst", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-shutdown-burst-"))
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      const started = await startServe(dir, "import time\ntime.sleep(120)\nprint(1)")
      child = started.child
      expect(started.ready).toContain('"ready"')
      const before = Date.now()
      started.writer.write(
        `${JSON.stringify({ id: 1, mode: "cell", cellIndex: 0, timeoutMs: 300_000 })}\n` +
          `${JSON.stringify({ mode: "shutdown" })}\n`
      )
      started.writer.flush()
      const exitCode = await waitExit(child, 10_000)
      const elapsed = Date.now() - before
      expect(exitCode).not.toBe("timeout")
      expect(elapsed).toBeLessThan(10_000)
      expect(child.pid).toBeDefined()
      expect(alive(child.pid)).toBe(false)
    } finally {
      try {
        child?.kill("SIGKILL")
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it.skipIf(process.platform === "win32")("preempts a queued cell when stdin reaches EOF", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-shutdown-eof-"))
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      const started = await startServe(dir, "import time\ntime.sleep(120)\nprint(1)")
      child = started.child
      expect(started.ready).toContain('"ready"')
      const before = Date.now()
      started.writer.write(
        `${JSON.stringify({ id: 1, mode: "cell", cellIndex: 0, timeoutMs: 300_000 })}\n`
      )
      started.writer.flush()
      await started.writer.end()
      const exitCode = await waitExit(child, 10_000)
      const elapsed = Date.now() - before
      expect(exitCode).not.toBe("timeout")
      expect(elapsed).toBeLessThan(10_000)
      expect(child.pid).toBeDefined()
      expect(alive(child.pid)).toBe(false)
    } finally {
      try {
        child?.kill("SIGKILL")
      } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
