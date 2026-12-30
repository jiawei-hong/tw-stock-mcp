import { loadExDividendYears } from '../../src/core/dividends.js'
import { loadBars } from '../../src/core/history.js'
import { type Market, taipeiToday } from '../../src/core/market.js'
import { withClient } from './support.js'

// What src/core/adjust.ts relies on: an ex-dividend table answers a calendar year
// at a time, and its close before each ex-day is the previous trading day's close
// in the daily history, whose change that day is not published (TWSE "X").

const today = taipeiToday()
const lastYear = String(Number(today.slice(0, 4)) - 1)

describe.each([
  ['tse', '2330'],
  ['tse', '0056'],
  ['otc', '6488'],
  ['otc', '00679B'],
] as [Market, string][])('%s %s ex-days', (market, code) => {
  test(`the ${lastYear} table's close_before matches the daily history`, () => withClient(async (signal) => {
    const table = await loadExDividendYears(market, `${lastYear}-01-01`, `${lastYear}-12-31`, signal)
    const days = (table.get(code) ?? []).filter((event) => event.close_before && event.reference_price)
    expect(days.length, `${code} ex-days in ${lastYear}`).toBeGreaterThan(0)
    for (const event of days) {
      const month = event.date.slice(0, 7)
      const previous = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7)
      const bars = await loadBars(code, market, [previous, month], signal)
      const index = bars.findIndex((bar) => bar.date === event.date)
      expect(index, `${event.date} is a trading day for ${code}`).toBeGreaterThan(0)
      expect(bars[index - 1].close, `close before ${event.date}`).toBe(event.close_before)
      expect(event.reference_price!).toBeLessThan(event.close_before!)
    }
  }))
})
