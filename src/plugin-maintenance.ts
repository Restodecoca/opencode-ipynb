import * as os from "node:os"
import { sanitizeErrorText } from "./utils/markdown-safe.js"
import { bestEffort, type Warning, type WarningSink } from "./utils/warnings.js"
import { cleanupVirtualDocuments } from "./virtual-materialize/index.js"
import {
  confineRootForWorktree,
  scavengeStaleDiagnosticTemps
} from "./diagnostic-temp.js"
import { scavengeStaleWriteTemps } from "./write-temp-recovery.js"

export const MAX_NOTEBOOK_WARNINGS = 50

export const runStartupMaintenance = async (
  directory: string,
  scope: object,
  sink: WarningSink,
  worktree: string = directory
): Promise<void> => {
  const confineRoot = await confineRootForWorktree(worktree, sink)
  await bestEffort(
    sink,
    "sidecar-cleanup",
    "startup virtual documents",
    () =>
      cleanupVirtualDocuments(directory, {
        warningSink: sink,
        scope
      })
  )
  await bestEffort(
    sink,
    "temp-unlink",
    "startup stale diagnostics temp files",
    async () => {
      await scavengeStaleDiagnosticTemps(directory, {
        warningSink: sink,
        confineRoot
      })
      await scavengeStaleDiagnosticTemps(os.tmpdir(), {
        warningSink: sink,
        confineRoot
      })
    }
  )
  await bestEffort(
    sink,
    "temp-unlink",
    "startup stale write temp files",
    () =>
      scavengeStaleWriteTemps(directory, {
        warningSink: sink,
        confineRoot
      })
  )
}

export const logPluginWarnings = (
  warnings: ReadonlyArray<Warning>
): void => {
  for (const warning of warnings.slice(-MAX_NOTEBOOK_WARNINGS)) {
    console.warn(
      `[opencode-ipynb] ${warning.source}: ${sanitizeErrorText(warning.message)}` +
        (warning.detail === undefined
          ? ""
          : ` (${sanitizeErrorText(warning.detail)})`)
    )
  }
}
