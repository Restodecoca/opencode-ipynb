import * as fs from "node:fs"

export const MACOS_DEPLOYMENT_TARGET = "11.0"

export const NATIVE_PLATFORMS = [
  {
    tag: "linux-x64",
    path: "native/build/linux-x64/opencode_ipynb_native.node",
    format: "elf",
    arch: "x64"
  },
  {
    tag: "linux-arm64",
    path: "native/build/linux-arm64/opencode_ipynb_native.node",
    format: "elf",
    arch: "arm64"
  },
  {
    tag: "darwin",
    path: "native/build/darwin/opencode_ipynb_native.node",
    format: "macho",
    arch: "universal"
  },
  {
    tag: "win32-x64",
    path: "native/build/win32-x64/opencode_ipynb_native.node",
    format: "pe",
    arch: "x64"
  }
]

export const SUPPORTED_NATIVE_TAGS = new Set(
  NATIVE_PLATFORMS.map((entry) => entry.tag)
)

export const hostNativeTag = (platform = process.platform, arch = process.arch) => {
  if (platform === "darwin") {
    if (arch !== "x64" && arch !== "arm64") return undefined
    return "darwin"
  }
  const tag = `${platform}-${arch}`
  return SUPPORTED_NATIVE_TAGS.has(tag) ? tag : undefined
}

const ELF_MACHINE = {
  x64: 62,
  arm64: 183
}

const COFF_MACHINE = {
  x64: 0x8664
}

const MACHO_CPU = {
  x64: 0x01000007,
  arm64: 0x0100000c
}

const parseTargetVersion = (text) => {
  const parts = text.split(".").map((part) => Number(part))
  if (parts.length < 2 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new Error(`invalid macOS deployment target ${text}`)
  }
  return [parts[0], parts[1], parts[2] ?? 0]
}

const TARGET_VERSION = parseTargetVersion(MACOS_DEPLOYMENT_TARGET)

const unpackVersion = (value) => [
  (value >>> 16) & 0xffff,
  (value >>> 8) & 0xff,
  value & 0xff
]

const versionAtMost = (version, limit) => {
  for (let index = 0; index < 3; index += 1) {
    if (version[index] < limit[index]) return true
    if (version[index] > limit[index]) return false
  }
  return true
}

const formatVersion = (version) => version.join(".")

const validateElf = (buffer, arch) => {
  const errors = []
  if (buffer.length < 64) return ["ELF file is truncated"]
  if (
    buffer[0] !== 0x7f ||
    buffer[1] !== 0x45 ||
    buffer[2] !== 0x4c ||
    buffer[3] !== 0x46
  ) {
    return ["missing ELF magic"]
  }
  if (buffer[4] !== 2) errors.push("ELF file is not 64-bit")
  if (buffer[5] !== 1) errors.push("ELF file is not little-endian")
  if (buffer.readUInt16LE(16) !== 3) errors.push("ELF file is not a shared object")
  const machine = buffer.readUInt16LE(18)
  const expected = ELF_MACHINE[arch]
  if (machine !== expected) {
    errors.push(`ELF machine ${machine} does not match expected ${expected} (${arch})`)
  }
  return errors
}

const validatePe = (buffer, arch) => {
  const errors = []
  if (buffer.length < 0x40) return ["PE file is truncated"]
  if (buffer.readUInt16LE(0) !== 0x5a4d) return ["missing PE MZ magic"]
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 26 > buffer.length) {
    return ["PE header offset is outside the file"]
  }
  if (buffer.length - peOffset < 26) {
    return ["PE optional header is truncated"]
  }
  if (buffer.readUInt32LE(peOffset) !== 0x00004550) {
    errors.push("missing PE signature")
  }
  const machine = buffer.readUInt16LE(peOffset + 4)
  const expected = COFF_MACHINE[arch]
  if (machine !== expected) {
    errors.push(`PE machine 0x${machine.toString(16)} does not match expected 0x${expected.toString(16)} (${arch})`)
  }
  if (buffer.readUInt16LE(peOffset + 24) !== 0x20b) {
    errors.push("PE file is not PE32+")
  }
  return errors
}

const validateMachOSlice = (buffer, offset, size, expectedCpu) => {
  const errors = []
  if (offset < 0 || size < 32 || offset + size > buffer.length) {
    return ["Mach-O slice is outside the file"]
  }
  const slice = buffer.subarray(offset, offset + size)
  if (slice.readUInt32LE(0) !== 0xfeedfacf) {
    return ["Mach-O slice is not 64-bit little-endian"]
  }
  const cpu = slice.readUInt32LE(4)
  if (cpu !== expectedCpu) {
    errors.push(`Mach-O CPU 0x${cpu.toString(16)} does not match expected 0x${expectedCpu.toString(16)}`)
  }
  if (slice.readUInt32LE(12) !== 6) {
    errors.push("Mach-O slice is not a dynamic library")
  }
  const commandCount = slice.readUInt32LE(16)
  const commandBytes = slice.readUInt32LE(20)
  if (32 + commandBytes > slice.length) {
    errors.push("Mach-O load commands exceed the slice")
    return errors
  }
  let cursor = 32
  const minimumVersions = []
  for (let index = 0; index < commandCount; index += 1) {
    if (cursor + 8 > slice.length) {
      errors.push("Mach-O load command header is truncated")
      break
    }
    const cmd = slice.readUInt32LE(cursor)
    const cmdSize = slice.readUInt32LE(cursor + 4)
    if (cmdSize < 8 || cursor + cmdSize > slice.length) {
      errors.push("Mach-O load command size is invalid")
      break
    }
    if (cmd === 0x32) {
      if (cmdSize < 24) {
        errors.push("Mach-O LC_BUILD_VERSION command is truncated")
      } else {
        const platform = slice.readUInt32LE(cursor + 8)
        if (platform !== 1) errors.push("Mach-O LC_BUILD_VERSION is not for macOS")
        minimumVersions.push(unpackVersion(slice.readUInt32LE(cursor + 12)))
      }
    } else if (cmd === 0x24) {
      if (cmdSize < 16) {
        errors.push("Mach-O LC_VERSION_MIN_MACOSX command is truncated")
      } else {
        minimumVersions.push(unpackVersion(slice.readUInt32LE(cursor + 8)))
      }
    }
    cursor += cmdSize
  }
  if (minimumVersions.length === 0) {
    errors.push("Mach-O slice has no minimum macOS version command")
  }
  for (const version of minimumVersions) {
    if (!versionAtMost(version, TARGET_VERSION)) {
      errors.push(
        `Mach-O minimum macOS ${formatVersion(version)} exceeds ${MACOS_DEPLOYMENT_TARGET}`
      )
    }
  }
  return errors
}

const supportedMachOCpus = [MACHO_CPU.x64, MACHO_CPU.arm64]

const validateMachO = (buffer, options) => {
  const errors = []
  if (buffer.length < 8) return ["Mach-O file is truncated"]
  const magic = buffer.readUInt32BE(0)
  if (magic === 0xcafebabe) {
    const count = buffer.readUInt32BE(4)
    if (count < 1 || count > 16) return ["Mach-O universal header has an invalid slice count"]
    const headerSize = 8 + count * 20
    if (headerSize > buffer.length) return ["Mach-O universal header is truncated"]
    const slices = new Map()
    for (let index = 0; index < count; index += 1) {
      const base = 8 + index * 20
      const cpu = buffer.readUInt32BE(base)
      const offset = buffer.readUInt32BE(base + 8)
      const size = buffer.readUInt32BE(base + 12)
      if (slices.has(cpu)) {
        errors.push(`Mach-O universal binary has duplicate CPU 0x${cpu.toString(16)}`)
      }
      slices.set(cpu, { offset, size })
    }
    const expected = new Set([MACHO_CPU.x64, MACHO_CPU.arm64])
    for (const cpu of expected) {
      if (!slices.has(cpu)) {
        errors.push(`Mach-O universal binary is missing ${cpu === MACHO_CPU.x64 ? "x86_64" : "arm64"} slice`)
      }
    }
    for (const cpu of slices.keys()) {
      if (!expected.has(cpu)) {
        errors.push(`Mach-O universal binary has unexpected CPU 0x${cpu.toString(16)}`)
      }
    }
    for (const [cpu, slice] of slices) {
      errors.push(...validateMachOSlice(buffer, slice.offset, slice.size, cpu))
    }
    return errors
  }
  if (magic === 0xfeedfacf || buffer.readUInt32LE(0) === 0xfeedfacf) {
    if (options.requireUniversal) {
      return ["macOS addon must be a universal x86_64+arm64 Mach-O binary"]
    }
    const cpu = buffer.readUInt32LE(4)
    if (!supportedMachOCpus.includes(cpu)) {
      errors.push(`Mach-O CPU 0x${cpu.toString(16)} is not supported`)
    }
    errors.push(...validateMachOSlice(buffer, 0, buffer.length, cpu))
    return errors
  }
  return ["unrecognized Mach-O magic"]
}

export const validateNativeBuffer = (buffer, tag, options = {}) => {
  const platform = NATIVE_PLATFORMS.find((entry) => entry.tag === tag)
  if (platform === undefined) return [`unsupported native platform tag ${tag}`]
  if (platform.format === "elf") {
    return validateElf(buffer, platform.arch)
  }
  if (platform.format === "pe") {
    return validatePe(buffer, platform.arch)
  }
  return validateMachO(buffer, {
    requireUniversal: options.requireUniversal === true
  })
}

export const verifyNativeFile = (file, tag, options = {}) => {
  const buffer = fs.readFileSync(file)
  return validateNativeBuffer(buffer, tag, options).map(
    (error) => `${file}: ${error}`
  )
}
