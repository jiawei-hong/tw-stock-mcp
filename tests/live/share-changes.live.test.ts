import { loadBars, previousMonth } from '../../src/core/history.js'
import { type Market, taipeiToday } from '../../src/core/market.js'
import { loadShareChanges, parseShareChanges, SHARE_CHANGE_TABLES, tableUrl } from '../../src/core/share-changes.js'
import { getJson, withClient } from './support.js'

// What src/core/share-changes.ts relies on: six exchange tables answer a many-year
// window in one request with the columns the parser reads, their close before the
// halt is the last close in the daily history, and the change published on the
// resume day, if any, is already measured from the new reference price.

const today = taipeiToday()
const tenYearsAgo = `${Number(today.slice(0, 4)) - 10}-01-01`

describe.each(SHARE_CHANGE_TABLES.map((table) => [table.path, table] as const))('%s', (path, table) => {
  test('answers ten years in one request and parses', async () => {
    const parsed = parseShareChanges(await getJson(tableUrl(table, { start: tenYearsAgo, end: today })), table)
    // TPEx has never listed a split.
    if (path !== 'etfSplitRslt') expect(parsed.size, `codes in ${path}`).toBeGreaterThan(0)
  })
})

describe.each([
  ['tse', '0050', '2025-06-18', 'split'],
  ['tse', '00676R', '2025-02-19', 'reverse_split'],
  ['tse', '3714', '2026-11-16', 'capital_reduction'],
  ['otc', '8932', '2026-03-09', 'par_value_change'],
  ['otc', '4534', '2026-11-16', 'capital_reduction'],
] as [Market, string, string, string][])('%s %s on %s', (market, code, date, type) => {
  test(`the ${type} matches the daily history`, () => withClient(async (signal) => {
    const change = (await loadShareChanges(market, date, signal)).get(code)?.find((entry) => entry.date === date)
    expect(change, `${code} in the ${market} tables`).toMatchObject({ type })
    const month = date.slice(0, 7)
    const bars = await loadBars(code, market, [previousMonth(month), month], signal)
    const index = bars.findIndex((bar) => bar.date === date)
    expect(index, `${date} is a trading day for ${code}`).toBeGreaterThan(0)
    expect(bars[index - 1].close, 'close before the halt').toBe(change!.close_before)
    // TWSE publishes no change for a stock's resume day (ETFs and TPEx do).
    const published = bars[index].change
    if (published === null) return
    // Within a tick: the change is quoted from the reference rounded to a price step.
    const implied = bars[index].close - published
    expect(Math.abs(implied / change!.reference_price - 1), `change on ${date} is from the new reference`).toBeLessThan(0.01)
  }))
})
