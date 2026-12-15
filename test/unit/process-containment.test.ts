import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawn } from "node:child_process"
import { resolveContainedCommand, resolveContainmentMode } from "../../src/utils/process-containment.js"
import { killProcessTree } from "../../src/utils/process-tree.js"

const markerPids = (marker: string): number[] => {
  const result: number[] = []
  if (!fs.existsSync("/proc")) return result
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8")
      if (cmdline.includes(marker)) result.push(Number(entry))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return result
}

describe("process containment", () => {
  it("reports a containment mode", async () => {
    const mode = await resolveContainmentMode()
    expect([
      "linux-pidns",
      "windows-job",
      "macos-best-effort",
      "none"
    ]).toContain(mode)
    if (process.platform === "win32") {
      expect(mode).toBe("windows-job")
    } else if (process.platform === "darwin") {
      expect(mode).toBe("macos-best-effort")
    }
  })

  it.skipIf(process.platform !== "linux")("kills setsid descendants when the contained helper exits", async () => {
    const marker = `ipynb-containment-${process.pid}-${Date.now()}`
    const scriptFile = path.join(os.tmpdir(), `${marker}.sh`)
    fs.writeFileSync(scriptFile, "sleep 120\n")
    const script = `
      const { spawn } = require("node:child_process");
      const helper = spawn("sh", [${JSON.stringify(scriptFile)}], {
        stdio: "inherit"
      });
      helper.on("exit", (code) => process.exit(code ?? 0));
    `
    const contained = await resolveContainedCommand(process.execPath, ["-e", script])
    if (contained.containment !== "linux-pidns") {
      fs.rmSync(scriptFile, { force: true })
      return
    }
    const child = spawn(contained.command, [...contained.args], {
      cwd: process.cwd(),
      detached: process.platform !== "win32",
      stdio: "ignore"
    })
    const closed = new Promise<void>((resolve) => child.on("close", () => resolve()))
    try {
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        if (markerPids(scriptFile).length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const before = markerPids(scriptFile)
      expect(before.length).toBeGreaterThan(0)
      killProcessTree(child, "SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 150))
      killProcessTree(child, "SIGKILL")
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000))])
      const later = Date.now() + 1_500
      let survivors: number[] = before
      while (Date.now() < later) {
        survivors = markerPids(scriptFile)
        if (survivors.length === 0) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(survivors).toEqual([])
    } finally {
      killProcessTree(child, "SIGKILL")
      fs.rmSync(scriptFile, { force: true })
    }
  }, 20_000)
})
