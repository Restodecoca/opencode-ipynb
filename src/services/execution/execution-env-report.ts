import { Effect } from "effect"
import { promises as fsp } from "node:fs"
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
import type { WarningSink } from "../../utils/warnings.js"
import { warningFrom } from "../../utils/warnings.js"
import { runPython } from "./execution-one-shot.js"
import type { NotebookExecutionServiceShape } from "./NotebookExecutionService.js"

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
      const abs = yield* params.pathSvc.resolve(filePath)
      yield* params.pathSvc.ensureInsideWorktree(abs)
      yield* params.pathSvc.ensureExists(abs)
      yield* params.fileSvc.read(abs)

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
      }

      const reportEnvSink = options?.warningSink ?? params.defaultSink
      const probe = yield* params.pythonSvc.probe({
        warningSink: reportEnvSink
      })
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
        yield* params.permSvc.ask({
          kind: "shell",
          action: "ipynb_repro_python",
          patterns: [probe.pythonPath, ...absAliases],
          always: absAliases,
          metadata: { filePath: abs, pythonPath: probe.pythonPath }
        })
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
      yield* params.pathSvc.ensureInsideWorktree(envRealPath)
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
