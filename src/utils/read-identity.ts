import * as path from "node:path"

interface ReadIdentity {
  readonly dev: number
  readonly ino: number
}

const identities = new Map<string, ReadIdentity>()
const MAX_IDENTITIES = 2_048

const keyOf = (filePath: string): string => path.resolve(filePath)

export const recordReadIdentity = (
  filePath: string,
  dev: number,
  ino: number
): void => {
  if (dev === 0 || ino === 0) return
  const key = keyOf(filePath)
  if (!identities.has(key) && identities.size >= MAX_IDENTITIES) {
    const oldest = identities.keys().next().value
    if (oldest !== undefined) identities.delete(oldest)
  }
  identities.set(key, { dev, ino })
}

export const consumeReadIdentity = (
  filePath: string
): ReadIdentity | undefined => {
  const key = keyOf(filePath)
  const expected = identities.get(key)
  if (expected !== undefined) identities.delete(key)
  return expected
}

export const clearReadIdentities = (): void => {
  identities.clear()
}
