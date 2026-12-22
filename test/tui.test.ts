import { describe, expect, test } from "bun:test"
import solidPlugin from "@opentui/solid/bun-plugin"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { isKernelEventForSession, kernelSidebarText, kernelStatusText, visibleKernel } from "../src/tui-state.js"

describe("kernel TUI state", () => {
  test("hides the footer when no notebook is selected", () => {
    expect(visibleKernel(undefined, "/project/a.ipynb")).toBeUndefined()
  })

  test("shows the selected notebook and hides other notebooks", () => {
    const kernel = {
      filePath: "/project/a.ipynb",
      kind: "managed" as const,
      status: "idle" as const
    }
    expect(visibleKernel(kernel, "/project/a.ipynb")).toBe(kernel)
    expect(visibleKernel(kernel, "/project/b.ipynb")).toBeUndefined()
  })

  test("routes invalidation only to the matching session", () => {
    expect(isKernelEventForSession("session-a", "session-b")).toBe(false)
    expect(isKernelEventForSession("session-a", "session-a")).toBe(true)
  })

  test("shows concise session status for a selected notebook", () => {
    const kernel = {
      filePath: "/project/a.ipynb",
      kind: "managed" as const,
      status: "busy" as const,
      languageVersion: "3.12.2",
      kernelSession: "session-123456789"
    }
    expect(visibleKernel(kernel, "/project/b.ipynb")).toBeUndefined()
    expect(kernelStatusText(kernel)).toBe("a.ipynb · Python 3.12.2 · #session-1234 · managed · busy")
  })

  test("shows connected and disconnected kernels in the sidebar", () => {
    expect(kernelSidebarText({
      filePath: "/project/a.ipynb",
      kind: "server" as const,
      status: "idle" as const
    })).toBe("a.ipynb · connected · server")
    expect(kernelSidebarText({
      filePath: "/project/b.ipynb",
      kind: "attached" as const,
      status: "disconnected" as const
    })).toBe("b.ipynb · disconnected · attached")
  })

  test("builds the TUI through the Solid transform so dynamic props stay reactive", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-ipynb-tui-build-"))
    try {
      const result = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "../src/tui.tsx")],
        target: "bun",
        outdir: dir,
        plugins: [solidPlugin],
        external: [
          "effect",
          "@opencode/plugin",
          "@opencode/plugin/tui",
          "@opencode/plugin/rpc",
          "@opentui/solid",
          "@opentui/core",
          "solid-js"
        ]
      })
      expect(result.success).toBe(true)
      const text = await Bun.file(path.join(dir, "tui.js")).text()
      expect(text).toContain("get when()")
      expect(text).not.toContain("when: snapshot()?.enabled")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
