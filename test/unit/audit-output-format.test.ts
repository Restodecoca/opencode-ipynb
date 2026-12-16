import { describe, expect, it } from "bun:test"
import { formatCellMarkdown, formatCellMarkdownDetailed } from "../../src/format/markdown.js"
import {
  boundJsonValue,
  formatOutputs,
  formatOutputsDetailed,
  normalizeMimeValue
} from "../../src/format/outputs.js"
import type { CodeCellRaw } from "../../src/domain/cell.js"
import { estimateBase64Bytes, imagePayloadBytes } from "../../src/utils/mime.js"

const codeCell = (outputs: ReadonlyArray<Record<string, unknown>>): CodeCellRaw => ({
  cell_type: "code",
  execution_count: 1,
  metadata: {},
  outputs: [...outputs],
  source: "x"
})

describe("boundJsonValue > UTF-16 budgets", () => {
  it("counts code points and never emits a lone surrogate", () => {
    const bounded = boundJsonValue("😀😀", 2) as string
    expect(bounded).toBe("😀😀")
    expect((bounded as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
    const one = boundJsonValue("😀😀", 1) as string
    expect(one).toBe("😀…")
    expect((one as { isWellFormed?: () => boolean }).isWellFormed?.()).toBe(true)
  })
})

describe("image payload size estimates", () => {
  it("clamps invalid padding and understands data URIs", () => {
    expect(estimateBase64Bytes("=")).toBe(0)
    expect(estimateBase64Bytes("QUJD")).toBe(3)
    expect(estimateBase64Bytes("data:image/png;base64,QUJD")).toBe(3)
    expect(estimateBase64Bytes(" data:image/png;base64,QUJD")).toBe(3)
    expect(estimateBase64Bytes("\n\tdata:image/png;base64,QUJD")).toBe(3)
    expect(estimateBase64Bytes("data:image/png;base64,QU\nJD")).toBe(3)
    expect(estimateBase64Bytes("data:image/png;base64, -_8= ")).toBe(2)
  })

  it("measures raw SVG text by UTF-8 bytes instead of base64 length", () => {
    const svg = "<svg>é</svg>"
    expect(imagePayloadBytes("image/svg+xml", svg)).toBe(
      Buffer.byteLength(svg, "utf8")
    )
    expect(imagePayloadBytes("IMAGE/SVG+XML", svg)).toBe(
      Buffer.byteLength(svg, "utf8")
    )
    expect(imagePayloadBytes("image/svg+xml", "QUJD")).toBe(3)
  })
})

describe("boundJsonValue > non-plain values", () => {
  it("preserves Date, Map, and Set values instead of collapsing them to objects", () => {
    const date = new Date("2020-01-02T03:04:05.000Z")
    expect(boundJsonValue(date, 100)).toBe("2020-01-02T03:04:05.000Z")
    expect(boundJsonValue(new Map([["a", 1]]), 100)).toEqual({ a: 1 })
    expect(boundJsonValue(new Set([1, 2]), 100)).toEqual([1, 2])
    expect(boundJsonValue(new Date(Number.NaN), 100)).toBeNull()
  })
})

describe("formatOutputs > text MIME arrays", () => {
  it("joins text/* arrays instead of pretty-printing a JSON array", async () => {
    const cell = codeCell([
      {
        output_type: "display_data",
        data: {
          "text/html": ["<b>first</b>", "\n<b>second</b>"],
          "TEXT/PLAIN": ["first\n", "second"],
          "application/javascript": ["first();", "\nsecond();"],
          "application/json": [{ keep: "json" }]
        },
        metadata: {}
      }
    ])

    const rendered = formatOutputs(cell)
    expect(rendered).toContain("<b>first</b>\n<b>second</b>")
    expect(rendered).toContain("first\nsecond")
    expect(rendered).toContain("first();\nsecond();")
    expect(rendered).toContain('"keep": "json"')
    expect(rendered).not.toContain('"first\\n"')
    expect(rendered).not.toContain('"<b>first</b>"')

    const detailed = await formatOutputsDetailed(cell)
    expect(detailed.rendered).toContain("<b>first</b>\n<b>second</b>")
    expect(detailed.rendered).not.toContain('"<b>first</b>"')
  })
})

describe("formatOutputs > MIME case handling", () => {
  it("recognizes uppercase image MIME types and omits their payload", () => {
    const rendered = formatOutputs(
      codeCell([
        {
          output_type: "display_data",
          data: { "IMAGE/PNG": "QUJDRA==" },
          metadata: {}
        }
      ])
    )

    expect(rendered).toContain("IMAGE/PNG")
    expect(rendered).toContain("omitted by default")
    expect(rendered).not.toContain("QUJDRA==")
  })
})

describe("formatOutputs > bounded JSON objects", () => {
  it("preserves an own __proto__ key without changing the bounded object's prototype", () => {
    const value = JSON.parse('{"__proto__":{"polluted":"yes"},"keep":1}') as Record<string, unknown>
    const rendered = formatOutputs(
      codeCell([
        {
          output_type: "display_data",
          data: { "application/json": value },
          metadata: {}
        }
      ]),
      { maxOutputChars: 4_000 }
    )

    expect(rendered).toContain('"__proto__": {')
    expect(rendered).toContain('"polluted": "yes"')
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
  })
})

describe("formatCellMarkdownDetailed > attachment names", () => {
  it("uses a safe basename for attachment filenames", async () => {
    const formatted = await formatCellMarkdownDetailed(
      {
        cell_type: "markdown",
        metadata: {},
        source: "![x](attachment:plot.png)",
        attachments: {
          "plot.png": {
            "image/png": "QUJD"
          }
        }
      },
      0,
      { output: { includeImages: true } }
    )
    expect(formatted.attachments[0]?.filename).toBe("plot.png")

    const unsafe = await formatCellMarkdownDetailed(
      {
        cell_type: "markdown",
        metadata: {},
        source: "![x](attachment:evil.png)",
        attachments: JSON.parse(
          '{"evil.png":{"image/png":"QUJD"},"../evil]\\n.png":{"image/png":"QUJD"}}'
        )
      },
      0,
      { output: { includeImages: true } }
    )
    expect(unsafe.attachments.map((attachment) => attachment.filename ?? "")).toContain("evil].png")
    expect(unsafe.attachments.every((attachment) => !(attachment.filename ?? "").includes("/"))).toBe(true)
    expect(unsafe.attachments.every((attachment) => !(attachment.filename ?? "").includes("\\"))).toBe(true)
    expect(unsafe.attachments.every((attachment) => !/[\r\n]/.test(attachment.filename ?? ""))).toBe(true)
  })
})

describe("normalizeMimeValue", () => {
  it("matches nbformat's case-sensitive JSON MIME check", () => {
    expect(normalizeMimeValue("application/json", ["a", "b"])).toEqual(["a", "b"])
    expect(normalizeMimeValue("APPLICATION/JSON", ["a", "b"])).toBe("ab")
    expect(normalizeMimeValue("application/ld+json", ["a", "b"])).toEqual(["a", "b"])
  })
})

describe("formatOutputs > malformed traceback", () => {
  it("ignores non-string traceback entries instead of throwing", () => {
    const cell = {
      ...codeCell([]),
      outputs: [
        {
          output_type: "error",
          ename: "ValueError",
          evalue: "boom",
          traceback: [1, null, "Traceback line one"]
        }
      ]
    }
    const rendered = formatOutputs(cell as never, {
      includeImages: false,
      maxOutputChars: 2_000,
      maxTracebackChars: 2_000
    })
    expect(rendered).toContain("Traceback line one")
    expect(rendered).not.toContain("text.replace")
  })
})

describe("formatCellMarkdown > metadata depth", () => {
  it("keeps metadata deeper than eight levels", () => {
    let value: Record<string, unknown> = { leaf: "deep-value" }
    for (let index = 0; index < 9; index += 1) {
      value = { nested: value }
    }
    const rendered = formatCellMarkdown(
      { ...codeCell([]), metadata: value },
      0,
      { includeMetadata: true, maxSourceChars: 12_000 }
    )
    expect(rendered).toContain("deep-value")
  })
})

describe("formatCellMarkdown > metadata bounding", () => {
  it("bounds the metadata structure before invoking whole-value JSON serialization", () => {
    const metadata = JSON.parse('{"blob":{}}') as Record<string, unknown>
    let wholeValueSerializations = 0
    Object.defineProperty(metadata["blob"], "toJSON", {
      value: () => {
        wholeValueSerializations += 1
        return "x".repeat(1_000_000)
      }
    })

    const rendered = formatCellMarkdown(
      { ...codeCell([]), metadata },
      0,
      { includeMetadata: true, maxSourceChars: 200 }
    )

    expect(wholeValueSerializations).toBe(0)
    expect(rendered).toContain("Metadata:")
    expect(rendered.length).toBeLessThan(2_000)
    expect(rendered).not.toContain("x".repeat(1_000))
  })
})
