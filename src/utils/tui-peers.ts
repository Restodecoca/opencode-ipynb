import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { isRegularFile } from "./fs/fs-probe.js"

export type TuiPeerProbe = {
  readonly name: string
  readonly available: boolean
  readonly version?: string
  readonly reason?: string
}

const TUI_PEERS = [
  { name: "@opentui/core", minimum: "0.8.0" },
  { name: "@opentui/solid", minimum: "0.8.0" },
  { name: "solid-js", minimum: "1.9.0" }
] as const

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url))

type ParsedVersion = {
  readonly parts: readonly [number, number, number]
  readonly prerelease: boolean
}

const parseVersion = (value: string): ParsedVersion | undefined => {
  const match =
    /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(
      value.trim()
    )
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined
  }
  return { parts: [major, minor, patch], prerelease: match[4] !== undefined }
}

const meetsMinimum = (
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number]
): boolean => {
  if (actual[0] !== minimum[0]) return actual[0] > minimum[0]
  if (actual[1] !== minimum[1]) return actual[1] > minimum[1]
  return actual[2] >= minimum[2]
}

export const probeTuiPeer = (
  name: string,
  minimum: string,
  startDirectory: string = moduleDirectory
): TuiPeerProbe => {
  const segments = name.split("/")
  const required = parseVersion(minimum)
  let current = path.resolve(startDirectory)
  for (;;) {
    const manifest = path.join(current, "node_modules", ...segments, "package.json")
    let present = false
    try {
      present = isRegularFile(manifest)
    } catch (error) {
      return {
        name,
        available: false,
        reason: error instanceof Error ? error.message : String(error)
      }
    }
    if (present) {
      let parsed: unknown
      try {
        parsed = JSON.parse(fs.readFileSync(manifest, "utf8"))
      } catch (error) {
        return {
          name,
          available: false,
          reason: `cannot read ${manifest}: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      const version =
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        "version" in parsed &&
        typeof parsed.version === "string"
          ? parsed.version
          : undefined
      if (version === undefined) {
        return {
          name,
          available: false,
          reason: `${manifest} has no version`
        }
      }
      const actual = parseVersion(version)
      if (actual === undefined) {
        return {
          name,
          available: false,
          reason: `${manifest} has an invalid version "${version}"`
        }
      }
      if (actual.prerelease) {
        return {
          name,
          available: false,
          version,
          reason: `prerelease version ${version} does not satisfy >=${minimum}`
        }
      }
      if (
        required === undefined ||
        required.prerelease ||
        !meetsMinimum(actual.parts, required.parts)
      ) {
        return {
          name,
          available: false,
          version,
          reason: `version ${version} is below required >=${minimum}`
        }
      }
      return { name, available: true, version }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return {
    name,
    available: false,
    reason: `not installed under node_modules from ${path.resolve(startDirectory)}`
  }
}

export const probeTuiPeers = (
  startDirectory: string = moduleDirectory
): ReadonlyArray<TuiPeerProbe> =>
  TUI_PEERS.map((peer) => probeTuiPeer(peer.name, peer.minimum, startDirectory))

export const missingTuiPeerSuggestion = (
  peers: ReadonlyArray<TuiPeerProbe>
): string | undefined => {
  const missing = peers.filter((peer) => !peer.available).map((peer) => peer.name)
  if (missing.length === 0) return undefined
  return `Missing TUI peer dependencies: ${missing.join(", ")}. Install them so \`opencode-ipynb/tui\` can load.`
}
