import type { PriceAdjustment } from '../src/core/adjust.js'
import { advanceDeclineRatio, countBreadth, statesByDay } from '../src/core/breadth.js'
import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { resetDividendsCache } from '../src/core/dividends.js'
import { resetFundamentalsCache } from '../src/core/fundamentals.js'
import { resetHistoryCache } from '../src/core/history.js'
import { resetMarketBarsCache } from '../src/core/market-bars.js'
import type { TechnicalBar } from '../src/core/technicals.js'
import { type JsonSchema, validate } from '../src/mcp/schema.js'
import { getMarketBreadthTool } from '../src/tools/get-market-breadth.js'
import { quoteFields, shareTable, splitTable, stubFetch } from './fixtures.js'

/** `count` weekdays up to and including Thursday 2026-11-26, newest first. */
const weekdays = (count: number) =>
  Array.from({ length: count * 2 }, (_, back) => new Date(Date.UTC(2026, 10, 26 - back)))
    .filter((day) => day.getUTCDay() % 6 !== 0)
    .map((day) => day.toISOString().slice(0, 10))
    .slice(0, count)

describe('statesByDay and countBreadth', () => {
  /** Days newest first from closes by code, oldest first; high and low 1 either side; null = no trade. */
  const market = (closes: Record<string, (number | null)[]>) => {
    const length = Object.values(closes)[0].length
    return weekdays(length).map((date, age) => ({
      date,
      bars: [new Map<string, TechnicalBar>(Object.entries(closes).flatMap(([code, list]) => {
        const close = list[length - 1 - age]
        return close === null ? [] : [[code, { close, high: close + 1, low: close - 1, volume: 1000 }] as const]
      }))],
    }))
  }
  const rising = (count: number) => Array.from({ length: count }, (_, index) => 100 + index)
  const latest = (days: ReturnType<typeof market>, adjustments = new Map<string, PriceAdjustment[]>(), year = false) =>
    countBreadth(statesByDay(days, adjustments, 1)[0].states.values(), year)

  it('counts each common stock once, and nothing else', () => {
    const days = market({ '1101': rising(60), '1102': rising(60).reverse(), '1103': Array(60).fill(50), '0050': rising(60), '030156': rising(60) })
    expect(latest(days)).toEqual({
      stocks: 3, advancers: 1, decliners: 1, unchanged: 1,
      above_ma20_percent: 33.3, above_ma60_percent: 33.3, new_highs_60: 1, new_lows_60: 1,
      // These closes only tie the previous high or low. Sixty bars still lack a full 60-day prior range.
      donchian_20d: { eligible: 3, breakouts: 0, breakdowns: 0, breakout_percent: 0, breakdown_percent: 0 },
      donchian_60d: { eligible: 0, breakouts: 0, breakdowns: 0, breakout_percent: null, breakdown_percent: null },
    })
  })

  it('compares closes with each prior range and uses only eligible stocks for each percentage', () => {
    const days = market({
      '1101': [...Array(60).fill(100), 102],
      '1102': [...Array(60).fill(100), 98],
      '1103': [110, ...Array(59).fill(100), 102], // The oldest high blocks only the 60-day breakout.
      '1104': [...Array(40).fill(null), ...Array(20).fill(100), 102],
      '1105': [...Array(41).fill(null), ...Array(19).fill(100), 98],
    })
    expect(latest(days)).toMatchObject({
      donchian_20d: { eligible: 4, breakouts: 3, breakdowns: 1, breakout_percent: 75, breakdown_percent: 25 },
      donchian_60d: { eligible: 3, breakouts: 1, breakdowns: 1, breakout_percent: 33.3, breakdown_percent: 33.3 },
    })
  })

  it('excludes incomplete prior ranges without requiring the current high or low', () => {
    const days = market({ '1101': [...Array(60).fill(100), 102] })
    days[0].bars[0].set('1101', { close: 102, high: null, low: null, volume: 1000 })
    days[40].bars[0].set('1101', { close: 100, high: null, low: 99, volume: 1000 })
    expect(latest(days)).toMatchObject({
      donchian_20d: { eligible: 1, breakouts: 1, breakout_percent: 100 },
      donchian_60d: { eligible: 0, breakouts: 0, breakout_percent: null },
    })
    days[1].bars[0].set('1101', { close: 100, high: 101, low: null, volume: 1000 })
    expect(latest(days).donchian_20d.eligible).toBe(0)
  })

  it('leaves stocks with a short history out of what needs a longer one', () => {
    const short = [...Array<null>(40).fill(null), ...rising(20)]
    expect(latest(market({ '1101': rising(60).reverse(), '1102': short }))).toMatchObject({ stocks: 2, advancers: 1, above_ma20_percent: 50, above_ma60_percent: 0, new_highs_60: 0, new_lows_60: 1 })
    expect(latest(market({ '1102': rising(5) }))).toMatchObject({ above_ma20_percent: null, above_ma60_percent: null })
    // A first trading day has no previous close.
    expect(latest(market({ '1101': [100] }))).toMatchObject({ stocks: 1, advancers: 0, decliners: 0, unchanged: 0 })
  })

  it('does not count a tie with an earlier high as a new high', () => {
    const closes = rising(60)
    closes[59] = closes[58]
    expect(latest(market({ '1101': closes }))).toMatchObject({ unchanged: 1, new_highs_60: 0 })
  })

  it('compares with the last day the stock traded, and skips a day it did not', () => {
    const days = market({ '1101': [100, 101, null], '1102': [100, null, 99] })
    expect(latest(days)).toMatchObject({ stocks: 1, decliners: 1 })
  })

  it('does not count a stock going ex-dividend as falling', () => {
    // Flat at 33.1, then 31.1 on the day it goes ex: 33.1 x (31.1 / 33.1) comes out just below 31.1. 1102 falls for real.
    const days = market({ '1101': [...Array(59).fill(33.1), 31.1], '1102': [...Array(59).fill(33.1), 31.1] })
    const exDay: PriceAdjustment = { date: days[0].date, type: 'ex_dividend', cash_dividend: 2.0, stock_dividend_per_thousand_shares: 0, factor: 31.1 / 33.1 }
    expect(latest(days, new Map([['1101', [exDay]]]))).toMatchObject({ decliners: 1, unchanged: 1, above_ma20_percent: 0 })
  })

  it('adds the 240-day measures on request', () => {
    const days = market({ '1101': rising(240) })
    expect(latest(days, undefined, true)).toMatchObject({ above_ma240_percent: 100, new_highs_240: 1, new_lows_240: 0 })
    expect(latest(days)).not.toHaveProperty('above_ma240_percent')
  })
})

describe('advanceDeclineRatio', () => {
  it('sums ten days, and needs all of them', () => {
    const days = Array.from({ length: 11 }, (_, index) => ({ advancers: index === 0 ? 1000 : 30, decliners: 20 }))
    expect(advanceDeclineRatio(days.slice(0, 9), 8)).toBeNull()
    expect(advanceDeclineRatio(days, 9)).toBe(6.35)
    expect(advanceDeclineRatio(days, 10)).toBe(1.5)
    expect(advanceDeclineRatio(days.map(() => ({ advancers: 5, decliners: 0 })), 10)).toBeNull()
  })
})

describe('get_market_breadth', () => {
  const context = { signal: new AbortController().signal }
  const fmt = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 2 })
  const DAYS = weekdays(330)
  const roc = (iso: string) => `${Number(iso.slice(0, 4)) - 1911}/${iso.slice(5, 7)}/${iso.slice(8)}`
  const NO_DATA = { stat: '很抱歉，沒有符合條件的資料!' }
  // MI_INDEX quotes: volume 2, high 6, low 7, close 8. TPEx dailyQuotes: close 2, high 5, low 6, volume 8.
  const twseQuote = (code: string, close: number) => [code, code, '1,000', '10', '1,000', fmt(close), fmt(close), fmt(close), fmt(close), '+', '0.00', '', '', '', '', '']
  const tpexQuote = (code: string, close: number) => [code, code, fmt(close), '0', fmt(close), fmt(close), fmt(close), fmt(close), '1,000', '1,000', '10', '', '', '', '', '1,000', '', '', '']
  const EX_FIELDS = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息']

  /** 2330 rises 1 a day and 2303 falls; on TPEx 6488 falls. `tpexFrom` is how many of the latest days TPEx lacks. */
  function routes(options: { tpexFrom?: number; tpexMissing?: number[]; indexFails?: boolean; exRows?: string[][]; tse?: (age: number) => unknown[][] } = {}) {
    const { tpexFrom = 0, tpexMissing = [], indexFails = false, exRows, tse = (age: number) => [twseQuote('2330', 1000 - age), twseQuote('2303', 400 + age)] } = options
    return {
      'www.twse.com.tw': (url: URL) => {
        const date = url.searchParams.get('date') ?? ''
        if (url.pathname.endsWith('/TWT49U')) return exRows ? { stat: 'OK', fields: EX_FIELDS, data: exRows } : NO_DATA
        if (url.pathname.includes('/TAIEX/')) {
          if (indexFails) return new Response('gone', { status: 404 })
          const days = [...DAYS].reverse().filter((day) => day.replaceAll('-', '').startsWith(date.slice(0, 6)))
          return { stat: 'OK', data: days.map((day) => [roc(day), ...Array(4).fill(`${20_000 - DAYS.indexOf(day)}.00`)]) }
        }
        const age = DAYS.findIndex((day) => day.replaceAll('-', '') === date)
        return age < 0 ? NO_DATA : { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: tse(age) }] }
      },
      'www.tpex.org.tw': (url: URL) => {
        if (url.pathname.endsWith('/mopsfin_t187ap03_O')) return [{ Date: '1151125', SecuritiesCompanyCode: '6488', SecuritiesIndustryCode: '24' }]
        if (url.pathname.endsWith('/exDailyQ')) return { stat: 'ok', tables: [{ fields: [], data: [] }] }
        const date = url.searchParams.get('date')!.replaceAll('/', '')
        const age = DAYS.findIndex((day) => day.replaceAll('-', '') === date)
        return { date, stat: 'ok', tables: [{ fields: quoteFields.otc, title: '上櫃股票行情', data: age < tpexFrom || tpexMissing.includes(age) ? [] : [tpexQuote('6488', 500 + age)] }] }
      },
      'openapi.twse.com.tw': (url: URL) => (url.pathname.endsWith('/t187ap03_L') ? [{ 公司代號: '2330', 產業別: '24' }, { 公司代號: '2303', 產業別: '15' }].map((row) => ({ ...row, 出表日期: '1151125' })) : []),
    }
  }

  beforeEach(() => {
    for (const reset of [resetDailyQuotesCache, resetMarketBarsCache, resetHistoryCache, resetDividendsCache, resetFundamentalsCache]) reset()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-26T08:00:00Z')) // Thursday 16:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('returns ten days on both exchanges next to the index', async () => {
    const { calls } = stubFetch(routes())
    const result = await getMarketBreadthTool.run({}, context)
    const series = result.series as Record<string, unknown>[]
    expect(result).toMatchObject({ date: '2026-11-26', index: 'TAIEX', notes: [] })
    expect(result).not.toHaveProperty('industries')
    expect(series.map((day) => day.date)).toEqual(DAYS.slice(0, 10).reverse())
    expect(series.at(-1)).toEqual({
      date: '2026-11-26', index_close: 20_000, stocks: 3, advancers: 1, decliners: 2, unchanged: 0,
      above_ma20_percent: 33.3, above_ma60_percent: 33.3, new_highs_60: 1, new_lows_60: 2, ad_line: -10, adr_10: 0.5,
      donchian_20d: { eligible: 3, breakouts: 1, breakdowns: 2, breakout_percent: 33.3, breakdown_percent: 66.7 },
      donchian_60d: { eligible: 3, breakouts: 1, breakdowns: 2, breakout_percent: 33.3, breakdown_percent: 66.7 },
    })
    // The first day returned has its ratio too, and starts the line.
    expect(series[0]).toMatchObject({ ad_line: -1, adr_10: 0.5, index_close: 19_991, donchian_60d: { eligible: 3, breakouts: 1, breakdowns: 2 } })
    expect(validate(getMarketBreadthTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
    // 60 days for the average, 10 spare ones and the 9 days before the latest.
    expect(calls.filter((url) => url.pathname.endsWith('/MI_INDEX'))).toHaveLength(79)
    expect(calls.filter((url) => url.pathname.endsWith('/dailyQuotes'))).toHaveLength(79)
  })

  it('adds the year and the industries on request', async () => {
    stubFetch(routes())
    const result = await getMarketBreadthTool.run({ days: 1, include_240d: true, by_industry: true }, context)
    expect(result.series).toEqual([expect.objectContaining({ above_ma240_percent: 33.3, new_highs_240: 1, new_lows_240: 2 })])
    // 2330 and 6488 share 半導體業 across the exchanges.
    expect(result.industries).toMatchObject([
      { industry: '半導體業', stocks: 2, above_ma60_percent: 50, new_highs_240: 1, donchian_20d: { eligible: 2, breakout_percent: 50, breakdown_percent: 50 } },
      { industry: '航運業', stocks: 1, above_ma60_percent: 0, donchian_60d: { eligible: 1, breakout_percent: 0, breakdown_percent: 100 } },
    ])
    expect(validate(getMarketBreadthTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
  })

  it('requires intraday prices for each high or low window while retaining closes and the other extreme', async () => {
    const tse = (age: number) => {
      const up = twseQuote('2330', 1000 - age)
      const down = twseQuote('2303', 400 + age)
      if (age === 0) {
        up[7] = '700'
        down[6] = '700'
        down[7] = '--'
      }
      if (age === 60) up[6] = '--'
      return [up, down]
    }
    stubFetch(routes({ tse }))
    const result = await getMarketBreadthTool.run({ days: 1, market: 'tse', include_240d: true, by_industry: true }, context)
    expect(result.series).toMatchObject([{
      stocks: 2, advancers: 1, decliners: 1, above_ma240_percent: 50, adr_10: 1,
      new_highs_60: 2, new_highs_240: 1, new_lows_60: 1, new_lows_240: 1,
    }])
    expect(result.industries).toMatchObject([
      { industry: '半導體業', new_highs_60: 1, new_highs_240: 0, new_lows_240: 1 },
      { industry: '航運業', new_highs_60: 1, new_highs_240: 1, new_lows_240: 0 },
    ])
    const notes = (result.notes as string[]).join(' ')
    for (const field of ['new_lows_60', 'new_highs_240', 'new_lows_240']) expect(notes).toContain(field)
    expect(notes).not.toContain('new_highs_60')
    expect(validate(getMarketBreadthTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
  })

  it('waits for both exchanges to publish a day', async () => {
    stubFetch(routes({ tpexFrom: 1 }))
    const result = await getMarketBreadthTool.run({ days: 1 }, context)
    expect(result.date).toBe('2026-11-25')
    expect(result.notes).toEqual([expect.stringContaining('TPEx has not yet published quotes for 2026-11-26, so this is as of 2026-11-25')])
    await expect(getMarketBreadthTool.run({ date: '2026-11-26' }, context)).rejects.toThrow('TPEx has not yet published quotes for 2026-11-26')
    expect((await getMarketBreadthTool.run({ market: 'tse', days: 1 }, context)).date).toBe('2026-11-26')
  })

  it('adjusts for dividends with the exchange\'s table', async () => {
    // Flat at 50, 45 from the day it goes ex 5.
    const tse = (age: number) => [twseQuote('2330', age === 0 ? 45 : 50)]
    stubFetch(routes({ tse, exRows: [['115年11月26日', '2330', '台積電', '50.00', '45.00', '5.00', '息']] }))
    const result = await getMarketBreadthTool.run({ market: 'tse', days: 1 }, context)
    expect(result.series).toMatchObject([{ decliners: 0, unchanged: 1, new_lows_60: 0, donchian_60d: { eligible: 1, breakdowns: 0 } }])
  })

  it('leaves out days on which only one exchange has quotes, and names them', async () => {
    const all = routes()
    const without = (bad: (day: string) => unknown) => ({
      ...all,
      'www.tpex.org.tw': (url: URL) => {
        const date = url.searchParams.get('date')?.replaceAll('/', '-')
        const answer = url.pathname.endsWith('/dailyQuotes') && date ? bad(date) : undefined
        return answer ?? all['www.tpex.org.tw'](url)
      },
    })
    // An empty answer, a failed one, and one too old to be counted itself.
    const [empty, failed, older] = [DAYS[2], DAYS[4], DAYS[40]]
    stubFetch(without((day) => (day === empty || day === older ? { date: day.replaceAll('-', ''), stat: 'ok', tables: [{ data: [] }] } : day === failed ? new Response('down', { status: 404 }) : undefined)))
    const result = await getMarketBreadthTool.run({ days: 5 }, context)
    const series = result.series as Record<string, unknown>[]
    expect(series.map((day) => day.date)).toEqual([DAYS[3], DAYS[1], DAYS[0]])
    expect(series.map((day) => [day.stocks, day.decliners, day.ad_line, day.adr_10])).toEqual([[3, 2, -1, 0.5], [3, 2, -2, 0.5], [3, 2, -3, 0.5]])
    const notes = (result.notes as string[]).join(' ')
    expect(notes).toContain(`TPEx quotes for ${empty}, ${failed} unavailable`)
    expect(notes).toContain('TPEx quotes for 1 earlier day unavailable')
  })

  it('uses ten complete sessions for ADR regardless of the series length and names gaps through the previous close', async () => {
    stubFetch(routes({
      tpexMissing: [5, 11],
      tse: (age) => [twseQuote('2330', age === 10 ? 980 : 1000 - age), twseQuote('2303', 400 + age)],
    }))
    for (const days of [1, 2]) {
      const result = await getMarketBreadthTool.run({ days }, context)
      const series = result.series as Record<string, unknown>[]
      expect(series.map((day) => day.date)).toEqual(DAYS.slice(0, days).reverse())
      expect(series.at(-1)).toMatchObject({ adr_10: 0.43, ad_line: -days })
      expect(result.notes).toEqual([expect.stringContaining(`TPEx quotes for ${DAYS[5]}, ${DAYS[11]} unavailable`)])
    }
  })

  it('needs a previous close for the first of ten daily changes', async () => {
    const all = routes()
    stubFetch({
      ...all,
      'www.twse.com.tw': (url) => {
        const date = url.searchParams.get('date') ?? ''
        if (url.pathname.endsWith('/MI_INDEX') && date < DAYS[9].replaceAll('-', '')) return NO_DATA
        return all['www.twse.com.tw'](url)
      },
    })
    const result = await getMarketBreadthTool.run({ days: 1 }, context)
    expect(result.series).toMatchObject([{ date: DAYS[0], advancers: 1, decliners: 2, adr_10: null }])
    expect(result.notes).toEqual([expect.stringContaining('Only 10 trading days')])
  })

  it('keeps its adjustments when another call loading the same tables is cancelled', async () => {
    // 2330 goes ex 5 today, 2303 is split in two; both are flat otherwise.
    const tse = (age: number) => [twseQuote('2330', age === 0 ? 45 : 50), twseQuote('2303', age === 0 ? 25 : 50)]
    for (const table of ['TWTCAU', 'TWT49U']) {
      for (const reset of [resetDailyQuotesCache, resetMarketBarsCache, resetDividendsCache]) reset()
      stubFetch(routes({ tse, exRows: [['115年11月26日', '2330', '台積電', '50.00', '45.00', '5.00', '息']] }), (url) =>
        shareTable(url) === 'TWTCAU' ? splitTable([['115/11/26', '2303', '聯電', '分割', '50.00', '25.00']]) : { stat: 'OK', fields: [], data: [] }
      )
      const answer = globalThis.fetch
      let held = false
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (!held && url.includes(table)) {
          held = true
          await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
        }
        return answer(url, init)
      })
      const controller = new AbortController()
      const cancelled = getMarketBreadthTool.run({ market: 'tse', days: 1 }, { signal: controller.signal }).catch((error: Error) => error.message)
      await vi.waitFor(() => expect(held).toBe(true))
      const other = getMarketBreadthTool.run({ market: 'tse', days: 1 }, context)
      await new Promise((resolve) => setTimeout(resolve, 100))
      controller.abort(new Error('cancelled by the user'))
      expect(await cancelled, table).toBe('cancelled by the user')
      expect(await other, table).toMatchObject({ series: [{ decliners: 0, unchanged: 2, new_lows_60: 0 }], notes: [] })
    }
  })

  it('keeps the adjustments of both exchanges for a stock that moved between them', async () => {
    // 6488 goes ex 5 on TPEx 20 days back, moves to TWSE 10 days back and goes ex 2 there today.
    const price = (age: number) => (age >= 20 ? 50 : age > 0 ? 45 : 43)
    const all = routes({
      tse: (age) => [twseQuote('2330', 100), ...(age < 10 ? [twseQuote('6488', price(age))] : [])],
      exRows: [['115年11月26日', '6488', '環球晶', '45.00', '43.00', '2.00', '息']],
    })
    const fields = ['除權息日期', '代號', '名稱', '除權息前收盤價', '除權息參考價', '權值', '息值', '權值+息值', '權/息', '現金股利', '每仟股無償配股']
    stubFetch({
      ...all,
      'www.tpex.org.tw': (url: URL) => {
        if (url.pathname.endsWith('/exDailyQ')) return { stat: 'ok', tables: [{ fields, data: [[roc(DAYS[19]), '6488', '環球晶', '50.00', '45.00', '0', '5', '5', '除息', '5.00', '0']] }] }
        const date = url.searchParams.get('date')!.replaceAll('/', '')
        const age = DAYS.findIndex((day) => day.replaceAll('-', '') === date)
        return { date, stat: 'ok', tables: [{ fields: quoteFields.otc, data: [tpexQuote('5483', 80), ...(age >= 10 ? [tpexQuote('6488', price(age))] : [])] }] }
      },
    })
    const result = await getMarketBreadthTool.run({ days: 1 }, context)
    expect(result.series).toEqual([expect.objectContaining({ stocks: 3, decliners: 0, unchanged: 3, new_lows_60: 0 })])
  })

  it('loads the index without waiting for the quotes', async () => {
    const { calls } = stubFetch(routes())
    await getMarketBreadthTool.run({}, context)
    const paths = calls.map((url) => url.pathname)
    expect(paths.findIndex((path) => path.includes('/TAIEX/'))).toBeLessThan(10)
    // Ten trading days up to the 12th reach back into October.
    for (const input of [{ days: 60 }, { date: '2026-11-12' }]) {
      const result = await getMarketBreadthTool.run(input, context)
      expect((result.series as { index_close: number | null }[]).every((day) => day.index_close !== null)).toBe(true)
    }
  })

  it('says why a past day has no TPEx quotes, and which stocks have no industry', async () => {
    stubFetch(routes({ tpexFrom: 1 }))
    vi.setSystemTime(new Date('2026-11-30T08:00:00Z'))
    await expect(getMarketBreadthTool.run({ date: '2026-11-26' }, context)).rejects.toThrow('TPEx has no quotes for 2026-11-26. Pass market "tse"')
    const result = await getMarketBreadthTool.run({ market: 'tse', date: '2026-11-25', days: 1, by_industry: true }, context)
    expect(result.notes).toEqual([])
    stubFetch(routes({ tse: () => [twseQuote('2330', 100), twseQuote('1234', 10)] }))
    resetDailyQuotesCache()
    const gone = await getMarketBreadthTool.run({ market: 'tse', date: '2026-11-25', days: 1, by_industry: true }, context)
    expect(gone.notes).toContainEqual(expect.stringMatching(/1 stock.*industr/))
  })

  it('says when the index or the ex-dividend table is missing, and goes on', async () => {
    const all = routes({ indexFails: true })
    stubFetch({ ...all, 'www.twse.com.tw': (url: URL) => (url.pathname.endsWith('/TWT49U') ? new Response('down', { status: 404 }) : all['www.twse.com.tw'](url)) })
    const result = await getMarketBreadthTool.run({ market: 'tse', days: 2 }, context)
    expect(result.series).toEqual([expect.objectContaining({ index_close: null, advancers: 1 }), expect.objectContaining({ index_close: null, advancers: 1 })])
    const notes = (result.notes as string[]).join(' ')
    expect(notes).toContain('the ex-dividend table is unavailable')
    expect(notes).toContain('發行量加權股價指數 unavailable')
  })

  it('rejects a day without trading', async () => {
    stubFetch(routes())
    await expect(getMarketBreadthTool.run({ date: '2026-11-22' }, context)).rejects.toThrow('No closing quotes for 2026-11-22')
  })
})
