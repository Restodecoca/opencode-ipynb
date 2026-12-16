import { describe, expect, it } from "bun:test"
import { boundedSource } from "../../src/format/attachments/bound.js"
import { expandMarkdownAttachments } from "../../src/format/attachments/index.js"
import { cpuMsSince } from "../helpers.js"

const resolve = (name: string): string => `resolved:${name}`

const largeText = (char: string, count = 160_000): string => char.repeat(count)

const filler = (): string => largeText("a", 299_970)

const expandWithCalls = (
  source: string
): { readonly rendered: string; readonly calls: ReadonlyArray<string> } => {
  const calls: string[] = []
  const rendered = expandMarkdownAttachments(source, (name) => {
    calls.push(name)
    return resolve(name)
  })
  return { rendered, calls }
}

describe("large Markdown cell attachment expansion", () => {
  it("expands a single paragraph over the original 300,000-character limit", () => {
    const source = `${largeText("a", 320_000)} ![x](attachment:x.png)`
    expect(source.length).toBeGreaterThan(300_000)
    const { rendered, calls } = expandWithCalls(source)
    expect(calls).toEqual(["x.png"])
    expect(rendered.endsWith("![x](resolved:x.png)")).toBe(true)
  })

  it("expands a cell over the original 10,000-line limit", () => {
    const source = "paragraph\n\n".repeat(5_001) + "![x](attachment:x.png)"
    expect(source.split(/\r\n|\r|\n/).length).toBeGreaterThan(10_000)
    const { rendered, calls } = expandWithCalls(source)
    expect(calls).toEqual(["x.png"])
    expect(rendered.endsWith("![x](resolved:x.png)")).toBe(true)
  })

  it("resolves reference definitions across a large cell once in source order", () => {
    const source =
      `![early][LaTe] ![collapsed][] ![shortcut]\n\n${largeText("a")}\n\n${largeText("b")}\n\n` +
      `[late]: attachment:late.png\n[collapsed]: attachment:collapsed.png\n[shortcut]: attachment:shortcut.png`
    expect(source.length).toBeGreaterThan(300_000)
    const { rendered, calls } = expandWithCalls(source)
    expect(calls).toEqual(["late.png", "collapsed.png", "shortcut.png"])
    expect(rendered).toContain("![early][LaTe] ![collapsed][] ![shortcut]")
    expect(rendered).toContain("[late]: resolved:late.png")
    expect(rendered).toContain("[collapsed]: resolved:collapsed.png")
    expect(rendered).toContain("[shortcut]: resolved:shortcut.png")
  })

  it("preserves BOM and CRLF/CR offsets in large cells", () => {
    for (const newline of ["\r\n", "\r"]) {
      const source =
        `\uFEFF![inline](attachment:inline.png)${newline}${newline}` +
        `${largeText("a", 150_000)}${newline}${newline}` +
        `[r]: attachment:ref.png${newline}${newline}![ref][r]${newline}${newline}` +
        `<img src="attachment:html.png">${newline}${newline}${largeText("b", 150_000)}`
      expect(source.length).toBeGreaterThan(300_000)
      const expected = source
        .replace("![inline](attachment:inline.png)", "![inline](resolved:inline.png)")
        .replace("[r]: attachment:ref.png", "[r]: resolved:ref.png")
        .replace('src="attachment:html.png"', 'src="resolved:html.png"')
      expect(expandMarkdownAttachments(source, resolve)).toBe(expected)
    }
  })

  it("matches CommonMark behavior for complex constructs in large cells", () => {
    const snippets = [
      "<div>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n",
      "<span>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n",
      "- item\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "-\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "- # heading\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- -\npara\n  ```\n\n![x](attachment:x.png)\n",
      "-     item\ntext\n   ~~~\n\n![a](attachment:a.png)\n",
      "- ```\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <div>\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <!DOCTYPE\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <!--\npara\n  ```\n\n![x](attachment:x.png)\n",
      "<x a b>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n",
      '<x a="v" c d>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n',
      "<x a=b/ >\n~~~\n\n![x](attachment:x.png)\n",
      "<x a=/>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n",
      "<div/ >\n   ```\n\n![x](attachment:x.png)\n",
      "<div/x>\n   ```\n\n![x](attachment:x.png)\n",
      "+\n\n   ```\n\n![x](attachment:x.png)\n",
      "* \n\n  ```\n\n![x](attachment:x.png)\n",
      "- \n\n  ```\n\n![x](attachment:x.png)\n",
      "2.\n\n   ~~~\n\n![x](attachment:x.png)\n",
      "- item\n<x a=\"b\">\n```\n\n![z](attachment:z.png)\n",
      "> quote\n</script>\n  ```\n\n![x](attachment:x.png)\n",
      "> quote\n2. item\n   ```\n````\n\n![x](attachment:x.png)\n",
      "1. item\n\n  x\n   ```\n\n![x](attachment:x.png)\n",
      "heading\n===\n<x a=\"b\">\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n",
      ">\n<x>\n  ```md\n\n````\n\n![x](attachment:x.png)\n",
      "> ```\n  <span>\n  ```md\n\n  ```\n\n![x](attachment:x.png)\n",
      "+ item\n  > quote\n</x>\n~~~\n\n![z](attachment:z.png)\n",
      "   - item\n    x\n<x a=\"b\">\n  ~~~\n\n![z](attachment:z.png)\n",
      "+ item\n  <div>\n\tx\n<x a=\"b\">\n\n   ~~~\n\n![x](attachment:x.png)\n",
      "[r]: attachment:r.png\n</x>\n  - item\n</script>\n<x a b>\n   ~~~\n\n   ~~~\n\n![x](attachment:x.png)\n",
      "-\t  item\npara\n  ```\n\n![z](attachment:z.png)\n",
      "-\t   item\npara\n  ```\n\n![z](attachment:z.png)\n",
      "-\t\titem\npara\n  ```\n\n![z](attachment:z.png)\n",
      "-\t    item\npara\n  ```\n\n![z](attachment:z.png)\n",
      "<div>\n~~~\n\n![real](attachment:real.png)\n",
      "<span>\n~~~\n\n![real](attachment:real.png)\n"
    ]
    for (const snippet of snippets) {
      const small = expandWithCalls(snippet)
      const large = expandWithCalls(`${filler()}\n\n${snippet}`)
      expect(large.calls, JSON.stringify(snippet)).toEqual(small.calls)
      expect(large.rendered, JSON.stringify(snippet)).toBe(
        `${filler()}\n\n${small.rendered}`
      )
    }
  })

  it("threads raw-text suppression across large cells", () => {
    const suppressed = `${largeText("a")}\n\na <script>\n\n${largeText("b")}\n\n![x](attachment:x.png)`
    expect(suppressed.length).toBeGreaterThan(300_000)
    let calls = 0
    const rendered = expandMarkdownAttachments(suppressed, (name) => {
      calls += 1
      return resolve(name)
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(suppressed)
    const reopened = `${largeText("a")}\n\na <script>\n\n${largeText("b")}\n\n![x](attachment:x.png)\n\n</script>\n\n${largeText("c")}\n\n![y](attachment:y.png)`
    expect(reopened.length).toBeGreaterThan(300_000)
    const reopenedCalls: string[] = []
    const renderedReopened = expandMarkdownAttachments(reopened, (name) => {
      reopenedCalls.push(name)
      return resolve(name)
    })
    expect(reopenedCalls).toEqual(["y.png"])
    expect(renderedReopened).not.toContain("resolved:x.png")
    expect(renderedReopened).toContain("![y](resolved:y.png)")
  })

  it("fails closed and fast for pathological structural budgets and global limits", () => {
    const cases = [
      "![".repeat(200_000) + " ![x](attachment:x.png)",
      `${"*".repeat(20_000)}\n\n${largeText("a")}\n\n${largeText("b")}`,
      `${("- ".repeat(65) + "x\n").repeat(300)}\n${largeText("a")}\n\n${largeText("b")}`,
      "<a".repeat(500_000),
      "a".repeat(2_000_001),
      "\n".repeat(50_001),
      "- ".repeat(32_000) + "![x](attachment:x.png)"
    ]
    for (const source of cases) {
      let calls = 0
      const started = process.cpuUsage()
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls += 1
        return resolve(name)
      })
      expect(rendered).toBe(source)
      expect(calls).toBe(0)
      expect(cpuMsSince(started)).toBeLessThan(2_000)
    }
  })
  it("enforces large-cell character, line, and angle bounds exactly without rejecting small HTML cells", () => {
    expect(boundedSource("a".repeat(2_000_000))).toBeDefined()
    expect(boundedSource("a".repeat(2_000_001))).toBeUndefined()
    expect(boundedSource(`${"a\n".repeat(49_999)}a`)).toBeDefined()
    expect(boundedSource(`${"a\n".repeat(50_000)}a`)).toBeUndefined()
    const acceptedAngles = `${largeText("a", 299_970)}${"<b>x</b>".repeat(8_192)}`
    expect(boundedSource(acceptedAngles)).toBeDefined()
    const rejectedAngles = `${largeText("a", 299_970)}${"<b>x</b>".repeat(8_193)}`
    expect(boundedSource(rejectedAngles)).toBeUndefined()
    const smallHtml = `${"<b>x</b>".repeat(8_193)}\n\n![x](attachment:x.png)`
    expect(smallHtml.length).toBeLessThan(300_000)
    const { rendered, calls } = expandWithCalls(smallHtml)
    expect(calls).toEqual(["x.png"])
    expect(rendered).toContain("![x](resolved:x.png)")
  })
})
