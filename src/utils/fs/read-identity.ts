import * as path from "node:path"

export type IdentityValue = number | bigint

export interface ReadIdentity {
  readonly dev: IdentityValue
  readonly ino: IdentityValue
}

const defaultIdentities = new Map<string, ReadIdentity>()
const scopedIdentities = new WeakMap<object, Map<string, ReadIdentity>>()
const MAX_IDENTITIES = 2_048

const keyOf = (filePath: string): string => path.resolve(filePath)

const componentKey = (value: IdentityValue): string => {
  if (typeof value === "bigint") return value.toString()
  if (Number.isInteger(value)) return BigInt(value).toString()
  return String(value)
}

const isZero = (value: IdentityValue): boolean => componentKey(value) === "0"

export const identityIsUsable = (identity: ReadIdentity): boolean =>
  !isZero(identity.ino)

export const deviceIdsMatch = (
  expected: ReadIdentity,
  actual: ReadIdentity
): boolean =>
  isZero(expected.dev) ||
  isZero(actual.dev) ||
  componentKey(expected.dev) === componentKey(actual.dev)

export const identitiesMatch = (
  expected: ReadIdentity,
  actual: ReadIdentity
): boolean => {
  if (!identityIsUsable(expected) || !identityIsUsable(actual)) return false
  if (componentKey(expected.ino) !== componentKey(actual.ino)) return false
  return deviceIdsMatch(expected, actual)
}

export const identitiesMatchForRead = (
  expected: ReadIdentity,
  actual: ReadIdentity,
  sameApprovedPath: boolean
): boolean => {
  const expectedUsable = identityIsUsable(expected)
  const actualUsable = identityIsUsable(actual)
  if (expectedUsable && actualUsable) {
    return identitiesMatch(expected, actual)
  }
  if (expectedUsable !== actualUsable) return false
  return sameApprovedPath && deviceIdsMatch(expected, actual)
}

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
  dev: IdentityValue,
  ino: IdentityValue,
  scope?: object
): void => {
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
