import { z } from "zod"
import { Effect } from "effect"
import * as fs from "node:fs"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import type { ToolContext } from "../tool.js"
import { buildServices, resolveOptionsWithError } from "../services/index.js"
import { permissionAliases } from "../services/PermissionService.js"
import { errorToMessage, PermissionDeniedError } from "../domain/errors.js"
import { pythonInterpreterResources } from "../services/python/PythonService.js"
import {
  containmentPermissionResources,
  resolveContainmentMode
} from "../utils/process/process-containment.js"
import { probePyrightCommand, runPyright } from "../notebook-pyright.js"
import { isMissingPathError } from "../utils/fs/fs-errors.js"
import {
  missingTuiPeerSuggestion,
  probeTuiPeers
} from "../utils/tui-peers.js"
import {
  sanitizeErrorText,
  sanitizeInline,
  truncateMarkdown
} from "../utils/markdown-safe.js"
import { MAX_READ_RESPONSE_CHARS } from "../utils/limits.js"
import type { WarningSink } from "../utils/warnings.js"

type PyrightDoctorProbe =
  | {
      readonly ok: true
      readonly executable: string
      readonly version: string
    }
  | {
      readonly ok: false
      readonly skipped:
        | "invalid"
        | "pyright-not-found"
        | "pyright-not-executable"
        | "timeout"
        | "aborted"
      readonly detail: string
      readonly executable?: string
    }

const PYRIGHT_PROBE_LIMIT_MS = 5_000

type PyrightFailure = Extract<PyrightDoctorProbe, { readonly ok: false }>

type PyrightExecutionPreflight =
  | {
      readonly ok: true
      readonly command: string
      readonly shell: boolean
    }
  | {
      readonly ok: false
      readonly probe: PyrightFailure
    }

const validatePyrightExecutable = (
  configured: string,
  command: string
): PyrightFailure | undefined => {
  let stats: fs.Stats
  try {
    stats = fs.statSync(command)
  } catch (error) {
    const missing = isMissingPathError(error)
    return {
      ok: false,
      skipped: missing ? "pyright-not-found" : "pyright-not-executable",
      detail: missing
        ? `pyright executable "${configured}" was not found`
        : `cannot inspect pyright executable "${command}": ${error instanceof Error ? error.message : String(error)}`,
      ...(missing ? {} : { executable: command })
    }
  }
  if (!stats.isFile()) {
    return {
      ok: false,
      skipped: "pyright-not-executable",
      detail: `"${command}" is not a regular file`,
      executable: command
    }
  }
  if (process.platform !== "win32") {
    try {
      fs.accessSync(command, fs.constants.X_OK)
    } catch (error) {
      return {
        ok: false,
        skipped: "pyright-not-executable",
        detail: `"${command}" is not executable: ${error instanceof Error ? error.message : String(error)}`,
        executable: command
      }
    }
  }
  return undefined
}

const preflightPyright = (configured: string): PyrightExecutionPreflight => {
  const probe = probePyrightCommand(configured)
  if (!probe.ok) {
    return {
      ok: false,
      probe: {
        ok: false,
        skipped: probe.reason === "invalid" ? "invalid" : "pyright-not-found",
        detail: probe.error.message
      }
    }
  }
  const failure = validatePyrightExecutable(configured, probe.command)
  if (failure !== undefined) return { ok: false, probe: failure }
  return { ok: true, command: probe.command, shell: probe.shell }
}

const probePyrightVersion = async (
  preflight: PyrightExecutionPreflight,
  configured: string,
  timeoutMs: number,
  cwd: string,
  signal: AbortSignal,
  warningSink: WarningSink | undefined
): Promise<PyrightDoctorProbe> => {
  if (!preflight.ok) return preflight.probe
  const failure = validatePyrightExecutable(configured, preflight.command)
  if (failure !== undefined) return failure
  const command = preflight.command
  let outcome: Awaited<ReturnType<typeof runPyright>>
  try {
    outcome = await runPyright(
      command,
      ["--version"],
      cwd,
      timeoutMs,
      signal,
      preflight.shell,
      warningSink
    )
  } catch (error) {
    return {
      ok: false,
      skipped: "pyright-not-executable",
      detail: error instanceof Error ? error.message : String(error),
      executable: command
    }
  }
  if (outcome.aborted) {
    return {
      ok: false,
      skipped: "aborted",
      detail: "pyright version probe was cancelled",
      executable: command
    }
  }
  if (outcome.timedOut) {
    return {
      ok: false,
      skipped: "timeout",
      detail: `pyright --version timed out after ${timeoutMs}ms`,
      executable: command
    }
  }
  if (outcome.code !== 0) {
    const stderr = outcome.stderr.trim()
    return {
      ok: false,
      skipped: "pyright-not-executable",
      detail: `pyright --version exited with code ${outcome.code ?? "null"}${stderr.length === 0 ? "" : `: ${stderr.slice(0, 500)}`}`,
      executable: command
    }
  }
  const version =
    outcome.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "version unknown"
  return { ok: true, executable: command, version }
}

const pyrightSuggestion = (
  probe: Extract<PyrightDoctorProbe, { readonly ok: false }>
): string => {
  switch (probe.skipped) {
    case "pyright-not-found":
      return "pyright was not found. Install it (for example `uv tool install pyright` or `npm i -g pyright`) or set the plugin `pyrightPath` option."
    case "pyright-not-executable":
      return "pyright could not be executed. Check that the configured `pyrightPath` points to an executable file and that its permissions allow execution."
    case "timeout":
      return "pyright --version timed out; on-demand diagnostics may also time out."
    case "invalid":
      return "The configured `pyrightPath` must be absolute or a bare command name resolved through PATH."
    case "aborted":
      return "pyright version probe was cancelled."
  }
}

const args = {
  includeSuggestions: z
    .boolean()
    .optional()
    .default(true)
    .describe("If true, include actionable suggestions (e.g. how to install missing deps).")
}

export const ipynbDoctorTool = tool({
  description:
    "Diagnose the opencode-ipynb environment: which Python interpreter was found, where the helper lives, which Jupyter dependencies are available, process containment, pyright/LSP diagnostics, and warm-kernel/TUI runtime options and peer dependencies, plus how to fix anything that is missing. Never installs anything.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      if (services.pythonPathError !== undefined) {
        const message = `Invalid pythonPath: ${services.pythonPathError}`
        return {
          title: "ipynb_doctor (error)",
          output: `Error: ${sanitizeErrorText(message)}`,
          metadata: { error: true, message }
        }
      }
      const resolvedOptions = resolveOptionsWithError(context.pluginOptions).options
      const pyrightPreflight = preflightPyright(resolvedOptions.pyrightPath)
      const pyrightExecutable = pyrightPreflight.ok
        ? pyrightPreflight.command
        : undefined
      const pyrightPermissionPaths =
        pyrightExecutable === undefined
          ? []
          : await permissionAliases(
              pyrightExecutable,
              [context.directory, context.worktree],
              {
                warningSink: context.warningSink,
                scope: context.pluginScope
              }
            )
      const patterns = [
        ...pythonInterpreterResources(services.pythonPath),
        ...containmentPermissionResources(),
        ...pyrightPermissionPaths
      ]
      try {
        if (patterns.length > 0) {
          await context.ask({
            permission: "shell",
            patterns,
            always: patterns,
            metadata: { action: "ipynb_doctor" }
          })
        }
      } catch (err) {
        throw new PermissionDeniedError({
          message: err instanceof Error ? err.message : String(err),
          action: "shell",
          cause: err
        })
      }
      context.abort.throwIfAborted()
      const resources = pythonInterpreterResources(services.pythonPath)
      const doctor = await runToolEffect(
        services.python.doctor(
          (selected) =>
            resources.includes(selected.pythonPath)
              ? Effect.void
              : services.permission.ask({
                  kind: "shell",
                  action: "ipynb_doctor_python",
                  patterns: [selected.pythonPath],
                  always: [selected.pythonPath],
                  metadata: { pythonPath: selected.pythonPath }
                }),
          { warningSink: context.warningSink, signal: context.abort }
        )
      )
      context.abort.throwIfAborted()
      const containment = await resolveContainmentMode(context.abort)
      context.abort.throwIfAborted()
      const pyright = await probePyrightVersion(
        pyrightPreflight,
        resolvedOptions.pyrightPath,
        Math.min(resolvedOptions.diagnosticsTimeoutMs, PYRIGHT_PROBE_LIMIT_MS),
        context.directory,
        context.abort,
        context.warningSink
      )
      const peers = probeTuiPeers()
      const extraSuggestions: string[] = []
      if (!pyright.ok) extraSuggestions.push(pyrightSuggestion(pyright))
      const peerSuggestion = missingTuiPeerSuggestion(peers)
      if (peerSuggestion !== undefined) extraSuggestions.push(peerSuggestion)
      const suggestions = [
        ...doctor.suggestions.filter(
          (suggestion) =>
            extraSuggestions.length === 0 ||
            !suggestion.startsWith("Everything looks good.")
        ),
        ...extraSuggestions
      ]
      const lines: string[] = []
      lines.push("# opencode-ipynb doctor")
      lines.push("")
      if (services.envOptionsError !== undefined) {
        lines.push("## Plugin options")
        lines.push(
          `- [warning] OPENCODE_IPYNB_OPTIONS is set but invalid: ${sanitizeInline(
            services.envOptionsError
          )}`
        )
        lines.push(
          "- instance or default options are in effect; fix the environment variable to use it"
        )
        lines.push("")
      }
      lines.push("## Python interpreter")
      if (doctor.selected) {
        lines.push(
          `- selected: \`${sanitizeInline(doctor.selected.pythonPath)}\` (${sanitizeInline(doctor.selected.version)}) — source: ${sanitizeInline(doctor.selected.from)}`
        )
      } else {
        lines.push("- selected: (none)")
      }
      if (doctor.candidates.length > 1) {
        lines.push("- other candidates:")
        for (const c of doctor.candidates.slice(1)) {
          lines.push(
            `  - \`${sanitizeInline(c.pythonPath)}\` (${sanitizeInline(c.version)}) — ${sanitizeInline(c.from)}`
          )
        }
      }
      lines.push("")
      lines.push("## Helper script")
      lines.push(
        doctor.helperPath
          ? `- \`${sanitizeInline(doctor.helperPath)}\``
          : "- (not found)"
      )
      lines.push("")
      lines.push("## Process containment")
      lines.push(`- mode: ${containment}`)
      lines.push("")
      lines.push("## LSP diagnostics")
      lines.push(
        `- lspDiagnostics: ${resolvedOptions.lspDiagnostics === false ? "disabled" : "enabled"}`
      )
      lines.push(`- pyrightPath: \`${sanitizeInline(resolvedOptions.pyrightPath)}\``)
      if (pyright.ok) {
        lines.push(`- [ok] pyright — ${sanitizeInline(pyright.version)}`)
        lines.push(`- executable: \`${sanitizeInline(pyright.executable)}\``)
      } else {
        lines.push(
          `- [${pyright.skipped}] pyright — ${sanitizeInline(pyright.detail)}`
        )
        if (pyright.executable !== undefined) {
          lines.push(`- executable: \`${sanitizeInline(pyright.executable)}\``)
        }
      }
      lines.push("")
      lines.push("## Runtime and TUI")
      lines.push(
        `- warmKernel: ${resolvedOptions.warmKernel ? "enabled" : "disabled"}`
      )
      lines.push(
        `- warmKernelIdleTimeoutMs: ${resolvedOptions.warmKernelIdleTimeoutMs}`
      )
      lines.push(
        `- warmKernelMaxKernels: ${resolvedOptions.warmKernelMaxKernels}`
      )
      for (const peer of peers) {
        lines.push(
          peer.available
            ? `- [ok] ${sanitizeInline(peer.name)}`
            : `- [missing] ${sanitizeInline(peer.name)} — ${sanitizeInline(peer.reason ?? "not resolvable")}`
        )
      }
      lines.push("")
      lines.push("## Jupyter dependencies")
      for (const d of doctor.dependencies) {
        const mark = d.available ? "[ok]" : "[missing]"
        lines.push(
          `- ${mark} ${sanitizeInline(d.name)} — ${sanitizeInline(d.detail)}`
        )
      }
      lines.push("")
      if (input.includeSuggestions !== false) {
        lines.push("## Suggestions")
        for (const s of suggestions) {
          lines.push(`- ${s}`)
        }
      }
      return {
        title: "ipynb_doctor",
        output: truncateMarkdown(
          lines.join("\n"),
          MAX_READ_RESPONSE_CHARS,
          "\n... (truncated: hard response limit reached)"
        ),
        metadata: {
          selected:
            doctor.selected === undefined
              ? undefined
              : {
                  ...doctor.selected,
                  pythonPath: sanitizeInline(doctor.selected.pythonPath).slice(0, 500),
                  version: sanitizeInline(doctor.selected.version).slice(0, 200),
                  executable: sanitizeInline(doctor.selected.executable).slice(0, 500)
                },
          helperPath:
            doctor.helperPath === undefined
              ? undefined
              : sanitizeInline(doctor.helperPath).slice(0, 500),
          preferUv: doctor.preferUv,
          containment,
          lsp: pyright.ok
            ? {
                lspDiagnostics: resolvedOptions.lspDiagnostics !== false,
                pyrightPath: sanitizeInline(resolvedOptions.pyrightPath).slice(0, 500),
                executable: sanitizeInline(pyright.executable).slice(0, 500),
                version: sanitizeInline(pyright.version).slice(0, 200),
                status: "ok"
              }
            : {
                lspDiagnostics: resolvedOptions.lspDiagnostics !== false,
                pyrightPath: sanitizeInline(resolvedOptions.pyrightPath).slice(0, 500),
                ...(pyright.executable === undefined
                  ? {}
                  : {
                      executable: sanitizeInline(pyright.executable).slice(0, 500)
                    }),
                status: pyright.skipped,
                detail: sanitizeInline(pyright.detail).slice(0, 500)
              },
          runtime: {
            warmKernel: resolvedOptions.warmKernel,
            warmKernelIdleTimeoutMs: resolvedOptions.warmKernelIdleTimeoutMs,
            warmKernelMaxKernels: resolvedOptions.warmKernelMaxKernels,
            tuiPeers: Object.fromEntries(
              peers.map((peer) => [peer.name, peer.available])
            )
          },
          missing: doctor.dependencies.filter((d) => !d.available).map((d) => d.name)
        }
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: "ipynb_doctor (error)",
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
