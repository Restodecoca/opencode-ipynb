import { describe, expect, it } from "bun:test"
import {
  decodeAttachmentName,
  decodeAttachmentNameResult
} from "../../src/format/attachments/entities.js"
import { expandMarkdownAttachments } from "../../src/format/attachments/index.js"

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

  it("reports structured decode failures instead of conflating literals", () => {
    expect(decodeAttachmentNameResult("a%20b.png")).toEqual({
      ok: true,
      value: "a b.png"
    })
    expect(decodeAttachmentNameResult("plain.png")).toEqual({
      ok: true,
      value: "plain.png"
    })
    expect(decodeAttachmentNameResult("a%20%ZZ.png")).toMatchObject({
      ok: false,
      value: "a%20%ZZ.png",
      error: {
        kind: "malformed-percent-escape",
        index: 4,
        escape: "%ZZ"
      }
    })
    expect(decodeAttachmentNameResult("a%2.png")).toMatchObject({
      ok: false,
      value: "a%2.png",
      error: { kind: "malformed-percent-escape", index: 1, escape: "%2." }
    })
    expect(decodeAttachmentNameResult("trailing%")).toMatchObject({
      ok: false,
      value: "trailing%",
      error: { kind: "malformed-percent-escape", index: 8 }
    })
    expect(decodeAttachmentNameResult("plot%FF.png")).toMatchObject({
      ok: false,
      value: "plot%FF.png",
      error: { kind: "invalid-utf8", index: 4, bytes: [0xff] }
    })
    expect(decodeAttachmentNameResult("overlong%C0%AF.png")).toMatchObject({
      ok: false,
      value: "overlong%C0%AF.png",
      error: { kind: "invalid-utf8", index: 8, bytes: [0xc0, 0xaf] }
    })
    expect(decodeAttachmentNameResult("truncated%E2%82.png")).toMatchObject({
      ok: false,
      value: "truncated%E2%82.png",
      error: { kind: "invalid-utf8", index: 9, bytes: [0xe2, 0x82] }
    })
    expect(decodeAttachmentNameResult("a\\_b%20c.png")).toEqual({
      ok: true,
      value: "a_b c.png"
    })
    expect(decodeAttachmentNameResult("a\\_b%20c.png", false)).toEqual({
      ok: true,
      value: "a\\_b c.png"
    })
  })

  it("resolves encoded attachment names during markdown expansion", () => {
    const source = "![x](attachment:caf%C3%A9.png)"
    const expanded = expandMarkdownAttachments(source, (name) =>
      name === "caf\u00e9.png" ? "https://example.com/a.png" : undefined
    )
    expect(expanded).toBe("![x](https://example.com/a.png)")
  })

  it("leaves malformed or invalid-UTF-8 attachment destinations untouched", () => {
    for (const literal of [
      "![x](attachment:plot%FF.png)",
      "![x](attachment:a%20%ZZ.png)",
      "![x](attachment:a%2.png)",
      '<img src="attachment:plot%FF.png">'
    ]) {
      let calls = 0
      const expanded = expandMarkdownAttachments(literal, (name) => {
        calls += 1
        return name === "plot%FF.png" || name === "a%20%ZZ.png" || name === "a%2.png"
          ? "https://example.com/b.png"
          : undefined
      })
      expect(expanded, literal).toBe(literal)
      expect(calls, literal).toBe(0)
    }
  })
})
