import { Cause, Effect, Exit } from "effect"
import { promises as fsp } from "node:fs"
import { createHash } from "node:crypto"
import {
  NotebookNotImplementedError,
  NotebookValidationError,
  PythonRunnerError,
  type NotebookError
} from "../domain/errors.js"
import type { NotebookFileServiceShape } from "./NotebookFileService.js"
import type { KernelManagerShape } from "./KernelManager.js"
import type { PathServiceShape } from "./PathService.js"
import type { PatchFailureReason, WriteMode } from "../utils/json.js"
import type { PermissionServiceShape } from "./PermissionService.js"
import {
  kernelEnvOverrides,
  pythonInterpreterResources,
  type PythonServiceShape
} from "./PythonService.js"
import type { CellRaw } from "../domain/cell.js"
import type { EnvReport, RunRequest, RunResponse } from "../domain/execution.js"
import { EnvReportSchema, RunRequestSchema } from "../domain/execution.js"
import type { NotebookRaw } from "../domain/notebook.js"
import {
  type Warning,
  type WarningSink,
  makeWarningSink,
  warningFrom
} from "../utils/warnings.js"
import { runPython } from "./execution-one-shot.js"
import { truncateRunResponse } from "./execution-truncate.js"
import {
  captureValueShapes,
  mergeExecutedOutputs,
  notebookTextShape,
  textShapeOfCell,
  type CellValueShapes,
  type TextShape
} from "./execution-shapes.js"
import { skippedWarmResponse } from "./execution-skip.js"

export type ExecutionMode = "cell" | "range" | "all" | "from"

export interface ExecutionRequest {
  readonly mode: ExecutionMode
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
}

export interface ExecutionOptions {
  readonly kernelManager?: KernelManagerShape | undefined
  readonly warmKernel: boolean
  readonly defaultTimeoutMs: number
  readonly pythonPath?: string | undefined
  readonly warningSink?: WarningSink | undefined
}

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

  const useWarmKernel = (mode: ExecutionMode): boolean =>
    warmKernel && kernelManager !== undefined && (mode === "all" || mode === "cell")

  return {
    execute: (filePath, request, options) =>
      Effect.gen(function* () {
        const sink = makeWarningSink()
        const requestedSink = options?.warningSink ?? defaultSink
        const record = (warning: Warning): void => {
          sink.add(warning)
          requestedSink?.add(warning)
        }
        const finish = (result: ExecutionResult): ExecutionResult => {
          const warnings = sink.drain()
          return warnings.length === 0 ? result : { ...result, warnings }
        }
        const abs = yield* pathSvc.resolve(filePath)
        yield* pathSvc.ensureInsideWorktree(abs)
        yield* pathSvc.ensureExists(abs)
        const stat = yield* Effect.tryPromise({
          try: () => fsp.stat(abs),
          catch: (err) =>
            new NotebookValidationError({
              message: "failed to stat notebook",
              filePath: abs,
              issues: [err instanceof Error ? err.message : String(err)]
            })
        })
        if (!stat.isFile()) {
          return yield* new NotebookValidationError({
            message: "notebook path is not a regular file",
            filePath: abs,
            issues: ["refusing to read a FIFO, socket, or device"]
          })
        }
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

        const useWarm = useWarmKernel(request.mode)
        if (useWarm && request.workingDirectory !== undefined) {
          return yield* new NotebookValidationError({
            message:
              "workingDirectory is not supported with the warm kernel; use mode=range/from or disable warmKernel",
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
        const shellPatterns = [
          ...(configuredPython === undefined ? [] : [configuredPython]),
          ...pythonInterpreterResources(configuredPython),
          helperPath,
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
        }
        yield* permSvc.ask({
          kind: "shell",
          action: "ipynb_run",
          patterns: shellPatterns,
          always: absAliases,
          metadata: {
            filePath: abs,
            pythonPath: configuredPython,
            mode: request.mode,
            cellIndex: request.cellIndex,
            start: request.start,
            end: request.end,
            save: request.save,
            workingDirectory: request.workingDirectory,
            timeoutMs: request.timeoutMs
          }
        })

        const probe = yield* pythonSvc.probe({
          warningSink: requestedSink
        })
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
            patterns: [probe.pythonPath, ...absAliases],
            always: absAliases,
            metadata: {
              filePath: abs,
              pythonPath: probe.pythonPath,
              mode: request.mode
            }
          })
        }
        const deps = yield* pythonSvc.checkDependencies(probe.pythonPath, {
          warningSink: requestedSink
        })
        const missing = deps.filter((d) => !d.available).map((d) => d.name)
        if (missing.length > 0) {
          return yield* new NotebookNotImplementedError({
            message: `Python at ${probe.pythonPath} is missing: ${missing.join(", ")}. Use ipynb_doctor for installation instructions. The plugin does NOT install Python dependencies automatically.`,
            feature: "notebook execution"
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

        if (useWarm && kernelManager !== undefined) {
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

        const startTs = Date.now()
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
              options?.signal,
              requestedSink
            )
        const durationMs = Date.now() - startTs
        const truncated = truncateRunResponse(response, request.maxOutputChars)

        let wrote = false
        let writeMode: WriteMode | undefined
        let writeModeReason: PatchFailureReason | undefined
        if (request.save) {
          if (response.outputs.some((output) => output.rawOutputsOmitted === true)) {
            return yield* new NotebookValidationError({
              message:
                "cell outputs exceed the raw-output save limit; outputs were not saved",
              filePath: abs,
              issues: [
                "reduce the output size or run with save=false to keep raw outputs bounded"
              ]
            })
          }
          yield* fileSvc.withFileLock(
            kernelPath,
            Effect.gen(function* () {
              const snapshot = yield* fileSvc.readWithText(kernelPath)
              const notebook = snapshot.notebook
              if (notebook.cells.length > 0) {
                const notebookShape = notebookTextShape(notebook)
                const cellsByIndex = yield* mergeExecutedOutputs(
                  abs,
                  notebook.cells as ReadonlyArray<CellRaw>,
                  response.executedCells,
                  response.outputs,
                  {
                    fallback: notebookShape,
                    beforeShapes,
                    beforeValueShapes
                  }
                )
                if (cellsByIndex.size > 0) {
                  if (
                    beforeHash !== undefined &&
                    createHash("sha256").update(snapshot.text).digest("hex") !==
                      beforeHash
                  ) {
                      return yield* new NotebookValidationError({
                        message:
                          "notebook changed while executing; outputs were not saved",
                        filePath: abs,
                        issues: [
                          "re-run ipynb_run on the current notebook revision"
                        ]
                      })
                  }
                  const newCells = notebook.cells.map((c, i) => cellsByIndex.get(i) ?? c)
                  const newNotebook: NotebookRaw = { ...notebook, cells: newCells }
                  const write = yield* fileSvc.writeAtomic(kernelPath, newNotebook, {
                    noFollowFinal: true,
                    format: snapshot.format,
                    previousText: snapshot.text,
trusted: true
                  })
                  wrote = true
                  writeMode = write.mode
                  writeModeReason = write.reason
                }
              }
            })
          )
        }

        return finish({
          displayPath,
          absPath: abs,
          kernelPath,
          executedCells: response.executedCells.slice(0, 10_000),
          durationMs,
          saved: request.save && wrote,
          response: truncated,
          writeMode,
          writeModeReason
        })
      }),
    reportEnv: (filePath, options) =>
      Effect.gen(function* () {
        const abs = yield* pathSvc.resolve(filePath)
        yield* pathSvc.ensureInsideWorktree(abs)
        yield* pathSvc.ensureExists(abs)
        yield* fileSvc.read(abs)

        const helperPath = yield* pythonSvc.findHelper()
        if (!helperPath) {
          return yield* new NotebookNotImplementedError({
            message:
              "python/ipynb_runner.py was not found. The plugin ships the helper, but it could not be located at runtime. Run from the plugin checkout, reinstall via npm, or set the plugin `helperRelativePath` option.",
            feature: "notebook env report"
          })
        }

        const absAliases = yield* permSvc.aliases(abs)
        const configuredPython = execOpts?.pythonPath
        const shellPatterns = [
          ...(configuredPython === undefined ? [] : [configuredPython]),
          ...pythonInterpreterResources(configuredPython),
          helperPath,
          ...absAliases
        ]
        if (options?.skipShellPermission !== true) {
          yield* permSvc.ask({
            kind: "shell",
            action: "ipynb_repro_env",
            patterns: shellPatterns,
            always: absAliases,
            metadata: {
              filePath: abs,
              pythonPath: configuredPython
            }
          })
        }

        const reportEnvSink = options?.warningSink ?? defaultSink
        const probe = yield* pythonSvc.probe({ warningSink: reportEnvSink })
        if (probe.from === "none") {
          return yield* new NotebookNotImplementedError({
            message:
              "No Python interpreter found. Set the plugin `pythonPath` option or OPENCODE_IPYNB_PYTHON, or install `python` on PATH. See ipynb_doctor for details.",
            feature: "notebook env report"
          })
        }

        if (
          !pythonInterpreterResources(configuredPython).includes(
            probe.pythonPath
          )
        ) {
          yield* permSvc.ask({
            kind: "shell",
            action: "ipynb_repro_python",
            patterns: [probe.pythonPath, ...absAliases],
            always: absAliases,
            metadata: { filePath: abs, pythonPath: probe.pythonPath }
          })
        }
        const envTimeout = options?.timeoutMs ?? Math.max(30_000, defaultTimeoutMs)
        const envParsed = RunRequestSchema.safeParse({
          filePath: abs,
          mode: "env",
          timeoutMs: envTimeout
        })
        if (!envParsed.success) {
          return yield* new NotebookValidationError({
            message: "RunRequest failed schema validation (env report)",
            filePath: abs,
            issues: envParsed.error.issues.map(
              (i) => `${i.path.join(".") || "<root>"}: ${i.message}`
            )
          })
        }
        const envRealPath = yield* Effect.promise(async () => {
          try {
            return await fsp.realpath(abs)
          } catch (error) {
            reportEnvSink?.add(
              warningFrom("path-resolution", error, `env report path for ${abs}`)
            )
            return abs
          }
        })
        yield* pathSvc.ensureInsideWorktree(envRealPath)
        const payload: RunRequest = {
          ...envParsed.data,
          filePath: envRealPath
        }
        const response = yield* runPython(
          probe.pythonPath,
          helperPath,
          payload,
          undefined,
          envTimeout,
          options?.signal,
          reportEnvSink
        )
        if (!response.env) {
          return yield* new PythonRunnerError({
            message: "python runner returned a response without an env report",
            detail: `success=${response.success}, executedCells=${response.executedCells.length}`
          })
        }
        const parsed = EnvReportSchema.safeParse(response.env)
        if (!parsed.success) {
          return yield* new PythonRunnerError({
            message: "env report failed schema validation",
            detail: parsed.error.issues
              .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
              .join("; ")
          })
        }
        return parsed.data
      })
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
