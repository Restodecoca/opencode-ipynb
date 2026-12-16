import { describe, expect, it } from "bun:test"
import { applyEdits, patchJsonTextDetailed, type JsonTextStyle } from "../../src/utils/json-patch/index.js"

describe("applyEdits", () => {
  it("splices non-overlapping edits in sorted order even when given unsorted", () => {
    expect(
      applyEdits("0123456789", [
        { start: 8, end: 9, text: "B" },
        { start: 2, end: 3, text: "A" }
      ])
    ).toBe("01A34567B9")
  })

  it("keeps a late edit last when the pair is sorted but unsorted in the input", () => {
    expect(
      applyEdits("0123456789", [
        { start: 10, end: 20, text: "A" },
        { start: 5, end: 6, text: "B" }
      ])
    ).toBe("01234B6789A")
  })

  it("accepts adjacent edits whose boundaries touch", () => {
    expect(
      applyEdits("abcd", [
        { start: 0, end: 2, text: "X" },
        { start: 2, end: 4, text: "Y" }
      ])
    ).toBe("XY")
  })

  it("rejects a sorted overlapping pair", () => {
    expect(
      applyEdits("0123456789", [
        { start: 1, end: 5, text: "X" },
        { start: 4, end: 7, text: "Y" }
      ])
    ).toBeUndefined()
  })

  it("rejects an overlapping pair after sorting", () => {
    expect(
      applyEdits("0123456789", [
        { start: 4, end: 7, text: "Y" },
        { start: 1, end: 5, text: "X" }
      ])
    ).toBeUndefined()
  })

  it("breaks equal starts by end, letting a shorter edit that ends first apply", () => {
    expect(
      applyEdits("0123456789", [
        { start: 5, end: 10, text: "A" },
        { start: 5, end: 5, text: "B" }
      ])
    ).toBe("01234BA")
  })

  it("rejects an arbitrary unsorted list containing any overlap", () => {
    const edits = Array.from({ length: 40 }, (_, index) => ({
      start: index * 3,
      end: index * 3 + 5,
      text: String(index)
    })).reverse()
    expect(applyEdits("x".repeat(200), edits)).toBeUndefined()
  })

  it("rejects an edit whose end is before its start", () => {
    expect(
      applyEdits("abc", [{ start: 2, end: 1, text: "X" }])
    ).toBeUndefined()
  })

  it("rejects every arbitrary unsorted list that contains an overlap", () => {
    let state = 12345
    const rnd = (): number => {
      state = (state * 1664525 + 1013904223) >>> 0
      return state / 4294967296
    }
    for (let round = 0; round < 200; round += 1) {
      const edits = Array.from({ length: 20 }, (_, index) => {
        const start = Math.floor(rnd() * 200)
        return {
          start,
          end: start + 1 + Math.floor(rnd() * 20),
          text: String(index)
        }
      })
      const ordered = [...edits].sort(
        (a, b) => a.start - b.start || a.end - b.end
      )
      const overlaps = ordered.some(
        (edit, index) => index > 0 && edit.start < ordered[index - 1]!.end
      )
      const result = applyEdits("x".repeat(300), edits)
      expect(result === undefined).toBe(overlaps)
    }
  })

  it("returns the text untouched for an empty edit list", () => {
    expect(applyEdits("abc", [])).toBe("abc")
  })
})

describe("patchJsonTextDetailed > key insertion order", () => {
  it("inserts integer-like keys in numeric order before string keys", () => {
    const style: JsonTextStyle = {
      unit: " ",
      newline: "\n",
      itemSeparator: ", ",
      keySeparator: ": ",
      ensureAscii: false
    }
    const text = `{\n "m": {\n  "b": 1\n }\n}\n`
    const out = patchJsonTextDetailed(
      text,
      { m: { "2": 2, "10": 10, b: 1 } },
      { style }
    )
    expect(out.reason).toBeUndefined()
    expect(out.text).toContain('"m": {\n  "2": 2,\n  "10": 10,\n  "b": 1\n }')
  })
})

describe("patchJsonTextDetailed > linear object insertion", () => {
  const style: JsonTextStyle = {
    unit: " ",
    newline: "\n",
    itemSeparator: ", ",
    keySeparator: ": ",
    ensureAscii: false
  }

  it("does not repeatedly scan nested compact subtrees for newlines", () => {
    const depth = 300
    const padding = "x".repeat(2_000)
    let value: unknown = { leaf: 1 }
    for (let index = 0; index < depth; index += 1) {
      value = { padding, next: value }
    }
    const text = JSON.stringify(value)
    const next = JSON.parse(text) as Record<string, unknown>
    let cursor = next
    for (let index = 0; index < depth; index += 1) {
      cursor = cursor["next"] as Record<string, unknown>
    }
    cursor["leaf"] = 2

    const boxed = new String(text)
    let characterReads = 0
    Object.defineProperty(boxed, "charCodeAt", {
      value: (index: number) => {
        characterReads += 1
        return text.charCodeAt(index)
      }
    })
    const started = process.cpuUsage()
    const result = patchJsonTextDetailed(boxed as unknown as string, next, { style })
    const used = process.cpuUsage(started)
    const elapsed = (used.user + used.system) / 1000

    expect(result.reason).toBeUndefined()
    expect(JSON.parse(result.text!)).toEqual(next)
    expect(characterReads).toBeLessThan(text.length * 4)
    expect(elapsed).toBeLessThan(300)
  })
})
