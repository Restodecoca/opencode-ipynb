import { sanitizeErrorText, sanitizeInline } from "../utils/markdown-safe.js"
import { z } from "zod"
import { rethrowPermissionDenied, runToolEffect, tool } from "../tool.js"
import { Effect } from "effect"
import type { ToolContext } from "../tool.js"
import { buildServices } from "../services/index.js"
import {
  errorToMessage,
  NotebookValidationError,
  type PathOutsideWorktreeError,
  type PermissionDeniedError
} from "../domain/errors.js"
import { resolveToolOptions } from "./_resolveOptions.js"
import { isCancelled } from "../utils/abort.js"
import { realpathOrUndefined } from "../utils/fs/realpath.js"
import { discoverKernels, resolveConnection } from "../services/kernel-discovery.js"
import { executeRuntime } from "./runtime.js"
import { kernelItem } from "../services/kernel-session.js"

const args = {
  action: z
    .enum(["list", "restart", "shutdown", "status", "start", "attach", "discover", "detach", "interrupt"])
    .describe(
      "What to do: 'list' shows live kernels; 'restart' stops the current kernel for a given filePath (the next run starts a new one); 'shutdown' kills it; 'status' shows the warm-kernel feature flag and aggregate stats."
    ),
  connectionFile: z.string().min(1).optional(),
  serverUrl: z.string().min(1).optional().describe("Jupyter Server base URL without credentials or query."),
  kernelId: z.string().min(1).optional(),
  filePath: z
    .string()
    .optional()
    .describe(
      "Notebook path required for all controls except list, status and discover."
    )
}

const assertNotCancelled = (
  signal: AbortSignal | undefined,
  filePath: string
): Effect.Effect<void, NotebookValidationError> =>
  Effect.suspend(() =>
    isCancelled(signal)
      ? Effect.fail(
          new NotebookValidationError({
            message: "the request was cancelled; nothing was changed",
            filePath,
            issues: ["the tool call was cancelled by the host"]
          })
        )
      : Effect.void
  )

const formatList = (
  items: ReadonlyArray<{
    filePath: string
    pid: number
    lastUsedAt: number
    requestsHandled: number
    stderrTail: string
    kind?: "managed" | "attached" | "server"
    status?: "idle" | "busy" | "external" | "debugging" | "disconnected"
  }>
): string => {
  if (items.length === 0) {
    return "(no live warm kernels)"
  }
  const lines: string[] = []
  for (const k of items) {
    const ageMs = Math.max(0, Date.now() - k.lastUsedAt)
    lines.push(
      `- pid=${k.pid}  requests=${k.requestsHandled}  lastUsed=${ageMs}ms ago  kind=${k.kind ?? "managed"}  status=${k.status ?? "idle"}  file=\`${sanitizeInline(k.filePath)}\``
    )
    if (k.stderrTail) {
      const tail = k.stderrTail
        .split("\n")
        .slice(-3)
        .map((l) => `    ${sanitizeInline(l)}`)
        .join("\n")
      lines.push("  stderr (last 3 lines):")
      lines.push(tail)
    }
  }
  return lines.join("\n")
}

const run = (
  services: ReturnType<typeof buildServices>,
  input: z.infer<z.ZodObject<typeof args>>,
  context?: ToolContext
): Effect.Effect<
  { readonly output: string; readonly metadata: Record<string, unknown> },
  PathOutsideWorktreeError | PermissionDeniedError | NotebookValidationError | import("../domain/errors.js").NotebookError
> =>
  Effect.gen(function* () {
    const pluginOpts = resolveToolOptions(context)
    if (!pluginOpts.warmKernel && input.action !== "status") {
      return {
        output:
          "Warm kernel is disabled. Set the `warmKernel` plugin option in opencode.json (or `OPENCODE_IPYNB_OPTIONS=\"{\\\"warmKernel\\\":true}\"` env) to enable it. ipynb_run still works without the warm kernel; this tool only reports on warm kernels.",
        metadata: { warmKernel: false, action: input.action }
      } as const
    }

    if (input.action === "status") {
      const stats = services.kernel.stats()
      return {
        output: [
          "## Warm kernel status",
          `- warmKernel: \`${pluginOpts.warmKernel}\``,
          `- liveKernels: ${stats.liveKernels}`,
          `- totalRequests: ${stats.totalRequests}`
        ].join("\n"),
        metadata: {
          warmKernel: pluginOpts.warmKernel,
          liveKernels: stats.liveKernels,
          totalRequests: stats.totalRequests
        }
      } as const
    }

    if (input.action === "list") {
      const items = services.kernel.list()
      for (const item of items) {
        const paths = yield* services.permission.aliases(item.filePath)
        yield* services.permission.ask({
          kind: "read",
          action: "ipynb_kernel_list",
          patterns: paths,
          always: paths,
          metadata: { filePath: item.filePath, action: "list" }
        })
        yield* assertNotCancelled(context?.abort, item.filePath)
      }
      return {
        output: formatList(items),
        metadata: { warmKernel: true, count: items.length, kernels: items.map(kernelItem) }
      } as const
    }

    const filePath = input.filePath
    if (!filePath) {
      return {
        output: `Error: action='${input.action}' requires a filePath argument.`,
        metadata: { error: true, message: "filePath required" }
      } as const
    }
    const abs = yield* services.path.resolve(filePath)
    yield* services.path.ensureInsideWorktree(abs)
    const ipynb = yield* services.path.ensureIpynb(abs)
    const warningSink = context?.warningSink
    const kernelPath =
      (yield* Effect.promise(() =>
        realpathOrUndefined(abs, {
          warningSink,
          context: `resolving the kernel path ${abs}`
        })
      )) ?? abs
    const permissionPaths = yield* services.permission.aliases(abs)
    yield* services.permission.ask({
      kind: "shell",
      action: `ipynb_kernel_${input.action}`,
      patterns: permissionPaths,
      always: permissionPaths,
      metadata: { filePath: kernelPath, action: input.action }
    })
    yield* assertNotCancelled(context?.abort, abs)
    const current = services.kernel.list().find(k =>
      k.filePath === kernelPath || k.filePath === abs || k.canonicalPath === kernelPath
    )
    if (input.action === "detach") {
      if (!services.kernel.detach || current === undefined || current.kind === "managed") {
        return { output: "Error: detach requires an external kernel.", metadata: { error: true } }
      }
      yield* services.kernel.detach(abs)
      return { output: "Disconnected from the external kernel.", metadata: { action: "detach", filePath: kernelPath } }
    }
    if (current?.kind === "attached" || current?.kind === "server") {
      return { output: "Error: use detach for an external kernel.", metadata: { error: true } }
    }
    if (input.action === "restart") {
      yield* services.kernel.restart(abs)
      return {
        output: `Stopped warm kernel for \`${sanitizeInline(filePath)}\`; the next run starts a new one.${ipynb.warned ? "\n\nNote: the path does not end in .ipynb." : ""}`,
        metadata: { warmKernel: true, action: "restart", filePath: abs }
      } as const
    }
    yield* services.kernel.shutdown(abs)
    return {
      output: `Shut down warm kernel for \`${sanitizeInline(filePath)}\`.`,
      metadata: { warmKernel: true, action: "shutdown", filePath: kernelPath }
    } as const
  })

export { run }

export const ipynbKernelTool = tool({
  description:
    "Manage persistent notebook kernels with warmKernel enabled. Discover local files or Jupyter Server sessions and kernels, attach by connectionFile or serverUrl and kernelId, detach without stopping the external kernel, start a managed kernel, interrupt a running kernel, list or check status. Restart and shutdown are for managed kernels.",
  args,
  async execute(input: z.infer<z.ZodObject<typeof args>>, context: ToolContext) {
    const services = buildServices(context, { warningSink: context.warningSink })
    try {
      if (resolveToolOptions(context).warmKernel) {
        const { action, filePath } = input
        if (action === "discover") {
          const available = await discoverKernels(services, context, input.serverUrl)
          return { output: JSON.stringify(available), metadata: { available } }
        }
        if (action === "attach" || action === "start" || action === "interrupt") {
          if (!filePath) throw new Error("filePath required")
          const connection = action === "attach" ? await resolveConnection(services, context, input) : undefined
          const { result } = await executeRuntime(services, context, { filePath }, {
            action: action === "interrupt" ? "interrupt" : "status"
          }, connection)
          const current = services.kernel.list().find(k =>
            k.filePath === result.kernelPath ||
            k.filePath === result.absPath ||
            k.canonicalPath === result.kernelPath
          )
          const metadata = { action, filePath, ...(current ? { kernel: kernelItem(current) } : {}) }
          return { output: JSON.stringify(metadata), metadata }
        }
      }
      const result = await runToolEffect(run(services, input, context))
      return {
        title: `ipynb_kernel ${input.action}`,
        output: result.output,
        metadata: result.metadata
      }
    } catch (err) {
      rethrowPermissionDenied(err)
      const message = errorToMessage(err)
      return {
        title: `ipynb_kernel ${input.action} (error)`,
        output: `Error: ${sanitizeErrorText(message)}`,
        metadata: { error: true, message }
      }
    }
  }
})
