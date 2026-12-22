import solidPlugin from "@opentui/solid/bun-plugin"

const result = await Bun.build({
  entrypoints: ["src/tui.tsx"],
  target: "bun",
  outdir: "dist",
  plugins: [solidPlugin],
  external: [
    "effect",
    "@opencode/plugin",
    "@opencode/plugin/tui",
    "@opencode/plugin/rpc",
    "@opentui/solid",
    "@opentui/core",
    "solid-js"
  ]
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
