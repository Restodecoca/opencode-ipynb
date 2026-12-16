import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import * as os from "node:os"
import * as path from "node:path"
import * as fs from "node:fs"
import { makeNotebookFileService } from "../../src/services/notebook-file/NotebookFileService.js"

const fileSvc = makeNotebookFileService()

const makeTmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-lock-"))

const runEff = <A, E>(eff: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(eff) as Promise<A>

describe("NotebookFileService.withFileLock > concurrency", () => {
  it("serializes N concurrent critical sections on the same file", async () => {
    const dir = makeTmpDir()
    const file = path.join(dir, "x.ipynb")
    fs.writeFileSync(file, "")
    try {
      const N = 20
      const critical: Array<{ start: number; end: number }> = []

      const promises: Array<Promise<void>> = []
      for (let i = 0; i < N; i++) {
        promises.push(
          runEff(
            fileSvc.withFileLock(
              file,
              Effect.gen(function* () {
                const start = performance.now()
                yield* Effect.sleep(50)
                const end = performance.now()
                critical.push({ start, end })
              })
            )
          )
        )
      }
      await Promise.all(promises)

      critical.sort((a, b) => a.start - b.start)
      let maxOverlap = 0
      for (let i = 1; i < critical.length; i++) {
        const prev = critical[i - 1]
        const cur = critical[i]
        if (!prev || !cur) continue
        const overlap = Math.max(0, prev.end - cur.start)
        if (overlap > maxOverlap) maxOverlap = overlap
      }
      expect(maxOverlap).toBeLessThanOrEqual(1)
      expect(critical.length).toBe(N)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("shares the same lock across service instances (one per tool call)", async () => {
    const dir = makeTmpDir()
    const file = path.join(dir, "shared.ipynb")
    fs.writeFileSync(file, "")
    const svcA = makeNotebookFileService()
    const svcB = makeNotebookFileService()
    try {
      const critical: Array<{ start: number; end: number }> = []
      const section = () =>
        Effect.gen(function* () {
          const start = performance.now()
          yield* Effect.sleep(60)
          critical.push({ start, end: performance.now() })
        })
      await Promise.all([
        runEff(svcA.withFileLock(file, section())),
        runEff(svcB.withFileLock(file, section()))
      ])
      critical.sort((a, b) => a.start - b.start)
      const first = critical[0]
      const second = critical[1]
      expect(first).toBeDefined()
      expect(second).toBeDefined()
      expect(second!.start).toBeGreaterThanOrEqual(first!.end - 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not block on different files", async () => {
    const dir = makeTmpDir()
    const fileA = path.join(dir, "a.ipynb")
    const fileB = path.join(dir, "b.ipynb")
    fs.writeFileSync(fileA, "")
    fs.writeFileSync(fileB, "")
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    let entered = 0
    let markBothEntered!: () => void
    const bothEntered = new Promise<void>((resolve) => {
      markBothEntered = resolve
    })
    const section = (gate: Promise<void>) =>
      Effect.gen(function* () {
        entered += 1
        if (entered === 2) markBothEntered()
        yield* Effect.promise(() => gate)
      })
    let released = false
    const releaseBoth = (): void => {
      if (released) return
      released = true
      releaseA()
      releaseB()
    }
    try {
      const run = Promise.all([
        runEff(fileSvc.withFileLock(fileA, section(gateA))),
        runEff(fileSvc.withFileLock(fileB, section(gateB)))
      ])
      let timeout: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        bothEntered.then(() => "both" as const),
        new Promise<"timeout">((resolve) => {
          timeout = setTimeout(() => resolve("timeout"), 2_000)
        })
      ])
      if (timeout !== undefined) clearTimeout(timeout)
      releaseBoth()
      await run
      expect(outcome).toBe("both")
      expect(entered).toBe(2)
    } finally {
      releaseBoth()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("releases the lock even when the program fails", async () => {
    const dir = makeTmpDir()
    const file = path.join(dir, "x.ipynb")
    fs.writeFileSync(file, "")
    try {
      const failing = fileSvc.withFileLock(
        file,
        Effect.fail(new Error("boom") as never)
      )
      await expect(runEff(failing)).rejects.toThrow("boom")

      const start = Date.now()
      const ok = fileSvc.withFileLock(file, Effect.sync(() => "ok"))
      const result = await Promise.race([
        runEff(ok),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("lock not released within 1s")), 1000)
        )
      ])
      const elapsed = Date.now() - start
      expect(elapsed).toBeLessThan(500)
      expect(result).toBe("ok")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
