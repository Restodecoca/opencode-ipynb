import type { JsonTextStyle } from "./json-patch-model.js"

export interface PatchOptions {
  readonly style: JsonTextStyle
}

export type PatchFailureReason =
  | "parse-failed"
  | "patch-threw"
  | "overlapping-edits"
  | "not-representable"
  | "verification-failed"
  | "too-deep"

export interface PatchResult {
  readonly text?: string
  readonly reason?: PatchFailureReason
  readonly detail?: string
}

export class JsonPatchFailure extends Error {
  readonly reason: PatchFailureReason
  readonly detail: string | undefined

  constructor(reason: PatchFailureReason, detail?: string) {
    super(
      detail === undefined
        ? `the notebook cannot be serialized without changing its values (${reason})`
        : `the notebook cannot be serialized without changing its values: ${detail}`
    )
    this.name = "JsonPatchFailure"
    this.reason = reason
    this.detail = detail
  }
}
