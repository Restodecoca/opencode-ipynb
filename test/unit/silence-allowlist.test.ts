import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"

const srcRoot = path.join(import.meta.dir, "..", "..", "src")

const silentCatch =
  /\.catch\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|undefined|false|null|\[\]|""|[A-Za-z_$][\w$]*)\s*\)|\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g

const handledCatch: ReadonlyArray<RegExp> = [
  /\bthrow\b/,
  /\breject\w*\s*\(/,
  /\brethrowPermissionDenied\b/,
  /\bnotify\b/,
  /\bwarningFrom\b/,
  /\.add\s*\(/,
  /\brecord\s*\(/,
  /\breport\w*\s*\(/,
  /\breport_?warning\b/,
  /\bunavailable\b/,
  /\berrorToMessage\b/,
  /\berror\s*:\s*true\b/,
  /\breturn\s*\{[^}]*\b(?:reason|skipped|kind|error|ok)\s*:/s,
  /\breturn\s+yield\*\s+new\s+\w*Error\b/,
  /\bavailable\s*:\s*false\b/,
  /\berror\s*\(/
]

const skipString = (text: string, index: number): number => {
  const quote = text[index]!
  let cursor = index + 1
  while (cursor < text.length) {
    if (text[cursor] === "\\") {
      cursor += 2
      continue
    }
    if (text[cursor] === quote) return cursor + 1
    cursor += 1
  }
  return cursor
}

const matchingBrace = (text: string, open: number): number => {
  let depth = 1
  let cursor = open + 1
  while (cursor < text.length && depth > 0) {
    const char = text[cursor]!
    if (char === '"' || char === "'" || char === "`") {
      cursor = skipString(text, cursor)
      continue
    }
    if (char === "/" && text[cursor + 1] === "/") {
      const newline = text.indexOf("\n", cursor)
      cursor = newline < 0 ? text.length : newline + 1
      continue
    }
    if (char === "/" && text[cursor + 1] === "*") {
      const close = text.indexOf("*/", cursor + 2)
      cursor = close < 0 ? text.length : close + 2
      continue
    }
    if (char === "{") depth += 1
    else if (char === "}") depth -= 1
    cursor += 1
  }
  return cursor
}

const matchingParen = (text: string, open: number): number => {
  let depth = 1
  let cursor = open + 1
  while (cursor < text.length && depth > 0) {
    const char = text[cursor]!
    if (char === '"' || char === "'" || char === "`") {
      cursor = skipString(text, cursor)
      continue
    }
    if (char === "/" && text[cursor + 1] === "/") {
      const newline = text.indexOf("\n", cursor)
      cursor = newline < 0 ? text.length : newline + 1
      continue
    }
    if (char === "/" && text[cursor + 1] === "*") {
      const close = text.indexOf("*/", cursor + 2)
      cursor = close < 0 ? text.length : close + 2
      continue
    }
    if (char === "(") depth += 1
    else if (char === ")") depth -= 1
    cursor += 1
  }
  return cursor
}

export const swallowingCatches = (content: string): ReadonlyArray<string> => {
  const offenders: string[] = []
  let index = 0
  while (index < content.length) {
    const char = content[index]!
    if (char === '"' || char === "'" || char === "`") {
      index = skipString(content, index)
      continue
    }
    if (char === "/" && content[index + 1] === "/") {
      const newline = content.indexOf("\n", index)
      index = newline < 0 ? content.length : newline + 1
      continue
    }
    if (char === "/" && content[index + 1] === "*") {
      const close = content.indexOf("*/", index + 2)
      index = close < 0 ? content.length : close + 2
      continue
    }
    if (content.startsWith(".catch", index)) {
      let cursor = index + 6
      while (/\s/.test(content[cursor] ?? "")) cursor += 1
      if (content[cursor] === "(") {
        const end = matchingParen(content, cursor)
        const body = content.slice(cursor + 1, end - 1)
        if (!handledCatch.some((pattern) => pattern.test(body))) {
          offenders.push(body.replace(/\s+/g, " ").trim())
        }
        index = end
        continue
      }
    }
    if (
      content.startsWith("catch", index) &&
      !/[\w$]/.test(content[index - 1] ?? "") &&
      !/[\w$]/.test(content[index + 5] ?? "")
    ) {
      let cursor = index + 5
      while (/\s/.test(content[cursor] ?? "")) cursor += 1
      if (content[cursor] === "(") {
        let depth = 1
        cursor += 1
        while (cursor < content.length && depth > 0) {
          if (content[cursor] === "(") depth += 1
          else if (content[cursor] === ")") depth -= 1
          cursor += 1
        }
        while (/\s/.test(content[cursor] ?? "")) cursor += 1
      }
      if (content[cursor] === "{") {
        const end = matchingBrace(content, cursor)
        const body = content.slice(cursor + 1, end - 1)
        if (!handledCatch.some((pattern) => pattern.test(body))) {
          offenders.push(body.replace(/\s+/g, " ").trim())
        }
        index = end
        continue
      }
    }
    index += 1
  }
  return offenders
}

const listFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return listFiles(full)
    return entry.name.endsWith(".ts") ? [full] : []
  })

const normalize = (match: string): string => match.replace(/\s+/g, " ").trim()

describe("silent failure allowlist", () => {
  it("detects non-empty switch fallbacks and skipped error results in catches", () => {
    expect(swallowingCatches("try { x() } catch { return fallback }")).toEqual(["return fallback"])
    expect(swallowingCatches("try { x() } catch { continue }")).toEqual(["continue"])
    expect(swallowingCatches("try { x() } catch (error) { throw error }")).toEqual([])
    expect(swallowingCatches("try { x() } catch (error) { sink?.add(warningFrom('a', error)) }")).toEqual([])
    expect(swallowingCatches("promise.catch(() => fallback)")).toEqual(["() => fallback"])
    expect(swallowingCatches("promise.catch((error) => { throw error })")).toEqual([])
  })

  it("keeps every swallowed failure either reported or on the allowlist", () => {
    const allowlist = new Map<string, number>()
    const remaining = new Map(allowlist)
    const offenders: string[] = []
    for (const file of listFiles(srcRoot)) {
      const rel = path.relative(srcRoot, file).split(path.sep).join("/")
      const content = fs.readFileSync(file, "utf8")
      for (const match of content.matchAll(silentCatch)) {
        const key = `${rel}|${normalize(match[0])}`
        const left = remaining.get(key)
        if (left === undefined) {
          offenders.push(`unlisted silent failure at ${rel} near offset ${match.index ?? 0}: ${normalize(match[0])}`)
          continue
        }
        if (left === 1) remaining.delete(key)
        else remaining.set(key, left - 1)
      }
      for (const body of swallowingCatches(content)) {
        offenders.push(`unreported catch body in ${rel}: ${body}`)
      }
    }
    for (const key of remaining.keys()) {
      offenders.push(`stale allowlist entry: ${key}`)
    }
    expect(offenders).toEqual([])
  })
})
