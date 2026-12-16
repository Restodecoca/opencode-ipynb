import { expect, it } from "bun:test"
import { describeIf, realHelperEnabled, requirePythonExecutable } from "../helpers.js"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const helper = path.resolve("python", "ipynb_runner.py")
const SERVE_TIMEOUT_MS = 60_000
const SHUTDOWN_TIMEOUT_MS = 15_000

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

interface ServeResponse {
  readonly ready?: boolean
  readonly id?: number
  readonly success?: boolean
  readonly error?: { readonly ename?: string; readonly evalue?: string }
}

interface LineWaiter {
  readonly resolve: (line: string) => void
  readonly reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

const waitFor = async (promise: Promise<unknown>, timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: () => string
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message())), timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const serve = async (
  init: Record<string, unknown>,
  requests: ReadonlyArray<unknown>
): Promise<ReadonlyArray<ServeResponse>> => {
  const child = Bun.spawn([requirePythonExecutable(), helper], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe"
  })
  const writer = child.stdin as import("bun").FileSink
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
  const stderrReader = (child.stderr as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  const buffered: string[] = []
  const waiters: LineWaiter[] = []
  let text = ""
  let stderrText = ""
  let terminalError: Error | undefined
  let pumpFinished: () => void = () => {}
  const pumpDone = new Promise<void>((resolve) => {
    pumpFinished = resolve
  })
  let stderrFinished: () => void = () => {}
  const stderrDone = new Promise<void>((resolve) => {
    stderrFinished = resolve
  })

  const drainStderr = async (): Promise<void> => {
    try {
      for (;;) {
        const { done, value } = await stderrReader.read()
        if (done) break
        stderrText += stderrDecoder.decode(value, { stream: true })
      }
    } catch {
    } finally {
      stderrFinished()
    }
  }
  void drainStderr()

  const stderrSnapshot = (): string => stderrText.trim()

  const failWaiters = (error: Error): void => {
    terminalError ??= error
    for (const waiter of waiters.splice(0)) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  const exitError = child.exited.then(async (code) => {
    await waitFor(pumpDone, 500)
    await waitFor(stderrDone, 500)
    const detail = stderrSnapshot()
    return new Error(
      `helper exited before protocol completion (exit=${code})${detail.length > 0 ? `: ${detail}` : ""}`
    )
  })

  const pump = async (): Promise<void> => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        for (;;) {
          const newline = text.indexOf("\n")
          if (newline < 0) break
          const line = text.slice(0, newline)
          text = text.slice(newline + 1)
          const waiter = waiters.shift()
          if (waiter === undefined) buffered.push(line)
          else {
            if (waiter.timer !== undefined) clearTimeout(waiter.timer)
            waiter.resolve(line)
          }
        }
      }
    } catch (error) {
      pumpFinished()
      failWaiters(error instanceof Error ? error : new Error(String(error)))
      return
    }
    pumpFinished()
    const error = await exitError
    failWaiters(error)
  }
  void pump()

  const nextLine = (): Promise<string> => {
    const existing = buffered.shift()
    if (existing !== undefined) return Promise.resolve(existing)
    if (terminalError !== undefined) return Promise.reject(terminalError)
    return new Promise<string>((resolve, reject) => {
      const entry: LineWaiter = {
        resolve: (line) => {
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          const index = waiters.indexOf(entry)
          if (index >= 0) waiters.splice(index, 1)
          resolve(line)
        },
        reject: (error) => {
          if (entry.timer !== undefined) clearTimeout(entry.timer)
          const index = waiters.indexOf(entry)
          if (index >= 0) waiters.splice(index, 1)
          reject(error)
        },
        timer: undefined
      }
      const timer = setTimeout(() => {
        if (waiters.includes(entry)) {
          entry.reject(
            new Error(
              `timed out after ${SERVE_TIMEOUT_MS}ms waiting for helper output; stderr: ${stderrSnapshot()}`
            )
          )
        }
      }, SERVE_TIMEOUT_MS)
      entry.timer = timer
      waiters.push(entry)
      void exitError.then((error) => {
        if (waiters.includes(entry)) entry.reject(error)
      })
    })
  }

  try {
    writer.write(`${JSON.stringify(init)}\n`)
    writer.flush()
    const ready = JSON.parse(await nextLine()) as ServeResponse
    const responses: ServeResponse[] = [ready]
    for (const request of requests) {
      writer.write(`${JSON.stringify(request)}\n`)
      writer.flush()
      responses.push(JSON.parse(await nextLine()) as ServeResponse)
    }
    writer.write(`${JSON.stringify({ mode: "shutdown" })}\n`)
    writer.flush()
    await withTimeout(
      child.exited.then(() => undefined),
      SHUTDOWN_TIMEOUT_MS,
      () =>
        `helper did not exit after shutdown within ${SHUTDOWN_TIMEOUT_MS}ms; stderr: ${stderrSnapshot()}`
    )
    return responses
  } finally {
    for (const waiter of waiters.splice(0)) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer)
      waiter.reject(new Error("serve helper aborted"))
    }
    try {
      void writer.end()
    } catch {
    }
    try {
      void reader.cancel().catch(() => {})
    } catch {
    }
    try {
      void stderrReader.cancel().catch(() => {})
    } catch {
    }
    try {
      child.kill("SIGKILL")
    } catch {
    }
    await waitFor(
      child.exited.catch(() => 0),
      1_000
    )
  }
}

describeIf(realHelperEnabled() && process.platform !== "win32", "serve mode notebook identity", () => {
  it("refuses a request that names a different notebook than the kernel serves", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-serve-mismatch-"))
    const initFile = path.join(dir, "init.ipynb")
    const otherFile = path.join(dir, "other.ipynb")
    try {
      fs.writeFileSync(initFile, notebook("print('FROM_INIT')"))
      fs.writeFileSync(otherFile, notebook("print('FROM_OTHER')"))
      const [ready, ...responses] = await serve(
        { mode: "serve", filePath: initFile, timeoutMs: 60_000 },
        [
          { id: 1, mode: "cell", cellIndex: 0, filePath: otherFile, timeoutMs: 60_000 },
          { id: 2, mode: "cell", cellIndex: 0, timeoutMs: 60_000 }
        ]
      )
      expect(ready).toBeDefined()
      const mismatch = responses.find((response) => response.id === 1)
      expect(mismatch?.success).toBe(false)
      expect(mismatch?.error?.ename).toBe("NotebookMismatch")
      expect(mismatch?.error?.evalue ?? "").toContain("other.ipynb")
      const served = responses.find((response) => response.id === 2)
      expect(served?.success).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 180_000)
})
