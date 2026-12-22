import { describe, expect, it } from "bun:test"
import { toolDefinitions } from "../../src/registrations.js"
import { toV2Tool } from "../../src/plugin-v2.js"
import { runArgsSchema } from "../../src/tools/run.js"
import type { Plugin } from "@opencode/plugin"

interface JsonSchema {
  readonly type?: string | ReadonlyArray<string>
  readonly enum?: ReadonlyArray<unknown>
  readonly anyOf?: ReadonlyArray<JsonSchema>
  readonly not?: JsonSchema
  readonly required?: ReadonlyArray<string>
  readonly properties?: Record<string, JsonSchema>
  readonly additionalProperties?: boolean | JsonSchema
  readonly items?: JsonSchema
  readonly minimum?: number
  readonly maximum?: number
  readonly exclusiveMinimum?: number
  readonly exclusiveMaximum?: number
}

const schemaFor = (name: string): JsonSchema => {
  const registration = {
    name,
    definition: toolDefinitions[name]!,
    permission: undefined
  } as never
  const info = toV2Tool(
    { options: {}, location: { directory: "/tmp", project: { directory: "/tmp" } } } as unknown as Plugin.Context,
    registration
  )
  return info.input as unknown as JsonSchema
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const matchesType = (type: string, value: unknown): boolean => {
  switch (type) {
    case "object":
      return isPlainObject(value)
    case "array":
      return Array.isArray(value)
    case "string":
      return typeof value === "string"
    case "boolean":
      return typeof value === "boolean"
    case "null":
      return value === null
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    default:
      return true
  }
}

const validates = (schema: JsonSchema, value: unknown): boolean => {
  if (schema.not !== undefined && validates(schema.not, value)) return false
  if (
    schema.anyOf !== undefined &&
    !schema.anyOf.some((branch) => validates(branch, value))
  ) {
    return false
  }
  if (schema.type !== undefined) {
    const types = typeof schema.type === "string" ? [schema.type] : schema.type
    if (!types.some((type) => matchesType(type, value))) return false
  }
  if (
    schema.enum !== undefined &&
    !schema.enum.some((entry) => entry === value)
  ) {
    return false
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return false
    if (schema.maximum !== undefined && value > schema.maximum) return false
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      return false
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      return false
    }
  }
  const items = schema.items
  if (Array.isArray(value) && items !== undefined) {
    if (!value.every((entry) => validates(items, entry))) return false
  }
  if (isPlainObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) return false
    }
    const properties = schema.properties ?? {}
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key) && !validates(propertySchema, value[key])) {
        return false
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) return false
      }
    } else if (
      schema.additionalProperties !== undefined &&
      typeof schema.additionalProperties !== "boolean"
    ) {
      for (const key of Object.keys(value)) {
        if (
          !Object.hasOwn(properties, key) &&
          !validates(schema.additionalProperties, value[key])
        ) {
          return false
        }
      }
    }
  }
  return true
}

describe("generated schema expresses the runtime requirements", () => {
  it("enforces top-level required, type, bounds, enum, and additionalProperties constraints", () => {
    const schema = schemaFor("ipynb_run")
    expect(validates(schema, { mode: "all" })).toBe(false)
    expect(validates(schema, { filePath: 7, mode: "all" })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "bogus" })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "all", extra: true })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "all", cellIndex: -1 })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "cell", cellIndex: 1.5 })).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", mode: "cell", cellIndex: 0, start: 0 })
    ).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "cell", cellIndex: 0 })).toBe(true)
  })

  it("requires a cell or range selection for ipynb_read", () => {
    const schema = schemaFor("ipynb_read")
    expect(validates(schema, { filePath: "n.ipynb" })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", cellIndex: 0 })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", start: 0, end: 3 })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", start: 0 })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", cellIndex: 0, start: 0 })).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", cellIndex: 0, start: 0, end: 3 })
    ).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", cellIndex: 0, end: 3 })).toBe(false)
  })

  it("rejects an ipynb_outputs read without a cell index", () => {
    const schema = schemaFor("ipynb_outputs")
    expect(validates(schema, { filePath: "n.ipynb", operation: "read" })).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", operation: "read", cellIndex: 0 })
    ).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", operation: "list" })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", operation: "clear_all" })).toBe(true)
    expect(
      validates(schema, { filePath: "n.ipynb", operation: "clear_cell" })
    ).toBe(false)
  })

  it("accepts ipynb_outputs without operation because list is the default", () => {
    const schema = schemaFor("ipynb_outputs")
    expect(validates(schema, { filePath: "n.ipynb" })).toBe(true)
  })

  it("expresses the valid argument combinations for every run mode", () => {
    const schema = schemaFor("ipynb_run")
    expect(validates(schema, { filePath: "n.ipynb", mode: "cell", cellIndex: 0 })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", mode: "from", cellIndex: 2 })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", mode: "range", start: 0, end: 3 })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", mode: "all" })).toBe(true)

    expect(validates(schema, { filePath: "n.ipynb", mode: "cell" })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "from" })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "range", start: 0 })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "range", end: 3 })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "all", cellIndex: 0 })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "all", start: 0 })).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb", mode: "all", end: 3 })).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", mode: "cell", cellIndex: 0, start: 0 })
    ).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", mode: "cell", cellIndex: 0, end: 1 })
    ).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", mode: "from", cellIndex: 2, start: 2 })
    ).toBe(false)
    expect(
      validates(schema, {
        filePath: "n.ipynb",
        mode: "from",
        cellIndex: 2,
        start: 0,
        end: 1
      })
    ).toBe(false)
    expect(
      validates(schema, {
        filePath: "n.ipynb",
        mode: "range",
        start: 0,
        end: 3,
        cellIndex: 0
      })
    ).toBe(false)
  })

  it("rejects cross-mode argument combinations at the tool boundary", () => {
    const ok = (value: Record<string, unknown>): boolean =>
      runArgsSchema.safeParse(value).success
    expect(ok({ filePath: "n.ipynb", mode: "all" })).toBe(true)
    expect(ok({ filePath: "n.ipynb", mode: "cell", cellIndex: 0 })).toBe(true)
    expect(ok({ filePath: "n.ipynb", mode: "range", start: 0, end: 1 })).toBe(true)
    expect(ok({ filePath: "n.ipynb", mode: "all", cellIndex: 0 })).toBe(false)
    expect(ok({ filePath: "n.ipynb", mode: "cell", cellIndex: 0, start: 0 })).toBe(false)
    expect(ok({ filePath: "n.ipynb", mode: "range", start: 0, end: 1, cellIndex: 0 })).toBe(false)
    expect(ok({ filePath: "n.ipynb", mode: "range", start: 2, end: 1 })).toBe(false)
  })

  it("reports actionable validation messages for invalid run combinations", () => {
    const messages = (value: Record<string, unknown>): string[] => {
      const parsed = runArgsSchema.safeParse(value)
      if (parsed.success) return []
      return parsed.error.issues.map((issue) => issue.message)
    }
    expect(messages({ filePath: "n.ipynb", mode: "cell" })).toContain(
      "mode='cell' requires cellIndex"
    )
    expect(
      messages({ filePath: "n.ipynb", mode: "from", cellIndex: 0, start: 0 })
    ).toContain("mode='from' cannot be combined with start or end")
    expect(messages({ filePath: "n.ipynb", mode: "range", start: 0 })).toContain(
      "mode='range' requires both start and end"
    )
    expect(
      messages({ filePath: "n.ipynb", mode: "range", start: 0, end: 1, cellIndex: 0 })
    ).toContain("mode='range' cannot be combined with cellIndex")
    expect(
      messages({ filePath: "n.ipynb", mode: "range", start: 2, end: 1 })
    ).toContain("start (2) must be <= end (1)")
    expect(
      messages({ filePath: "n.ipynb", mode: "all", cellIndex: 0 })
    ).toContain(
      "mode='all' executes every code cell and cannot take cellIndex, start, or end"
    )
  })

  it("does not emit JSON Schema keywords the host cannot compile", () => {
    for (const name of ["ipynb_read", "ipynb_run", "ipynb_outputs", "ipynb_kernel"]) {
      expect(JSON.stringify(schemaFor(name))).not.toContain('"not"')
    }
  })

  it("requires a notebook for kernel controls and exactly one target for attach", () => {
    const schema = schemaFor("ipynb_kernel")
    expect(validates(schema, { action: "restart", filePath: "n.ipynb" })).toBe(true)
    expect(validates(schema, { action: "shutdown", filePath: "n.ipynb" })).toBe(true)
    expect(validates(schema, { action: "list" })).toBe(true)
    expect(validates(schema, { action: "status" })).toBe(true)
    expect(validates(schema, { action: "restart" })).toBe(false)
    expect(validates(schema, { action: "shutdown" })).toBe(false)
    expect(validates(schema, { action: "discover" })).toBe(true)
    for (const action of ["start", "interrupt", "detach"]) {
      expect(validates(schema, { action })).toBe(false)
      expect(validates(schema, { action, filePath: "n.ipynb" })).toBe(true)
    }
    const attach = { action: "attach", filePath: "n.ipynb" }
    const server = { serverUrl: "https://jupyter.example", kernelId: "a" }
    expect(validates(schema, attach)).toBe(false)
    expect(validates(schema, { ...attach, connectionFile: "/tmp/kernel-test.json" })).toBe(true)
    expect(validates(schema, { ...attach, ...server })).toBe(true)
    expect(validates(schema, { ...attach, ...server, connectionFile: "kernel.json" })).toBe(false)
    expect(validates(schema, { ...attach, connectionFile: "/tmp/kernel-test.json", serverUrl: null })).toBe(false)
    expect(validates(schema, { ...attach, connectionFile: "/tmp/kernel-test.json", kernelId: null })).toBe(false)
    const invalidServer = { ...attach, ...server, ...{ kernelId: server.kernelId } }
    expect(validates(schema, { ...invalidServer, kernelId: null })).toBe(false)
  })

  it("only accepts style for python exports", () => {
    const schema = schemaFor("ipynb_export")
    expect(
      validates(schema, { filePath: "n.ipynb", format: "python", style: "percent" })
    ).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", format: "markdown" })).toBe(true)
    expect(
      validates(schema, { filePath: "n.ipynb", format: "markdown", style: "percent" })
    ).toBe(false)
    expect(
      validates(schema, { filePath: "n.ipynb", format: "summary", style: "plain" })
    ).toBe(false)
  })

  it("leaves tools without conditional requirements unchanged", () => {
    const schema = schemaFor("ipynb_inspect")
    expect(schema.anyOf).toBeUndefined()
    expect(validates(schema, {})).toBe(false)
    expect(validates(schema, { filePath: "n.ipynb" })).toBe(true)
    expect(validates(schema, { filePath: "n.ipynb", extra: true })).toBe(false)
  })
})
