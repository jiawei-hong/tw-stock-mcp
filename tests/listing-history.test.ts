import { resetHistoryCache } from '../src/core/history.js'
import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { listedMarket, transferOf } from '../src/core/listings.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getHistoryTool } from '../src/tools/get-history.js'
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
  resetHistoryCache()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function replay({ former = otc, after = tse, name = '台驊', title = '105年12月 2636 台驊控股 各日成交資訊', current = '台驊控股', daily = {} as Record<string, string[][]> } = {}) {
  stubFetch({
    'openapi.tdcc.com.tw': () => [
      { 證券代號: '2636', 證券名稱: current, 市場別: '上市', 證券狀態: '正常' },
      { 證券代號: '3528', 證券名稱: '安馳', 市場別: '上市', 證券狀態: '正常' },
      { 證券代號: '7901', 證券名稱: '新股', 市場別: '上市', 證券狀態: '正常' },
    ],
    'www.twse.com.tw': (url) => {
      if (!url.pathname.endsWith('STOCK_DAY')) return { stat: '很抱歉，沒有符合條件的資料!' }
      const date = url.searchParams.get('date')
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

it.each([{ rows: [] }, { rows: [['2636', '台驊', '---', '---', '---', '---', '---', '---', '0', '0', '0']] }])(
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
      const data = [[code, former, String(close), 'X0.00', '', '', '', '', '100', String(close * 100), '2']]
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
