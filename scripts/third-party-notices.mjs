const normalize = (text) => text.replace(/\r\n/g, "\n")

const packageKey = (name, version, license) =>
  `${name}@${version} (${license})`

export const verifyThirdPartyNotices = (notices, packages) => {
  const failures = []
  const normalized = normalize(notices)
  const inventory = /^## Bundled packages[^\n]*\n([\s\S]*?)^## License texts$/m.exec(
    normalized
  )
  if (inventory === null) {
    return ["THIRD_PARTY_NOTICES.md is missing the Bundled packages section"]
  }
  const headerMatch = /^## Bundled packages \((\d+)\)$/m.exec(normalized)
  if (headerMatch === null) {
    failures.push(
      "THIRD_PARTY_NOTICES.md is missing the Bundled packages count header"
    )
  }
  const inventoryBody = inventory[1]
  const listed = [
    ...inventoryBody.matchAll(/^- `([^`]+)` (\S+) — (.+)$/gm)
  ].map((match) => packageKey(match[1], match[2], match[3]))
  const bulletLines = inventoryBody
    .split("\n")
    .filter((line) => line.startsWith("- "))
  if (bulletLines.length !== listed.length) {
    failures.push("THIRD_PARTY_NOTICES.md has a malformed package entry")
  }
  const headerCount =
    headerMatch === null ? undefined : Number.parseInt(headerMatch[1], 10)
  if (headerCount !== undefined && headerCount !== packages.length) {
    failures.push(
      `THIRD_PARTY_NOTICES.md header lists ${headerCount} packages but ${packages.length} are bundled`
    )
  }
  if (headerCount !== undefined && headerCount !== listed.length) {
    failures.push(
      `THIRD_PARTY_NOTICES.md header lists ${headerCount} packages but the inventory has ${listed.length} entries`
    )
  }
  const expected = packages.map((entry) =>
    packageKey(entry.name, entry.version, entry.license)
  )
  const missing = expected.filter((entry) => !listed.includes(entry))
  const extra = listed.filter((entry) => !expected.includes(entry))
  if (missing.length > 0) {
    failures.push(
      `THIRD_PARTY_NOTICES.md is missing bundled packages: ${missing.join(", ")}`
    )
  }
  if (extra.length > 0) {
    failures.push(
      `THIRD_PARTY_NOTICES.md lists packages that are not bundled: ${extra.join(", ")}`
    )
  }
  if (new Set(listed).size !== listed.length) {
    failures.push("THIRD_PARTY_NOTICES.md lists duplicate bundled packages")
  }

  const lines = normalized.split("\n")
  const licenseHeadingIndex = lines.findIndex(
    (line) => line === "## License texts"
  )
  if (licenseHeadingIndex === -1) {
    failures.push("THIRD_PARTY_NOTICES.md is missing the License texts section")
    return failures
  }
  const sections = []
  let current = null
  let fenceLines = null
  for (let index = licenseHeadingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (current === null) {
      if (line === "") continue
      if (line.startsWith("### ")) {
        current = {
          heading: line.slice(4).trim(),
          lines: [],
          textBlocks: []
        }
        sections.push(current)
        continue
      }
      failures.push(
        `THIRD_PARTY_NOTICES.md has unexpected content before a license section heading: ${line}`
      )
      continue
    }
    if (fenceLines !== null) {
      if (line === "```") {
        current.textBlocks.push(fenceLines.join("\n").trimEnd())
        fenceLines = null
      } else {
        fenceLines.push(line)
      }
      continue
    }
    if (line.startsWith("### ")) {
      current = {
        heading: line.slice(4).trim(),
        lines: [],
        textBlocks: []
      }
      sections.push(current)
      continue
    }
    if (line.startsWith("```")) {
      if (line !== "```text") {
        failures.push(
          `THIRD_PARTY_NOTICES.md section '${current.heading}' uses a non-text fence: ${line}`
        )
      }
      fenceLines = []
      continue
    }
    current.lines.push(line)
  }
  if (fenceLines !== null) {
    failures.push("THIRD_PARTY_NOTICES.md has an unclosed license text fence")
  }

  const packagesByKey = new Map(
    packages.map((entry) => [
      packageKey(entry.name, entry.version, entry.license),
      entry
    ])
  )
  const seen = new Map()
  const seenHeadings = new Set()
  for (const section of sections) {
    if (section.heading.length === 0) {
      failures.push("THIRD_PARTY_NOTICES.md has an empty license section heading")
    }
    if (seenHeadings.has(section.heading)) {
      failures.push(
        `THIRD_PARTY_NOTICES.md repeats license section heading '${section.heading}'`
      )
    }
    seenHeadings.add(section.heading)
    const appliesAt = section.lines.findIndex(
      (line) => line.trim() === "Applies to:"
    )
    if (appliesAt === -1) {
      failures.push(
        `THIRD_PARTY_NOTICES.md license section '${section.heading}' is missing 'Applies to:'`
      )
    }
    const entryLines =
      appliesAt === -1
        ? []
        : section.lines
            .slice(appliesAt + 1)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
    const entries = []
    for (const line of entryLines) {
      const match = /^- `([^`]+)` (\S+) \(([^)]+)\)$/.exec(line)
      if (match === null) {
        failures.push(
          `THIRD_PARTY_NOTICES.md section '${section.heading}' has a malformed applies-to entry: ${line}`
        )
        continue
      }
      entries.push({ name: match[1], version: match[2], license: match[3] })
    }
    if (appliesAt !== -1 && entries.length === 0) {
      failures.push(
        `THIRD_PARTY_NOTICES.md license section '${section.heading}' is missing package entries`
      )
    }
    if (section.textBlocks.length !== 1) {
      failures.push(
        `THIRD_PARTY_NOTICES.md license section '${section.heading}' must have exactly one text block`
      )
    }
    const sectionText = section.textBlocks[0]
    for (const entry of entries) {
      const key = packageKey(entry.name, entry.version, entry.license)
      if (seen.has(key)) {
        failures.push(
          `THIRD_PARTY_NOTICES.md associates ${entry.name}@${entry.version} with more than one license section`
        )
        continue
      }
      seen.set(key, section.heading)
      const pkg = packagesByKey.get(key)
      if (pkg === undefined) {
        failures.push(
          `THIRD_PARTY_NOTICES.md license section '${section.heading}' applies to unknown package ${entry.name} ${entry.version} (${entry.license})`
        )
        continue
      }
      if (section.textBlocks.length === 1 && sectionText !== pkg.licenseText) {
        failures.push(
          `THIRD_PARTY_NOTICES.md license text in section '${section.heading}' does not match ${entry.name}@${entry.version}`
        )
      }
    }
  }
  for (const pkg of packages) {
    const key = packageKey(pkg.name, pkg.version, pkg.license)
    if (!seen.has(key)) {
      failures.push(
        `THIRD_PARTY_NOTICES.md does not associate ${pkg.name}@${pkg.version} with a license section containing its license text`
      )
    }
  }
  return failures
}
