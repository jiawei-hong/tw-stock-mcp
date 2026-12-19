import { resetHistoryCache } from '../src/core/history.js'
import { dailyQuotePolicy, resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { loadDayBars, resetMarketBarsCache } from '../src/core/market-bars.js'
import { listedMarket, transferOf } from '../src/core/listings.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { getMarketMoversTool } from '../src/tools/get-market-movers.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { getTechnicalAnalysisTool } from '../src/tools/get-technical-analysis.js'
import { withQuality } from '../src/tools/quality.js'
import { quoteFields, stubFetch } from './fixtures.js'

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }))
const context = { signal: new AbortController().signal }
const window2636 = { symbol: '2636', start: '2016-12-20', end: '2016-12-23', adjusted: false }
const otc = [
  ['105/12/19', '1,013', '22,390', '22.50', '22.50', '21.65', '21.65', '-0.55', '499'],
  ['105/12/20', '472', '10,304', '21.70', '22.05', '21.65', '21.75', '0.10', '227'],
  ['105/12/21', '551', '12,038', '21.75', '22.05', '21.70', '21.90', '0.15', '193'],
]
const tse = [
  ['105/12/22', '1,500,071', '33,491,568', '22.45', '22.80', '21.90', '22.20', 'X0.00', '623'],
  ['105/12/23', '1,160,131', '25,741,037', '22.30', '22.40', '21.95', '22.00', '-0.20', '460'],
]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
  resetSecurityCache()
  resetDailyQuotesCache()
  resetMarketBarsCache()
  resetHistoryCache()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function replay({
  former = otc, after = tse, name = '台驊', title = '105年12月 2636 台驊控股 各日成交資訊', current = '台驊控股',
  daily = {} as Record<string, string[][]>, reports = {} as Record<string, unknown>,
} = {}) {
  return stubFetch({
    'openapi.tdcc.com.tw': () => [
      { 證券代號: '2636', 證券名稱: current, 市場別: '上市', 證券狀態: '正常' },
      { 證券代號: '3528', 證券名稱: '安馳', 市場別: '上市', 證券狀態: '正常' },
      { 證券代號: '7901', 證券名稱: '新股', 市場別: '上市', 證券狀態: '正常' },
    ],
    'www.twse.com.tw': (url) => {
      const date = url.searchParams.get('date')
      if (url.pathname.endsWith('MI_INDEX') && date && reports[date]) return reports[date]
      if (!url.pathname.endsWith('STOCK_DAY')) return { stat: '很抱歉，沒有符合條件的資料!' }
      const code = url.searchParams.get('stockNo')
      if (code === '3528' && date === '20160501') return { stat: 'OK', title: '105年05月 3528 安馳 各日成交資訊', data: [
        ['105/05/18', '256,085', '8,244,504', '32.00', '32.50', '32.00', '32.15', 'X0.00', ''],
      ] }
      if (date !== '20161201') return { stat: 'OK', data: [] }
      if (code === '7901') return { stat: 'OK', data: tse }
      return { stat: 'OK', title, data: after }
    },
    'www.tpex.org.tw': (url) => {
      const date = url.searchParams.get('date')
      if (url.pathname.endsWith('dailyQuotes') && date && reports[date]) return reports[date]
      if (url.pathname.endsWith('dailyQuotes') && date && daily[date]) {
        return { stat: 'ok', date: date.replaceAll('/', ''), tables: [{ fields: quoteFields.otc, data: daily[date] }] }
      }
      if (date === '2016/05/01' && url.searchParams.get('code') === '3528') return { stat: 'ok', code: '3528', name: '安馳', tables: [{ data: [
        ['105/05/16', '115', '3,559', '30.60', '31.35', '30.30', '31.35', '', ''],
        ['105/05/17', '250', '7,983', '31.85', '32.10', '31.75', '32.05', '', ''],
      ] }] }
      return { stat: 'ok', code: '2636', name, tables: [{ data: date === '2016/12/01' ? former : [] }] }
    },
  })
}

it('joins both verified legs for 2636 and preserves the same pre-window reference on a cache hit', async () => {
  replay()
  for (const run of [1, 2]) {
    const result = await getHistoryTool.run(window2636, context)
    expect(result, String(run)).toMatchObject({
      transfer: { from: 'otc', to: 'tse', date: '2016-12-22' }, partial_history: false,
      bars: [{ close: 21.75 }, { close: 21.9 }, { close: 22.2 }, { close: 22 }],
      summary: { reference_date: '2016-12-19', reference_close: 21.65, last_close: 22, change_percent: 1.62 },
    })
  }
  const prior = await getHistoryTool.run({ ...window2636, end: '2016-12-21' }, context)
  expect(prior).toMatchObject({ market: 'otc', summary: { trading_days: 2, last_close: 21.9 } })
  const limited = await getHistoryTool.run({ ...window2636, market: 'tse' }, context)
  expect(limited).toMatchObject({ partial_history: true, summary: null, bars: [{ close: 22.2 }, { close: 22 }] })
  const ta = await getTechnicalAnalysisTool.run({ symbol: '2636', date: window2636.end, adjusted: false }, context)
  expect(ta.daily).toMatchObject({ moving_averages: expect.arrayContaining([expect.objectContaining({ period: 5, value: 21.9 })]) })
})

it('requires the prior OTC reference when restricting the start to the TWSE transfer day', async () => {
  replay()
  const input = { ...window2636, start: '2016-12-22' }
  expect(await getHistoryTool.run({ ...input, market: 'tse' }, context)).toMatchObject({ partial_history: true, summary: null })
  expect(await getHistoryTool.run(input, context)).toMatchObject({ partial_history: false, summary: { reference_close: 21.9 } })
})

it.each([
  { code: '6589', name: '台康生技', month: '2025-07', roc: '114/07', friday: 18,
    closes: [66.1, 66.4, 65.9, 64], change: -3.61, ma3: 65.4333 },
  { code: '1795', name: '美時', month: '2019-12', roc: '108/12', friday: 13,
    closes: [107.5, 108, 104.5, 105], change: -2.78, ma3: 105.8333 },
])('keeps the Friday reference for $code on either weekend day before a Monday transfer', async ({
  code, name, month, roc, friday, closes, change, ma3,
}) => {
  const rows = [friday - 1, friday, friday + 3, friday + 4].map((day, i) =>
    [`${roc}/${day}`, '1', '1', '', '', '', String(closes[i]), i === 2 ? 'X0.00' : '', '1'])
  stubFetch({
    'openapi.tdcc.com.tw': () => [{ 證券代號: code, 證券名稱: name, 市場別: '上市', 證券狀態: '正常' }],
    'www.twse.com.tw': (url) => url.pathname.endsWith('STOCK_DAY')
      ? { stat: 'OK', title: `${roc.replace('/', '年')}月 ${code} ${name} 各日成交資訊`, data: rows.slice(2) }
      : { stat: '很抱歉，沒有符合條件的資料!' },
    'www.tpex.org.tw': (url) => url.pathname.endsWith('dailyQuotes')
      ? { stat: 'ok', date: url.searchParams.get('date')!.replaceAll('/', ''), tables: [{ fields: quoteFields.otc, data: [] }] }
      : { stat: 'ok', code, name, tables: [{ data: rows.slice(0, 2) }] },
  })
  const day = (offset: number) => `${month}-${friday + offset}`
  const tool = withQuality(getHistoryTool)
  const input = { symbol: code, end: day(4), adjusted: false, moving_averages: [3] }
  for (const offset of [1, 2, 3]) {
    for (const include_quality of [false, true]) {
      expect(await tool.run({ ...input, start: day(offset), include_quality }, context)).toMatchObject({
        partial_history: false, summary: { trading_days: 2, reference_date: day(0), reference_close: closes[1], change_percent: change },
        bars: [{ date: day(3), close: closes[2] }, { date: day(4), close: closes[3], moving_averages: { ma3 } }],
      })
    }
  }
  expect(await getHistoryTool.run({ ...input, start: day(0) }, context)).toMatchObject({
    partial_history: false, summary: { reference_date: day(-1), trading_days: 3, first_close: closes[1] },
  })
  expect(await getHistoryTool.run({ ...input, start: day(1), market: 'tse' }, context)).toMatchObject({ partial_history: true, summary: null })
})

it('uses the preceding month for a transfer on the first session of the month', async () => {
  stubFetch({
    'openapi.tdcc.com.tw': () => [{ 證券代號: '6177', 證券名稱: '達麗', 市場別: '上市', 證券狀態: '正常' }],
    'www.twse.com.tw': (url) => url.pathname.endsWith('STOCK_DAY')
      ? { stat: 'OK', title: '102年08月 6177 達麗 各日成交資訊', data: [['102/08/01', ...tse[0].slice(1)]] }
      : { stat: '很抱歉，沒有符合條件的資料!' },
    'www.tpex.org.tw': (url) => ({
      stat: 'ok', code: '6177', name: '達麗', tables: [{ data: url.searchParams.get('date') === '2013/07/01'
        ? [['102/07/30', ...otc[0].slice(1)], ['102/07/31', ...otc[1].slice(1)]] : [] }],
    }),
  })
  const result = await getHistoryTool.run({ symbol: '6177', start: '2013-07-31', end: '2013-08-01', adjusted: false }, context)
  expect(result).toMatchObject({ partial_history: false, summary: { reference_date: '2013-07-30', trading_days: 2 } })
})

it.each(['2013-08-01', '2013-08-02'])('recovers a missing month-end close for a reference or warm-up on %s', async (start) => {
  stubFetch({
    'openapi.tdcc.com.tw': () => [{ 證券代號: '6177', 證券名稱: '達麗', 市場別: '上市', 證券狀態: '正常' }],
    'www.twse.com.tw': (url) => url.pathname.endsWith('STOCK_DAY') && url.searchParams.get('date') === '20130801'
      ? { stat: 'OK', title: '102年08月 6177 達麗 各日成交資訊', data: [
        ['102/08/01', '1000', '37500', '37.50', '37.50', '37.50', '37.50', 'X0.00', '1'],
        ['102/08/02', '1000', '37500', '37.50', '37.50', '37.50', '37.50', '0.00', '1'],
      ] } : { stat: '很抱歉，沒有符合條件的資料!' },
    'www.tpex.org.tw': (url) => {
      const date = url.searchParams.get('date')
      if (url.pathname.endsWith('dailyQuotes') && date === '2013/07/31') return {
        stat: 'ok', date: '20130731', tables: [{ fields: quoteFields.otc, data: [
          ['6177', '達麗', '36.75', '+1.65', '35.05', '37.90', '35.05', '35.26', '839,551', '30,442,246', '446'],
        ] }],
      }
      return { stat: 'ok', code: '6177', name: '達麗', tables: [{ data: date === '2013/07/01'
        ? [['102/07/30', '1', '35', '35.10', '35.10', '35.10', '35.10', '0', '1']] : [] }] }
    },
  })
  const first = start === '2013-08-01'
  const result = await getHistoryTool.run({ symbol: '6177', start, end: start, adjusted: false, moving_averages: [3] }, context)
  expect(result).toMatchObject({
    partial_history: false, recovered_sessions: [{ date: '2013-07-31' }],
    summary: { reference_date: first ? '2013-07-31' : '2013-08-01', change_percent: first ? 2.04 : 0 },
    bars: [{ moving_averages: { ma3: first ? 36.45 : 37.25 } }],
  })
})

it('uses the effective date for the 48 companies transferred in September 2001', () => {
  const codes = [
    '1236', '1534', '1535', '1536', '1730', '1731', '1732', '1733', '2034', '2618', '9940', '9941',
    ...Array.from({ length: 36 }, (_, i) => String(2457 + i)),
  ]
  for (const code of codes) {
    expect(transferOf(code)).toEqual({ from: 'otc', to: 'tse', date: '2001-09-19' })
    expect(listedMarket(code, '2001-09-18', 'tse')).toBe('otc')
    expect(listedMarket(code, '2001-09-19', 'otc')).toBe('tse')
  }
})

it('includes the original trading venue for 3528 before 2016-05-18', async () => {
  replay()
  const result = await getHistoryTool.run({ symbol: '3528', start: '2016-05-17', end: '2016-05-18' }, context)
  expect(result).toMatchObject({ partial_history: false, summary: { reference_close: 31.35, trading_days: 2, change_percent: 2.55 } })
})

it.each([{ former: [] }, { former: otc.slice(1) }, { name: '' }, { title: '' }, { name: '同碼舊公司' }, { title: '105年12月 2637 其他 各日成交資訊' }])(
  'withholds full-period performance across an unverifiable listing segment %#', async (options) => {
    replay(options)
    const result = await getHistoryTool.run(window2636, context)
    expect(result).toMatchObject({ partial_history: true, summary: null })
    expect(result.notes).toContainEqual(expect.stringContaining('2016-12-22'))
    if ('name' in options) expect(result.bars).toHaveLength(2)
  }
)

it.each(['2016-12-20', '2016-12-23'])('requires a verifiable first session on the destination exchange for %s', async (start) => {
  replay({ after: tse.slice(1) })
  const result = await getHistoryTool.run({ ...window2636, start }, context)
  expect(result).toMatchObject({ partial_history: true, summary: null })
  expect(result.notes).toContainEqual(expect.stringContaining('2016-12-22'))
  await expect(getTechnicalAnalysisTool.run({ symbol: '2636', date: window2636.end }, context)).rejects.toThrow(/2016-12-22/)
})

it('rejects an older price inconsistent with the first reported daily change', async () => {
  replay({ former: [['105/12/16', ...otc[0].slice(1, 6), '22.20', '', '1'], ...otc.slice(1)] })
  const result = await getHistoryTool.run(window2636, context)
  expect(result).toMatchObject({ summary: null, partial_history: true, available_range: { first: '2016-12-20', last: '2016-12-23' } })
  expect(result.notes).toContainEqual(expect.stringMatching(/reference.*2016-12-16/i))
})

it.each(['2016-12-20', '2016-12-22'])('withholds prices derived from an unverified December 21 close starting %s', async (start) => {
  replay({ former: otc.slice(0, 2) })
  const result = await getHistoryTool.run({ ...window2636, start, moving_averages: [2] }, context)
  expect(result).toMatchObject({ partial_history: true, summary: null, available_range: { first: start, last: '2016-12-23' } })
  expect(result.notes).toContainEqual(expect.stringContaining('2016-12-21'))
  for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
  await expect(getTechnicalAnalysisTool.run({ symbol: '2636', date: window2636.end }, context)).rejects.toThrow(/2016-12-21/)
})

it.each([
  { rows: [] },
  { rows: [['2636', '台驊', '---', '---', '---', '---', '---', '---', '0', '0', '0']] },
  { rows: [['2636', '台驊', '---', '---', '---', '---', '---', '21.75', '0', '0', '0']] },
  { rows: [['2636', '台驊', '21.75', '0', '---', '---', '---', '21.75', '0', '0', '0']] },
])(
  'accepts a dated market holiday or a session with no trade %#', async ({ rows }) => {
    replay({ former: otc.slice(0, 2), daily: { '2016/12/21': rows } })
    for (const start of ['2016-12-21', '2016-12-22']) {
      const result = await getHistoryTool.run({ ...window2636, start }, context)
      expect(result).toMatchObject({ partial_history: false, summary: { reference_date: '2016-12-20', change_percent: 1.15 } })
    }
  }
)

const independent = {
  '2016/12/20': [['2636', '台驊', '21.75', '+0.10', '21.70', '22.05', '21.65', '21.82', '472,303', '10,304,197', '227']],
  '2016/12/21': [['2636', '台驊', '21.90', '+0.15', '21.75', '22.05', '21.70', '21.84', '551,294', '12,038,142', '193']],
}

it.each(['trades', 'turnover', 'open', 'change', 'all'])('rejects zero volume with reported %s and recovers a missing close', async (evidence) => {
  const daily = structuredClone(independent)
  const row = daily['2016/12/21'][0]
  row[2] = '---'
  row[8] = '0'
  if (evidence !== 'all') {
    row[3] = evidence === 'change' ? '+0.15' : '---'
    row[4] = evidence === 'open' ? '21.75' : '---'
    row[5] = row[6] = '---'
    row[7] = '---'
    row[9] = evidence === 'turnover' ? '12,038,142' : '0'
    row[10] = evidence === 'trades' ? '193' : '0'
  }
  const { calls } = replay({ former: otc.slice(0, 2), daily })
  const tool = withQuality(getHistoryTool)
  const input = { ...window2636, start: '2016-12-22', moving_averages: [3] }
  for (const start of [input.start, '2016-12-21', input.end]) {
    const result = await tool.run({ ...input, start, include_quality: start !== input.start }, context)
    expect(result).toMatchObject(start === input.end
      ? { partial_history: false, summary: { change_percent: -0.9 } }
      : { partial_history: true, summary: null })
    expect(result).not.toHaveProperty('recovered_sessions')
    expect(result.notes).toContainEqual(expect.stringMatching(/2636.*2016-12-21.*dailyQuotes.*volume/i))
    for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
  }
  daily['2016/12/21'] = independent['2016/12/21']
  for (const include_quality of [true, false]) {
    expect(await tool.run({ ...input, include_quality }, context)).toMatchObject({
      partial_history: false, summary: { reference_close: 21.9, change_percent: 0.46 },
      bars: [{}, { moving_averages: { ma3: 22.0333 } }],
    })
  }
  expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/21')).toHaveLength(4)
})

it.each([
  [8, '0'], [9, '0'], [10, '0'], [9, '0', '0'], [8, '-1'], [9, '-1'], [10, '-1'],
  [8, '--'], [9, '--'], [10, '--'], [4, '-1'], [5, '20.00'], [6, ''],
] as const)('checks TPEx daily amounts and prices before replacing rounded data (%i, %s)', async (column, value, trades?: string) => {
  const daily = structuredClone(independent)
  const row = daily['2016/12/21'][0]
  row[column] = value
  if (trades) row[10] = trades
  const { calls } = replay({ daily })
  const input = { ...window2636, precision: 'daily' }
  const run = (include_quality: boolean) => withQuality(getHistoryTool).run({ ...input, include_quality }, context)
  for (const flag of [false, true]) await expect(run(flag)).rejects.toThrow(/2636.*2016-12-21.*dailyQuotes/)
  daily['2016/12/21'] = independent['2016/12/21']
  for (const flag of [true, false]) expect(await run(flag)).toMatchObject({
    summary: { total_turnover: 81_574_944, average_daily_volume: 920_950 },
    bars: [{}, { close: 21.9, volume: 551_294, turnover: 12_038_142, trades: 193 }, {}, {}],
  })
  expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/21')).toHaveLength(3)
})

it.each([[8, '--'], [9, '0'], [10, '0'], [10, '-1']] as const)('withholds recovered sessions with invalid daily evidence (%i, %s)', async (column, value) => {
  const daily = structuredClone(independent)
  daily['2016/12/21'][0][column] = value
  const { calls } = replay({ former: otc.slice(0, 2), daily })
  const run = (include_quality: boolean) => withQuality(getHistoryTool).run({ ...window2636, moving_averages: [5], include_quality }, context)
  for (const flag of [false, true]) {
    const result = await run(flag)
    expect(result).toMatchObject({ partial_history: true, summary: null })
    expect(result.notes).toContainEqual(expect.stringMatching(/2636.*2016-12-21.*dailyQuotes/))
    expect(result).not.toHaveProperty('recovered_sessions')
    for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
  }
  daily['2016/12/21'] = independent['2016/12/21']
  for (const flag of [true, false]) expect(await run(flag)).toMatchObject({
    summary: { total_turnover: 81_574_747 }, recovered_sessions: [{ date: '2016-12-21' }],
    bars: [{}, {}, {}, { moving_averages: { ma5: 21.9 } }],
  })
  expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/21')).toHaveLength(3)
})

it.each([
  ['daily', false], ['daily', true], ['recovery', false], ['recovery', true],
] as const)('requires at least one share per trade for %s, quality first=%s', async (mode, reverse) => {
  const daily = structuredClone(independent)
  const row = daily['2016/12/21'][0]
  expect([row[0], row[8], row[10]]).toEqual(['2636', '551,294', '193'])
  row[8] = '1'
  const exact = mode === 'daily'
  const { calls } = replay({ daily, former: exact ? otc : otc.slice(0, 2) })
  const input = exact ? { ...window2636, precision: 'daily' } : { ...window2636, moving_averages: [5] }
  const tool = withQuality(getHistoryTool)
  const downloads = () => calls.filter((url) => url.searchParams.get('date') === '2016/12/21').length
  for (const first of [true, false]) {
    const query = tool.run({ ...input, ...(first === reverse && { include_quality: true }) }, context)
    if (exact) await expect(query).rejects.toThrow(/2636.*2016-12-21.*dailyQuotes.*trades/i)
    else {
      const result = await query
      expect(result).toMatchObject({ partial_history: true, summary: null })
      expect(result.notes).toContainEqual(expect.stringMatching(/2636.*2016-12-21.*dailyQuotes.*trades/i))
      expect(result).not.toHaveProperty('recovered_sessions')
      for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
    }
    expect(downloads()).toBe(first ? 1 : 2)
  }
  daily['2016/12/21'] = independent['2016/12/21']
  for (const include_quality of [!reverse, reverse]) {
    expect(await tool.run({ ...input, include_quality }, context)).toMatchObject({
      partial_history: false, summary: { total_turnover: exact ? 81_574_944 : 81_574_747 },
      bars: [{}, { volume: 551_294, trades: 193 }, {}, exact ? {} : { moving_averages: { ma5: 21.9 } }],
    })
    expect(downloads()).toBe(3)
  }
})

const dec21 = '2016-12-21'
const dayInput = { market: 'otc', date: dec21, sort_by: 'volume', limit: 2 } as const
const control = ['8908', '欣雄', '28.45', '-0.05', '28.45', '28.45', '28.45', '28.45', '2,007', '57,093', '3']

function invalidateCounts(row: string[], shares: string) {
  row[8] = shares
  if (shares !== '1') row[10] = '0'
}

it.each(['movers', 'screen', 'filter', 'bars', 'movers first', 'history first'].flatMap((path) =>
  ['1', '0', '---'].map((shares) => ({ path, shares }))
))('isolates impossible share counts before caching ($path, shares=$shares)', async ({ path, shares }) => {
  const daily = structuredClone(independent)
  const data = daily['2016/12/21']
  expect(data[0].slice(8)).toEqual(['551,294', '12,038,142', '193'])
  invalidateCounts(data[0], shares)
  data.push([...control])
  const { calls } = replay({ daily })
  const policy = dailyQuotePolicy('otc', dec21)!
  const report = { stat: 'ok', date: '20161221', tables: [{ fields: quoteFields.otc, data }] }
  const paths = path.endsWith('first') ? ['movers', 'screen', 'bars', 'history'] : [path]
  if (path === 'history first') paths.reverse()
  const reverse = paths[0] === 'history'
  for (const [step, flag] of (reverse ? [true, false, false, true] : [undefined, true, true, false]).entries()) {
    const fixed = step >= 2
    if (step === 2) data[0] = independent['2016/12/21'][0]
    const quality = flag === undefined ? {} : { include_quality: flag }
    const healthy = { code: '8908', volume: 2007, turnover: 57093 }
    const rows = fixed ? [{ code: '2636', volume: 551294 }, healthy] : [healthy]
    for (const entry of paths) {
      if (entry === 'history') {
        const result = withQuality(getHistoryTool).run({ ...window2636, precision: 'daily', ...quality }, context)
        if (fixed) await expect(result).resolves.toMatchObject({ summary: { total_turnover: 81_574_944 } })
        else await expect(result).rejects.toThrow(/2636.*2016-12-21.*trades/i)
      } else if (entry === 'bars') {
        const bars = await loadDayBars('otc', dec21)
        expect(bars?.get('2636')?.volume).toBe(fixed ? 551294 : null)
        expect(bars?.get('8908')?.volume).toBe(2007)
      } else if (entry === 'movers') {
        const result = await withQuality(getMarketMoversTool).run({ ...dayInput, ...quality }, context)
        expect(result.movers).toMatchObject(rows)
        expect(result.movers).toContainEqual(expect.objectContaining({ ...healthy, trades: 3 }))
        if (!fixed) expect(result.notes).toContainEqual(expect.stringMatching(/volume/))
      } else {
        const result = await withQuality(screenStocksTool).run({ ...dayInput, ...quality, ...(entry === 'filter' && { max_volume: 1 }) }, context)
        expect(result.results).toMatchObject(entry === 'filter' ? [] : rows)
        if (!fixed) expect(result.notes).toContainEqual(expect.stringMatching(/volume/))
      }
    }
    expect(policy.complete!(report)).toBe(fixed)
    const downloads = calls.filter((url) => url.searchParams.get('date') === '2016/12/21')
    expect(downloads).toHaveLength(paths.length === 1 ? [1, 2, 3, 3][step] : [4, 8, 10, 10][step])
  }
})

it('withholds turnover and trades when the report pairs missing volume with zero trades', async () => {
  const daily = structuredClone(independent)
  const rows = daily['2016/12/21']
  invalidateCounts(rows[0], '---')
  rows.push(control)
  const { calls } = replay({ daily })
  const rank = withQuality(getMarketMoversTool)
  for (const [step, flag] of [undefined, true, true, false].entries()) {
    if (step === 2) rows[0] = independent['2016/12/21'][0]
    const result = await rank.run({ ...dayInput, sort_by: 'turnover', include_quality: flag }, context)
    const controlRow = { code: '8908', volume: 2007, trades: 3, turnover: 57093 }
    expect(result.movers).toMatchObject(step < 2 ? [controlRow] : [
      { code: '2636', volume: 551294, turnover: 12038142, trades: 193 }, controlRow,
    ])
    if (step < 2) expect(result.notes).toContainEqual(expect.stringMatching(/turnover/i))
    expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/21')).toHaveLength([1, 2, 3, 3][step])
  }
})

it.each([
  ['title', 8, '551', '成交股數單位：千股'],
  ['title', 9, '12038', '成交金額單位：千元'],
  ['hints', 8, '551', '單位為仟股'],
  ['report', 9, '12038', '成交金額以千元為單位'],
  ['header', 8, '551', '成交股數(張)'],
  ['header', 9, '12038', '成交金額（仟元）'],
  ['title', 9, '12038', '成交金額單位：新臺幣1,000元'],
  ['title', 8, '551', '成交股數以每張1,000股為單位'],
  ['title', 8, '551', '成交股數以每1,000股為單位'],
  ['title', 9, '12038', '成交金額單位：新臺幣1千元'],
  ['hints', 9, '12038', '成交金額單位為「新台幣１０００元」'],
  ['report', 8, '551', '成交股數以每張一千股為單位'],
  ['header', 9, '12038', '成交金額（新台幣１０００元）'],
  ['header', 8, '551', '成交股數（每張1,000股）'],
  ['report', 9, '12038', '成交金額單位為元，成交金額以新臺幣一仟元為單位'],
] as const)('verifies daily units before using %s column %i (%s, %s)', async (scope, column, amount, unit) => {
  const table = { title: '上櫃股票行情', fields: [...quoteFields.otc], data: structuredClone(independent['2016/12/21']) }
  const report = { stat: 'ok', date: '20161221', tables: [table] }
  const bad = structuredClone(report)
  const copy = bad.tables[0]
  expect(copy.data[0].slice(8)).toEqual(['551,294', '12,038,142', '193'])
  if (scope === 'title') copy.title += `（${unit}）`
  if (scope === 'header') copy.fields[column] = unit
  if (scope === 'report' || scope === 'hints') Object.assign(scope === 'report' ? bad : copy, { hints: [unit] })
  copy.data[0][column] = amount
  const reports = { '2016/12/21': bad }
  const { calls } = replay({ daily: independent, reports })
  const policy = dailyQuotePolicy('otc', dec21)!
  const ranking = { ...dayInput, sort_by: column === 8 ? 'volume' : 'turnover' }
  const rows = [{ code: '2636', volume: 551294, turnover: 12038142 }]
  for (const [step, flag] of [undefined, true, true, false].entries()) {
    if (step === 2) reports['2016/12/21'] = report
    const quality = flag === undefined ? {} : { include_quality: flag }
    const history = withQuality(getHistoryTool).run({ ...window2636, precision: 'daily', ...quality }, context)
    const movers = () => withQuality(getMarketMoversTool).run({ ...ranking, ...quality }, context)
    const screen = () => withQuality(screenStocksTool).run({ ...ranking, ...quality }, context)
    if (step < 2) {
      await expect(history).rejects.toThrow(/2636.*2016-12-21.*dailyQuotes.*unit/i)
      await expect(movers()).rejects.toThrow(/unit/i)
      await expect(screen()).rejects.toThrow(/unit/i)
      await expect(loadDayBars('otc', dec21)).rejects.toThrow(/unit/i)
    } else {
      await expect(history).resolves.toMatchObject({ summary: { total_turnover: 81574944, average_daily_volume: 920950 } })
      expect((await movers()).movers).toMatchObject(rows)
      expect((await screen()).results).toMatchObject(rows)
      expect((await loadDayBars('otc', dec21))?.get('2636')?.volume).toBe(551294)
    }
    expect(policy.complete!(reports['2016/12/21'])).toBe(step >= 2)
    expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/21')).toHaveLength([4, 8, 10, 10][step])
  }
})

it.each(['千股', '千元', '新臺幣1千元', '每1,000股'])('does not recover a missing session from rounded %s', async (unit) => {
  const data = structuredClone(independent['2016/12/21'])
  const table = { title: '上櫃股票行情', fields: quoteFields.otc, data }
  const report = { stat: 'ok', date: '20161221', title: `上櫃股票行情（單位為${unit}）`, tables: [table] }
  if (unit.endsWith('股')) data[0][8] = '551'
  else data[0][9] = '12038'
  const { calls } = replay({ former: otc.slice(0, 2), daily: independent, reports: { '2016/12/21': report } })
  for (const [step, include_quality] of [true, false, false, true].entries()) {
    if (step === 2) {
      report.title = '上櫃股票行情（單位：元、股）'
      table.data = independent['2016/12/21']
    }
    const result = await withQuality(getHistoryTool).run({ ...window2636, moving_averages: [5], include_quality }, context)
    if (step < 2) {
      expect(result).toMatchObject({ partial_history: true, summary: null })
      expect(result).not.toHaveProperty('recovered_sessions')
      expect(result.notes).toContainEqual(expect.stringMatching(/dailyQuotes.*unit/i))
    } else expect(result).toMatchObject({ partial_history: false, summary: { total_turnover: 81574747 } })
    expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/21')).toHaveLength([1, 2, 3, 3][step])
  }
})

it.each((['2016/12/20', '2016/12/21'] as const).flatMap((day) =>
  ['1', '0', '---'].map((shares) => ({ day, shares }))
))('excludes disputed volume on $day from both sides of the five-day ratio (shares=$shares)', async ({ day, shares }) => {
  const daily: Record<string, string[][]> = {}
  for (const date of [14, 15, 16, 19, 20, 21]) {
    const row = [...independent['2016/12/21'][0]]
    row[8] = '500,000'
    daily[`2016/12/${date}`] = [row, control]
  }
  const affected = daily[day]
  affected[0] = [...independent[day][0]]
  invalidateCounts(affected[0], shares)
  const { calls } = replay({ daily })
  const screen = withQuality(screenStocksTool)
  const ratio = day === '2016/12/21' ? 1.1 : 1.01
  for (const [step, include_quality] of [false, true, true, false].entries()) {
    if (step === 2) affected[0] = independent[day][0]
    const result = await screen.run({ ...dayInput, sort_by: 'volume_ratio', include_quality }, context)
    const unaffected = { code: '8908', volume_ratio: 1 }
    expect(result.results).toMatchObject(step < 2 ? [unaffected] : [{ code: '2636', volume_ratio: ratio }, unaffected])
    expect(calls.filter((url) => url.searchParams.get('date') === day)).toHaveLength([1, 2, 3, 3][step])
  }
})

it.each(['成交股數以每1,000股為單位', '成交金額單位：新臺幣1千元'])('refuses a scaled input to the five-day volume ratio (%s)', async (unit) => {
  const daily: Record<string, string[][]> = {}
  for (const day of [14, 15, 16, 19, 20, 21]) {
    daily[`2016/12/${day}`] = [independent['2016/12/21'][0], control]
  }
  const row = [...independent['2016/12/21'][0]]
  if (unit.includes('股')) row[8] = '551'
  else row[9] = '12038'
  const table = { title: '上櫃股票行情（' + unit + '）', fields: quoteFields.otc, data: [row, control] }
  const reports: Record<string, unknown> = { '2016/12/20': { stat: 'ok', date: '20161220', tables: [table] } }
  replay({ daily, reports })
  const query = () => screenStocksTool.run({ ...dayInput, sort_by: 'volume_ratio' }, context)
  await expect(query()).rejects.toThrow(/unit.*2016-12-20/i)
  delete reports['2016/12/20']
  expect(await query()).toMatchObject({ results: [{ volume_ratio: 1 }, { volume_ratio: 1 }] })
})

it('does not use a non-traded reference as the daily match for a traded monthly close', async () => {
  const daily = structuredClone(independent)
  daily['2016/12/21'] = [['2636', '台驊', '21.90', '0', '---', '---', '---', '21.90', '0', '0', '0']]
  replay({ daily })
  const query = () => getHistoryTool.run({ ...window2636, precision: 'daily' }, context)
  await expect(query()).rejects.toThrow(/2636.*2016-12-21.*dailyQuotes/)
  daily['2016/12/21'] = independent['2016/12/21']
  await expect(query()).resolves.toMatchObject({ summary: { total_turnover: 81574944 } })
})

it.each([1, 193])('allows %i single-share trades in a daily report', async (shares) => {
  const daily = structuredClone(independent)
  const row = daily['2016/12/21'][0]
  row[8] = row[10] = String(shares)
  row[9] = shares === 1 ? '22' : '4227'
  replay({ daily })
  expect(await getHistoryTool.run({ ...window2636, precision: 'daily' }, context)).toMatchObject({
    partial_history: false, bars: [{}, { volume: shares, trades: shares }, {}, {}],
  })
})

it('keeps a missing issuer distinct from a market holiday and retries the same session', async () => {
  const daily = structuredClone(independent)
  daily['2016/12/21'][0][0] = '9999'
  replay({ former: otc.slice(0, 2), daily })
  const input = { ...window2636, moving_averages: [4] }
  const tool = withQuality(getHistoryTool)
  for (const include_quality of [false, true]) {
    const result = await tool.run({ ...input, start: '2016-12-21', include_quality }, context)
    expect(result).toMatchObject({ partial_history: true, summary: null })
    expect(result.notes).toContainEqual(expect.stringMatching(/2016-12-21.*missing/i))
  }
  const last = await tool.run({ ...input, start: input.end }, context)
  expect(last).toMatchObject({ partial_history: false, summary: { reference_date: '2016-12-22', change_percent: -0.9 } })
  expect((last.bars as object[])[0]).not.toHaveProperty('moving_averages')
  daily['2016/12/21'] = independent['2016/12/21']
  expect(await tool.run({ ...input, start: '2016-12-21', include_quality: true }, context)).toMatchObject({
    partial_history: false, recovered_sessions: [{ date: '2016-12-21' }], summary: { trading_days: 3, change_percent: 1.15 },
  })
})

it.each([[2, '20.90'], [4, '22.08'], [5, '21.85'], [6, '0'], [2, '21.80'], [3, '-0.15']] as const)(
  'rejects an inconsistent recovery column %i (%s) and rechecks the corrected source', async (field, value) => {
    const daily = structuredClone(independent)
    daily['2016/12/21'][0][field] = value
    replay({ former: otc.slice(0, 2), daily })
    const tool = withQuality(getHistoryTool)
    const input = { ...window2636, moving_averages: [5] }
    for (const start of ['2016-12-22', window2636.start]) {
      const result = await tool.run({ ...input, start, include_quality: start === window2636.start }, context)
      expect(result).toMatchObject({ partial_history: true, summary: null })
      expect(result).not.toHaveProperty('recovered_sessions')
      expect(result.notes).toContainEqual(expect.stringMatching(/2016-12-21.*dailyQuotes|dailyQuotes.*2016-12-21/))
      for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
    }
    daily['2016/12/21'] = independent['2016/12/21']
    expect(await tool.run({ ...input, include_quality: true }, context)).toMatchObject({
      partial_history: false, summary: { trading_days: 4, change_percent: 1.62 },
      bars: [{}, { close: 21.9 }, {}, { moving_averages: { ma5: 21.9 } }],
    })
  })

it.each(['除息', 'X0.00'])('does not infer a previous close from a non-comparable change %s', async (change) => {
  const daily = structuredClone(independent)
  daily['2016/12/21'][0][3] = change
  replay({ former: otc.slice(0, 2), daily })
  const result = await getHistoryTool.run({ ...window2636, start: '2016-12-22' }, context)
  expect(result).toMatchObject({ partial_history: false, summary: { reference_close: 21.9, change_percent: 0.46 } })
})

it.each(['wrong company', 'wrong company and amount', 'blank', 'duplicate'])('rejects %s before replacing monthly amounts and recovers on retry', async (fault) => {
  const daily = structuredClone(independent)
  const row = daily['2016/12/20'][0]
  if (fault === 'duplicate') daily['2016/12/20'].push([...row.slice(0, 9), '12345', row[10]])
  else row[1] = fault === 'blank' ? '' : '同碼新公司'
  if (fault.includes('amount')) row[9] = '9,000,000,000'
  replay({ daily })
  const tool = withQuality(getHistoryTool)
  const input = { ...window2636, precision: 'daily' }
  for (const include_quality of [false, true]) {
    await expect(tool.run({ ...input, include_quality }, context)).rejects.toThrow(/2636.*2016-12-20/)
  }
  daily['2016/12/20'] = independent['2016/12/20']
  for (const include_quality of [true, false]) {
    expect(await tool.run({ ...input, include_quality }, context)).toMatchObject({
      precision: 'daily', summary: { total_turnover: 81_574_944 }, bars: [{ volume: 472_303, trades: 227 }, {}, {}, {}],
    })
  }
  expect(await tool.run(window2636, context)).toMatchObject({ precision: 'rounded', summary: { total_turnover: 81_574_605 } })
})

it.each([' ', '　', '\u00a0', '&nbsp;', '&#160;', '&#xA0;', '<br>', '&NonBreakingSpace;', '&ThickSpace;',
  '&ZeroWidthSpace;', '&#x200B;', '\u200b', '&#8203;', '&zwj;', '&zwnj;',
].flatMap((separator) => [false, true].map((reversed) => ({
  separator, reversed,
}))))('checks equivalent TPEx titles before using daily amounts ($separator, reversed=$reversed)', async ({ separator, reversed }) => {
  const original = { title: '上櫃股票行情', fields: quoteFields.otc, data: independent['2016/12/20'] }
  const copy = structuredClone(original)
  original.title = `上櫃股票${separator}行情`
  expect(copy.data[0][9]).toBe('10,304,197')
  copy.data[0][9] = '9,000,000,000'
  const report = { stat: 'ok', date: '20161220', tables: reversed ? [copy, original] : [original, copy] }
  const { calls } = replay({ daily: independent, reports: { '2016/12/20': report } })
  const tool = withQuality(getHistoryTool)
  const run = (quality: object) => tool.run({ ...window2636, precision: 'daily', ...quality }, context)
  const downloads = () => calls.filter((url) => url.searchParams.get('date') === '2016/12/20').length
  const off = {}
  const on = { include_quality: true }
  await expect(run(reversed ? on : off)).rejects.toThrow(/2636.*2016-12-20.*dailyQuotes/)
  expect(downloads()).toBe(1)
  await expect(run(reversed ? off : on)).rejects.toThrow(/2636.*2016-12-20.*dailyQuotes/)
  expect(downloads()).toBe(2)
  report.tables = reversed ? [original] : [{ ...copy, title: '管理股票' }, original, structuredClone(original)]
  for (const include_quality of [!reversed, reversed]) {
    expect(await run({ include_quality })).toMatchObject({ partial_history: false, summary: { total_turnover: 81_574_944 } })
    expect(downloads()).toBe(3)
  }
})

it.each(['original first', 'copy first', 'wrong title', 'space', 'wide space', 'line break'])('rejects conflicting TPEx daily reports and retries, %s', async (fault) => {
  const original = { title: '上櫃股票行情', fields: quoteFields.otc, data: independent['2016/12/20'] }
  const copy = structuredClone(original)
  if (fault === 'space') original.title = '上櫃股票 行情'
  if (fault === 'wide space') original.title = '上櫃股票　行情'
  if (fault === 'line break') original.title = '上櫃股票<br>行情'
  copy.data[0][9] = '9,000,000,000'
  const report = {
    stat: 'ok', date: '20161220', title: fault === 'wrong title' ? '105年12月19日 上櫃股票行情' : '上櫃股票行情',
    tables: fault === 'wrong title' ? [original] : ['copy first', 'wide space'].includes(fault) ? [copy, original] : [original, copy],
  }
  const { calls } = replay({ daily: independent, reports: { '2016/12/20': report } })
  const tool = withQuality(getHistoryTool)
  const input = { ...window2636, precision: 'daily' }
  for (const include_quality of [false, true]) {
    await expect(tool.run({ ...input, include_quality }, context)).rejects.toThrow(/2636.*2016-12-20.*dailyQuotes/)
  }
  report.title = '105年12月20日 上櫃股票行情'
  report.tables = [{ ...copy, title: '管理股票' }, original, structuredClone(original)]
  for (const include_quality of [true, false]) {
    expect(await tool.run({ ...input, include_quality }, context)).toMatchObject({ summary: { total_turnover: 81_574_944 } })
  }
  expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/20')).toHaveLength(3)
  expect(await tool.run(window2636, context)).toMatchObject({ precision: 'rounded', summary: { total_turnover: 81_574_605 } })
})

it.each([true, false])('checks duplicate turnover fields throughout the TPEx header, correct first=%s', async (first) => {
  const row = [...independent['2016/12/20'][0]]
  const fields = [...quoteFields.otc, '成交金額(元)']
  row.push(row[9])
  row[first ? 11 : 9] = '9,000,000,000'
  const report = { stat: 'ok', date: '20161220', tables: [{ title: '上櫃股票行情', fields, data: [row] }] }
  const { calls } = replay({ daily: independent, reports: { '2016/12/20': report } })
  const run = (include_quality: boolean) => withQuality(getHistoryTool).run({ ...window2636, precision: 'daily', include_quality }, context)
  for (const flag of [false, true]) await expect(run(flag)).rejects.toThrow(/2636.*2016-12-20.*dailyQuotes.*成交金額/)
  row[9] = first ? '10,304,197' : '--'
  row[11] = '10304197'
  for (const flag of [true, false]) expect(await run(flag)).toMatchObject({ summary: { total_turnover: 81_574_944 } })
  expect(calls.filter((url) => url.searchParams.get('date') === '2016/12/20')).toHaveLength(3)
})

function transferDayReport(close: string) {
  const data = [['2636', '台驊控股', '1,500,071', '623', '33,491,568', '22.45', '22.80', '21.90', close, 'X', '0.00']]
  return { stat: 'OK', date: '20161222', tables: [{ title: '每日收盤行情(全部)', fields: quoteFields.tse, data }] }
}

it('checks the next comparable close before using a recovered transfer day for prices or technicals', async () => {
  const reports = { '20161222': transferDayReport('22.80') }
  const { calls } = replay({ after: tse.slice(1), reports })
  const history = withQuality(getHistoryTool)
  const analysis = withQuality(getTechnicalAnalysisTool)
  const last = { ...window2636, start: window2636.end, moving_averages: [2] }
  const full = { ...window2636, moving_averages: [5] }
  const technical = { symbol: '2636', date: last.end, adjusted: false }
  for (const input of [last, full]) {
    const result = await history.run({ ...input, include_quality: input === full }, context)
    expect(result).toMatchObject({ partial_history: true, summary: null })
    expect(result.notes).toContainEqual(expect.stringMatching(/2016-12-22.*MI_INDEX.*2016-12-23/))
    expect(result).not.toHaveProperty('recovered_sessions')
    for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
  }
  await expect(analysis.run(technical, context)).rejects.toThrow(/2016-12-22.*2016-12-23/)
  reports['20161222'] = transferDayReport('22.20')
  expect(await history.run({ ...last, include_quality: true }, context)).toMatchObject({
    summary: { reference_close: 22.2, change_percent: -0.9 }, bars: [{ moving_averages: { ma2: 22.1 } }],
  })
  expect(await history.run(full, context)).toMatchObject({
    summary: { trading_days: 4, change_percent: 1.62 }, bars: [{}, {}, {}, { moving_averages: { ma5: 21.9 } }],
  })
  expect(await analysis.run({ ...technical, include_quality: true }, context)).toMatchObject({
    change_percent: -0.9, daily: { moving_averages: expect.arrayContaining([
      expect.objectContaining({ period: 5, value: 21.9, bias_percent: 0.46 }),
    ]) },
  })
  expect(calls.filter((url) => url.pathname.endsWith('MI_INDEX'))).toHaveLength(4)
})

it.each(['X0.00', '除息'])('does not infer a transfer price from a non-comparable later change (%s)', async (change) => {
  const after = structuredClone(tse.slice(1))
  after[0][7] = change
  const { calls } = replay({ after, reports: { '20161222': transferDayReport('22.80') } })
  const result = await getHistoryTool.run(window2636, context)
  expect(result.partial_history).toBe(false)
  expect(result.bars).toContainEqual(expect.objectContaining({ date: '2016-12-22', close: 22.8 }))
  expect(calls.filter((url) => url.pathname.endsWith('MI_INDEX')).map((url) => url.searchParams.get('date'))).toEqual(['20161222'])
})

it('keeps the missing destination segment partial without requesting sessions beyond the end date', async () => {
  const { calls } = replay({ after: tse.slice(1) })
  const result = await getHistoryTool.run({ ...window2636, end: '2016-12-22' }, context)
  expect(result).toMatchObject({ partial_history: true, summary: null })
  expect(result.notes).toContainEqual(expect.stringMatching(/tse.*missing.*2016-12-22/))
  expect(calls.some((url) => url.searchParams.get('date') === '20161223')).toBe(false)
})

it('checks the next TPEx change even when the previous close agrees with the recovered row', async () => {
  const daily = structuredClone(independent)
  daily['2016/12/20'][0][2] = '21.95'
  daily['2016/12/20'][0][3] = '+0.30'
  replay({ former: [otc[0], otc[2]], daily })
  const input = { ...window2636, moving_averages: [5] }
  const result = await getHistoryTool.run(input, context)
  expect(result).toMatchObject({ partial_history: true, summary: null })
  expect(result.notes).toContainEqual(expect.stringMatching(/2016-12-20.*dailyQuotes.*2016-12-21/))
  expect(result).not.toHaveProperty('recovered_sessions')
  daily['2016/12/20'] = independent['2016/12/20']
  expect(await withQuality(getHistoryTool).run({ ...input, include_quality: true }, context)).toMatchObject({
    partial_history: false, bars: [{ close: 21.75 }, {}, {}, { moving_averages: { ma5: 21.9 } }],
  })
})

it.each([
  'first', 'second', 'three', 'weekend', 'invalid change', 'invalid count', 'staged repair',
  'blank change', 'placeholder change', 'missing change', 'zero amount', 'invalid high', 'invalid open',
  'repair amount first', 'repair change first',
])('rechecks both disputed daily closes after consecutive recoveries (%s)', async (variant) => {
  const weekend = variant === 'weekend'
  const three = variant === 'three'
  const left = weekend ? '2016/12/16' : '2016/12/20'
  const right = '2016/12/21'
  const start = left.replaceAll('/', '-')
  const former = structuredClone(otc.slice(0, 1))
  const daily: Record<string, string[][]> = structuredClone(independent)
  if (weekend) {
    former[0][0] = '105/12/15'
    daily[left] = daily['2016/12/20']
    daily['2016/12/17'] = []
    daily['2016/12/18'] = []
    daily['2016/12/19'] = [['2636', '台驊', '---', '---', '---', '---', '---', '---', '0', '0', '0']]
    daily['2016/12/20'] = []
  }
  if (three) {
    former[0][0] = '105/12/16'
    daily['2016/12/19'] = [['2636', '台驊', '21.65', '0', '22.50', '22.50', '21.65', '22.1', '1013000', '22390000', '499']]
  }
  const next = structuredClone(daily[right])
  expect(next[0].slice(2, 6)).toEqual(['21.90', '+0.15', '21.75', '22.05'])
  expect(next[0][9]).toBe('12,038,142')
  const wrong = variant === 'second' ? right : left
  const good = structuredClone(daily[wrong])
  expect(good[0].slice(0, 3)).toEqual(['2636', '台驊', wrong === right ? '21.90' : '21.75'])
  if (wrong === right) daily[right][0][2] = '21.80'
  else {
    daily[left][0][2] = '21.95'
    daily[left][0][3] = '+0.30'
  }
  if (variant === 'blank change' || variant === 'repair change first') daily[right][0][3] = ''
  if (variant === 'placeholder change') daily[right][0][3] = '---'
  if (variant === 'missing change') delete daily[right][0][3]
  if (variant === 'zero amount' || variant === 'repair amount first') daily[right][0][9] = '0'
  if (variant === 'invalid high') daily[right][0][5] = '21.00'
  if (variant === 'invalid open') daily[right][0][4] = '-1'
  if (variant === 'invalid change' || variant === 'staged repair') daily[right][0][3] = '0.15x'
  if (variant === 'invalid count') daily[right][0][8] = '1'
  const { calls } = replay({ former, daily })
  const history = withQuality(getHistoryTool)
  const analysis = withQuality(getTechnicalAnalysisTool)
  const input = { ...window2636, start, moving_averages: [5] }
  const technical = { symbol: '2636', date: input.end, adjusted: false }
  const downloads = () => [left, right].map((day) => calls.filter((url) => url.searchParams.get('date') === day).length)
  const reverse = wrong === right || ['invalid count', 'invalid high', 'placeholder change'].includes(variant)
  for (const first of [true, false]) {
    const flags = first === reverse ? { include_quality: true } : {}
    const checkTechnical = () => expect(analysis.run({ ...technical, ...flags }, context)).rejects.toThrow(/dailyQuotes/)
    if (reverse) await checkTechnical()
    const result = await history.run({ ...input, ...flags }, context)
    expect(result).toMatchObject({ partial_history: true, summary: null, bars: [{ date: '2016-12-22' }, { date: '2016-12-23' }] })
    if (three) expect(result.recovered_sessions).toMatchObject([{ date: '2016-12-19' }])
    else expect(result).not.toHaveProperty('recovered_sessions')
    for (const day of [start, '2016-12-21']) expect(result.notes).toContainEqual(expect.stringContaining(`2636 on ${day} from dailyQuotes`))
    for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
    if (!reverse) await checkTechnical()
    expect(downloads()).toEqual(first ? [2, 2] : [4, 4])
    if (variant.includes('repair')) daily[right] = next
  }
  daily[right] = next
  daily[wrong] = good
  for (const include_quality of [!reverse, reverse]) {
    const checkTechnical = async () => expect(await analysis.run({ ...technical, include_quality }, context)).toMatchObject({
      daily: { moving_averages: expect.arrayContaining([expect.objectContaining({ period: 5, value: 21.9, bias_percent: 0.46 })]) },
    })
    if (reverse) await checkTechnical()
    expect(await history.run({ ...input, include_quality }, context)).toMatchObject({
      partial_history: false, summary: { reference_close: 21.65, change_percent: 1.62, trading_days: 4 },
      recovered_sessions: expect.arrayContaining([expect.objectContaining({ date: start }), expect.objectContaining({ date: '2016-12-21' })]),
      bars: [{ close: 21.75 }, { close: 21.9 }, {}, { moving_averages: { ma5: 21.9 } }],
    })
    if (!reverse) await checkTechnical()
    expect(downloads()).toEqual([5, 5])
  }
  expect(calls.some((url) => (url.searchParams.get('date') ?? '').replaceAll('/', '') > '20161223')).toBe(false)
})

it('evicts a compact daily bar when the next report disqualifies the recovered close', async () => {
  const daily = structuredClone(independent)
  daily['2016/12/20'][0].splice(2, 2, '21.95', '+0.30')
  daily['2016/12/21'][0].pop()
  replay({ former: otc.slice(0, 1), daily })
  const close = async () => (await loadDayBars('otc', '2016-12-20'))?.get('2636')?.close
  expect(await close()).toBe(21.95)
  const result = await getHistoryTool.run(window2636, context)
  expect(result).toMatchObject({ partial_history: true, summary: null })
  Object.assign(daily, independent)
  expect(await close()).toBe(21.75)
})

it.each(['missing column', 'single placeholder', 'short row', 'rounded amount', 'rejected earlier day'])(
  'retries dependent transfer prices after a rejected report (%s)', async (fault) => {
    const single = fault === 'single placeholder'
    const earlier = fault === 'rejected earlier day'
    const daily = structuredClone(independent)
    const left = daily['2016/12/20'][0]
    const right = daily['2016/12/21'][0]
    const fields = [...quoteFields.otc]
    expect([left[2], left[3], right[2], right[3], right[9], right.length]).toEqual(['21.75', '+0.10', '21.90', '+0.15', '12,038,142', 11])
    const table = { title: '上櫃股票行情', fields, data: [right] }
    const reports: Record<string, unknown> = { '2016/12/21': { stat: 'ok', date: '20161221', tables: [table] } }
    if (earlier) left[9] = '0'
    if (earlier || single) right[2] = '21.80'
    else {
      left[2] = '21.95'
      left[3] = '+0.30'
    }
    if (single) right[3] = '---'
    if (fault === 'missing column') {
      expect(fields.splice(3, 1)).toEqual(['漲跌'])
      right.splice(3, 1)
    }
    if (fault === 'short row') expect(right.pop()).toBe('193')
    if (fault === 'rounded amount') {
      table.title += '（成交金額單位：新臺幣1千元）'
      right[9] = '12038'
    }
    const { calls } = replay({ former: otc.slice(0, single ? 2 : 1), daily, reports })
    const input = { ...window2636, start: earlier ? '2016-12-22' : window2636.start, moving_averages: [5] }
    const history = withQuality(getHistoryTool)
    for (const [step, flag] of [undefined, true, true, false].entries()) {
      if (step === 2) {
        delete reports['2016/12/21']
        Object.assign(daily, independent)
      }
      const result = await history.run({ ...input, include_quality: flag }, context)
      if (step < 2) {
        expect(result).toMatchObject({ partial_history: true, summary: null })
        expect(result).not.toHaveProperty('recovered_sessions')
        const days = single ? ['2016-12-20', '2016-12-22', '2016-12-23'] : ['2016-12-22', '2016-12-23']
        expect(result.bars).toMatchObject(days.map((date) => ({ date })))
        for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
        for (const date of single ? [dec21] : ['2016-12-20', dec21]) {
          expect(result.notes).toContainEqual(expect.stringContaining('2636 on ' + date + ' from dailyQuotes'))
        }
      } else {
        expect(result).toMatchObject({
          partial_history: false, summary: { reference_close: earlier ? 21.90 : 21.65, change_percent: earlier ? 0.46 : 1.62 },
          bars: earlier ? [{}, { moving_averages: { ma5: 21.9 } }] : [{ close: 21.75 }, { close: 21.9 }, {}, { moving_averages: { ma5: 21.9 } }],
        })
      }
      for (const day of single ? ['2016/12/21'] : ['2016/12/20', '2016/12/21']) {
        expect(calls.filter((url) => url.searchParams.get('date') === day)).toHaveLength([1, 2, 3, 3][step])
      }
    }
  }
)

it.each(['empty', 'zero', 'weekend'])('checks a restored close across confirmed non-trading sessions (%s)', async (gap) => {
  const extended = gap === 'weekend'
  const day = extended ? '2016/12/16' : '2016/12/19'
  const former = [[extended ? '105/12/15' : '105/12/16', ...otc[0].slice(1)], otc[2]]
  const wrong = structuredClone(independent['2016/12/20'])
  wrong[0][2] = '21.95'
  wrong[0][3] = '+0.30'
  const zero = [['2636', '台驊', '---', '---', '---', '---', '---', '---', '0', '0', '0']]
  const daily: Record<string, string[][]> = { '2016/12/19': [], '2016/12/20': gap === 'empty' ? [] : zero, [day]: wrong }
  const { calls } = replay({ former, daily })
  const history = withQuality(getHistoryTool)
  const analysis = withQuality(getTechnicalAnalysisTool)
  const input = { ...window2636, start: day.replaceAll('/', '-'), moving_averages: [5] }
  const technical = { symbol: '2636', date: input.end, adjusted: false }
  for (const include_quality of [false, true]) {
    const result = await history.run({ ...input, include_quality }, context)
    expect(result).toMatchObject({ partial_history: true, summary: null })
    expect(result.notes).toContainEqual(expect.stringMatching(/2636.*dailyQuotes.*2016-12-21/))
    expect(result).not.toHaveProperty('recovered_sessions')
    expect(result.bars).not.toContainEqual(expect.objectContaining({ date: input.start }))
    for (const bar of result.bars as object[]) expect(bar).not.toHaveProperty('moving_averages')
    await expect(analysis.run({ ...technical, include_quality }, context)).rejects.toThrow(/dailyQuotes.*2016-12-21/)
  }
  daily[day] = independent['2016/12/20']
  for (const include_quality of [true, false]) {
    expect(await history.run({ ...input, include_quality }, context)).toMatchObject({
      partial_history: false, recovered_sessions: [{ date: input.start }], summary: { change_percent: 1.62 },
      bars: [{ close: 21.75 }, {}, {}, { moving_averages: { ma5: 21.9 } }],
    })
    expect(await analysis.run({ ...technical, include_quality }, context)).toMatchObject({
      daily: { moving_averages: expect.arrayContaining([expect.objectContaining({ period: 5, value: 21.9, bias_percent: 0.46 })]) },
    })
  }
  expect(calls.filter((url) => url.searchParams.get('date') === day)).toHaveLength(5)
})

it.each([1, 2])('reconstructs missing TPEx session %i only from the dated market report', async (removed) => {
  replay({ former: otc.filter((_, i) => i !== removed), daily: independent })
  const result = await getHistoryTool.run({ ...window2636, moving_averages: [5] }, context)
  expect(result).toMatchObject({
    partial_history: false,
    recovered_sessions: [{ date: removed === 1 ? '2016-12-20' : '2016-12-21', market: 'otc', dataset: 'dailyQuotes' }],
    bars: [{ close: 21.75 }, { close: 21.9 }, { close: 22.2 }, { close: 22, moving_averages: { ma5: 21.9 } }],
    summary: { reference_close: 21.65, trading_days: 4, change_percent: 1.62 },
  })
  const next = await getHistoryTool.run({ ...window2636, start: '2016-12-22' }, context)
  expect(next).toMatchObject({ partial_history: false, summary: { reference_date: '2016-12-21', reference_close: 21.9, change_percent: 0.46 } })
})

it('does not join a reused code to the previous issuer', async () => {
  replay({ current: '新公司' })
  await expect(getHistoryTool.run(window2636, context)).rejects.toThrow(/identity/i)
})

it('refuses to claim uninterrupted market coverage before the transfer register starts', async () => {
  replay()
  await expect(getHistoryTool.run({ symbol: '2636', start: '2000-12-01', end: '2000-12-20' }, context)).rejects.toThrow(/coverage/i)
})

it('keeps a new listing with no previous close and no verified transfer', async () => {
  replay()
  const result = await getHistoryTool.run({ ...window2636, symbol: '7901' }, context)
  expect(result).toMatchObject({ partial_history: false, summary: { trading_days: 2, reference_date: '2016-12-22', reference_close: 22.2 } })
})

it.each([
  ['3024', '憶聲電子', '憶聲', 10.15, 10.25],
  ['3011', '今晧', '今皓', 7.65, 7.67],
  ['3046', '建\uee67', '建碁', 46, 47.6],
] as const)('keeps the directory and exchange names for %s across both history consumers', async (code, name, title, prior, close) => {
  stubFetch({
    'openapi.tdcc.com.tw': () => [{ 證券代號: code, 證券名稱: name, 市場別: '上市', 證券狀態: '正常' }],
    'www.twse.com.tw': (url) => url.pathname.endsWith('STOCK_DAY') && url.searchParams.get('date') === '20261201'
      ? { stat: 'OK', title: `115年12月 ${code} ${title} 各日成交資訊`, data: [
        ['115/12/17', '', '', '', '', '', prior.toFixed(2), '', ''], ['115/12/18', '', '', '', '', '', close.toFixed(2), '', ''],
      ] } : { stat: '很抱歉，沒有符合條件的資料!' },
  })
  const identity = { code, name, partial_history: false, listing_names: [{ market: 'tse', name: title, month: '2026-12' }] }
  const end = '2026-12-18'
  expect(await getHistoryTool.run({ symbol: code, start: '2026-12-17', end, adjusted: false }, context))
    .toMatchObject({ ...identity, bars: [{ close: prior }, { close }] })
  expect(await getTechnicalAnalysisTool.run({ symbol: code, date: end, adjusted: false }, context))
    .toMatchObject({ ...identity, date: end, close })
})

const transfers = [
  { code: '4912', name: '聯德控股-KY', former: 'F-聯德', month: '2015-05', days: [18, 19, 20, 21, 22], closes: [77.6, 83, 85.7, 84.6, 85.8], change: 10.57, last: 1.42 },
  { code: '4927', name: '泰鼎-KY', former: 'F-泰鼎', month: '2015-09', days: [4, 7, 8, 9], closes: [36.55, 37.6, 37.9, 38.7], change: 5.88, last: 2.11 },
  { code: '1256', name: '鮮活果汁-KY', former: 'F-鮮活', month: '2016-03', days: [15, 16, 17, 18], closes: [140, 135, 131, 126], change: -10, last: -3.82 },
]

function transferPages(sample: typeof transfers[number], former = sample.former) {
  const { code, name, month, days, closes } = sample
  const label = `${Number(month.slice(0, 4)) - 1911}/${month.slice(-2)}`
  const dates = days.map(day => `${month}-${String(day).padStart(2, '0')}`)
  const rows = dates.map((date, i) => [label + '/' + date.slice(-2), '', '', '', '', '', closes[i].toFixed(2), i === days.length - 2 ? 'X0.00' : '', ''])
  const { calls } = stubFetch({
    'openapi.tdcc.com.tw': () => [{ 證券代號: code, 證券名稱: name, 市場別: '上市', 證券狀態: '正常' }],
    'www.twse.com.tw': (url) => url.searchParams.get('date') === month.replace('-', '') + '01'
      ? { stat: 'OK', title: `${label.replace('/', '年')}月 ${code} ${name} 各日成交資訊`, data: rows.slice(-2) }
      : { stat: '很抱歉，沒有符合條件的資料!' },
    'www.tpex.org.tw': (url) => {
      const date = url.searchParams.get('date')!
      if (!url.pathname.endsWith('dailyQuotes')) return {
        stat: 'ok', code, name: former, tables: [{ data: date === month.replace('-', '/') + '/01' ? rows.slice(0, -2) : [] }],
      }
      const close = closes[dates.indexOf(date.replaceAll('/', '-'))]
      const price = String(close)
      const data = [[code, former, price, 'X0.00', price, price, price, price, '100', String(close * 100), '2']]
      return { stat: 'ok', date: date.replaceAll('/', ''), tables: [{ fields: quoteFields.otc, data }] }
    },
  })
  return { calls, dates, input: { symbol: code, start: dates[1], end: dates.at(-1)!, adjusted: false } }
}

it.each(transfers)('reconciles the former TPEx name for $code with daily closes on both markets', async (sample) => {
  const { dates, input } = transferPages(sample)
  const expected = {
    partial_history: false,
    bars: dates.slice(1).map((date, index) => ({ date, close: sample.closes[index + 1] })),
    summary: { reference_date: dates[0], reference_close: sample.closes[0], change_percent: sample.change },
    listing_names: expect.arrayContaining([expect.objectContaining({ market: 'otc', name: sample.former })]),
  }
  expect(await getHistoryTool.run(input, context)).toMatchObject(expected)
  expect(await getHistoryTool.run({ ...input, precision: 'daily' }, context)).toMatchObject({ ...expected, precision: 'daily' })
  expect(await getHistoryTool.run(input, context)).toMatchObject(expected)
})

it.each(transfers)('keeps the $code price summary independent of an unrelated former-market page', async (sample) => {
  const { input, calls } = transferPages(sample, '同碼其他公司')
  const lastDay = { ...input, start: input.end }
  for (const market of [undefined, 'tse'] as const) {
    expect(await getHistoryTool.run({ ...lastDay, market }, context)).toMatchObject({
      partial_history: false, markets: ['tse'], summary: { change_percent: sample.last, trading_days: 1 },
    })
  }
  expect(calls.some((url) => url.pathname.endsWith('tradingStock'))).toBe(false)
  const withAverage = await getHistoryTool.run({ ...lastDay, moving_averages: [5] }, context)
  expect(withAverage).toMatchObject({ partial_history: false, summary: { change_percent: sample.last } })
  expect(withAverage.notes).toContainEqual(expect.stringMatching(/identity/))
  expect(await getHistoryTool.run(input, context)).toMatchObject({ partial_history: true, summary: null })
})
