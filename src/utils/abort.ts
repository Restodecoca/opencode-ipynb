export const CANCELLATION_MESSAGE = "the request was cancelled; nothing was changed"

export const isCancelled = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true

export const throwIfCancelled = (signal: AbortSignal | undefined): void => {
  if (isCancelled(signal)) {
    throw new Error(CANCELLATION_MESSAGE)
  }
}
