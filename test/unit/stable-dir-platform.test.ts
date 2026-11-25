import { describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { openStableDir } from "../../src/utils/stable-dir.js"

describe("stable directory platform selection", () => {
  it.skipIf(process.platform !== "darwin")("uses the portable fallback on darwin", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-stable-darwin-"))
    try {
      expect((await openStableDir(dir)).kind).toBe("unavailable")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== "linux")("opens a stable descriptor on linux", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipynb-stable-linux-"))
    try {
      const result = await openStableDir(dir)
      expect(result.kind).toBe("stable")
      if (result.kind === "stable") await result.dir.close()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
