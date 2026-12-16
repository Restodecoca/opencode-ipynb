import { spawn } from "node:child_process"
import * as path from "node:path"
import { type WarningSink, warningFrom } from "../warnings.js"

export const taskkillPath = (): string => {
  const root =
    process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows"
  return path.join(root, "System32", "taskkill.exe")
}

export const killWindowsTree = (
  pid: number,
  reporter?: WarningSink | ((error: unknown) => void)
): void => {
  const context = `taskkill ${pid}`
  const report = (error: unknown): void => {
    if (typeof reporter === "function") {
      reporter(error)
      return
    }
    reporter?.add(warningFrom("cleanup", error, context))
  }
  let failed = false
  try {
    const child = spawn(taskkillPath(), ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
    })
    child.on("error", (error) => {
      failed = true
      report(error)
    })
    child.on("exit", (code, signal) => {
      if (!failed && code !== 0 && code !== 128) {
        report(
          new Error(
            `taskkill exited with code ${code === null ? "null" : code}` +
              (signal === null ? "" : ` and signal ${signal}`)
          )
        )
      }
    })
  } catch (error) {
    report(error)
  }
}
