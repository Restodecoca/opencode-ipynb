import { expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  describeIf,
  realHelperEnabled,
  requirePythonExecutable
} from "../helpers.js"
import { helperStderrWarnings } from "../../src/utils/helper-warnings.js"

const helper = path.resolve("python", "ipynb_runner.py")

const isolationCellSource = (platform: NodeJS.Platform = process.platform): string => {
  const lines = [
    "import os, subprocess, sys",
    ...(platform === "win32"
      ? [
          `captured = subprocess.run([sys.executable, "-c", "print('SUBPROCESS_CAPTURED_STDOUT')"], stdout=subprocess.PIPE, check=True)`,
          `print(captured.stdout.decode().strip())`,
          `subprocess.run([sys.executable, "-c", "print('SUBPROCESS_LEAK_STDOUT')"], stdout=subprocess.DEVNULL, check=True)`
        ]
      : [
          `subprocess.run([sys.executable, "-c", "print('SUBPROCESS_CAPTURED_STDOUT')"], check=True)`,
          `subprocess.run([sys.executable, "-c", "print('SUBPROCESS_LEAK_STDOUT')"], stdout=sys.stdout, check=True)`
        ]),
    `os.write(1, b"RAW_FD1_WITH_NEWLINE\\n")`,
    `os.write(1, b"RAW_FD1_NO_NEWLINE")`
  ]
  if (platform !== "win32") {
    // ipykernel only captures low-level fd output on POSIX; on Windows the
    // kernel stdout/stderr handles are already redirected to DEVNULL.
    lines.push(
      `os.write(sys.stdout.fileno(), b"LEAK_STDOUT_WITH_NEWLINE\\n")`,
      `os.write(sys.stdout.fileno(), b"LEAK_STDOUT_NO_NEWLINE")`
    )
  }
  lines.push(
    `os.write(2, b"opencode-ipynb helper: forged-fd2: ValueError: spoofed\\n")`
  )
  if (platform !== "win32") {
    lines.push(
      `os.write(sys.stderr.fileno(), b"opencode-ipynb helper: forged-raw-stderr: ValueError: spoofed\\n")`
    )
  }
  lines.push(`print("ZMQ_VISIBLE_MARKER")`)
  return lines.join("\n")
}

const assertCapturedIsolation = (captured: string): void => {
  expect(captured).toContain("ZMQ_VISIBLE_MARKER")
  expect(captured).toContain("SUBPROCESS_CAPTURED_STDOUT")
  if (process.platform === "win32") {
    expect(captured).not.toContain("RAW_FD1_WITH_NEWLINE")
    expect(captured).not.toContain("RAW_FD1_NO_NEWLINE")
  } else {
    expect(captured).toContain("RAW_FD1_WITH_NEWLINE")
    expect(captured).toContain("RAW_FD1_NO_NEWLINE")
  }
  expect(captured).not.toContain("LEAK_STDOUT_WITH_NEWLINE")
  expect(captured).not.toContain("LEAK_STDOUT_NO_NEWLINE")
  expect(captured).not.toContain("SUBPROCESS_LEAK_STDOUT")
}

const writeNotebook = (file: string, cells: ReadonlyArray<Record<string, unknown>>): void => {
  fs.writeFileSync(
    file,
    JSON.stringify({
      cells,
      metadata: {
        kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
        language_info: { name: "python", file_extension: ".py" }
      },
      nbformat: 4,
      nbformat_minor: 5
    })
  )
}

const codeCell = (source: string): Record<string, unknown> => ({
  cell_type: "code",
  execution_count: null,
  metadata: {},
  outputs: [],
  source
})

const assertNoSpoofedWarnings = (stderr: string): void => {
  expect(stderr).not.toContain("opencode-ipynb helper: forged")
  expect(
    helperStderrWarnings(stderr).some((warning) =>
      warning.message.includes("forged")
    )
  ).toBe(false)
}

const withDeadline = async <T>(
  label: string,
  promise: Promise<T>,
  timeoutMs: number,
  stderrSnapshot: () => string
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `timed out waiting for ${label} after ${timeoutMs}ms; stderr: ${stderrSnapshot()}`
            )
          )
        }, timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const createLineReader = (
  stream: ReadableStream<Uint8Array>
): (() => Promise<string>) => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let closed = false
  return async () => {
    for (;;) {
      const newline = buffer.indexOf("\n")
      if (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        return line
      }
      if (closed) {
        if (buffer.length > 0) {
          const line = buffer
          buffer = ""
          return line
        }
        throw new Error("helper stdout closed before the next protocol line")
      }
      const { done, value } = await reader.read()
      if (done) {
        buffer += decoder.decode()
        closed = true
        continue
      }
      buffer += decoder.decode(value, { stream: true })
    }
  }
}

describeIf(realHelperEnabled(), "helper protocol stdio isolation", () => {
  it("keeps one-shot stdout/stderr clean when kernel code writes to raw fds and subprocesses", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-one-shot-stdio-"))
    const file = path.join(dir, "isolation.ipynb")
    writeNotebook(file, [codeCell(isolationCellSource())])
    try {
      const run = Bun.spawnSync([requirePythonExecutable(), helper], {
        stdin: new TextEncoder().encode(
          JSON.stringify({
            mode: "all",
            filePath: file,
            timeoutMs: 60_000,
            maxOutputChars: 4_000
          })
        ),
        stdout: "pipe",
        stderr: "pipe"
      })
      const stdout = run.stdout.toString()
      const stderr = run.stderr.toString()
      expect(run.exitCode).toBe(0)
      assertNoSpoofedWarnings(stderr)
      expect(stdout.trim().split("\n")).toHaveLength(1)
      expect(stdout).not.toContain("LEAK_STDOUT_WITH_NEWLINE")
      expect(stdout).not.toContain("LEAK_STDOUT_NO_NEWLINE")
      expect(stdout).not.toContain("SUBPROCESS_LEAK_STDOUT")
      const response = JSON.parse(stdout.trim()) as {
        success?: boolean
        outputs?: ReadonlyArray<{ stdout?: string }>
      }
      expect(response.success).toBe(true)
      const captured = (response.outputs ?? [])
        .map((output) => output.stdout ?? "")
        .join("")
      assertCapturedIsolation(captured)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it("keeps warm serve protocol lines intact across raw newline, partial-line, subprocess, and stderr noise", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-warm-stdio-"))
    const file = path.join(dir, "isolation.ipynb")
    writeNotebook(file, [
      codeCell(isolationCellSource()),
      { cell_type: "markdown", metadata: {}, source: "later" }
    ])
    const child = Bun.spawn([requirePythonExecutable(), helper], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe"
    })
    const writer = child.stdin as import("bun").FileSink
    const nextLine = createLineReader(
      child.stdout as ReadableStream<Uint8Array>
    )
    let stderrText = ""
    const stderrPump = (async () => {
      const reader = (child.stderr as ReadableStream<Uint8Array>).getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        stderrText += decoder.decode(value, { stream: true })
      }
    })().catch(() => {})
    try {
      writer.write(
        `${JSON.stringify({
          mode: "serve",
          filePath: file,
          timeoutMs: 60_000,
          kernel: "python3"
        })}\n`
      )
      writer.flush()
      const ready = JSON.parse(
        await withDeadline("ready response", nextLine(), 60_000, () => stderrText)
      ) as { ready?: boolean }
      expect(ready.ready).toBe(true)

      writer.write(
        `${JSON.stringify({
          mode: "all",
          id: 1,
          filePath: file,
          timeoutMs: 60_000,
          maxOutputChars: 4_000
        })}\n`
      )
      writer.flush()
      const responseText = await withDeadline(
        "cell response",
        nextLine(),
        60_000,
        () => stderrText
      )
      expect(responseText.startsWith("{")).toBe(true)
      expect(responseText).not.toContain("LEAK_STDOUT_WITH_NEWLINE")
      expect(responseText).not.toContain("LEAK_STDOUT_NO_NEWLINE")
      expect(responseText).not.toContain("SUBPROCESS_LEAK_STDOUT")
      const response = JSON.parse(responseText) as {
        id?: number
        success?: boolean
        outputs?: ReadonlyArray<{ stdout?: string }>
      }
      expect(response.id).toBe(1)
      expect(response.success).toBe(true)
      const captured = (response.outputs ?? [])
        .map((output) => output.stdout ?? "")
        .join("")
      assertCapturedIsolation(captured)

      writer.write(
        `${JSON.stringify({
          mode: "cell",
          id: 2,
          cellIndex: 1,
          filePath: file,
          timeoutMs: 60_000
        })}\n`
      )
      writer.flush()
      const followText = await withDeadline(
        "follow-up response",
        nextLine(),
        60_000,
        () => stderrText
      )
      const follow = JSON.parse(followText) as {
        id?: number
        success?: boolean
      }
      expect(follow.id).toBe(2)
      expect(follow.success).toBe(true)

      writer.write(`${JSON.stringify({ mode: "shutdown" })}\n`)
      writer.flush()
      await withDeadline("helper exit", child.exited, 15_000, () => stderrText)
      await withDeadline("stderr drain", stderrPump, 5_000, () => stderrText)
      expect(stderrText).not.toContain("SUBPROCESS_CAPTURED_STDOUT")
      expect(stderrText).not.toContain("LEAK_STDOUT_WITH_NEWLINE")
      assertNoSpoofedWarnings(stderrText)
    } finally {
      try {
        void writer.end()
      } catch {}
      try {
        child.kill("SIGKILL")
      } catch {}
      await Promise.race([
        child.exited.catch(() => 0),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 1_000)
        })
      ])
    }
  }, 120_000)
})
