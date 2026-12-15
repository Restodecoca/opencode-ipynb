import { promises as fsp, realpathSync } from "node:fs"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import {
  NotebookExecutionError,
  PythonRunnerError,
  type NotebookError
} from "../domain/errors.js"
import {
  RunResponseSchema,
  type RunRequest,
  type RunResponse
} from "../domain/execution.js"
import { requestBudgetMs } from "../utils/limits.js"
import {
  type Warning,
  type WarningSink,
  warningFrom
} from "../utils/warnings.js"
import { killProcessTree } from "../utils/process-tree.js"
import { spawnKernelProcess } from "./kernel-process.js"
import {
  KERNEL_WARNINGS_MAX,
  STDERR_TAIL_MAX,
  withTimeout,
  type KernelInfo,
  type KernelManagerOptions,
  type KernelManagerStats,
  type KernelRuntimeOptions,
  type KernelState,
  type PendingRequest
} from "./kernel-types.js"

export { killPidTree } from "../utils/process-tree.js"
export type {
  KernelInfo,
  KernelManagerOptions,
  KernelManagerStats,
  KernelRuntimeOptions
} from "./kernel-types.js"


export const makeKernelManager = (opts: KernelManagerOptions): KernelManagerShape => {
  const states = new Map<string, KernelState>()
  const canonicalAliases = new Map<string, string>()
  let disposed = false

  const forgetState = (filePath: string): void => {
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
  const spawnKernel = (
    filePath: string,
    runtime: KernelRuntimeOptions,
    requestedKernel: string | undefined
  ): KernelState =>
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
    return withKernelLock(key, async () => {
      const state = await getOrStartUnlocked(key, request, runtimeFromRequest(runtimeInput))
      state.reportedPath = filePath
      return state
    })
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
    const state = spawnKernel(filePath, runtime, request.kernel)
    states.set(filePath, state)
    writeInit(state, request)
    state.inflight += 1
    return state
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
      } catch {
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

  let activeExecutions = 0

  const executeUnwrapped = Effect.fnUntraced(function* (
    filePath: string,
    request: RunRequest,
    runtime?: KernelRuntimeOptions,
    options?: {
      readonly signal?: AbortSignal
      readonly warningSink?: WarningSink
      readonly aliasPath?: string
    }
  ) {
      if (disposed) {
        return yield* new PythonRunnerError({
          message: "kernel manager was disposed",
          detail: `filePath=${filePath}`
        })
      }
      if (options?.signal?.aborted) {
        return yield* new PythonRunnerError({
          message: "warm kernel request aborted",
          detail: `filePath=${filePath}`
        })
      }
      const kernelPath = yield* Effect.promise(() => canonicalPathForKernel(filePath))
      const state = yield* Effect.tryPromise({
        try: () => getOrStart(kernelPath, request, runtime),
        catch: (err) =>
          new PythonRunnerError({
            message: "failed to start warm kernel",
            detail: err instanceof Error ? err.message : String(err)
          })
      })
      state.reportedPath = options?.aliasPath ?? filePath
      if (options?.aliasPath !== undefined) {
        canonicalAliases.set(options.aliasPath, state.filePath)
      }
      canonicalAliases.set(state.filePath, state.filePath)
      const requestSink = options?.warningSink
      const timeoutMs = request.timeoutMs ?? opts.defaultTimeoutMs
      let readyInflight = true
      const releaseReady = (): void => {
        if (!readyInflight) return
        readyInflight = false
        state.inflight = Math.max(0, state.inflight - 1)
      }
      yield* Effect.tryPromise({
        try: () =>
          withTimeout(
            state.readyPromise,
            timeoutMs,
            "warm kernel did not become ready before the timeout",
            options?.signal
          ),
        catch: (err) =>
          err instanceof PythonRunnerError
            ? err
            : new PythonRunnerError({
                message: "warm kernel failed to become ready",
                detail: err instanceof Error ? err.message : String(err)
              })
      }).pipe(
        Effect.ensuring(Effect.sync(releaseReady)),
        Effect.tapError(() => Effect.sync(() => stopKernelIfIdle(kernelPath, state)))
      )
      state.inflight += 1
      const releaseInflight = (): void => {
        state.inflight = Math.max(0, state.inflight - 1)
      }
      const id = state.nextId++
      const nonce = randomUUID()
      const raw = yield* Effect.tryPromise<RunResponse, PythonRunnerError>({
        try: () =>
          new Promise<RunResponse>((resolve, reject) => {
            let timer: NodeJS.Timeout | undefined
            let requestClosed = false
            let cleanupStdinError: (() => void) | undefined
            let cleanupAbort: (() => void) | undefined
            const cleanupRequest = (): void => {
              if (requestClosed) return
              requestClosed = true
              if (timer !== undefined) clearTimeout(timer)
              cleanupStdinError?.()
              cleanupAbort?.()
              state.pending.delete(id)
              releaseInflight()
            }
            const handler: PendingRequest = {
              resolve: (r) => {
                cleanupRequest()
                resolve(r)
              },
              reject: (e) => {
                cleanupRequest()
                reject(e)
              },
              timer: undefined,
              cleanup: cleanupRequest,
              ...(requestSink === undefined ? {} : { sink: requestSink }),
              nonce
            }
            state.pending.set(id, handler)
            const armTimer = (): void => {
              if (timer !== undefined) return
              timer = setTimeout(() => {
                if (requestClosed) return
                cleanupRequest()
                stopKernelIfIdle(kernelPath, state)
                reject(
                  new PythonRunnerError({
                    message: `warm kernel request timed out after ${requestBudgetMs(timeoutMs)}ms`,
                    detail: `filePath=${kernelPath} id=${id} cellTimeoutMs=${timeoutMs}`
                  })
                )
              }, requestBudgetMs(timeoutMs))
              timer.unref?.()
              handler.timer = timer
            }
            const onAbort = () => {
              if (requestClosed) return
              const stdin = state.proc.stdin
              if (stdin?.writable) {
                try {
                  stdin.write(JSON.stringify({ mode: "cancel", id }) + "\n")
                } catch (error) {
                  record(
                    state,
                    warningFrom("cleanup", error, `cancelling request ${id}`)
                  )
                }
              }
              cleanupRequest()
              stopKernelIfIdle(kernelPath, state)
              reject(
                new PythonRunnerError({
                  message: "warm kernel request aborted",
                  detail: `filePath=${kernelPath} id=${id}`
                })
              )
            }
            if (options?.signal?.aborted) {
              onAbort()
              return
            }
            options?.signal?.addEventListener("abort", onAbort, { once: true })
            cleanupAbort = () =>
              options?.signal?.removeEventListener("abort", onAbort)
            let payload: string
            try {
              payload =
                JSON.stringify({ ...request, filePath: kernelPath, id, nonce }) + "\n"
            } catch (err) {
              cleanupRequest()
              reject(
                new PythonRunnerError({
                  message: "failed to serialize warm kernel request",
                  detail: err instanceof Error ? err.message : String(err)
                })
              )
              return
            }
            try {
              const stdin = state.proc.stdin
              if (!stdin || !stdin.writable) {
                cleanupRequest()
                stopKernelIfIdle(kernelPath, state)
                reject(
                  new PythonRunnerError({
                    message: "kernel stdin is closed",
                    detail: `filePath=${filePath} id=${id}`
                  })
                )
                return
              }
              const onStdinError = (): void => {
                if (requestClosed) return
                cleanupRequest()
                stopKernelIfIdle(kernelPath, state)
                reject(
                  new PythonRunnerError({
                    message: "kernel stdin is closed",
                    detail: `filePath=${filePath} id=${id}`
                  })
                )
              }
              stdin.once("error", onStdinError)
              cleanupStdinError = () => stdin.off("error", onStdinError)
              armTimer()
              stdin.write(payload)
            } catch (err) {
              cleanupRequest()
              stopKernelIfIdle(kernelPath, state)
              reject(
                new PythonRunnerError({
                  message: "failed to write to warm kernel stdin",
                  detail: err instanceof Error ? err.message : String(err)
                })
              )
            }
          }),
        catch: (err) =>
          err instanceof PythonRunnerError
            ? err
            : new PythonRunnerError({
                message: "warm kernel request failed",
                detail: err instanceof Error ? err.message : String(err)
              })
      })
      const parsed = RunResponseSchema.safeParse(raw)
      if (!parsed.success) {
        return yield* new PythonRunnerError({
          message: "warm kernel returned an invalid response",
          detail: parsed.error.issues
            .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
            .join("; ")
        })
      }
      const response = parsed.data
      if (!response.success && response.error) {
        const cap = Math.max(0, request.maxOutputChars ?? 6_000)
        const ename = response.error.ename.slice(0, cap)
        const evalue = response.error.evalue.slice(
          0,
          Math.max(0, cap - ename.length - 2)
        )
        return yield* new NotebookExecutionError({
          message: `${ename}: ${evalue}`,
          filePath: request.filePath,
          cellIndex: response.error.cellIndex
        })
      }
      state.requestsHandled++
      state.lastUsed = Date.now()
      totalRequests++
      return response
    })

  const execute: KernelManagerShape["execute"] = (
    filePath,
    request,
    runtime,
    options
  ) =>
    Effect.suspend(() => {
      activeExecutions += 1
      return executeUnwrapped(filePath, request, runtime, options).pipe(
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
    const all = Array.from(states.keys())
    await Promise.all(all.map((k) => killKernel(k)))
    states.clear()
    canonicalAliases.clear()
  }

  const disposeAll = (): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      disposed = true
      await disposeStates()
    })

  const retire = (): Effect.Effect<void, never> =>
    Effect.promise(async () => {
      disposed = true
      while (
        activeExecutions > 0 ||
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
