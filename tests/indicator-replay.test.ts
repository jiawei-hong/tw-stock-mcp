import { readFileSync } from 'node:fs'
import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetMarketBarsCache } from '../src/core/market-bars.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { type JsonSchema, validate } from '../src/mcp/schema.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { getTechnicalAnalysisTool } from '../src/tools/get-technical-analysis.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { quoteFields, stubFetch, tdccRecords } from './fixtures.js'
import { extraBars } from './data/indicator-extension.js'

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }))

const { bars } = JSON.parse(readFileSync(new URL('./data/indicators-2330.json', import.meta.url), 'utf8')) as {
  bars: [string, number, number, number, number][]
}
const context = { signal: new AbortController().signal }
const date = '2026-12-15'
const noData = { stat: '很抱歉，沒有符合條件的資料!' }

function twse(url: URL, missingHigh?: string, series = bars) {
  const day = url.searchParams.get('date')!
  if (url.pathname.includes('/TAIEX/')) return noData
  if (url.pathname.endsWith('/STOCK_DAY')) {
    const data = series.filter(([iso]) => iso.replaceAll('-', '').startsWith(day.slice(0, 6))).map(([iso, high, low, close, volume]) =>
      [iso, String(volume), '', '', iso === missingHigh ? '--' : String(high), String(low), String(close), '', ''])
    return data.length ? { stat: 'OK', data } : noData
  }
  if (!url.pathname.endsWith('/MI_INDEX')) throw new Error(url.pathname)
  const session = bars.find(([iso]) => iso.replaceAll('-', '') === day)
  if (!session) return noData
  const [iso, high, low, close, volume] = session
  const data = [['2330', '台積電', String(volume), '1', '', '', iso === missingHigh ? '--' : String(high), String(low), String(close), '', '']]
  return { stat: 'OK', date: day, tables: [{ title: '每日收盤行情', fields: quoteFields.tse, data }] }
}

beforeEach(() => {
  for (const reset of [resetHistoryCache, resetSecurityCache, resetDailyQuotesCache, resetMarketBarsCache]) reset()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T01:00:00Z'))
  stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': (url) => twse(url) })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps the 275-session MACD checkpoint when only MA240 is added', async () => {
  const series = [...extraBars, ...bars].sort(([a], [b]) => a.localeCompare(b))
  expect(series).toHaveLength(275)
  stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': (url) => twse(url, undefined, series) })
  const end = '2026-12-18'
  const macd = { macd: -55.0643, signal: -53.0668, histogram: -1.9975 }
  for (const moving_averages of [undefined, [240]]) {
    const result = await getHistoryTool.run({ symbol: '2330', start: end, end, adjusted: false, indicators: ['macd'], moving_averages }, context)
    expect(result.bars).toMatchObject([{ indicators: { macd } }])
  }
  const result = await getTechnicalAnalysisTool.run({ symbol: '2330', date: end, adjusted: false }, context)
  expect(result.daily).toMatchObject({ macd, rsi: 46.9, kd: { k: 43.01, d: 28.3 }, volume: { latest: 54_350_348, obv_change_20d: 38_319_292 } })
})

it('seeds daily KD, Wilder RSI and MACD on the right sessions in get_history', async () => {
  const result = await getHistoryTool.run({
    symbol: '2330', start: '2026-02-24', end: date, adjusted: false, interval: 'day',
    indicators: ['kd', 'macd', 'rsi'], moving_averages: [5, 10, 20, 60, 120, 240],
  }, context)
  const series = result.bars as Record<string, unknown>[]
  expect(series).toHaveLength(200)
  expect(series[7]).toMatchObject({ indicators: { kd: { k: null, d: null } } })
  expect(series[8]).toMatchObject({ date: '2026-03-09', indicators: { kd: { k: 38.56, d: 46.19 } } })
  expect(series[13]).toMatchObject({ indicators: { rsi: null } })
  expect(series[14]).toMatchObject({ date: '2026-03-17', indicators: { rsi: 41.74 } })
  expect(series[24]).toMatchObject({ indicators: { macd: { macd: null, signal: null, histogram: null } } })
  expect(series[25]).toMatchObject({ date: '2026-04-01', indicators: { macd: { macd: -42.1239, signal: null, histogram: null } } })
  expect(series[32]).toMatchObject({ indicators: { macd: { signal: null, histogram: null } } })
  expect(series[33]).toMatchObject({ date: '2026-04-15', indicators: { macd: { macd: 29.0889, signal: -11.3778, histogram: 40.4667 } } })
  expect(series.at(-1)).toMatchObject({
    date, moving_averages: { ma5: 2058, ma10: 2144.5, ma20: 2150.75, ma60: 2322.0833, ma120: 2359.5833, ma240: null },
    indicators: { rsi: 35.58, kd: { k: 11.14, d: 22.55 }, macd: { macd: -62.0495, signal: -46.5866, histogram: -15.4629 } },
  })
})

it('reproduces the daily and weekly analysis and counts volume in shares', async () => {
  const result = await getTechnicalAnalysisTool.run({ symbol: '2330', date, adjusted: false }, context)
  expect(result).toMatchObject({
    date, adjusted: false, close: 2000,
    daily: {
      alignment: 'bearish', rsi: 35.58,
      kd: { k: 11.14, d: 22.55, last_cross: { type: 'death', date: '2026-12-07', bars_ago: 6, level: 64.78 } },
      macd: { macd: -62.0495, signal: -46.5866, histogram: -15.4629, last_cross: { type: 'death', date: '2026-12-10', bars_ago: 3, level: -39.331 } },
      volume: { latest: 36_160_506, ratio_5d: 1.09, average_20d: 44_034_797, obv_change_20d: -185_176_939, obv_change_20d_percent: -21.03 },
      levels: [
        { days: 20, high: 2350, high_date: '2026-12-02', low: 1970, low_date: '2026-11-23' },
        { days: 60, high: 2590, high_date: '2026-10-06', low: 1970, low_date: '2026-11-23' },
      ],
    },
    weekly: {
      week_start: '2026-12-14', trading_days: 2, rsi: 41.15,
      kd: { k: 19.43, d: 28.09 }, macd: { macd: -36.5545, signal: 23.0656, histogram: -59.6201 },
    },
  })
  expect(validate(getTechnicalAnalysisTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
})

it('uses 55 closes for the screen RSI even alongside a longer MA filter', async () => {
  const result = await screenStocksTool.run({ market: 'tse', date, signals: ['ma_bearish'], sort_by: 'rsi14' }, context)
  expect(result).toMatchObject({ date, matched: 1, results: [{
    code: '2330', price: 2000, volume: 36_160_506, volume_ratio: 1.09, rsi14: 35.48,
    return_5d: -6.1, return_20d: -7.83, ma5_gap: -2.82, ma20_gap: -7.01, ma60_gap: -13.87, ma240_gap: null,
    from_20d_high: -14.89, from_20d_low: 1.52,
  }] })
})

it('withholds a KD cross and high-based ranking when the exchange omits the high', async () => {
  const day = '2026-12-07'
  stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': (url) => twse(url, day) })
  const result = await getTechnicalAnalysisTool.run({ symbol: '2330', date: day, adjusted: false }, context)
  expect(result.daily).toMatchObject({ kd: { k: null, d: null, last_cross: null }, rsi: 42.19, levels: [] })
  expect(result.notes).toContainEqual(expect.stringContaining(day))

  const options = { date: day, market: 'tse' as const }
  const kd = await screenStocksTool.run({ ...options, signals: ['kd_death_cross'], sort_by: 'price' }, context)
  expect(kd.matched).toBe(0)
  expect(kd.notes).toContainEqual(expect.stringContaining('KD'))
  const highs = await screenStocksTool.run({ ...options, sort_by: 'from_20d_high' }, context)
  expect(highs.matched).toBe(0)
  expect(highs.notes).toContainEqual(expect.stringContaining('from_20d_high'))
  const lows = await screenStocksTool.run({ ...options, sort_by: 'from_20d_low' }, context)
  expect(lows.matched).toBe(1)
})

it.each([
  ['kd_golden_cross', '2026-11-25'],
  ['macd_golden_cross', '2026-11-27'],
  ['kd_death_cross', '2026-12-07'],
  ['macd_death_cross', '2026-12-10'],
] as const)('screens for %s on %s only on the crossing day', async (signal, day) => {
  const screen = (date: string) => screenStocksTool.run({ market: 'tse', date, signals: [signal], sort_by: 'price' }, context)
  expect(await screen(day)).toMatchObject({ matched: 1, results: [{ code: '2330' }] })
  const next = bars[bars.findIndex(([iso]) => iso === day) + 1][0]
  expect(await screen(next)).toMatchObject({ matched: 0 })
})

it('explains why 6488 has two different five-day volume ratios on 2026-12-15', async () => {
  const rows = [
    ['08', '541', '7,208', '7,207,660'], ['09', '530', '4,837', '4,837,036'],
    ['10', '549', '4,451', '4,451,083'], ['11', '505', '4,909', '4,908,778'],
    ['14', '491', '6,342', '6,552,104'], ['15', '473', '6,377', '6,377,146'],
  ]
  stubFetch({
    'openapi.tdcc.com.tw': () => tdccRecords,
    'www.twse.com.tw': () => noData,
    'www.tpex.org.tw': (url) => {
      const day = url.searchParams.get('date')!
      if (url.pathname.endsWith('/tradingStock')) {
        const data = day.startsWith('2026/12/') ? rows.map(([dd, close, lots]) => [`115/12/${dd}`, lots, '', '', '', '', close, '', '']) : []
        return { stat: 'ok', code: '6488', tables: [{ data }] }
      }
      const data = rows.filter(([dd]) => day === '2026/12/' + dd).map(([, close, , volume]) =>
        ['6488', '環球晶', close, '', '', '', '', '', volume, '', '1'])
      return { stat: 'ok', date: day.replaceAll('/', ''), tables: [{ fields: quoteFields.otc, data }] }
    },
  })
  const analysis = await getTechnicalAnalysisTool.run({ symbol: '6488', date, adjusted: false }, context)
  expect(analysis.daily).toMatchObject({ volume: { latest: 6_377_000, ratio_5d: 1.15 } })
  expect(analysis.notes).toContainEqual(expect.stringContaining('excludes block trades'))
  const screen = await screenStocksTool.run({ market: 'otc', date, sort_by: 'volume_ratio' }, context)
  expect(screen.results).toMatchObject([{ code: '6488', volume: 6_377_146, volume_ratio: 1.14 }])
  expect(screen.notes).toContainEqual(expect.stringContaining('includes block trades'))
})

it('converts the 100-unit lots of TPEx foreign-currency ETFs separately from turnover', async () => {
  const row = ['115/12/14', '250', '229', '9.15', '9.15', '9.15', '9.15', '-0.02', '2']
  stubFetch({
    'openapi.tdcc.com.tw': () => [...tdccRecords, { 證券代號: '00687C', 證券名稱: '國泰20年美債+櫃U', 市場別: '上櫃', 證券狀態: '正常' }],
    'www.tpex.org.tw': (url) => ({
      stat: 'ok', code: '00687C', tables: [{ data: url.searchParams.get('date') === '2026/12/01' ? [row] : [] }],
    }),
  })
  const result = await getHistoryTool.run({ symbol: '00687C', start: '2026-12-14', end: '2026-12-14' }, context)
  expect(result.bars).toMatchObject([{ volume: 25_000, turnover: 229_000 }])
  expect(result.notes).toContainEqual(expect.stringContaining('100 units'))
  expect(result.notes).toContainEqual(expect.stringContaining('foreign currency'))
})
