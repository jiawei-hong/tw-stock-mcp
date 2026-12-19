import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { rsi } from '../src/core/indicators.js'
import { resetMarketBarsCache } from '../src/core/market-bars.js'
import { relativeStrengthRanks, signalsOf, type TechnicalBar, technicals } from '../src/core/technicals.js'
import { type JsonSchema, validate } from '../src/mcp/schema.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { quoteFields, shareTable, splitTable, stubFetch } from './fixtures.js'

/** Newest first, closes as given; high and low 1 either side; volume 1000 unless given. */
const bars = (closes: number[], volumes: number[] = []): TechnicalBar[] =>
  closes.map((close, index) => ({ close, high: close + 1, low: close - 1, volume: volumes[index] ?? 1000 }))
const round = (value: number) => Math.round(value * 100) / 100

describe('technicals', () => {
  it('computes each measure once there are enough days', () => {
    // 21 closes, newest first: 120 falling back by 1 a day to 100.
    const closes = Array.from({ length: 21 }, (_, index) => 120 - index)
    const result = technicals(bars(closes, [3000, 1000, 1000, 1000, 1000, 1000]))
    expect(result).toEqual({
      return_5d: round((120 / 115 - 1) * 100),
      return_20d: 20,
      ma5_gap: round((120 / 118 - 1) * 100),
      ma20_gap: round((120 / 110.5 - 1) * 100),
      rsi14: 100,
      from_20d_high: round((120 / 121 - 1) * 100),
      from_20d_low: round((120 / 100 - 1) * 100),
      volume_ratio: 3,
      cmf20: 0,
      mfi14: 100,
      efficiency_ratio_10d: 1,
      historical_volatility_20d: 0.78,
      max_drawdown_20d: 0,
    })
  })

  it('leaves out what the days cannot support', () => {
    expect(technicals(bars([10, 9, 8, 9, 10]))).toEqual({ ma5_gap: round((10 / 9.2 - 1) * 100) })
    expect(technicals([])).toEqual({})
    // A missing volume on one of the six days: no ratio.
    expect(technicals([...bars([10, 10, 10, 10, 10]), { close: 10, high: 10, low: 10, volume: null }])).not.toHaveProperty('volume_ratio')
  })

  it('requires the actual highs and lows of each window independently', () => {
    const sample = bars(Array(240).fill(100))
    sample[19].high = null
    sample[20].low = null
    const values = technicals(sample)
    expect(values).toMatchObject({ ma240_gap: 0, from_20d_low: 1.01, rsi14: 50, volume_ratio: 1 })
    for (const name of ['from_20d_high', 'from_240d_high', 'from_240d_low']) expect(values).not.toHaveProperty(name)
  })

  it('seeds Wilder\'s RSI with the first 14 changes, 50 when nothing moved', () => {
    // Up 2, down 1, alternating: average gain 1, average loss 0.5.
    const closes = [100]
    for (let index = 1; index < 15; index += 1) closes.push(closes[index - 1] - (index % 2 ? 2 : -1))
    expect(technicals(bars(closes)).rsi14).toBe(round(100 - 100 / (1 + 1 / 0.5)))
    expect(technicals(bars(Array(15).fill(50))).rsi14).toBe(50)
    expect(technicals(bars(Array(14).fill(50)))).not.toHaveProperty('rsi14')
  })

  it('agrees with get_history\'s RSI, which remembers more than the last 14 days', () => {
    // A long fall, then 14 days alternating up 2 and down 1: Cutler\'s RSI of the last 14 days alone would be 66.67.
    const oldestFirst = Array.from({ length: 80 }, (_, index) => 300 - index)
    for (let index = 0; index < 14; index += 1) oldestFirst.push(oldestFirst.at(-1)! + (index % 2 ? -1 : 2))
    const history = rsi(oldestFirst).at(-1)!
    const screened = technicals(bars([...oldestFirst].reverse())).rsi14!
    expect(screened).toBeLessThan(60)
    expect(Math.abs(screened - history)).toBeLessThan(1)
  })

  it('needs 60 and 240 days for the long windows', () => {
    // Newest first: 440 falling back by 1 a day to 201.
    const closes = Array.from({ length: 240 }, (_, index) => 440 - index)
    expect(technicals(bars(closes))).toMatchObject({
      ma60_gap: round((440 / 410.5 - 1) * 100),
      ma240_gap: round((440 / 320.5 - 1) * 100),
      from_240d_high: round((440 / 441 - 1) * 100),
      from_240d_low: round((440 / 200 - 1) * 100),
    })
    const short = technicals(bars(closes.slice(0, 239)))
    expect(short).toHaveProperty('ma60_gap')
    for (const metric of ['ma240_gap', 'from_240d_high', 'from_240d_low']) expect(short).not.toHaveProperty(metric)
    expect(technicals(bars(closes.slice(0, 59)))).not.toHaveProperty('ma60_gap')
  })

  it('uses chronological windows for drawdowns and computes expensive additions only on request', () => {
    const prices = bars([80, ...Array(19).fill(100), ...Array(39).fill(125), ...Array(180).fill(160), 200])
    const result = technicals(prices)
    expect(result).toMatchObject({ max_drawdown_20d: -20, max_drawdown_60d: -50, max_drawdown_240d: -60, mfi14: 0 })
    expect(result.bandwidth_percentile).toBeTypeOf('number')
    expect(technicals(prices, ['mfi14'])).not.toHaveProperty('bandwidth_percentile')
    expect(technicals(prices.slice(0, 139))).not.toHaveProperty('bandwidth_percentile')
    expect(technicals(prices.slice(0, 140))).toHaveProperty('bandwidth_percentile')
    expect(technicals(prices.slice(0, 60))).not.toHaveProperty('historical_volatility_60d')
    expect(technicals(prices.slice(0, 61))).toHaveProperty('historical_volatility_60d')
  })

  it('shares tied return ranks and treats a lone stock as the midpoint', () => {
    expect([...relativeStrengthRanks(new Map([['a', 0.8], ['b', 1.002], ['c', 1.00200000000001], ['d', 1.00201]]))])
      .toEqual([['a', 0], ['b', 50], ['c', 50], ['d', 100]])
    expect(relativeStrengthRanks(new Map([['a', 1]])).get('a')).toBe(50)
    expect(relativeStrengthRanks(new Map()).size).toBe(0)
  })
})

describe('signalsOf', () => {
  const newestFirst = (oldestFirst: number[]) => bars([...oldestFirst].reverse())

  it.each([3.01, 3.59])('does not infer a trend from 60 unchanged closes at %s', (price) => {
    expect([...signalsOf(bars(Array(60).fill(price)))]).toEqual([])
  })

  it('reads the order of the averages once there are 60 days', () => {
    const rise = Array.from({ length: 60 }, (_, index) => 100 + index)
    expect([...signalsOf(newestFirst(rise))]).toEqual(['ma_bullish'])
    expect([...signalsOf(newestFirst([...rise].reverse()))]).toEqual(['ma_bearish'])
    expect(signalsOf(newestFirst(rise.slice(1))).size).toBe(0)
    expect(signalsOf([]).size).toBe(0)
  })

  it('reports a cross only on the day it happens', () => {
    // Falling ever faster, then rising: K turns up through D at once, MACD through its signal a little later.
    const closes = Array.from({ length: 90 }, (_, index) => 800 - index - index ** 2 / 40)
    const golden: Record<string, number[]> = { kd_golden_cross: [], macd_golden_cross: [] }
    for (let day = 1; day <= 10; day += 1) {
      closes.push(closes.at(-1)! + 10)
      const signals = signalsOf(newestFirst(closes))
      for (const name of ['kd_golden_cross', 'macd_golden_cross'] as const) if (signals.has(name)) golden[name].push(day)
      expect(signals.has('kd_death_cross') || signals.has('macd_death_cross')).toBe(false)
    }
    expect(golden.kd_golden_cross).toEqual([1])
    expect(golden.macd_golden_cross).toHaveLength(1)
    expect(golden.macd_golden_cross[0]).toBeGreaterThan(1)
  })

  it('excludes today from the channel and compares against the displaced cloud', () => {
    const rising = Array.from({ length: 90 }, (_, index) => 100 + index * 2)
    const falling = [...rising].reverse()
    expect(signalsOf(newestFirst(rising))).toEqual(new Set(['ma_bullish', 'breakout_20d', 'breakout_60d', 'above_cloud', 'supertrend_up']))
    expect(signalsOf(newestFirst(falling))).toEqual(new Set(['ma_bearish', 'breakdown_20d', 'breakdown_60d', 'below_cloud', 'supertrend_down']))
    expect(signalsOf(newestFirst(rising.slice(-60)))).not.toContain('breakout_60d')
    // Ties with the prior high fail the strict test.
    expect(signalsOf(bars([101, ...Array(20).fill(100)]))).not.toContain('breakout_20d')
    // Price has dropped into the recent range but is still above both spans computed 26 days ago.
    expect(signalsOf(bars([110, ...Array(25).fill(120), ...Array(52).fill(100)]))).toContain('above_cloud')
  })
})

describe('screen_stocks with technical metrics', () => {
  const context = { signal: new AbortController().signal }
  const fmt = (value: number) => value.toLocaleString('en-US')
  // MI_INDEX quotes (volume 2, turnover 4, high 6, low 7, close 8) and TPEx dailyQuotes (close 2, high 5, low 6, volume 8).
  const twseQuote = (code: string, close: number, volume: number) => [
    code, code, fmt(volume), '10', fmt(volume * close), fmt(close), fmt(close), fmt(close), fmt(close), '+', '0.00', fmt(close), '1', fmt(close), '1', '10.00',
  ]
  const TPEX_FIELDS = ['代號', '名稱', '收盤', '漲跌', '開盤', '最高', '最低', '均價', '成交股數', '成交金額(元)', '成交筆數', '最後買價', '最後買量(張數)', '最後賣價', '最後賣量(張數)', '發行股數', '次日 參考價', '次日 漲停價', '次日 跌停價']
  const tpexQuote = (code: string, close: number, volume: number) => [
    code, code, fmt(close), '+1.00', fmt(close), fmt(close), fmt(close), fmt(close), fmt(volume), fmt(volume * close), '10', fmt(close), '1', fmt(close), '1', '1,000', fmt(close), '1', '1',
  ]
  // Weekdays back from Thursday 2026-11-26, newest first.
  const DAYS = ['20261126', '20261125', '20261124', '20261123', '20261120', '20261119']
  // 2330 rises 10 a day on triple volume today; 2303 is flat; 6488 (TPEx) rises 4 a day.
  const close = (code: string, age: number) => ({ '2330': 1050 - 10 * age, '2303': 50, '6488': 420 - 4 * age })[code]!
  const volume = (code: string, age: number) => (code === '2330' && age === 0 ? 3000 : 1000)

  beforeEach(() => {
    resetDailyQuotesCache()
    resetMarketBarsCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-26T08:00:00Z')) // Thursday 16:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each(['populated', 'empty'])('rejects a wrong-day report (%s) and can recover on retry', async (kind) => {
    let wrongDay = true
    stubFetch({
      'www.twse.com.tw': (url) => {
        const day = url.searchParams.get('date')!
        const date = wrongDay && day === '20261125' ? '20261126' : day
        const row = twseQuote('2330', date === '20261125' ? 105 : 100, 1000)
        const data = date !== day && kind === 'empty' ? [] : [row]
        return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情', data }] }
      },
    })
    const input = { market: 'tse' as const, date: '2026-11-26', sort_by: 'ma5_gap' as const }
    await expect(screenStocksTool.run(input, context)).rejects.toThrow(/TWSE.*2026-11-25.*2026-11-26/)
    wrongDay = false
    expect(await screenStocksTool.run(input, context)).toMatchObject({ results: [{ code: '2330', ma5_gap: -0.99 }] })
  })

  it('loads as many earlier days as the metrics need and screens both exchanges', async () => {
    const { calls } = stubFetch({
      'www.twse.com.tw': (url) => {
        const date = url.searchParams.get('date')!
        const age = DAYS.indexOf(date)
        if (age < 0) return { stat: '很抱歉，沒有符合條件的資料!' }
        return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: ['2330', '2303'].map((code) => twseQuote(code, close(code, age), volume(code, age))) }] }
      },
      'www.tpex.org.tw': (url) => {
        const date = url.searchParams.get('date')!.replaceAll('/', '')
        const age = DAYS.indexOf(date)
        return { date, stat: 'ok', tables: [{ title: '上櫃股票行情', fields: TPEX_FIELDS, data: age < 0 ? [] : [tpexQuote('6488', close('6488', age), 1000)] }] }
      },
    })
    const progress = vi.fn()
    const result = await screenStocksTool.run({ min_return_5d: 1, sort_by: 'volume_ratio' }, { ...context, progress })

    expect((result.results as Record<string, unknown>[]).map((row) => [row.code, row.return_5d, row.volume_ratio, row.ma5_gap, row.ma20_gap])).toEqual([
      ['2330', round((1050 / 1000 - 1) * 100), 3, round((1050 / 1030 - 1) * 100), null],
      ['6488', round((420 / 400 - 1) * 100), 1, round((420 / 412 - 1) * 100), null],
    ])
    expect(result.notes).toContain(
      'Technical metrics use 6 trading days of quotes, 2026-11-19 to 2026-11-26, not adjusted for dividends (splits and other share changes are restated); a stock that did not trade on a day skips it.'
    )
    // Six days on each exchange, nothing earlier.
    expect(calls.filter((url) => url.pathname.endsWith('/MI_INDEX')).map((url) => url.searchParams.get('date'))).toEqual(DAYS)
    expect(calls.filter((url) => url.pathname.endsWith('/dailyQuotes'))).toHaveLength(6)
    expect(progress).toHaveBeenCalled()
  })

  describe('over long windows', () => {
    const WEEKDAYS = Array.from({ length: 400 }, (_, back) => new Date(Date.UTC(2026, 10, 26 - back)))
      .filter((day) => day.getUTCDay() % 6 !== 0)
      .map((day) => day.toISOString().slice(0, 10).replaceAll('-', ''))
    const HOLIDAY = '20260925'
    const SKIPPED = '20261020'
    const DAYS_OPEN = WEEKDAYS.filter((day) => day !== HOLIDAY)
    // 2330 and 6488 rise 1 a day and 2303 falls; 2330 does not trade on SKIPPED; 030156 is a warrant.
    const markets = {
      'www.twse.com.tw': (url: URL) => {
        const date = url.searchParams.get('date')!
        const age = DAYS_OPEN.indexOf(date)
        if (age < 0) return { stat: '很抱歉，沒有符合條件的資料!' }
        const rows = [twseQuote('2303', 100 + age, 1000), twseQuote('030156', 5, 1000)]
        if (date !== SKIPPED) rows.push(twseQuote('2330', 1000 - age, 1000))
        return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: rows }] }
      },
      'www.tpex.org.tw': (url: URL) => {
        const date = url.searchParams.get('date')!.replaceAll('/', '')
        return { date, stat: 'ok', tables: [{ title: '上櫃股票行情', fields: TPEX_FIELDS, data: [tpexQuote('6488', 500 - DAYS_OPEN.indexOf(date), 1000)] }] }
      },
    }
    const requested = (calls: URL[], path: string) => calls.filter((url) => url.pathname.endsWith(path)).map((url) => url.searchParams.get('date')!.replaceAll('/', ''))

    it('combines breakout signals with money flow, volatility and drawdown filters', async () => {
      const { calls } = stubFetch(markets)
      const input = {
        signals: ['breakout_20d' as const], min_cmf20: 0, min_mfi14: 100, min_efficiency_ratio_10d: 1,
        min_max_drawdown_20d: -1, sort_by: 'historical_volatility_20d' as const,
      }
      expect(validate(screenStocksTool.inputSchema, input)).toEqual([])
      const result = await screenStocksTool.run(input, context)
      expect(validate(screenStocksTool.outputSchema as JsonSchema, result)).toEqual([])
      expect(result.results).toEqual(['6488', '2330'].map((code) => expect.objectContaining({ code, cmf20: 0, mfi14: 100, max_drawdown_20d: 0 })))
      expect(requested(calls, '/dailyQuotes')).toHaveLength(21)
      const long = await screenStocksTool.run({
        min_bandwidth_percentile: 0, min_historical_volatility_60d: 0, max_max_drawdown_60d: -1,
        signals: ['breakdown_60d', 'below_cloud', 'supertrend_down'],
      }, context)
      expect(long.results).toEqual([expect.objectContaining({ code: '2303', bandwidth_percentile: 100 })])
      expect(requested(calls, '/dailyQuotes')).toHaveLength(150)
    })

    it('ranks across both exchanges before market, type and price filters, using exact endpoints', async () => {
      const { calls } = stubFetch(markets)
      const result = await screenStocksTool.run({ market: 'tse', sort_by: 'rs_rank_20d', min_price: 900, min_rs_rank_60d: 50 }, context)
      // 6488 ranks above 2330, which ranks above 2303. The warrant never enters the universe.
      expect(result.results).toEqual([expect.objectContaining({ code: '2330', rs_rank_20d: 50, rs_rank_60d: 50 })])
      expect(requested(calls, '/dailyQuotes')).toHaveLength(61)
      expect((result.notes as string[]).join(' ')).toContain('3 common stocks (2 TWSE, 1 TPEx)')
      expect((await screenStocksTool.run({ market: 'otc', sort_by: 'rs_rank_60d' }, context)).results)
        .toEqual([expect.objectContaining({ code: '6488', rs_rank_60d: 100 })])
      // A missing close on the starting day cannot be replaced by an older one, even with a longer window loaded.
      const end = DAYS_OPEN[DAYS_OPEN.indexOf(SKIPPED) - 20]
      const earlier = await screenStocksTool.run({
        date: `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6)}`, sort_by: 'rs_rank_20d', min_ma60_gap: -100,
      }, context)
      expect(earlier.results).toEqual([
        expect.objectContaining({ code: '6488', rs_rank_20d: 100 }), expect.objectContaining({ code: '2303', rs_rank_20d: 0 }),
      ])
    })

    it('discloses a single-exchange rank when the other exchange lacks the starting day', async () => {
      stubFetch({
        ...markets,
        'www.tpex.org.tw': (url: URL) => {
          const result = markets['www.tpex.org.tw'](url)
          if (result.date === DAYS_OPEN[20]) result.tables[0].data = []
          return result
        },
      })
      const result = await screenStocksTool.run({ sort_by: 'rs_rank_20d' }, context)
      expect(result.results).toEqual([
        expect.objectContaining({ code: '2330', rs_rank_20d: 100 }),
        expect.objectContaining({ code: '2303', rs_rank_20d: 0 }),
      ])
      expect(result.notes).toContainEqual(expect.stringContaining('rs_rank_20d covers only TWSE'))
    })

    it('keeps the stocks on which every signal holds, also one that skipped a day', async () => {
      const { calls } = stubFetch(markets)
      const result = await screenStocksTool.run({ signals: ['ma_bullish'], min_ma60_gap: 1, sort_by: 'price' }, context)
      expect((result.results as Record<string, unknown>[]).map((row) => [row.code, row.ma60_gap !== null])).toEqual([['2330', true], ['6488', true]])
      expect(result.filters).toEqual({ ma60_gap: { min: 1 }, signals: ['ma_bullish'] })

      // 60 days and 10 spare ones. Only TWSE is asked about the holiday.
      const open = DAYS_OPEN.slice(0, 70)
      expect(requested(calls, '/MI_INDEX').filter((day) => day !== HOLIDAY)).toEqual(open)
      expect(requested(calls, '/dailyQuotes').sort()).toEqual([...open].sort())

      const bearish = await screenStocksTool.run({ signals: ['ma_bearish'] }, context)
      expect((bearish.results as Record<string, unknown>[]).map((row) => row.code)).toEqual(['2303'])
      expect((await screenStocksTool.run({ signals: ['ma_bullish', 'ma_bearish'] }, context)).matched).toBe(0)
    })

    it('answers a year that takes too long with how far it got, and goes on from there', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      vi.setSystemTime(new Date('2026-11-26T08:00:00Z'))
      const { calls } = stubFetch(markets)
      const answer = globalThis.fetch
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      // The 101st trading day does not answer until released.
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (url.includes(`date=${DAYS_OPEN[100]}`)) await gate
        return answer(url, init)
      })
      const input = { market: 'tse' as const, min_from_240d_high: -5, sort_by: 'ma240_gap' as const }
      const first = screenStocksTool.run(input, context).catch((error: Error) => error.message)
      await vi.waitFor(() => expect(requested(calls, '/MI_INDEX')).toContain(DAYS_OPEN[99]))
      await vi.advanceTimersByTimeAsync(50_000)
      expect(await first).toContain('the 250 trading days this needs: 100 ready so far')

      release()
      const result = await screenStocksTool.run(input, context)
      expect((result.results as Record<string, unknown>[]).map((row) => row.code)).toEqual(['2330'])
      // Nothing was asked for twice.
      const days = requested(calls, '/MI_INDEX')
      expect(new Set(days).size).toBe(days.length)
      expect(days.filter((day) => day !== HOLIDAY)).toHaveLength(250)
    })

    it('keeps restating splits when another call waiting for the same day is cancelled', async () => {
      // 2330 resumed at a quarter of its price on DAYS_OPEN[10], which the stub's prices do not show: earlier ones are scaled.
      const split = DAYS_OPEN[10]
      stubFetch(markets, (url) =>
        shareTable(url) === 'TWTCAU'
          ? splitTable([[`115/${split.slice(4, 6)}/${split.slice(6)}`, '2330', '台積電', '分割', '1,000.00', '250.00']])
          : { stat: 'OK', fields: [], data: [] }
      )
      const answer = globalThis.fetch
      let held = false
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        init?.signal?.throwIfAborted()
        if (!held && requested([new URL(url)], '/dailyQuotes')[0] === DAYS_OPEN[5]) {
          held = true
          await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
        }
        return answer(url, init)
      })
      const controller = new AbortController()
      const input = { sort_by: 'return_20d' as const }
      const cancelled = screenStocksTool.run(input, { signal: controller.signal }).catch((error: Error) => error.message)
      await vi.waitFor(() => expect(held).toBe(true))
      const other = screenStocksTool.run(input, context)
      // Long enough for both to load everything else and wait for that day.
      await new Promise((resolve) => setTimeout(resolve, 200))
      controller.abort(new Error('cancelled by the user'))
      expect(await cancelled).toBe('cancelled by the user')

      const result = await other
      const row = (result.results as Record<string, unknown>[]).find(({ code }) => code === '2330')!
      // 21 closes of its own back: it did not trade on SKIPPED, which is older than that.
      expect(row.return_20d).toBe(round((1000 / ((1000 - 20) * 0.25) - 1) * 100))
      expect((result.notes as string[]).join(' ')).not.toContain('Could not check for splits')
      const ranked = await screenStocksTool.run({ sort_by: 'rs_rank_20d', min_price: 900 }, context)
      expect(ranked.results).toEqual([expect.objectContaining({ code: '2330', rs_rank_20d: 100 })])
      for (const metric of ['cmf20', 'mfi14'] as const) {
        expect((await screenStocksTool.run({ sort_by: metric, min_price: 900 }, context)).matched).toBe(0)
      }
    })

    it('does not load a year of warrants', async () => {
      stubFetch(markets)
      await expect(screenStocksTool.run({ types: ['warrant'], min_ma240_gap: 0 }, context)).rejects.toThrow('do not cover warrants')
      // Shorter windows do, from the full quotes.
      const result = await screenStocksTool.run({ market: 'tse', types: ['warrant'], max_ma60_gap: 0 }, context)
      expect(result.results).toEqual([expect.objectContaining({ code: '030156', ma60_gap: 0 })])
    })
  })

  it('restates prices before a split and leaves volume_ratio out, then says so', async () => {
    // 2330 traded at four times today's basis until it split 1:4 on 2026-11-24.
    const traded = (age: number) => (age <= 2 ? 262.5 - 2.5 * age : 1050 - 10 * age)
    stubFetch(
      {
        'www.twse.com.tw': (url) => {
          const date = url.searchParams.get('date')!
          const age = DAYS.indexOf(date)
          if (age < 0) return { stat: '很抱歉，沒有符合條件的資料!' }
          return { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: [twseQuote('2330', traded(age), 1000)] }] }
        },
      },
      (url) =>
        shareTable(url) === 'TWTCAU'
          ? splitTable([['115/11/24', '2330', '台積電', '分割', '1,020.00', '255.00']])
          : { stat: 'OK', fields: [], data: [] }
    )
    const result = await screenStocksTool.run({ market: 'tse', min_return_5d: -50, sort_by: 'return_5d' }, context)

    const [row] = result.results as Record<string, unknown>[]
    expect(row).toMatchObject({ code: '2330', return_5d: round((262.5 / (1000 * 0.25) - 1) * 100), volume_ratio: null })
    expect(result.notes).toContain(
      '2330: technical metrics are restated for its split on 2026-11-24; volume_ratio is left out when that falls in the last 5 trading days.'
    )
  })

  it('computes ETF yields from distributions, and says what ETFs do not have', async () => {
    const exFields = ['資料日期', '股票代號', '股票名稱', '除權息前收盤價', '除權息參考價', '權值+息值', '權/息']
    stubFetch({
      'www.twse.com.tw': (url) => {
        if (url.pathname.endsWith('/TWT49U')) {
          return url.searchParams.get('startDate')!.startsWith('2026')
            ? { stat: 'OK', fields: exFields, data: [['115年07月16日', '0056', '元大高股息', '40.00', '36.00', '4.00', '息']] }
            : { stat: '很抱歉，沒有符合條件的資料!' }
        }
        const date = url.searchParams.get('date')
        return date === DAYS[0]
          ? { stat: 'OK', date, tables: [{ fields: quoteFields.tse, title: '每日收盤行情(全部)', data: [twseQuote('0050', 60, 1000), twseQuote('0056', 40, 1000)] }] }
          : { stat: '很抱歉，沒有符合條件的資料!' }
      },
    })
    const result = await screenStocksTool.run({ market: 'tse', types: ['etf'], min_dividend_yield: 5 }, context)
    expect(result.results).toEqual([expect.objectContaining({ code: '0056', dividend_yield: 10 })])
    expect((result.notes as string[]).join(' ')).toContain('ETF dividend_yield is computed here, not published')
  })
})
