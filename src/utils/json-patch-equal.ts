import { isPlainObject, JsonValueError } from "./json-patch-model.js"

export const jsonEqual = (left: unknown, right: unknown): boolean => {
  if (typeof left === "number" && typeof right === "number") {
    return Object.is(left, right)
  }
  if (left === right) return true
  if (left === null || right === null) return false
  if (typeof left !== typeof right) return false
  const leftIsArray = Array.isArray(left)
  if (leftIsArray !== Array.isArray(right)) return false
  if (leftIsArray) {
    const a = left as ReadonlyArray<unknown>
    const b = right as ReadonlyArray<unknown>
    if (a.length !== b.length) return false
    return a.every((item, index) => jsonEqual(item, b[index]))
  }
  if (typeof left === "object") {
    if (!isPlainObject(left) || !isPlainObject(right as object)) return false
    const leftKeys = Object.keys(left as object)
    const rightKeys = Object.keys(right as object)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        jsonEqual(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key]
        )
    )
  }
  return false
}

const canonicalNumber = (value: number): string => {
  if (Number.isNaN(value)) return "number:NaN"
  if (Object.is(value, -0)) return "number:-0"
  if (!Number.isFinite(value)) return `number:${String(value)}`
  return `number:${JSON.stringify(value)}`
}

export const canonicalJson = (value: unknown): string => {
  if (value === null) return "null"
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") return canonicalNumber(value)
  if (typeof value !== "object") {
    throw new JsonValueError(
      `value of type ${typeof value} cannot be represented in JSON`
    )
  }
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (let index = 0; index < value.length; index += 1) {
      parts.push(canonicalJson(value[index]))
    }
    return `[${parts.join(",")}]`
  }
  if (!isPlainObject(value)) {
    throw new JsonValueError("only plain objects can be represented in JSON")
  }
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`
}
