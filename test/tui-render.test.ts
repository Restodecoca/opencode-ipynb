import { describe, expect, test } from "bun:test"
import { createComponent, type JSX } from "solid-js"
import { testRender } from "@opentui/solid"
import {
  PluginContextProvider
} from "@opencode/plugin/tui"
import type { Context, PanelInput, SlotMap } from "@opencode/plugin/tui/context"
import tuiPlugin from "../src/tui.js"
import type { KernelCommand, KernelSnapshot } from "../src/rpc.js"

const kernel = {
  filePath: "/project/a.ipynb",
  kind: "managed" as const,
  status: "busy" as const,
  language: "Python",
  languageVersion: "3.12.2",
  kernelSession: "session-123456789"
}

type HarnessOptions = {
  snapshot?: KernelSnapshot
  onKernel?: (input: KernelCommand) => Promise<KernelSnapshot> | KernelSnapshot
  dialogSelect?: (options: { title: string }) => Promise<string | undefined>
  dialogPrompt?: (options: { title: string }) => Promise<string | undefined>
  panelOpen?: (name: string) => boolean
}

type Harness = {
  readonly context: Context
  readonly slots: Map<string, (input: any) => JSX.Element>
  readonly layers: Array<() => {
    commands?: Array<{ id?: string; run: (input?: string) => unknown }>
  }>
  readonly calls: KernelCommand[]
  readonly toasts: Array<{ message: string; variant?: string }>
  readonly cleanup: (() => void) | undefined
}

const createHarness = (options: HarnessOptions = {}): Harness => {
  const snapshot: KernelSnapshot = options.snapshot ?? {
    enabled: true,
    selected: "/project/a.ipynb",
    kernels: [kernel]
  }
  const calls: KernelCommand[] = []
  const toasts: Array<{ message: string; variant?: string }> = []
  const slots = new Map<string, (input: any) => JSX.Element>()
  const layers: Harness["layers"] = []
  const unsubscribe = () => {}
  const rpc = {
    kernel: async (input: KernelCommand) => {
      calls.push(input)
      if (options.onKernel !== undefined) return await options.onKernel(input)
      return snapshot
    },
    events: {
      on: (_event: string, _handler: (event: unknown) => void) => unsubscribe
    }
  }
  const context = {
    options: {},
    location: { directory: "/project" },
    app: { version: "test", channel: "test" },
    renderer: undefined,
    client: { rpc: () => rpc },
    data: {
      session: { get: () => undefined },
      location: { default: () => ({ directory: "/project" }) }
    },
    theme: {
      text: {
        muted: "#888888",
        feedback: {
          success: { base: "#00ff00" },
          error: { base: "#ff0000" }
        }
      }
    },
    keymap: {
      layer: (factory: Harness["layers"][number]) => {
        layers.push(factory)
      }
    },
    ui: {
      slot: (claim: {
        append?: string
        render: (input: any) => JSX.Element
      }) => {
        if (claim.append !== undefined) slots.set(claim.append, claim.render)
        return () => {}
      },
      dialog: {
        select: (dialogOptions: { title: string }) =>
          options.dialogSelect?.(dialogOptions) ?? Promise.resolve(undefined),
        prompt: (dialogOptions: { title: string }) =>
          options.dialogPrompt?.(dialogOptions) ?? Promise.resolve(undefined),
        show: () => {},
        clear: () => {},
        alert: async () => {},
        confirm: async () => undefined,
        set: () => {}
      },
      toast: {
        show: (toast: { message: string; variant?: string }) => {
          toasts.push(toast)
        }
      },
      format: { path: (value: string) => value },
      router: { register: () => () => {}, navigate: () => {}, current: () => ({ type: "home" }) },
      panel: {
        open: (name: string) => options.panelOpen?.(name) ?? false,
        close: () => {},
        current: () => undefined
      },
      tabs: {
        enabled: () => false,
        list: () => [],
        open: () => false,
        focus: () => false,
        move: () => false,
        close: () => false
      },
      model: {
        current: () => undefined,
        variant: { list: () => [], set: () => false }
      }
    },
    attention: { notify: async () => ({ ok: true, notification: false, sound: false }) },
    storage: {
      store: () => [{}, async () => {}],
      memory: () => [{}, () => {}]
    },
    markdown: { registerCodeBlockRenderer: () => () => {} },
    themeMode: "dark"
  } as unknown as Context
  const cleanup = tuiPlugin.setup(context) as (() => void) | undefined
  return { context, slots, layers, calls, toasts, cleanup }
}

const renderSlot = async <Path extends keyof SlotMap>(
  harness: Harness,
  path: Path,
  input: SlotMap[Path],
  size: { width: number; height: number } = { width: 90, height: 16 }
) => {
  const render = harness.slots.get(path)
  if (render === undefined) throw new Error(`missing slot ${path}`)
  const Root = () =>
    createComponent(PluginContextProvider, {
      value: harness.context,
      get children() {
        return render(input)
      }
    })
  const setup = await testRender(Root, size)
  return {
    setup,
    frame: () => setup.captureCharFrame(),
    dispose: async () => {
      await setup.dispose()
      harness.cleanup?.()
    }
  }
}

const findCommand = (harness: Harness, id: string) => {
  for (const factory of harness.layers) {
    const command = factory().commands?.find((candidate) => candidate.id === id)
    if (command !== undefined) return command
  }
  throw new Error(`missing command ${id}`)
}

const panelInput = (name = "opencode-ipynb.kernel"): PanelInput => ({
  name,
  sessionID: "session-a",
  width: 90,
  presentation: "panel",
  focused: true,
  focus: () => {},
  close: () => {},
  toggleFullscreen: () => {}
})

describe("kernel TUI rendering", () => {
  test("renders the selected kernel in the prompt footer", async () => {
    const harness = createHarness()
    const view = await renderSlot(
      harness,
      "prompt.footer.status",
      { sessionID: "session-a", mode: "normal", showDetails: false },
      { width: 90, height: 4 }
    )
    try {
      const frame = await view.setup.waitForFrame((text) =>
        text.includes("a.ipynb · Python 3.12.2 · #session-1234 · managed · busy")
      )
      expect(frame).toContain("a.ipynb · Python 3.12.2 · #session-1234 · managed · busy")
      expect(view.frame()).toContain("a.ipynb")
    } finally {
      await view.dispose()
    }
  })

  test("renders the warmKernel off state and RPC errors in the footer", async () => {
    const off = createHarness({
      snapshot: { enabled: false, kernels: [] }
    })
    const offView = await renderSlot(
      off,
      "prompt.footer.status",
      { sessionID: "session-a", mode: "normal", showDetails: false },
      { width: 60, height: 3 }
    )
    try {
      const frame = await offView.setup.waitForFrame((text) =>
        text.includes("warmKernel off")
      )
      expect(frame).toContain("warmKernel off")
    } finally {
      await offView.dispose()
    }

    const failing = createHarness({
      onKernel: async () => {
        throw new Error("rpc failed")
      }
    })
    const failView = await renderSlot(
      failing,
      "prompt.footer.status",
      { sessionID: "session-b", mode: "normal", showDetails: false },
      { width: 60, height: 3 }
    )
    try {
      const frame = await failView.setup.waitForFrame((text) =>
        text.includes("rpc failed")
      )
      expect(frame).toContain("rpc failed")
    } finally {
      await failView.dispose()
    }
  })

  test("renders the kernel panel with status and key hints", async () => {
    const harness = createHarness()
    const view = await renderSlot(
      harness,
      "session.panel",
      panelInput(),
      { width: 100, height: 14 }
    )
    try {
      const frame = await view.setup.waitForFrame((text) =>
        text.includes("a.ipynb · Python 3.12.2 · #session-1234 · managed · busy")
      )
      expect(frame).toContain("Notebook kernels")
      expect(frame).toContain("a.ipynb · Python 3.12.2 · #session-1234 · managed · busy")
      expect(frame).toContain("r refresh · n choose notebook")
      expect(harness.layers.length).toBeGreaterThan(0)
    } finally {
      await view.dispose()
    }
  })

  test("renders sidebar kernels, empty, disabled, and error states", async () => {
    const harness = createHarness()
    const view = await renderSlot(
      harness,
      "sidebar.content",
      { sessionID: "session-a" },
      { width: 60, height: 8 }
    )
    try {
      const frame = await view.setup.waitForFrame((text) =>
        text.includes("a.ipynb · connected · managed")
      )
      expect(frame).toContain("Notebook kernels")
      expect(frame).toContain("a.ipynb · connected · managed")
    } finally {
      await view.dispose()
    }

    const empty = createHarness({ snapshot: { enabled: true, kernels: [] } })
    const emptyView = await renderSlot(
      empty,
      "sidebar.content",
      { sessionID: "session-a" },
      { width: 60, height: 6 }
    )
    try {
      const frame = await emptyView.setup.waitForFrame((text) =>
        text.includes("No kernel connected")
      )
      expect(frame).toContain("No kernel connected")
    } finally {
      await emptyView.dispose()
    }

    const disabled = createHarness({
      snapshot: { enabled: false, kernels: [] }
    })
    const disabledView = await renderSlot(
      disabled,
      "sidebar.content",
      { sessionID: "session-a" },
      { width: 60, height: 6 }
    )
    try {
      const frame = await disabledView.setup.waitForFrame((text) =>
        text.includes("Enable warmKernel in plugin options.")
      )
      expect(frame).toContain("Enable warmKernel in plugin options.")
    } finally {
      await disabledView.dispose()
    }

    const failing = createHarness({
      onKernel: async () => {
        throw new Error("sidebar failed")
      }
    })
    const failingView = await renderSlot(
      failing,
      "sidebar.content",
      { sessionID: "session-a" },
      { width: 60, height: 6 }
    )
    try {
      const frame = await failingView.setup.waitForFrame((text) =>
        text.includes("sidebar failed")
      )
      expect(frame).toContain("sidebar failed")
    } finally {
      await failingView.dispose()
    }
  })

  test("renders the panel error and warmKernel warning states", async () => {
    const failing = createHarness({
      onKernel: async () => {
        throw new Error("panel failed")
      }
    })
    const failView = await renderSlot(
      failing,
      "session.panel",
      panelInput(),
      { width: 80, height: 10 }
    )
    try {
      const frame = await failView.setup.waitForFrame((text) =>
        text.includes("panel failed")
      )
      expect(frame).toContain("panel failed")
    } finally {
      await failView.dispose()
    }

    const disabled = createHarness({
      snapshot: {
        enabled: false,
        selected: "/project/a.ipynb",
        kernels: []
      }
    })
    const disabledView = await renderSlot(
      disabled,
      "session.panel",
      panelInput(),
      { width: 80, height: 10 }
    )
    try {
      const frame = await disabledView.setup.waitForFrame((text) =>
        text.includes("Enable warmKernel in plugin options.")
      )
      expect(frame).toContain("Enable warmKernel in plugin options.")
      await findCommand(disabled, "ipynb.kernel.start").run()
      expect(disabled.toasts.some((toast) => toast.variant === "warning")).toBe(true)
    } finally {
      await disabledView.dispose()
    }
  })

  test("panel commands drive selection, start, discovery, attach, and lifecycle actions", async () => {
    let state: KernelSnapshot = {
      enabled: true,
      selected: "/project/a.ipynb",
      kernels: [kernel]
    }
    let selectNotebook: string | undefined = "/project/b.ipynb"
    let promptNotebook = "/project/c.ipynb"
    let discoverCandidates: Array<Record<string, string>> = []
    let failShutdown = false
    const harness = createHarness({
      snapshot: state,
      onKernel: async (input) => {
        if (failShutdown && input.action === "shutdown") throw new Error("shutdown failed")
        if (input.action === "discover") {
          state = {
            ...state,
            available: discoverCandidates as never
          }
          return state
        }
        if (input.action === "select") {
          const filePath = input.filePath ?? "/project/a.ipynb"
          state = {
            ...state,
            selected: filePath,
            kernels: [{ ...kernel, filePath, status: "idle" }]
          }
          return state
        }
        if (input.action === "start") {
          const filePath = input.filePath ?? "/project/a.ipynb"
          state = {
            ...state,
            selected: filePath,
            kernels: [{ ...kernel, filePath, status: "idle" }]
          }
          return state
        }
        if (input.action === "attach") {
          const filePath = input.filePath ?? "/project/a.ipynb"
          state = {
            ...state,
            selected: filePath,
            kernels: [
              {
                filePath,
                kind: input.connectionFile ? "attached" : "server",
                status: "idle",
                ...(input.kernelId === undefined ? {} : { kernelId: input.kernelId })
              }
            ]
          }
          return state
        }
        return state
      },
      dialogSelect: async (dialog) => {
        if (dialog.title === "Choose notebook") return selectNotebook
        if (dialog.title === "Attach discovered kernel") return "0"
        return undefined
      },
      dialogPrompt: async (dialog) => {
        if (dialog.title === "Choose notebook") return promptNotebook
        if (dialog.title.startsWith("Jupyter Server")) return "http://localhost:8888"
        return undefined
      }
    })
    const view = await renderSlot(
      harness,
      "session.panel",
      panelInput(),
      { width: 100, height: 16 }
    )
    try {
      await view.setup.waitForFrame((text) => text.includes("a.ipynb"))

      await findCommand(harness, "ipynb.kernel.refresh").run()
      await findCommand(harness, "ipynb.kernel.choose").run()
      expect(harness.calls.some((call) => call.action === "select" && call.filePath === "/project/b.ipynb")).toBe(true)
      await view.setup.waitForFrame((text) => text.includes("b.ipynb"))

      selectNotebook = undefined
      await findCommand(harness, "ipynb.kernel.choose").run()
      selectNotebook = ""
      await findCommand(harness, "ipynb.kernel.choose").run()
      await view.setup.waitForFrame((text) => text.includes("c.ipynb"))

      await findCommand(harness, "ipynb.kernel.start").run()
      expect(harness.calls.some((call) => call.action === "start" && call.filePath === "/project/c.ipynb")).toBe(true)

      discoverCandidates = [{ connectionFile: "/tmp/kernel.json", kernelName: "python3" }]
      await findCommand(harness, "ipynb.kernel.discover").run()
      expect(harness.calls.some((call) => call.action === "attach" && call.connectionFile === "/tmp/kernel.json")).toBe(true)

      discoverCandidates = [
        { serverUrl: "http://localhost:8888", kernelId: "kid", filePath: "/project/b.ipynb" }
      ]
      await findCommand(harness, "ipynb.kernel.server").run()
      expect(harness.calls.some((call) => call.action === "attach" && call.kernelId === "kid")).toBe(true)

      discoverCandidates = []
      await findCommand(harness, "ipynb.kernel.discover").run()
      await view.setup.waitForFrame((text) => text.includes("No kernel candidates found."))

      await findCommand(harness, "ipynb.kernel.interrupt").run()
      await findCommand(harness, "ipynb.kernel.resume").run()
      await findCommand(harness, "ipynb.kernel.detach").run()
      await findCommand(harness, "ipynb.kernel.shutdown").run()
      for (const action of ["interrupt", "resume", "detach", "shutdown"]) {
        expect(harness.calls.some((call) => call.action === action)).toBe(true)
      }

      failShutdown = true
      await findCommand(harness, "ipynb.kernel.shutdown").run()
      await view.setup.waitForFrame((text) => text.includes("shutdown failed"))
    } finally {
      await view.dispose()
    }
  })

  test("hides the footer without a session and opens the kernel panel globally", async () => {
    let panelOpen = false
    const harness = createHarness({
      panelOpen: () => panelOpen
    })
    const view = await renderSlot(
      harness,
      "prompt.footer.status",
      { mode: "normal", showDetails: false },
      { width: 60, height: 3 }
    )
    try {
      await view.setup.flush()
      expect(view.frame()).not.toContain("a.ipynb")
    } finally {
      await view.dispose()
    }

    const openCommand = findCommand(harness, "ipynb.kernel.open")
    await openCommand.run()
    expect(harness.toasts.some((toast) => toast.message.includes("Open a session"))).toBe(true)
    panelOpen = true
    await openCommand.run()
    expect(harness.toasts).toHaveLength(1)
  })
})
