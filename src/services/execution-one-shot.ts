import { spawn } from "node:child_process"
import { Effect } from "effect"
import { killWindowsTree } from "../utils/windows.js"
import {
  NotebookExecutionError,
  PythonRunnerError
} from "../domain/errors.js"
import {
  RunResponseSchema,
  type RunRequest,
  type RunResponse
} from "../domain/execution.js"
import { helperSpawnEnv } from "./PythonService.js"
import {
  MAX_HELPER_STDOUT_BYTES,
  requestBudgetMs as budgetForTimeout
} from "../utils/limits.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"

export const runPython = (
  pythonPath: string,
  helperPath: string,
  payload: RunRequest,
  workingDirectory: string | undefined,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  warningSink?: WarningSink
): Effect.Effect<RunResponse, NotebookExecutionError | PythonRunnerError, never> =>
  Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: (signal) => {
      return new Promise<unknown>((resolve, reject) => {
        const child = spawn(
          pythonPath,
          [helperPath],
          {
            cwd: workingDirectory ?? process.cwd(),
            env: helperSpawnEnv(),
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32"
          }
        )
        child.stdin.on("error", () => {})
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let forceTimer: NodeJS.Timeout | undefined
        const signalTree = (signal: NodeJS.Signals, notify?: (error: unknown) => void) => {
          if (child.pid === undefined) return
          if (process.platform === "win32") {
            killWindowsTree(child.pid, notify)
          } else {
            try {
              process.kill(-child.pid, signal)
            } catch {
              try {
                child.kill(signal)
              } catch (directError) {
                if ((directError as NodeJS.ErrnoException).code !== "ESRCH") {
                  notify?.(directError)
                }
              }
            }
          }
        }
        const notifyKill = (error: unknown): void => {
          warningSink?.add(
            warningFrom("cleanup", error, "killing the python runner after a timeout or abort")
          )
        }
        const killTree = () => {
          signalTree("SIGTERM", notifyKill)
          forceTimer = setTimeout(() => signalTree("SIGKILL", notifyKill), 750)
          forceTimer.unref?.()
        }
        let timer: NodeJS.Timeout | undefined
        let cleanup = (): void => {}
        const onAbort = () => {
          cleanup()
          killTree()
          reject(new Error("python runner aborted"))
        }
        if (externalSignal?.aborted) {
          onAbort()
          return
        }
        externalSignal?.addEventListener("abort", onAbort, { once: true })
        signal.addEventListener("abort", onAbort, { once: true })
        cleanup = () => {
          if (timer !== undefined) clearTimeout(timer)
          if (forceTimer !== undefined) clearTimeout(forceTimer)
          externalSignal?.removeEventListener("abort", onAbort)
          signal.removeEventListener("abort", onAbort)
        }
        const requestBudgetMs = budgetForTimeout(timeoutMs)
        timer = setTimeout(() => {
          cleanup()
          killTree()
          reject(new Error(`python runner timed out after ${requestBudgetMs}ms`))
        }, requestBudgetMs)
        child.stdout.on("data", (chunk: Buffer) => {
          stdoutBytes += chunk.length
          if (stdoutBytes > MAX_HELPER_STDOUT_BYTES) {
            cleanup()
            killTree()
            reject(
              new Error(
                `python runner produced more than ${MAX_HELPER_STDOUT_BYTES} bytes of stdout`
              )
            )
            return
          }
          stdoutChunks.push(chunk)
        })
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes >= 1024 * 1024) return
          stderrBytes += chunk.length
          stderrChunks.push(chunk)
        })
        child.on("error", (err) => {
          clearTimeout(timer)
          cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        })
        child.on("close", (code) => {
          clearTimeout(timer)
          if (forceTimer !== undefined && process.platform !== "win32") {
            signalTree("SIGKILL", notifyKill)
          }
          cleanup()
          const stdout = Buffer.concat(stdoutChunks).toString("utf8")
          const stderr = Buffer.concat(stderrChunks).toString("utf8")
          if (code !== 0) {
            reject(new Error(`python runner exited with code ${code}: ${stderr.slice(0, 500)}`))
            return
          }
          try {
            const parsed = JSON.parse(stdout) as unknown
            resolve(parsed)
          } catch (err) {
            reject(new Error(`python runner produced invalid JSON: ${err instanceof Error ? err.message : String(err)}`))
          }
        })
        try {
          if (!child.stdin.writable) {
            clearTimeout(timer)
            cleanup()
            killTree()
            reject(new Error("python helper stdin is closed before write"))
            return
          }
          child.stdin.write(JSON.stringify(payload))
          child.stdin.end()
        } catch (err) {
          clearTimeout(timer)
          cleanup()
          killTree()
          reject(new Error(`failed to write request to python helper: ${err instanceof Error ? err.message : String(err)}`))
        }
      })
      },
      catch: (err) => err
    }).pipe(
      Effect.mapError(
        (err): NotebookExecutionError | PythonRunnerError =>
          new PythonRunnerError({
            message: err instanceof Error ? err.message : String(err),
            detail: "one-shot helper subprocess"
          })
      )
    )
    const parsed = RunResponseSchema.safeParse(result)
    if (!parsed.success) {
      return yield* new PythonRunnerError({
        message: "python runner returned an invalid response",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
      })
    }
    if (!parsed.data.success && parsed.data.error) {
      const cap = Math.max(0, payload.maxOutputChars ?? 6_000)
      const ename = parsed.data.error.ename.slice(0, cap)
      const evalue = parsed.data.error.evalue.slice(
        0,
        Math.max(0, cap - ename.length - 2)
      )
      return yield* new NotebookExecutionError({
        message: `${ename}: ${evalue}`,
        filePath: payload.filePath,
        cellIndex: parsed.data.error.cellIndex
      })
    }
    return parsed.data
  })

