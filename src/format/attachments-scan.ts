import { spendScan, type ScanBudget } from "./attachments-limits.js"

export const findTagEnd = (
  raw: string,
  start: number,
  limit: number = raw.length,
  budget?: ScanBudget
): number => {
  if (!spendScan(budget, limit - start)) return -1
  let quote: string | undefined
  for (let index = start; index < limit; index += 1) {
    const char = raw[index]
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === ">") return index + 1
  }
  return -1
}
