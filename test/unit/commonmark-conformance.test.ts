import { describe, expect, it } from "bun:test"
import { fromMarkdown } from "mdast-util-from-markdown"
import { expandMarkdownAttachments } from "../../src/format/attachments.js"

const parser = `
import json
import sys
from html.parser import HTMLParser
from markdown_it import MarkdownIt

class ImageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.found = []

    def handle_starttag(self, tag, attrs):
        if tag.lower() != "img":
            return
        for name, value in attrs:
            if name.lower() == "src" and isinstance(value, str):
                self.found.append(value)

sources = json.loads(sys.argv[1])
md = MarkdownIt("commonmark")
out = []
for source in sources:
    tokens = md.parse(source)
    found = []
    def walk(items):
        for token in items:
            if token.type == "image":
                src = token.attrGet("src")
                if isinstance(src, str):
                    found.append(src)
            if token.type in ("html_inline", "html_block"):
                parser = ImageParser()
                parser.feed(token.content)
                parser.close()
                found.extend(parser.found)
            if token.children:
                walk(token.children)
    walk(tokens)
    out.append(found)
print(json.dumps(out))
`

const python =
  process.platform === "win32"
    ? Bun.which("python") ?? Bun.which("python3")
    : Bun.which("python3") ?? Bun.which("python")
const parserAvailable =
  python !== null &&
  Bun.spawnSync([python, "-c", "import markdown_it"], {
    stdout: "ignore",
    stderr: "ignore"
  }).exitCode === 0

const parse = (sources: ReadonlyArray<string>): string[][] => {
  const result = Bun.spawnSync(
    [python!, "-c", parser, JSON.stringify(sources)],
    { stdout: "pipe", stderr: "pipe" }
  )
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString())
  }
  return JSON.parse(result.stdout.toString()) as string[][]
}

const attachmentSources = (source: string): string[] => {
  const rendered = expandMarkdownAttachments(source, (name) => `resolved:${name}`)
  return [...rendered.matchAll(/resolved:([^)>"'\s]+)/g)].map((match) => match[1]!)
}

describe("CommonMark image conformance", () => {
  const cases: ReadonlyArray<{ name: string; source: string }> = [
    { name: "plain", source: "![a](attachment:a.png)" },
    { name: "inline code", source: "`![b](attachment:b.png)`" },
    { name: "fence", source: "```md\n![c](attachment:c.png)\n```" },
    {
      name: "list fence",
      source: "- ```md\n  ![d](attachment:d.png)\n  ```"
    },
    {
      name: "blockquote fence",
      source: "> ```md\n> ![e](attachment:e.png)\n> ```"
    },
    { name: "escaped", source: "\\![f](attachment:f.png)" },
    {
      name: "unclosed comment",
      source: "<!-- note\n![g](attachment:g.png)"
    },
    { name: "html image", source: '<img src="attachment:h.png">' },
    { name: "multiline alt", source: "![a\nb](attachment:i.png)" },
    {
      name: "reference image",
      source: "![ref][r]\n\n[r]: attachment:r.png"
    },
    {
      name: "collapsed reference",
      source: "![collapsed][]\n\n[collapsed]: attachment:s.png"
    },
    {
      name: "shortcut reference",
      source: "![shortcut]\n\n[shortcut]: attachment:t.png"
    },
    {
      name: "ordered list continuation",
      source: "1. item\n   ![u](attachment:u.png)"
    },
    {
      name: "tilde fence",
      source: "~~~md\n![v](attachment:v.png)\n~~~"
    },
    {
      name: "nested list fence",
      source: "- - ```md\n    ![w](attachment:w.png)\n    ```"
    },
    {
      name: "blockquote list continuation",
      source: "> - item\n>   ![x](attachment:x.png)"
    },
    {
      name: "html block",
      source: "<div>\n![y](attachment:y.png)\n</div>"
    },
    {
      name: "html image nested in a block",
      source: '<div align="center">\n<img src="attachment:nested-html.png">\n</div>'
    },
    {
      name: "html images in a blockquote block",
      source: '> <img src="attachment:q1.png">\n> <img src="attachment:q2.png">'
    },
    {
      name: "html images in a list block",
      source: '- <img src="attachment:l1.png">\n  <img src="attachment:l2.png">'
    },
    {
      name: "html entity in an image destination",
      source: '<img src="attachment:a&amp;b.png">'
    },
    {
      name: "named html entity in an image destination",
      source: '<img src="attachment:a&copy;b.png">'
    },
    {
      name: "digit-bearing html entity in an image destination",
      source: '<img src="attachment:a&frac12;b.png">'
    },
    {
      name: "html comment image is inert",
      source: '<!-- <img src="attachment:comment.png"> -->'
    },
    {
      name: "script image is inert",
      source: '<script><img src="attachment:script.png"></script>'
    },
    {
      name: "html image after a tag with an image-looking attribute",
      source: '<div data-x="<img src=attachment:fake.png>">x</div><img src="attachment:real.png">'
    },
    {
      name: "html block ends at blank",
      source: "<div>\n![inside](attachment:inside.png)\n</div>\n\n![after](attachment:after.png)"
    },
    {
      name: "exact code span run",
      source: "``code ` ![z](attachment:z.png)``"
    },
    {
      name: "blockquote list fence",
      source: "> - ```md\n>   ![aa](attachment:aa.png)\n>   ```"
    },
    {
      name: "reference in fence is inert",
      source: "```\n[r]: attachment:r.png\n```\n\n![rb][r]"
    },
    {
      name: "reference angle destination",
      source: "![ab][angle]\n\n[angle]: <attachment:angle.png>"
    },
    {
      name: "image title",
      source: '![title](attachment:title.png "caption")'
    },
    {
      name: "duplicate reference definitions use the first",
      source:
        "![dup][r]\n\n[r]: attachment:first.png\n[r]: attachment:second.png"
    },
    {
      name: "link is not an image",
      source: "[link](attachment:link.png)"
    },
    {
      name: "list continuation",
      source: "- item\n    ![j](attachment:j.png)"
    },
    {
      name: "indented code",
      source: "    ![k](attachment:k.png)"
    }
  ]

  it.skipIf(!parserAvailable)("expands exactly the attachment images the reference parser sees", () => {
    const parsed = parse(cases.map((entry) => entry.source))
    for (let index = 0; index < cases.length; index += 1) {
      const expected = (parsed[index] ?? [])
        .filter((source) => source.startsWith("attachment:"))
        .map((source) => source.slice("attachment:".length))
        .sort()
      const actual = attachmentSources(cases[index]!.source).sort()
      expect(actual, cases[index]!.name).toEqual(expected)
    }
  })

  it("preserves the image title and escapes a trailing alt backslash", () => {
    const titled = expandMarkdownAttachments(
      '![a](attachment:x.png "caption")',
      (name) => `resolved:${name}`
    )
    expect(titled).toBe('![a](resolved:x.png "caption")')
    const titledImage = (fromMarkdown(titled) as any).children[0].children[0]
    expect(titledImage.type).toBe("image")
    expect(titledImage.title).toBe("caption")

    const escaped = expandMarkdownAttachments(
      "![a\\\\](attachment:x.png)",
      (name) => `resolved:${name}`
    )
    expect(escaped).toBe("![a\\\\](resolved:x.png)")
    const escapedImage = (fromMarkdown(escaped) as any).children[0].children[0]
    expect(escapedImage.type).toBe("image")
    expect(escapedImage.alt).toBe("a\\")
  })

  it("handles deeply nested blockquotes without overflowing the stack", () => {
    const source = `${">".repeat(40_000)} ![deep](attachment:deep.png)\n`
    let rendered = ""
    expect(() => {
      rendered = expandMarkdownAttachments(source, (name) => `resolved:${name}`)
    }).not.toThrow()
    expect(rendered).toContain("resolved:deep.png")
  })

  it("bounds parser work for deeply indented lists", () => {
    const source = `${Array.from(
      { length: 300 },
      (_, index) => `${"  ".repeat(index)}- item`
    ).join("\n")}\n![deep](attachment:deep.png)\n`
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toContain("resolved:deep.png")
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("bounds parser work for unbalanced inline emphasis", () => {
    const source = `${"*".repeat(400_000)}x${"*".repeat(400_000)}`
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("bounds parser work for very long flat lists", () => {
    const source = `1. item\n`.repeat(30_000)
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("bounds tab-separated deep containers", () => {
    for (const source of [
      `${"-\\t".repeat(8_000)}x`,
      `${">\\t".repeat(100_000)}x`
    ]) {
      const started = performance.now()
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      expect(rendered).toBe(source)
      expect(performance.now() - started).toBeLessThan(2_000)
    }
  })

  it("bounds CR-only line endings", () => {
    const source = "\r".repeat(1_000_000)
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("does not treat a tab-indented line as a fence opener", () => {
    const source =
      "\t```\n" + `${"*".repeat(400_000)}x${"*".repeat(400_000)}`
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("does not skip an image because of a large fenced code sample", () => {
    const json = Array.from(
      { length: 2_001 },
      (_, index) => `  "key${index}": [${index}],`
    ).join("\n")
    for (const sample of [
      `{\n${json}\n}`,
      `${" ".repeat(300)}indented`,
      `${">".repeat(65)} quoted`
    ]) {
      const source = `\`\`\`\n${sample}\n\`\`\`\n\n![x](attachment:x.png)`
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      expect(rendered).toContain("resolved:x.png")
    }
    const quoted = json
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")
    const listed = json
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")
    for (const source of [
      `> \`\`\`json\n> {\n${quoted}\n> }\n> \`\`\`\n\n![x](attachment:x.png)`,
      `- \`\`\`json\n  {\n${listed}\n  }\n  \`\`\`\n\n![x](attachment:x.png)`
    ]) {
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      expect(rendered).toContain("resolved:x.png")
    }
  })

  it("does not close a top-level fence on container-looking code", () => {
    const json = Array.from(
      { length: 2_001 },
      (_, index) => `  "key${index}": [${index}],`
    ).join("\n")
    for (const content of ["> ```", "- ```", "\t```"]) {
      const source = `\`\`\`\n${content}\n${json}\n\`\`\`\n\n![x](attachment:x.png)`
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      expect(rendered).toContain("resolved:x.png")
    }
  })

  it("bounds repeated deep list lines", () => {
    const source = `${"- ".repeat(64)}x\n`.repeat(2_000)
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("ignores fence-like lines in tab code and html blocks", () => {
    for (const source of [
      "\t```\n![real](attachment:real.png)\n```\n",
      "<div>\n```\n</div>\n\n![real](attachment:real.png)\n\n```\ncode\n```\n",
      "<!-- sample:\n```\n-->\n\n![real](attachment:real.png)\n\n```\ncode\n```\n",
      "```html\n<div>\n```\n\n![real](attachment:real.png)\n\n```\ncode\n```\n"
    ]) {
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls += 1
        return `resolved:${name}`
      })
      expect(calls).toBe(1)
      expect(rendered).toContain("resolved:real.png")
    }
  })

  it("ignores backticks outside inline context when pairing images", () => {
    const prefix = "*a".repeat(4_000)
    for (const source of [
      `${prefix}\n\n    \`code\n![x](attachment:a_b.png)\n\` later\``,
      `${prefix}\n\n<span title="\`">x</span>\n![x](attachment:a_b.png)\n\` later\``,
      `${prefix}\n\n[x](url\`foo)\n![x](attachment:a_b.png)\n\` later\``
    ]) {
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls += 1
        return `resolved:${name}`
      })
      expect(calls).toBe(1)
      expect(rendered).toContain("resolved:a_b.png")
    }
  })

  it("does not expand an image inside an inline code span", () => {
    for (const source of [
      `${"`a` ".repeat(300)}\`![x](attachment:a_b.png)\``,
      `${"`a` ".repeat(300)}\`![x][r]\`\n\n[r]: attachment:a_b.png`,
      `${"`a` ".repeat(300)}\`![x]\`\n\n[x]: attachment:a_b.png`
    ]) {
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls += 1
        return `resolved:${name}`
      })
      expect(calls).toBe(0)
      expect(rendered).toBe(source)
    }
  })

  it("bounds unique backtick runs", () => {
    let source = ""
    for (let index = 1; index <= 1_200; index += 1) {
      source += `${"`".repeat(index)}a`
    }
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("bounds unclosed angle destinations", () => {
    const source = "![x](<".repeat(160_000)
    const started = performance.now()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("bounds repeated deep list lines with fence delimiters", () => {
    const source = `${"- ".repeat(64)}\`\`\`\n`.repeat(2_000)
    const started = performance.now()
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(source)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("does not expand an image inside a list-item fence", () => {
    const items = Array.from(
      { length: 600 },
      (_, index) => `- item ${index}`
    ).join("\n")
    const source = `${items}\n- \`\`\`\n  ![p](attachment:p.png)\n  \`\`\`\n`
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(source)
  })

  it("expands a list continuation after a blank line", () => {
    const source = "- item\n\n    ![x](attachment:x.png)"
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(1)
    expect(rendered).toContain("resolved:x.png")
  })

  it("preserves an angle destination with a parenthesis", () => {
    const source = `${"*a".repeat(4_000)}\n\n![x](<attachment:a)b_c.png>)`
    let name = ""
    const rendered = expandMarkdownAttachments(source, (value) => {
      name = value
      return `resolved:${value}`
    })
    expect(name).toBe("a)b_c.png")
    expect(rendered).toContain("<resolved:a)b_c.png>")
  })

  it("does not let an unclosed html tag hide a later image", () => {
    const json = Array.from(
      { length: 2_001 },
      (_, index) => `  "k${index}": [${index}],`
    ).join("\n")
    const source = `<img\n\`\`\`json\n${json}\n\`\`\`\n\n<img src="attachment:p.png">`
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(1)
    expect(rendered).toContain("resolved:p.png")
  })

  it("preserves image syntax after the delimiter budget", () => {
    const prefix = "*a".repeat(3_999)
    const cases = [
      `${prefix} ![x](attachment:x.png)`,
      `${"[]".repeat(2_000)} ![x](attachment:x_y.png)`,
      `${"[]".repeat(2_000)} ![a\nb](attachment:a.png)`,
      `${"[]".repeat(2_000)} ![a]\n\n[a]: attachment:a.png`,
      `${prefix} <img src="attachment:x.png">`,
      `${prefix} ![unclosed\n\n![x](attachment:x.png)`,
      `${prefix}\n\n\`\`\`\n![unclosed\n\`\`\`\n\n![x](attachment:x.png)`,
      `${prefix} ${"![".repeat(5_000)} ![x](attachment:x.png)`,
      `${prefix}\n\n![unclosed\n![x](attachment:a_b.png)\n]`,
      `${prefix}\n\n![outer\n![x](attachment:a_b.png)\n]`,
      `${prefix} ![${"a".repeat(5_000)}](attachment:a.png)\n\n![x](attachment:x.png)`
    ]
    for (const source of cases) {
      let calls = 0
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls += 1
        return `resolved:${name}`
      })
      expect(calls).toBeGreaterThanOrEqual(1)
      expect(rendered).toContain("resolved:")
    }
  })

  it("rewrites only the real src attribute", () => {
    const source =
      '<img alt="src=attachment:fake.png" data-src="attachment:also-fake.png" src="attachment:real.png">'
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toContain('alt="src=attachment:fake.png"')
    expect(rendered).toContain('data-src="attachment:also-fake.png"')
    expect(rendered).toContain('src="resolved:real.png"')
  })

  it("does not treat tag text inside an attribute as an image", () => {
    const source =
      '<div data-x="<img src=attachment:fake.png>">real</div><img src="attachment:real.png">'
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toContain('<img src=attachment:fake.png>')
    expect(rendered).not.toContain("resolved:fake.png")
    expect(rendered).toContain('src="resolved:real.png"')
  })
})
