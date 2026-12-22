import { promises as fsp, realpathSync } from "node:fs"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import {
  PythonRunnerError,
  type NotebookError
} from "../../domain/errors.js"
import {
  type RunRequest,
  type RunResponse
} from "../../domain/execution.js"
import {
  type Warning,
  type WarningSink,
  warningFrom
} from "../../utils/warnings.js"
import { killProcessTree } from "../../utils/process/process-tree.js"
import {
  DEFAULT_WARM_KERNEL_IDLE_TIMEOUT_MS,
  DEFAULT_WARM_KERNEL_MAX_KERNELS,
  timerDelayMs
} from "../../utils/limits.js"
import {
  makeWarmKernelScopeBudget,
  type WarmKernelScopeBudget
} from "./kernel-scope-budget.js"
import { spawnKernelProcess } from "./kernel-process.js"
import {
  executeKernelRequest,
  type KernelExecutionHost
} from "./kernel-execution.js"
import {
  KERNEL_WARNINGS_MAX,
  STDERR_TAIL_MAX,
  type KernelInfo,
  type KernelManagerOptions,
  type KernelManagerStats,
  type KernelRuntimeOptions,
  type KernelState
} from "./kernel-types.js"

export { killPidTree } from "../../utils/process/process-tree.js"
export { makeWarmKernelScopeBudget, type WarmKernelScopeBudget } from "./kernel-scope-budget.js"
export type {
  KernelInfo,
  KernelManagerOptions,
  KernelManagerStats,
  KernelRuntimeOptions
} from "./kernel-types.js"


const positiveIntegerOption = (
  value: number | undefined,
  fallback: number,
  name: string
): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`)
  }
  return value
}

export const makeKernelManager = (opts: KernelManagerOptions): KernelManagerShape => {
  const idleTimeoutMs = positiveIntegerOption(
    opts.warmKernelIdleTimeoutMs,
    DEFAULT_WARM_KERNEL_IDLE_TIMEOUT_MS,
    "warmKernelIdleTimeoutMs"
  )
  const maxKernels = positiveIntegerOption(
    opts.warmKernelMaxKernels,
    DEFAULT_WARM_KERNEL_MAX_KERNELS,
    "warmKernelMaxKernels"
  )
  const states = new Map<string, KernelState>()
  const listeners = new Set<() => void>()
  const notifyChange = (): void => {
    for (const listener of listeners) {
      try {
        listener()
      } catch (error) {
        currentSink()?.add(warningFrom("cleanup", error, "kernel change listener"))
      }
    }
  }
  const managerToken = {}
  const scopeBudget: WarmKernelScopeBudget =
    opts.scopeBudget ?? makeWarmKernelScopeBudget(maxKernels)
  scopeBudget.configure(maxKernels)
  const canonicalAliases = new Map<string, string>()
  const activeSpawns = new Set<Promise<KernelState>>()
  const idleTimers = new Map<KernelState, NodeJS.Timeout>()
  let disposed = false

  const clearIdleTimer = (state: KernelState): void => {
    const timer = idleTimers.get(state)
    if (timer !== undefined) {
      clearTimeout(timer)
      idleTimers.delete(state)
    }
  }

  const clearAllIdleTimers = (): void => {
    for (const timer of idleTimers.values()) clearTimeout(timer)
    idleTimers.clear()
  }

  const forgetState = (filePath: string): void => {
    const state = states.get(filePath)
    if (state !== undefined) {
      clearIdleTimer(state)
      scopeBudget.unregister(state)
    }
    states.delete(filePath)
    notifyChange()
    for (const [alias, target] of canonicalAliases) {
      if (target === filePath) canonicalAliases.delete(alias)
    }
  }
  const kernelLocks = new Map<string, Promise<void>>()
  const sinkTarget = opts.sinkTarget ?? { sink: opts.warningSink }
  const currentSink = (): WarningSink | undefined => sinkTarget.sink
  const reported = new Set<string>()
  let totalRequests = 0

  const record = (state: KernelState, warning: Warning): void => {
    const key = `${state.filePath}|${warning.source}|${warning.detail ?? warning.message}`
    if (reported.has(key)) return
    if (reported.size >= KERNEL_WARNINGS_MAX * 5) reported.clear()
    reported.add(key)
    if (state.warnings.length >= KERNEL_WARNINGS_MAX) state.warnings.shift()
    state.warnings.push(warning)
    const targets = new Set<WarningSink>()
    for (const pending of state.pending.values()) {
      if (pending.sink !== undefined) targets.add(pending.sink)
    }
    if (targets.size === 0) {
      const sink = currentSink()
      if (sink !== undefined) targets.add(sink)
    }
    for (const sink of targets) sink.add(warning)
  }

  const stopKernelIfIdle = (
    filePath: string,
    state: KernelState,
    options?: { readonly preserveExternal?: boolean; readonly discardExternal?: boolean }
  ): void => {
    if (states.get(filePath) !== state || state.pending.size > 0 || state.inflight > 0) return
    if (options?.discardExternal && state.externalTarget) {
      clearIdleTimer(state)
      scopeBudget.unregister(state)
      forgetState(filePath)
      void terminateState(state).catch((error: unknown) => {
        currentSink()?.add(warningFrom("cleanup", error, `discarding failed kernel for ${filePath}`))
      })
      return
    }
    if (options?.preserveExternal && state.externalTarget) {
      clearIdleTimer(state)
      scheduleIdleReap(state)
      return
    }
    clearIdleTimer(state)
    void killKernel(filePath, state).catch((error: unknown) => {
      currentSink()?.add(warningFrom("cleanup", error, `stopping the warm kernel for ${filePath}`))
    })
  }

  const killFailure =
    (state: KernelState): ((error: unknown) => void) =>
    (error) =>
      record(state, warningFrom("cleanup", error, "killing the kernel process tree"))

  const withKernelLock = async <T>(
    key: string,
    task: () => Promise<T>
  ): Promise<T> => {
    const previous = kernelLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(
      () => gate,
      () => gate
    )
    kernelLocks.set(key, tail)
    await previous
    try {
      return await task()
    } finally {
      release()
      if (kernelLocks.get(key) === tail) kernelLocks.delete(key)
    }
  }

  const forgetIfCurrent = (state: KernelState): void => {
    if (states.get(state.filePath) !== state) return
    if (state.externalTarget) {
      clearIdleTimer(state)
      scopeBudget.unregister(state)
      state.alive = false
      state.status = "disconnected"
      notifyChange()
      return
    }
    forgetState(state.filePath)
  }
  const spawnKernel = async (
    filePath: string,
    runtime: KernelRuntimeOptions,
    requestedKernel: string | undefined
  ): Promise<KernelState> =>
    spawnKernelProcess(
      {
        workingDirectory: opts.workingDirectory,
        record,
        forgetIfCurrent
      },
      filePath,
      runtime,
      requestedKernel
    )

  const writeInit = (state: KernelState, request: RunRequest): void => {
    const init = { ...request, id: 0, mode: "serve" as const }
    const stdin = state.proc.stdin
    if (!stdin || !stdin.writable) {
      state.readyResolved = true
      state.rejectReady(
        new PythonRunnerError({
          message: "kernel stdin is closed",
          detail: `filePath=${state.filePath} id=0 during init`
        })
      )
      return
    }
    try {
      stdin.write(JSON.stringify(init) + "\n")
    } catch (err) {
      state.readyResolved = true
      state.rejectReady(
        new PythonRunnerError({
          message: "failed to write warm kernel init",
          detail: err instanceof Error ? err.message : String(err)
        })
      )
    }
  }

  const runtimeFromRequest = (runtime?: KernelRuntimeOptions): KernelRuntimeOptions =>
    runtime ?? { pythonPath: opts.pythonPath, helperPath: opts.helperPath }

  const getOrStart = async (
    filePath: string,
    request: RunRequest,
    runtimeInput?: KernelRuntimeOptions
  ): Promise<KernelState> => {
    const key = await canonicalPathForKernel(filePath)
    const state = await withKernelLock(key, async () => {
      const next = await getOrStartUnlocked(key, request, runtimeFromRequest(runtimeInput))
      next.reportedPath = filePath
      return next
    })
    await scopeBudget.enforce().catch((error: unknown) => {
      currentSink()?.add(warningFrom("cleanup", error, "enforcing the warm kernel limit"))
    })
    return state
  }

  const getOrStartUnlocked = async (
    filePath: string,
    request: RunRequest,
    runtime: KernelRuntimeOptions
  ): Promise<KernelState> => {
    const existing = states.get(filePath)
    if (request.mode === "runtime" && request.runtime?.action !== "status" && !existing?.alive) {
      throw new PythonRunnerError({
        message: "runtime control requires an existing kernel",
        detail: `filePath=${filePath}`
      })
    }
    if (existing?.externalTarget && (!existing.alive || existing.status === "disconnected")) {
      existing.status = "disconnected"
      notifyChange()
      throw new PythonRunnerError({
        message: "external kernel is disconnected; detach it before starting another kernel",
        detail: `filePath=${filePath}`
      })
    }
    if (existing?.externalTarget && request.mode === "runtime" &&
        request.runtime?.action === "status" && !request.connection) {
      throw new PythonRunnerError({
        message: "detach the external kernel before starting a managed kernel",
        detail: `filePath=${filePath}`
      })
    }
    if (existing?.alive && request.connection) {
      throw new PythonRunnerError({
        message: "a kernel is already running; shut it down before attaching to another target",
        detail: `filePath=${filePath}`
      })
    }
    if (
      existing?.alive &&
      (existing.externalTarget || request.mode === "runtime" || existing.status === "debugging") &&
      (existing.pythonPath !== runtime.pythonPath ||
        existing.helperPath !== runtime.helperPath ||
        (request.kernel !== undefined && existing.requestedKernel !== request.kernel))
    ) {
      throw new PythonRunnerError({
        message: existing.externalTarget
          ? "an external kernel is already attached; detach it before changing targets"
          : "cannot change the active kernel with this request",
        detail: `filePath=${filePath}`
      })
    }
    if (
      existing &&
      existing.alive &&
      existing.pythonPath === runtime.pythonPath &&
      existing.helperPath === runtime.helperPath &&
      (request.kernel === undefined || existing.requestedKernel === request.kernel)
    ) {
      clearIdleTimer(existing)
      existing.inflight += 1
      notifyChange()
      return existing
    }
    if (existing && existing.alive) {
      if (existing.pending.size > 0 || existing.inflight > 0) {
        throw new PythonRunnerError({
          message: "cannot replace a busy kernel",
          detail: `filePath=${filePath}`
        })
      }
      await killKernelUnlocked(filePath)
    }
    if (disposed) {
      throw new PythonRunnerError({
        message: "kernel manager was disposed",
        detail: `filePath=${filePath}`
      })
    }
    if (existing && !existing.alive) {
      forgetState(filePath)
    }
    const operation = (async (): Promise<KernelState> => {
      const spawned = await spawnKernel(filePath, runtime, request.kernel)
      if (disposed) {
        spawned.readyResolved = true
        if (spawned.alive) {
          killProcessTree(spawned.proc, "SIGKILL", spawned.kernelPid, killFailure(spawned))
          await new Promise<void>((resolve) => {
            if (!spawned.alive) {
              resolve()
              return
            }
            const timer = setTimeout(resolve, 1_000)
            timer.unref?.()
            spawned.proc.once("close", () => {
              clearTimeout(timer)
              resolve()
            })
          })
        }
        throw new PythonRunnerError({
          message: "kernel manager was disposed",
          detail: `filePath=${filePath}`
        })
      }
      states.set(filePath, spawned)
      spawned.kind = request.connection?.kind ?? "managed"
      spawned.externalTarget = request.connection !== undefined
      spawned.onChange = () => {
        notifyChange()
        scheduleIdleReap(spawned)
      }
      spawned.inflight += 1
      if (request.connection?.kind === "attached") {
        spawned.connectionFile = request.connection.connectionFile
      }
      if (request.connection?.kind === "server") {
        spawned.serverUrl = request.connection.serverUrl
        spawned.kernelId = request.connection.kernelId
      }
      notifyChange()
      scopeBudget.register(
        spawned,
        () => killKernel(spawned.filePath, spawned),
        (error) => {
          currentSink()?.add(
            warningFrom(
              "cleanup",
              error,
              `evicting the least recently used warm kernel for ${spawned.reportedPath}`
            )
          )
        },
        maxKernels,
        managerToken
      )
      writeInit(spawned, request)
      return spawned
    })()
    activeSpawns.add(operation)
    try {
      return await operation
    } finally {
      activeSpawns.delete(operation)
    }
  }

  const sendShutdown = (state: KernelState): Promise<void> =>
    new Promise((resolve) => {
      const id = state.nextId++
      state.shutdownRequestId = id
      const shutdownNonce = randomUUID()
      const timer = setTimeout(() => {
        state.pending.delete(id)
        handlerCleanup?.()
        if (state.shutdownRequestId === id) {
          state.shutdownRequestId = undefined
        }
        resolve()
      }, 2_000)
      let handlerCleanup: (() => void) | undefined
      state.pending.set(id, {
        nonce: shutdownNonce,
        resolve: () => {
          clearTimeout(timer)
          handlerCleanup?.()
          if (state.shutdownRequestId === id) {
            state.shutdownRequestId = undefined
          }
          resolve()
        },
        reject: () => {
          clearTimeout(timer)
          handlerCleanup?.()
          if (state.shutdownRequestId === id) {
            state.shutdownRequestId = undefined
          }
          resolve()
        },
        timer,
        cleanup: () => handlerCleanup?.()
      })
      const stdin = state.proc.stdin
      if (!stdin || !stdin.writable) {
        clearTimeout(timer)
        state.pending.delete(id)
        if (state.shutdownRequestId === id) {
          state.shutdownRequestId = undefined
        }
        resolve()
        return
      }
      const onStdinError = (): void => {
        clearTimeout(timer)
        handlerCleanup?.()
        state.pending.delete(id)
        if (state.shutdownRequestId === id) {
          state.shutdownRequestId = undefined
        }
        resolve()
      }
      stdin.once("error", onStdinError)
      handlerCleanup = () => stdin.off("error", onStdinError)
      try {
        stdin.write(JSON.stringify({ id, mode: "shutdown" }) + "\n")
      } catch (error) {
        record(
          state,
          warningFrom("cleanup", error, `sending shutdown to ${state.filePath}`)
        )
        handlerCleanup()
        clearTimeout(timer)
        state.pending.delete(id)
        if (state.shutdownRequestId === id) {
          state.shutdownRequestId = undefined
        }
        resolve()
      }
    })

  const canonicalPathForKernel = async (
    filePath: string,
    record = true
  ): Promise<string> => {
    let canonical: string
    let resolved = false
    try {
      canonical = await fsp.realpath(filePath)
      resolved = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const key = `path|${filePath}|${code ?? "EIO"}`
      if (code !== "ENOENT" && !reported.has(key)) {
        reported.add(key)
        currentSink()?.add(warningFrom("path-resolution", error, `kernel key for ${filePath}`))
      }
      canonical = filePath
    }
    if (resolved && record) {
      canonicalAliases.set(filePath, canonical)
      canonicalAliases.set(canonical, canonical)
    }
    return canonical
  }

  const killKernel = async (inputPath: string, expectedState?: KernelState): Promise<void> => {
    const recorded = canonicalAliases.get(inputPath)
    const canonical = await canonicalPathForKernel(inputPath, false)
    const filePath =
      recorded !== undefined && states.has(recorded) ? recorded : canonical
    return withKernelLock(filePath, async () => {
      if (!expectedState && states.get(filePath)?.externalTarget) return
      await killKernelUnlocked(filePath, expectedState)
    })
  }

  const killKernelUnlocked = async (
    filePath: string,
    expectedState?: KernelState
  ): Promise<void> => {
    const state = states.get(filePath)
    if (!state) {
      forgetState(filePath)
      return
    }
    if (expectedState !== undefined) {
      if (state !== expectedState || state.pending.size || state.inflight ||
          state.status === "debugging" || state.status === "external" ||
          state.status === "busy") return
      if (state.externalTarget) {
        clearIdleTimer(state)
        scopeBudget.unregister(state)
        state.status = "disconnected"
        notifyChange()
        await terminateState(state)
        return
      }
    }
    forgetState(filePath)
    await terminateState(state)
  }

  const terminateState = async (state: KernelState): Promise<void> => {
    if (!state.alive) return
    await sendShutdown(state)
    if (state.alive) {
      killProcessTree(state.proc, "SIGTERM", state.kernelPid, killFailure(state))
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          if (state.alive)
            killProcessTree(state.proc, "SIGKILL", state.kernelPid, killFailure(state))
          resolve()
        }, 3_000)
        state.proc.once("close", () => {
          clearTimeout(t)
          resolve()
        })
      })
    }
  }

  const scheduleIdleReap = (state: KernelState): void => {
    clearIdleTimer(state)
    if (disposed || !state.alive || state.status === "debugging" ||
        state.status === "external" || state.status === "busy" ||
        states.get(state.filePath) !== state) return
    if (state.pending.size > 0 || state.inflight > 0) return
    const rawElapsed = Date.now() - state.lastUsed
    const elapsed = rawElapsed > 0 ? rawElapsed : 0
    const rawDelay = idleTimeoutMs - elapsed
    const delay = rawDelay > 0 ? rawDelay : 0
    const timer = setTimeout(() => {
      if (idleTimers.get(state) !== timer) return
      idleTimers.delete(state)
      if (disposed || states.get(state.filePath) !== state) return
      if (!state.alive || state.pending.size > 0 || state.inflight > 0) return
      if (state.status === "debugging" || state.status === "external" || state.status === "busy") return
      if (Date.now() - state.lastUsed < idleTimeoutMs) {
        scheduleIdleReap(state)
        return
      }
      void killKernel(state.filePath, state).catch((error: unknown) => {
        currentSink()?.add(
          warningFrom(
            "cleanup",
            error,
            `idle timeout shutdown for ${state.reportedPath}`
          )
        )
      })
    }, timerDelayMs(delay))
    timer.unref?.()
    idleTimers.set(state, timer)
  }

  const noteRequestFinished = (state: KernelState): void => {
    if (disposed) {
      clearIdleTimer(state)
      return
    }
    if (states.get(state.filePath) !== state || !state.alive) {
      clearIdleTimer(state)
      return
    }
    state.lastUsed = Date.now()
    notifyChange()
    scheduleIdleReap(state)
    void scopeBudget.enforce().catch((error: unknown) => {
      currentSink()?.add(warningFrom("cleanup", error, "enforcing the warm kernel limit"))
    })
  }

  let activeExecutions = 0

  const executionHost: KernelExecutionHost = {
    isDisposed: () => disposed,
    canonicalPathForKernel,
    getOrStart,
    record,
    stopKernelIfIdle,
    onRequestFinished: noteRequestFinished,
    canonicalAliases,
    defaultTimeoutMs: opts.defaultTimeoutMs,
    markResponse: () => {
      totalRequests++
    }
  }

  const execute: KernelManagerShape["execute"] = (
    filePath,
    request,
    runtime,
    options
  ) =>
    Effect.suspend(() => {
      activeExecutions += 1
      return executeKernelRequest(executionHost, filePath, request, runtime, options).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeExecutions -= 1
            if (activeExecutions < 0) activeExecutions = 0
          })
        )
      )
    })

  const isRunning = (filePath: string): boolean => {
    const aliased = canonicalAliases.get(filePath)
    if (aliased !== undefined) {
      const known = states.get(aliased)
      if (known !== undefined) return known.alive && known.status !== "disconnected"
    }
    const key = (() => {
      try {
        return realpathSync.native(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          currentSink()?.add(
            warningFrom("path-resolution", error, `kernel lookup for ${filePath}`)
          )
        }
        return filePath
      }
    })()
    const state = states.get(key)
    return !!state && state.alive && state.status !== "disconnected"
  }

  const list = (): ReadonlyArray<KernelInfo> => {
    const out: KernelInfo[] = []
    for (const state of states.values()) {
      if (!state.alive && !state.externalTarget) continue
      out.push({
        filePath: state.reportedPath,
        canonicalPath: state.filePath,
        pid: state.pid,
        lastUsedAt: state.lastUsed,
        requestsHandled: state.requestsHandled,
        stderrTail: state.stderrTail.slice(-STDERR_TAIL_MAX).join("\n"),
        warnings: [...state.warnings],
        kind: state.kind ?? "managed",
        status: !state.alive || state.status === "disconnected"
          ? "disconnected"
          : state.inflight > 0 ? "busy" : state.status ?? "idle",
        ...(state.kernelName === undefined ? {} : { kernelName: state.kernelName }),
        ...(state.kernelSession === undefined ? {} : { kernelSession: state.kernelSession }),
        ...(state.language === undefined ? {} : { language: state.language }),
        ...(state.languageVersion === undefined ? {} : { languageVersion: state.languageVersion }),
        ...(state.externalCount === undefined ? {} : { externalCount: state.externalCount }),
        ...(state.serverUrl === undefined ? {} : { serverUrl: state.serverUrl }),
        ...(state.kernelId === undefined ? {} : { kernelId: state.kernelId }),
        ...(state.connectionFile === undefined ? {} : { connectionFile: state.connectionFile })
      })
    }
    return out
  }

  const restart = (filePath: string): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      await killKernel(filePath)
    })

  const shutdown = (filePath: string): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      await killKernel(filePath)
    })

  const detach = (filePath: string): Effect.Effect<void, NotebookError> =>
    Effect.tryPromise({
      try: async () => {
        const canonical =
          canonicalAliases.get(filePath) ??
          await canonicalPathForKernel(filePath, false)
        await withKernelLock(canonical, async () => {
          const state = states.get(canonical)
          if (!state?.externalTarget) return
          if (state.pending.size > 0 || state.inflight > 0) {
            throw new PythonRunnerError({
              message: "cannot detach a busy external kernel",
              detail: `filePath=${filePath}`
            })
          }
          await killKernelUnlocked(canonical)
        })
      },
      catch: (error) =>
        new PythonRunnerError({
          message: "failed to detach external kernel",
          detail: error instanceof Error ? error.message : String(error)
        })
    })

  const disposeStates = async (): Promise<void> => {
    clearAllIdleTimers()
    const all = Array.from(states.keys())
    await Promise.all(all.map((key) => withKernelLock(key, () => killKernelUnlocked(key))))
    states.clear()
    canonicalAliases.clear()
  }

  const disposeAll = (): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      disposed = true
      clearAllIdleTimers()
      await Promise.allSettled([...activeSpawns])
      await disposeStates()
    })

  const retire = (): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      disposed = true
      clearAllIdleTimers()
      while (
        activeExecutions > 0 ||
        activeSpawns.size > 0 ||
        Array.from(states.values()).some(
          (state) => state.pending.size > 0 || state.inflight > 0
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      await disposeStates()
    })

  const stats = (): KernelManagerStats => {
    let live = 0
    for (const state of states.values()) {
      if (state.alive && state.status !== "disconnected") live++
    }
    return { liveKernels: live, totalRequests }
  }

  return {
    execute,
    isRunning,
    list,
    restart,
    shutdown,
    detach,
    disposeAll,
    retire,
    stats,
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setWarningSink: (next) => {
      sinkTarget.sink = next
    }
  }
}

export interface KernelManagerShape {
  readonly execute: (
    filePath: string,
    request: RunRequest,
    runtime?: KernelRuntimeOptions,
    options?: {
      readonly signal?: AbortSignal
      readonly warningSink?: WarningSink
      readonly aliasPath?: string
    }
  ) => Effect.Effect<RunResponse, NotebookError>
  readonly isRunning: (filePath: string) => boolean
  readonly list: () => ReadonlyArray<KernelInfo>
  readonly restart: (filePath: string) => Effect.Effect<void, never>
  readonly shutdown: (filePath: string) => Effect.Effect<void, never>
  readonly detach?: (filePath: string) => Effect.Effect<void, NotebookError>
  readonly disposeAll: () => Effect.Effect<void, never>
  readonly retire?: () => Effect.Effect<void, never>
  readonly stats: () => KernelManagerStats
  readonly onChange?: (listener: () => void) => () => void
  readonly setWarningSink?: (sink: WarningSink | undefined) => void
}
