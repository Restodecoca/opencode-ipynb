import { describe, expect, it } from "bun:test"
import { decodeAttachmentName } from "../../src/format/attachments-entities.js"
import { expandMarkdownAttachments } from "../../src/format/attachments.js"

describe("attachment name percent decoding", () => {
  it("decodes valid percent escapes including UTF-8 and keeps malformed input literal", () => {
    expect(decodeAttachmentName("a%20b.png")).toBe("a b.png")
    expect(decodeAttachmentName("caf%C3%A9.png")).toBe("caf\u00e9.png")
    expect(decodeAttachmentName("euro%E2%82%AC.png")).toBe("euro\u20ac.png")
    expect(decodeAttachmentName("plot%FF.png")).toBe("plot%FF.png")
    expect(decodeAttachmentName("a%20%ZZ.png")).toBe("a%20%ZZ.png")
    expect(decodeAttachmentName("a%2.png")).toBe("a%2.png")
    expect(decodeAttachmentName("plain.png")).toBe("plain.png")
  })

  it("resolves encoded attachment names during markdown expansion", () => {
    const source = "![x](attachment:caf%C3%A9.png)"
    const expanded = expandMarkdownAttachments(source, (name) =>
      name === "caf\u00e9.png" ? "https://example.com/a.png" : undefined
    )
    expect(expanded).toBe("![x](https://example.com/a.png)")
    const literal = "![x](attachment:plot%FF.png)"
    expect(
      expandMarkdownAttachments(literal, (name) =>
        name === "plot%FF.png" ? "https://example.com/b.png" : undefined
      )
    ).toBe("![x](https://example.com/b.png)")
  })
})
