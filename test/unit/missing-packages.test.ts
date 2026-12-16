import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { extractImportNames, isRelativeImport, isStdlibModule } from "../../src/utils/imports.js"
import { analyzeMissingPackages } from "../../src/services/NotebookInspectService.js"
import { NotebookSchema } from "../../src/domain/notebook.js"
import type { NotebookRaw } from "../../src/domain/notebook.js"
import { resolvePythonExecutable } from "../helpers.js"

const pythonPath = resolvePythonExecutable() ?? "python"

const makeNotebook = (sources: ReadonlyArray<string>): NotebookRaw => {
  return NotebookSchema.parse({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" }
    },
    cells: sources.map((source) => ({
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source
    }))
  }) as NotebookRaw
}

describe("isStdlibModule", () => {
  it("returns true for stdlib names", () => {
    expect(isStdlibModule("os")).toBe(true)
    expect(isStdlibModule("json")).toBe(true)
    expect(isStdlibModule("pathlib")).toBe(true)
    expect(isStdlibModule("collections")).toBe(true)
  })

  it("returns false for third-party names", () => {
    expect(isStdlibModule("numpy")).toBe(false)
    expect(isStdlibModule("pandas")).toBe(false)
    expect(isStdlibModule("sklearn")).toBe(false)
  })
})

describe("isRelativeImport", () => {
  it("returns true for dotted imports", () => {
    expect(isRelativeImport(".")).toBe(true)
    expect(isRelativeImport("..")).toBe(true)
    expect(isRelativeImport("./helpers")).toBe(true)
  })

  it("returns false for absolute imports", () => {
    expect(isRelativeImport("numpy")).toBe(false)
    expect(isRelativeImport("os")).toBe(false)
  })
})

describe("extractImportNames", () => {
  it("extracts a single 'import X' line", () => {
    expect(extractImportNames("import numpy as np")).toEqual(["numpy"])
  })

  it("extracts the source module from a 'from X import Y' line", () => {
    expect(extractImportNames("from pandas import DataFrame")).toEqual(["pandas"])
  })

  it("extracts the root source module from a dotted from-import", () => {
    expect(extractImportNames("from sklearn.linear_model import LinearRegression")).toEqual(["sklearn"])
  })

  it("skips comment lines", () => {
    expect(extractImportNames("# import numpy\nimport pandas")).toEqual(["pandas"])
  })

  it("returns an empty array when no imports are present", () => {
    expect(extractImportNames("x = 1\nprint(x)")).toEqual([])
  })

  it("handles multiple imports in one cell", () => {
    const src = "import numpy\nimport pandas as pd\nfrom sklearn import svm"
    expect(extractImportNames(src).sort()).toEqual(["numpy", "pandas", "sklearn"])
  })
})

describe("analyzeMissingPackages", () => {
  const fakeCheckImport = (
    map: Record<string, boolean>
  ): ((pythonPath: string, module: string) => Effect.Effect<{ name: string; available: boolean; detail: string }, never>) =>
  (_p: string, module: string) =>
    Effect.succeed({
      name: module,
      available: map[module] ?? false,
      detail: map[module] ? "ok" : "ModuleNotFoundError"
    })

  it("returns no warnings when all imports are stdlib", async () => {
    const nb = makeNotebook(["import os\nimport json"])
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(nb, { pythonPath, checkImport: fakeCheckImport({}) })
    )
    expect(warnings).toEqual([])
  })

  it("flags a third-party import that is not importable", async () => {
    const nb = makeNotebook(["import totally_missing_package"])
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(nb, { pythonPath, checkImport: fakeCheckImport({}) })
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("totally_missing_package")
    expect(warnings[0]).toContain("not importable")
  })

  it("does not flag a third-party import that IS importable", async () => {
    const nb = makeNotebook(["import numpy"])
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(nb, { pythonPath, checkImport: fakeCheckImport({ numpy: true }) })
    )
    expect(warnings).toEqual([])
  })

  it("deduplicates imports across cells (one check per package name)", async () => {
    const nb = makeNotebook([
      "import numpy",
      "import numpy as np"
    ])
    let calls = 0
    const tracker = (_p: string, _m: string) => {
      calls++
      return Effect.succeed({ name: "numpy", available: true, detail: "ok" })
    }
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(nb, { pythonPath, checkImport: tracker })
    )
    expect(calls).toBe(1)
    expect(warnings).toEqual([])
  })

  it("reports the cell index where the missing import appears", async () => {
    const nb = makeNotebook([
      "import os",
      "import definitely_not_here"
    ])
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(nb, { pythonPath, checkImport: fakeCheckImport({}) })
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/^cell 1:/)
  })

  it("ignores markdown and raw cells when scanning imports", async () => {
    const nb = NotebookSchema.parse({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
        language_info: { name: "python" }
      },
      cells: [
        { cell_type: "markdown", metadata: {}, source: "import numpy" },
        { cell_type: "raw", metadata: {}, source: "import pandas" }
      ]
    }) as NotebookRaw
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(nb, { pythonPath, checkImport: fakeCheckImport({}) })
    )
    expect(warnings).toEqual([])
  })

  it("runs import checks with a concurrency bound of 4", async () => {
    const sources = [
      "import alpha",
      "import bravo",
      "import charlie",
      "import delta",
      "import echo"
    ]
    const nb = makeNotebook(sources)
    let active = 0
    let maxActive = 0
    let completed = 0
    const pending: Array<() => void> = []
    let released = false
    const releaseAll = (): void => {
      if (released) return
      released = true
      for (const finish of pending.splice(0)) finish()
    }
    let fallback: ReturnType<typeof setTimeout> | undefined
    const gatedCheck = (
      _p: string,
      name: string
    ): Effect.Effect<{ name: string; available: boolean; detail: string }, never> =>
      Effect.promise(
        () =>
          new Promise((resolve) => {
            active += 1
            maxActive = Math.max(maxActive, active)
            let finished = false
            const finish = (): void => {
              if (finished) return
              finished = true
              active -= 1
              completed += 1
              resolve({ name, available: true, detail: "ok" })
            }
            pending.push(finish)
            if (released) {
              finish()
              return
            }
            if (active === 4) queueMicrotask(releaseAll)
            if (fallback === undefined) {
              fallback = setTimeout(releaseAll, 0)
            }
          })
      )
    try {
      const warnings = await Effect.runPromise(
        analyzeMissingPackages(nb, { pythonPath, checkImport: gatedCheck })
      )
      expect(warnings).toEqual([])
      expect(maxActive).toBe(4)
      expect(completed).toBe(5)
    } finally {
      if (fallback !== undefined) clearTimeout(fallback)
    }
  })
  it("checks each root package once even when dotted submodules repeat", async () => {
    const notebook = NotebookSchema.parse({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: "import numpy\nimport numpy.linalg\nfrom numpy import ndarray"
        }
      ]
    })
    const checked: string[] = []
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(notebook, {
        pythonPath: "/usr/bin/python3",
        checkImport: (_python, name) =>
          Effect.sync(() => {
            checked.push(name)
            return { name, available: true, detail: "ok" }
          })
      })
    )
    expect(warnings).toEqual([])
    expect(checked).toEqual(["numpy"])
  })

  it("bounds the number of import checks and warns about skipped roots", async () => {
    const cells = Array.from({ length: 600 }, (_, i) => ({
      cell_type: "code" as const,
      metadata: {},
      execution_count: null,
      outputs: [],
      source: `import missing_pkg_${i}`
    }))
    const notebook = NotebookSchema.parse({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells
    })
    let checked = 0
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(notebook, {
        pythonPath: "/usr/bin/python3",
        checkImport: (_python, name) =>
          Effect.sync(() => {
            checked += 1
            return { name, available: true, detail: "ok" }
          })
      })
    )
    expect(checked).toBeLessThanOrEqual(500)
    expect(warnings.join("\n")).toContain("were not checked")
  })

  it("returns immediately when the caller aborts before checking", async () => {
    const notebook = NotebookSchema.parse({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: "import numpy"
        }
      ]
    })
    const controller = new AbortController()
    controller.abort()
    let checked = 0
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(notebook, {
        pythonPath: "/usr/bin/python3",
        checkImport: (_python, name) =>
          Effect.sync(() => {
            checked += 1
            return { name, available: true, detail: "ok" }
          }),
        signal: controller.signal
      })
    )
    expect(warnings).toEqual([])
    expect(checked).toBe(0)
  })

  it("does not turn an abort during the batch check into missing-package warnings", async () => {
    const notebook = NotebookSchema.parse({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: "import numpy"
        }
      ]
    })
    const controller = new AbortController()
    const warnings = await Effect.runPromise(
      analyzeMissingPackages(notebook, {
        pythonPath: "/usr/bin/python3",
        checkImport: (_python, name) =>
          Effect.succeed({ name, available: false, detail: "aborted" }),
        checkImports: (_python, modules) =>
          Effect.sync(() => {
            controller.abort()
            return modules.map((name) => ({
              name,
              available: false,
              detail: "aborted"
            }))
          }),
        signal: controller.signal
      })
    )
    expect(warnings).toEqual([])
  })

})
