export const DEFAULT_MAX_SOURCE_CHARS = 12_000
export const DEFAULT_MAX_OUTPUT_CHARS = 6_000
export const DEFAULT_MAX_INSPECT_CELLS = 200
export const DEFAULT_MAX_IMAGE_NOTICE_COUNT = 20
export const DEFAULT_MAX_EXPORT_CHARS = 60_000
export const DEFAULT_RUN_TIMEOUT_MS = 120_000
export const DEFAULT_WARM_KERNEL_IDLE_TIMEOUT_MS = 30 * 60 * 1000
export const DEFAULT_WARM_KERNEL_MAX_KERNELS = 8
export const DEFAULT_INSPECT_PREVIEW_CHARS = 240

const MAX_TIMER_DELAY_MS = 2_147_483_647

export const timerDelayMs = (timeoutMs: number): number =>
  Math.min(timeoutMs, MAX_TIMER_DELAY_MS)

export const requestBudgetMs = (timeoutMs: number): number =>
  Math.min(3 * timeoutMs + 5_000, MAX_TIMER_DELAY_MS)

export const MAX_NOTEBOOK_BYTES = 50 * 1024 * 1024
export const MAX_READ_CELLS = 500

export const MAX_INSPECT_CELLS = 1_000
export const MAX_METADATA_CHARS = 20_000
export const MAX_RUN_RESPONSE_CHARS = 120_000
export const MAX_READ_RESPONSE_CHARS = 120_000
export const MAX_HELPER_STDOUT_BYTES = 64 * 1024 * 1024
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_DIAGNOSTICS_METADATA = 500
export const MAX_ANALYSIS_WARNINGS = 500
export const MAX_DIAGNOSTICS_METADATA_BYTES = 200_000
