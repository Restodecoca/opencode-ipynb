import type { KernelItem, KernelSnapshot } from "../rpc.js"
import type { KernelInfo, KernelManagerShape } from "./kernel/KernelManager.js"

const listeners = new WeakMap<object, (sessionID: string) => void>()
const sessions = new WeakMap<KernelManagerShape, { notify: () => void; selected?: string }>()

export const listenForKernels = (scope: object, listener: (sessionID: string) => void) => {
  listeners.set(scope, listener)
  return () => listeners.delete(scope)
}

export const observeKernelManager = (
  manager: KernelManagerShape,
  scope: object,
  sessionID: string
): void => {
  const notify = () => listeners.get(scope)?.(sessionID)
  sessions.set(manager, { notify })
  manager.onChange?.(notify)
}

export const selectKernel = (manager: KernelManagerShape, filePath: string): void => {
  const session = sessions.get(manager)
  if (!session || session.selected === filePath) return
  session.selected = filePath
  session.notify()
}

export const kernelItem = (k: KernelInfo): KernelItem => ({
  filePath: k.filePath,
  kind: k.kind ?? "managed",
  status: k.status ?? "idle",
  ...(k.kernelName === undefined ? {} : { kernelName: k.kernelName }),
  ...(k.kernelSession === undefined ? {} : { kernelSession: k.kernelSession }),
  ...(k.language === undefined ? {} : { language: k.language }),
  ...(k.languageVersion === undefined ? {} : { languageVersion: k.languageVersion }),
  ...(k.externalCount === undefined ? {} : { externalCount: k.externalCount }),
  ...(k.serverUrl === undefined ? {} : { serverUrl: k.serverUrl }),
  ...(k.kernelId === undefined ? {} : { kernelId: k.kernelId })
})

export const kernelSnapshot = (manager: KernelManagerShape, enabled: boolean): KernelSnapshot => {
  if (!enabled) return { enabled, kernels: [] }
  const items = [...manager.list()].sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  const preferred = sessions.get(manager)?.selected
  const selected = items.find(k => k.filePath === preferred)?.filePath ?? items[0]?.filePath
  return {
    enabled,
    kernels: items.map(kernelItem),
    ...(selected === undefined ? {} : { selected })
  }
}
