export const MAX_ATTACHMENT_SOURCE_CHARS = 1_000_000
export const MAX_SOURCE_LINES = 10_000
export const MAX_INLINE_DELIMITERS = 4_000
export const MAX_CONTAINER_DEPTH = 64
export const MAX_CONTAINER_MARKERS = 512
export const MAX_LEADING_INDENT = 64
export const MAX_PROTECTED_SPAN = 16_384
export const MAX_PROTECT_SCAN = 8_000_000

export interface ScanBudget {
  remaining: number
}

export const spendScan = (budget: ScanBudget | undefined, amount: number): boolean => {
  if (budget === undefined) return true
  budget.remaining -= amount
  return budget.remaining > 0
}

