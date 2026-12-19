import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetDividendsCache } from '../src/core/dividends.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetMarketBarsCache } from '../src/core/market-bars.js'
import { getMarketBreadthTool } from '../src/tools/get-market-breadth.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { transferCloses } from './data/transfer-closes.js'
import { quoteFields, stubFetch } from './fixtures.js'

const sessions = new Map(transferCloses.map(([date, ymc, sunplus, shinHsiung]) => [date, [
  { code: '6423', price: ymc, listed: date < '20260122' },
  { code: '5236', price: sunplus, listed: date >= '20260716' },
  { code: '8908', price: shinHsiung, listed: date >= '20261016' },
]]))

function report(url: URL) {
  const date = url.searchParams.get('date')!.replaceAll('/', '')
  const session = sessions.get(date)
  const listed = url.pathname.endsWith('/MI_INDEX')
  if (!session && listed) return { stat: '很抱歉，沒有符合條件的資料!' }
  const rows = (session ?? []).filter((stock) => stock.listed === listed)
  if (listed && rows.length === 0) rows.push({ code: '0000', price: 1, listed })
  const data = rows.map(({ code, price }) => listed
    ? [code, code, '', '', '', '', '', '', String(price), '', '']
    : [code, code, String(price), '', '', '', '', '', '', '', ''])
  return { stat: 'OK', date, tables: [{ fields: listed ? quoteFields.tse : quoteFields.otc, title: listed ? '每日收盤行情' : '上櫃股票行情', data }] }
}

const context = { signal: new AbortController().signal }
const input = { date: '2026-12-17', sort_by: 'ma240_gap' as const }

beforeEach(() => {
  resetDailyQuotesCache()
  resetDividendsCache()
  resetHistoryCache()
  resetMarketBarsCache()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T01:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('reproduces the three additional MA240 matches from the 2026-12-17 full-market screen', async () => {
  stubFetch({ 'www.twse.com.tw': report, 'www.tpex.org.tw': report })
  const result = await screenStocksTool.run(input, context)
  const notes = [expect.stringContaining('250 trading days of quotes, 2025-12-05 to 2026-12-17')]
  expect(result).toMatchObject({
    date: '2026-12-17', matched: 3, notes,
    results: [
      { code: '6423', market: 'otc', price: 108, ma240_gap: 25.31, volume: null, volume_ratio: null },
      { code: '8908', market: 'tse', price: 38.5, ma240_gap: -5.57, volume: null, volume_ratio: null },
      { code: '5236', market: 'tse', price: 108.5, ma240_gap: -20.53, volume: null, volume_ratio: null },
    ],
  })
  for (const market of ['tse', 'otc'] as const) {
    expect(await screenStocksTool.run({ ...input, market }, context)).toMatchObject({ matched: 0, results: [], notes })
    expect(await screenStocksTool.run({ ...input, market, min_rs_rank_20d: 0 }, context)).toMatchObject({ matched: 0, results: [] })
  }
})

it('counts the transfer sample once per security with the correct history for each market', async () => {
  const route = (url: URL) => {
    if (url.pathname.endsWith('/exDailyQ') || url.pathname.endsWith('/inx')) return { stat: 'ok', tables: [{ data: [] }] }
    if (url.pathname.endsWith('/TWT49U') || url.pathname.includes('/TAIEX/')) return { stat: '很抱歉，沒有符合條件的資料!' }
    return report(url)
  }
  stubFetch({ 'www.twse.com.tw': route, 'www.tpex.org.tw': route })
  const options = { date: input.date, days: 1, include_240d: true }
  for (const [market, stocks, ma20, ma60, ma240, ratio] of [
    [undefined, 3, 66.7, 33.3, 33.3, 1.14],
    ['tse', 2, 50, 0, null, 1],
    ['otc', 1, 100, 100, null, 1.5],
  ] as const) {
    const result = await getMarketBreadthTool.run({ ...options, market }, context)
    expect(result.series).toMatchObject([{
      date: input.date, index_close: null, stocks, advancers: stocks, decliners: 0, unchanged: 0,
      above_ma20_percent: ma20, above_ma60_percent: ma60, above_ma240_percent: ma240,
      new_highs_60: 0, new_lows_60: 0, new_highs_240: 0, new_lows_240: 0, ad_line: stocks, adr_10: ratio,
    }])
  }
  const result = await getMarketBreadthTool.run({ date: input.date, days: 10 }, context)
  const series = result.series as { ad_line: number; adr_10: number }[]
  expect(series.map((day) => day.ad_line)).toEqual([-3, -4, -3, -2, -1, -2, -1, 0, -1, 2])
  expect(series.map((day) => day.adr_10)).toEqual([1.33, 1.15, 1, 1.33, 1.15, 0.93, 0.81, 0.93, 1, 1.14])
})

it.each(['www.twse.com.tw', 'www.tpex.org.tw'])('rejects an older wrong-day report from %s even when spare days can fill the window', async (host) => {
  let wrongDay = true
  const route = (url: URL) => {
    const result = report(url)
    if (wrongDay && url.hostname === host && result.date === '20260716') return { ...result, date: '20260715' }
    return result
  }
  stubFetch({ 'www.twse.com.tw': route, 'www.tpex.org.tw': route })
  await expect(screenStocksTool.run(input, context)).rejects.toThrow(/2026-07-16.*2026-07-15/)
  wrongDay = false
  expect(await screenStocksTool.run(input, context)).toMatchObject({ matched: 3, results: [
    { ma240_gap: 25.31 }, { ma240_gap: -5.57 }, { ma240_gap: -20.53 },
  ] })
})

it.each(['columns', 'tables'])('refuses to bridge a transfer across a TPEx report with missing %s', async (missing) => {
  stubFetch({
    'www.twse.com.tw': report,
    'www.tpex.org.tw': (url) => {
      const result = report(url)
      if (result.date === '20260715') {
        if (missing === 'tables') return { stat: 'ok', date: result.date }
        return { ...result, tables: [{ ...result.tables[0], fields: undefined }] }
      }
      return result
    },
  })
  await expect(screenStocksTool.run(input, context)).rejects.toThrow(/TPEx daily quotes columns|Invalid market data tables/)
})

it.each(['20260716', '20261217'])('does not count 5236 twice when both exchanges report it on %s', async (date) => {
  stubFetch({
    'www.twse.com.tw': report,
    'www.tpex.org.tw': (url) => {
      const result = report(url)
      if (result.date === date) {
        result.tables[0].data.push(['5236', '凌陽創新', '111', '', '', '', '', '', '', '', ''])
      }
      return result
    },
  })
  await expect(screenStocksTool.run(input, context)).rejects.toThrow(/5236.*both exchanges/)
})
