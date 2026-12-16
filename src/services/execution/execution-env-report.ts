import { Effect } from "effect"
import {
  NotebookNotImplementedError,
  NotebookValidationError,
  PythonRunnerError
} from "../../domain/errors.js"
import { EnvReportSchema, RunRequestSchema, type RunRequest } from "../../domain/execution.js"
import type { NotebookFileServiceShape } from "../notebook-file/NotebookFileService.js"
import type { PathServiceShape } from "../path/PathService.js"
import type { PermissionServiceShape } from "../PermissionService.js"
import {
  pythonInterpreterResources,
  type PythonServiceShape
} from "../python/PythonService.js"
import { containmentPermissionResources } from "../../utils/process/process-containment.js"
import type { WarningSink } from "../../utils/warnings.js"
import { isCancelled } from "../../utils/abort.js"
import { runPython } from "./execution-one-shot.js"
import {
  assertApprovedPathUnchanged,
  readPathIdentity,
  type PathIdentitySnapshot
} from "./approved-path.js"
import type { NotebookExecutionServiceShape } from "./NotebookExecutionService.js"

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

export const makeReportEnv = (params: {
  readonly pathSvc: PathServiceShape
  readonly fileSvc: NotebookFileServiceShape
  readonly permSvc: PermissionServiceShape
  readonly pythonSvc: PythonServiceShape
  readonly pythonPath: string | undefined
  readonly defaultTimeoutMs: number
  readonly defaultSink: WarningSink | undefined
}): NotebookExecutionServiceShape["reportEnv"] =>
  (filePath, options) =>
    Effect.gen(function* () {
      const signal = options?.signal
      yield* assertNotCancelled(signal, filePath)
      const abs = yield* params.pathSvc.resolve(filePath)
      yield* params.pathSvc.ensureInsideWorktree(abs)
      yield* params.pathSvc.ensureExists(abs)
      let approved: PathIdentitySnapshot | undefined = options?.approvedPath
      if (approved === undefined) {
        approved = yield* readPathIdentity(abs, abs)
      }
      yield* params.fileSvc.read(abs)
      yield* assertNotCancelled(signal, abs)

      const helperPath = yield* params.pythonSvc.findHelper()
      if (!helperPath) {
        return yield* new NotebookNotImplementedError({
          message:
            "python/ipynb_runner.py was not found. The plugin ships the helper, but it could not be located at runtime. Run from the plugin checkout, reinstall via npm, or set the plugin `helperRelativePath` option.",
          feature: "notebook env report"
        })
      }

      const absAliases = yield* params.permSvc.aliases(abs)
      const configuredPython = params.pythonPath
      const shellPatterns = [
        ...(configuredPython === undefined ? [] : [configuredPython]),
        ...pythonInterpreterResources(configuredPython),
        ...containmentPermissionResources(),
        helperPath,
        ...absAliases
      ]
      if (options?.skipShellPermission !== true) {
        yield* params.permSvc.ask({
          kind: "shell",
          action: "ipynb_repro_env",
          patterns: shellPatterns,
          always: absAliases,
          metadata: {
            filePath: abs,
            pythonPath: configuredPython
          }
        })
        yield* assertNotCancelled(signal, abs)
      }

      const reportEnvSink = options?.warningSink ?? params.defaultSink
      const probe = yield* params.pythonSvc.probe({
        warningSink: reportEnvSink,
        ...(signal === undefined ? {} : { signal })
      })
      yield* assertNotCancelled(signal, abs)
      if (probe.from === "none") {
        return yield* new NotebookNotImplementedError({
          message:
            "No Python interpreter found. Set the plugin `pythonPath` option or OPENCODE_IPYNB_PYTHON, or install `python` on PATH. See ipynb_doctor for details.",
          feature: "notebook env report"
        })
      }

      if (
        options?.skipShellPermission !== true &&
        !pythonInterpreterResources(configuredPython).includes(
          probe.pythonPath
        )
      ) {
        yield* params.permSvc.ask({
          kind: "shell",
          action: "ipynb_repro_python",
          patterns: [
            probe.pythonPath,
            ...containmentPermissionResources(),
            ...absAliases
          ],
          always: absAliases,
          metadata: { filePath: abs, pythonPath: probe.pythonPath }
        })
        yield* assertNotCancelled(signal, abs)
      }
      const envTimeout = options?.timeoutMs ?? Math.max(30_000, params.defaultTimeoutMs)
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
      const envRealPath = yield* assertApprovedPathUnchanged(
        abs,
        approved,
        abs,
        "notebook changed after the read was approved"
      )
      yield* params.pathSvc.ensureInsideWorktree(envRealPath)
      yield* assertNotCancelled(signal, abs)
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
        signal,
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
