import { expect, it } from "bun:test"
import { describeIf, realHelperEnabled } from "../helpers.js"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const helper = path.resolve("python", "ipynb_runner.py")
const python = "python"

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

const serve = async (
  init: Record<string, unknown>,
  requests: ReadonlyArray<unknown>
): Promise<ReadonlyArray<ServeResponse>> => {
  const child = Bun.spawn([python, helper], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe"
  })
  const writer = child.stdin as import("bun").FileSink
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  const buffered: string[] = []
  const waiters: Array<(line: string) => void> = []
  let text = ""
  const pump = async (): Promise<void> => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      text += decoder.decode(value, { stream: true })
      for (;;) {
        const newline = text.indexOf("\n")
        if (newline < 0) break
        const line = text.slice(0, newline)
        text = text.slice(newline + 1)
        const waiter = waiters.shift()
        if (waiter === undefined) buffered.push(line)
        else waiter(line)
      }
    }
  }
  const nextLine = (): Promise<string> => {
    const existing = buffered.shift()
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve) => waiters.push(resolve))
  }
  void pump()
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
    await child.exited
    return responses
  } finally {
    try {
      child.kill("SIGKILL")
    } catch {
    }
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
