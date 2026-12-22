export const CANCELLATION_MESSAGE = "the request was cancelled; nothing was changed"

export const isCancelled = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true

export const throwIfCancelled = (signal: AbortSignal | undefined): void => {
  if (isCancelled(signal)) {
    throw new Error(CANCELLATION_MESSAGE)
  }
}

export const callWithAbort = <A>(
  signal: AbortSignal | undefined,
  call: () => Promise<A>
): Promise<A> => {
  if (signal === undefined) return call()
  if (signal.aborted) return Promise.reject(signal.reason)
  return raceWithAbort(call(), signal)
}

export const raceWithAbort = <A>(
  promise: Promise<A>,
  signal: AbortSignal | undefined
): Promise<A> => {
  if (signal === undefined) return promise
  if (signal.aborted) {
    void promise.then(() => undefined, () => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<A>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason)
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

export const combineAbortSignals = (
  signals: ReadonlyArray<AbortSignal | undefined>
): { readonly signal: AbortSignal | undefined; readonly dispose: () => void } => {
  const active = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined
  )
  if (active.length === 0) return { signal: undefined, dispose: () => {} }
  if (active.length === 1) return { signal: active[0], dispose: () => {} }
  const aborted = active.find((signal) => signal.aborted)
  if (aborted !== undefined) return { signal: aborted, dispose: () => {} }
  const controller = new AbortController()
  const listeners = active.map((signal) => {
    const listener = (): void => {
      controller.abort(signal.reason)
    }
    signal.addEventListener("abort", listener, { once: true })
    return { signal, listener }
  })
  return {
    signal: controller.signal,
    dispose: () => {
      for (const { signal, listener } of listeners) {
        signal.removeEventListener("abort", listener)
      }
    }
  }
}
