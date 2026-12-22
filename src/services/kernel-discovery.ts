import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { z } from "zod"
import type { KernelConnection } from "../domain/execution.js"
import type { KernelCandidate } from "../rpc.js"
import type { NotebookServices } from "./index.js"
import { runToolEffect, type ToolContext } from "../tool.js"
import { isMissingPathError } from "../utils/fs/fs-errors.js"
import { resolveDeepReal } from "./PermissionService.js"

const MAX_CANDIDATES = 100
const kernelId = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/)
const session = z.object({
  path: z.string().max(4096),
  kernel: z.object({ id: kernelId, name: z.string().max(256) })
})
const kernel = z.object({
  id: kernelId,
  name: z.string().max(256)
})

const runtimeDirectory = () => {
  const env = process.env
  if (env.JUPYTER_RUNTIME_DIR) return path.resolve(env.JUPYTER_RUNTIME_DIR)
  const data = env.JUPYTER_DATA_DIR || (
    process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Jupyter")
      : process.platform === "win32"
        ? path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "jupyter")
        : path.join(env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "jupyter")
  )
  return path.resolve(data, "runtime")
}

const serverBase = (raw: string): string => {
  const url = URL.parse(raw)
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password ||
    /[?#\\\u0000-\u001f]/.test(raw)) {
    throw new Error("Use a Jupyter Server HTTP(S) base URL without credentials, query or fragment.")
  }
  return url.href.replace(/\/+$/, "")
}

const serverTarget = (raw: string) => {
  const serverUrl = serverBase(raw)
  const configured = process.env.OPENCODE_IPYNB_JUPYTER_URL
  const token = configured && serverBase(configured) === serverUrl
    ? process.env.OPENCODE_IPYNB_JUPYTER_TOKEN : undefined
  return { serverUrl, ...(token ? { token } : {}) }
}

const approveRead = async (
  services: NotebookServices,
  context: ToolContext,
  filePath: string,
  action: string
) => {
  const canonical = await resolveDeepReal(filePath, { warningSink: context.warningSink })
  const paths = await runToolEffect(services.permission.aliases(filePath))
  await runToolEffect(services.permission.ask({
    kind: "read", action, patterns: paths, always: paths, metadata: { filePath }
  }))
  context.abort.throwIfAborted()
  return canonical
}

export const resolveConnection = async (
  services: NotebookServices,
  context: ToolContext,
  input: { connectionFile?: string | undefined; serverUrl?: string | undefined; kernelId?: string | undefined }
): Promise<KernelConnection> => {
  if (input.connectionFile && input.serverUrl === undefined && input.kernelId === undefined) {
    const file = path.resolve(context.directory, input.connectionFile)
    if (!file.toLowerCase().endsWith(".json")) throw new Error("A Jupyter connection file must be JSON.")
    const before = await fs.stat(file, { bigint: true })
    if (!before.isFile()) throw new Error("A Jupyter connection file must be a regular file.")
    const connectionFile = await approveRead(services, context, file, "ipynb_kernel_attach")
    const after = await fs.stat(connectionFile, { bigint: true })
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error("The Jupyter connection file changed during approval.")
    }
    return {
      kind: "attached",
      connectionFile,
      connectionIdentity: { dev: String(after.dev), ino: String(after.ino) }
    }
  }
  if (input.serverUrl && kernelId.safeParse(input.kernelId).success && input.kernelId && input.connectionFile === undefined) {
    return { kind: "server", ...serverTarget(input.serverUrl), kernelId: input.kernelId }
  }
  throw new Error("Attach requires either connectionFile or both serverUrl and kernelId.")
}

const readSessions = async (response: Response): Promise<unknown[]> => {
  if (!response.ok || !response.body) throw new Error(`Jupyter Server returned HTTP ${response.status}.`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > 2_000_000) throw new Error("Jupyter session list is too large.")
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  const sessions: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  if (!Array.isArray(sessions)) throw new Error("Expected a list of Jupyter sessions.")
  return sessions
}

const readKernels = async (response: Response): Promise<unknown[]> => {
  if (!response.ok || !response.body) throw new Error(`Jupyter Server returned HTTP ${response.status}.`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > 2_000_000) throw new Error("Jupyter kernel list is too large.")
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  const kernels: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
  if (!Array.isArray(kernels)) throw new Error("Expected a list of Jupyter kernels.")
  return kernels
}

export const discoverKernels = async (
  services: NotebookServices,
  context: ToolContext,
  rawUrl?: string
): Promise<KernelCandidate[]> => {
  const available: KernelCandidate[] = []
  if (rawUrl !== undefined) {
    const { serverUrl, token } = serverTarget(rawUrl)
    await runToolEffect(services.permission.ask({
      kind: "shell", action: "ipynb_kernel_discover", patterns: [serverUrl], always: [serverUrl],
      metadata: { serverUrl }
    }))
    context.abort.throwIfAborted()
    const headers = token ? { Authorization: `token ${token}` } : {}
    const signal = AbortSignal.any([context.abort, AbortSignal.timeout(10_000)])
    const [sessionsResponse, kernelsResponse] = await Promise.all([
      fetch(`${serverUrl}/api/sessions`, { headers, redirect: "error", signal }),
      fetch(`${serverUrl}/api/kernels`, { headers, redirect: "error", signal })
    ])
    const covered = new Set<string>()
    for (const candidate of await readSessions(sessionsResponse)) {
      const parsed = session.safeParse(candidate)
      if (!parsed.success) continue
      const { path: filePath, kernel } = parsed.data
      covered.add(kernel.id)
      available.push({ serverUrl, kernelId: kernel.id, kernelName: kernel.name, filePath })
      if (available.length === MAX_CANDIDATES) return available
    }
    for (const candidate of await readKernels(kernelsResponse)) {
      const parsed = kernel.safeParse(candidate)
      if (!parsed.success || covered.has(parsed.data.id)) continue
      available.push({ serverUrl, kernelId: parsed.data.id, kernelName: parsed.data.name })
      if (available.length === MAX_CANDIDATES) break
    }
    return available
  }
  const dir = await approveRead(services, context, runtimeDirectory(), "ipynb_kernel_discover")
  try {
    const entries = await fs.opendir(dir)
    for await (const entry of entries) {
      context.abort.throwIfAborted()
      if (entry.isFile() && /^kernel-.+\.json$/.test(entry.name)) {
        available.push({ connectionFile: path.join(dir, entry.name) })
        if (available.length === MAX_CANDIDATES) break
      }
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error
  }
  return available
}
