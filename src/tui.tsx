import { Plugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import { sanitizeInline } from "./utils/markdown-safe.js"
import { NotebookRpc } from "./rpc.js"
import type { KernelCandidate, KernelItem, KernelSnapshot } from "./rpc.js"
import { isKernelEventForSession, kernelSidebarText, kernelStatusText, visibleKernel } from "./tui-state.js"

const panelName = "opencode-ipynb.kernel"

const errorText = (cause: unknown): string => {
  if (cause instanceof Error) return sanitizeInline(cause.message)
  if (cause !== null && typeof cause === "object" && "message" in cause) {
    const message = (cause as { message?: unknown }).message
    if (typeof message === "string") return sanitizeInline(message)
  }
  return sanitizeInline(String(cause))
}

function KernelSidebar(props: { sessionID: () => string | undefined }) {
  const context = usePlugin()
  const rpc = context.client.rpc(NotebookRpc)
  const rpcOptions = () => {
    const session = props.sessionID()
    const info = session === undefined ? undefined : context.data.session.get(session)
    const directory =
      info?.location.directory ??
      context.location?.directory ??
      context.data.location.default().directory
    return { location: { directory } }
  }
  const [snapshot, setSnapshot] = createSignal<KernelSnapshot>()
  const [error, setError] = createSignal("")
  let generation = 0
  const refresh = async () => {
    const session = props.sessionID()
    if (session === undefined) {
      setSnapshot(undefined)
      setError("")
      return
    }
    const current = ++generation
    try {
      const next = await rpc.kernel({ sessionID: session, action: "snapshot" }, rpcOptions()) as KernelSnapshot
      if (current !== generation || session !== props.sessionID()) return
      setSnapshot(next)
      setError(next.error ?? "")
    } catch (cause) {
      if (current !== generation || session !== props.sessionID()) return
      setSnapshot(undefined)
      setError(errorText(cause))
    }
  }
  createEffect(() => {
    props.sessionID()
    void refresh()
  })
  onMount(() => {
    const unsubscribe = rpc.events.on("kernelChanged", event => {
      const changedSession = (event.data as { sessionID: string }).sessionID
      const active = props.sessionID()
      if (active !== undefined && isKernelEventForSession(active, changedSession)) void refresh()
    })
    onCleanup(unsubscribe)
  })
  const tone = (kernel: KernelItem) =>
    kernel.status === "disconnected"
      ? context.theme.text.muted
      : context.theme.text.feedback.success.base
  return (
    <box flexDirection="column">
      <text>Notebook kernels</text>
      <Show
        when={error()}
        fallback={
          <Show
            when={snapshot()?.enabled === false}
            fallback={
              <Show
                when={(snapshot()?.kernels.length ?? 0) > 0}
                fallback={<text fg={context.theme.text.muted}>No kernel connected</text>}
              >
                <For each={(snapshot()?.kernels ?? []).slice(0, 8)}>
                  {kernel => <text fg={tone(kernel)}>{kernelSidebarText(kernel)}</text>}
                </For>
              </Show>
            }
          >
            <text fg={context.theme.text.muted}>Enable warmKernel in plugin options.</text>
          </Show>
        }
      >
        <text fg={context.theme.text.feedback.error.base}>{error()}</text>
      </Show>
    </box>
  )
}

function KernelPanel(props: { panel: PanelInput }) {
  const context = usePlugin()
  const sessionID = () => props.panel.sessionID
  const rpc = context.client.rpc(NotebookRpc)
  const rpcOptions = () => {
    const info = context.data.session.get(sessionID())
    const directory =
      info?.location.directory ??
      context.location?.directory ??
      context.data.location.default().directory
    return { location: { directory } }
  }
  const [snapshot, setSnapshot] = createSignal<KernelSnapshot>()
  const [error, setError] = createSignal("")
  const [draft, setDraft] = createSignal<string>()
  const target = () => draft() ?? snapshot()?.selected
  let generation = 0

  const refresh = async () => {
    const current = ++generation
    const session = sessionID()
    try {
      const next = await rpc.kernel({ sessionID: session, action: "snapshot" }, rpcOptions()) as KernelSnapshot
      if (current === generation && session === sessionID()) {
        setSnapshot(next)
        setError(next.error ?? "")
      }
    } catch (cause) {
      if (current === generation && session === sessionID()) {
        setSnapshot(undefined)
        setDraft(undefined)
        setError(errorText(cause))
      }
    }
  }

  const act = async (
    action: "select" | "discover" | "attach" | "detach" | "start" | "interrupt" | "resume" | "shutdown",
    values: { filePath?: string; connectionFile?: string; serverUrl?: string; kernelId?: string } = {}
  ) => {
    const session = sessionID()
    if (action !== "discover" && snapshot()?.enabled === false) {
      context.ui.toast.show({ message: "Enable warmKernel in plugin options.", variant: "warning" })
      return undefined
    }
    try {
      const next = await rpc.kernel({ sessionID: session, action, ...values }, rpcOptions()) as KernelSnapshot
      if (sessionID() !== session) return undefined
      ++generation
      setSnapshot(next)
      setError(next.error ?? "")
      if (!next.error && ["select", "start", "attach"].includes(action)) setDraft(undefined)
      return next
    } catch (cause) {
      if (sessionID() === session) {
        setSnapshot(undefined)
        setError(errorText(cause))
      }
      return undefined
    }
  }

  onMount(() => {
    const unsubscribe = rpc.events.on("kernelChanged", event => {
      const changedSession = (event.data as { sessionID: string }).sessionID
      if (isKernelEventForSession(sessionID(), changedSession)) void refresh()
    })
    onCleanup(unsubscribe)
  })
  createEffect(() => {
    sessionID()
    setDraft(undefined)
    void refresh()
  })

  const chooseNotebook = async () => {
    const kernels = snapshot()?.kernels ?? []
    if (kernels.length) {
      const choice = await context.ui.dialog.select({
        title: "Choose notebook",
        options: [
          ...kernels.map(kernel => ({ title: sanitizeInline(kernel.filePath), value: kernel.filePath })),
          { title: "Enter another notebook path", value: "" }
        ]
      })
      if (choice === undefined) return
      if (choice) {
        await act("select", { filePath: choice })
        return
      }
    }
    const selected = await context.ui.dialog.prompt({
      title: "Choose notebook",
      placeholder: "path/to/notebook.ipynb"
    })
    if (selected?.trim()) setDraft(selected.trim())
  }

  const discover = async (remote = false) => {
    if (!target()) await chooseNotebook()
    const filePath = target()
    if (!filePath) return
    const serverUrl = remote ? (await context.ui.dialog.prompt({
      title: "Jupyter Server base URL (without token)", placeholder: "http://localhost:8888"
    }))?.trim() : undefined
    if (remote && !serverUrl) return
    const result = await act("discover", serverUrl ? { serverUrl } : {})
    if (!result || result.error) return
    const candidates = result.available ?? []
    if (!candidates.length) {
      setError("No kernel candidates found.")
      return
    }
    const selected = await context.ui.dialog.select({
      title: "Attach discovered kernel",
      options: candidates.map((candidate: KernelCandidate, index: number) => ({
        title: sanitizeInline(candidate.filePath ?? candidate.kernelName ?? candidate.kernelId ?? candidate.connectionFile ?? `Candidate ${index + 1}`),
        value: String(index)
      }))
    })
    if (selected === undefined) return
    const candidate = candidates[Number(selected)]
    if (candidate) {
      await act("attach", {
        filePath,
        ...(candidate.connectionFile ? { connectionFile: candidate.connectionFile } : {}),
        ...(candidate.serverUrl ? { serverUrl: candidate.serverUrl } : {}),
        ...(candidate.kernelId ? { kernelId: candidate.kernelId } : {})
      })
    }
  }

  const current = () => {
    const state = snapshot()
    return visibleKernel(state?.kernels.find(kernel => kernel.filePath === target()), target())
  }

  context.keymap.layer(() => ({
    commands: [
      { id: "ipynb.kernel.refresh", bind: "r", run: refresh },
      { id: "ipynb.kernel.choose", bind: "n", run: chooseNotebook },
      { id: "ipynb.kernel.start", bind: "s", run: () => {
        const filePath = target()
        return filePath ? act("start", { filePath }) : undefined
      } },
      { id: "ipynb.kernel.discover", bind: "d", run: () => discover() },
      { id: "ipynb.kernel.server", bind: "j", run: () => discover(true) },
      { id: "ipynb.kernel.detach", bind: "x", run: () => {
        const filePath = target()
        return filePath ? act("detach", { filePath }) : undefined
      } },
      { id: "ipynb.kernel.interrupt", bind: "i", run: () => {
        const filePath = target()
        return filePath ? act("interrupt", { filePath }) : undefined
      } },
      { id: "ipynb.kernel.resume", bind: "c", run: () => {
        const filePath = target()
        return filePath ? act("resume", { filePath }) : undefined
      } },
      { id: "ipynb.kernel.shutdown", bind: "ctrl+x", run: () => {
        const filePath = target()
        return filePath ? act("shutdown", { filePath }) : undefined
      } },
      { id: "ipynb.kernel.close", bind: "escape", run: props.panel.close }
    ]
  }))

  return (
    <box flexDirection="column" padding={1}>
      <text>Notebook kernels</text>
      <Show when={snapshot()?.enabled === false}><text>Enable warmKernel in plugin options.</text></Show>
      <Show when={current()} fallback={<text>{draft() === undefined ? "No notebook kernel selected" : sanitizeInline(draft()!)}</text>}>
        {kernel => <text>{kernelStatusText(kernel())}</text>}
      </Show>
      <Show when={error()}><text fg={context.theme.text.feedback.error.base}>{error()}</text></Show>
      <text fg={context.theme.text.muted}>r refresh · n choose notebook · s start · d local · j server · x detach · i interrupt · c resume · ctrl+x shutdown</text>
    </box>
  )
}

export default Plugin.define({
  id: "opencode-ipynb.tui",
  setup(context) {
    const rpc = context.client.rpc(NotebookRpc)
    const stopSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: input => {
        const [kernel, setKernel] = createSignal<ReturnType<typeof visibleKernel>>()
        const [error, setError] = createSignal("")
        const [enabled, setEnabled] = createSignal<boolean>()
        const sessionID = () => input.sessionID
        const rpcOptions = () => {
          const session = sessionID()
          const info = session === undefined ? undefined : context.data.session.get(session)
          const directory =
            info?.location.directory ??
            context.location?.directory ??
            context.data.location.default().directory
          return { location: { directory } }
        }
        let generation = 0
        const refresh = async () => {
          const current = ++generation
          const session = sessionID()
          if (!session) {
            setKernel(undefined)
            setEnabled(undefined)
            setError("")
            return
          }
          try {
            const state = await rpc.kernel({ sessionID: session, action: "snapshot" }, rpcOptions()) as KernelSnapshot
            if (current !== generation || session !== sessionID()) return
            setKernel(visibleKernel(
              state.kernels.find(item => item.filePath === state.selected),
              state.selected
            ))
            setEnabled(state.enabled)
            setError(state.error ?? "")
          } catch (cause) {
            if (current !== generation || session !== sessionID()) return
            setKernel(undefined)
            setEnabled(undefined)
            setError(errorText(cause))
          }
        }
        createEffect(() => {
          sessionID()
          void refresh()
        })
        onMount(() => {
          const unsubscribe = rpc.events.on("kernelChanged", event => {
            const changedSession = (event.data as { sessionID: string }).sessionID
            const active = sessionID()
            if (active !== undefined && isKernelEventForSession(active, changedSession)) void refresh()
          })
          onCleanup(unsubscribe)
        })
        return (
          <Show
            when={error()}
            fallback={
              <Show
                when={sessionID() !== undefined && enabled() === false}
                fallback={
                  <Show when={sessionID() ? kernel() : undefined}>
                    {item => <text>{kernelStatusText(item())}</text>}
                  </Show>
                }
              >
                <text fg={context.theme.text.muted}>warmKernel off</text>
              </Show>
            }
          >
            <text fg={context.theme.text.feedback.error.base}>{error()}</text>
          </Show>
        )
      }
    })
    const stopSidebar = context.ui.slot({
      append: "sidebar.content",
      render: input => <KernelSidebar sessionID={() => input.sessionID} />
    })
    const stopPanel = context.ui.slot({
      append: "session.panel",
      render: panel => <Show when={panel.name === panelName}><KernelPanel panel={panel} /></Show>
    })
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "ipynb.kernel.open",
        title: "Notebook kernels",
        group: "Notebook",
        slash: { name: "kernel" },
        palette: true,
        run: () => {
          if (!context.ui.panel.open(panelName)) {
            context.ui.toast.show({ message: "Open a session to manage notebook kernels", variant: "warning" })
          }
        }
      }]
    }))
    return () => {
      stopSlot()
      stopSidebar()
      stopPanel()
    }
  }
})
