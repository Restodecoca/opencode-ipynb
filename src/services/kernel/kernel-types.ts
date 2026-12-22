import type { ChildProcess } from "node:child_process"
import {
  PythonRunnerError
} from "../../domain/errors.js"
import type {
  RunResponse
} from "../../domain/execution.js"
import { timerDelayMs } from "../../utils/limits.js"
import type { Warning, WarningSink } from "../../utils/warnings.js"
import type { WarmKernelScopeBudget } from "./kernel-scope-budget.js"

export interface KernelManagerOptions {
  readonly pythonPath: string
  readonly helperPath: string
  readonly workingDirectory: string | undefined
  readonly defaultTimeoutMs: number
  readonly warmKernelIdleTimeoutMs?: number | undefined
  readonly warmKernelMaxKernels?: number | undefined
  readonly scopeBudget?: WarmKernelScopeBudget | undefined
  readonly warningSink?: WarningSink
  readonly sinkTarget?: { sink?: WarningSink | undefined }
}

export interface KernelRuntimeOptions {
  readonly pythonPath: string
  readonly helperPath: string
}

export interface KernelInfo {
  readonly filePath: string
  readonly canonicalPath?: string
  readonly pid: number
  readonly lastUsedAt: number
  readonly requestsHandled: number
  readonly stderrTail: string
  readonly warnings?: ReadonlyArray<Warning>
  readonly kind?: "managed" | "attached" | "server"
  readonly status?: "idle" | "busy" | "external" | "debugging" | "disconnected"
  readonly kernelName?: string
  readonly kernelSession?: string
  readonly language?: string
  readonly languageVersion?: string
  readonly externalCount?: number
  readonly serverUrl?: string
  readonly kernelId?: string
  readonly connectionFile?: string
}

export interface KernelManagerStats {
  readonly liveKernels: number
  readonly totalRequests: number
}

export interface PendingRequest {
  resolve: (response: RunResponse) => void
  reject: (err: PythonRunnerError) => void
  timer: NodeJS.Timeout | undefined
  cleanup?: () => void
  sink?: WarningSink | undefined
  nonce: string
}

export interface KernelState {
  proc: ChildProcess
  filePath: string
  reportedPath: string
  pythonPath: string
  helperPath: string
  requestedKernel: string | undefined
  pid: number
  kernelPid: number | undefined
  nextId: number
  inflight: number
  nonceRequired: boolean
  pending: Map<number, PendingRequest>
  readyPromise: Promise<void>
  resolveReady: () => void
  rejectReady: (err: PythonRunnerError) => void
  readyResolved: boolean
  lastUsed: number
  requestsHandled: number
  stderrTail: string[]
  warnings: Warning[]
  alive: boolean
  startedAt: number
  shutdownRequestId: number | undefined
  kind?: "managed" | "attached" | "server"
  status?: "idle" | "busy" | "external" | "debugging" | "disconnected"
  kernelName?: string
  kernelSession?: string
  language?: string
  languageVersion?: string
  externalCount?: number
  serverUrl?: string
  kernelId?: string
  connectionFile?: string
  externalTarget?: boolean
  onChange?: () => void
}

export const STDERR_TAIL_MAX = 20
export const KERNEL_WARNINGS_MAX = 20

export interface Deferred<A, E> {
  readonly promise: Promise<A>
  readonly resolve: (a: A) => void
  readonly reject: (e: E) => void
}

export const createDeferred = <A, E>(): Deferred<A, E> => {
  let resolve!: (a: A) => void
  let reject!: (e: E) => void
  const promise = new Promise<A>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export const EMPTY_SHUTDOWN_RESPONSE = {
  success: true,
  executedCells: [] as ReadonlyArray<number>,
  durationMs: 0,
  outputs: [] as ReadonlyArray<unknown>
} as unknown as RunResponse

export const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal,
  onAbort?: () => void
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      fn()
    }
    const abort = () =>
      finish(() => {
        onAbort?.()
        reject(
          new PythonRunnerError({
            message: "warm kernel request aborted",
            detail: `timeoutMs=${timeoutMs}`
          })
        )
      })
    const timer = setTimeout(
      () =>
        finish(() => {
          onAbort?.()
          reject(
            new PythonRunnerError({
              message,
              detail: `timeoutMs=${timeoutMs}`
            })
          )
        }),
      timerDelayMs(timeoutMs)
    )
    if (signal?.aborted) {
      abort()
      return
    }
    signal?.addEventListener("abort", abort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    )
  })

