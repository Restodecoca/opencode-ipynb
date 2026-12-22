import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import {
  buildServices,
  disposeSharedKernelManager
} from "../../src/services/index.js"
import type { ToolContext } from "../../src/tool.js"

const base = {
  sessionID: "test",
  messageID: "test",
  agent: "test",
  directory: process.cwd(),
  worktree: process.cwd(),
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {}
}

const contextFor = (scope: object, pluginOptions?: unknown): ToolContext =>
  ({
    ...base,
    pluginScope: scope,
    ...(pluginOptions === undefined ? {} : { pluginOptions })
  }) as unknown as ToolContext

describe("kernel manager lifecycle", () => {
  it("isolates kernel targets of different sessions in the same plugin directory", async () => {
    const scope = {}
    const first = contextFor(scope)
    const second = { ...first, sessionID: "other-session" }
    const manager = buildServices(first).kernel
    expect(buildServices(second).kernel).not.toBe(manager)
    expect(buildServices(first).kernel).toBe(manager)
    await disposeSharedKernelManager(scope)
  })

  it("disposes the managers of a scope and hands out fresh ones afterwards", async () => {
    const scopeA = {}
    const scopeB = {}
    const ctxA = contextFor(scopeA)
    const ctxB = contextFor(scopeB)
    const managerA = buildServices(ctxA).kernel
    const managerB = buildServices(ctxB).kernel
    expect(buildServices(ctxA).kernel).toBe(managerA)
    expect(managerB).not.toBe(managerA)

    let disposedA = 0
    ;(managerA as unknown as { disposeAll: () => Effect.Effect<void> }).disposeAll =
      () => {
        disposedA += 1
        return Effect.void
      }

    await disposeSharedKernelManager(scopeA)
    expect(disposedA).toBe(1)
    const freshA = buildServices(ctxA).kernel
    expect(freshA).not.toBe(managerA)
    expect(buildServices(ctxB).kernel).toBe(managerB)

    await disposeSharedKernelManager()
    expect(buildServices(ctxB).kernel).not.toBe(managerB)
  })

  it("retires the stale manager when options for the same directory change", async () => {
    const scope = {}
    const oldManager = buildServices(
      contextFor(scope, { defaultTimeoutMs: 5_000 })
    ).kernel
    let retired = 0
    ;(oldManager as unknown as { retire?: () => Effect.Effect<void> }).retire =
      () => {
        retired += 1
        return Effect.void
      }
    const newManager = buildServices(
      contextFor(scope, { defaultTimeoutMs: 6_000 })
    ).kernel
    expect(newManager).not.toBe(oldManager)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(retired).toBe(1)
    expect(
      buildServices(contextFor(scope, { defaultTimeoutMs: 6_000 })).kernel
    ).toBe(newManager)
    await disposeSharedKernelManager(scope)
  })

  it("retires the stale manager when warm kernel lifecycle options change", async () => {
    const scope = {}
    const oldManager = buildServices(
      contextFor(scope, { warmKernelIdleTimeoutMs: 1_000 })
    ).kernel
    let retired = 0
    ;(oldManager as unknown as { retire?: () => Effect.Effect<void> }).retire =
      () => {
        retired += 1
        return Effect.void
      }
    const nextManager = buildServices(
      contextFor(scope, {
        warmKernelIdleTimeoutMs: 1_000,
        warmKernelMaxKernels: 2
      })
    ).kernel
    expect(nextManager).not.toBe(oldManager)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(retired).toBe(1)
    expect(
      buildServices(
        contextFor(scope, {
          warmKernelIdleTimeoutMs: 1_000,
          warmKernelMaxKernels: 2
        })
      ).kernel
    ).toBe(nextManager)
    await disposeSharedKernelManager(scope)
  })

  it("retires an undefined-session manager when options change in the same directory", async () => {
    const scope = {}
    const ctx = (defaultTimeoutMs: number) => ({
      ...contextFor(scope, { defaultTimeoutMs }),
      sessionID: undefined as unknown as string
    }) as ToolContext
    const oldManager = buildServices(ctx(5_000)).kernel
    let retired = 0
    ;(oldManager as unknown as { retire?: () => Effect.Effect<void> }).retire =
      () => {
        retired += 1
        return Effect.void
      }
    const nextManager = buildServices(ctx(6_000)).kernel
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(nextManager).not.toBe(oldManager)
    expect(retired).toBe(1)
    expect(buildServices(ctx(6_000)).kernel).toBe(nextManager)
    await disposeSharedKernelManager(scope)
  })

  it("keeps managers for different working directories in the same scope", async () => {
    const scope = {}
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-scope-a-"))
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-scope-b-"))
    try {
      const ctxA = { ...contextFor(scope), directory: dirA, sessionID: "scope-a" } as ToolContext
      const ctxB = { ...contextFor(scope), directory: dirB, sessionID: "scope-b" } as ToolContext
      const managerA = buildServices(ctxA).kernel
      const managerB = buildServices(ctxB).kernel
      expect(managerB).not.toBe(managerA)
      expect(buildServices(ctxA).kernel).toBe(managerA)
    } finally {
      await disposeSharedKernelManager(scope)
      fs.rmSync(dirA, { recursive: true, force: true })
      fs.rmSync(dirB, { recursive: true, force: true })
    }
  })

  it("retires the same session's manager when its directory changes", async () => {
    const scope = {}
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-scope-a-"))
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-scope-b-"))
    try {
      const ctxA = { ...contextFor(scope), directory: dirA } as ToolContext
      const oldManager = buildServices(ctxA).kernel
      let retired = 0
      ;(oldManager as unknown as { retire?: () => Effect.Effect<void> }).retire =
        () => {
          retired += 1
          return Effect.void
        }
      const ctxB = { ...contextFor(scope), directory: dirB } as ToolContext
      const nextManager = buildServices(ctxB).kernel
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(nextManager).not.toBe(oldManager)
      expect(retired).toBe(1)
      expect(buildServices(ctxB).kernel).toBe(nextManager)
    } finally {
      await disposeSharedKernelManager(scope)
      fs.rmSync(dirA, { recursive: true, force: true })
      fs.rmSync(dirB, { recursive: true, force: true })
    }
  })

  it("retire disposes a manager and rejects later execution", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-retire-"))
    const manager = buildServices(contextFor({})).kernel
    try {
      expect(typeof manager.retire).toBe("function")
      await Effect.runPromise(manager.retire!())
      const exit = await Effect.runPromiseExit(
        manager.execute(path.join(dir, "n.ipynb"), {
          mode: "all",
          timeoutMs: 1_000
        } as never)
      )
      expect(exit._tag).toBe("Failure")
    } finally {
      await disposeSharedKernelManager()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("disposing an unknown scope is a no-op", async () => {
    const manager = buildServices(contextFor({})).kernel
    await disposeSharedKernelManager({})
    expect(buildServices(contextFor({})).kernel).not.toBe(manager)
  })
})
