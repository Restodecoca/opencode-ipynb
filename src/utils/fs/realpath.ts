import { promises as fsp } from "node:fs"
import * as path from "node:path"
import { isMissingPathError } from "./fs-errors.js"
import { type WarningSink, warningFrom } from "../warnings.js"

const ATTEMPTS = 3

const parentIsStable = async (target: string): Promise<boolean> => {
  const parent = path.dirname(target)
  if (parent === target) return false
  try {
    await fsp.stat(parent)
    return true
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

const targetExists = async (target: string): Promise<boolean> => {
  try {
    await fsp.stat(target)
    return true
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

export const realpathWithRetry = async (target: string): Promise<string> => {
  let failure: unknown
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      return await fsp.realpath(target)
    } catch (error) {
      failure = error
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      if (!(await targetExists(target))) throw error
      if (!(await parentIsStable(target))) throw error
      if (attempt + 1 < ATTEMPTS) await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  throw failure
}

export const realpathOrUndefined = async (
  target: string,
  options?: {
    readonly warningSink?: WarningSink | undefined
    readonly context?: string | undefined
  }
): Promise<string | undefined> => {
  try {
    return await realpathWithRetry(target)
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    if (options?.warningSink === undefined) throw error
    options.warningSink.add(
      warningFrom(
        "path-resolution",
        error,
        options.context ?? `resolving ${target}`
      )
    )
    return undefined
  }
}
