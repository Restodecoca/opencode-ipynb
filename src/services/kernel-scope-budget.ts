import type { KernelState } from "./kernel-types.js"

export interface WarmKernelScopeBudget {
  readonly register: (
    state: KernelState,
    evict: () => Promise<void>,
    reportError: (error: unknown) => void
  ) => void
  readonly unregister: (state: KernelState) => void
  readonly configure: (maxKernels: number) => void
  readonly enforce: () => Promise<void>
}

interface BudgetEntry {
  readonly state: KernelState
  readonly evict: () => Promise<void>
  readonly reportError: (error: unknown) => void
}

export const makeWarmKernelScopeBudget = (
  initialMaxKernels: number
): WarmKernelScopeBudget => {
  let maxKernels = initialMaxKernels
  const entries = new Map<KernelState, BudgetEntry>()
  let queue: Promise<void> = Promise.resolve()
  const enforce = (): Promise<void> => {
    const run = queue.then(async () => {
      const attempted = new Set<KernelState>()
      while (entries.size > maxKernels) {
        const candidates = [...entries.values()]
          .filter(
            (entry) =>
              entry.state.alive &&
              entry.state.pending.size === 0 &&
              entry.state.inflight === 0 &&
              !attempted.has(entry.state)
          )
          .sort(
            (left, right) =>
              left.state.lastUsed - right.state.lastUsed ||
              left.state.startedAt - right.state.startedAt
          )
        const victim = candidates[0]
        if (victim === undefined) return
        attempted.add(victim.state)
        try {
          await victim.evict()
        } catch (error) {
          victim.reportError(error)
        }
      }
    })
    queue = run
    return run
  }
  return {
    register: (state, evict, reportError) => {
      entries.set(state, { state, evict, reportError })
    },
    unregister: (state) => {
      entries.delete(state)
    },
    configure: (max) => {
      maxKernels = Math.min(maxKernels, max)
    },
    enforce
  }
}
