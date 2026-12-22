import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import {
  NotebookExecutionError,
  PythonRunnerError
} from "../../domain/errors.js"
import {
  RunResponseSchema,
  type RunRequest,
  type RunResponse
} from "../../domain/execution.js"
import { requestBudgetMs } from "../../utils/limits.js"
import { type Warning, type WarningSink, warningFrom } from "../../utils/warnings.js"
import {
  withTimeout,
  type KernelRuntimeOptions,
  type KernelState,
  type PendingRequest
} from "./kernel-types.js"

export interface KernelExecutionOptions {
  readonly signal?: AbortSignal
  readonly warningSink?: WarningSink
  readonly aliasPath?: string
}

export interface KernelExecutionHost {
  readonly isDisposed: () => boolean
  readonly canonicalPathForKernel: (filePath: string, record?: boolean) => Promise<string>
  readonly getOrStart: (
    filePath: string,
    request: RunRequest,
    runtime?: KernelRuntimeOptions
  ) => Promise<KernelState>
  readonly record: (state: KernelState, warning: Warning) => void
  readonly stopKernelIfIdle: (
    filePath: string,
    state: KernelState,
    options?: { readonly preserveExternal?: boolean; readonly discardExternal?: boolean }
  ) => void
  readonly onRequestFinished: (state: KernelState) => void
  readonly canonicalAliases: Map<string, string>
  readonly defaultTimeoutMs: number
  readonly markResponse: () => void
}

export const executeKernelRequest = Effect.fnUntraced(function* (
  host: KernelExecutionHost,
  filePath: string,
  request: RunRequest,
  runtime?: KernelRuntimeOptions,
  options?: {
    readonly signal?: AbortSignal
    readonly warningSink?: WarningSink
    readonly aliasPath?: string
  }
) {
    if (host.isDisposed()) {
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
    const kernelPath = yield* Effect.promise(() => host.canonicalPathForKernel(filePath))
    const state = yield* Effect.tryPromise({
      try: () => host.getOrStart(kernelPath, request, runtime),
      catch: (err) =>
        new PythonRunnerError({
          message: "failed to start warm kernel",
          detail: err instanceof Error ? err.message : String(err)
        })
    })
    state.reportedPath = options?.aliasPath ?? filePath
    if (options?.aliasPath !== undefined) {
      host.canonicalAliases.set(options.aliasPath, state.filePath)
    }
    host.canonicalAliases.set(state.filePath, state.filePath)
    return yield* Effect.gen(function* () {
      const requestSink = options?.warningSink
      const timeoutMs = request.timeoutMs ?? host.defaultTimeoutMs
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
        Effect.tapError(() =>
          Effect.sync(() =>
            host.stopKernelIfIdle(kernelPath, state, { discardExternal: true })
          )
        )
      )
      state.inflight += 1
      state.onChange?.()
      const releaseInflight = (): void => {
        state.inflight = Math.max(0, state.inflight - 1)
      }
      const id = state.nextId++
      const nonce = randomUUID()
      const runtime = request.runtime
      const watchStart = runtime?.action === "watch" && typeof runtime.start === "number" ? runtime.start : undefined
      const watchEnd = runtime?.action === "watch" && typeof runtime.end === "number" ? runtime.end : undefined
      const watchCells =
        watchStart !== undefined && watchEnd !== undefined
          ? Math.max(1, Math.floor(watchEnd) - Math.floor(watchStart) + 1)
          : undefined
      const watchBudgetMs =
        runtime?.action === "watch"
          ? watchCells === undefined
            ? 120_000
            : watchCells * timeoutMs
          : 0
      const budgetMs = Math.min(2_147_483_647, requestBudgetMs(timeoutMs) + watchBudgetMs)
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
                cancelOnHelper()
                cleanupRequest()
                host.stopKernelIfIdle(kernelPath, state, { preserveExternal: true })
                reject(
                  new PythonRunnerError({
                    message: `warm kernel request timed out after ${budgetMs}ms`,
                    detail: `filePath=${kernelPath} id=${id} cellTimeoutMs=${timeoutMs}`
                  })
                )
              }, budgetMs)
              timer.unref?.()
              handler.timer = timer
            }
            const cancelOnHelper = (): void => {
              const stdin = state.proc.stdin
              if (!stdin?.writable) return
              try {
                stdin.write(JSON.stringify({ mode: "cancel", id }) + "\n")
              } catch (error) {
                host.record(
                  state,
                  warningFrom("cleanup", error, `cancelling request ${id}`)
                )
              }
            }
            const onAbort = () => {
              if (requestClosed) return
              cancelOnHelper()
              cleanupRequest()
              host.stopKernelIfIdle(kernelPath, state, { preserveExternal: true })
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
                host.stopKernelIfIdle(kernelPath, state)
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
                host.stopKernelIfIdle(kernelPath, state)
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
              host.stopKernelIfIdle(kernelPath, state)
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
      const status = response.runtime?.status
      if (state.status !== "disconnected" &&
          (status === "idle" || status === "busy" || status === "debugging" ||
           status === "external" || status === "disconnected")) {
        state.status = status
      }
      state.onChange?.()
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
      host.markResponse()
      return response
    }).pipe(Effect.ensuring(Effect.sync(() => host.onRequestFinished(state))))
  })
