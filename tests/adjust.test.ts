import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adjustForDividends, adjustmentsBetween, cumulativeFactor } from '../src/core/adjust.js'
import { CACHE_DIR_ENV, resetDiskCache } from '../src/core/disk-cache.js'
import { type ExDividend, loadExDividendYears, resetDividendsCache } from '../src/core/dividends.js'
import type { DailyBar } from '../src/core/history.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { stubFetch, tdccRecords } from './fixtures.js'

const exDay = (date: string, closeBefore: number, reference: number, type: ExDividend['type'] = 'ex_dividend'): ExDividend => ({
  date, type, cash_dividend: closeBefore - reference, stock_dividend_per_thousand_shares: 0,
  price_adjustment: closeBefore - reference, close_before: closeBefore, reference_price: reference,
})
const bar = (date: string, close: number, change: number | null = null): DailyBar => ({
  date, open: close - 1, high: close + 1, low: close - 2, close, change, volume: 1000, turnover: close * 1000, trades: 10,
})

describe('dividend adjustment', () => {
  it('keeps the ex-days after the first date up to the last, oldest first, one per day', () => {
    const events = [exDay('2026-09-16', 2385, 2377.99), exDay('2026-06-11', 2255, 2248.99), exDay('2026-06-11', 2255, 2248.99), exDay('2026-03-17', 1845, 1838.99)]
    expect(adjustmentsBetween(events, '2026-03-17', '2026-09-16').map((entry) => entry.date)).toEqual(['2026-06-11', '2026-09-16'])
    expect(adjustmentsBetween([{ ...exDay('2026-06-11', 2255, 2248.99), reference_price: null }], '2026-01-01', '2026-12-31')).toEqual([])
    expect(cumulativeFactor(adjustmentsBetween(events, '2026-01-01', '2026-12-31'))).toBeCloseTo((2377.99 / 2385) * (2248.99 / 2255) * (1838.99 / 1845), 12)
  })

  it('multiplies every earlier price by the factors after it and recomputes changes', () => {
    const bars = [bar('2026-06-09', 2250, -5), bar('2026-06-10', 2255, 5), bar('2026-06-11', 2260, null), bar('2026-06-12', 2265, 5)]
    const { bars: adjusted, adjustments } = adjustForDividends(bars, [exDay('2026-06-11', 2255, 2248.99), exDay('2026-01-05', 100, 99)])
    const factor = 2248.99 / 2255
    expect(adjustments).toEqual([{ date: '2026-06-11', type: 'ex_dividend', cash_dividend: 2255 - 2248.99, stock_dividend_per_thousand_shares: 0, factor }])
    expect(adjusted.map((entry) => entry.close)).toEqual([Math.round(2250 * factor * 100) / 100, 2248.99, 2260, 2265])
    expect(adjusted[0]).toMatchObject({ open: Math.round(2249 * factor * 100) / 100, high: Math.round(2251 * factor * 100) / 100, change: Math.round(-5 * factor * 100) / 100, volume: 1000 })
    // On the ex-day the change is from the reference price, as the exchange publishes it.
    expect(adjusted.map((entry) => entry.change).slice(1)).toEqual([Math.round((2248.99 - 2250 * factor) * 100) / 100, 11.01, 5])
    // Nothing to apply: the bars come back as they were.
    expect(adjustForDividends(bars, []).bars).toEqual(bars)
  })
})

describe('loadExDividendYears', () => {
  beforeEach(() => {
    resetDividendsCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const twseTable = (rows: string[][]) => ({ stat: 'OK', fields: ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息'], data: rows })

  it('asks one calendar year at a time, never before TWSE\'s first day, and keeps only ended years on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tw-stock-mcp-ex-'))
    process.env[CACHE_DIR_ENV] = dir
    resetDiskCache()
    try {
      const { calls } = stubFetch({
        'www.twse.com.tw': (url) =>
          url.searchParams.get('startDate')!.startsWith('2025')
            ? twseTable([['114年07月17日', '2330', '台積電', '1,000.00', '995.00', '5.0', '息']])
            : twseTable([['115年06月11日', '2330', '台積電', '2,255.00', '2,248.99', '6.000035', '息']]),
      })
      const ranges = () => calls.map((url) => `${url.searchParams.get('startDate')}-${url.searchParams.get('endDate')}`).sort()
      const table = await loadExDividendYears('tse', '2025-06-01', '2026-11-13')
      expect(table.get('2330')?.map((entry) => entry.date)).toEqual(['2025-07-17', '2026-06-11'])
      expect(ranges()).toEqual(['20250101-20251231', '20260101-20261115'])
      expect((await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())).toHaveLength(1)

      calls.length = 0
      resetDividendsCache()
      resetDiskCache()
      await loadExDividendYears('tse', '2025-06-01', '2026-11-13')
      expect(ranges()).toEqual(['20260101-20261115'])

      calls.length = 0
      await loadExDividendYears('tse', '2002-03-01', '2003-08-01')
      expect(ranges()).toEqual(['20030505-20031231'])
    } finally {
      delete process.env[CACHE_DIR_ENV]
      resetDiskCache()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('get_history adjusted', () => {
  const context = { signal: new AbortController().signal }
  const roc = (iso: string) => `${Number(iso.slice(0, 4)) - 1911}/${iso.slice(5, 7)}/${iso.slice(8)}`
  const weekdays = (month: string) => {
    const days: string[] = []
    for (const cursor = new Date(`${month}-01T00:00:00Z`); cursor.toISOString().startsWith(month); cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      if (cursor.getUTCDay() % 6 !== 0) days.push(cursor.toISOString().slice(0, 10))
    }
    return days
  }
  // Each month's closes run 1000, 1001, ...; 2026-11-04 closes at 1002.
  const stockDay = (url: URL) => {
    const date = url.searchParams.get('date')!
    const month = `${date.slice(0, 4)}-${date.slice(4, 6)}`
    const rows = weekdays(month).filter((day) => day <= '2026-11-13').map((day, index) => [
      roc(day), '1,000', '1,000,000', `${1000 + index}.00`, `${1000 + index}.00`, `${1000 + index}.00`, `${1000 + index}.00`, '+1.00', '10', '',
    ])
    return { stat: 'OK', data: rows }
  }
  const exTable = (rows: string[][]) => ({ stat: 'OK', fields: ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息'], data: rows })
  const routes = (ex: (url: URL) => unknown) => ({
    'openapi.tdcc.com.tw': () => tdccRecords,
    'www.twse.com.tw': (url: URL) => (url.pathname.endsWith('/TWT49U') ? ex(url) : stockDay(url)),
  })

  beforeEach(() => {
    resetHistoryCache()
    resetSecurityCache()
    resetDividendsCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('adjusts prices before each ex-day, so the summary is a total return', async () => {
    stubFetch(routes(() => exTable([['115年11月05日', '2330', '台積電', '1,002.00', '992.00', '10.0', '息']])))
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', adjusted: true }, context)
    const factor = 992 / 1002
    const bars = result.bars as { date: string; close: number; change: number }[]
    expect(bars.slice(0, 4).map((entry) => [entry.date, entry.close])).toEqual([
      ['2026-11-02', Math.round(1000 * factor * 100) / 100],
      ['2026-11-03', Math.round(1001 * factor * 100) / 100],
      ['2026-11-04', 992],
      ['2026-11-05', 1003],
    ])
    expect(bars[3].change).toBe(11)
    // The reference close (2026-10-30, the 22nd October weekday: 1021) is adjusted too.
    const reference = Math.round(1021 * factor * 100) / 100
    expect(result.summary).toMatchObject({ reference_close: reference, last_close: 1009, change_percent: Math.round((1009 / reference - 1) * 10_000) / 100 })
    expect(result).toMatchObject({ adjusted: true, adjustments: [{ date: '2026-11-05', factor }] })
    expect(result.notes).toEqual(['Dividend-adjusted for 1 ex-day (2026-11-05); prices from 2026-11-05 on are as traded.'])
  })

  it('says when there is nothing to adjust, and returns traded prices when the table is down', async () => {
    stubFetch(routes(() => ({ stat: '很抱歉，沒有符合條件的資料!' })))
    const none = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', adjusted: true }, context)
    expect(none).toMatchObject({ adjusted: true, adjustments: [], notes: ['No ex-dividend or ex-rights days in the loaded period, so the prices need no adjustment.'] })
    expect((none.bars as { close: number }[])[0].close).toBe(1000)

    resetDividendsCache()
    stubFetch(routes(() => new Response('down', { status: 404 })))
    const down = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', adjusted: true }, context)
    expect(down).toMatchObject({ adjusted: false, adjustments: [] })
    expect((down.notes as string[])[0]).toMatch(/^Prices are as traded, not dividend-adjusted: the ex-dividend table is unavailable \(.*HTTP 404/)
    expect((down.bars as { close: number }[])[0].close).toBe(1000)
  })

  it('leaves the fields out unless asked', async () => {
    stubFetch(routes(() => exTable([])))
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02' }, context)
    expect(result).not.toHaveProperty('adjusted')
    expect(result).not.toHaveProperty('adjustments')
  })
})
