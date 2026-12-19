import { resetDividendsCache } from '../src/core/dividends.js'
import { type DailyBar, resetHistoryCache } from '../src/core/history.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { alignment, analyseDaily, analyseWeekly, relativeStrength, strengthDates } from '../src/core/technical-analysis.js'
import { type JsonSchema, validate } from '../src/mcp/schema.js'
import { getTechnicalAnalysisTool } from '../src/tools/get-technical-analysis.js'
import { shareTable, splitTable, stubFetch, tdccRecords } from './fixtures.js'

/** `count` weekdays up to and including `end`, oldest first. */
function weekdays(end: string, count: number): string[] {
  const days: string[] = []
  const cursor = new Date(`${end}T00:00:00Z`)
  while (days.length < count) {
    if (cursor.getUTCDay() % 6 !== 0) days.unshift(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return days
}

/** Bars ending on Friday 2026-11-13, high and low 1 either side of the close. */
const series = (closes: number[], volume: (index: number) => number | null = () => 1000): DailyBar[] =>
  weekdays('2026-11-13', closes.length).map((date, index) => ({
    date, open: closes[index], high: closes[index] + 1, low: closes[index] - 1, close: closes[index], change: null, volume: volume(index), turnover: null, trades: null,
  }))
const rising = (count: number) => Array.from({ length: count }, (_, index) => 100 + index)

describe('alignment', () => {
  it('needs every shorter average beyond the next longer one', () => {
    expect(alignment([4, 3, 2, 1])).toBe('bullish')
    expect(alignment([1, 2, 3, 4])).toBe('bearish')
    expect(alignment([4, 3, 3, 1])).toBe('mixed')
    expect(alignment([4, 3, null, 1])).toBeNull()
  })
})

describe('analyseDaily', () => {
  it('measures bias against the unrounded mean before displaying the MA to four places', () => {
    const result = analyseDaily(series([...Array(11).fill(19), ...Array(49).fill(20)]))
    expect(result.moving_averages).toContainEqual({ period: 60, value: 19.8167, bias_percent: 0.93, direction: null })
  })

  it('describes a steady rise', () => {
    const result = analyseDaily(series(rising(260)))
    // The last close is 359; an N-day average of a line lags it by (N - 1) / 2.
    expect(result.moving_averages).toEqual([
      { period: 5, value: 357, bias_percent: 0.56, direction: 'up' },
      { period: 10, value: 354.5, bias_percent: 1.27, direction: 'up' },
      { period: 20, value: 349.5, bias_percent: 2.72, direction: 'up' },
      { period: 60, value: 329.5, bias_percent: 8.95, direction: 'up' },
      { period: 120, value: 299.5, bias_percent: 19.87, direction: 'up' },
      { period: 240, value: 239.5, bias_percent: 49.9, direction: 'up' },
    ])
    expect(result.alignment).toBe('bullish')
    expect(result.rsi).toBe(100)
    expect(result.kd.last_cross).toBeNull()
    expect(result.levels.map(({ days, high, low }) => [days, high, low])).toEqual([[20, 360, 339], [60, 360, 299], [240, 360, 119]])
    expect(result.levels[0]).toMatchObject({ high_date: '2026-11-13', from_high_percent: -0.28 })
    // Every day rose, so all the volume counts as bought.
    expect(result.volume).toEqual({ latest: 1000, ratio_5d: 1, average_20d: 1000, obv_change_20d: 20_000, obv_change_20d_percent: 100 })
  })

  it('dates the last cross and gives the level it happened at', () => {
    // 60 days falling ever faster, then 5 rising ones: K and MACD turn up.
    const closes = [...Array.from({ length: 60 }, (_, index) => 400 - index - index ** 2 / 40), 260, 270, 280, 290, 300]
    const { kd, macd } = analyseDaily(series(closes))
    expect(kd.last_cross).toMatchObject({ type: 'golden', date: '2026-11-09', bars_ago: 4 })
    expect(kd.last_cross!.level).toBeLessThan(50)
    expect(macd.last_cross).toMatchObject({ type: 'golden' })
    expect(macd.last_cross!.level).toBeLessThan(0)
  })

  it('leaves out what a short history cannot support', () => {
    const result = analyseDaily(series(rising(3)))
    expect(result.moving_averages.every(({ value, bias_percent, direction }) => value === null && bias_percent === null && direction === null)).toBe(true)
    expect(result).toMatchObject({
      alignment: null, rsi: null, levels: [],
      kd: { k: null, d: null, last_cross: null }, dmi: { plus_di: null, adx: null }, atr: { value: null, percent: null },
      bollinger: { upper: null, percent_b: null, bandwidth_percent: null },
      volume: { ratio_5d: null, average_20d: null, obv_change_20d: null, obv_change_20d_percent: null },
    })
    expect(analyseDaily(series([100])).levels).toEqual([])
  })

  it('does not mix volume from before a share change', () => {
    const bars = series(rising(60))
    expect(analyseDaily(bars, bars.at(-10)!.date).volume).toEqual({ latest: 1000, ratio_5d: 1, average_20d: null, obv_change_20d: null, obv_change_20d_percent: null })
    expect(analyseDaily(bars, bars.at(-3)!.date).volume.ratio_5d).toBeNull()
  })

  it('keeps close-based indicators and omits incomplete daily and weekly ranges', () => {
    const bars = series(rising(200))
    bars.at(-1)!.low = null
    const kd = { k: null, d: null, last_cross: null }
    expect(analyseDaily(bars)).toMatchObject({
      rsi: 100, kd, macd: { macd: 7 }, levels: [],
      dmi: { plus_di: null, minus_di: null, adx: null }, atr: { value: null, percent: null },
    })
    expect(analyseWeekly(bars)).toMatchObject({ rsi: 100, kd })
  })
})

describe('analyseWeekly', () => {
  it('computes on weekly bars, not daily values', () => {
    // Up 4 on Monday to Thursday, down 15 on Friday: each week gains 1, so weekly RSI is 100.
    const closes: number[] = [1000]
    for (let index = 1; index < 200; index += 1) closes.push(closes[index - 1] + (index % 5 === 4 ? -15 : 4))
    const bars = series(closes)
    const weekly = analyseWeekly(bars)!
    expect(weekly).toMatchObject({ week_start: '2026-11-09', trading_days: 5, rsi: 100 })
    expect(analyseDaily(bars).rsi).toBeLessThan(60)
  })

  it('says how many days the current week has, and is null without a whole week', () => {
    expect(analyseWeekly(series(rising(200)).slice(0, -2))!.trading_days).toBe(3)
    expect(analyseWeekly(series([1, 2, 3]))).toBeNull()
  })
})

describe('relativeStrength', () => {
  it('compares the same days and skips windows the history or the index lacks', () => {
    const bars = series(rising(61))
    expect(strengthDates(bars)).toEqual([bars.at(-1)!.date, bars.at(-21)!.date, bars[0].date])
    const index = new Map([[bars.at(-1)!.date, 110], [bars.at(-21)!.date, 100]])
    expect(relativeStrength(bars, index)).toEqual([
      { days: 20, from: bars.at(-21)!.date, change_percent: 14.29, benchmark_change_percent: 10, excess_points: 4.29 },
    ])
  })
})

describe('get_technical_analysis', () => {
  const context = { signal: new AbortController().signal }
  const roc = (iso: string) => `${Number(iso.slice(0, 4)) - 1911}/${iso.slice(5, 7)}/${iso.slice(8)}`
  const DAYS = weekdays('2026-11-13', 500)
  const closeOn = (day: string) => 500 + DAYS.indexOf(day)
  const monthOf = (url: URL) => {
    const date = url.searchParams.get('date')!
    return `${date.slice(0, 4)}-${date.slice(4, 6)}`
  }
  const EX_FIELDS = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息']

  /** TWSE pages: one stock's month, an index month and the ex-dividend table. */
  function twse(options: { from?: string; exRows?: string[][]; close?: (day: string) => number; indexFails?: boolean } = {}) {
    const { from = DAYS[0], exRows = [], close = closeOn, indexFails = false } = options
    return (url: URL) => {
      if (url.pathname.endsWith('/TWT49U')) return exRows.length ? { stat: 'OK', fields: EX_FIELDS, data: exRows } : { stat: '很抱歉，沒有符合條件的資料!' }
      const days = DAYS.filter((day) => day >= from && day.startsWith(monthOf(url)))
      if (url.pathname.includes('/TAIEX/')) {
        if (indexFails) return new Response('gone', { status: 404 })
        const level = (day: string) => `${20_000 + DAYS.indexOf(day)}.00`
        return { stat: 'OK', data: days.map((day) => (url.pathname.endsWith('MFI94U') ? [roc(day), level(day)] : [roc(day), level(day), level(day), level(day), level(day)])) }
      }
      if (!days.length) return { stat: '很抱歉，沒有符合條件的資料!' }
      const price = (value: number) => value.toFixed(2)
      return { stat: 'OK', data: days.map((day) => [roc(day), '1,000', '1,000,000', price(close(day)), price(close(day) + 1), price(close(day) - 1), price(close(day)), '+1.00', '10', '']) }
    }
  }
  const routes = (options?: Parameters<typeof twse>[0]) => ({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twse(options) })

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

  it('answers with everything filled in, matching its schema', async () => {
    const { calls } = stubFetch(routes())
    const progress = vi.fn()
    const result = await getTechnicalAnalysisTool.run({ symbol: '台積電' }, { ...context, progress })

    expect(result).toMatchObject({ code: '2330', market: 'tse', date: '2026-11-13', close: 999, change_percent: 0.1, adjusted: true })
    expect(result.daily).toMatchObject({ alignment: 'bullish', moving_averages: expect.arrayContaining([expect.objectContaining({ period: 240, value: 879.5 })]) })
    expect(result.daily).toMatchObject({
      donchian20: { upper: 999, lower: 978, breakout: false, breakdown: false },
      donchian60: { upper: 999, lower: 938 },
      bandwidth_percentile: 0, efficiency_ratio: 1, cmf: 0, mfi: 100,
      historical_volatility20: expect.any(Number), historical_volatility60: expect.any(Number),
      max_drawdown20: 0, max_drawdown60: 0, max_drawdown240: 0,
      ichimoku: { conversion: 995, base: 986.5, span_b: 947.5, lagging: 999 },
      supertrend: { direction: 'up', value: 993 },
    })
    expect(result.weekly).toMatchObject({ week_start: '2026-11-09', trading_days: 5, rsi: 100 })
    expect(result.relative_strength).toMatchObject({ benchmark: 'TAIEX_TR', windows: [{ days: 20 }, { days: 60 }, { days: 240 }] })
    expect(validate(getTechnicalAnalysisTool.outputSchema as JsonSchema, result, 'result')).toEqual([])

    // This month and the 20 before it, newest first.
    const months = calls.filter((url) => url.pathname.endsWith('/STOCK_DAY')).map((url) => url.searchParams.get('date'))
    expect(months).toHaveLength(21)
    expect([months[0], months.at(-1)]).toEqual(['20261101', '20250301'])
    // The index only for the months the windows start and end in.
    expect(calls.filter((url) => url.pathname.endsWith('/MFI94U'))).toHaveLength(4)
    expect(progress).toHaveBeenLastCalledWith(21, 21, 'Loaded 21 of 21 months')
  })

  it('does not read an ex-dividend drop as a fall, unless asked for prices as traded', async () => {
    // Flat at 100 until it goes ex a 10 TWD dividend on 2026-11-09, flat at 90 since.
    const options = { close: (day: string) => (day < '2026-11-09' ? 100 : 90), exRows: [['115年11月09日', '2330', '台積電', '100.00', '90.00', '10.00', '息']] }
    stubFetch(routes(options))
    const adjusted = await getTechnicalAnalysisTool.run({ symbol: '2330' }, context)
    expect(adjusted.daily).toMatchObject({ max_drawdown20: 0, historical_volatility20: 0, donchian20: { breakdown: false } })
    expect(adjusted.daily).toMatchObject({ rsi: 50, moving_averages: expect.arrayContaining([expect.objectContaining({ period: 20, value: 90, bias_percent: 0 })]) })
    expect((adjusted.notes as string[])[0]).toContain('Dividend-adjusted for 1 ex-day (2026-11-09)')

    const traded = await getTechnicalAnalysisTool.run({ symbol: '2330', adjusted: false }, context)
    expect(traded.daily).toMatchObject({ max_drawdown20: -10 })
    expect(traded).toMatchObject({ adjusted: false, daily: { rsi: 0 }, relative_strength: { benchmark: 'TAIEX' } })
  })

  it('restates prices for a split and leaves out volume that spans it', async () => {
    stubFetch(routes({ close: (day) => (day < '2026-11-11' ? 400 : 100) }), (url) =>
      shareTable(url) === 'TWTCAU'
        ? splitTable([['115/11/11', '2330', '台積電', '分割', '400.00', '100.00']])
        : { stat: 'OK', fields: [], data: [] }
    )
    const result = await getTechnicalAnalysisTool.run({ symbol: '2330' }, context)
    expect(result.daily).toMatchObject({ rsi: 50, cmf: null, mfi: null, max_drawdown20: 0, volume: { latest: 1000, ratio_5d: null, average_20d: null } })
  })

  it('analyses a past date, and says when that day had no trading', async () => {
    stubFetch(routes())
    const result = await getTechnicalAnalysisTool.run({ symbol: '2330', date: '2026-10-04' }, context)
    expect(result.date).toBe('2026-10-02')
    expect((result.notes as string[])[0]).toBe('2026-10-04 has no trades; this is as of 2026-10-02.')
  })

  it('looks past a month in which the stock was suspended', async () => {
    const all = twse()
    stubFetch({ ...routes(), 'www.twse.com.tw': (url: URL) => (url.pathname.endsWith('/STOCK_DAY') && monthOf(url) === '2026-08' ? { stat: '很抱歉，沒有符合條件的資料!' } : all(url)) })
    const result = await getTechnicalAnalysisTool.run({ symbol: '2330' }, context)
    expect(result.daily).toMatchObject({ alignment: 'bullish', levels: [{ days: 20 }, { days: 60 }, { days: 240 }] })
  })

  it('says when the index is a day behind the stock', async () => {
    const all = twse()
    stubFetch({
      ...routes(),
      'www.twse.com.tw': (url: URL) => {
        const page = all(url)
        if (!url.pathname.endsWith('/MFI94U') || page instanceof Response || !('data' in page)) return page
        return { ...page, data: page.data!.filter(([date]) => date !== roc('2026-11-13')) }
      },
    })
    const result = await getTechnicalAnalysisTool.run({ symbol: '2330' }, context)
    expect(result.relative_strength).toBeNull()
    expect(result.notes).toContain('發行量加權股價報酬指數 has no close for 2026-11-13 yet, so relative_strength is left out.')
  })

  it('works with a short history and without the index', async () => {
    stubFetch(routes({ from: '2026-10-01', indexFails: true }))
    const result = await getTechnicalAnalysisTool.run({ symbol: '2330' }, context)
    expect(result.relative_strength).toBeNull()
    expect((result.notes as string[]).join(' ')).toContain('發行量加權股價報酬指數 unavailable')
    expect(result.daily).toMatchObject({ alignment: null, levels: [expect.objectContaining({ days: 20 })] })
    expect(validate(getTechnicalAnalysisTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
  })

  it('rejects bad dates and securities without trades', async () => {
    stubFetch(routes({ from: '2027-01-01' }))
    await expect(getTechnicalAnalysisTool.run({ symbol: '2330', date: '2026-02-30' }, context)).rejects.toThrow('real date')
    await expect(getTechnicalAnalysisTool.run({ symbol: '2330', date: '2026-12-01' }, context)).rejects.toThrow('in the future')
    await expect(getTechnicalAnalysisTool.run({ symbol: '2330' }, context)).rejects.toThrow('No trading days for 2330')
  })
})
