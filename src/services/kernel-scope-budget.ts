import type { KernelState } from "./kernel-types.js"

export interface WarmKernelScopeBudget {
  readonly register: (
    state: KernelState,
    evict: () => Promise<void>,
    reportError: (error: unknown) => void,
    limit: number,
    owner: object
  ) => void
  readonly unregister: (state: KernelState) => void
  readonly configure: (maxKernels: number) => void
  readonly enforce: () => Promise<void>
}

interface BudgetEntry {
  readonly state: KernelState
  readonly evict: () => Promise<void>
  readonly reportError: (error: unknown) => void
  readonly limit: number
  readonly owner: object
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
      for (;;) {
        const live = [...entries.values()].filter((entry) => entry.state.alive)
        const groups = new Map<
          object,
          { readonly limit: number; readonly entries: BudgetEntry[] }
        >()
        for (const entry of live) {
          const group = groups.get(entry.owner)
          if (group === undefined) {
            groups.set(entry.owner, {
              limit: entry.limit,
              entries: [entry]
            })
          } else {
            group.entries.push(entry)
          }
        }
        const overOwner = [...groups.values()].find(
          (group) =>
            group.entries.length > group.limit &&
            group.entries.some(
              (entry) =>
                entry.state.pending.size === 0 &&
                entry.state.inflight === 0 &&
                !attempted.has(entry.state)
            )
        )
        const candidates = (
          overOwner !== undefined
            ? overOwner.entries
            : live.length > maxKernels
              ? live
              : []
        ).filter(
          (entry) =>
            entry.state.pending.size === 0 &&
            entry.state.inflight === 0 &&
            !attempted.has(entry.state)
        )
        if (candidates.length === 0) return
        candidates.sort(
          (left, right) =>
            left.state.lastUsed - right.state.lastUsed ||
            left.state.startedAt - right.state.startedAt
        )
        const victim = candidates[0]!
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
    register: (state, evict, reportError, limit, owner) => {
      entries.set(state, { state, evict, reportError, limit, owner })
    },
    unregister: (state) => {
      entries.delete(state)
    },
    configure: (max) => {
      maxKernels = max
      void enforce()
    },
    enforce
  }
}
