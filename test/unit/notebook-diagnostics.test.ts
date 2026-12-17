import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { buildNotebookVirtualDocument } from "../../src/lsp.js"
import {
  diagnoseNotebook,
  diagnosticFallbackTempPath,
  diagnosticTempPath,
  sanitizeNotebookText
} from "../../src/notebook-diagnostics.js"
import {
  MAX_DIAGNOSTIC_TEMP_AGE_MS,
  scavengeStaleDiagnosticTemps
} from "../../src/diagnostic-temp.js"
import { makeWarningSink } from "../../src/utils/warnings.js"
import { setBeforeRenameHook } from "../native-write-hooks.js"
import {
  mkfifoAvailable,
  requirePythonExecutable,
  resolvePythonExecutable
} from "../helpers.js"

const pythonExecutable = resolvePythonExecutable()

const pythonUsable =
  process.platform !== "win32" &&
  pythonExecutable !== undefined &&
  (() => {
    try {
      return (
        Bun.spawnSync([pythonExecutable, "-c", "print(1)"], {
          stdout: "pipe",
          stderr: "pipe"
        }).exitCode === 0
      )
    } catch {
      return false
    }
  })()

const notebook = {
  metadata: {
    kernelspec: { name: "python3", language: "python" },
    language_info: { name: "python", file_extension: ".py" }
  },
  cells: [
    { cell_type: "code", source: "x = 1" },
    { cell_type: "code", source: "print(y)" }
  ]
}

const makeFakePyright = (
  dir: string,
  line = 1,
  character = 6,
  rule: string | null | undefined = "reportUndefinedVariable"
): string => {
  const ruleJson = rule == null ? "" : `,"rule":"${rule}"`
  const script = path.join(dir, "fake-pyright")
  fs.writeFileSync(
    script,
    `#!/bin/sh
for last; do :; done
if [ -n "$CAPTURE_PATH" ]; then cp "$last" "$CAPTURE_PATH"; fi
cat <<EOF
{"generalDiagnostics":[{"file":"$last","severity":"error","message":"\\"y\\" is not defined"${ruleJson},"range":{"start":{"line":${line},"character":${character}},"end":{"line":${line},"character":${character + 1}}}}]}
EOF
`,
    "utf8"
  )
  fs.chmodSync(script, 0o755)
  return script
}

describe("notebook diagnostics", () => {

  it("replaces a stale owned temp atomically without truncating it when rename fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-exclusive-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const temp = diagnosticTempPath(file)
    fs.writeFileSync(temp, "stale")
    fs.chmodSync(temp, 0o600)
    setBeforeRenameHook(() => {
      throw Object.assign(new Error("refused before rename"), { code: "EIO" })
    })
    try {
      const refused = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: temp,
        ownedTempFile: true,
        pyrightPath: path.join(dir, "missing-pyright")
      })
      expect(refused.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(temp, "utf8")).toBe("stale")
    } finally {
      setBeforeRenameHook(undefined)
    }
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: temp,
        ownedTempFile: true,
        pyrightPath: path.join(dir, "missing-pyright")
      })
      expect(result.skipped).toBe("pyright-not-found")
      expect(fs.existsSync(temp)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not follow a parent directory swapped for a symlink", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-swap-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-swap-out-"))
    const sub = path.join(root, "sub")
    const parked = path.join(root, "sub-parked")
    fs.mkdirSync(sub)
    const file = path.join(sub, "notebook.ipynb")
    fs.writeFileSync(file, "{}")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    let swapped = false
    setBeforeRenameHook(() => {
      if (!swapped) {
        swapped = true
        fs.renameSync(sub, parked)
        fs.symlinkSync(outside, sub)
      }
    })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        ownedTempFile: true,
        pyrightPath: path.join(root, "missing-pyright")
      })
      expect(swapped).toBe(true)
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readdirSync(outside)).toEqual([])
      expect(
        fs.readdirSync(parked).filter((entry) => entry.startsWith("opencode-ipynb-diag-"))
      ).toEqual([])
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32" || !mkfifoAvailable)("rejects a FIFO at the deterministic temp path without blocking", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-fifo-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const temp = diagnosticTempPath(file)
    const made = Bun.spawnSync(["mkfifo", temp])
    if (made.exitCode !== 0) {
      throw new Error(`mkfifo failed: ${made.stderr.toString()}`)
    }
    try {
      const started = Date.now()
      const outcome = await Promise.race([
        diagnoseNotebook({
          filePath: file,
          document,
          displayPath: "notebook.ipynb",
          pyrightPath: makeFakePyright(dir)
        }).then((result) => ({ status: "resolved" as const, result })),
        new Promise<{ status: "hung" }>((resolve) =>
          setTimeout(() => resolve({ status: "hung" }), 2_000)
        )
      ])
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(outcome.status).toBe("resolved")
      if (outcome.status === "resolved") {
        expect(outcome.result.skipped).toBe("temp-unwritable")
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })


  it.skipIf(process.platform === "win32")("reports a non-executable pyright as pyright-not-executable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-noexec-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const fake = path.join(dir, "fake-pyright")
    fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n", "utf8")
    fs.chmodSync(fake, 0o644)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        displayPath: "notebook.ipynb",
        pyrightPath: fake
      })
      expect(result.skipped).toBe("pyright-not-executable")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })


  it.skipIf(process.platform === "win32")("refuses a hardlinked diagnostics temp file without touching the victim", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-hardlink-"))
    const file = path.join(dir, "notebook.ipynb")
    const victim = path.join(dir, "victim.txt")
    const temp = diagnosticTempPath(file)
    fs.writeFileSync(victim, "ORIGINAL CONTENT")
    fs.linkSync(victim, temp)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: temp,
        ownedTempFile: true,
        pyrightPath: "definitely-not-pyright"
      })
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(victim, "utf8")).toBe("ORIGINAL CONTENT")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })


  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("reports temp-unwritable when the fallback temp directory is also unwritable", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-ro-"))
    const fallback = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-ro-tmp-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const previousTmp = process.env.TMPDIR
    fs.chmodSync(dir, 0o555)
    fs.chmodSync(fallback, 0o555)
    process.env.TMPDIR = fallback
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        displayPath: "notebook.ipynb",
        pyrightPath: "definitely-not-pyright"
      })
      expect(result.skipped).toBe("temp-unwritable")
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      fs.chmodSync(dir, 0o755)
      fs.chmodSync(fallback, 0o755)
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(fallback, { recursive: true, force: true })
    }
  })


  it.skipIf(process.platform === "win32" || !pythonUsable)("preserves UTF-8 split across pyright stdout chunks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-utf8-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const script = path.join(dir, "utf8-pyright")
    const python = requirePythonExecutable()
    fs.writeFileSync(
      script,
      `#!${python}
import json, sys, time
path = sys.argv[-1]
payload = json.dumps({"generalDiagnostics": [{"file": path, "severity": "error", "message": "é", "rule": "r", "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 1}}}], "summary": {"filesAnalyzed": 1}}, ensure_ascii=False).encode()
marker = "é".encode()
idx = payload.find(marker)
sys.stdout.buffer.write(payload[:idx + 1])
sys.stdout.buffer.flush()
time.sleep(0.05)
sys.stdout.buffer.write(payload[idx + 1:])
sys.stdout.buffer.flush()
`,
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        displayPath: "notebook.ipynb",
        pyrightPath: script
      })
      expect(result.diagnostics[0]?.message).toBe("é")
      expect(result.diagnostics[0]?.message.includes("\uFFFD")).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })


  it.skipIf(process.platform === "win32")("refuses a world-readable pre-existing diagnostics temp file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-mode-"))
    const file = path.join(dir, "notebook.ipynb")
    const temp = diagnosticTempPath(file)
    fs.writeFileSync(temp, "ORIGINAL")
    fs.chmodSync(temp, 0o666)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: temp,
        ownedTempFile: true,
        pyrightPath: "definitely-not-pyright"
      })
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(temp, "utf8")).toBe("ORIGINAL")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("maps pyright errors reported through a canonical path alias", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-canonical-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const temp = diagnosticTempPath(file)
    const alias = path.join(dir, "diagnostic-alias.py")
    let reported = temp
    if (process.platform === "win32") {
      reported = temp.toUpperCase()
    } else {
      fs.symlinkSync(temp, alias)
      reported = alias
    }
    const payload = JSON.stringify({
      generalDiagnostics: [{
        file: reported,
        severity: "error",
        message: "canonical alias error",
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
      }],
      summary: { filesAnalyzed: 1 }
    })
    const script = path.join(dir, process.platform === "win32" ? "canonical-pyright.cmd" : "canonical-pyright")
    if (process.platform === "win32") {
      fs.writeFileSync(script, `@echo off\r\necho ${payload.replace(/\r?\n/g, "")}\r\n`, "utf8")
    } else {
      fs.writeFileSync(script, `#!/bin/sh\ncat <<'EOF'\n${payload}\nEOF\n`, "utf8")
      fs.chmodSync(script, 0o755)
    }
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBeUndefined()
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ cellIndex: 0, message: "canonical alias error" })
      ])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("maps pyright errors back to cells", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        displayPath: "notebook.ipynb",
        where: "this file",
        pyrightPath: makeFakePyright(dir)
      })
      expect(result.skipped).toBeUndefined()
      expect(result.diagnostics).toEqual([
        {
          cellIndex: 1,
          line: 0,
          character: 6,
          endLine: 0,
          endCharacter: 7,
          severity: "error",
          message: '"y" is not defined',
          rule: "reportUndefinedVariable"
        }
      ])
      expect(result.text).toContain("LSP errors detected in this file")
      expect(result.text).toContain(`<diagnostics file="${file}">`)
      expect(result.text).toContain("ERROR [cell 1, line 1:7]")
      expect(result.text).not.toContain("(reportUndefinedVariable)")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("blanks IPython magics while preserving line positions", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-magic-"))
    const file = path.join(dir, "notebook.ipynb")
    const capture = path.join(dir, "captured.py")
    const document = buildNotebookVirtualDocument(
      {
        metadata: notebook.metadata,
        cells: [
          { cell_type: "code", source: "%matplotlib inline\nx = 1" },
          { cell_type: "code", source: "!ls" },
          { cell_type: "code", source: "%%time\nprint(undefined)" }
        ]
      },
      { filePath: file }
    )
    const previous = process.env.CAPTURE_PATH
    process.env.CAPTURE_PATH = capture
    try {
      await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: makeFakePyright(dir, 0, 0)
      })
      const captured = fs.readFileSync(capture, "utf8")
      expect(captured.split("\n")[0]?.trim()).toBe("pass")
      expect(captured.split("\n")[1]).toBe("x = 1")
      expect(captured.split("\n")[2]?.trim()).toBe("pass")
      expect(captured.split("\n")[3]?.trim()).toBe("pass")
      expect(captured.split("\n")[4]).toBe("print(undefined)")
    } finally {
      if (previous === undefined) delete process.env.CAPTURE_PATH
      else process.env.CAPTURE_PATH = previous
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("times out promptly even when a child keeps stdout open", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-slow-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "slow-pyright")
    fs.writeFileSync(script, "#!/bin/sh\nsleep 30\n", "utf8")
    fs.chmodSync(script, 0o755)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const started = Date.now()
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script,
        timeoutMs: 250
      })
      expect(result.skipped).toBe("timeout")
      expect(Date.now() - started).toBeLessThan(3_000)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("skips gracefully when pyright is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-missing-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: path.join(dir, "does-not-exist")
      })
      expect(result.skipped).toBe("pyright-not-found")
      expect(result.diagnostics).toEqual([])
      expect(result.text).toBe("")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it.skipIf(process.platform === "win32")("treats a fatal pyright exit as invalid output, not a clean notebook", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-fatal-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "fatal-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'{"generalDiagnostics":[]}\'\nexit 3\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBe("invalid-output")
      expect(result.text).toBe("")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("uses a stable temp path so an always-allow edit grant keeps working", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-stable-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, "{}")
    try {
      expect(diagnosticTempPath(file)).toBe(diagnosticTempPath(file))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("scavenges old safe diagnostics temp files without deleting fresh or unsafe ones", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-scavenge-"))
    const stale = path.join(dir, "opencode-ipynb-diag-0123456789abcdef.py")
    const fresh = path.join(dir, "opencode-ipynb-diag-fedcba9876543210.py")
    const loose = path.join(dir, "opencode-ipynb-diag-aaaaaaaaaaaaaaaa.py")
    const target = path.join(dir, "victim.txt")
    const link = path.join(dir, "opencode-ipynb-diag-bbbbbbbbbbbbbbbb.py")
    fs.writeFileSync(stale, "stale")
    fs.writeFileSync(fresh, "fresh")
    fs.writeFileSync(loose, "loose")
    fs.writeFileSync(target, "keep")
    fs.symlinkSync(target, link)
    fs.chmodSync(stale, 0o600)
    fs.chmodSync(fresh, 0o600)
    fs.chmodSync(loose, 0o644)
    const old = new Date(Date.now() - MAX_DIAGNOSTIC_TEMP_AGE_MS - 60_000)
    fs.utimesSync(stale, old, old)
    fs.utimesSync(loose, old, old)
    fs.utimesSync(link, old, old)
    const sink = makeWarningSink()
    try {
      await scavengeStaleDiagnosticTemps(dir, { warningSink: sink })
      expect(fs.existsSync(stale)).toBe(false)
      expect(fs.existsSync(fresh)).toBe(true)
      expect(fs.existsSync(loose)).toBe(true)
      expect(fs.readFileSync(target, "utf8")).toBe("keep")
      expect(fs.existsSync(link)).toBe(true)
      expect(sink.drain()).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("scavenges stale temps in nested notebook directories on the next diagnostic run", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-nested-"))
    const nested = path.join(root, "notebooks", "analysis")
    fs.mkdirSync(nested, { recursive: true })
    const file = path.join(nested, "notebook.ipynb")
    fs.writeFileSync(file, "{}")
    const stale = path.join(nested, "opencode-ipynb-diag-0123456789abcdef.py")
    const fresh = path.join(nested, "opencode-ipynb-diag-fedcba9876543210.py")
    fs.writeFileSync(stale, "stale")
    fs.writeFileSync(fresh, "fresh")
    fs.chmodSync(stale, 0o600)
    fs.chmodSync(fresh, 0o600)
    const old = new Date(Date.now() - MAX_DIAGNOSTIC_TEMP_AGE_MS - 60_000)
    fs.utimesSync(stale, old, old)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const sink = makeWarningSink()
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        warningSink: sink,
        pyrightPath: path.join(root, "missing-pyright")
      })
      expect(result.skipped).toBe("pyright-not-found")
      expect(fs.existsSync(stale)).toBe(false)
      expect(fs.existsSync(fresh)).toBe(true)
      expect(
        sink.drain().filter((warning) => warning.source === "temp-unlink")
      ).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not scavenge outside when an ancestor of a nested directory is swapped", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-scav-ancestor-"))
    const work = path.join(base, "work")
    const rootA = path.join(work, "a")
    const abc = path.join(rootA, "b", "c")
    fs.mkdirSync(abc, { recursive: true })
    const outside = path.join(base, "out")
    fs.mkdirSync(path.join(outside, "b", "c"), { recursive: true })
    const stale = path.join(outside, "b", "c", "opencode-ipynb-diag-0123456789abcdef.py")
    fs.writeFileSync(stale, "OUTSIDE_STALE")
    fs.chmodSync(stale, 0o600)
    const old = new Date(Date.now() - MAX_DIAGNOSTIC_TEMP_AGE_MS - 60_000)
    fs.utimesSync(stale, old, old)
    fs.renameSync(rootA, path.join(work, "a-parked"))
    fs.symlinkSync(outside, rootA)
    const sink = makeWarningSink()
    try {
      await scavengeStaleDiagnosticTemps(abc, { warningSink: sink })
      expect(fs.existsSync(stale)).toBe(true)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not scavenge a stale-pattern caller-supplied temp file it does not own", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-caller-stale-"))
    const file = path.join(dir, "notebook.ipynb")
    const existing = path.join(dir, "opencode-ipynb-diag-0123456789abcdef.py")
    fs.writeFileSync(existing, "KEEP ME")
    fs.chmodSync(existing, 0o600)
    const old = new Date(Date.now() - MAX_DIAGNOSTIC_TEMP_AGE_MS - 60_000)
    fs.utimesSync(existing, old, old)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: existing,
        ownedTempFile: false,
        pyrightPath: "definitely-not-a-pyright-binary"
      })
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(existing, "utf8")).toBe("KEEP ME")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("never deletes a caller-supplied temp path it did not create", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-existing-"))
    const file = path.join(dir, "notebook.ipynb")
    const existing = path.join(dir, "existing.py")
    fs.writeFileSync(existing, "keep me")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: existing,
        pyrightPath: "definitely-not-a-pyright-binary"
      })
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(existing, "utf8")).toBe("keep me")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("leaves a caller-owned temp file for the caller to clean up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-caller-owned-"))
    const file = path.join(dir, "notebook.ipynb")
    const ownedByCaller = path.join(dir, "caller.py")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: ownedByCaller,
        ownedTempFile: false,
        pyrightPath: "definitely-not-a-pyright-binary"
      })
      expect(result.skipped).toBe("pyright-not-found")
      expect(fs.existsSync(ownedByCaller)).toBe(true)
      expect(fs.readFileSync(ownedByCaller, "utf8")).toBe(document.text)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not report a pyright config rejection as clean", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-config-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "config-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'Config "include" entry must contain an array.\' >&2\necho \'{"generalDiagnostics":[]}\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    fs.writeFileSync(file, "{}")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const sink = makeWarningSink()
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script,
        warningSink: sink
      })
      expect(result.skipped).toBe("invalid-output")
      expect(result.text).toBe("")
      const warnings = sink.drain()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.source).toBe("python-probe")
      expect(warnings[0]?.detail).toContain("Config \"include\" entry must contain an array.")
      expect(result.warnings).toEqual(warnings)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports unexpected stderr without guessing a config category", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-stderr-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "stderr-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'unexpected diagnostic warning\' >&2\necho \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    fs.writeFileSync(file, "{}")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBe("invalid-output")
      expect(result.warnings?.[0]?.message).toContain("stderr")
      expect(result.warnings?.[0]?.detail).toContain("unexpected diagnostic warning")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports malformed JSON as invalid output with a warning", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-malformed-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "malformed-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'{"generalDiagnostics": [\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    fs.writeFileSync(file, "{}")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBe("invalid-output")
      expect(result.text).toBe("")
      expect(result.warnings?.[0]?.source).toBe("python-probe")
      expect(result.warnings?.[0]?.message).toContain("malformed JSON")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("reports malformed JSON shapes as invalid output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-shape-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "shape-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'{"generalDiagnostics":"not-an-array"}\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    fs.writeFileSync(file, "{}")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBe("invalid-output")
      expect(result.warnings?.[0]?.message).toContain("invalid JSON output shape")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not report clean when pyright analyzed zero files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-zero-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "zero-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":0}}\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBe("not-analyzed")
      expect(result.text).toBe("")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("recovers from a stale production temp file when the plugin owns it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-stale-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "ok-pyright")
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    const stale = diagnosticTempPath(file)
    fs.writeFileSync(stale, "stale")
    fs.chmodSync(stale, 0o600)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: stale,
        ownedTempFile: true,
        pyrightPath: script
      })
      expect(result.skipped).toBeUndefined()
      expect(result.text).toBe("")
      expect(fs.existsSync(stale)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("falls back to the system temp dir when the notebook directory is read-only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-ro-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(os.tmpdir(), `ok-pyright-${process.pid}-${Date.now()}`)
    fs.writeFileSync(
      script,
      '#!/bin/sh\necho \'{"generalDiagnostics":[],"summary":{"filesAnalyzed":1}}\'\nexit 0\n',
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    const tempFile = diagnosticTempPath(file)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const originalMode = fs.statSync(dir).mode
    try {
      fs.chmodSync(dir, 0o555)
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: tempFile,
        ownedTempFile: true,
        pyrightPath: script
      })
      expect(result.skipped).toBeUndefined()
      expect(result.text).toBe("")
    } finally {
      fs.chmodSync(dir, originalMode)
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(script, { force: true })
    }
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("places diagnostics next to the real notebook for symlink aliases", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-alias-"))
    const aliasDir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-alias-link-"))
    const real = path.join(dir, "notebook.ipynb")
    const alias = path.join(aliasDir, "notebook.ipynb")
    fs.writeFileSync(real, "{}")
    fs.symlinkSync(real, alias)
    try {
      // The temp file lands next to the real notebook, which is the resolved
      // directory; on macOS the lexical temp dir spells it through a symlink.
      expect(path.dirname(diagnosticTempPath(alias))).toBe(fs.realpathSync.native(dir))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(aliasDir, { recursive: true, force: true })
    }
  })


  it("blanks leading IPython help prefixes", () => {
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source: "?df.head\n??df.tail" }] },
      { filePath: "/tmp/help-prefix.ipynb" }
    )
    const text = sanitizeNotebookText(document)
    expect(text.split("\n")[0]?.trim()).toBe("pass")
    expect(text.split("\n")[1]?.trim()).toBe("pass")
    expect(text.split("\n")[0]?.length).toBe("?df.head".length)
  })

  it("blanks IPython help suffixes while keeping positions", () => {
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source: "df.head?\nx = 1" }] },
      { filePath: "/tmp/help.ipynb" }
    )
    const text = sanitizeNotebookText(document)
    expect(text).toContain("pass")
    expect(text).toContain("x = 1")
    expect(text.split("\n")[0]?.length).toBe("df.head?".length)
  })

  it.skipIf(process.platform === "win32")("maps an incomplete-construct error at a cell boundary to the previous cell", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-boundary-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "code", source: "def f():" },
          { cell_type: "code", source: "x = 1" }
        ]
      },
      { filePath: file }
    )
    const script = makeFakePyright(dir, 1, 0, null)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.diagnostics).toHaveLength(1)
      expect(result.diagnostics[0]?.cellIndex).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not remap a real error in the next cell", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-negative-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "code", source: "if True:" },
          { cell_type: "code", source: "    x: int = \"bad\"" }
        ]
      },
      { filePath: file }
    )
    const script = makeFakePyright(dir, 1, 9)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.diagnostics[0]?.cellIndex).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not treat a bracket inside a string as an open construct", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-string-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "code", source: "s = \"(\"" },
          { cell_type: "code", source: "undefined_name" }
        ]
      },
      { filePath: file }
    )
    const script = makeFakePyright(dir, 1, 0)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.diagnostics[0]?.cellIndex).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not remap a semantic error after a comment ending in a colon", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-comment-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "code", source: "# TODO:" },
          { cell_type: "code", source: "undefined_name" }
        ]
      },
      { filePath: file }
    )
    const script = makeFakePyright(dir, 1, 0)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.diagnostics[0]?.cellIndex).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("handles comments around an incomplete construct at a cell boundary", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-comment-boundary-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "code", source: "def f():  # comment\n    # body" },
          { cell_type: "code", source: "x = 1" }
        ]
      },
      { filePath: file }
    )
    const script = makeFakePyright(dir, 2, 0, null)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.diagnostics[0]?.cellIndex).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("does not treat a comment-only colon as an open construct", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-comment-fp-"))
    const file = path.join(dir, "notebook.ipynb")
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "code", source: "# TODO:" },
          { cell_type: "code", source: ")" }
        ]
      },
      { filePath: file }
    )
    const script = makeFakePyright(dir, 1, 0, null)
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.diagnostics[0]?.cellIndex).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")("refuses to follow a symlink at the owned diagnostics temp path", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-temp-link-"))
    const file = path.join(dir, "notebook.ipynb")
    const victim = path.join(dir, "victim.py")
    const temp = diagnosticTempPath(file)
    fs.writeFileSync(victim, "keep")
    fs.symlinkSync(victim, temp)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: temp,
        ownedTempFile: true,
        pyrightPath: "definitely-not-pyright"
      })
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(victim, "utf8")).toBe("keep")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("keeps a real diagnostic on a line whose comment ends with a question mark", () => {
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          {
            cell_type: "code",
            source: 'x: int = "bad"  # why?'
          }
        ]
      },
      { filePath: "/tmp/comment-question.ipynb" }
    )
    expect(sanitizeNotebookText(document)).toContain('x: int = "bad"  # why?')
  })

  it("uses column-zero pass for non-Python cell magic bodies", () => {
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          {
            cell_type: "code",
            source: "%%bash\nfor i in 1 2; do\n  echo $i\ndone"
          }
        ]
      },
      { filePath: "/tmp/bash-magic.ipynb" }
    )
    const lines = sanitizeNotebookText(document).split("\n")
    expect(lines.every((line) => !line.startsWith(" "))).toBe(true)
    expect(lines.every((line) => line.trim() === "pass")).toBe(true)
  })

  it("leaves magic-like lines inside triple-quoted strings untouched", () => {
    const source = [
      's = """',
      "%not_a_magic",
      "!not_a_shell",
      "?not_help",
      '"""',
      "%real_magic"
    ].join("\n")
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source }] },
      { filePath: "/tmp/triple.ipynb" }
    )
    const lines = sanitizeNotebookText(document).split("\n")
    expect(lines.slice(1, 4)).toEqual(["%not_a_magic", "!not_a_shell", "?not_help"])
    expect(lines[5]?.trim()).toBe("pass")
  })

  it("preserves triple-quoted strings whose opening line ends in a question mark", () => {
    const source = [
      '"""What is this?',
      "%not_a_magic",
      '"""',
      "df.head?",
      "x = 1"
    ].join("\n")
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source }] },
      { filePath: "/tmp/triple-help.ipynb" }
    )
    const lines = sanitizeNotebookText(document).split("\n")
    expect(lines.slice(0, 3)).toEqual([
      '"""What is this?',
      "%not_a_magic",
      '"""'
    ])
    expect(lines[3]?.trim()).toBe("pass")
    expect(lines[4]).toBe("x = 1")
  })

  it("preserves single and double quoted strings continued with a backslash", () => {
    const source = [
      's = "hello\\',
      '%not_a_magic"',
      "%real_magic",
      "t = 'hello\\",
      "!not_a_shell'",
      "x = 1"
    ].join("\n")
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source }] },
      { filePath: "/tmp/string-continuation.ipynb" }
    )
    const lines = sanitizeNotebookText(document).split("\n")
    expect(lines[0]).toBe('s = "hello\\')
    expect(lines[1]).toBe('%not_a_magic"')
    expect(lines[2]?.trim()).toBe("pass")
    expect(lines[3]).toBe("t = 'hello\\")
    expect(lines[4]).toBe("!not_a_shell'")
    expect(lines[5]).toBe("x = 1")
  })

  it("does not rewrite a string literal that ends with a question mark", () => {
    const source = 'x = "why?"\ny = \'why??\''
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source }] },
      { filePath: "/tmp/string-question.ipynb" }
    )
    expect(sanitizeNotebookText(document)).toBe(source)
  })

  it("does not rewrite f-strings with reused quotes ending in a question mark", () => {
    const source = ['d = {"a?": 1}', 'x = f"{d["a?"]}"', "y = f'{d['a?']}'"].join("\n")
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source }] },
      { filePath: "/tmp/fstring.ipynb" }
    )
    expect(sanitizeNotebookText(document)).toBe(source)
  })

  it("preserves Python lines continued with a backslash before magic-like tokens", () => {
    const source = [
      "x = 10 \\",
      "% 3",
      "%real_magic",
      "y = 1 \\",
      "!= 2",
      "?help"
    ].join("\n")
    const document = buildNotebookVirtualDocument(
      { metadata: {}, cells: [{ cell_type: "code", source }] },
      { filePath: "/tmp/line-continuation.ipynb" }
    )
    const lines = sanitizeNotebookText(document).split("\n")
    expect(lines[0]).toBe("x = 10 \\")
    expect(lines[1]).toBe("% 3")
    expect(lines[2]?.trim()).toBe("pass")
    expect(lines[3]).toBe("y = 1 \\")
    expect(lines[4]).toBe("!= 2")
    expect(lines[5]?.trim()).toBe("pass")
  })

  it("does not sanitize non-Python notebook text", () => {
    const source = "%not_a_magic\nx <- 1"
    const document = buildNotebookVirtualDocument(
      {
        metadata: { language_info: { name: "r" } },
        cells: [{ cell_type: "code", source }]
      },
      { filePath: "/tmp/notebook.ipynb" }
    )
    expect(sanitizeNotebookText(document)).toBe(source)
  })

  it("skips markdown cells when sanitizing an included document", () => {
    const document = buildNotebookVirtualDocument(
      {
        metadata: {},
        cells: [
          { cell_type: "markdown", source: "%keep markdown" },
          { cell_type: "code", source: "x = 1" }
        ]
      },
      { filePath: "/tmp/markdown.ipynb", includeMarkdown: true }
    )
    expect(sanitizeNotebookText(document).split("\n")[0]).toBe("%keep markdown")
  })

})

describe("pyright file-level errors", () => {
  it.skipIf(process.platform === "win32" || !pythonUsable)("keeps the batch when a diagnostic has no range", async () => {
    // The fake pyright is a python script; skip where no interpreter is usable.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-norange-"))
    const file = path.join(dir, "notebook.ipynb")
    const script = path.join(dir, "norange-pyright")
    // A real pyright exits 1 when it reports errors, and omits `range` for a
    // file-level report such as "Code is too complex to analyze".
    const python = requirePythonExecutable()
    fs.writeFileSync(
      script,
      `#!/bin/sh
exec ${JSON.stringify(python)} -c 'import json,sys
target = sys.argv[2]
print(json.dumps({
  "version": "1.1.0",
  "generalDiagnostics": [
    {"file": target, "severity": "error", "message": "Code is too complex to analyze"},
    {"file": target, "severity": "error", "message": "real problem",
     "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 4}}}
  ],
  "summary": {"filesAnalyzed": 1, "errorCount": 2, "warningCount": 0}
}))' "$@"
exit 1
`,
      "utf8"
    )
    fs.chmodSync(script, 0o755)
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: script
      })
      expect(result.skipped).toBeUndefined()
      const messages = result.diagnostics.map((diagnostic) => diagnostic.message)
      expect(messages).toContain("Code is too complex to analyze")
      expect(messages).toContain("real problem")
      expect(
        result.diagnostics.some((diagnostic) => diagnostic.fileLevel === true)
      ).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("does not delete a caller temp file created concurrently before exclusive write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-race-"))
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, "{}")
    const temp = path.join(dir, "caller-owned.py")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    let created = false
    setBeforeRenameHook((target) => {
      if (!created && path.resolve(target) === path.resolve(temp)) {
        created = true
        fs.writeFileSync(temp, "external writer")
      }
    })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        tempFilePath: temp,
        ownedTempFile: false,
        pyrightPath: "definitely-not-a-pyright-binary"
      })
      expect(result.skipped).toBe("temp-unwritable")
      expect(fs.readFileSync(temp, "utf8")).toBe("external writer")
    } finally {
      setBeforeRenameHook(undefined)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("uses consistent temp names for relative and absolute missing paths", () => {
    const relative = "missing-relative-notebook.ipynb"
    const absolute = path.resolve(relative)
    expect(path.basename(diagnosticTempPath(relative))).toBe(
      path.basename(diagnosticTempPath(absolute))
    )
    expect(path.basename(diagnosticTempPath(relative))).toBe(
      path.basename(diagnosticFallbackTempPath(absolute))
    )
  })

  it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))("checks cancellation after the fallback permission and skips the fallback write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-cancel-fallback-"))
    const fallback = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-cancel-fallback-tmp-"))
    const previousTmp = process.env.TMPDIR
    process.env.TMPDIR = fallback
    const file = path.join(dir, "notebook.ipynb")
    fs.writeFileSync(file, "{}")
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    const controller = new AbortController()
    const permissionCalls: number[] = []
    const hookTargets: string[] = []
    setBeforeRenameHook((target) => {
      hookTargets.push(target)
    })
    const originalMode = fs.statSync(dir).mode
    try {
      fs.chmodSync(dir, 0o555)
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        displayPath: "notebook.ipynb",
        pyrightPath: "definitely-not-pyright",
        signal: controller.signal,
        confineRoot: path.dirname(dir),
        requestFallbackPermission: async () => {
          permissionCalls.push(Date.now())
          controller.abort()
        }
      })
      expect(permissionCalls).toHaveLength(1)
      expect(result.skipped).toBe("aborted")
      expect(hookTargets).toEqual([])
      expect(fs.readdirSync(fallback)).toEqual([])
    } finally {
      setBeforeRenameHook(undefined)
      fs.chmodSync(dir, originalMode)
      if (previousTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmp
      fs.rmSync(fallback, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("warns when a configured absolute pyright path is missing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-diag-abs-missing-"))
    const file = path.join(dir, "notebook.ipynb")
    const missing = path.join(dir, "missing-pyright")
    const sink = makeWarningSink()
    const document = buildNotebookVirtualDocument(notebook, { filePath: file })
    try {
      const result = await diagnoseNotebook({
        filePath: file,
        document,
        pyrightPath: missing,
        warningSink: sink
      })
      expect(result.skipped).toBe("pyright-not-found")
      const warnings = sink.drain()
      expect(warnings.some((warning) => warning.source === "python-probe")).toBe(true)
      expect(warnings.some((warning) => (warning.detail ?? "").includes("missing-pyright"))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

})
