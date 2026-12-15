import { Effect } from "effect"
import type { KernelManagerShape } from "./KernelManager.js"
import type { NotebookError } from "../domain/errors.js"
import type { EnvReport, RunResponse } from "../domain/execution.js"
import type { PatchFailureReason, WriteMode } from "../utils/json.js"
import type { Warning, WarningSink } from "../utils/warnings.js"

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

