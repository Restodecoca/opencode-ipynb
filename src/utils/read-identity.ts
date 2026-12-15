import * as path from "node:path"

interface ReadIdentity {
  readonly dev: number
  readonly ino: number
}

const defaultIdentities = new Map<string, ReadIdentity>()
const scopedIdentities = new WeakMap<object, Map<string, ReadIdentity>>()
const MAX_IDENTITIES = 2_048

const keyOf = (filePath: string): string => path.resolve(filePath)

const identitiesFor = (scope?: object): Map<string, ReadIdentity> => {
  if (scope === undefined) return defaultIdentities
  let identities = scopedIdentities.get(scope)
  if (identities === undefined) {
    identities = new Map()
    scopedIdentities.set(scope, identities)
  }
  return identities
}

export const recordReadIdentity = (
  filePath: string,
  dev: number,
  ino: number,
  scope?: object
): void => {
  if (dev === 0 || ino === 0) return
  const identities = identitiesFor(scope)
  const key = keyOf(filePath)
  if (!identities.has(key) && identities.size >= MAX_IDENTITIES) {
    const oldest = identities.keys().next().value
    if (oldest !== undefined) identities.delete(oldest)
  }
  identities.set(key, { dev, ino })
}

export const consumeReadIdentity = (
  filePath: string,
  scope?: object
): ReadIdentity | undefined => {
  const identities = scope === undefined ? defaultIdentities : scopedIdentities.get(scope)
  if (identities === undefined) return undefined
  const key = keyOf(filePath)
  const expected = identities.get(key)
  if (expected !== undefined) identities.delete(key)
  return expected
}

export const clearReadIdentities = (scope?: object): void => {
  if (scope === undefined) {
    defaultIdentities.clear()
    return
  }
  scopedIdentities.delete(scope)
}
