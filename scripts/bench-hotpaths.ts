import { expandMarkdownAttachments } from "../src/format/attachments/index.js"
import { rewriteNotebookTextDetailed, DEFAULT_NOTEBOOK_FORMAT } from "../src/utils/json.js"

const ms = (started: bigint): number => Number(Bun.nanoseconds() - started) / 1e6

const moveCells = (count: number): number => {
  const cells = Array.from({ length: count }, (_, index) => ({
    cell_type: "code",
    execution_count: null,
    metadata: { id: index },
    outputs: [],
    source: [`s${index}`]
  }))
  const text = JSON.stringify(
    { cells, metadata: {}, nbformat: 4, nbformat_minor: 4 },
    null,
    1
  )
  const notebook = JSON.parse(text) as { cells: unknown[] }
  notebook.cells.push(notebook.cells.shift())
  const started = Bun.nanoseconds()
  const result = rewriteNotebookTextDetailed(text, notebook, DEFAULT_NOTEBOOK_FORMAT)
  if (result.mode !== "patched") throw new Error(`move fell back: ${result.reason}`)
  return ms(started)
}

const attachmentCase = (
  label: string,
  source: string,
  expectedCalls: number | "at-least-one"
): void => {
  let calls = 0
  const started = Bun.nanoseconds()
  const rendered = expandMarkdownAttachments(source, (name) => {
    calls += 1
    return `resolved:${name}`
  })
  const elapsed = ms(started)
  if (expectedCalls === "at-least-one") {
    if (calls < 1 || !rendered.includes("resolved:")) {
      throw new Error(`${label}: expected at least one expansion, got ${calls}`)
    }
  } else if (calls !== expectedCalls) {
    throw new Error(`${label}: expected ${expectedCalls} calls, got ${calls}`)
  }
  console.log(`  ${label}: ${elapsed.toFixed(1)}ms (calls=${calls})`)
  if (elapsed > 5_000) throw new Error(`${label}: ${elapsed.toFixed(0)}ms exceeds 5s`)
}

const main = (): void => {
  const move20k = moveCells(20_000)
  const move50k = moveCells(50_000)
  console.log(`json-patch move 20k: ${move20k.toFixed(0)}ms; 50k: ${move50k.toFixed(0)}ms`)
  if (move20k > 2_000 || move50k > 3_000) {
    throw new Error(`json-patch move exceeded budget: ${move20k.toFixed(0)}/${move50k.toFixed(0)}ms`)
  }

  const normal = Array.from(
    { length: 1_000 },
    (_, index) => `![p${index}](attachment:p${index}.png)`
  ).join("\n")
  attachmentCase("attachments 1k images", normal, 1_000)
  attachmentCase("attachments 1MB overlap", "[".repeat(300_000) + "](x)".repeat(100_000) + ")".repeat(300_000), 0)
  attachmentCase("attachments 1MB code spans", "`![a](a)` ".repeat(100_000), 0)
  attachmentCase("attachments 1MB unclosed images", "![".repeat(500_000), 0)
  attachmentCase("attachments 1MB unclosed tags", "<a".repeat(500_000), 0)
  attachmentCase(
    "attachments 280KB cell",
    "`a` ".repeat(129).trimEnd() + "\n\n" + `${"a".repeat(280_000)} ![z](attachment:z.png)`,
    "at-least-one"
  )
}

main()
