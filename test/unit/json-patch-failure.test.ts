import { describe, expect, it } from "bun:test"
import { JsonPatchFailure } from "../../src/utils/json-patch-failure.js"

describe("JsonPatchFailure", () => {
  it("formats a reason-only message and preserves the failure metadata", () => {
    const failure = new JsonPatchFailure("overlapping-edits")
    expect(failure).toBeInstanceOf(Error)
    expect(failure.name).toBe("JsonPatchFailure")
    expect(failure.reason).toBe("overlapping-edits")
    expect(failure.detail).toBeUndefined()
    expect(failure.message).toBe(
      "the notebook cannot be serialized without changing its values (overlapping-edits)"
    )
  })

  it("includes the detail in the message when present", () => {
    const failure = new JsonPatchFailure(
      "verification-failed",
      "patched JSON does not match the target values"
    )
    expect(failure.reason).toBe("verification-failed")
    expect(failure.detail).toBe("patched JSON does not match the target values")
    expect(failure.message).toBe(
      "the notebook cannot be serialized without changing its values: patched JSON does not match the target values"
    )
  })
})
