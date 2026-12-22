import { spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import {
  PythonRunnerError
} from "../../domain/errors.js"
import type { RunResponse } from "../../domain/execution.js"
import { helperSpawnEnv } from "../python/PythonService.js"
import { helperWarningForLine } from "../../utils/helper-warnings.js"
import { MAX_HELPER_STDOUT_BYTES } from "../../utils/limits.js"
import { type Warning, warningFrom } from "../../utils/warnings.js"
import { killProcessTree } from "../../utils/process/process-tree.js"
import { resolveContainedCommand } from "../../utils/process/process-containment.js"
import {
  attachWindowsJob,
  discardWindowsJob,
  prepareWindowsJob,
  windowsJobEnvironment
} from "../../utils/process/windows-job.js"
import {
  EMPTY_SHUTDOWN_RESPONSE,
  STDERR_TAIL_MAX,
  createDeferred,
  type KernelRuntimeOptions,
  type KernelState
} from "./kernel-types.js"

const STDERR_PARTIAL_MAX = 8_000

const isHighSurrogate = (code: number): boolean =>
  code >= 0xd800 && code <= 0xdbff

const isLowSurrogate = (code: number): boolean =>
  code >= 0xdc00 && code <= 0xdfff

const truncateAtCodePoint = (value: string, limit: number): string => {
  if (value.length <= limit) return value
  if (limit <= 0) return ""
  let end = limit
  if (isHighSurrogate(value.charCodeAt(end - 1))) {
    if (isLowSurrogate(value.charCodeAt(end))) {
      if (end === 1) return value.slice(0, 2)
      end -= 1
    } else {
      end -= 1
    }
  }
  return value.slice(0, end)
}

export const splitStderrChunk = (
  partial: string,
  chunk: string,
  maxPartial = STDERR_PARTIAL_MAX
): { readonly lines: ReadonlyArray<string>; readonly partial: string } => {
  const limit = Math.max(1, maxPartial)
  const lines: string[] = []
  const pushLine = (raw: string): void => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    const bounded = truncateAtCodePoint(line, limit)
    if (bounded.length > 0) lines.push(bounded)
  }
  let remaining = partial + chunk
  while (remaining.length > 0) {
    const newline = remaining.indexOf("\n")
    if (newline >= 0) {
      pushLine(remaining.slice(0, newline))
      remaining = remaining.slice(newline + 1)
      continue
    }
    if (remaining.length > limit) {
      let take = limit
      if (take < remaining.length) {
        const last = remaining.charCodeAt(take - 1)
        const next = remaining.charCodeAt(take)
        if (isHighSurrogate(last) && isLowSurrogate(next)) {
          if (take > 1) take -= 1
          else take = 2
        }
      }
      if (take > 0) {
        pushLine(remaining.slice(0, take))
        remaining = remaining.slice(take)
      }
      continue
    }
    return { lines, partial: remaining }
  }
  return { lines, partial: "" }
}

  const failAllPending = (state: KernelState, message: string, detail: string): void => {
    for (const [id, handler] of state.pending) {
      clearTimeout(handler.timer)
      handler.cleanup?.()
      handler.reject(new PythonRunnerError({ message, detail: `${detail} (id=${id})` }))
    }
    state.pending.clear()
    if (!state.readyResolved && state.rejectReady) {
      state.rejectReady(new PythonRunnerError({ message, detail }))
    }
  }

export const spawnKernelProcess = async (
  options: {
    readonly workingDirectory: string | undefined
    readonly record: (state: KernelState, warning: Warning) => void
    readonly forgetIfCurrent: (state: KernelState) => void
  },
  filePath: string,
  runtime: KernelRuntimeOptions,
  requestedKernel: string | undefined
): Promise<KernelState> => {
    const killFailure =
      (state: KernelState): ((error: unknown) => void) =>
      (error) =>
        options.record(
          state,
          warningFrom("cleanup", error, "killing the kernel process tree")
        )
    const contained = await resolveContainedCommand(runtime.pythonPath, [runtime.helperPath])
    const pendingWindowsJobWarnings: unknown[] = []
    let warningState: KernelState | undefined
    const notifyWindowsJob = (error: unknown): void => {
      if (warningState === undefined) {
        pendingWindowsJobWarnings.push(error)
        return
      }
      options.record(
        warningState,
        warningFrom(
          "cleanup",
          error,
          "containing the kernel helper in a Windows job object"
        )
      )
    }
    const windowsJob = prepareWindowsJob({ notify: notifyWindowsJob })
    const createProcess = () =>
      spawn(
        contained.command,
        [...contained.args],
        {
          cwd: options.workingDirectory ?? process.cwd(),
          env: { ...helperSpawnEnv(), ...windowsJobEnvironment(windowsJob) },
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"]
        }
      )
    let proc: ReturnType<typeof createProcess>
    try {
      proc = createProcess()
    } catch (error) {
      discardWindowsJob(windowsJob, notifyWindowsJob)
      throw error
    }
    Object.assign(proc, { ipynbContainment: contained.containment })
    const startedAt = Date.now()
    const readyDeferred = createDeferred<void, PythonRunnerError>()
    const state: KernelState = {
      proc,
      filePath,
      reportedPath: filePath,
      pythonPath: runtime.pythonPath,
      helperPath: runtime.helperPath,
      requestedKernel,
      pid: proc.pid ?? -1,
      kernelPid: undefined,
      nextId: 1,
      inflight: 0,
      nonceRequired: false,
      pending: new Map(),
      readyPromise: readyDeferred.promise,
      resolveReady: readyDeferred.resolve,
      rejectReady: readyDeferred.reject,
      readyResolved: false,
      lastUsed: startedAt,
      requestsHandled: 0,
      stderrTail: [],
      warnings: [],
      alive: true,
      startedAt,
      shutdownRequestId: undefined,
      kind: "managed",
      status: "idle"
    }

    warningState = state
    for (const warning of pendingWindowsJobWarnings) {
      options.record(
        state,
        warningFrom(
          "cleanup",
          warning,
          "containing the kernel helper in a Windows job object"
        )
      )
    }
    pendingWindowsJobWarnings.length = 0
    attachWindowsJob(proc, windowsJob, { notify: notifyWindowsJob })

    proc.stdin?.on("error", (error) => {
      options.record(state, warningFrom("cleanup", error, "writing to kernel stdin"))
    })
    let stderrPartial = ""
    const appendStderr = (chunk: string, flush = false): void => {
      const split = splitStderrChunk(stderrPartial, chunk)
      stderrPartial = flush ? "" : split.partial
      const lines = flush && split.partial.length > 0 ? [...split.lines, split.partial] : split.lines
      for (const line of lines) {
        state.stderrTail.push(line.length > 2_000 ? `${line.slice(0, 2_000)}... (truncated)` : line)
        if (state.stderrTail.length > STDERR_TAIL_MAX) state.stderrTail.shift()
        const warning = helperWarningForLine(line)
        if (warning !== undefined) options.record(state, warning)
      }
    }


    const handleLine = (line: string): void => {
      if (!line.trim()) return
      if (Buffer.byteLength(line, "utf8") > MAX_HELPER_STDOUT_BYTES) {
        for (const handler of state.pending.values()) {
          clearTimeout(handler.timer)
          handler.cleanup?.()
          handler.reject(
            new PythonRunnerError({
              message: `kernel response exceeded ${MAX_HELPER_STDOUT_BYTES} bytes`,
              detail: "use ipynb_run maxOutputChars or run the cell in smaller pieces"
            })
          )
        }
        state.pending.clear()
        return
      }
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch (error) {
        options.record(
          state,
          warningFrom("python-probe", error, `ignored non-JSON kernel output: ${line.slice(0, 200)}`)
        )
        return
      }
      if (!msg || typeof msg !== "object") {
        options.record(
          state,
          warningFrom(
            "python-probe",
            new Error("kernel emitted a non-object JSON line"),
            `ignored: ${line.slice(0, 200)}`
          )
        )
        return
      }
      const m = msg as Record<string, unknown>
      if (m.event === "kernel") {
        if (state.status === "disconnected") return
        const status = m.status
        if (status === "idle" || status === "busy" || status === "external" ||
            status === "debugging" || status === "disconnected") {
          state.status = status
          state.lastUsed = Date.now()
          if (typeof m.kernelSession === "string") state.kernelSession = m.kernelSession
          if (typeof m.externalCount === "number") state.externalCount = m.externalCount
          state.onChange?.()
        }
        return
      }
      if (!state.readyResolved && m.ready === true) {
        if (!state.externalTarget && typeof m.kernelPid === "number" && m.kernelPid > 0) {
          state.kernelPid = m.kernelPid
        }
        state.nonceRequired = m.nonceVersion === 1
        if (typeof m.kernelName === "string") state.kernelName = m.kernelName
        if (typeof m.kernelSession === "string") state.kernelSession = m.kernelSession
        if (typeof m.language === "string") state.language = m.language
        if (typeof m.languageVersion === "string") state.languageVersion = m.languageVersion
        state.onChange?.()
        state.readyResolved = true
        state.resolveReady()
        return
      }
      if (!state.readyResolved && m.ready === undefined && m.error) {
        state.readyResolved = true
        const errorObject =
          typeof m.error === "object" && m.error !== null
            ? (m.error as {
                message?: unknown
                detail?: unknown
                ename?: unknown
                evalue?: unknown
                traceback?: unknown
              })
            : undefined
        const ename =
          typeof errorObject?.ename === "string" ? errorObject.ename : undefined
        const evalue =
          typeof errorObject?.evalue === "string" ? errorObject.evalue : ""
        const message =
          errorObject !== undefined && errorObject.message !== undefined
            ? String(errorObject.message ?? "kernel init failed")
            : ename !== undefined
              ? `${ename}: ${evalue}`
              : "kernel init failed"
        const structuredDetail =
          typeof errorObject?.traceback === "string"
            ? errorObject.traceback
            : Array.isArray(errorObject?.traceback)
              ? errorObject.traceback
                  .filter((line): line is string => typeof line === "string")
                  .join("\n")
              : ""
        const reportedDetail =
          errorObject !== undefined && errorObject.detail !== undefined
            ? String(errorObject.detail ?? "")
            : structuredDetail
        const detail =
          reportedDetail.length > 0
            ? reportedDetail.slice(-4_000)
            : state.stderrTail.slice(-8).join("\n").slice(-4_000)
        state.rejectReady(
          new PythonRunnerError({
            message,
            detail
          })
        )
        return
      }
      const id = typeof m.id === "number" ? m.id : undefined
      if (id === undefined) return
      const handler = state.pending.get(id)
      if (!handler) return
      if (
        state.nonceRequired &&
        (typeof m.nonce !== "string" || m.nonce !== handler.nonce)
      ) {
        options.record(
          state,
          warningFrom(
            "python-probe",
            new Error("ignored a kernel line whose nonce does not match the request"),
            `id=${id}`
          )
        )
        return
      }
      state.pending.delete(id)
      clearTimeout(handler.timer)
      handler.cleanup?.()
      if (m.error) {
        if (typeof m.error !== "object" || m.error === null) {
          handler.reject(
            new PythonRunnerError({
              message: "kernel returned a non-object error payload",
              detail: typeof m.error === "string" ? m.error : String(m.error)
            })
          )
          return
        }
        const e = m.error as { ename?: unknown; evalue?: unknown; traceback?: unknown }
        const ename = typeof e.ename === "string" ? e.ename : "Error"
        const evalue = typeof e.evalue === "string" ? e.evalue : ""
        if (ename === "KernelRestartRequired" || ename === "DeadKernelError") {
          state.alive = false
          options.forgetIfCurrent(state)
          handler.reject(
            new PythonRunnerError({
              message: `${ename}: ${evalue}`,
              detail: ""
            })
          )
          return
        }
        handler.resolve(m as unknown as RunResponse)
        return
      }
      handler.resolve(m as unknown as RunResponse)
    }

    let pending: Buffer[] = []
    let pendingBytes = 0
    const decoder = new StringDecoder("utf8")
    proc.stdout.on("data", (chunk: Buffer) => {
      pending.push(chunk)
      pendingBytes += chunk.length
      if (pendingBytes > MAX_HELPER_STDOUT_BYTES) {
        pending = []
        pendingBytes = 0
        for (const handler of state.pending.values()) {
          clearTimeout(handler.timer)
          handler.cleanup?.()
          handler.reject(
            new PythonRunnerError({
              message: `kernel response exceeded ${MAX_HELPER_STDOUT_BYTES} bytes`,
              detail: "use ipynb_run maxOutputChars or run the cell in smaller pieces"
            })
          )
        }
        state.pending.clear()
        killProcessTree(proc, "SIGKILL", state.kernelPid, killFailure(state))
        state.alive = false
        options.forgetIfCurrent(state)
        return
      }
      if (chunk.indexOf(0x0a) === -1) return
      const combined = Buffer.concat(pending)
      pending = []
      pendingBytes = 0
      let offset = 0
      let newline = combined.indexOf(0x0a, offset)
      while (newline >= 0) {
        const rawLine = combined.subarray(offset, newline)
        offset = newline + 1
        const line = decoder.write(rawLine).replace(/\r$/, "")
        if (line.trim()) handleLine(line)
        newline = combined.indexOf(0x0a, offset)
      }
      if (offset < combined.length) {
        const rest = combined.subarray(offset)
        pending.push(rest)
        pendingBytes = rest.length
      }
    })

    const stderrDecoder = new StringDecoder("utf8")
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk)
      if (text.length > 0) appendStderr(text)
    })

    proc.on("close", (code, signal) => {
      const trailing = stderrDecoder.end()
      appendStderr(trailing, true)
      state.alive = false
      if (code === 0) {
        if (!state.readyResolved) {
          state.readyResolved = true
          state.rejectReady(
            new PythonRunnerError({
              message: "kernel helper exited before it became ready",
              detail: `code=${code} signal=${signal ?? "none"}`
            })
          )
        }
        for (const [id, handler] of state.pending) {
          clearTimeout(handler.timer)
          handler.cleanup?.()
          if (id === state.shutdownRequestId) {
            handler.resolve(EMPTY_SHUTDOWN_RESPONSE)
            continue
          }
          handler.reject(
            new PythonRunnerError({
              message: "kernel exited unexpectedly",
              detail: `code=${code ?? "?"} signal=${signal ?? "none"} id=${id}`
            })
          )
        }
        state.pending.clear()
        killProcessTree(proc, "SIGKILL", state.kernelPid, killFailure(state))
        options.forgetIfCurrent(state)
        return
      }
      killProcessTree(proc, "SIGKILL", state.kernelPid, killFailure(state))
      failAllPending(
        state,
        "kernel subprocess exited",
        `code=${code ?? "?"} signal=${signal ?? "none"}`
      )
      options.forgetIfCurrent(state)
    })

    proc.on("error", (err) => {
      state.alive = false
      killProcessTree(proc, "SIGKILL", state.kernelPid, killFailure(state))
      failAllPending(state, "kernel subprocess error", err.message)
      options.forgetIfCurrent(state)
    })

    return state
}
