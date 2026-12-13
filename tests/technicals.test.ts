import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { rsi } from '../src/core/indicators.js'
import { type TechnicalBar, technicals } from '../src/core/technicals.js'
import { screenStocksTool } from '../src/tools/screen-stocks.js'
import { shareTable, splitTable, stubFetch } from './fixtures.js'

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
    })
  })

  it('leaves out what the days cannot support', () => {
    expect(technicals(bars([10, 9, 8, 9, 10]))).toEqual({ ma5_gap: round((10 / 9.2 - 1) * 100) })
    expect(technicals([])).toEqual({})
    // A missing volume on one of the six days: no ratio.
    expect(technicals([...bars([10, 10, 10, 10, 10]), { close: 10, high: 10, low: 10, volume: null }])).not.toHaveProperty('volume_ratio')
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
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-26T08:00:00Z')) // Thursday 16:00 Taipei
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('loads as many earlier days as the metrics need and screens both exchanges', async () => {
    const { calls } = stubFetch({
      'www.twse.com.tw': (url) => {
        const date = url.searchParams.get('date')!
        const age = DAYS.indexOf(date)
        if (age < 0) return { stat: '很抱歉，沒有符合條件的資料!' }
        return { stat: 'OK', date, tables: [{ title: '每日收盤行情(全部)', data: ['2330', '2303'].map((code) => twseQuote(code, close(code, age), volume(code, age))) }] }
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

  it('restates prices before a split and leaves volume_ratio out, then says so', async () => {
    // 2330 traded at four times today's basis until it split 1:4 on 2026-11-24.
    const traded = (age: number) => (age <= 2 ? 262.5 - 2.5 * age : 1050 - 10 * age)
    stubFetch(
      {
        'www.twse.com.tw': (url) => {
          const date = url.searchParams.get('date')!
          const age = DAYS.indexOf(date)
          if (age < 0) return { stat: '很抱歉，沒有符合條件的資料!' }
          return { stat: 'OK', date, tables: [{ title: '每日收盤行情(全部)', data: [twseQuote('2330', traded(age), 1000)] }] }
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
          ? { stat: 'OK', date, tables: [{ title: '每日收盤行情(全部)', data: [twseQuote('0050', 60, 1000), twseQuote('0056', 40, 1000)] }] }
          : { stat: '很抱歉，沒有符合條件的資料!' }
      },
    })
    const result = await screenStocksTool.run({ market: 'tse', types: ['etf'], min_dividend_yield: 5 }, context)
    expect(result.results).toEqual([expect.objectContaining({ code: '0056', dividend_yield: 10 })])
    expect((result.notes as string[]).join(' ')).toContain('ETF dividend_yield is computed here, not published')
  })
})
