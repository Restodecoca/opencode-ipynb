#!/usr/bin/env node
import { createRequire } from "node:module"
import * as path from "node:path"
import { readFileSync } from "node:fs"
import {
  SUPPORTED_NATIVE_TAGS,
  hostNativeTag,
  validateNativeBuffer
} from "./native-binary.mjs"
import { verifyNativeAddonExports } from "./native-exports.mjs"

const [file, tag] = process.argv.slice(2)
if (file === undefined || tag === undefined) {
  console.error("usage: node scripts/verify-native.mjs <addon.node> <platform-tag>")
  process.exit(2)
}
if (!SUPPORTED_NATIVE_TAGS.has(tag)) {
  console.error(`verify-native: unsupported platform tag: ${tag}`)
  process.exit(1)
}
const absolute = path.resolve(file)
const errors = validateNativeBuffer(readFileSync(absolute), tag, {
  requireUniversal: tag === "darwin"
})
if (errors.length > 0) {
  for (const error of errors) console.error(`verify-native: ${error}`)
  process.exit(1)
}
const hostTag = hostNativeTag()
if (hostTag !== tag) {
  console.log(`verify-native: ${tag} binary format verified (host is ${hostTag ?? "unsupported"})`)
  process.exit(0)
}
const require = createRequire(import.meta.url)
const addon = require(absolute)
const exportFailures = verifyNativeAddonExports(addon)
if (exportFailures.length > 0) {
  for (const failure of exportFailures) {
    console.error(`verify-native: ${failure}`)
  }
  process.exit(1)
}
console.log(`verify-native: ${tag} binary format and load verified`)
