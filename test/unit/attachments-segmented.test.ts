import { describe, expect, it } from "bun:test"
import { expandMarkdownAttachments } from "../../src/format/attachments.js"
import { segmentAttachmentSource } from "../../src/format/attachments-segment.js"
import { cpuMsSince } from "../helpers.js"

const resolve = (name: string): string => `resolved:${name}`

const largeText = (char: string, count = 160_000): string => char.repeat(count)

const expectExpanded = (
  source: string,
  expected: ReadonlyArray<string>,
  calls?: string[]
): string => {
  const rendered = expandMarkdownAttachments(source, (name) => {
    calls?.push(name)
    return resolve(name)
  })
  for (const name of expected) {
    expect(rendered).toContain(`resolved:${name}`)
  }
  expect(rendered).not.toContain("attachment:")
  return rendered
}

describe("segmented Markdown attachment expansion", () => {
  it("expands a cell over 300,000 characters through two segments", () => {
    const source = `${largeText("a")}\n\n${largeText("b")}\n\n![x](attachment:x.png)`
    expect(source.length).toBeGreaterThan(300_000)
    const segments = segmentAttachmentSource(source)
    expect(segments?.length).toBe(2)
    const started = process.cpuUsage()
    const rendered = expectExpanded(source, ["x.png"])
    expect(rendered).toContain("![x](resolved:x.png)")
    expect(cpuMsSince(started)).toBeLessThan(5_000)
  })

  it("expands an attachment in a cell over 10,000 lines split into paragraphs", () => {
    const source = "paragraph\n\n".repeat(5_001) + "![x](attachment:x.png)"
    expect(source.split(/\r\n|\r|\n/).length).toBeGreaterThan(10_000)
    const segments = segmentAttachmentSource(source)
    expect(segments?.length).toBe(2)
    const started = process.cpuUsage()
    const rendered = expectExpanded(source, ["x.png"])
    expect(rendered.endsWith("![x](resolved:x.png)")).toBe(true)
    expect(cpuMsSince(started)).toBeLessThan(5_000)
  })

  it("resolves an earlier reference to a definition in a later segment", () => {
    const source =
      `![early][LaTe] ![collapsed][] ![shortcut]\n\n${largeText("a")}\n\n${largeText("b")}\n\n` +
      `[late]: attachment:late.png\n[collapsed]: attachment:collapsed.png\n[shortcut]: attachment:shortcut.png`
    expect(source.length).toBeGreaterThan(300_000)
    const calls: string[] = []
    const rendered = expectExpanded(
      source,
      ["late.png", "collapsed.png", "shortcut.png"],
      calls
    )
    expect(calls).toEqual(["late.png", "collapsed.png", "shortcut.png"])
    expect(rendered).toContain("![early][LaTe] ![collapsed][] ![shortcut]")
    expect(rendered).toContain("[late]: resolved:late.png")
    expect(rendered).toContain("[collapsed]: resolved:collapsed.png")
    expect(rendered).toContain("[shortcut]: resolved:shortcut.png")
  })

  it("resolves a later reference to a definition in an earlier segment once", () => {
    const source = `[shared]: attachment:shared.png\n\n${largeText("a")}\n\n${largeText("b")}\n\n![one][shared] ![two][shared]`
    expect(source.length).toBeGreaterThan(300_000)
    const calls: string[] = []
    const rendered = expectExpanded(source, ["shared.png"], calls)
    expect(calls).toEqual(["shared.png"])
    expect(rendered).toContain("[shared]: resolved:shared.png")
    expect(rendered.match(/resolved:shared\.png/g) ?? []).toHaveLength(1)
    expect(rendered).toContain("![one][shared] ![two][shared]")
  })

  it("rewrites a shared definition once when references span segments", () => {
    const source =
      `![first][shared]\n\n${largeText("a")}\n\n![middle][shared]\n\n` +
      `[shared]: attachment:shared.png\n\n${largeText("b")}\n\n![last][shared]`
    expect(source.length).toBeGreaterThan(300_000)
    const calls: string[] = []
    const rendered = expectExpanded(source, ["shared.png"], calls)
    expect(calls).toEqual(["shared.png"])
    expect(rendered.match(/resolved:shared\.png/g) ?? []).toHaveLength(1)
    expect(rendered).toContain("![first][shared]")
    expect(rendered).toContain("![middle][shared]")
    expect(rendered).toContain("![last][shared]")
  })

  it("keeps a top-level fence spanning a blank line inert while expanding a later image", () => {
    const inert = `\`\`\`md\n\n![code](attachment:code.png)\n${largeText("x")}\n\`\`\``
    const source = `${largeText("a", 150_000)}\n\n${inert}\n\n![real](attachment:real.png)\n\n${largeText("b", 150_000)}`
    expect(source.length).toBeGreaterThan(300_000)
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return resolve(name)
    })
    expect(calls).toEqual(["real.png"])
    expect(rendered).toContain("![code](attachment:code.png)")
    expect(rendered).toContain("![real](resolved:real.png)")
    expect(segmentAttachmentSource(source)?.every((segment) => segment.start !== source.indexOf("![code]"))).toBe(true)
  })

  it("keeps HTML comment and script blocks spanning blank lines inert", () => {
    const comment = `<!--\n\n![comment](attachment:comment.png)\n${largeText("y")}\n-->`
    const script = `<script>\n\n![script](attachment:script.png)\n${largeText("z")}\n</script>`
    const source =
      `${largeText("a", 150_000)}\n\n${comment}\n\n${script}\n\n` +
      `![real](attachment:real.png)\n\n${largeText("b", 150_000)}`
    expect(source.length).toBeGreaterThan(600_000)
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return resolve(name)
    })
    expect(calls).toEqual(["real.png"])
    expect(rendered).toContain("![comment](attachment:comment.png)")
    expect(rendered).toContain("![script](attachment:script.png)")
    expect(rendered).toContain("![real](resolved:real.png)")
  })

  it("handles HTML blocks of types 1-5 and raw elements across blank lines", () => {
    const blocks = [
      `<pre>\n\n![pre](attachment:pre.png)\n${largeText("p")}\n</pre>`,
      `<?php\n\n![question](attachment:question.png)\n${largeText("q")}\n?>`,
      `<!DOCTYPE x\n\n![declaration](attachment:declaration.png)\n${largeText("d")}\n>`,
      `<![CDATA[\n\n![cdata](attachment:cdata.png)\n${largeText("c")}\n]]>`
    ]
    for (const block of blocks) {
      const source = `${largeText("a", 150_000)}\n\n${block}\n\n![real](attachment:real.png)\n\n${largeText("b", 150_000)}`
      const segments = segmentAttachmentSource(source)
      expect(segments).toBeDefined()
      const inertTag = /!\[[a-z]+\]\(attachment:([a-z]+)\.png\)/.exec(block)?.[1]
      expect(inertTag).toBeDefined()
      if (inertTag !== undefined) {
        const inertOffset = source.indexOf(`![${inertTag}]`)
        expect(segments?.some((segment) => segment.start === inertOffset)).toBe(false)
      }
      const calls: string[] = []
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls.push(name)
        return resolve(name)
      })
      expect(calls).toEqual(["real.png"])
      expect(rendered).toContain("![real](resolved:real.png)")
    }
  })

  it("does not split list or blockquote continuations across blank lines", () => {
    const source =
      `- item\n\n    ![list](attachment:list.png)\n\n` +
      `> quote\n>\n> ![quote](attachment:quote.png)\n\n` +
      `${largeText("a")}\n\n${largeText("b")}`
    expect(source.length).toBeGreaterThan(300_000)
    const calls: string[] = []
    const rendered = expectExpanded(source, ["list.png", "quote.png"], calls)
    expect(calls).toEqual(["list.png", "quote.png"])
    expect(rendered).toContain("![list](resolved:list.png)")
    expect(rendered).toContain("![quote](resolved:quote.png)")
  })

  it("preserves BOM and CRLF/CR offsets across segments", () => {
    for (const newline of ["\r\n", "\r"]) {
      const source =
        `\uFEFF![inline](attachment:inline.png)${newline}${newline}` +
        `${largeText("a", 150_000)}${newline}${newline}` +
        `[r]: attachment:ref.png${newline}${newline}![ref][r]${newline}${newline}` +
        `<img src="attachment:html.png">${newline}${newline}${largeText("b", 150_000)}`
      expect(source.length).toBeGreaterThan(300_000)
      const expected = source
        .replace('![inline](attachment:inline.png)', '![inline](resolved:inline.png)')
        .replace('[r]: attachment:ref.png', '[r]: resolved:ref.png')
        .replace('src="attachment:html.png"', 'src="resolved:html.png"')
      const rendered = expandMarkdownAttachments(source, resolve)
      expect(rendered.startsWith("\uFEFF")).toBe(true)
      expect(rendered).toBe(expected)
      expect(rendered).toContain(newline)
    }
  })

  it("expands multiple attachments across segments in source order", () => {
    const source = [
      "![one](attachment:one.png)",
      largeText("a"),
      '![two](attachment:two.png)\n\n<img src="attachment:three.png">',
      largeText("b"),
      "[four]: attachment:four.png",
      "![four][four]"
    ].join("\n\n")
    expect(source.length).toBeGreaterThan(300_000)
    expect(segmentAttachmentSource(source)?.length).toBeGreaterThan(1)
    const calls: string[] = []
    expectExpanded(source, ["one.png", "two.png", "three.png", "four.png"], calls)
    expect(calls).toEqual(["one.png", "two.png", "three.png", "four.png"])
  })

  it("handles tilde fences and backtick info strings that do not open fences", () => {
    const tilde = `~~~md\n\n![tilde](attachment:tilde.png)\n${largeText("t")}\n~~~`
    const invalidBacktick = `\`\`\`md\`bad\n\n![paragraph](attachment:paragraph.png)\n${largeText("u")}`
    const source =
      `${largeText("a", 150_000)}\n\n${tilde}\n\n${invalidBacktick}\n\n` +
      `![real](attachment:real.png)\n\n${largeText("b", 150_000)}`
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return resolve(name)
    })
    expect(calls).toContain("paragraph.png")
    expect(calls).toContain("real.png")
    expect(calls).not.toContain("tilde.png")
    expect(rendered).toContain("![tilde](attachment:tilde.png)")
    expect(rendered).toContain("![paragraph](resolved:paragraph.png)")
  })

  it("fails closed and fast for a long single paragraph", () => {
    const source = `${largeText("a", 320_000)}\n\n![x](attachment:x.png)`
    let calls = 0
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return resolve(name)
    })
    expect(rendered).toBe(source)
    expect(calls).toBe(0)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("fails closed and fast for pathological large markers and delimiters", () => {
    const cases = [
      "![".repeat(200_000) + " ![x](attachment:x.png)",
      `${"*".repeat(20_000)}\n\n${largeText("a")}\n\n${largeText("b")}`,
      `${("- ".repeat(65) + "x\n").repeat(300)}\n${largeText("a")}\n\n${largeText("b")}`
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

  it("fails closed and fast beyond the global source and line limits", () => {
    const cases = ["a".repeat(2_000_001), "\n".repeat(50_000)]
    for (const source of cases) {
      const started = process.cpuUsage()
      expect(expandMarkdownAttachments(source, resolve)).toBe(source)
      expect(cpuMsSince(started)).toBeLessThan(2_000)
    }
  })
  it("keeps HTML block types 6/7 interior fence-like lines inert", () => {
    const snippet = "<div>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n"
    for (const tag of ["<div>", "<span>", '<x-foo data-x="a > b">']) {
      const block = snippet.replace("<div>", tag)
      const source = `${largeText("a", 299_960)}\n\n${block}`
      expect(source.length).toBeGreaterThan(300_000)
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls += 1
        return resolve(name)
      })
      expect(calls, tag).toBe(0)
      expect(rendered, tag).toBe(source)
    }
    const plain = "<div>\nplain\n\n![real](attachment:real.png)"
    const source = `${largeText("a")}\n\n${largeText("b")}\n\n${plain}`
    expect(source.length).toBeGreaterThan(300_000)
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return resolve(name)
    })
    expect(calls).toEqual(["real.png"])
    expect(rendered).toContain("![real](resolved:real.png)")
  })

  it("ignores indented fences and HTML openers inside list continuations", () => {
    const fence = `${largeText("a", 299_960)}\n\n- item\n  \`\`\`\n  x\n\n\`\`\`\`\n\n![x](attachment:x.png)\n`
    expect(fence.length).toBeGreaterThan(300_000)
    let calls = 0
    const renderedFence = expandMarkdownAttachments(fence, (name) => {
      calls += 1
      return resolve(name)
    })
    expect(calls).toBe(0)
    expect(renderedFence).toBe(fence)
    const script =
      `${largeText("a", 299_960)}\n\n- item\n  <script>\n\n![real](attachment:real.png)`
    expect(script.length).toBeGreaterThan(300_000)
    let scriptCalls = 0
    const renderedScript = expandMarkdownAttachments(script, (name) => {
      scriptCalls += 1
      return resolve(name)
    })
    expect(scriptCalls).toBe(0)
    expect(renderedScript).toBe(script)
    const closedScript =
      `${largeText("a", 299_960)}\n\n- item\n  <script>\n</script>\n\n![real](attachment:real.png)`
    expect(closedScript.length).toBeGreaterThan(300_000)
    const callsClosed: string[] = []
    const renderedClosed = expandMarkdownAttachments(closedScript, (name) => {
      callsClosed.push(name)
      return resolve(name)
    })
    expect(callsClosed).toEqual(["real.png"])
    expect(renderedClosed).toContain("![real](resolved:real.png)")
  })

  it("threads raw-text suppression across segment boundaries", () => {
    const suppressed =
      `${largeText("a")}\n\na <script>\n\n${largeText("b")}\n\n![x](attachment:x.png)`
    expect(suppressed.length).toBeGreaterThan(300_000)
    let calls = 0
    const rendered = expandMarkdownAttachments(suppressed, (name) => {
      calls += 1
      return resolve(name)
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(suppressed)
    const reopened =
      `${largeText("a")}\n\na <script>\n\n${largeText("b")}\n\n![x](attachment:x.png)\n\n</script>\n\n${largeText("c")}\n\n![y](attachment:y.png)`
    expect(reopened.length).toBeGreaterThan(300_000)
    const callsReopened: string[] = []
    const renderedReopened = expandMarkdownAttachments(reopened, (name) => {
      callsReopened.push(name)
      return resolve(name)
    })
    expect(callsReopened).toEqual(["y.png"])
    expect(renderedReopened).not.toContain("resolved:x.png")
    expect(renderedReopened).toContain("![y](resolved:y.png)")
  })

  it("packs smaller segments when the greedy segment exceeds a structural budget", () => {
    const paragraph = "x]".repeat(6_000) + "b".repeat(78_000)
    const source = [
      paragraph,
      paragraph,
      paragraph,
      `${paragraph} ![x](attachment:x.png)`
    ].join("\n\n")
    expect(source.length).toBeGreaterThan(300_000)
    expect(segmentAttachmentSource(source)?.length).toBe(2)
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return resolve(name)
    })
    expect(calls).toEqual(["x.png"])
    expect(rendered).toContain("![x](resolved:x.png)")
  })

  it("enforces the per-segment character boundary exactly", () => {
    expect(segmentAttachmentSource("a".repeat(300_000))?.length).toBe(1)
    expect(segmentAttachmentSource("a".repeat(300_001))).toBeUndefined()
  })
  it("matches full parsing for empty list markers and non-paragraph list content", () => {
    const snippets = [
      "-\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "*\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "+\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "-   \n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "-\t\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "1.\n  ```\n  x\n\n````\n\n![x](attachment:x.png)\n",
      "- # heading\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- -\npara\n  ```\n\n![x](attachment:x.png)\n",
      "-     item\ntext\n   ~~~\n\n![a](attachment:a.png)\n",
      "- ```\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <div>\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <span>\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <!DOCTYPE\npara\n  ```\n\n![x](attachment:x.png)\n",
      "- <!--\npara\n  ```\n\n![x](attachment:x.png)\n",
      "+\n\n   ```\n\n![x](attachment:x.png)\n",
      "* \n\n  ```\n\n![x](attachment:x.png)\n",
      "- \n\n  ```\n\n![x](attachment:x.png)\n",
      "2.\n\n   ~~~\n\n![x](attachment:x.png)\n",
      "- item\n<x a=\"b\">\n```\n\n![z](attachment:z.png)\n",
      "> quote\n</script>\n  ```\n\n![x](attachment:x.png)\n",
      "-\t  item\npara\n  ```\n\n![z](attachment:z.png)\n",
      "-\t   item\npara\n  ```\n\n![z](attachment:z.png)\n",
      "-\t\titem\npara\n  ```\n\n![z](attachment:z.png)\n",
      "-\t    item\npara\n  ```\n\n![z](attachment:z.png)\n"
    ]
    for (const snippet of snippets) {
      const smallCalls: string[] = []
      const small = expandMarkdownAttachments(snippet, (name) => {
        smallCalls.push(name)
        return resolve(name)
      })
      const largeCalls: string[] = []
      const source = `${largeText("a", 299_970)}\n\n${snippet}`
      expect(source.length).toBeGreaterThan(300_000)
      const large = expandMarkdownAttachments(source, (name) => {
        largeCalls.push(name)
        return resolve(name)
      })
      expect(largeCalls, JSON.stringify(snippet)).toEqual(smallCalls)
      expect(large, JSON.stringify(snippet)).toBe(`${largeText("a", 299_970)}\n\n${small}`)
    }
  })

  it("recognizes type-7 tags with multiple/boolean attributes and ignores type 6/7 interiors", () => {
    const snippets = [
      '<x a b>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n',
      '<x a="v" c d>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n',
      '<x a=b/ >\n~~~\n\n![x](attachment:x.png)\n',
      '<x a=/>\n~~~\n\n```\n~~~\n\n![x](attachment:x.png)\n',
      '<div/ >\n   ```\n\n![x](attachment:x.png)\n',
      '<div/x>\n   ```\n\n![x](attachment:x.png)\n',
      '<div>\n~~~\n\n![real](attachment:real.png)\n',
      '<span>\n~~~\n\n![real](attachment:real.png)\n'
    ]
    for (const snippet of snippets) {
      const small = expandMarkdownAttachments(snippet, resolve)
      const source = `${largeText("a", 299_970)}\n\n${snippet}`
      expect(source.length).toBeGreaterThan(300_000)
      const calls: string[] = []
      const large = expandMarkdownAttachments(source, (name) => {
        calls.push(name)
        return resolve(name)
      })
      expect(large, JSON.stringify(snippet)).toBe(`${largeText("a", 299_970)}\n\n${small}`)
    }
  })
  it("bounds nested list-marker scanning on one line", () => {
    const source = "- ".repeat(32_000) + "![x](attachment:x.png)"
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(source, (name) => resolve(name))
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })
})
