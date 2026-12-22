import type { ToolContext } from "../tool.js"
import { Effect } from "effect"
import {
  PluginOptionsSchema,
  parsePluginOptions,
  probePythonPath,
  type PluginOptions
} from "../plugin-options.js"
import { makePathService, type PathServiceShape } from "./path/PathService.js"
import { makePermissionService, type PermissionServiceShape } from "./PermissionService.js"
import { makeNotebookFileService, type NotebookFileServiceShape } from "./notebook-file/NotebookFileService.js"
import { makeInspectImpl } from "./NotebookInspectService.js"
import { makeReadImpl, type NotebookReadServiceShape } from "./NotebookReadService.js"
import { makeEditImpl, type NotebookEditServiceShape } from "./notebook-edit/NotebookEditService.js"
import { makeCleanImpl, type NotebookCleanServiceShape } from "./NotebookCleanService.js"
import { makeOutputImpl, type NotebookOutputServiceShape } from "./notebook-output/NotebookOutputService.js"
import { makeExportImpl, type NotebookExportServiceShape } from "./NotebookExportService.js"
import { makeCreateImpl, type NotebookCreateServiceShape } from "./NotebookCreateService.js"
import { makeImportImpl, type NotebookImportServiceShape } from "./NotebookImportService.js"
import { makeExecutionImpl, type NotebookExecutionServiceShape } from "./execution/NotebookExecutionService.js"
import { makePythonService, type PythonServiceShape } from "./python/PythonService.js"
import { observeKernelManager } from "./kernel-session.js"
import {
  makeKernelManager,
  makeWarmKernelScopeBudget,
  type KernelManagerShape,
  type WarmKernelScopeBudget
} from "./kernel/KernelManager.js"
import type { WarningSink } from "../utils/warnings.js"
import { warningFrom } from "../utils/warnings.js"

export { type PathServiceShape, type PathEnv, makePathService } from "./path/PathService.js"
export { type PermissionServiceShape, type PermissionRequest, type PermissionKind, makePermissionService } from "./PermissionService.js"
export { type NotebookFileServiceShape, makeNotebookFileService } from "./notebook-file/NotebookFileService.js"
export { makeInspectImpl } from "./NotebookInspectService.js"
export { type NotebookReadServiceShape, makeReadImpl } from "./NotebookReadService.js"
export { type NotebookEditServiceShape, makeEditImpl } from "./notebook-edit/NotebookEditService.js"
export { type NotebookCleanServiceShape, makeCleanImpl } from "./NotebookCleanService.js"
export { type NotebookOutputServiceShape, makeOutputImpl } from "./notebook-output/NotebookOutputService.js"
export { type NotebookExportServiceShape, makeExportImpl } from "./NotebookExportService.js"
export { type NotebookCreateServiceShape, makeCreateImpl } from "./NotebookCreateService.js"
export { type NotebookImportServiceShape, makeImportImpl } from "./NotebookImportService.js"
export { type NotebookExecutionServiceShape, makeExecutionImpl } from "./execution/NotebookExecutionService.js"
export {
  type PythonServiceShape,
  type PythonDoctor,
  type PythonProbeResult,
  type DependencyCheck,
  type PythonServiceOptions,
  makePythonService
} from "./python/PythonService.js"
export {
  type KernelManagerShape,
  type KernelInfo,
  type KernelManagerStats,
  type KernelManagerOptions,
  type KernelRuntimeOptions,
  makeKernelManager
} from "./kernel/KernelManager.js"

export interface NotebookServices {
  readonly path: PathServiceShape
  readonly permission: PermissionServiceShape
  readonly file: NotebookFileServiceShape
  readonly python: PythonServiceShape
  readonly kernel: KernelManagerShape
  readonly pythonPath: string | undefined
  readonly pythonPathError: string | undefined
  readonly envOptionsError: string | undefined
  readonly inspect: ReturnType<typeof makeInspectImpl>
  readonly read: NotebookReadServiceShape
  readonly edit: NotebookEditServiceShape
  readonly clean: NotebookCleanServiceShape
  readonly output: NotebookOutputServiceShape
  readonly export: NotebookExportServiceShape
  readonly create: NotebookCreateServiceShape
  readonly import: NotebookImportServiceShape
  readonly execution: NotebookExecutionServiceShape
}

const sharedPythonServices = new Map<string, PythonServiceShape>()
const MAX_SHARED_PYTHON_SERVICES = 32

const getOrCreatePythonService = (opts: {
  readonly pythonPath: string | undefined
  readonly preferUv: boolean
  readonly helperRelativePath: string
  readonly pythonSource?: "options" | "env" | undefined
}): PythonServiceShape => {
  const key = JSON.stringify([
    opts.pythonPath ?? "",
    opts.preferUv,
    opts.helperRelativePath,
    opts.pythonSource ?? ""
  ])
  const existing = sharedPythonServices.get(key)
  if (existing) return existing
  const service = makePythonService(opts)
  sharedPythonServices.set(key, service)
  if (sharedPythonServices.size > MAX_SHARED_PYTHON_SERVICES) {
    const oldest = sharedPythonServices.keys().next().value
    if (oldest !== undefined) sharedPythonServices.delete(oldest)
  }
  return service
}

const defaultKernelScope = {}
const sharedKernelManagers = new Map<object, Map<string, KernelManagerShape>>()
const retiringKernelManagers = new Map<object, Set<KernelManagerShape>>()
const scopeKernelBudgets = new WeakMap<object, WarmKernelScopeBudget>()

const retireSharedKernelManager = (
  owner: object,
  manager: KernelManagerShape,
  warningSink?: WarningSink
): void => {
  const retiring = retiringKernelManagers.get(owner) ?? new Set()
  retiring.add(manager)
  retiringKernelManagers.set(owner, retiring)
  const cleanup = (): void => {
    const current = retiringKernelManagers.get(owner)
    if (!current) return
    current.delete(manager)
    if (current.size === 0) retiringKernelManagers.delete(owner)
  }
  const retirement =
    manager.retire !== undefined ? manager.retire() : manager.disposeAll()
  void Effect.runPromise(retirement).then(
    () => cleanup(),
    (error) => {
      cleanup()
      warningSink?.add(
        warningFrom("cleanup", error, "retiring the previous kernel manager")
      )
    }
  )
}

const getOrCreateSharedKernelManager = (
  opts: {
    readonly pythonPath: string | undefined
    readonly helperPath: string
    readonly workingDirectory: string
    readonly sessionID: string
    readonly defaultTimeoutMs: number
    readonly warmKernelIdleTimeoutMs: number
    readonly warmKernelMaxKernels: number
    readonly warningSink?: WarningSink | undefined
  },
  scope?: object
): KernelManagerShape => {
  const owner = scope ?? defaultKernelScope
  let managers = sharedKernelManagers.get(owner)
  if (!managers) {
    managers = new Map()
    sharedKernelManagers.set(owner, managers)
  }
  let scopeBudget = scopeKernelBudgets.get(owner)
  if (scopeBudget === undefined) {
    scopeBudget = makeWarmKernelScopeBudget(opts.warmKernelMaxKernels)
    scopeKernelBudgets.set(owner, scopeBudget)
  } else {
    scopeBudget.configure(opts.warmKernelMaxKernels)
  }
  const key = JSON.stringify([
    opts.pythonPath ?? "",
    opts.helperPath,
    opts.workingDirectory,
    opts.defaultTimeoutMs,
    opts.warmKernelIdleTimeoutMs,
    opts.warmKernelMaxKernels,
    opts.sessionID
  ])
  const existing = managers.get(key)
  if (existing) {
    if (opts.warningSink !== undefined) existing.setWarningSink?.(opts.warningSink)
    return existing
  }
  const requestedSession: string | undefined = opts.sessionID
  for (const [existingKey, existingManager] of [...managers.entries()]) {
    const [, , workingDirectory, , , , sessionID] = JSON.parse(existingKey) as unknown[]
    const sessionMatches =
      sessionID === requestedSession ||
      (sessionID === null && requestedSession === undefined)
    if (!sessionMatches) continue
    if (sessionID === null && workingDirectory !== opts.workingDirectory) continue
    managers.delete(existingKey)
    retireSharedKernelManager(owner, existingManager, opts.warningSink)
  }
  const sinkTarget: { sink?: WarningSink | undefined } = { sink: opts.warningSink }
  const manager = makeKernelManager({
    pythonPath: opts.pythonPath ?? "python",
    helperPath: opts.helperPath,
    workingDirectory: opts.workingDirectory,
    defaultTimeoutMs: opts.defaultTimeoutMs,
    warmKernelIdleTimeoutMs: opts.warmKernelIdleTimeoutMs,
    warmKernelMaxKernels: opts.warmKernelMaxKernels,
    scopeBudget,
    sinkTarget
  })
  observeKernelManager(manager, owner, opts.sessionID)
  managers.set(key, manager)
  return manager
}

export const disposeSharedKernelManager = async (scope?: object): Promise<void> => {
  const owners =
    scope === undefined
      ? new Set([
          ...sharedKernelManagers.keys(),
          ...retiringKernelManagers.keys()
        ])
      : new Set([scope])
  const managers: KernelManagerShape[] = []
  for (const owner of owners) {
    scopeKernelBudgets.delete(owner)
    const owned = sharedKernelManagers.get(owner)
    if (owned) {
      sharedKernelManagers.delete(owner)
      managers.push(...owned.values())
    }
    const retiring = retiringKernelManagers.get(owner)
    if (retiring) {
      retiringKernelManagers.delete(owner)
      managers.push(...retiring)
    }
  }
  await Promise.all(
    [...new Set(managers)].map((manager) =>
      Effect.runPromise(manager.disposeAll())
    )
  )
}

export interface BuildServicesOptions {
  readonly warningSink?: WarningSink | undefined
}

export const buildServices = (
  ctx: ToolContext,
  options: BuildServicesOptions = {}
): NotebookServices => {
  const resolvedOptions = resolveOptionsWithError(ctx.pluginOptions)
  const resolved = resolvedOptions.options
  const envOptionsErrorMessage = resolvedOptions.error
  const warningSink = options.warningSink
  const pathSvc: PathServiceShape = makePathService({
    directory: ctx.directory,
    worktree: ctx.worktree,
    platform: process.platform,
    allowOutsideWorktree: resolved.allowOutsideWorktree,
    signal: ctx.abort,
    warningSink
  })
  const permissionSvc: PermissionServiceShape = makePermissionService(ctx, {
    warningSink
  })
  const fileSvc: NotebookFileServiceShape = makeNotebookFileService({
    ...(resolved.allowOutsideWorktree ? {} : { worktree: ctx.worktree }),
    warningSink,
    signal: ctx.abort,
    scope: ctx.pluginScope
  })
  const pythonProbe = probePythonPath(resolved)
  const pythonPath = pythonProbe.ok ? pythonProbe.path : undefined
  const pythonPathError = pythonProbe.ok
    ? undefined
    : pythonProbe.error.message
  const envPython = process.env.OPENCODE_IPYNB_PYTHON
  const pythonSource =
    envPython !== undefined && envPython.trim().length > 0
      ? "env"
      : resolved.pythonPath !== undefined
        ? "options"
        : undefined
  const pythonSvc: PythonServiceShape = getOrCreatePythonService({
    pythonPath,
    preferUv: resolved.preferUv,
    helperRelativePath: resolved.helperRelativePath,
    pythonSource
  })
  const kernelMgr: KernelManagerShape = getOrCreateSharedKernelManager(
    {
      pythonPath,
      helperPath: resolved.helperRelativePath,
      workingDirectory: ctx.directory,
      sessionID: ctx.sessionID,
      defaultTimeoutMs: resolved.defaultTimeoutMs,
      warmKernelIdleTimeoutMs: resolved.warmKernelIdleTimeoutMs,
      warmKernelMaxKernels: resolved.warmKernelMaxKernels,
      warningSink
    },
    ctx.pluginScope
  )
  const inspectSvc = makeInspectImpl(pathSvc, fileSvc)
  const readSvc = makeReadImpl(pathSvc, fileSvc)
  const editSvc = makeEditImpl(pathSvc, fileSvc, permissionSvc)
  const cleanSvc = makeCleanImpl(pathSvc, fileSvc, permissionSvc)
  const outputSvc = makeOutputImpl(pathSvc, fileSvc, permissionSvc)
  const exportSvc = makeExportImpl(pathSvc, fileSvc, permissionSvc, ctx.abort)
  const createSvc = makeCreateImpl(pathSvc, fileSvc, permissionSvc)
  const importSvc = makeImportImpl(pathSvc, fileSvc, createSvc)
  const executionSvc = makeExecutionImpl(pathSvc, fileSvc, permissionSvc, pythonSvc, {
    kernelManager: kernelMgr,
    warmKernel: resolved.warmKernel,
    defaultTimeoutMs: resolved.defaultTimeoutMs,
    ...(pythonPath === undefined ? {} : { pythonPath }),
    ...(warningSink === undefined ? {} : { warningSink })
  })
  return {
    path: pathSvc,
    permission: permissionSvc,
    file: fileSvc,
    python: pythonSvc,
    kernel: kernelMgr,
    pythonPath,
    pythonPathError,
    envOptionsError: envOptionsErrorMessage,
    inspect: inspectSvc,
    read: readSvc,
    edit: editSvc,
    clean: cleanSvc,
    output: outputSvc,
    export: exportSvc,
    create: createSvc,
    import: importSvc,
    execution: executionSvc
  }
}

const parseResolvedOptions = (value: unknown): PluginOptions => {
  const safe = PluginOptionsSchema.safeParse(value)
  return safe.success ? safe.data : parsePluginOptions({})
}

let cachedEnvOptions: { readonly raw: string; readonly value: PluginOptions } | undefined
const cachedInstanceOptions = new WeakMap<object, PluginOptions>()

export interface ResolvedPluginOptions {
  readonly options: PluginOptions
  readonly error?: string | undefined
}

export const resolveOptionsWithError = (
  instanceOptions?: unknown
): ResolvedPluginOptions => {
  const raw = process.env.OPENCODE_IPYNB_OPTIONS
  if (raw) {
    if (cachedEnvOptions?.raw === raw) {
      return { options: cachedEnvOptions.value }
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      const safe = PluginOptionsSchema.safeParse(parsed)
      if (!safe.success) {
        const issue = safe.error.issues[0]
        throw new Error(
          issue === undefined
            ? "invalid plugin options"
            : `invalid plugin options: ${issue.path.join(".")} ${issue.message}`
        )
      }
      cachedEnvOptions = { raw, value: safe.data }
      return { options: safe.data }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const options =
        instanceOptions !== undefined && instanceOptions !== null
          ? parseResolvedOptions(instanceOptions)
          : parsePluginOptions({})
      return { options, error: message }
    }
  }
  if (instanceOptions !== undefined && instanceOptions !== null) {
    if (typeof instanceOptions === "object") {
      const cached = cachedInstanceOptions.get(instanceOptions)
      if (cached) return { options: cached }
      const value = parseResolvedOptions(instanceOptions)
      cachedInstanceOptions.set(instanceOptions, value)
      return { options: value }
    }
    return { options: parseResolvedOptions(instanceOptions) }
  }
  return { options: parsePluginOptions({}) }
}

export const resolveOptionsFromEnv = (instanceOptions?: unknown): PluginOptions =>
  resolveOptionsWithError(instanceOptions).options

