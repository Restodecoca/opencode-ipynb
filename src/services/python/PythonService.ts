import * as path from "node:path"
import { Effect } from "effect"
import type { PermissionDeniedError } from "../../domain/errors.js"
import { type WarningSink, warningFrom } from "../../utils/warnings.js"
import { checkImport, checkImportsBatch, probeWithFrom, REQUIRED_DEPS } from "./python-probe.js"
import { buildSuggestions, findHelper, pythonInterpreterResources } from "./python-runtime.js"
import { isCancelled } from "../../utils/abort.js"
export { findHelper, pythonInterpreterResources }
export { helperSpawnEnv, kernelEnvOverrides, pathPythonCandidates } from "./python-runtime.js"
export { REQUIRED_DEPS } from "./python-probe.js"
export interface PythonProbeResult {
  readonly pythonPath: string
  readonly version: string
  readonly executable: string
  readonly from: "options" | "env" | "path-python" | "path-python3" | "none"
}

export interface DependencyCheck {
  readonly name: string
  readonly available: boolean
  readonly detail: string
}

export interface PythonDoctor {
  readonly selected: PythonProbeResult | undefined
  readonly candidates: ReadonlyArray<PythonProbeResult>
  readonly dependencies: ReadonlyArray<DependencyCheck>
  readonly helperPath: string | undefined
  readonly preferUv: boolean
  readonly suggestions: ReadonlyArray<string>
}

export interface PythonServiceOptions {
  readonly pythonPath: string | undefined
  readonly preferUv: boolean
  readonly helperRelativePath: string
  readonly pythonSource?: "options" | "env" | undefined
}

export interface ProbeOptions {
  readonly warningSink?: WarningSink | undefined
  readonly signal?: AbortSignal | undefined
}

export interface PythonServiceShape {
  readonly probe: (options?: ProbeOptions) => Effect.Effect<PythonProbeResult, never>
  readonly candidates: (
    options?: ProbeOptions
  ) => Effect.Effect<ReadonlyArray<PythonProbeResult>, never>
  readonly checkDependencies: (
    pythonPath: string,
    options?: ProbeOptions
  ) => Effect.Effect<ReadonlyArray<DependencyCheck>, never>
  readonly checkImport: (
    pythonPath: string,
    module: string,
    options?: ProbeOptions
  ) => Effect.Effect<DependencyCheck, never>
  readonly checkImports?: (
    pythonPath: string,
    modules: ReadonlyArray<string>,
    signal?: AbortSignal,
    options?: ProbeOptions
  ) => Effect.Effect<ReadonlyArray<DependencyCheck>, never>
  readonly findHelper: () => Effect.Effect<string | undefined, never>
  readonly doctor: (
    beforeDependencies?: (
      selected: PythonProbeResult
    ) => Effect.Effect<void, PermissionDeniedError>,
    options?: ProbeOptions
  ) => Effect.Effect<PythonDoctor, PermissionDeniedError>
}

export interface _PythonServiceForTest {
  readonly _invalidateDepsCache: (pythonPath?: string) => void
}

const makePythonImpl = (
  opts: PythonServiceOptions
): PythonServiceShape & _PythonServiceForTest => {
  const candidates: PythonProbeResult[] = []
  const selectedSpecs = (): Array<{
    readonly executable: string
    readonly from: PythonProbeResult["from"]
  }> => {
    const configured = opts.pythonPath
    if (configured !== undefined && configured.length > 0) {
      if (path.isAbsolute(configured)) {
        return [{ executable: configured, from: opts.pythonSource ?? "options" }]
      }
      if (/[\\/]/.test(configured)) return []
      const resolved = pythonInterpreterResources(configured)[0]
      return resolved === undefined
        ? []
        : [{ executable: resolved, from: opts.pythonSource ?? "options" }]
    }
    const first = pythonInterpreterResources()[0]
    if (first === undefined) return []
    const name = path.basename(first).toLowerCase()
    return [
      {
        executable: first,
        from: name.startsWith("python3")
          ? "path-python3"
          : "path-python"
      }
    ]
  }

  const abortedProbe = (): PythonProbeResult => ({
    pythonPath: opts.pythonPath ?? "python",
    version: "unknown",
    executable: opts.pythonPath ?? "python",
    from: "none"
  })

  const probeAll = async (
    warningSink?: WarningSink,
    signal?: AbortSignal
  ): Promise<PythonProbeResult[]> => {
    if (isCancelled(signal)) return []
    const specs = selectedSpecs()
    const list = (
      await Promise.all(
        specs.map((spec) =>
          probeWithFrom(spec.executable, spec.from, undefined, warningSink, signal)
        )
      )
    ).filter((item): item is PythonProbeResult => item !== null)
    const seen = new Set<string>()
    return list.filter((item) => {
      const key = path.resolve(item.executable)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  const PROBE_TTL_MS = 60_000
  let candidatesCheckedAt = 0
  let probed = false
  let selectedProbe: PythonProbeResult | undefined
  let selectedCheckedAt = 0
  let selectedProbed = false
  let configuredProbeFailure: string | undefined

  const warnConfiguredProbeFailure = (sink: WarningSink): void => {
    const configured = opts.pythonPath
    if (configured === undefined || configured.length === 0) return
    sink.add(
      warningFrom(
        "python-probe",
        new Error(
          configuredProbeFailure ??
            "the configured python interpreter did not run"
        ),
        `pythonPath=${configured}`
      )
    )
  }

  const probe = (options?: ProbeOptions): Effect.Effect<PythonProbeResult, never> =>
    Effect.gen(function* () {
      const sink = options?.warningSink
      const signal = options?.signal
      if (isCancelled(signal)) return abortedProbe()
      const now = Date.now()
      if (
        probed &&
        candidates.length > 0 &&
        now - candidatesCheckedAt < PROBE_TTL_MS
      ) {
        selectedProbe = candidates[0]!
        selectedCheckedAt = now
        selectedProbed = true
        return selectedProbe
      }
      if (selectedProbed && now - selectedCheckedAt < PROBE_TTL_MS) {
        if (sink !== undefined) warnConfiguredProbeFailure(sink)
        return selectedProbe!
      }
      const specs = selectedSpecs()
      for (const attempt of specs) {
        if (isCancelled(signal)) return abortedProbe()
        const found = yield* Effect.promise(() =>
          probeWithFrom(
            attempt.executable,
            attempt.from,
            (reason) => {
              configuredProbeFailure = reason
            },
            sink,
            signal
          )
        )
        if (isCancelled(signal)) return abortedProbe()
        if (found) {
          configuredProbeFailure = undefined
          selectedProbe = found
          selectedCheckedAt = Date.now()
          selectedProbed = true
          return found
        }
      }
      if (isCancelled(signal)) return abortedProbe()
      if (specs.length === 0) {
        configuredProbeFailure =
          "the configured path is not an absolute interpreter or PATH name"
      }
      selectedProbe = {
        pythonPath: opts.pythonPath ?? "python",
        version: "unknown",
        executable: opts.pythonPath ?? "python",
        from: "none"
      }
      selectedCheckedAt = Date.now()
      selectedProbed = true
      if (sink !== undefined) warnConfiguredProbeFailure(sink)
      return selectedProbe
    })
  const allCandidates = (
    options?: ProbeOptions
  ): Effect.Effect<ReadonlyArray<PythonProbeResult>, never> =>
    Effect.gen(function* () {
      const signal = options?.signal
      if (isCancelled(signal)) return candidates
      if (!probed || Date.now() - candidatesCheckedAt >= PROBE_TTL_MS) {
        const fresh = yield* Effect.promise(() =>
          probeAll(options?.warningSink, signal)
        )
        if (isCancelled(signal)) return candidates
        candidates.length = 0
        candidates.push(...fresh)
        candidatesCheckedAt = Date.now()
        probed = true
      }
      return candidates
    })

  const DEPS_TTL_MS = 60_000
  interface DepsCacheEntry {
    readonly checkedAt: number
    readonly results: ReadonlyArray<DependencyCheck>
  }
  const depsCache = new Map<string, DepsCacheEntry>()

  const checkDeps = (
    pythonPath: string,
    warningSink?: WarningSink,
    signal?: AbortSignal
  ): Effect.Effect<ReadonlyArray<DependencyCheck>, never> =>
    Effect.promise(async () => {
      if (isCancelled(signal)) {
        return REQUIRED_DEPS.map((name) => ({
          name,
          available: false,
          detail: "aborted"
        }))
      }
      const cached = depsCache.get(pythonPath)
      if (cached && Date.now() - cached.checkedAt < DEPS_TTL_MS) {
        return cached.results
      }
      const results = await Promise.all(
        REQUIRED_DEPS.map((m) => checkImport(pythonPath, m, warningSink, signal))
      )
      if (isCancelled(signal)) return results
      depsCache.set(pythonPath, { checkedAt: Date.now(), results })
      if (depsCache.size > 32) {
        let oldest: string | undefined
        let oldestAt = Number.POSITIVE_INFINITY
        for (const [candidate, entry] of depsCache) {
          if (entry.checkedAt < oldestAt) {
            oldestAt = entry.checkedAt
            oldest = candidate
          }
        }
        if (oldest !== undefined) depsCache.delete(oldest)
      }
      return results
    })

  const findHelperEff = (): Effect.Effect<string | undefined, never> =>
    Effect.sync(() => findHelper(opts.helperRelativePath))

  const doctor = (
    beforeDependencies?: (
      selected: PythonProbeResult
    ) => Effect.Effect<void, PermissionDeniedError>,
    options?: ProbeOptions
  ): Effect.Effect<PythonDoctor, PermissionDeniedError> =>
    Effect.gen(function* () {
      const cands = yield* allCandidates(options)
      const selected = cands[0]
      if (selected !== undefined && beforeDependencies !== undefined) {
        yield* beforeDependencies(selected)
      }
      const deps = selected
        ? yield* checkDeps(
            selected.pythonPath,
            options?.warningSink,
            options?.signal
          )
        : (REQUIRED_DEPS.map((name) => ({ name, available: false, detail: "no python selected" })) as ReadonlyArray<DependencyCheck>)
      const helper = yield* findHelperEff()
      const draft: Omit<PythonDoctor, "suggestions"> = {
        selected,
        candidates: cands,
        dependencies: deps,
        helperPath: helper,
        preferUv: opts.preferUv
      }
      return { ...draft, suggestions: buildSuggestions(draft, opts.preferUv) }
    })

  return {
    probe,
    candidates: allCandidates,
    checkDependencies: (pythonPath, options) =>
      checkDeps(pythonPath, options?.warningSink, options?.signal),
    checkImport: (pythonPath, module, options) =>
      Effect.promise(() =>
        checkImport(pythonPath, module, options?.warningSink, options?.signal)
      ),
    checkImports: (pythonPath, modules, signal, options) =>
      Effect.promise(() =>
        checkImportsBatch(pythonPath, modules, signal, options?.warningSink)
      ),
    findHelper: findHelperEff,
    doctor,
    _invalidateDepsCache: (pythonPath?: string) => {
      if (pythonPath === undefined) {
        depsCache.clear()
      } else {
        depsCache.delete(pythonPath)
      }
    }
  }
}

export const makePythonService = (opts: PythonServiceOptions): PythonServiceShape =>
  makePythonImpl(opts)
