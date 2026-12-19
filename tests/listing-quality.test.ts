import { resetHistoryCache } from '../src/core/history.js'
import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { resolveSecurity } from '../src/core/resolve.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { getTechnicalAnalysisTool } from '../src/tools/get-technical-analysis.js'
import { getMarketMoversTool } from '../src/tools/get-market-movers.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { withQuality } from '../src/tools/quality.js'
import { quoteFields, stubFetch } from './fixtures.js'

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }))
const context = { signal: new AbortController().signal }
const directory = () => [
  { 證券代號: '8908', 證券名稱: '欣雄', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '006208', 證券名稱: '富邦台５０', 市場別: '上市', 證券狀態: '正常' },
  { 證券代號: '00687C', 證券名稱: '國泰20年美債+櫃U', 市場別: '上櫃', 證券狀態: '正常' },
  { 證券代號: '8299', 證券名稱: '群聯', 市場別: '上櫃', 證券狀態: '正常' },
]
beforeEach(() => {
  resetDailyQuotesCache()
  resetSecurityCache()
  resetHistoryCache()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T03:00:00Z'))
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('resolves the normalised exact name and reports collisions', async () => {
  stubFetch({ 'openapi.tdcc.com.tw': directory })
  for (const name of ['富邦台50', '富邦台５０', '００６２０８']) {
    expect(await resolveSecurity(name)).toMatchObject({ ok: true, code: '006208', name: '富邦台５０' })
  }
  resetSecurityCache()
  stubFetch({ 'openapi.tdcc.com.tw': () => [...directory(), { ...directory()[1], 證券代號: '009999', 證券名稱: '富邦台50' }] })
  expect(await resolveSecurity('富邦台50')).toMatchObject({ reason: 'ambiguous_name' })
})

function transfer(former: 'complete' | 'missing' | 'reference-only' = 'complete') {
  const prices = ['39.80','39.65','39.80','39.60','39.80','40.20','40.25','40.80','40.00','40.15']
  const rows = ['08','12','13','14','15','16','19','20','21','22'].map((day, i) =>
    ['115/10/' + day, '1', '1', '', prices[i], prices[i], prices[i], '', ''])
  stubFetch({
    'openapi.tdcc.com.tw': directory,
    'www.twse.com.tw': (url) => ({ stat: 'OK', title: '115年10月 8908 欣雄 各日成交資訊', data: url.searchParams.get('date') === '20261001' && url.pathname.endsWith('STOCK_DAY') ? rows.slice(4) : [] }),
    'www.tpex.org.tw': (url) => url.pathname.endsWith('dailyQuotes') && url.searchParams.get('date') === '2026/10/09'
      ? { stat: 'ok', date: '20261009', tables: [{ fields: quoteFields.otc, data: [] }] }
      : ({ stat: 'ok', code: '8908', name: '欣雄', tables: [{ data: former !== 'missing' && url.searchParams.get('date') === '2026/10/01'
      ? rows.slice(0, former === 'reference-only' ? 1 : 6) : [] }] }),
  })
}

const span = { symbol: '8908', start: '2026-10-12', end: '2026-10-23', adjusted: false }
it('uses the official transfer date for the reference, MA10 and market restriction', async () => {
  transfer()
  const history = await getHistoryTool.run(span, context)
  expect(history.summary).toMatchObject({ reference_date: '2026-10-08', trading_days: 9, last_date: '2026-10-22', change_percent: 0.88 })
  for (const market of [undefined, 'otc'] as const) {
    const before = await getHistoryTool.run({ ...span, end: '2026-10-15', market }, context)
    expect(before.summary).toMatchObject({ trading_days: 4, last_close: 39.8 })
    expect(before.market).toBe('otc')
  }
  expect((await getHistoryTool.run({ ...span, market: 'tse' }, context)).bars).toHaveLength(5)
  const analysis = await getTechnicalAnalysisTool.run({ symbol: '8908', date: span.end, adjusted: false }, context)
  expect(analysis.daily).toMatchObject({ moving_averages: expect.arrayContaining([expect.objectContaining({ period: 10, value: 40.005 })]) })
})

it.each(['missing', 'reference-only'] as const)('withholds a truncated return when former listing data is %s', async (former) => {
  transfer(former)
  const history = await getHistoryTool.run(span, context)
  expect(history).toMatchObject({ partial_history: true, summary: null })
  expect(history.notes).toContainEqual(expect.stringContaining('2026-10-16'))
})

const date = '2026-12-18'

it('withholds the return and technical readings when the transfer-day reference is missing', async () => {
  transfer('missing')
  const result = await getHistoryTool.run({ ...span, start: '2026-10-16' }, context)
  expect(result).toMatchObject({ summary: null, partial_history: true })
  await expect(getTechnicalAnalysisTool.run({ symbol: '8908', date: span.end, adjusted: false }, context)).rejects.toThrow(/partial history/i)
})
const quotes = {
  'openapi.tdcc.com.tw': directory,
  'www.twse.com.tw': (url: URL) => {
    const data = ['2330', '9103', '9105', '9110', '9136', '911608'].map((code) =>
      [code, code, '1000', '1', '10000', '10', '10', '10', '10', '+', '1'])
    if (url.searchParams.get('type') === 'ALL') {
      data.push(['038170', '世芯國票65購04', '2,208,000', '61', '11,387,560', '4.96', '5.45', '4.82', '4.93', '+', '0.22'])
    }
    return { stat: 'OK', date: '20261218', tables: [{ title: '每日收盤行情(全部)', fields: quoteFields.tse, data }] }
  },
  'www.tpex.org.tw': (url: URL) => {
    if (url.pathname.endsWith('/tradingStock')) {
      const row = url.searchParams.get('code') === '00687C'
        ? ['115/12/18', '250', '226', '9.04', '9.04', '9.04', '9.04', '-0.04', '2']
        : ['115/12/18', '4,128', '6,242,208', '1585', '1590', '1450', '1505', '-55', '15,646']
      return { stat: 'ok', tables: [{ data: url.searchParams.get('date') === '2026/12/01' ? [row] : [] }] }
    }
    return { stat: 'ok', date: '20261218', tables: [{ fields: quoteFields.otc, data: [
      ['00687C', '國泰20年美債+櫃U', '9.04', '-0.04', '9.04', '9.04', '9.04', '9.04', '25,000', '226,000', '2'],
      ['716124', '昇達科國票65購02', '1.72', '+0.15', '1.59', '1.74', '1.44', '1.60', '2,726,000', '4,351,600', '67'],
      ['8299', '群聯', '1505.00', '-55.00', '1585.00', '1590.00', '1450.00', '1512.19', '4,127,912', '6,242,207,700', '15,646'],
    ] }] }
  },
}

const peak = { stat: '13:30–13:45 尖峰時段暫停全部資料查詢' }
const warrants = { date, types: ['warrant' as const], sort_by: 'turnover' as const, limit: 3 }
const alternate = '/exchangeReport/MI_INDEX'

it.each(['tse' as const, undefined])('uses one official same-day ALL fallback through peak restrictions, market=%s', async (market) => {
  let paused = true
  const { calls } = stubFetch({
    ...quotes,
    'www.twse.com.tw': (url) => {
      if (paused && url.pathname !== alternate) return peak
      const report = quotes['www.twse.com.tw'](url)
      const rows = report.tables[0].data
      for (const [code, amount] of [['040505', '10,875,200'], ['040148', '8,893,340']]) {
        const row = rows.at(-1)!.slice()
        row[0] = code
        row[4] = amount
        rows.push(row)
      }
      return { ...report, type: 'ALL' }
    },
  })
  const input = { ...warrants, market }
  const tool = withQuality(getMarketMoversTool)
  const source = { date, market: 'tse', endpoint: alternate, type: 'ALL', fallback_reason: 'peak_restriction' }
  const result = await tool.run({ ...input, include_quality: true }, context)
  expect(result).toMatchObject({
    date, considered: market ? 3 : 4,
    quote_sources: expect.arrayContaining([source]),
    movers: [{ code: '038170', turnover: 11387560 }, { code: '040505', turnover: 10875200 }, { code: '040148', turnover: 8893340 }],
    quality: { sources: expect.arrayContaining([expect.objectContaining({ dataset: alternate + '?type=ALL', requests: 1 })]) },
  })
  const { quality, ...plain } = result
  expect(await tool.run(input, context)).toEqual(plain)
  expect(await screenStocksTool.run(input, context)).toMatchObject({ quote_sources: expect.arrayContaining([source]) })
  paused = false
  const primary = { ...source, endpoint: '/rwd/zh/afterTrading/MI_INDEX', fallback_reason: null }
  expect(await tool.run(input, context)).toMatchObject({ quote_sources: expect.arrayContaining([primary]) })
  const count = calls.length
  await tool.run(input, context)
  expect(calls).toHaveLength(count)
  const attempts = calls.filter((url) => url.pathname === alternate)
  expect(attempts).toHaveLength(1)
  expect(attempts[0].searchParams.get('date')).toBe('20261218')
  expect(attempts[0].searchParams.get('type')).toBe('ALL')
})

it.each(['wrong date', 'wrong table date', 'wrong title date', 'wrong type', 'wrong market', 'layout', 'duplicate', 'count', 'ordinary', 'paused'])(
  'refuses a %s fallback, then uses a valid replacement on the same date', async (fault) => {
    let restored = false
    const { calls } = stubFetch({
      ...quotes,
      'www.twse.com.tw': (url) => {
        if (url.pathname !== alternate) return peak
        const report = structuredClone(quotes['www.twse.com.tw'](url))
        if (restored) return report
        const table = report.tables[0]
        if (fault === 'paused') return peak
        if (fault === 'wrong date') report.date = '20261217'
        if (fault === 'wrong table date') Object.assign(table, { date: '115/12/17' })
        if (fault === 'wrong title date') table.title = '115年12月17日 每日收盤行情(全部)'
        if (fault === 'wrong type') return { ...report, type: 'ALLBUT0999' }
        if (fault === 'wrong market') table.data.at(-1)![0] = '716124'
        if (fault === 'layout') table.fields.splice(4, 1)
        if (fault === 'duplicate') table.data.push(table.data.at(-1)!)
        if (fault === 'count') Object.assign(table, { totalCount: 900 })
        if (fault === 'ordinary') table.data.pop()
        return report
      },
    })
    const tool = withQuality(getMarketMoversTool)
    for (const include_quality of [false, true]) {
      await expect(tool.run({ ...warrants, include_quality }, context)).rejects.toThrow(/TWSE ALL.*2026-12-18.*exchangeReport/)
    }
    expect(calls.filter((row) => row.pathname === alternate)).toHaveLength(2)
    restored = true
    expect(await tool.run(warrants, context)).toMatchObject({ date, considered: 2 })
    expect(calls.every((url) => url.searchParams.get('date')?.replaceAll('/', '') === '20261218')).toBe(true)
  })

it('never treats ordinary primary quotes or missing TPEx warrants as a complete combined market', async () => {
  let incomplete: 'tse' | 'otc' | 'empty' | null = 'tse'
  const { calls } = stubFetch({
    'www.twse.com.tw': (url) => {
      const report = quotes['www.twse.com.tw'](url)
      if (incomplete === 'tse') report.tables[0].data.pop()
      return report
    },
    'www.tpex.org.tw': (url) => {
      const report = quotes['www.tpex.org.tw'](url)
      if (incomplete === 'otc') report.tables[0].data.splice(1, 1)
      if (incomplete === 'empty') report.tables[0].data.length = 0
      return report
    },
  })
  await expect(getMarketMoversTool.run(warrants, context)).rejects.toThrow(/TWSE.*warrant/i)
  incomplete = 'otc'
  await expect(getMarketMoversTool.run(warrants, context)).rejects.toThrow(/TPEx.*warrant/i)
  incomplete = 'empty'
  await expect(getMarketMoversTool.run(warrants, context)).rejects.toThrow(/TPEx.*2026-12-18/)
  incomplete = null
  expect(await getMarketMoversTool.run(warrants, context)).toMatchObject({ considered: 2 })
  expect(calls.some((row) => row.pathname === alternate)).toBe(false)
})

it('preserves exchange order for equal turnover before applying the warrant limit', async () => {
  stubFetch({ 'www.twse.com.tw': (url) => {
    const page = quotes['www.twse.com.tw'](url)
    const rows = page.tables[0].data
    rows.unshift(['038171', 'synthetic tie', ...rows.at(-1)!.slice(2)])
    return page
  } })
  const options = { date, sort_by: 'turnover' as const, market: 'tse' as const, limit: 1 }
  expect(await getMarketMoversTool.run({ ...options, types: ['warrant'] }, context)).toMatchObject({ considered: 2, movers: [{ code: '038171' }] })
  expect(await screenStocksTool.run({ ...options, types: ['warrant'] }, context)).toMatchObject({ matched: 2, results: [{ code: '038171' }] })
})

it('reconciles 00687C amounts and units on all three paths, including a warm cache', async () => {
  stubFetch(quotes)
  const symbol = '00687C'
  for (let run = 0; run < 2; run++) {
    expect(await getHistoryTool.run({ symbol, start: date, end: date }, context)).toMatchObject({
      currency: 'USD', lot_size: 100, summary: { average_daily_volume: 25000, total_turnover: 226000 },
    })
    expect(await getTechnicalAnalysisTool.run({ symbol, date, adjusted: false }, context)).toMatchObject({
      currency: 'USD', lot_size: 100, turnover: 226000, daily: { volume: { latest: 25000 } },
    })
    expect(await screenStocksTool.run({ date, market: 'otc', types: ['etf'], min_price: 9.04, max_price: 9.04 }, context)).toMatchObject({
      matched: 1, results: [{ code: symbol, currency: 'USD', lot_size: 100, volume: 25000, turnover: 226000 }],
    })
  }
})

it('keeps full-day turnover rankings in one currency and respects an explicit USD filter', async () => {
  stubFetch(quotes)
  const input = { date, market: 'otc' as const, sort_by: 'turnover' as const, types: ['stock', 'etf'] as ('stock' | 'etf')[] }
  const twd = [{ code: '8299', currency: 'TWD', turnover: 6242207700 }]
  const usd = [{ code: '00687C', currency: 'USD', turnover: 226000 }]
  expect(await getMarketMoversTool.run(input, context)).toMatchObject({ considered: 1, movers: twd })
  expect(await screenStocksTool.run(input, context)).toMatchObject({ matched: 1, results: twd })
  expect(await getMarketMoversTool.run({ ...input, currency: 'USD' }, context)).toMatchObject({ considered: 1, movers: usd })
  expect(await screenStocksTool.run({ ...input, currency: 'USD' }, context)).toMatchObject({ matched: 1, results: usd })
})

it('uses 100 units for each 00687C lot only from its effective date', async () => {
  stubFetch({
    'openapi.tdcc.com.tw': directory,
    'www.tpex.org.tw': (url) => ({ stat: 'ok', tables: [{ data: url.searchParams.get('date') === '2025/01/01'
      ? ['09', '10'].map((day) => [`114/01/${day}`, '250', '226', '', '', '', '9.04', '', '2']) : [] }] }),
  })
  const result = await getHistoryTool.run({ symbol: '00687C', start: '2025-01-09', end: '2025-01-10' }, context)
  expect(result.bars).toMatchObject([{ volume: null }, { volume: 25000 }])
  expect(result.summary).toMatchObject({ average_daily_volume: null })
})

it('compares TPEx monthly rounded values with the full daily quote without changing the cached bar', async () => {
  stubFetch(quotes)
  const input = { symbol: '8299', start: date, end: date }
  expect(await getHistoryTool.run({ ...input, precision: 'daily' }, context)).toMatchObject({
    bars: [{ volume: 4127912, turnover: 6242207700 }], precision: 'daily',
  })
  expect(await getHistoryTool.run(input, context)).toMatchObject({
    bars: [{ volume: 4128000, turnover: 6242208000 }], precision: 'rounded',
  })
})

it('separates complete and ordinary quote reports and classifies depositary receipts before ranking', async () => {
  stubFetch(quotes)
  const sort_by = 'turnover'
  for (let run = 0; run < 2; run++) {
    expect(await getMarketMoversTool.run({ date, sort_by, types: ['stock'] }, context)).toMatchObject({ considered: 2 })
    expect(await getMarketMoversTool.run({ date, sort_by, types: ['warrant'] }, context)).toMatchObject({
      considered: 2, movers: [{ code: '038170', turnover: 11387560 }, { code: '716124', turnover: 4351600 }],
    })
    expect(await screenStocksTool.run({ date, types: ['tdr'] }, context)).toMatchObject({ matched: 5 })
    expect(await screenStocksTool.run({ date, market: 'tse', types: ['stock', 'warrant'] }, context)).toMatchObject({
      matched: 2, results: [{ code: '038170' }, { code: '2330' }],
    })
    expect(await getMarketMoversTool.run({ date, market: 'otc', sort_by, types: ['warrant'] }, context)).toMatchObject({ considered: 1 })
    expect(await getMarketMoversTool.run({ date, sort_by, limit: 1, types: ['warrant'] }, context)).toMatchObject({ considered: 2, movers: [{ code: '038170' }] })
  }
})
