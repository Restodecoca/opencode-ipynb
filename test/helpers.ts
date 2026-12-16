import { describe } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/**
 * True when both paths denote the same physical file or directory.
 *
 * macOS spells the temp dir through a symlink (/tmp -> /private/tmp) and
 * Windows through 8.3 short names (RUNNER~1), so the implementation's resolved
 * paths and a test's lexical paths are two spellings of one inode. Spy hooks
 * and assertions must compare what a path denotes, not how it is spelled.
 */
export const samePhysicalPath = (a: string, b: string): boolean => {
  try {
    const left = fs.statSync(a)
    const right = fs.statSync(b)
    return left.ino === right.ino && left.dev === right.dev
  } catch {
    return false
  }
}

const isExecutableFile = (file: string): boolean => {
  try {
    if (!fs.statSync(file).isFile()) return false
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

const resolvePythonCandidate = (candidate: string): string | null => {
  if (candidate.length === 0) return null
  if (path.isAbsolute(candidate)) return candidate
  if (/[\\/]/.test(candidate)) return null
  const direct = Bun.which(candidate)
  if (direct !== null) return direct
  if (process.platform === "win32" && !/\.[a-z0-9]+$/i.test(candidate)) {
    for (const suffix of [".exe", ".cmd", ".bat"]) {
      const found = Bun.which(`${candidate}${suffix}`)
      if (found !== null) return found
    }
  }
  return null
}

export const resolvePythonExecutable = (): string | undefined => {
  const env = process.env.OPENCODE_IPYNB_PYTHON
  const candidates: string[] = []
  if (env !== undefined && env.trim().length > 0) candidates.push(env.trim())
  candidates.push("python", "python3")
  for (const candidate of candidates) {
    const resolved = resolvePythonCandidate(candidate)
    if (resolved !== null && isExecutableFile(resolved)) return resolved
  }
  return undefined
}

export const pythonHas = (module: string): boolean => {
  const python = resolvePythonExecutable()
  if (python === undefined) return false
  const code = `import sys, importlib.util; sys.exit(0 if importlib.util.find_spec("${module}") else 1)`
  const r = spawnSync(python, ["-c", code], { encoding: "utf8" })
  return r.status === 0
}

const probeMkfifo = (): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-mkfifo-probe-"))
  const fifo = path.join(dir, "probe.fifo")
  try {
    const result = spawnSync("mkfifo", [fifo], { encoding: "utf8" })
    if (result.status !== 0) return false
    return fs.lstatSync(fifo).isFIFO()
  } catch {
    return false
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export const mkfifoAvailable = probeMkfifo()

const probeSymlink = (): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-symlink-probe-"))
  const target = path.join(dir, "target.txt")
  const link = path.join(dir, "link.txt")
  try {
    fs.writeFileSync(target, "probe")
    fs.symlinkSync(target, link, "file")
    return fs.lstatSync(link).isSymbolicLink()
  } catch {
    return false
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export const symlinkAvailable = probeSymlink()

export const realHelperAvailable = (): boolean =>
  pythonHas("nbformat") && pythonHas("nbclient") && pythonHas("ipykernel")

export const realHelperEnabled = (): boolean => {
  if (process.env.SKIP_REAL_HELPER === "1") return false
  return realHelperAvailable()
}

export const cpuMsSince = (start: ReturnType<typeof process.cpuUsage>): number => {
  const used = process.cpuUsage(start)
  return (used.user + used.system) / 1000
}

export const describeIf = (cond: boolean, name: string, fn: () => void): void => {
  if (cond) describe(name, fn)
  else describe.skip(name, fn)
}
