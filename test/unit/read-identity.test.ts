import { describe, expect, it } from "bun:test"
import {
  clearReadIdentities,
  consumeReadIdentity,
  deviceIdsMatch,
  identitiesMatch,
  identitiesMatchForRead,
  identityIsUsable,
  recordReadIdentity
} from "../../src/utils/fs/read-identity.js"

describe("read identities", () => {
  it("keeps zero components and compares usable identities", () => {
    const scope = {}
    recordReadIdentity("/tmp/zero-dev.ipynb", 0, 5, scope)
    recordReadIdentity("/tmp/zero-ino.ipynb", 5, 0, scope)
    recordReadIdentity("/tmp/zero-both.ipynb", 0, 0, scope)
    expect(consumeReadIdentity("/tmp/zero-dev.ipynb", scope)).toEqual({ dev: 0, ino: 5 })
    expect(consumeReadIdentity("/tmp/zero-ino.ipynb", scope)).toEqual({ dev: 5, ino: 0 })
    expect(consumeReadIdentity("/tmp/zero-both.ipynb", scope)).toEqual({ dev: 0, ino: 0 })
    expect(identityIsUsable({ dev: 0, ino: 5n })).toBe(true)
    expect(identityIsUsable({ dev: 5n, ino: 0n })).toBe(false)
    expect(identitiesMatch({ dev: 0, ino: 5n }, { dev: 0, ino: 5n })).toBe(true)
    expect(identitiesMatch({ dev: 0, ino: 5n }, { dev: 0, ino: 6n })).toBe(false)
    expect(identitiesMatch({ dev: 1, ino: 5n }, { dev: 2, ino: 5n })).toBe(false)
  })

  it("accepts matching zero-inode identities only at the same approved path", () => {
    const zeroIno = { dev: 5n, ino: 0n }
    expect(identityIsUsable(zeroIno)).toBe(false)
    expect(deviceIdsMatch({ dev: 5n, ino: 0n }, { dev: 5n, ino: 7n })).toBe(true)
    expect(deviceIdsMatch({ dev: 5n, ino: 0n }, { dev: 6n, ino: 7n })).toBe(false)
    expect(identitiesMatchForRead(zeroIno, { dev: 5n, ino: 0n }, true)).toBe(true)
    expect(identitiesMatchForRead(zeroIno, { dev: 5n, ino: 0n }, false)).toBe(false)
    expect(identitiesMatchForRead(zeroIno, { dev: 5n, ino: 8n }, true)).toBe(false)
    expect(identitiesMatchForRead({ dev: 5n, ino: 8n }, zeroIno, true)).toBe(false)
    expect(
      identitiesMatchForRead({ dev: 5n, ino: 8n }, { dev: 5n, ino: 9n }, true)
    ).toBe(false)
  })

  it("preserves full bigint file identities beyond 2^53", () => {
    const scope = {}
    const first = { dev: 1n, ino: 53_761_720_551_903_709n }
    const second = { dev: 1n, ino: 53_761_720_551_903_712n }
    expect(identitiesMatch(first, first)).toBe(true)
    expect(identitiesMatch(first, second)).toBe(false)
    recordReadIdentity("/tmp/large-a.ipynb", first.dev, first.ino, scope)
    expect(consumeReadIdentity("/tmp/large-a.ipynb", scope)).toEqual(first)
  })

  it("evicts the oldest identity when the cache reaches capacity", () => {
    const scope = {}
    for (let index = 0; index < 2_048; index += 1) {
      recordReadIdentity(`/tmp/evict-${index}.ipynb`, 1, index + 1, scope)
    }
    recordReadIdentity("/tmp/evict-latest.ipynb", 1, 9_999, scope)
    expect(consumeReadIdentity("/tmp/evict-0.ipynb", scope)).toBeUndefined()
    expect(consumeReadIdentity("/tmp/evict-1.ipynb", scope)).toEqual({
      dev: 1,
      ino: 2
    })
    expect(consumeReadIdentity("/tmp/evict-latest.ipynb", scope)).toEqual({
      dev: 1,
      ino: 9_999
    })
  })

  it("clears default identities without touching scoped identities", () => {
    const scope = {}
    recordReadIdentity("/tmp/default-clear.ipynb", 7, 8)
    recordReadIdentity("/tmp/scoped-clear.ipynb", 9, 10, scope)
    clearReadIdentities()
    expect(consumeReadIdentity("/tmp/default-clear.ipynb")).toBeUndefined()
    expect(consumeReadIdentity("/tmp/scoped-clear.ipynb", scope)).toEqual({
      dev: 9,
      ino: 10
    })
  })
})
