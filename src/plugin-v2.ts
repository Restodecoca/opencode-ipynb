import { z } from "zod"
import {
  makeWarningSink,
  warningFrom,
  type Warning,
  type WarningSink
} from "./utils/warnings.js"
import type { Plugin } from "@opencode/plugin"
import { callWithAbort, combineAbortSignals } from "./utils/abort.js"
import type {
  AnyToolDefinition,
  ToolAttachment,
  ToolContext,
  ToolResult
} from "./tool.js"

type V2ToolEditor = Parameters<Plugin.Context["tool"]["transform"]>[0] extends (
  editor: infer Editor
) => void
  ? Editor
  : never

export type V2ToolInfo = Parameters<V2ToolEditor["add"]>[0]
export type V2ToolContext = Parameters<V2ToolInfo["execute"]>[1]
type PermissionAssertInput = Parameters<Plugin.Context["permission"]["assert"]>[0]

export interface V2ToolRegistration {
  readonly name: string
  readonly definition: AnyToolDefinition
  readonly permission?: string
}

export interface V2ToolLifecycle {
  disposed: boolean
  readonly active?: Set<Promise<unknown>>
  readonly disposeSignal?: Promise<void>
  readonly abort?: AbortController
}

export interface V2FileContent {
  readonly type: "file"
  readonly uri: string
  readonly mime: string
  readonly name?: string
}

export type V2Content =
  | { readonly type: "text"; readonly text: string }
  | V2FileContent

import { sanitizeErrorText } from "./utils/markdown-safe.js"

export interface V2ToolResult {
  readonly content: string | ReadonlyArray<V2Content>
  readonly metadata?: Record<string, unknown>
}

const conditionalSchemas: Record<string, ReadonlyArray<Record<string, unknown>>> = {
  ipynb_read: [
    {
      properties: {
        start: { maximum: -1 },
        end: { maximum: -1 }
      },
      required: ["cellIndex"]
    },
    {
      properties: { cellIndex: { maximum: -1 } },
      required: ["start", "end"]
    }
  ],
  ipynb_outputs: [
    {
      properties: {
        operation: { enum: ["read", "read_error", "clear_cell"] }
      },
      required: ["operation", "cellIndex"]
    },
    {
      properties: { operation: { enum: ["list", "clear_all"] } }
    }
  ],
  ipynb_run: [
    {
      properties: {
        mode: { enum: ["cell", "from"] },
        start: { maximum: -1 },
        end: { maximum: -1 }
      },
      required: ["mode", "cellIndex"]
    },
    {
      properties: {
        mode: { enum: ["range"] },
        cellIndex: { maximum: -1 }
      },
      required: ["mode", "start", "end"]
    },
    {
      properties: {
        mode: { enum: ["all"] },
        cellIndex: { maximum: -1 },
        start: { maximum: -1 },
        end: { maximum: -1 }
      },
      required: ["mode"]
    }
  ],
  ipynb_kernel: [
    {
      properties: { action: { enum: ["restart", "shutdown", "start", "interrupt", "detach"] } },
      required: ["action", "filePath"]
    },
    {
      properties: {
        action: { enum: ["attach"] },
        serverUrl: { enum: [""] },
        kernelId: { enum: [""] }
      },
      required: ["action", "filePath", "connectionFile"]
    },
    {
      properties: {
        action: { enum: ["attach"] },
        connectionFile: { enum: [""] }
      },
      required: ["action", "filePath", "serverUrl", "kernelId"]
    },
    {
      properties: { action: { enum: ["list", "status", "discover"] } },
      required: ["action"]
    }
  ],
  ipynb_debug: [
    {
      properties: { operation: { enum: ["start", "breakpoints"] } },
      required: ["operation", "cellIndex"]
    },
    {
      properties: { operation: { enum: ["postmortem", "status", "stack", "variables", "next", "stepIn", "stepOut", "continue", "stop"] } },
      required: ["operation"]
    }
  ],
  ipynb_export: [
    {
      properties: { format: { enum: ["python"] } },
      required: ["filePath", "format"]
    },
    {
      properties: {
        format: { enum: ["markdown", "summary"] },
        style: { enum: [""] }
      },
      required: ["filePath", "format"]
    }
  ]
}

const jsonSchemaFor = (
  name: string,
  definition: AnyToolDefinition
): V2ToolInfo["input"] => {
  const schema = z.object(definition.args)
  const generated = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>
  const strict = z.toJSONSchema(schema.strict(), { io: "input" }) as {
    additionalProperties?: boolean
  }
  const generatedProperties =
    generated.properties !== null &&
    typeof generated.properties === "object" &&
    !Array.isArray(generated.properties)
      ? (generated.properties as Record<string, unknown>)
      : {}
  const alternatives = conditionalSchemas[name]?.map((branch) => {
    const branchProperties =
      branch.properties !== null &&
      typeof branch.properties === "object" &&
      !Array.isArray(branch.properties)
        ? (branch.properties as Record<string, unknown>)
        : {}
    const requiredNames = Array.isArray(branch.required)
      ? branch.required.filter((name): name is string => typeof name === "string")
      : []
    const declared = Object.fromEntries(
      requiredNames
        .filter(
          (name) =>
            !(name in branchProperties) && Object.hasOwn(generatedProperties, name)
        )
        .map((name) => [name, generatedProperties[name]])
    )
    return {
      ...branch,
      properties: { ...declared, ...branchProperties }
    }
  })
  return {
    ...generated,
    ...(strict.additionalProperties === false ? { additionalProperties: false } : {}),
    ...(alternatives === undefined ? {} : { anyOf: alternatives })
  } as unknown as V2ToolInfo["input"]
}

const toFileContent = (attachment: ToolAttachment): V2FileContent => {
  const base: V2FileContent = {
    type: "file",
    uri: attachment.url,
    mime: attachment.mime
  }
  return attachment.filename === undefined
    ? base
    : { ...base, name: attachment.filename }
}

const withoutUndefined = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => withoutUndefined(item))
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, withoutUndefined(item)])
    )
  }
  return value
}

export const toV2Result = (result: ToolResult): V2ToolResult => {
  if (typeof result === "string") {
    return { content: result }
  }
  const content: string | ReadonlyArray<V2Content> =
    result.attachments && result.attachments.length > 0
      ? [
          { type: "text", text: result.output },
          ...result.attachments.map(toFileContent)
        ]
      : result.output
  const metadata = withoutUndefined({
    ...(result.metadata ?? {}),
    ...(result.title === undefined || result.title.length === 0
      ? {}
      : { title: result.title })
  }) as Record<string, unknown>

  return Object.keys(metadata).length > 0 ? { content, metadata } : { content }
}

export interface SessionLocation {
  readonly directory: string
  readonly worktree: string
}

export const resolveSessionLocation = async (
  pluginContext: Plugin.Context,
  sessionID?: string
): Promise<SessionLocation> => {
  if (sessionID === undefined) {
    return {
      directory: pluginContext.location.directory,
      worktree: pluginContext.location.project.directory
    }
  }
  const session = await pluginContext.session.get({ sessionID })
  return {
    directory: session.location.directory,
    worktree: pluginContext.location.project.directory
  }
}

export const toToolContext = async (
  pluginContext: Plugin.Context,
  context: V2ToolContext,
  pluginOptions: unknown,
  warningSink?: WarningSink,
  onProgress?: (task: Promise<void>) => void,
  abortSignal?: AbortSignal
): Promise<ToolContext> => {
  const location = await resolveSessionLocation(pluginContext, context.sessionID)
  const signal = abortSignal ?? context.signal
  return {
    sessionID: context.sessionID,
    messageID: context.messageID,
    agent: context.agent,
    directory: location.directory,
    worktree: location.worktree,
    abort: signal,
    pluginOptions,
    pluginScope: pluginContext,
    warningSink,
    metadata: (input) => {
      const task = context
        .progress({
          ...(input.metadata ?? {}),
          ...(input.title === undefined ? {} : { title: input.title })
        })
        .then(
          () => undefined,
          (error: unknown) => {
            warningSink?.add(
              warningFrom("cleanup", error, "reporting tool progress")
            )
          }
        )
      onProgress?.(task)
    },
    ask: async (input) => {
      const action = input.permission === "bash" ? "shell" : input.permission
      await callWithAbort(signal, () => pluginContext.permission.assert({
        sessionID: context.sessionID as PermissionAssertInput["sessionID"],
        agent: context.agent as PermissionAssertInput["agent"],
        source: {
          type: "tool",
          messageID: context.messageID,
          id: context.id
        },
        action,
        resources: [...input.patterns],
        save: [...input.always],
        metadata: input.metadata
      }))
    }
  }
}

const MAX_RENDERED_WARNINGS = 50

const limitWarnings = (
  warnings: ReadonlyArray<Warning>
): { readonly shown: ReadonlyArray<Warning>; readonly omitted: number } => {
  if (warnings.length <= MAX_RENDERED_WARNINGS) {
    return { shown: warnings, omitted: 0 }
  }
  return {
    shown: warnings.slice(-MAX_RENDERED_WARNINGS),
    omitted: warnings.length - MAX_RENDERED_WARNINGS
  }
}

const renderWarnings = (warnings: ReadonlyArray<Warning>): string => {
  const { shown, omitted } = limitWarnings(warnings)
  const lines = shown.map(
    (warning) =>
      `warning [${warning.source}]: ${sanitizeErrorText(warning.message)}` +
      (warning.detail === undefined ? "" : ` (${sanitizeErrorText(warning.detail)})`)
  )
  if (omitted > 0) lines.unshift(`... (${omitted} earlier warnings omitted)`)
  return lines.join("\n")
}

const appendWarnings = (
  result: ToolResult,
  warnings: ReadonlyArray<Warning>
): ToolResult => {
  const rendered = renderWarnings(warnings)
  if (typeof result === "string") return `${result}\n\n${rendered}`
  return {
    ...result,
    output: `${result.output}\n\n${rendered}`,
    metadata: {
      ...(result.metadata ?? {}),
      warnings: limitWarnings(warnings).shown
    }
  }
}

const ABORTED = Symbol("aborted")

const watchAbort = (
  signal: AbortSignal | undefined
): { readonly promise: Promise<typeof ABORTED>; readonly cleanup: () => void } | undefined => {
  if (signal === undefined) return undefined
  let cleanup = (): void => {}
  const promise = new Promise<typeof ABORTED>((resolve) => {
    if (signal.aborted) {
      resolve(ABORTED)
      return
    }
    const onAbort = (): void => resolve(ABORTED)
    signal.addEventListener("abort", onAbort, { once: true })
    cleanup = () => signal.removeEventListener("abort", onAbort)
  })
  return { promise, cleanup }
}

export const toV2Tool = (
  pluginContext: Plugin.Context,
  registration: V2ToolRegistration,
  pluginOptions: unknown = pluginContext.options,
  warningSink?: WarningSink,
  lifecycle?: V2ToolLifecycle,
  onSessionLocation?: (location: SessionLocation) => void
): V2ToolInfo => {
  const argsSchema = z.object(registration.definition.args).strict()
  const isDisposed = (): boolean => lifecycle?.disposed === true
  return {
    name: registration.name,
    description: registration.definition.description,
    input: jsonSchemaFor(registration.name, registration.definition),
    options: {
      codemode: false,
      ...(registration.permission === undefined
        ? {}
        : { permission: registration.permission })
    },
    async execute(rawInput, context) {
      const abort = combineAbortSignals([context.signal, lifecycle?.abort?.signal])
      const run = (async (): Promise<V2ToolResult> => {
      if (isDisposed()) {
        const message = "the plugin registration was disposed; nothing was changed"
        return { content: `Error: ${message}`, metadata: { error: true, message } }
      }
      if (abort.signal?.aborted) {
        const message = "the request was cancelled; nothing was changed"
        return { content: `Error: ${message}`, metadata: { error: true, message } }
      }
      const parsed = argsSchema.safeParse(rawInput ?? {})
      if (!parsed.success) {
        const message = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
          .join("; ")
        return { content: `Error: ${message}`, metadata: { error: true, message } }
      }
      const sink = warningSink ?? makeWarningSink()
      const progressTasks = new Set<Promise<void>>()
      const pendingContext = toToolContext(
        pluginContext,
        context,
        pluginOptions,
        sink,
        (task) => {
          progressTasks.add(task)
          void task.finally(() => progressTasks.delete(task))
        },
        abort.signal
      )
      const settleProgress = async (): Promise<void> => {
        while (progressTasks.size > 0) {
          await Promise.all([...progressTasks])
        }
      }
      const abortWatch = watchAbort(abort.signal)
      const waits: Array<Promise<ToolContext | undefined | typeof ABORTED>> = [
        pendingContext
      ]
      if (lifecycle?.disposeSignal !== undefined) {
        waits.push(lifecycle.disposeSignal.then(() => undefined))
      }
      if (abortWatch !== undefined) {
        waits.push(abortWatch.promise)
      }
      let raced: ToolContext | undefined | typeof ABORTED
      try {
        raced =
          waits.length === 1 ? await pendingContext : await Promise.race(waits)
      } finally {
        abortWatch?.cleanup()
      }
      if (raced === undefined || isDisposed()) {
        const message = "the plugin registration was disposed; nothing was changed"
        return { content: `Error: ${message}`, metadata: { error: true, message } }
      }
      if (raced === ABORTED || abort.signal?.aborted) {
        const message = "the request was cancelled; nothing was changed"
        return { content: `Error: ${message}`, metadata: { error: true, message } }
      }
      const toolContext = raced as ToolContext
      onSessionLocation?.({
        directory: toolContext.directory,
        worktree: toolContext.worktree
      })
      let result: ToolResult
      try {
        result = await registration.definition.execute(
          parsed.data,
          toolContext
        )
        await settleProgress()
      } catch (error) {
        await settleProgress()
        const warnings = sink.drain()
        if (warnings.length === 0) throw error
        const rendered = renderWarnings(warnings)
        if (error instanceof Error) {
          error.message = `${error.message}\n\n${rendered}`
          throw error
        }
        throw new Error(`${String(error)}\n\n${rendered}`)
      }
      const warnings = sink.drain()
      if (warnings.length === 0) return toV2Result(result)
      return toV2Result(appendWarnings(result, warnings))
      })()
      lifecycle?.active?.add(run)
      try {
        return await run
      } finally {
        lifecycle?.active?.delete(run)
        abort.dispose()
      }
    }
  }
}

export const registerV2Tools = async (
  context: Plugin.Context,
  registrations: ReadonlyArray<V2ToolRegistration>,
  pluginOptions: unknown = context.options,
  onSessionLocation?: (location: SessionLocation) => void
) => {
  let resolveDispose!: () => void
  const disposeSignal = new Promise<void>((resolve) => {
    resolveDispose = resolve
  })
  const abort = new AbortController()
  const lifecycle: V2ToolLifecycle = {
    disposed: false,
    active: new Set(),
    disposeSignal,
    abort
  }
  const markDisposed = (): void => {
    if (lifecycle.disposed) return
    lifecycle.disposed = true
    resolveDispose()
    abort.abort(new Error("the plugin registration was disposed"))
  }
  const registration = await context.tool.transform((editor) => {
    for (const entry of registrations) {
      editor.add(
        toV2Tool(
          context,
          entry,
          pluginOptions,
          undefined,
          lifecycle,
          onSessionLocation
        )
      )
    }
  })
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    if (disposal !== undefined) return disposal
    markDisposed()
    disposal = Promise.allSettled([...(lifecycle.active ?? [])]).then(() =>
      registration.dispose()
    )
    return disposal
  }
  return { dispose, markDisposed }
}

export type V2Registration = Awaited<ReturnType<typeof registerV2Tools>>
