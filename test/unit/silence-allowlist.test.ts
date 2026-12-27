import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import ts from "typescript"

const srcRoot = path.join(import.meta.dir, "..", "..", "src")

const handledPatterns: ReadonlyArray<RegExp> = [
  /\bthrow\b/,
  /\breject\w*\s*\(/,
  /\brethrowPermissionDenied\b/,
  /\bnotify\b/,
  /\bwarningFrom\b/,
  /\.add\s*\(/,
  /\brecord\s*\(/,
  /\breport\w*\s*\(/,
  /\bunavailable\b/,
  /\berrorToMessage\b/,
  /\bsetError\s*\(\s*errorText\s*\(/,
  /\berror\s*:\s*true\b/,
  /\breturn\s*\{[^}]*\b(?:reason|skipped|kind|error)\s*:/s,
  /\breturn\s+yield\*\s+new\s+\w*Error\b/,
  /\bavailable\s*:\s*false\b/,
  /\.error\s*\(/,
  /\boptions\s*,\s*\.\.\./
]

const isHandled = (body: string): boolean =>
  handledPatterns.some((pattern) => pattern.test(body))

export const swallowingCatches = (
  content: string,
  fileName = "source.ts"
): ReadonlyArray<string> => {
  const sourceFile = ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    true
  )
  const offenders: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node)) {
      const body = node.block.getText(sourceFile).slice(1, -1)
      if (!isHandled(body)) {
        offenders.push(body.replace(/\s+/g, " ").trim())
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "catch"
    ) {
      const arg = node.arguments[0]
      if (arg !== undefined) {
        const body = arg.getText(sourceFile)
        if (!isHandled(body)) offenders.push(body.replace(/\s+/g, " ").trim())
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return offenders
}

const listFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return listFiles(full)
    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [full] : []
  })

describe("silent failure allowlist", () => {
  it("detects non-empty fallback catches, silent promise chains, and regex literals", () => {
    expect(swallowingCatches("try { x() } catch { return fallback }")).toEqual(["return fallback"])
    expect(swallowingCatches("try { x() } catch { continue }")).toEqual(["continue"])
    expect(swallowingCatches("promise.catch(() => fallback)")).toEqual(["() => fallback"])
    expect(swallowingCatches('const re = /["a-z]/; try { x() } catch { return fallback }')).toEqual(["return fallback"])
    expect(swallowingCatches("try { x() } catch (error) { throw error }")).toEqual([])
    expect(swallowingCatches("try { x() } catch (error) { sink?.add(warningFrom('a', error)) }")).toEqual([])
    expect(
      swallowingCatches("try { x() } catch (outer) { sink?.add(warningFrom('a', outer)); try { y() } catch { continue } }")
    ).toEqual(["continue"])
    expect(
      swallowingCatches(
        "const A = () => <text>a > b</text>; try { f() } catch { return 1 }",
        "source.tsx"
      )
    ).toEqual(["return 1"])
  })

  it("keeps every swallowed failure either reported or on the allowlist", () => {
    const allowlist = new Map<string, number>()
    const remaining = new Map(allowlist)
    const offenders: string[] = []
    for (const file of listFiles(srcRoot)) {
      const rel = path.relative(srcRoot, file).split(path.sep).join("/")
      const content = fs.readFileSync(file, "utf8")
      for (const body of swallowingCatches(content, file)) {
        const key = `${rel}|${body}`
        const left = remaining.get(key)
        if (left === undefined) {
          offenders.push(`unreported catch body in ${rel}: ${body}`)
          continue
        }
        if (left === 1) remaining.delete(key)
        else remaining.set(key, left - 1)
      }
    }
    for (const key of remaining.keys()) {
      offenders.push(`stale allowlist entry: ${key}`)
    }
    expect(offenders).toEqual([])
  })
})
