import { promises as fsp, type Stats } from "node:fs"
import * as path from "node:path"
import { NotebookValidationError } from "../domain/errors.js"
import { replaceFile } from "../utils/atomic-replace.js"
import type { StableDir } from "../utils/stable-dir.js"
import { type WarningSink, warningFrom } from "../utils/warnings.js"
import { locateTemp } from "./notebook-file-read.js"

export const placeTempFile = async (params: {
  readonly source: string
  readonly destination: string
  readonly createOnly: boolean
  readonly filePath: string
  readonly warningSink?: WarningSink | undefined
}): Promise<void> => {
  if (!params.createOnly) {
    await replaceFile(params.source, params.destination, params.warningSink)
    return
  }
  try {
    await fsp.link(params.source, params.destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new NotebookValidationError({
        message: "notebook already exists",
        filePath: params.filePath,
        issues: [
          "another process created the notebook while it was being written",
          "set overwrite=true to replace the existing notebook"
        ]
      })
    }
    throw error
  }
  await fsp.unlink(params.source).catch((error: unknown) => {
    params.warningSink?.add(
      warningFrom(
        "temp-unlink",
        error,
        `left ${params.source} after creating ${params.destination}`
      )
    )
  })
}

export const syncWrittenDirectory = async (params: {
  readonly freshTarget: string
  readonly stable: StableDir | undefined
  readonly warningSink?: WarningSink | undefined
}): Promise<void> => {
  if (process.platform === "win32") return
  if (params.stable !== undefined) {
    await params.stable.sync().catch((error: unknown) => {
      params.warningSink?.add(
        warningFrom(
          "revision-check",
          error,
          `could not sync the directory of ${params.freshTarget} after the rename`
        )
      )
    })
    return
  }
  await fsp.open(path.dirname(params.freshTarget), "r").then(async (dirHandle) => {
    try {
      await dirHandle.sync()
    } finally {
      await dirHandle.close()
    }
  }).catch((error: unknown) => {
    params.warningSink?.add(
      warningFrom(
        "revision-check",
        error,
        `could not sync the directory of ${params.freshTarget} after the rename`
      )
    )
  })
}

export const verifyWrittenFile = async (params: {
  readonly freshTarget: string
  readonly filePath: string
  readonly tempStat: Stats | undefined
  readonly serialized: string
  readonly warningSink?: WarningSink | undefined
}): Promise<void> => {
  const finalStat = await fsp.stat(params.freshTarget).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      params.warningSink?.add(
        warningFrom(
          "revision-check",
          error,
          `inspecting ${params.freshTarget} after the write`
        )
      )
    }
    return undefined
  })
  if (
    params.tempStat !== undefined &&
    finalStat !== undefined &&
    params.tempStat.ino !== 0 &&
    finalStat.ino !== 0 &&
    (params.tempStat.ino !== finalStat.ino ||
      params.tempStat.dev !== finalStat.dev)
  ) {
    throw new NotebookValidationError({
      message:
        "another process replaced the notebook right after the write",
      filePath: params.filePath,
      issues: [
        "the notebook was written concurrently; re-read it and retry the edit"
      ]
    })
  }
  if (finalStat === undefined) {
    throw new NotebookValidationError({
      message: "the notebook disappeared right after the write",
      filePath: params.filePath,
      issues: [
        "another process removed the file; re-create it and retry the edit"
      ]
    })
  }
  if (
    params.tempStat !== undefined &&
    params.tempStat.ino === finalStat.ino
  ) {
    if (
      finalStat.size !== Buffer.byteLength(params.serialized, "utf8")
    ) {
      throw new NotebookValidationError({
        message:
          "another process rewrote the notebook right after the write",
        filePath: params.filePath,
        issues: [
          "the notebook was written concurrently; re-read it and retry the edit"
        ]
      })
    }
    const landed = await fsp.readFile(params.freshTarget, "utf8").catch((error: unknown) => {
      params.warningSink?.add(
        warningFrom(
          "revision-check",
          error,
          `reading ${params.freshTarget} after the write`
        )
      )
      return undefined
    })
    if (landed === undefined || landed !== params.serialized) {
      throw new NotebookValidationError({
        message:
          "another process rewrote the notebook right after the write",
        filePath: params.filePath,
        issues: [
          "the notebook was written concurrently; re-read it and retry the edit"
        ]
      })
    }
  }
}

export const removeFailedWriteTemps = async (params: {
  readonly targetTmp: string
  readonly liveTmp: string
  readonly extraCleanup: ReadonlyArray<string>
  readonly root: string | undefined
  readonly warningSink?: WarningSink | undefined
}): Promise<void> => {
  const known = [...new Set([params.liveTmp, params.targetTmp, ...params.extraCleanup])]
  const found = new Set<string>()
  for (const candidate of known) {
    try {
      await fsp.unlink(candidate)
      found.add(candidate)
    } catch (unlinkError) {
      const code = (unlinkError as NodeJS.ErrnoException).code
      if (code !== "ENOENT") {
        params.warningSink?.add(
          warningFrom("temp-unlink", unlinkError, `left ${candidate}`)
        )
        found.add(candidate)
      }
    }
  }
  const base = path.basename(params.targetTmp)
  const relocated = await locateTemp(
    params.targetTmp,
    base,
    params.warningSink,
    params.root
  )
  if (relocated !== undefined && !found.has(relocated)) {
    try {
      await fsp.unlink(relocated)
      found.add(relocated)
    } catch (unlinkError) {
      params.warningSink?.add(
        warningFrom("temp-unlink", unlinkError, `left ${relocated}`)
      )
    }
  }
  if (found.size === 0 && relocated === undefined) {
    params.warningSink?.add(
      warningFrom(
        "temp-unlink",
        new Error(`could not locate ${base} to remove it`),
        `a temp file from the failed write may remain in the worktree`
      )
    )
  }
}
