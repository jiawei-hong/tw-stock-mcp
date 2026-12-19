import { readFileSync } from 'node:fs'

import { buildBars } from '../src/core/analysis.js'
import { type DailyBar, resetHistoryCache } from '../src/core/history.js'
import { atr, bollinger, dmi, INDICATORS, indicatorSeries, kd, lastCross, macd, obv, rsi } from '../src/core/indicators.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { type JsonSchema, validate } from '../src/mcp/schema.js'
import { getHistoryTool } from '../src/tools/get-history.js'
import { shareTable, splitTable, stubFetch, tdccRecords } from './fixtures.js'

vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }))

const bar = (date: string, close: number, extra: Partial<DailyBar> = {}): DailyBar => ({
  date, open: close, high: close + 1, low: close - 1, close, change: null, volume: 1000, turnover: close * 1000, trades: 10, ...extra,
})

describe('rsi', () => {
  it('seeds with the mean of the first changes, then smooths like Wilder', () => {
    // Changes +1 +1 -1 | +1 +2. Seed: gain 2/3, loss 1/3 -> 66.67.
    // Then gain (2/3 x 2 + 1) / 3 = 7/9, loss 2/9 -> 77.78; gain 32/27, loss 4/27 -> 88.89.
    expect(rsi([10, 11, 12, 11, 12, 14], 3)).toEqual([null, null, null, 66.67, 77.78, 88.89])
  })

  it('matches the StockCharts RSI(14) worked example', () => {
    const closes = [
      44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328,
      45.614, 46.282, 46.282, 46.0028, 46.0328, 46.4116, 46.2222, 45.6439, 46.2122, 46.2521, 45.7137, 46.4515,
      45.7835, 45.3548, 44.0288, 44.1783, 44.2181, 44.5672, 43.4205, 42.6628, 43.1314,
    ]
    const values = rsi(closes)
    expect(values.slice(0, 14).every((value) => value === null)).toBe(true)
    expect(values.slice(14)).toEqual([
      70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46, 41.87, 45.46,
      37.3, 33.08, 37.77,
    ])
  })

  it('is 100 when the price only rose and 50 when it never moved', () => {
    expect(rsi([1, 2, 3], 2)).toEqual([null, null, 100])
    expect(rsi([5, 5, 5], 2)).toEqual([null, null, 50])
  })
})

describe('macd', () => {
  it('lags a straight line by (period - 1) / 2, so the line is constant and the histogram zero', () => {
    // On closes 0, 1, 2, ...: EMA12 = i - 5.5 and EMA26 = i - 12.5, so macd = 7.
    const values = macd(Array.from({ length: 40 }, (_, index) => index))
    expect(values[24]).toEqual({ macd: null, signal: null, histogram: null })
    expect(values[25]).toEqual({ macd: 7, signal: null, histogram: null })
    expect(values[32]).toEqual({ macd: 7, signal: null, histogram: null })
    expect(values[33]).toEqual({ macd: 7, signal: 7, histogram: 0 })
  })

  it('seeds each EMA with a simple average and smooths the line into the signal', () => {
    // EMA3 (weight 1/2) seeds at 10 on day 3, EMA5 (weight 1/3) at 10 on day 5.
    // Day 6 (19): EMA3 14.5, EMA5 13 -> 1.5. Day 7: 16.75 - 15 = 1.75, signal (0 + 1.5 + 1.75) / 3.
    // Day 8: 17.875 - 16.3333 = 1.5417, signal 1.0833 + (1.5417 - 1.0833) / 2 = 1.3125.
    const values = macd([10, 10, 10, 10, 10, 19, 19, 19], 3, 5, 3)
    expect(values.slice(3)).toEqual([
      { macd: null, signal: null, histogram: null },
      { macd: 0, signal: null, histogram: null },
      { macd: 1.5, signal: null, histogram: null },
      { macd: 1.75, signal: 1.0833, histogram: 0.6667 },
      { macd: 1.5417, signal: 1.3125, histogram: 0.2292 },
    ])
  })
})

describe('kd', () => {
  it('smooths RSV into K and D with 1/3 weights from 50', () => {
    const highs = [11, 15, 14, 10, 9]
    const lows = [9, 9, 5, 6, 7]
    const closes = [10, 14, 13, 7, 8]
    // RSV over 3 days: (13 - 5) / 10 = 80, (7 - 5) / 10 = 20, (8 - 5) / 9 = 33.33.
    // K: (100 + 80) / 3 = 60, (120 + 20) / 3 = 46.67, 380 / 9 = 42.22.
    // D: (100 + 60) / 3 = 53.33, 460 / 9 = 51.11, 1300 / 27 = 48.15.
    expect(kd(highs, lows, closes, 3)).toEqual([
      { k: null, d: null },
      { k: null, d: null },
      { k: 60, d: 53.33 },
      { k: 46.67, d: 51.11 },
      { k: 42.22, d: 48.15 },
    ])
  })

  it('uses an RSV of 50 when the range is zero', () => {
    expect(kd([5, 5], [5, 5], [5, 5], 2)).toEqual([{ k: null, d: null }, { k: 50, d: 50 }])
  })
})

describe('bollinger', () => {
  it('uses the population standard deviation', () => {
    // Mean 5, population sigma 2.
    expect(bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8).slice(6)).toEqual([
      { upper: null, middle: null, lower: null },
      { upper: 9, middle: 5, lower: 1 },
    ])
  })
})

describe('indicator bars', () => {
  const daily = [
    bar('2026-11-02', 100), bar('2026-11-03', 102), bar('2026-11-04', 101), // warm-up, before start
    bar('2026-11-09', 104), bar('2026-11-10', 103, { high: null }), bar('2026-11-13', 107),
    bar('2026-11-16', 106), bar('2026-11-17', 110),
  ]

  it('keys only the requested indicators, in a fixed order', () => {
    const [first] = indicatorSeries(daily, ['bollinger', 'rsi'])
    expect(Object.keys(first)).toEqual(['rsi', 'bollinger'])
  })

  it('restarts only the range indicators after an unknown high', () => {
    const days = Array.from({ length: 60 }, (_, index) => bar(new Date(Date.UTC(2026, 8, index + 1)).toISOString().slice(0, 10), 100))
    days[30].high = null
    const values = indicatorSeries(days, ['rsi', 'kd', 'atr', 'dmi'])
    expect(values[29]).toMatchObject({ kd: { k: 50, d: 50 }, atr: 2, dmi: { adx: 0 } })
    expect(values[30]).toEqual({ rsi: 50, kd: { k: null, d: null }, atr: null, dmi: { plus_di: null, minus_di: null, adx: null } })
    expect(values[38].kd).toEqual({ k: null, d: null })
    expect(values[39].kd).toEqual({ k: 50, d: 50 })
    expect(values[45].atr).toBe(2)
    expect(values[58].dmi?.adx).toBe(0)
  })

  it('reports values at each week end, computed on daily data including warm-up days', () => {
    const daySeries = indicatorSeries(daily, ['rsi', 'kd'])
    const weeks = buildBars(daily, '2026-11-09', 'week', [], ['rsi', 'kd'])
    expect(weeks.map((week) => [week.end_date, week.indicators])).toEqual([
      ['2026-11-13', daySeries[5]],
      ['2026-11-17', daySeries[7]],
    ])
    expect(weeks[0]).not.toHaveProperty('moving_averages')
  })

  it('adds nothing when no indicators are requested', () => {
    expect(buildBars(daily, '2026-11-09', 'day', [])[0]).not.toHaveProperty('indicators')
  })
})

describe('atr', () => {
  it('seeds with the mean of the first true ranges, then smooths like Wilder', () => {
    // True ranges from day 2: gap up 14 - 10 = 4, 15 - 13 = 2, gap down 14 - 8 = 6.
    // Period 2: (4 + 2) / 2 = 3, then (3 + 6) / 2 = 4.5.
    expect(atr([11, 14, 15, 10], [9, 12, 13, 8], [10, 13, 14, 9], 2)).toEqual([null, null, 3, 4.5])
  })
})

describe('dmi', () => {
  it('is all +DI and full strength in a steady rise, and the mirror image in a fall', () => {
    // Each day the range moves up 1 and spans 2, so +DM / TR = 1 / 2.
    const rise = Array.from({ length: 10 }, (_, index) => 10 + index)
    const up = dmi(rise.map((value) => value + 1), rise.map((value) => value - 1), rise, 3)
    expect(up[2]).toEqual({ plus_di: null, minus_di: null, adx: null })
    expect(up[3]).toEqual({ plus_di: 50, minus_di: 0, adx: null })
    expect(up[5]).toEqual({ plus_di: 50, minus_di: 0, adx: 100 })
    const fall = [...rise].reverse()
    expect(dmi(fall.map((value) => value + 1), fall.map((value) => value - 1), fall, 3).at(-1)).toEqual({ plus_di: 0, minus_di: 50, adx: 100 })
  })

  it('is zero, not an error, when the price never moves', () => {
    expect(dmi([5, 5, 5, 5], [5, 5, 5, 5], [5, 5, 5, 5], 2).at(-1)).toEqual({ plus_di: 0, minus_di: 0, adx: 0 })
  })
})

describe('obv', () => {
  it('adds volume on a rise, subtracts it on a fall and ignores an unchanged close', () => {
    expect(obv([10, 11, 11, 9], [100, 20, 30, 50])).toEqual([0, 20, 20, -30])
    expect(obv([10, 11], [100, null])).toEqual([null, null])
  })
})

describe('lastCross', () => {
  it('finds the latest change of side, and does not count a touch', () => {
    expect(lastCross([1, 3, 1, 3], [2, 2, 2, 2])).toEqual({ type: 'golden', index: 3 })
    expect(lastCross([null, 3, 2, 3], [2, 2, 2, 2])).toBeNull()
    // Below, level, then above: the cross is the day it gets above.
    expect(lastCross([1, 2, 3, 4], [2, 2, 2, 2])).toEqual({ type: 'golden', index: 2 })
    expect(lastCross([1, 3, null, 1], [2, 2, null, 2])).toBeNull()
  })
})

/** Bars are [date, high, low, close, volume]. */
const golden = JSON.parse(readFileSync(new URL('./data/indicators-2330.json', import.meta.url), 'utf8')) as {
  bars: [string, number, number, number, number][]
  reference: ({ date: string } & Record<string, number>)[]
}

describe('indicators against TA-Lib', () => {
  it('match on 200 real days of 2330', () => {
    const bars = golden.bars.map(([date, high, low, close, volume]) =>
      bar(date, close, { high, low, volume })
    )
    const ours = indicatorSeries(bars, INDICATORS)
    for (const { date, ...expected } of golden.reference) {
      const { rsi, macd, bollinger, atr, dmi, obv } = ours[bars.findIndex((entry) => entry.date === date)]
      const values: Record<string, number | null | undefined> = { rsi, ...macd, ...bollinger, atr, ...dmi, obv }
      for (const [name, reference] of Object.entries(expected)) {
        const digits = ['rsi', 'plus_di', 'minus_di', 'adx'].includes(name) ? 2 : 4
        expect(values[name], `${date} ${name}`).toBe(Number(reference.toFixed(digits)))
      }
    }
  })
})

describe('get_history indicators', () => {
  const context = { signal: new AbortController().signal }

  /** Weekdays of a month as ISO dates. */
  function tradingDays(month: string): string[] {
    const days: string[] = []
    const cursor = new Date(`${month}-01T00:00:00Z`)
    while (cursor.toISOString().startsWith(month)) {
      if (cursor.getUTCDay() % 6 !== 0) days.push(cursor.toISOString().slice(0, 10))
      cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
    return days
  }

  const roc = (iso: string) => `${Number(iso.slice(0, 4)) - 1911}/${iso.slice(5, 7)}/${iso.slice(8)}`
  const twseRow = (date: string, close: number) => [
    roc(date), '41,165,068', '95,950,896,264', `${close - 10}.00`, `${close + 5}.00`, `${close - 20}.00`, `${close}.00`, '-40.00', '298,087', '',
  ]
  const twseRoute = (url: URL) => {
    const date = url.searchParams.get('date')!
    const month = `${date.slice(0, 4)}-${date.slice(4, 6)}`
    // Closes wander up and down so RSI and KD are not pinned at the extremes.
    return { stat: 'OK', data: tradingDays(month).filter((day) => day <= '2026-11-13').map((day, index) => twseRow(day, 1000 + ((index * 7) % 23))) }
  }

  beforeEach(() => {
    resetHistoryCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('fills the 240-day average, ATR, DMI and OBV from the first bar', async () => {
    const { calls } = stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twseRoute })
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', moving_averages: [240], indicators: ['atr', 'dmi', 'obv'] }, context)
    const [first] = result.bars as { moving_averages: { ma240: number | null }; indicators: Record<string, unknown> }[]
    expect(first.moving_averages.ma240).not.toBeNull()
    expect(first.indicators).toEqual({ atr: expect.any(Number), dmi: { plus_di: expect.any(Number), minus_di: expect.any(Number), adx: expect.any(Number) }, obv: expect.any(Number) })
    expect(validate(getHistoryTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
    // 240 trading days before November 2026 reach into late 2025.
    expect(calls.filter((url) => url.pathname.endsWith('/STOCK_DAY')).map((url) => url.searchParams.get('date')).sort()[0]! <= '20251201').toBe(true)
  })

  it('loads enough earlier months for MACD to settle and returns values from the first bar', async () => {
    const { calls } = stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twseRoute })
    const result = await getHistoryTool.run(
      { symbol: '2330', start: '2026-11-02', indicators: ['bollinger', 'macd', 'rsi', 'kd', 'rsi'] },
      context
    )

    const months = calls.filter((url) => url.hostname === 'www.twse.com.tw').map((url) => url.searchParams.get('date'))
    expect(months.at(-1)).toBe('20251001')
    expect(result.warmup).toMatchObject({ target: 274, available: expect.any(Number) })
    expect(result.notes).toEqual([])

    const bars = result.bars as { date: string; indicators: Record<string, unknown> }[]
    expect(bars).toHaveLength(10)
    expect(bars[0].date).toBe('2026-11-02')
    expect(Object.keys(bars[0].indicators)).toEqual(['rsi', 'macd', 'kd', 'bollinger'])
    for (const value of Object.values(bars[0].indicators)) {
      const fields = typeof value === 'object' && value !== null ? Object.values(value) : [value]
      expect(fields.every((field) => typeof field === 'number')).toBe(true)
    }
    expect(bars[0]).not.toHaveProperty('moving_averages')
    expect(validate(getHistoryTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
  })

  it('looks past a whole month without trades when warming up an indicator', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': (url) => {
        const month = url.searchParams.get('date')!.slice(0, 6)
        if (month === '202610') return { stat: '很抱歉，沒有符合條件的資料!' }
        return { stat: 'OK', data: tradingDays(`${month.slice(0, 4)}-${month.slice(4)}`)
          .map((day) => twseRow(day, month === '202611' ? 110 : 100)) }
      },
    })
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', indicators: ['rsi'], moving_averages: [5] }, context)
    expect(result.summary).toMatchObject({ reference_date: '2026-09-30', reference_close: 100 })
    expect((result.bars as Record<string, unknown>[])[0]).toMatchObject({ moving_averages: { ma5: 102 }, indicators: { rsi: 100 } })
    expect(result.notes).toEqual([])
  })

  it('reports a missing intraday high without corrupting the low or close-based values', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': (url) => {
        const page = twseRoute(url)
        for (const row of page.data) if (row[0] === '115/11/13') row[4] = '--'
        return page
      },
    })
    const result = await getHistoryTool.run({ symbol: '2330', start: '2026-11-02', indicators: ['kd', 'rsi'] }, context)
    expect(result.summary).toMatchObject({ high: null, low: { price: 980 } })
    expect((result.bars as Record<string, unknown>[]).at(-1)).toMatchObject({
      high: null, indicators: { kd: { k: null, d: null }, rsi: expect.any(Number) },
    })
    expect(result.notes).toEqual([expect.stringContaining('2026-11-13')])
    expect(validate(getHistoryTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
  })

  it('returns output that matches the schema with both moving averages and indicators', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twseRoute })
    const result = await getHistoryTool.run(
      { symbol: '2330', start: '2026-11-02', moving_averages: [5, 20], indicators: ['rsi', 'macd'] },
      context
    )

    const bars = result.bars as { moving_averages: Record<string, number | null> }[]
    expect(Object.keys(bars[0].moving_averages)).toEqual(['ma5', 'ma20'])
    expect(validate(getHistoryTool.outputSchema as JsonSchema, result, 'result')).toEqual([])
  })

  it('accepts only known indicator names', () => {
    expect(validate(getHistoryTool.inputSchema, { symbol: '2330', indicators: ['rsi', 'vwap'] })).toEqual([
      `arguments.indicators[1] must be one of: ${INDICATORS.join(', ')}`,
    ])
  })

  it('warms up every requested indicator and samples the same daily values at weekly closes', async () => {
    stubFetch({ 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twseRoute })
    const input = { symbol: '2330', start: '2026-11-02', indicators: [...INDICATORS].reverse() }
    expect(validate(getHistoryTool.inputSchema, input)).toEqual([])
    const daily = await getHistoryTool.run(input, context)
    const weekly = await getHistoryTool.run({ ...input, interval: 'week' }, context)
    type Row = { end_date: string; indicators: Record<string, unknown> }
    const days = daily.bars as Row[]
    expect(daily.notes).toEqual([])
    expect(Object.keys(days[0].indicators)).toEqual(INDICATORS)
    for (const [name, value] of Object.entries(days[0].indicators)) {
      expect(value, name).not.toBeNull()
      if (value && typeof value === 'object') expect(Object.values(value), name).not.toContain(null)
    }
    for (const week of weekly.bars as Row[]) {
      expect(week.indicators).toEqual(days.find((day) => day.end_date === week.end_date)!.indicators)
    }
    expect(validate(getHistoryTool.outputSchema as JsonSchema, daily, 'result')).toEqual([])
  })

  it('suppresses only money flow windows spanning a split and reports the original volumes', async () => {
    stubFetch(
      { 'openapi.tdcc.com.tw': () => tdccRecords, 'www.twse.com.tw': twseRoute },
      (url) => shareTable(url) === 'TWTCAU'
        ? splitTable([['115/10/09', '0050', '元大台灣50', '分割', '1,000.00', '250.00']])
        : { stat: 'OK', fields: [], data: [] }
    )
    const result = await getHistoryTool.run({ symbol: '0050', start: '2026-10-08', indicators: ['mfi', 'cmf', 'donchian20'] }, context)
    const bars = result.bars as { date: string; volume: number; indicators: Record<string, unknown> }[]
    expect(bars[0].indicators).toMatchObject({ cmf: 0.6, mfi: expect.any(Number) })
    expect(bars[1]).toMatchObject({ date: '2026-10-09', indicators: { cmf: null, mfi: null, donchian20: expect.any(Object) } })
    expect(bars[15].indicators).toMatchObject({ cmf: null, mfi: expect.any(Number) })
    expect(bars[19].indicators.cmf).toBeNull()
    expect(bars[20].indicators.cmf).toBe(0.6)
    expect(bars.every((day) => day.volume === 41_165_068)).toBe(true)
  })

  it('explains null early values for a security with too little history', async () => {
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.tpex.org.tw': (url: URL) => {
        const month = url.searchParams.get('date')!.slice(0, 7).replace('/', '-')
        const rows = month === '2026-11' ? tradingDays(month).filter((day) => day <= '2026-11-13').map((day) => [roc(day), '10,402', '7,831,069', '740.00', '770.00', '731.00', '760.00', '4.00', '22,796']) : []
        return { stat: 'ok', tables: [{ data: rows }] }
      },
    })
    const result = await getHistoryTool.run({ symbol: '6488', indicators: ['kd', 'rsi'], moving_averages: [5] }, context)

    expect(result.notes).toEqual([
      'Not enough earlier data for ma5, rsi, kd at the start of the window; early values are null.',
      expect.stringContaining('excludes block trades'),
    ])
    const bars = result.bars as { indicators: { rsi: number | null; kd: { k: number | null } } }[]
    expect(bars[0].indicators).toEqual({ rsi: null, kd: { k: null, d: null } })
    expect(bars[8].indicators.kd.k).not.toBeNull() // 9th trading day
    expect(bars[8].indicators.rsi).toBeNull()
  })
})
