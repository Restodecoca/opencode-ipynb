import { describe, expect, it } from "bun:test"
import {
  errorCode,
  isMissingPathError,
  isPermissionError,
  isProcessGoneError
} from "../../src/utils/fs/fs-errors.js"

const coded = (code: string): Error & { code: string } =>
  Object.assign(new Error(`failure ${code}`), { code })

describe("fs-errors", () => {
  it("reads errno codes from error-like values", () => {
    expect(errorCode(coded("ENOENT"))).toBe("ENOENT")
    expect(errorCode({ code: "EPERM" })).toBe("EPERM")
    expect(errorCode({ code: undefined })).toBeUndefined()
    expect(errorCode({})).toBeUndefined()
    expect(errorCode(new Error("plain"))).toBeUndefined()
    expect(errorCode(null)).toBeUndefined()
    expect(errorCode(undefined)).toBeUndefined()
    expect(errorCode("ENOENT")).toBeUndefined()
    expect(errorCode(42)).toBeUndefined()
  })

  it("classifies missing paths as ENOENT or ENOTDIR", () => {
    expect(isMissingPathError(coded("ENOENT"))).toBe(true)
    expect(isMissingPathError(coded("ENOTDIR"))).toBe(true)
    expect(isMissingPathError(coded("EACCES"))).toBe(false)
    expect(isMissingPathError(coded("EPERM"))).toBe(false)
    expect(isMissingPathError(coded("ESRCH"))).toBe(false)
    expect(isMissingPathError(new Error("no code"))).toBe(false)
    expect(isMissingPathError(null)).toBe(false)
    expect(isMissingPathError(undefined)).toBe(false)
  })

  it("classifies permission failures as EACCES or EPERM", () => {
    expect(isPermissionError(coded("EACCES"))).toBe(true)
    expect(isPermissionError(coded("EPERM"))).toBe(true)
    expect(isPermissionError(coded("ENOENT"))).toBe(false)
    expect(isPermissionError(coded("ESRCH"))).toBe(false)
    expect(isPermissionError(new Error("no code"))).toBe(false)
    expect(isPermissionError(undefined)).toBe(false)
  })

  it("classifies process-gone failures as ESRCH", () => {
    expect(isProcessGoneError(coded("ESRCH"))).toBe(true)
    expect(isProcessGoneError(coded("ENOENT"))).toBe(false)
    expect(isProcessGoneError(coded("EPERM"))).toBe(false)
    expect(isProcessGoneError(new Error("no code"))).toBe(false)
    expect(isProcessGoneError(null)).toBe(false)
  })
})
