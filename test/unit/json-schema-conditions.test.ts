import { describe, expect, it } from "bun:test"
import { toolDefinitions } from "../../src/registrations.js"
import { toV2Tool } from "../../src/plugin-v2.js"
import { runArgsSchema } from "../../src/tools/run.js"
import type { Plugin } from "@opencode/plugin"

interface JsonSchema {
  readonly anyOf?: ReadonlyArray<Record<string, unknown>>
  readonly required?: ReadonlyArray<string>
  readonly properties?: Record<
    string,
    { readonly enum?: ReadonlyArray<string>; readonly type?: string }
  >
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

const validates = (
  schema: JsonSchema,
  value: Record<string, unknown>
): boolean => {
  const branches = schema.anyOf
  if (branches === undefined) return true
  return branches.some((branch) => {
    const required = (branch.required ?? []) as ReadonlyArray<string>
    for (const key of required) {
      if (!(key in value)) return false
    }
    const not = branch.not as
      | { required?: ReadonlyArray<string>; anyOf?: ReadonlyArray<{ required?: ReadonlyArray<string> }> }
      | undefined
    if (not?.required !== undefined && not.required.every((key) => key in value)) {
      return false
    }
    if (not?.anyOf !== undefined) {
      const excluded = not.anyOf.some((inner) =>
        (inner.required ?? []).every((key) => key in value)
      )
      if (excluded) return false
    }
    const properties = branch.properties as
      | Record<string, { enum?: ReadonlyArray<string>; type?: string }>
      | undefined
    if (properties !== undefined) {
      for (const [key, constraint] of Object.entries(properties)) {
        if (key in value) {
          if (
            constraint.enum !== undefined &&
            !constraint.enum.includes(String(value[key]))
          ) {
            return false
          }
          if (constraint.type === "null" && value[key] !== null) return false
        }
      }
    }
    return true
  })
}

describe("generated schema expresses the runtime requirements", () => {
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

  it("requires a file path only for kernel restart and shutdown", () => {
    const schema = schemaFor("ipynb_kernel")
    expect(validates(schema, { action: "restart", filePath: "n.ipynb" })).toBe(true)
    expect(validates(schema, { action: "shutdown", filePath: "n.ipynb" })).toBe(true)
    expect(validates(schema, { action: "list" })).toBe(true)
    expect(validates(schema, { action: "status" })).toBe(true)
    expect(validates(schema, { action: "restart" })).toBe(false)
    expect(validates(schema, { action: "shutdown" })).toBe(false)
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
  })
})
