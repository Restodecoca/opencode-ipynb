import type { Plugin } from "@opencode/plugin"
import { buildServices } from "./services/index.js"
import { kernelSnapshot, listenForKernels, selectKernel } from "./services/kernel-session.js"
import { ipynbKernelTool } from "./tools/kernel.js"
import { executeRuntime } from "./tools/runtime.js"
import type { KernelCommand } from "./rpc.js"
import type { ToolContext } from "./tool.js"
import * as path from "node:path"
import { disposeSharedKernelManager, resolveOptionsFromEnv } from "./services/index.js"
import { registerV2Tools, resolveSessionLocation } from "./plugin-v2.js"
import { parsePluginOptions } from "./plugin-options.js"
import {
  confineRootForWorktree,
  diagnoseNotebook,
  diagnosticFallbackTempPath,
  diagnosticTempPath,
  isPyrightAvailable,
  probePyrightCommand,
  sanitizeNotebookText
} from "./notebook-diagnostics.js"
import {
  documentFromNotebookModel,
  loadNotebookModel
} from "./load-document.js"
import { buildNotebookDocumentOpenParams } from "./lsp.js"
import {
  clearPermissionAliases,
  permissionAliases
} from "./services/PermissionService.js"
import { callWithAbort, combineAbortSignals } from "./utils/abort.js"
import { capDiagnosticMetadata } from "./utils/metadata.js"
import { PermissionDeniedError } from "./domain/errors.js"
import { isExecutableFile } from "./utils/fs/fs-probe.js"
import { sanitizeErrorText } from "./utils/markdown-safe.js"
import { clearReadIdentities } from "./utils/fs/read-identity.js"
import {
  cleanupVirtualDocuments,
  hasMaterializedDocument,
  materializedPath,
  refreshMaterializedDocument,
  sidecarLeasePath
} from "./virtual-materialize/index.js"
import { NotebookRpc } from "./rpc.js"
import {
  bestEffort,
  makeWarningSink,
  warningFrom,
  type Warning,
  type WarningSink
} from "./utils/warnings.js"
import {
  MAX_NOTEBOOK_WARNINGS,
  logPluginWarnings,
  runStartupMaintenance
} from "./plugin-maintenance.js"
import { v2ToolRegistrations } from "./registrations.js"
import {
  appendResultText,
  changedNotebook,
  changesCode,
  diagnosableTools,
  toolName,
  type MutableResult
} from "./notebook-hooks.js"

const attachNotebookWarnings = (
  result: MutableResult | undefined,
  warnings: ReadonlyArray<Warning>
): void => {
  if (result === undefined || warnings.length === 0) return
  const current = result.metadata?.notebookWarnings
  const existing = Array.isArray(current) ? (current as ReadonlyArray<Warning>) : []
  result.metadata = {
    ...(result.metadata ?? {}),
    notebookWarnings: [...existing, ...warnings].slice(-MAX_NOTEBOOK_WARNINGS)
  }
}

const plugin: Plugin.Plugin = {
  id: "opencode-ipynb",
  async setup(context) {
    const options = parsePluginOptions(context.options)
    const effectiveOptions = resolveOptionsFromEnv(options)
    const sessionDirectories = new Set<string>([context.location.directory])
    const shutdownAbort = new AbortController()
    const assertPermission = (input: Parameters<typeof context.permission.assert>[0]) =>
      callWithAbort(shutdownAbort.signal, () => context.permission.assert(input))
    const rememberSessionLocation = (location: { directory: string }): void => {
      sessionDirectories.add(location.directory)
    }
    const registration = await registerV2Tools(
      context,
      v2ToolRegistrations,
      effectiveOptions,
      rememberSessionLocation
    )
    const startupSink = makeWarningSink()
    await runStartupMaintenance(
      context.location.directory,
      context,
      startupSink,
      context.location.project.directory
    )
    logPluginWarnings(startupSink.drain())

    const pluginLocation: { directory: string; worktree: string } = {
      directory: context.location.directory,
      worktree: context.location.project.directory
    }
    const loadModel = (
      filePath: string,
      location: typeof pluginLocation = pluginLocation,
      warningSink?: WarningSink
    ) =>
      loadNotebookModel(
        {
          directory: location.directory,
          worktree: location.worktree,
          allowOutsideWorktree: effectiveOptions.allowOutsideWorktree === true,
          options: effectiveOptions,
          scope: context,
          warningSink
        },
        filePath
      )
    const loadDocument = async (
      filePath: string,
      location: typeof pluginLocation = pluginLocation,
      warningSink?: WarningSink
    ) => documentFromNotebookModel(await loadModel(filePath, location, warningSink))

    const notebookVersions = new Map<string, number>()
    let disposed = false
    const activeRpcs = new Set<Promise<unknown>>()
    const activeRpcAborts = new Set<AbortController>()
    const rpcRegistration = await context.rpc.register(NotebookRpc, {
      kernel: (raw, rpcContext) => {
        const rpcAbort = new AbortController()
        const abort = combineAbortSignals([rpcContext.signal, rpcAbort.signal])
        activeRpcAborts.add(rpcAbort)
        const pending = (async () => {
        const { sessionID, action, ...target } = raw as KernelCommand
        const enabled = effectiveOptions.warmKernel
        if (disposed) {
          return { enabled, kernels: [], error: "the plugin registration was disposed" }
        }
        try {
          const location = await resolveSessionLocation(context, sessionID)
          if (disposed) {
            return { enabled, kernels: [], error: "the plugin registration was disposed" }
          }
          const ctx: ToolContext = {
            ...location, sessionID, messageID: "", agent: "", pluginScope: context,
            pluginOptions: effectiveOptions, abort: abort.signal ?? rpcAbort.signal,
            metadata: () => {},
            ask: async ({ permission, patterns, always, metadata }) => {
              await callWithAbort(
                abort.signal ?? rpcAbort.signal,
                () => context.permission.assert({
                  sessionID: sessionID as Parameters<typeof context.permission.assert>[0]["sessionID"],
                  action: permission, resources: patterns, save: always, metadata
                })
              )
            }
          }
          ctx.abort.throwIfAborted()
          const { kernel } = buildServices(ctx)
          const snapshot = async () => {
            const state = kernelSnapshot(kernel, enabled)
            for (const item of state.kernels) {
              const paths = [...await permissionAliases(item.filePath, [location.directory, location.worktree], { scope: context })]
              await ctx.ask({
                permission: "read", patterns: paths, always: paths,
                metadata: { action: "ipynb_kernel_list", filePath: item.filePath }
              })
            }
            return state
          }
          if (!enabled || action === "snapshot") return await snapshot()
          if (action === "select") {
            const state = await snapshot()
            const selected = state.kernels.find(item => item.filePath === target.filePath)
            if (!selected) throw new Error("Select a connected notebook.")
            selectKernel(kernel, selected.filePath)
            return { ...state, selected: selected.filePath }
          }
          if (action === "resume") {
            if (target.filePath === undefined) throw new Error("resume requires a filePath")
            const resumed = await executeRuntime(
              buildServices(ctx),
              ctx,
              { filePath: target.filePath },
              { action: "debug", operation: "continue" }
            )
            const failure =
              resumed.runtime.success === false
                ? `resume failed: ${JSON.stringify(resumed.runtime.error ?? resumed.runtime.status ?? "unknown error")}`
                : undefined
            return { ...await snapshot(), ...(failure === undefined ? {} : { error: sanitizeErrorText(failure) }) }
          }
          const result = await ipynbKernelTool.execute({ action, ...target }, ctx)
          if (typeof result === "string") throw new Error(result)
          if (result.metadata?.error) return { ...await snapshot(), error: result.output }
          if (action === "start" || action === "attach") {
            const resultKernel = (result.metadata as { kernel?: { filePath?: unknown } } | undefined)?.kernel
            const selected = typeof resultKernel?.filePath === "string" ? resultKernel.filePath : target.filePath
            if (selected !== undefined) selectKernel(kernel, selected)
          }
          return { ...await snapshot(), ...(action === "discover" ? { available: result.metadata?.available } : {}) }
        } catch (error) {
          return { enabled, kernels: [], error: sanitizeErrorText(error instanceof Error ? error.message : String(error)) }
        }
        })()
        activeRpcs.add(pending)
        void pending.finally(() => {
          activeRpcs.delete(pending)
          activeRpcAborts.delete(rpcAbort)
          abort.dispose()
        })
        return pending
      },
      document: async (input, rpcContext) => {
        const isAborted = (): boolean => rpcContext.signal?.aborted === true
        const aborted = () =>
          rpcContext.error("aborted", "the request was aborted", {
            message: "the request was aborted"
          })
        if (isAborted()) return aborted()
        try {
          const document = await loadDocument(
            (input as { filePath: string }).filePath
          )
          if (isAborted()) return aborted()
          return {
            ...document,
            sanitizedText: sanitizeNotebookText(document)
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const tag = (error as { _tag?: string } | undefined)?._tag
          if (tag === "PathOutsideWorktree") {
            return rpcContext.error("outside_worktree", message, { message })
          }
          if (tag === "NotebookNotFound") {
            return rpcContext.error("not_found", message, { message })
          }
          return rpcContext.error("invalid_notebook", message, { message })
        }
      },
      notebookDocument: async (input, rpcContext) => {
        const isAborted = (): boolean => rpcContext.signal?.aborted === true
        const aborted = () =>
          rpcContext.error("aborted", "the request was aborted", {
            message: "the request was aborted"
          })
        if (isAborted()) return aborted()
        try {
          const model = await loadModel((input as { filePath: string }).filePath)
          if (isAborted()) return aborted()
          const version = (notebookVersions.get(model.filePath) ?? 0) + 1
          const open = buildNotebookDocumentOpenParams(model.notebook, {
            filePath: model.filePath,
            notebookUri: model.notebookUri,
            version,
            ...(model.pythonPath === undefined ? {} : { pythonPath: model.pythonPath })
          })
          notebookVersions.set(model.filePath, version)
          return {
            filePath: model.filePath,
            notebookDocument: open.notebookDocument,
            cellTextDocuments: open.cellTextDocuments
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const tag = (error as { _tag?: string } | undefined)?._tag
          if (tag === "PathOutsideWorktree") {
            return rpcContext.error("outside_worktree", message, { message })
          }
          if (tag === "NotebookNotFound") {
            return rpcContext.error("not_found", message, { message })
          }
          return rpcContext.error("invalid_notebook", message, { message })
        }
      }
    })

    const unsubscribe = listenForKernels(context, sessionID => {
      void rpcRegistration.events.emit("kernelChanged", { sessionID }).catch(error => {
        logPluginWarnings([warningFrom("cleanup", error, "emitting kernelChanged")])
      })
    })
    let disposal: Promise<void> | undefined
    const activeHooks = new Set<Promise<void>>()
    const hookRegistration = await context.tool.hook("execute.after", (event) => {
      if (disposed) return
      const pending = (async (): Promise<void> => {
      if (event.status !== "completed") return
      if (event.result?.metadata?.error === true) return
      if (!changedNotebook(event.tool, event.input, event.result?.metadata)) return
      const requestedPath = (event.input as { filePath?: unknown } | undefined)?.filePath
      if (typeof requestedPath !== "string") return
      const resultPath = (event.result?.metadata as { filePath?: unknown } | undefined)
        ?.filePath
      const filePath =
        typeof resultPath === "string" && resultPath.length > 0
          ? resultPath
          : requestedPath
      const sink = makeWarningSink()
      const result = event.result as MutableResult | undefined
      let location: Awaited<ReturnType<typeof resolveSessionLocation>>
      let locationFromFallback = false
      try {
        location = await resolveSessionLocation(context, event.sessionID)
      } catch (error) {
        locationFromFallback = true
        sink.add(
          warningFrom("session-lookup", error, "resolving the session location")
        )
        location = {
          directory: context.location.directory,
          worktree: context.location.project.directory
        }
      }
      if (locationFromFallback && !path.isAbsolute(filePath)) {
        sink.add(
          warningFrom(
            "session-lookup",
            new Error("the session location is unavailable"),
            "skipping sidecar and diagnostic work for a relative path"
          )
        )
        attachNotebookWarnings(result, sink.drain())
        return
      }
      rememberSessionLocation(location)
      await rpcRegistration.events.emit("changed", { filePath }).catch((error) => {
        sink.add(warningFrom("cleanup", error, "emitting the changed event"))
      })

      const name = toolName(event.tool)
      const absoluteForMaterialized = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(location.directory, filePath)
      const codeChange = changesCode(name, event.result?.metadata)
      let document: Awaited<ReturnType<typeof loadDocument>> | undefined
      try {
        if (
          codeChange &&
          (await hasMaterializedDocument(
            location.directory,
            absoluteForMaterialized,
            { warningSink: sink }
          ))
        ) {
          document = await loadDocument(filePath, location, sink)
          const sidecar = materializedPath(
            document.filePath,
            location.directory
          )
          const sidecarPaths = await permissionAliases(
            sidecar,
            [location.directory, location.worktree],
            { scope: context }
          )
          const leasePath = await sidecarLeasePath(location.directory, {
            warningSink: sink,
            scope: context
          })
          const leasePaths =
            leasePath === undefined
              ? []
              : await permissionAliases(
                  leasePath,
                  [location.directory, location.worktree],
                  { scope: context }
                )
          const editPaths = [...new Set([...sidecarPaths, ...leasePaths])]
          await assertPermission({
            sessionID: event.sessionID,
            agent: event.agent,
            source: {
              type: "tool",
              messageID: event.messageID,
              id: event.id
            },
            action: "edit",
            resources: editPaths,
            save: editPaths,
            metadata: {
              filePath: document.filePath,
              operation: "materialize-refresh"
            }
          })
          await refreshMaterializedDocument(document, location.directory, {
            warningSink: sink,
            scope: context
          })
        }
      } catch (error) {
        sink.add(warningFrom("sidecar-cleanup", error, "refreshing the notebook sidecar"))
        if (result) {
          const message =
            error instanceof Error ? error.message : String(error)
          appendResultText(
            result,
            `Notebook LSP sidecar was not refreshed: ${sanitizeErrorText(message)}`
          )
        }
      }

      if (effectiveOptions.lspDiagnostics === false || !diagnosableTools.has(name)) {
        attachNotebookWarnings(result, sink.drain())
        return
      }
      if (!codeChange) {
        attachNotebookWarnings(result, sink.drain())
        return
      }
      const confineRoot = await confineRootForWorktree(location.worktree, sink)
      let permissionDenied = false
      try {
        document ??= await loadDocument(filePath, location, sink)
        if (document.languageId !== "python") return
        const displayPath =
          path.relative(location.directory, document.filePath) ||
          document.filePath
        const tempFile = diagnosticTempPath(document.filePath)
        const fallbackTemp = diagnosticFallbackTempPath(document.filePath)
        const tempPaths = await permissionAliases(
          tempFile,
          [location.directory, location.worktree],
          { scope: context }
        )
        const fallbackPaths = await permissionAliases(
          fallbackTemp,
          [location.directory, location.worktree],
          { scope: context }
        )
        const lspPaths = await permissionAliases(
          document.filePath,
          [location.directory, location.worktree],
          { scope: context }
        )
        try {
          await assertPermission({
            sessionID: event.sessionID,
            agent: event.agent,
            source: {
              type: "tool",
              messageID: event.messageID,
              id: event.id
            },
            action: "lsp",
            resources: [...lspPaths],
            save: [...lspPaths],
            metadata: { filePath: document.filePath, operation: "diagnostics" }
          })
        } catch (error) {
          permissionDenied = true
          throw error
        }
        const pyrightProbe = probePyrightCommand(effectiveOptions.pyrightPath)
        const pyrightBinary = pyrightProbe.ok ? pyrightProbe.command : undefined
        if (
          pyrightBinary !== undefined &&
          isExecutableFile(pyrightBinary) &&
          !lspPaths.includes(pyrightBinary)
        ) {
          const binaryPaths = await permissionAliases(
            pyrightBinary,
            [location.directory, location.worktree],
            { warningSink: sink, scope: context }
          )
          try {
            await assertPermission({
              sessionID: event.sessionID,
              agent: event.agent,
              source: {
                type: "tool",
                messageID: event.messageID,
                id: event.id
              },
              action: "lsp",
              resources: [...binaryPaths],
              save: [...binaryPaths],
              metadata: { filePath: document.filePath, operation: "pyright-binary" }
            })
          } catch (error) {
            permissionDenied = true
            throw error
          }
        }
        if (
          !(await isPyrightAvailable(
            effectiveOptions.pyrightPath,
            effectiveOptions.diagnosticsTimeoutMs,
            undefined,
            { warningSink: sink }
          ))
        ) {
          attachNotebookWarnings(result, sink.drain())
          return
        }
        try {
          await assertPermission({
            sessionID: event.sessionID,
            agent: event.agent,
            source: {
              type: "tool",
              messageID: event.messageID,
              id: event.id
            },
            action: "edit",
            resources: [...tempPaths],
            save: [...tempPaths],
            metadata: { filePath: document.filePath, operation: "diagnostics-temp" }
          })
        } catch (error) {
          permissionDenied = true
          throw error
        }
        const diagnostics = await diagnoseNotebook({
          tempFilePath: tempFile,
          ownedTempFile: true,
          confineRoot,
          requestFallbackPermission: async () => {
            try {
              await assertPermission({
                sessionID: event.sessionID,
                agent: event.agent,
                source: {
                  type: "tool",
                  messageID: event.messageID,
                  id: event.id
                },
                action: "edit",
                resources: [...fallbackPaths],
                save: [...fallbackPaths],
                metadata: {
                  filePath: document!.filePath,
                  operation: "diagnostics-temp-fallback"
                }
              })
            } catch (error) {
              permissionDenied = true
              throw new PermissionDeniedError({
                message:
                  error instanceof Error ? error.message : String(error),
                action: "edit",
                cause: error
              })
            }
          },
          filePath: document.filePath,
          document,
          displayPath,
          where: name === "ipynb_edit" ? "this file" : displayPath,
          ...(document.pythonPath === undefined
            ? {}
            : { pythonPath: document.pythonPath }),
          pyrightPath: effectiveOptions.pyrightPath,
          timeoutMs: effectiveOptions.diagnosticsTimeoutMs,
          warningSink: sink
        })
        if (!result) return
        if (diagnostics.text.length > 0) appendResultText(result, diagnostics.text)
        else if (
          diagnostics.skipped !== undefined &&
          diagnostics.skipped !== "pyright-not-found"
        ) {
          appendResultText(
            result,
            `Notebook diagnostics unavailable: ${diagnostics.skipped}.`
          )
        }
        if (diagnostics.diagnostics.length > 0) {
          result.metadata = {
            ...(result.metadata ?? {}),
            notebookDiagnostics: capDiagnosticMetadata(
              diagnostics.diagnostics
            )
          }
        }
      } catch (error) {
        if (permissionDenied) {
          if (result) {
            appendResultText(
              result,
              "Notebook diagnostics skipped: permission denied."
            )
          }
        } else {
          sink.add(warningFrom("python-probe", error, "running notebook diagnostics"))
          if (result) {
            appendResultText(
              result,
              `Notebook diagnostics failed: ${sanitizeErrorText(
                error instanceof Error ? error.message : String(error)
              )}`
            )
          }
        }
      } finally {
        attachNotebookWarnings(result, sink.drain())
      }
      })()
      activeHooks.add(pending)
      void pending.then(
        () => activeHooks.delete(pending),
        () => activeHooks.delete(pending)
      )
      return pending
    })

    return () => {
      if (disposal !== undefined) return disposal
      const sink = makeWarningSink()
      disposed = true
      shutdownAbort.abort(new Error("the plugin registration was disposed"))
      registration.markDisposed()
      unsubscribe()
      for (const controller of activeRpcAborts) {
        controller.abort(new Error("the plugin registration was disposed"))
      }
      disposal = (async () => {
        await Promise.allSettled([...activeHooks, ...activeRpcs])
        try {
          await bestEffort(sink, "cleanup", "hook dispose", () => hookRegistration.dispose())
          await bestEffort(sink, "cleanup", "rpc dispose", () => rpcRegistration.dispose())
          await bestEffort(sink, "cleanup", "tool dispose", () => registration.dispose())
          await bestEffort(sink, "sidecar-cleanup", "virtual documents", () =>
            cleanupVirtualDocuments(context.location.directory, {
              warningSink: sink,
              scope: context
            })
          )
          await Promise.all(
            [...sessionDirectories]
              .filter((directory) => directory !== context.location.directory)
              .map((directory) =>
                bestEffort(sink, "sidecar-cleanup", "session virtual documents", () =>
                  cleanupVirtualDocuments(directory, {
                    warningSink: sink,
                    scope: context
                  })
                )
              )
          )
        } finally {
          notebookVersions.clear()
          clearPermissionAliases(context)
          clearReadIdentities(context)
          logPluginWarnings(sink.drain())
          await disposeSharedKernelManager(context)
        }
      })()
      return disposal
    }
  }
}

export default plugin
