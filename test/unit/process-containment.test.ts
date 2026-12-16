import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { resolveContainedCommand, resolveContainmentMode } from "../../src/utils/process/process-containment.js"
import { killProcessTree } from "../../src/utils/process/process-tree.js"

const linuxContainmentMode =
  process.platform === "linux" ? await resolveContainmentMode() : "none"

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

  it.skipIf(linuxContainmentMode !== "linux-pidns")("maps the invoking uid and gid into the Linux user namespace", async () => {
    const script = `
      const fs = require("node:fs");
      process.stdout.write(JSON.stringify({
        uid: process.getuid(),
        gid: process.getgid(),
        pid: process.pid,
        uidMap: fs.readFileSync("/proc/self/uid_map", "utf8").trim(),
        gidMap: fs.readFileSync("/proc/self/gid_map", "utf8").trim()
      }));
    `
    const contained = await resolveContainedCommand(process.execPath, ["-e", script])
    expect(contained.containment).toBe("linux-pidns")
    expect(contained.args).toContain("--map-current-user")
    expect(contained.args).toContain("--kill-child=SIGKILL")
    const result = spawnSync(contained.command, [...contained.args], {
      encoding: "utf8",
      timeout: 10_000
    })
    expect(result.status).toBe(0)
    const observed = JSON.parse(result.stdout) as {
      readonly uid: number
      readonly gid: number
      readonly pid: number
      readonly uidMap: string
      readonly gidMap: string
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : -1
    const gid = typeof process.getgid === "function" ? process.getgid() : -1
    expect(uid).toBeGreaterThanOrEqual(0)
    expect(gid).toBeGreaterThanOrEqual(0)
    expect(observed.uid).toBe(uid)
    expect(observed.gid).toBe(gid)
    expect(observed.pid).toBe(1)
    expect(observed.uidMap).toContain(`${uid} `)
    expect(observed.gidMap).toContain(`${gid} `)
  })

  it.skipIf(linuxContainmentMode !== "linux-pidns")("kills setsid descendants when the contained helper exits", async () => {
    const marker = `ipynb-containment-${process.pid}-${Date.now()}`
    const script = `
      const { spawn } = require("node:child_process");
      const helper = spawn("setsid", ["sh", "-c", "sleep 120", ${JSON.stringify(marker)}], {
        stdio: "inherit"
      });
      helper.on("exit", (code) => process.exit(code ?? 0));
    `
    const contained = await resolveContainedCommand(process.execPath, ["-e", script])
    expect(contained.containment).toBe("linux-pidns")
    const child = spawn(contained.command, [...contained.args], {
      cwd: process.cwd(),
      detached: process.platform !== "win32",
      stdio: "ignore"
    })
    const closed = new Promise<void>((resolve) => child.on("close", () => resolve()))
    try {
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        if (markerPids(marker).length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const before = markerPids(marker)
      expect(before.length).toBeGreaterThan(0)
      killProcessTree(child, "SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 150))
      killProcessTree(child, "SIGKILL")
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000))])
      const later = Date.now() + 1_500
      let survivors: number[] = before
      while (Date.now() < later) {
        survivors = markerPids(marker)
        if (survivors.length === 0) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(survivors).toEqual([])
    } finally {
      killProcessTree(child, "SIGKILL")
    }
  }, 20_000)
})
