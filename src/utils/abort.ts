export const CANCELLATION_MESSAGE = "the request was cancelled; nothing was changed"

export const throwIfCancelled = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) {
    throw new Error(CANCELLATION_MESSAGE)
  }
}
