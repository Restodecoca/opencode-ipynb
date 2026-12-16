import { describe, expect, it } from "bun:test"
import { fromMarkdown } from "mdast-util-from-markdown"
import { expandMarkdownAttachments } from "../../src/format/attachments/index.js"
import { resolvePythonExecutable } from "../helpers.js"

const cpuMsSince = (start: ReturnType<typeof process.cpuUsage>): number => {
  const used = process.cpuUsage(start)
  return (used.user + used.system) / 1000
}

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

const python = resolvePythonExecutable() ?? null
const ciRequiresOracle = process.env.CI === "true" || process.env.CI === "1"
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
  return [...rendered.matchAll(/resolved:([^)>"'\s]+)/g)].map((match) =>
    match[1]!
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
  )
}

const firstImage = (root: any): any => {
  if (root?.type === "image") return root
  for (const child of root?.children ?? []) {
    const found = firstImage(child)
    if (found !== undefined) return found
  }
  return undefined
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

  it.skipIf(!parserAvailable && !ciRequiresOracle)("expands exactly the attachment images the reference parser sees", () => {
    expect(parserAvailable).toBe(true)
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

  it("keeps offsets aligned when the source starts with a BOM", () => {
    const inline = expandMarkdownAttachments(
      "\uFEFF![x](attachment:x.png)",
      (name) => `resolved:${name}`
    )
    expect(inline).toBe("\uFEFF![x](resolved:x.png)")
    const html = expandMarkdownAttachments(
      '\uFEFF<img src="attachment:x.png">',
      (name) => `resolved:${name}`
    )
    expect(html).toBe('\uFEFF<img src="resolved:x.png">')
    const reference = expandMarkdownAttachments(
      "\uFEFF[r]: attachment:r.png\n\n![x][r]",
      (name) => `resolved:${name}`
    )
    expect(reference).toBe("\uFEFF[r]: resolved:r.png\n\n![x][r]")
  })

  it("keeps offsets aligned with more than one leading BOM", () => {
    const rendered = expandMarkdownAttachments(
      "\uFEFF\uFEFF![x](attachment:x.png)",
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe("\uFEFF\uFEFF![x](resolved:x.png)")
  })

  it("rewrites a reference definition once instead of duplicating it per occurrence", () => {
    let calls = 0
    const source = "![a][r] ".repeat(100) + "\n\n[r]: attachment:r.png"
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(1)
    expect(rendered.match(/resolved:r\.png/g) ?? []).toHaveLength(1)
    expect(rendered).toContain("[r]: resolved:r.png")
  })

  it("rewrites escaped reference labels without corrupting the definition", () => {
    const escapedLabel = String.raw`[a\]:b]: attachment:x.png` + "\n\n" + String.raw`![alt][a\]:b]`
    expect(
      expandMarkdownAttachments(escapedLabel, (name) => `resolved:${name}`)
    ).toBe(String.raw`[a\]:b]: resolved:x.png` + "\n\n" + String.raw`![alt][a\]:b]`)
    const angleDestination = '[r]: <attachment:r.png> "title"\n\n![x][r]'
    expect(
      expandMarkdownAttachments(angleDestination, (name) => `resolved:${name}`)
    ).toBe('[r]: resolved:r.png "title"\n\n![x][r]')
  })

  it("rewrites escaped angle destinations without leaving trailing bytes", () => {
    const source = "[r]: <attachment:a\\>b.png>\n\n![x][r]"
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `https://example.test/${name}`
    )
    expect(rendered).toBe(
      "[r]: <https://example.test/a%3Eb.png>\n\n![x][r]"
    )
    const root = fromMarkdown(rendered) as any
    const definition = root.children.find(
      (child: any) => child.type === "definition"
    )
    expect(definition?.url).toBe("https://example.test/a%3Eb.png")
  })

  it("rewrites multiline reference definitions inside blockquotes", () => {
    const source = "> [r]:\n> attachment:x.png\n>\n> ![x][r]"
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `https://example.test/${name}`
    )
    expect(rendered).toBe(
      "> [r]:\n> https://example.test/x.png\n>\n> ![x][r]"
    )
    const root = fromMarkdown(rendered) as any
    const definition = root.children[0]?.children.find(
      (child: any) => child.type === "definition"
    )
    expect(definition?.url).toBe("https://example.test/x.png")
  })

  it("decodes HTML numeric references with HTML5 replacement rules", () => {
    const names: string[] = []
    expandMarkdownAttachments(
      '<img src="attachment:a&#128;b.png"><img src="attachment:x&#0;y.png"><img src="attachment:u&#xD800;v.png">',
      (name) => {
        names.push(name)
        return "resolved"
      }
    )
    expect(names).toEqual(["a€b.png", "x\uFFFDy.png", "u\uFFFDv.png"])
  })

  it("quotes rewritten unquoted src attributes", () => {
    const rendered = expandMarkdownAttachments(
      "<img src=attachment:x.png>",
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe('<img src="resolved:x.png">')
  })

  it("does not strip literal blockquote markers from a non-blockquote HTML block", () => {
    const calls: string[] = []
    const source = '<div>\n<img\n> src="attachment:x.png"\n</div>'
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return "resolved"
    })
    expect(calls).toEqual([])
    expect(rendered).toBe(source)
  })

  it("round-trips alt text and titles through Markdown", () => {
    const cases = [
      "![a\\`b](attachment:x.png) and `later`",
      "![a \\&copy; b](attachment:x.png)",
      '![a](attachment:x.png "\\&copy;")',
      "![a\nb](attachment:x.png)"
    ]
    for (const source of cases) {
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      const original = firstImage(fromMarkdown(source) as any)
      const exported = firstImage(fromMarkdown(rendered) as any)
      expect(exported, source).toBeDefined()
      expect(exported.alt, source).toBe(original.alt)
      expect(exported.title ?? null, source).toBe(original.title ?? null)
    }
  })

  it("does not rewrite Markdown images inside inline raw-text elements", () => {
    for (const tag of ["script", "style", "textarea", "title"]) {
      for (const source of [
        `a <${tag}>![x](attachment:x.png)</${tag}> b`,
        `a <${tag}>![x][r]</${tag}> b\n\n[r]: attachment:x.png`
      ]) {
        let calls = 0
        const rendered = expandMarkdownAttachments(source, (name) => {
          calls += 1
          return `resolved:${name}`
        })
        expect(calls, `${tag}: ${source}`).toBe(0)
        expect(rendered).toBe(source)
      }
    }
  })

  it("does not rewrite images inside inline raw-text elements", () => {
    for (const tag of ["script", "style", "textarea", "title"]) {
      const calls: string[] = []
      const source = `a <${tag}><img src="attachment:x.png"></${tag}> b`
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls.push(name)
        return `resolved:${name}`
      })
      expect(calls, tag).toEqual([])
      expect(rendered).toBe(source)
    }
  })

  it("rewrites a multi-line HTML image split by blockquote markers", () => {
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(
      '> <img\n> src="attachment:x.png">',
      (name) => {
        calls.push(name)
        return `resolved:${name}`
      }
    )
    expect(calls).toEqual(["x.png"])
    expect(rendered).toContain('src="resolved:x.png"')
  })

  it("does not expand an image that normalization turned into code", () => {
    const depth = expandMarkdownAttachments(
      `${"> ".repeat(65)}    ![x](attachment:x.png)`,
      (name) => `resolved:${name}`
    )
    expect(depth).not.toContain("resolved:x.png")

    const fence =
      "`a` ".repeat(128).trimEnd() +
      "\n\n```\n![x](attachment:x.png)\n"
    const escaped = expandMarkdownAttachments(
      fence,
      (name) => `resolved:${name}`
    )
    expect(escaped).not.toContain("resolved:x.png")
  })

  it("does not expand list-nested indented code at the marker budget", () => {
    for (const depth of [65, 66]) {
      const source = `${"- ".repeat(depth)}    ![x](attachment:x.png)`
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      expect(rendered, `depth ${depth}`).not.toContain("resolved:x.png")
    }
  })

  it("keeps an image after a container-nested HTML block with a fence line", () => {
    const blocks = [
      { open: "<div>", close: "</div>" },
      { open: "<x-foo>", close: "</x-foo>" },
      { open: '<img src="a">', close: "" },
      { open: '<x-foo data-code="a > b">', close: "</x-foo>" },
      { open: "<x-foo a='b < c'>", close: "</x-foo>" },
      { open: "<![CDATA[", close: "]]>" },
      { open: "<?x", close: "?>" },
      { open: "<!DOCTYPE foo", close: ">" }
    ]
    for (const container of ["", "- ", "> ", "> - "]) {
      for (const block of blocks) {
        const source =
          `${" ".repeat(65)}trigger\n\n` +
          `${container}${block.open}\n` +
          `${container}  \`\`\`\n` +
          (block.close === "" ? "" : `${container}  ${block.close}\n`) +
          `\n` +
          `${container}  ![y](attachment:y.png)\n`
        const calls: string[] = []
        const rendered = expandMarkdownAttachments(source, (name) => {
          calls.push(name)
          return `resolved:${name}`
        })
        expect(calls, `${JSON.stringify(container)} ${block.open}`).toEqual([
          "y.png"
        ])
        expect(rendered).toContain("resolved:y.png")
      }
    }
  })

  it("keeps a blockquote list continuation after an unrelated trigger", () => {
    for (const marker of ["-", "1."]) {
      const source =
        `${" ".repeat(65)}trigger\n\n` +
        `> ${marker} item\n>     ![x](attachment:x.png)`
      const calls: string[] = []
      const rendered = expandMarkdownAttachments(source, (name) => {
        calls.push(name)
        return `resolved:${name}`
      })
      expect(calls, marker).toEqual(["x.png"])
      expect(rendered).toContain("resolved:x.png")
    }
  })

  it("still expands a normal image in a large cell", () => {
    const source =
      "`a` ".repeat(129).trimEnd() +
      "\n\n" +
      `${"a".repeat(280_000)} ![z](attachment:z.png)`
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return `resolved:${name}`
    })
    expect(calls).toEqual(["z.png"])
    expect(rendered).toContain("resolved:z.png")
  })

  it("keeps a visible nested-list image after an unrelated normalization trigger", () => {
    const source =
      `${" ".repeat(65)}trigger\n\n` +
      "- - ```md\n    code\n    ```\n    ![y](attachment:y.png)\ntop\n"
    const calls: string[] = []
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls.push(name)
      return `resolved:${name}`
    })
    expect(calls).toEqual(["y.png"])
    expect(rendered).toContain("resolved:y.png")
  })

  it("skips expansion when a large input exhausts the delimiter budget", () => {
    const source = "![".repeat(200_000) + " ![x](attachment:x.png)"
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(source)
  })

  it("keeps HTML src backslashes literal when resolving attachment names", () => {
    const names: string[] = []
    expandMarkdownAttachments('<img src="attachment:a\\_b.png">', (name) => {
      names.push(name)
      return "resolved"
    })
    expect(names).toEqual(["a\\_b.png"])
  })

  it("does not double-unescape CommonMark escapes in Markdown attachment names", () => {
    const cases: ReadonlyArray<{
      readonly source: string
      readonly name: string
    }> = [
      {
        source: String.raw`![x](attachment:a\_b.png)`,
        name: "a_b.png"
      },
      {
        source: String.raw`![x](attachment:a\\_b.png)`,
        name: String.raw`a\_b.png`
      },
      {
        source: String.raw`<img src="attachment:a\_b.png">`,
        name: String.raw`a\_b.png`
      },
      {
        source: String.raw`<img src="attachment:a\\_b.png">`,
        name: String.raw`a\\_b.png`
      }
    ]
    for (const entry of cases) {
      const names: string[] = []
      const rendered = expandMarkdownAttachments(entry.source, (name) => {
        names.push(name)
        return "resolved"
      })
      expect(names, entry.source).toEqual([entry.name])
      expect(rendered, entry.source).toContain("resolved")
    }
  })

  it("keeps escaped attachment backslashes through reference definitions and export offsets", () => {
    const inlineNames: string[] = []
    const source = String.raw`before ![x](attachment:a\\_b.png "caption") after`
    const rendered = expandMarkdownAttachments(source, (name) => {
      inlineNames.push(name)
      return "resolved.png"
    })
    expect(inlineNames).toEqual([String.raw`a\_b.png`])
    expect(rendered).toBe('before ![x](resolved.png "caption") after')

    const definitionSource =
      String.raw`[r]: attachment:a\\_b.png "caption"` + "\n\n![y][r]\n"
    const definitionNames: string[] = []
    const rewritten = expandMarkdownAttachments(definitionSource, (name) => {
      definitionNames.push(name)
      return "https://example.test/p.png"
    })
    expect(definitionNames).toEqual([String.raw`a\_b.png`])
    expect(rewritten).toBe(
      '[r]: https://example.test/p.png "caption"\n\n![y][r]\n'
    )
  })

  it("keeps percent-decoded backslashes in Markdown and HTML attachment names", () => {
    for (const source of [
      "![x](attachment:a%5C_b.png)",
      '<img src="attachment:a%5C_b.png">'
    ]) {
      const names: string[] = []
      expandMarkdownAttachments(source, (name) => {
        names.push(name)
        return "resolved"
      })
      expect(names, source).toEqual([String.raw`a\_b.png`])
    }
  })

  it("bounds pathological one-megabyte inputs", () => {
    const cases = [
      "[".repeat(300_000) + "](x)".repeat(100_000) + ")".repeat(300_000),
      "`![a](a)` ".repeat(100_000),
      "![a][r] ".repeat(100_000) + "\n\n[r]: attachment:r.png",
      "![".repeat(500_000),
      "<a".repeat(500_000)
    ]
    for (const source of cases) {
      const started = process.cpuUsage()
      expandMarkdownAttachments(source, (name) => `resolved:${name}`)
      expect(cpuMsSince(started)).toBeLessThan(5_000)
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

  it("handles moderately deeply nested blockquotes without overflowing the stack", () => {
    const source = `${"> ".repeat(200)}![deep](attachment:deep.png)\n`
    let rendered = ""
    expect(() => {
      rendered = expandMarkdownAttachments(source, (name) => `resolved:${name}`)
    }).not.toThrow()
    expect(rendered).toContain("resolved:deep.png")
  })

  it("skips deeply nested image brackets before micromark can go quadratic", () => {
    const nested = "![".repeat(4_000) + "x" + "](attachment:x.png)".repeat(4_000)
    const started = process.cpuUsage()
    const out = expandMarkdownAttachments(nested, (name) => `resolved:${name}`)
    expect(out).toBe(nested)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("skips deeply nested list markers without superlinear parsing", () => {
    const source = "- ".repeat(4_000) + "![x](attachment:x.png)"
    const started = process.cpuUsage()
    const out = expandMarkdownAttachments(source, (name) => `resolved:${name}`)
    expect(out).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("skips indentation-created deeply nested lists", () => {
    for (const prefix of ["", "> "]) {
      const source =
        Array.from(
          { length: 500 },
          (_, index) => `${prefix}${"  ".repeat(index)}- item`
        ).join("\n") + "\n![x](attachment:a.png)\n"
      const started = process.cpuUsage()
      const out = expandMarkdownAttachments(source, (name) => `resolved:${name}`)
      expect(out).toBe(source)
      expect(cpuMsSince(started)).toBeLessThan(2_000)
    }
  })

  it("counts tabs at CommonMark tab stops for the indentation boundary", () => {
    const within = ` \t${" ".repeat(636)}- item\n\n![x](attachment:x.png)`
    const beyond = ` \t${" ".repeat(637)}- item\n\n![x](attachment:x.png)`
    expect(
      expandMarkdownAttachments(within, (name) => `resolved:${name}`)
    ).toContain("resolved:x.png")
    expect(expandMarkdownAttachments(beyond, (name) => `resolved:${name}`)).toBe(
      beyond
    )
  })

  it("limits indentation before markers rather than whitespace in content", () => {
    const listContent = `- item ${" ".repeat(640)}![x](attachment:x.png)`
    expect(
      expandMarkdownAttachments(listContent, (name) => `resolved:${name}`)
    ).toContain("resolved:x.png")
    const codeContent = `- \`code${" ".repeat(641)}end\` ![x](attachment:x.png)`
    expect(
      expandMarkdownAttachments(codeContent, (name) => `resolved:${name}`)
    ).toContain("resolved:x.png")
    const within = `> ${" ".repeat(638)}- item\n\n![x](attachment:x.png)`
    const beyond = `> ${" ".repeat(639)}- item\n\n![x](attachment:x.png)`
    expect(
      expandMarkdownAttachments(within, (name) => `resolved:${name}`)
    ).toContain("resolved:x.png")
    expect(expandMarkdownAttachments(beyond, (name) => `resolved:${name}`)).toBe(
      beyond
    )
  })

  it("enforces the repeated delimiter boundary exactly", () => {
    const allowed = `${"*".repeat(1_024)}x ![a](attachment:a.png)`
    const blocked = `${"*".repeat(1_025)}x ![a](attachment:a.png)`
    expect(expandMarkdownAttachments(allowed, (name) => `resolved:${name}`)).toContain(
      "resolved:a.png"
    )
    expect(expandMarkdownAttachments(blocked, (name) => `resolved:${name}`)).toBe(
      blocked
    )
  })

  it("skips repeated near-limit emphasis runs", () => {
    const source =
      ("*".repeat(4_095) + "a").repeat(30) + " ![x](attachment:x.png)"
    const started = process.cpuUsage()
    const out = expandMarkdownAttachments(source, (name) => `resolved:${name}`)
    expect(out).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("skips oversized image-marker runs without parsing them", () => {
    const prefix = "*a".repeat(3_999)
    const source = `${prefix} ${"![".repeat(5_000)} ![x](attachment:x.png)`
    let calls = 0
    const started = process.cpuUsage()
    const out = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(out).toBe(source)
    expect(calls).toBe(0)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("skips pathologically nested blockquotes via the guard", () => {
    const source = `${">".repeat(40_000)} ![deep](attachment:deep.png)\n`
    let calls = 0
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds parser work for deeply indented lists", () => {
    const source = `${Array.from(
      { length: 300 },
      (_, index) => `${"  ".repeat(index)}- item`
    ).join("\n")}\n![deep](attachment:deep.png)\n`
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toContain("resolved:deep.png")
    // Parsing 300 nested lists is inherently heavy (~2s under coverage); keep
    // headroom for instrumentation while still rejecting pathological blowup.
    expect(cpuMsSince(started)).toBeLessThan(5_000)
  })

  it("bounds parser work for unbalanced inline emphasis", () => {
    const source = `${"*".repeat(400_000)}x${"*".repeat(400_000)}`
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds parser work for very long flat lists", () => {
    const source = `1. item\n`.repeat(30_000)
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds tab-separated deep containers", () => {
    for (const source of [
      `${"-\\t".repeat(8_000)}x`,
      `${">\\t".repeat(100_000)}x`
    ]) {
      const started = process.cpuUsage()
      const rendered = expandMarkdownAttachments(
        source,
        (name) => `resolved:${name}`
      )
      expect(rendered).toBe(source)
      expect(cpuMsSince(started)).toBeLessThan(2_000)
    }
  })

  it("bounds CR-only line endings", () => {
    const source = "\r".repeat(1_000_000)
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("does not treat a tab-indented line as a fence opener", () => {
    const source =
      "\t```\n" + `${"*".repeat(400_000)}x${"*".repeat(400_000)}`
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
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

  it("expands repeated deep list lines within the container budget", () => {
    const line = `${"- ".repeat(65)}![x](attachment:x.png)\n`
    const source = line.repeat(200)
    const started = process.cpuUsage()
    let calls = 0
    expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(200)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds repeated deep list lines beyond the container budget", () => {
    const line = `${"- ".repeat(65)}![x](attachment:x.png)\n`
    const source = line.repeat(500)
    const started = process.cpuUsage()
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds repeated deep list lines", () => {
    const source = `${"- ".repeat(64)}x\n`.repeat(2_000)
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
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
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds unclosed angle destinations", () => {
    const source = "![x](<".repeat(160_000)
    const started = process.cpuUsage()
    const rendered = expandMarkdownAttachments(
      source,
      (name) => `resolved:${name}`
    )
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
  })

  it("bounds repeated deep list lines with fence delimiters", () => {
    const source = `${"- ".repeat(64)}\`\`\`\n`.repeat(2_000)
    const started = process.cpuUsage()
    let calls = 0
    const rendered = expandMarkdownAttachments(source, (name) => {
      calls += 1
      return `resolved:${name}`
    })
    expect(calls).toBe(0)
    expect(rendered).toBe(source)
    expect(cpuMsSince(started)).toBeLessThan(2_000)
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

  it("handles raw-text closing boundaries, slash-separated attributes, and abrupt comments", () => {
    const slash = expandMarkdownAttachments(
      '<div>\n<img/src="attachment:a.png">\n</div>',
      (name) => `resolved:${name}`
    )
    expect(slash).toContain('src="resolved:a.png"')

    const comment = expandMarkdownAttachments(
      '<!--><img src="attachment:b.png">',
      (name) => `resolved:${name}`
    )
    expect(comment).toContain('src="resolved:b.png"')

    const boundary = expandMarkdownAttachments(
      'a <script>x</scriptx> <img src="attachment:no.png"> </script> b <img src="attachment:yes.png">',
      (name) => `resolved:${name}`
    )
    expect(boundary).not.toContain("resolved:no.png")
    expect(boundary).toContain("resolved:yes.png")

    const closedInstead = expandMarkdownAttachments(
      '<script>x</scriptx><img src="attachment:later.png"></script>',
      (name) => `resolved:${name}`
    )
    expect(closedInstead).toBe(
      '<script>x</scriptx><img src="attachment:later.png"></script>'
    )
  })
})
