import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { fromMarkdown } from "mdast-util-from-markdown"
import { expandMarkdownAttachments } from "../../src/format/attachments.js"

interface SpecExample {
  readonly markdown: string
  readonly example: number
  readonly section: string
}

const examples = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "..", "fixtures", "commonmark-spec.json"),
    "utf8"
  )
) as SpecExample[]

const probe = "![probe](attachment:probe.png)"

const containsProbe = (source: string): boolean => {
  let found = false
  const visit = (node: {
    type?: string
    url?: string
    children?: ReadonlyArray<unknown>
  }): void => {
    if (node.type === "image" && node.url === "attachment:probe.png") {
      found = true
    }
    for (const child of node.children ?? []) visit(child as never)
  }
  visit(fromMarkdown(source) as never)
  return found
}

describe("CommonMark 0.31.2 spec corpus", () => {
  it("expands a trailing attachment exactly when the parser sees it", () => {
    expect(examples).toHaveLength(652)
    for (const example of examples) {
      const source = `${example.markdown}\n\n${probe}\n`
      const expected = containsProbe(source)
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        if (name === "probe.png") calls += 1
        return name === "probe.png" ? "resolved:probe.png" : undefined
      })
      expect(calls, `example ${example.example}: ${example.section}`).toBe(
        expected ? 1 : 0
      )
      expect(rendered.includes("resolved:probe.png")).toBe(expected)
    }
  })

  it("keeps an attachment in an inline code span inert", () => {
    for (const example of examples) {
      const source = `${example.markdown}\n\n\`${probe}\`\n`
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        if (name === "probe.png") calls += 1
        return name === "probe.png" ? "resolved:probe.png" : undefined
      })
      expect(calls, `example ${example.example}: ${example.section}`).toBe(0)
      expect(rendered.includes("resolved:probe.png")).toBe(false)
    }
  })
})
