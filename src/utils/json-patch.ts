import {
  DepthExceededError,
  JsonValueError,
  isPlainObject,
  type ArrayNode,
  type Edit,
  type JsonNode,
  type Layout,
  type ObjectEntry,
  type ObjectNode
} from "./json-patch-model.js"
import { canonicalJson, jsonEqual } from "./json-patch-equal.js"
import {
  childIndentForArray,
  childIndentForObject,
  encodeString,
  formatValue,
  isMultiline
} from "./json-patch-format.js"
import { parseJsonDocument, parseNode } from "./json-patch-parse.js"
import type { PatchOptions, PatchResult } from "./json-patch-failure.js"

const prefixLength = (
  left: ReadonlyArray<unknown>,
  right: ReadonlyArray<unknown>
): number => {
  let index = 0
  while (
    index < left.length &&
    index < right.length &&
    jsonEqual(left[index], right[index])
  ) {
    index += 1
  }
  return index
}

const suffixLength = (
  left: ReadonlyArray<unknown>,
  right: ReadonlyArray<unknown>,
  prefix: number
): number => {
  let count = 0
  while (
    count < left.length - prefix &&
    count < right.length - prefix &&
    jsonEqual(left[left.length - 1 - count], right[right.length - 1 - count])
  ) {
    count += 1
  }
  return count
}


const patchArray = (
  value: ReadonlyArray<unknown>,
  node: ArrayNode,
  edits: Edit[],
  layout: Layout,
  indent: string
): void => {
  const multiline = isMultiline(layout, node)
  const oldItems = node.value
  const nodeAt = (index: number): JsonNode => {
    const span = node.items[index]!
    return parseNode(layout.text, span.start, 0, oldItems[index])
  }
  const prefix = prefixLength(oldItems, value)
  const suffix = suffixLength(oldItems, value, prefix)
  const oldMiddle = node.items.slice(prefix, node.items.length - suffix)
  const newMiddle = value.slice(prefix, value.length - suffix)
  const childIndent = childIndentForArray(layout, node) || `${indent}${layout.style.unit}`
  const fileMultiline = multiline || node.items.length === 0
  const separator = fileMultiline
    ? `,${layout.style.newline}${childIndent}`
    : layout.style.itemSeparator

  const oldMiddleValues = oldItems.slice(prefix, oldItems.length - suffix)
  const permutationOrder = (): number[] | undefined => {
    const buckets = new Map<string, number[]>()
    for (let index = 0; index < oldMiddleValues.length; index += 1) {
      const key = canonicalJson(oldMiddleValues[index])
      const bucket = buckets.get(key)
      if (bucket === undefined) buckets.set(key, [index])
      else bucket.push(index)
    }
    const order: number[] = []
    for (const item of newMiddle) {
      const bucket = buckets.get(canonicalJson(item))
      const position = bucket?.findIndex((candidateIndex) =>
        jsonEqual(oldMiddleValues[candidateIndex], item)
      )
      if (bucket === undefined || position === undefined || position < 0) {
        return undefined
      }
      order.push(bucket[position]!)
      bucket.splice(position, 1)
    }
    return order
  }

  if (oldMiddle.length > 0 && newMiddle.length === oldMiddle.length) {
    if (oldMiddle.length > 1) {
      const order = permutationOrder()
      if (order !== undefined) {
        edits.push({
          start: oldMiddle[0]!.start,
          end: oldMiddle[oldMiddle.length - 1]!.end,
          text: order
            .map((index) => {
              const source = oldMiddle[index]!
              return layout.text.slice(source.start, source.end)
            })
            .join(separator)
        })
        return
      }
    }
    for (let i = 0; i < oldMiddle.length; i += 1) {
      patchNode(
        newMiddle[i],
        oldItems[prefix + i],
        nodeAt(prefix + i),
        edits,
        layout,
        childIndent
      )
    }
    return
  }
  if (oldMiddle.length > 0 && newMiddle.length > 0) {
    const buckets = new Map<string, { readonly indices: number[]; cursor: number }>()
    for (let index = 0; index < oldMiddleValues.length; index += 1) {
      const key = canonicalJson(oldMiddleValues[index])
      const bucket = buckets.get(key)
      if (bucket === undefined) {
        buckets.set(key, { indices: [index], cursor: 0 })
      } else {
        bucket.indices.push(index)
      }
    }
    let lastMatched = -1
    const rendered = newMiddle.map((item) => {
      const bucket = buckets.get(canonicalJson(item))
      let raw: string | undefined
      if (bucket !== undefined) {
        while (
          bucket.cursor < bucket.indices.length &&
          bucket.indices[bucket.cursor]! <= lastMatched
        ) {
          bucket.cursor += 1
        }
        if (bucket.cursor < bucket.indices.length) {
          const oldIndex = bucket.indices[bucket.cursor]!
          lastMatched = oldIndex
          bucket.cursor += 1
          const source = oldMiddle[oldIndex]!
          const candidate = layout.text.slice(source.start, source.end)
          if (!candidate.includes("\n") || fileMultiline) raw = candidate
        }
      }
      return raw ?? formatValue(item, childIndent, fileMultiline, layout)
    })
    edits.push({
      start: oldMiddle[0]!.start,
      end: oldMiddle[oldMiddle.length - 1]!.end,
      text: rendered.join(separator)
    })
    return
  }
  if (oldMiddle.length > 0) {
    if (newMiddle.length === 0 && prefix === 0 && suffix === 0) {
      edits.push({ start: node.start, end: node.end, text: "[]" })
      return
    }
    if (prefix > 0) {
      edits.push({
        start: node.items[prefix - 1]!.end,
        end: oldMiddle[oldMiddle.length - 1]!.end,
        text: ""
      })
    } else {
      edits.push({
        start: oldMiddle[0]!.start,
        end: node.items[oldMiddle.length]!.start,
        text: ""
      })
    }
    return
  }
  if (newMiddle.length > 0) {
    const text = newMiddle
      .map((item) => formatValue(item, childIndent, fileMultiline, layout))
      .join(separator)
    if (prefix > 0) {
      edits.push({
        start: node.items[prefix - 1]!.end,
        end: node.items[prefix - 1]!.end,
        text: `${separator}${text}`
      })
    } else if (node.items.length > 0) {
      const at = node.items[0]!.start
      edits.push({ start: at, end: at, text: `${text}${separator}` })
    } else {
      const open = node.start + 1
      edits.push({
        start: open,
        end: open,
        text: fileMultiline
          ? `${layout.style.newline}${childIndent}${newMiddle
              .map((item) => formatValue(item, childIndent, true, layout))
              .join(separator)}${layout.style.newline}${indent}`
          : text
      })
    }
  }
}

const arrayIndexKey = (key: string): number | undefined => {
  if (!/^(?:0|[1-9]\d*)$/.test(key)) return undefined
  const value = Number(key)
  return Number.isSafeInteger(value) && value >= 0 && value < 4_294_967_295
    ? value
    : undefined
}

const compareOwnKeys = (left: string, right: string): number => {
  const leftIndex = arrayIndexKey(left)
  const rightIndex = arrayIndexKey(right)
  if (leftIndex !== undefined && rightIndex !== undefined) {
    return leftIndex - rightIndex
  }
  if (leftIndex !== undefined) return -1
  if (rightIndex !== undefined) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

const patchObject = (
  value: Record<string, unknown>,
  node: ObjectNode,
  edits: Edit[],
  layout: Layout,
  indent: string
): void => {
  const multiline = isMultiline(layout, node)
  const childIndent = childIndentForObject(layout, node) || `${indent}${layout.style.unit}`
  const separator = multiline
    ? `,${layout.style.newline}${childIndent}`
    : layout.style.itemSeparator
  const byKey = new Map(node.entries.map((entry) => [entry.key, entry]))

  const removedSet = new Set(
    node.entries.filter(
      (entry) => !Object.prototype.hasOwnProperty.call(value, entry.key)
    )
  )
  for (let index = 0; index < node.entries.length; ) {
    const entry = node.entries[index]!
    if (!removedSet.has(entry)) {
      index += 1
      continue
    }
    let lastIndex = index
    while (
      lastIndex + 1 < node.entries.length &&
      removedSet.has(node.entries[lastIndex + 1]!)
    ) {
      lastIndex += 1
    }
    if (index === 0 && lastIndex === node.entries.length - 1) {
      if (Object.keys(value).length === 0) {
        edits.push({ start: node.start, end: node.end, text: "{}" })
        return
      }
      edits.push({
        start: node.start,
        end: node.end,
        text: formatValue(value, indent, multiline || layout.firstNewline !== -1, layout)
      })
      return
    }
    const next = node.entries[lastIndex + 1]
    if (next !== undefined) {
      edits.push({
        start: node.entries[index]!.keyStart,
        end: next.keyStart,
        text: ""
      })
    } else {
      const previous = node.entries[index - 1]
      edits.push({
        start: previous !== undefined ? previous.value.end : node.start + 1,
        end: node.entries[lastIndex]!.value.end,
        text: ""
      })
    }
    index = lastIndex + 1
  }

  const added = Object.keys(value).filter((key) => !byKey.has(key))
  if (added.length > 0) {
    const fileMultiline = multiline || layout.firstNewline !== -1
    const render = (key: string): string =>
      `${encodeString(key, layout.style.ensureAscii)}${
        layout.style.keySeparator
      }${formatValue(value[key], childIndent, multiline, layout)}`
    if (node.entries.length === 0) {
      edits.push({
        start: node.start,
        end: node.end,
        text: formatValue(value, indent, fileMultiline, layout)
      })
      return
    }
    const surviving = node.entries.filter((entry) => !removedSet.has(entry))
    const groups = new Map<string, { anchor: ObjectEntry; keys: string[] }>()
    const appended: string[] = []
    let anchorPosition = 0
    for (const key of [...added].sort(compareOwnKeys)) {
      while (
        anchorPosition < surviving.length &&
        compareOwnKeys(surviving[anchorPosition]!.key, key) <= 0
      ) {
        anchorPosition += 1
      }
      const anchor =
        anchorPosition < surviving.length ? surviving[anchorPosition] : undefined
      if (anchor === undefined) {
        appended.push(key)
      } else {
        const bucket = groups.get(anchor.key)
        if (bucket === undefined) {
          groups.set(anchor.key, { anchor, keys: [key] })
        } else {
          bucket.keys.push(key)
        }
      }
    }
    for (const { anchor, keys } of groups.values()) {
      const text = keys.map(render).join(separator)
      edits.push({
        start: anchor.keyStart,
        end: anchor.keyStart,
        text: fileMultiline ? `${text}${separator}` : `${text}${layout.style.itemSeparator}`
      })
    }
    if (appended.length > 0) {
      const text = appended.map(render).join(separator)
      const last = node.entries[node.entries.length - 1]
      edits.push({
        start: last!.value.end,
        end: last!.value.end,
        text: fileMultiline
          ? `${separator}${text}`
          : `${layout.style.itemSeparator}${text}`
      })
    }
  }

  for (const [key, next] of Object.entries(value)) {
    const entry = byKey.get(key)
    if (entry === undefined) continue
    patchNode(next, entry.value.value, entry.value, edits, layout, childIndent)
  }
}

const patchNode = (
  value: unknown,
  previous: unknown,
  node: JsonNode,
  edits: Edit[],
  layout: Layout,
  indent: string
): void => {
  if (jsonEqual(value, previous)) return
  if (node.kind === "array" && Array.isArray(value)) {
    patchArray(value, node, edits, layout, indent)
    return
  }
  if (
    node.kind === "object" &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    if (!isPlainObject(value)) {
      edits.push({
        start: node.start,
        end: node.end,
        text: formatValue(value, indent, isMultiline(layout, node), layout)
      })
      return
    }
    patchObject(value as Record<string, unknown>, node, edits, layout, indent)
    return
  }
  edits.push({
    start: node.start,
    end: node.end,
    text: formatValue(value, indent, isMultiline(layout, node), layout)
  })
}

export const applyEdits = (text: string, edits: ReadonlyArray<Edit>): string | undefined => {
  if (edits.length === 0) return text
  if (edits.some((edit) => edit.end < edit.start)) return undefined
  const ordered = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
  const segments: string[] = []
  let cursor = 0
  for (const edit of ordered) {
    if (edit.start < cursor) return undefined
    segments.push(text.slice(cursor, edit.start), edit.text)
    cursor = edit.end
  }
  segments.push(text.slice(cursor))
  return segments.join("")
}

export const patchJsonTextDetailed = (
  text: string,
  next: unknown,
  options: PatchOptions
): PatchResult => {
  let root: JsonNode
  let previous: unknown
  try {
    const parsed = parseJsonDocument(text)
    root = parsed.root
    previous = parsed.value
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (error instanceof DepthExceededError) return { reason: "too-deep", detail }
    return { reason: "parse-failed", detail }
  }
  const firstNewline = text.indexOf("\n")
  const layout: Layout = {
    text,
    style: options.style,
    firstNewline,
    lastNewline: firstNewline === -1 ? -1 : text.lastIndexOf("\n")
  }
  const edits: Edit[] = []
  try {
    patchNode(next, previous, root, edits, layout, "")
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (error instanceof JsonValueError) {
      return { reason: "not-representable", detail }
    }
    if (error instanceof RangeError) return { reason: "too-deep", detail }
    return { reason: "patch-threw", detail }
  }
  if (edits.length === 0) {
    return jsonEqual(previous, next)
      ? { text }
      : { reason: "not-representable", detail: "the target value cannot be represented" }
  }
  const patched = applyEdits(text, edits)
  if (patched === undefined) {
    return { reason: "overlapping-edits", detail: "generated edits overlap" }
  }
  try {
    const verified = parseJsonDocument(patched)
    if (!jsonEqual(verified.value, next)) {
      return { reason: "verification-failed", detail: "patched JSON does not match the target values" }
    }
  } catch (error) {
    return {
      reason: "verification-failed",
      detail: error instanceof Error ? error.message : String(error)
    }
  }
  return { text: patched }
}

export const patchJsonText = (
  text: string,
  next: unknown,
  options: PatchOptions
): string | undefined => patchJsonTextDetailed(text, next, options).text


export { MAX_JSON_DEPTH } from "./json-patch-model.js"
export type { JsonNode, JsonTextStyle } from "./json-patch-model.js"
export { jsonEqual } from "./json-patch-equal.js"
export { formatJsonValue, jsonDepth } from "./json-patch-format.js"
export { JsonPatchFailure } from "./json-patch-failure.js"
export type {
  PatchFailureReason,
  PatchOptions,
  PatchResult
} from "./json-patch-failure.js"
