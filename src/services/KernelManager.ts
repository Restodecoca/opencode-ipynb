import { promises as fsp, realpathSync } from "node:fs"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import {
  PythonRunnerError,
  type NotebookError
} from "../domain/errors.js"
import {
  type RunRequest,
  type RunResponse
} from "../domain/execution.js"
import {
  type Warning,
  type WarningSink,
  warningFrom
} from "../utils/warnings.js"
import { killProcessTree } from "../utils/process-tree.js"
import {
  DEFAULT_WARM_KERNEL_IDLE_TIMEOUT_MS,
  DEFAULT_WARM_KERNEL_MAX_KERNELS,
  timerDelayMs
} from "../utils/limits.js"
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

export { killPidTree } from "../utils/process-tree.js"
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
    if (state !== undefined) clearIdleTimer(state)
    states.delete(filePath)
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

  const stopKernelIfIdle = (filePath: string, state: KernelState): void => {
    if (states.get(filePath) !== state || state.pending.size > 0 || state.inflight > 0) return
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
    if (states.get(state.filePath) === state) forgetState(state.filePath)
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
    await enforceKernelLimit()
    return state
  }

  const getOrStartUnlocked = async (
    filePath: string,
    request: RunRequest,
    runtime: KernelRuntimeOptions
  ): Promise<KernelState> => {
    const existing = states.get(filePath)
    if (
      existing &&
      existing.alive &&
      existing.pythonPath === runtime.pythonPath &&
      existing.helperPath === runtime.helperPath &&
      existing.requestedKernel === request.kernel
    ) {
      clearIdleTimer(existing)
      existing.inflight += 1
      return existing
    }
    if (existing && existing.alive) {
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
      writeInit(spawned, request)
      spawned.inflight += 1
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
    return withKernelLock(filePath, () => killKernelUnlocked(filePath, expectedState))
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
    if (expectedState !== undefined && state !== expectedState) return
    if (expectedState !== undefined && (state.pending.size > 0 || state.inflight > 0)) return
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
    if (disposed || !state.alive || states.get(state.filePath) !== state) return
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

  let evictionQueue: Promise<void> = Promise.resolve()

  const enforceKernelLimit = (): Promise<void> => {
    const run = evictionQueue.then(async () => {
      try {
        const attempted = new Set<KernelState>()
        while (!disposed) {
          const live = Array.from(states.values()).filter((state) => state.alive)
          if (live.length <= maxKernels) return
          const candidates = live
            .filter(
              (state) =>
                state.pending.size === 0 &&
                state.inflight === 0 &&
                !attempted.has(state)
            )
            .sort(
              (a, b) => a.lastUsed - b.lastUsed || a.startedAt - b.startedAt
            )
          const victim = candidates[0]
          if (victim === undefined) return
          attempted.add(victim)
          clearIdleTimer(victim)
          try {
            await killKernel(victim.filePath, victim)
          } catch (error) {
            currentSink()?.add(
              warningFrom(
                "cleanup",
                error,
                `evicting the least recently used warm kernel for ${victim.reportedPath}`
              )
            )
          }
        }
      } catch (error) {
        currentSink()?.add(
          warningFrom("cleanup", error, "enforcing the warm kernel limit")
        )
      }
    })
    evictionQueue = run
    return run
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
    scheduleIdleReap(state)
    void enforceKernelLimit()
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
      if (known !== undefined) return known.alive
    }
    const key = (() => {
      try {
        return realpathSync(filePath)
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
    return !!state && state.alive
  }

  const list = (): ReadonlyArray<KernelInfo> => {
    const out: KernelInfo[] = []
    for (const state of states.values()) {
      if (!state.alive) continue
      out.push({
        filePath: state.reportedPath,
        pid: state.pid,
        lastUsedAt: state.lastUsed,
        requestsHandled: state.requestsHandled,
        stderrTail: state.stderrTail.slice(-STDERR_TAIL_MAX).join("\n"),
        warnings: [...state.warnings]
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

  const disposeStates = async (): Promise<void> => {
    clearAllIdleTimers()
    const all = Array.from(states.keys())
    await Promise.all(all.map((k) => killKernel(k)))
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
      if (state.alive) live++
    }
    return { liveKernels: live, totalRequests }
  }

  return {
    execute,
    isRunning,
    list,
    restart,
    shutdown,
    disposeAll,
    retire,
    stats,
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
  readonly disposeAll: () => Effect.Effect<void, never>
  readonly retire?: () => Effect.Effect<void, never>
  readonly stats: () => KernelManagerStats
  readonly setWarningSink?: (sink: WarningSink | undefined) => void
}
