import { describe, expect, it } from "bun:test"
import {
  clearReadIdentities,
  consumeReadIdentity,
  recordReadIdentity
} from "../../src/utils/fs/read-identity.js"

describe("read identities", () => {
  it("ignores identities with zero dev or inode", () => {
    const scope = {}
    recordReadIdentity("/tmp/zero-dev.ipynb", 0, 5, scope)
    recordReadIdentity("/tmp/zero-ino.ipynb", 5, 0, scope)
    recordReadIdentity("/tmp/zero-both.ipynb", 0, 0, scope)
    expect(consumeReadIdentity("/tmp/zero-dev.ipynb", scope)).toBeUndefined()
    expect(consumeReadIdentity("/tmp/zero-ino.ipynb", scope)).toBeUndefined()
    expect(consumeReadIdentity("/tmp/zero-both.ipynb", scope)).toBeUndefined()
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
