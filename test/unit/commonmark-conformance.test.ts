import { describe, expect, it } from "bun:test"
import { expandMarkdownAttachments } from "../../src/format/attachments.js"

const parser = `
import json
import re
import sys
from markdown_it import MarkdownIt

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
                for match in re.finditer(r'<img\\b[^>]*\\bsrc\\s*=\\s*["\\']([^"\\']+)', token.content, re.I):
                    found.append(match.group(1))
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
})
