import { Cause, Effect, Exit } from "effect"
import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { createHash } from "node:crypto"
import {
  NotebookNotImplementedError,
  NotebookValidationError,
  type NotebookError
} from "../../domain/errors.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { KernelManagerShape } from "../kernel/KernelManager.js"
import { selectKernel } from "../kernel-session.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PatchFailureReason, WriteMode } from "../../utils/json.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import {
  kernelEnvOverrides,
  pythonInterpreterResources,
  type PythonServiceShape
} from "../python/PythonService.js"
import { containmentPermissionResources } from "../../utils/process/process-containment.js"
import {
  identitiesMatchForRead,
  type ReadIdentity
} from "../../utils/fs/read-identity.js"
import type { CellRaw } from "../../domain/cell.js"
import type { EnvReport, KernelConnection, RunRequest, RunResponse } from "../../domain/execution.js"
import { RunRequestSchema } from "../../domain/execution.js"
import type { NotebookRaw } from "../../domain/notebook.js"
import type { PathIdentitySnapshot } from "./approved-path.js"
import {
  type Warning,
  type WarningSink,
  warningFrom
} from "../../utils/warnings.js"
import { isCancelled } from "../../utils/abort.js"
import { runPython } from "./execution-one-shot.js"
import { truncateRunResponse } from "./execution-truncate.js"
import {
  captureValueShapes,
  notebookTextShape,
  textShapeOfCell,
  type CellValueShapes,
  type TextShape
} from "./execution-shapes.js"
import { skippedWarmResponse } from "./execution-skip.js"
import { makeExecutionResultTracker } from "./execution-result.js"
import { persistExecutionOutputs } from "./execution-save.js"
import { makeReportEnv } from "./execution-env-report.js"

export type ExecutionMode = "cell" | "range" | "all" | "from" | "runtime"

export interface ExecutionRequest {
  readonly mode: ExecutionMode
  readonly runtime?: Record<string, unknown>
  readonly connection?: KernelConnection
  readonly cellIndex: number | undefined
  readonly start: number | undefined
  readonly end: number | undefined
  readonly kernel: string | undefined
  readonly timeoutMs: number
  readonly save: boolean
  readonly workingDirectory: string | undefined
  readonly maxOutputChars: number
}

export interface ExecutionResult {
  readonly displayPath: string
  readonly absPath: string
  readonly kernelPath: string
  readonly executedCells: ReadonlyArray<number>
  readonly durationMs: number
  readonly saved: boolean
  readonly response: RunResponse
  readonly warnings?: ReadonlyArray<Warning>
  readonly writeMode?: WriteMode | undefined
  readonly writeModeReason?: PatchFailureReason | undefined
  readonly warmKernelUsed?: boolean | undefined
}

export interface NotebookExecutionServiceShape {
  readonly execute: (
    filePath: string,
    request: ExecutionRequest,
    options?: {
      readonly signal?: AbortSignal
      readonly warningSink?: WarningSink
      readonly aliasPath?: string
    }
  ) => Effect.Effect<ExecutionResult, NotebookError>
  readonly reportEnv: (
    filePath: string,
    options?: ReportEnvOptions
  ) => Effect.Effect<EnvReport, NotebookError>
}

export interface ReportEnvOptions {
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly skipShellPermission?: boolean | undefined
  readonly warningSink?: WarningSink | undefined
  readonly approvedPath?: PathIdentitySnapshot | undefined
}

export interface ExecutionOptions {
  readonly kernelManager?: KernelManagerShape | undefined
  readonly warmKernel: boolean
  readonly defaultTimeoutMs: number
  readonly pythonPath?: string | undefined
  readonly warningSink?: WarningSink | undefined
}

const cancelledError = (filePath: string): NotebookValidationError =>
  new NotebookValidationError({
    message: "the request was cancelled; nothing was changed",
    filePath,
    issues: ["the tool call was cancelled by the host"]
  })

const assertNotCancelled = (
  signal: AbortSignal | undefined,
  filePath: string
): Effect.Effect<void, NotebookValidationError> =>
  Effect.suspend(() =>
    isCancelled(signal) ? Effect.fail(cancelledError(filePath)) : Effect.void
  )

const samePath = (left: string, right: string): boolean => {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b
}

const readIdentityAt = (target: string, filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const stat = await fsp.stat(target, { bigint: true })
      const identity: ReadIdentity = { dev: stat.dev, ino: stat.ino }
      return { identity, isFile: stat.isFile(), nlink: stat.nlink }
    },
    catch: (err) =>
      new NotebookValidationError({
        message: "failed to stat notebook",
        filePath,
        issues: [err instanceof Error ? err.message : String(err)]
      })
  })

const makeExecutionImpl = (
  pathSvc: PathServiceShape,
  fileSvc: NotebookFileServiceShape,
  permSvc: PermissionServiceShape,
  pythonSvc: PythonServiceShape,
  execOpts?: ExecutionOptions
): NotebookExecutionServiceShape => {
  const kernelManager = execOpts?.kernelManager
  const warmKernel = execOpts?.warmKernel ?? false
  const defaultTimeoutMs = execOpts?.defaultTimeoutMs ?? 120_000
  const defaultSink = execOpts?.warningSink

  const useWarmKernel = (): boolean =>
    warmKernel && kernelManager !== undefined
  const reportEnv = makeReportEnv({
    pathSvc,
    fileSvc,
    permSvc,
    pythonSvc,
    pythonPath: execOpts?.pythonPath,
    defaultTimeoutMs,
    defaultSink
  })

  return {
    execute: (filePath, request, options) =>
      Effect.gen(function* () {
        const signal = options?.signal
        yield* assertNotCancelled(signal, filePath)
        const runtime = request.runtime
        if (request.mode === "runtime" && (!runtime || !useWarmKernel() || request.save)) {
          return yield* new NotebookValidationError({
            message: "Runtime operations require warmKernel=true and save=false",
            filePath,
            issues: ["invalid runtime request"]
          })
        }
        const { record, finish, requestedSink } = makeExecutionResultTracker(
          defaultSink,
          options?.warningSink
        )
        const abs = yield* pathSvc.resolve(filePath)
        yield* pathSvc.ensureInsideWorktree(abs)
        yield* pathSvc.ensureExists(abs)
        yield* assertNotCancelled(signal, abs)
        const initial = yield* readIdentityAt(abs, abs)
        if (!initial.isFile) {
          return yield* new NotebookValidationError({
            message: "notebook path is not a regular file",
            filePath: abs,
            issues: ["refusing to read a FIFO, socket, or device"]
          })
        }
        const approvedIdentity = initial.identity
        const notebook = yield* fileSvc.read(abs)
        const displayPath = pathSvc.toDisplay(abs)
        const kernelPath = yield* Effect.promise(async () => {
          try {
            return await fsp.realpath(abs)
          } catch (error) {
            record(warningFrom("path-resolution", error, `kernel path for ${abs}`))
            return abs
          }
        })
        yield* pathSvc.ensureInsideWorktree(kernelPath)

        const parsed = RunRequestSchema.safeParse({
          filePath: abs,
          mode: request.mode,
          runtime,
          connection: request.connection,
          cellIndex: request.cellIndex,
          start: request.start,
          end: request.end,
          kernel: request.kernel,
          timeoutMs: request.timeoutMs,
          save: request.save,
          workingDirectory: request.workingDirectory,
          maxOutputChars: request.maxOutputChars
        })
        if (!parsed.success) {
          return yield* new NotebookValidationError({
            message: "RunRequest failed schema validation",
            filePath: abs,
            issues: parsed.error.issues.map(
              (i) => `${i.path.join(".") || "<root>"}: ${i.message}`
            )
          })
        }
        const kernelEnv = kernelEnvOverrides()
        const notebookKernel = notebook.metadata.kernelspec?.name
        const payload: RunRequest = {
          ...parsed.data,
          filePath: kernelPath,
          kernel:
            request.kernel ??
            (typeof notebookKernel === "string" && notebookKernel.length > 0
              ? notebookKernel
              : "python3"),
          save: false,
          includeRawOutputs: request.save,
          ...(kernelEnv === undefined ? {} : { kernelEnv })
        }

        const useWarm = useWarmKernel()
        if (useWarm && request.workingDirectory !== undefined) {
          return yield* new NotebookValidationError({
            message:
              "workingDirectory is not supported with the warm kernel; disable warmKernel to set workingDirectory",
            filePath: abs,
            issues: ["workingDirectory cannot be changed for a warm kernel"]
          })
        }
        let workingDirectory: string | undefined
        if (request.workingDirectory !== undefined) {
          workingDirectory = yield* pathSvc.resolve(request.workingDirectory)
          yield* pathSvc.ensureInsideWorktree(workingDirectory)
        }

        const helperPath = yield* pythonSvc.findHelper()
        if (!helperPath) {
          return yield* new NotebookNotImplementedError({
            message:
              "python/ipynb_runner.py was not found. The plugin ships the helper, but it could not be located at runtime. Run from the plugin checkout, reinstall via npm, or set the plugin `helperRelativePath` option.",
            feature: "notebook execution"
          })
        }

        const lexicalAliases = yield* permSvc.aliases(abs)
        const kernelAliases = yield* permSvc.aliases(kernelPath)
        const absAliases = [...new Set([...lexicalAliases, ...kernelAliases])]
        const cwdAliases =
          workingDirectory === undefined
            ? []
            : yield* permSvc.aliases(workingDirectory)
        const configuredPython = execOpts?.pythonPath
        const connection = request.connection
        const connectionResources = connection?.kind === "attached"
          ? yield* permSvc.aliases(connection.connectionFile)
          : connection?.kind === "server"
            ? [connection.serverUrl, `${connection.serverUrl}/api/kernels/${connection.kernelId}`]
            : []
        const shellPatterns = [
          ...(configuredPython === undefined ? [] : [configuredPython]),
          ...pythonInterpreterResources(configuredPython),
          ...containmentPermissionResources(),
          helperPath,
          ...connectionResources,
          ...absAliases,
          ...cwdAliases
        ]
        if (request.save) {
          yield* permSvc.ask({
            kind: "edit",
            action: "ipynb_run_save",
            patterns: absAliases,
            always: absAliases,
            metadata: {
              filePath: abs,
              mode: request.mode,
              cellIndex: request.cellIndex,
              start: request.start,
              end: request.end
            }
          })
          yield* assertNotCancelled(signal, abs)
        }
        const action = runtime?.action === "status"
          ? connection ? "ipynb_kernel_attach" : "ipynb_kernel_start"
          : runtime?.action === "interrupt" ? "ipynb_kernel_interrupt"
          : runtime ? `ipynb_${runtime.action}` : "ipynb_run"
        yield* permSvc.ask({
          kind: "shell",
          action,
          patterns: shellPatterns,
          always: absAliases,
          metadata: {
            filePath: abs,
            pythonPath: configuredPython,
            mode: request.mode,
            cellIndex: request.cellIndex,
            start: request.start,
            end: request.end,
            ...(runtime ?? {}),
            ...(connection?.kind === "server"
              ? { serverUrl: connection.serverUrl, kernelId: connection.kernelId }
              : connection?.kind === "attached" ? { connectionFile: connection.connectionFile } : {}),
            save: request.save,
            workingDirectory: request.workingDirectory,
            timeoutMs: request.timeoutMs
          }
        })
        yield* assertNotCancelled(signal, abs)

        const probe = yield* pythonSvc.probe({
          warningSink: requestedSink,
          ...(signal === undefined ? {} : { signal })
        })
        yield* assertNotCancelled(signal, abs)
        if (probe.from === "none") {
          return yield* new NotebookNotImplementedError({
            message:
              "No Python interpreter found. Set the plugin `pythonPath` option or OPENCODE_IPYNB_PYTHON, or install `python` on PATH. See ipynb_doctor for details.",
            feature: "notebook execution"
          })
        }
        if (
          !pythonInterpreterResources(configuredPython).includes(
            probe.pythonPath
          )
        ) {
          yield* permSvc.ask({
            kind: "shell",
            action: "ipynb_run_python",
            patterns: [
              probe.pythonPath,
              ...containmentPermissionResources(),
              ...absAliases
            ],
            always: absAliases,
            metadata: {
              filePath: abs,
              pythonPath: probe.pythonPath,
              mode: request.mode
            }
          })
          yield* assertNotCancelled(signal, abs)
        }
        const deps = yield* pythonSvc.checkDependencies(probe.pythonPath, {
          warningSink: requestedSink,
          ...(signal === undefined ? {} : { signal })
        })
        yield* assertNotCancelled(signal, abs)
        const missing = deps.filter((d) => !d.available).map((d) => d.name)
        if (missing.length > 0) {
          return yield* new NotebookNotImplementedError({
            message: `Python at ${probe.pythonPath} is missing: ${missing.join(", ")}. Use ipynb_doctor for installation instructions. The plugin does NOT install Python dependencies automatically.`,
            feature: "notebook execution"
          })
        }
        const realResult = yield* Effect.promise(async () => {
          try {
            return { ok: true as const, value: await fsp.realpath(kernelPath) }
          } catch (error) {
            return { ok: false as const, error: error }
          }
        })
        if (!realResult.ok) {
          return yield* new NotebookValidationError({
            message: "failed to resolve notebook path",
            filePath: abs,
            issues: [
              realResult.error instanceof Error
                ? realResult.error.message
                : String(realResult.error)
            ]
          })
        }
        const currentReal = realResult.value
        yield* pathSvc.ensureInsideWorktree(currentReal)
        const current = yield* readIdentityAt(kernelPath, abs)
        if (
          !current.isFile ||
          current.nlink > 1n ||
          !samePath(kernelPath, currentReal) ||
          !identitiesMatchForRead(approvedIdentity, current.identity, true)
        ) {
          return yield* new NotebookValidationError({
            message: "notebook changed after the run was approved",
            filePath: abs,
            issues: [
              "the approved notebook path now resolves to a different file; re-run it and retry"
            ]
          })
        }

        let beforeHash: string | undefined
        let beforeNotebook: NotebookRaw | undefined
        let beforeShapes: Map<number, TextShape> | undefined
        let beforeValueShapes: Map<number, CellValueShapes> | undefined
        if (request.save) {
          const before = yield* fileSvc.readWithText(kernelPath)
          beforeNotebook = before.notebook
          beforeHash = createHash("sha256").update(before.text).digest("hex")
          const fallback = notebookTextShape(before.notebook)
          beforeShapes = new Map(
            before.notebook.cells.map((cell, index) => [
              index,
              textShapeOfCell(cell as CellRaw, fallback)
            ])
          )
          beforeValueShapes = new Map(
            before.notebook.cells.map((cell, index) => [
              index,
              captureValueShapes(cell as CellRaw)
            ])
          )
        }

        if (useWarm && kernelManager !== undefined && request.mode !== "runtime") {
          let currentNotebook = beforeNotebook
          if (currentNotebook === undefined) {
            const refreshed = yield* Effect.exit(fileSvc.read(kernelPath))
            if (Exit.isSuccess(refreshed)) {
              currentNotebook = refreshed.value
            } else {
              const failure = Cause.findErrorOption(refreshed.cause)
              if (
                failure._tag !== "Some" ||
                failure.value._tag !== "NotebookNotFound"
              ) {
                return yield* Effect.failCause(refreshed.cause)
              }
            }
          }
          const skipped =
            currentNotebook === undefined
              ? undefined
              : skippedWarmResponse(currentNotebook, request)
          if (skipped !== undefined) {
            return finish({
              displayPath,
              absPath: abs,
              kernelPath,
              executedCells: [],
              durationMs: 0,
              saved: false,
              response: skipped
            })
          }
        }

        yield* assertNotCancelled(signal, abs)

        const startTs = Date.now()
        if (useWarm && kernelManager) selectKernel(kernelManager, options?.aliasPath ?? kernelPath)
        const response = useWarm && kernelManager
          ? yield* kernelManager.execute(
              kernelPath,
              payload,
              { pythonPath: probe.pythonPath, helperPath },
              {
                ...options,
                warningSink: {
                  add: record,
                  drain: () => []
                }
              }
            )
          : yield* runPython(
              probe.pythonPath,
              helperPath,
              payload,
              workingDirectory,
              request.timeoutMs,
              signal,
              requestedSink
            )
        const durationMs = Date.now() - startTs
        const truncated = truncateRunResponse(response, request.maxOutputChars)

        const persisted = yield* persistExecutionOutputs({
          fileSvc,
          kernelPath,
          abs,
          request,
          response,
          beforeHash,
          beforeShapes,
          beforeValueShapes
        })

        return finish({
          displayPath,
          absPath: abs,
          kernelPath,
          executedCells: response.executedCells.slice(0, 10_000),
          durationMs,
          saved: request.save && persisted.wrote,
          response: truncated,
          writeMode: persisted.writeMode,
          writeModeReason: persisted.writeModeReason,
          warmKernelUsed: useWarm
        })
      }),
    reportEnv
  }
}

export { makeExecutionImpl }
export {
  cellSummaryChars,
  truncateText,
  truncateTraceback,
  truncateCellSummary,
  truncateRunResponse
} from "./execution-truncate.js"
export {
  buildPersistedOutputs,
  captureValueShapes,
  mergeExecutedOutputs,
  notebookTextShape,
  notebookUsesLineArrays,
  restoreValueShapes,
  textShapeOfCell,
  type CellValueShapes,
  type MergeShapeInputs,
  type OutputTextShapes,
  type TextShape
} from "./execution-shapes.js"
