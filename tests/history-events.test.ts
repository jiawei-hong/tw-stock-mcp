import { resetDividendsCache } from '../src/core/dividends.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { exDays, monthlyRows, split0050 } from './data/history-events.js'
import { shareTable, splitTable, stubFetch, tdccRecords } from './fixtures.js'

const context = { signal: new AbortController().signal }
const directory = [
  ...tdccRecords,
  { 證券代號: '2801', 證券名稱: '彰銀', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '3226', 證券名稱: '龍鋒', 市場別: '上櫃', 證券狀態: '正常' },
  { 證券代號: '6423', 證券名稱: '億而得', 市場別: '上櫃', 證券狀態: '正常' },
]

function requested(url: URL, date: string) {
  const start = url.searchParams.get('startDate')
  const end = url.searchParams.get('endDate')
  return start !== null && end !== null && start <= date && date <= end
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T01:00:00Z'))
  resetDividendsCache()
  resetHistoryCache()
  resetSecurityCache()
  stubFetch({
    'openapi.tdcc.com.tw': () => directory,
    'www.twse.com.tw': (url) => {
      if (url.pathname.endsWith('/TWT49U')) {
        const data = Object.entries(exDays.rows).filter(([day]) => requested(url, day)).map(([, row]) => row)
        return { stat: 'OK', fields: exDays.fields, data }
      }
      const date = url.searchParams.get('date')
      if (url.searchParams.get('stockNo') === '6423') {
        return { stat: 'OK', title: '115年01月 6423 億而得-創 各日成交資訊', data: date === '20260101' ? [['115/01/21', '', '', '', '', '', '85.90', '', '']] : [] }
      }
      const data = monthlyRows[`${url.searchParams.get('stockNo')}:${date}`]
      return data ? { stat: 'OK', date, data } : { stat: '很抱歉，沒有符合條件的資料!' }
    },
    'www.tpex.org.tw': (url) => {
      const date = url.searchParams.get('date')!.replaceAll('/', '')
      const data = monthlyRows[`${url.searchParams.get('code')}:${date}`] ?? []
      if (url.searchParams.get('code') === '6423') return { stat: 'ok', code: '6423', name: '億而得', date, tables: [{ data }] }
      return { stat: 'ok', date, tables: [{ data }] }
    },
  }, (url) => {
    if (shareTable(url) === 'TWTCAU' && requested(url, '20250618')) return splitTable([split0050])
    return url.hostname === 'www.twse.com.tw' ? { stat: 'OK', data: [] } : { stat: 'ok', tables: [{ data: [] }] }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps the first TPEx session for 6423 without treating the offering price as a prior close', async () => {
  const result = await getHistoryTool.run({ symbol: '6423', start: '2026-01-22', end: '2026-01-23' }, context)
  expect(result).toMatchObject({
    market: 'otc',
    bars: [
      { date: '2026-01-22', close: 94.4, change: null, volume: 991_000, turnover: 91_404_000 },
      { date: '2026-01-23', close: 103.5, change: 9.1 },
    ],
    summary: { trading_days: 2, reference_date: '2026-01-21', reference_close: 85.9, change: 17.6 },
  })
})

it.each([
  { symbol: '2330', date: '2026-06-11', type: 'ex_dividend', cash: 6.000035, shares: 0, before: 2255, reference: 2248.99, close: 2250, change: 1.01 },
  { symbol: '2801', date: '2026-08-05', type: 'ex_rights_and_dividend', cash: null, shares: null, before: 25.2, reference: 23.8, close: 23.65, change: -0.15 },
])('uses the official $type reference for $symbol only when requested', async ({ symbol, date, type, cash, shares, before, reference, close, change }) => {
  const window = { symbol, start: date, end: date }
  const traded = await getHistoryTool.run(window, context)
  expect(traded).toMatchObject({ summary: { reference_close: before }, bars: [{ date, close, change: null }] })
  const adjusted = await getHistoryTool.run({ ...window, adjusted: true }, context)
  expect(adjusted).toMatchObject({
    adjusted: true, adjustments: [{ date, type, cash_dividend: cash, stock_dividend_per_thousand_shares: shares }],
    summary: { reference_close: reference, last_close: close, change },
    bars: [{ date, close, change }],
  })
})

it('uses the published 0050 split reference for prices while keeping volume in the original shares', async () => {
  const result = await getHistoryTool.run({ symbol: '0050', start: '2025-06-10', end: '2025-06-18' }, context)
  expect(result).toMatchObject({
    adjustments: [{ date: '2025-06-18', type: 'split' }],
    bars: [
      { date: '2025-06-10', close: 47.16, volume: 31_483_080, turnover: 5_908_431_532 },
      { date: '2025-06-18', close: 47.57, change: 0.41, volume: 252_639_825 },
    ],
    summary: { trading_days: 2, reference_close: 45.92, change: 1.65 },
  })
})

it('excludes the suspended day for 3226 and uses the last traded close when it resumes', async () => {
  const result = await getHistoryTool.run({ symbol: '3226', start: '2026-01-09', end: '2026-01-12' }, context)
  expect(result).toMatchObject({
    bars: [{ date: '2026-01-12', close: 43.9, change: 3.95, volume: 65_000 }],
    summary: { trading_days: 1, reference_date: '2026-01-08', reference_close: 39.95, change: 3.95 },
  })
})
