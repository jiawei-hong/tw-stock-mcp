import { resetDailyQuotesCache } from '../src/core/daily-quotes.js'
import { marginUrl, parseMargin, resetMarginCache } from '../src/core/margin.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getMarginTradingTool } from '../src/tools/get-margin-trading.js'
import { withQuality } from '../src/tools/quality.js'
import { quoteFields, stubFetch, tdccRecords } from './fixtures.js'

// The pause between days only spaces out real requests; skip it in tests.
vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }))

// Real rows from TWSE MI_MARGN (selectType=ALL) and TPEx margin_bal_result for 2026-11-24, in lots.
const twse2330 = ['2330', '台積電', '914', '565', '32', '30,970', '31,287', '6,483,092', '2', '1', '1', '54', '52', '6,483,092', '0', ' ']
const twse2317 = ['2317', '鴻海', '802', '1,184', '22', '49,422', '49,018', '3,518,936', '11', '15', '0', '585', '589', '3,518,936', '0', ' ']
const twse1310 = ['1310', '台苯', '0', '56', '0', '7,943', '7,887', '0', '11', '0', '0', '17', '6', '0', '0', 'OX ']
const twse00878 = ['00878', '國泰永續高股息', '1,947', '612', '5', '13,208', '14,538', '5,051,447', '22', '204', '0', '192', '374', '5,051,447', '10', ' ']
const twse2236 = ['2236', '百達-KY', '3', '21', '0', '13,610', '13,592', '15,879', '10', '1', '0', '21', '12', '15,879', '0', '@ ']
// 2026-11-23: its short balance (53) is restated as 54 in the next day's previous balance.
const twse2330Prev = ['2330', '台積電', '2,796', '1,469', '121', '29,764', '30,970', '6,483,092', '28', '23', '1', '59', '53', '6,483,092', '22', ' ']
const twseTotals = [
  ['融資(交易單位)', '1,701,243', '248,616', '17,534', '8,529,881', '9,964,974'],
  ['融券(交易單位)', '14,004', '30,431', '2,771', '172,957', '186,613'],
  ['融資金額(仟元)', '27,267,479', '6,371,276', '1,198,553', '433,807,523', '453,505,173'],
]
const twseTotals1218 = [
  ['融資(交易單位)', '337,843', '380,785', '13,996', '8,530,791', '8,473,853'],
  ['融券(交易單位)', '20,817', '29,688', '7,467', '186,581', '187,985'],
  ['融資金額(仟元)', '22,555,592', '24,050,594', '1,067,139', '424,526,530', '421,964,389'],
]
// 2026-11-13, standing in for 2026-11-23 in the multi-day tests.
const twseTotalsPrev = [
  ['融資(交易單位)', '374,161', '355,423', '13,847', '9,016,207', '9,021,098'],
  ['融券(交易單位)', '22,702', '24,779', '3,826', '210,522', '208,773'],
  ['融資金額(仟元)', '26,592,882', '22,557,491', '911,082', '533,474,629', '536,598,938'],
]
const tpex6488 = ['6488', '環球晶', '8,325', '23', '13', '54', '8,281', '225', '6.27', '132,028', '113', '1', '0', '0', '114', '0', '0.08', '132,028', '0', '']
const tpex2035 = ['2035', '唐榮', '0', '0', '0', '0', '0', '0', '0.0', '0', '0', '0', '0', '0', '0', '0', '0.0', '0', '0', '11OX   C']
const tpexTotals = [
  ['', '合計(張)', '1,868,002', '37,611', '28,366', '4,174', '1,873,073', '', '', '', '21,932', '2,364', '1,756', '491', '22,049', '', '', '', '', ''],
  ['', '融資金(仟元)', '127,812,348', '2,381,776', '1,061,690', '285,705', '128,846,729', '', '', '', '', '', '', '', '', '', '', '', '', ''],
]

const twseResponse = (date: string, rows: string[][], totals = twseTotals) => ({
  stat: 'OK',
  date,
  tables: [
    { title: `115年${date.slice(4, 6)}月${date.slice(6)}日 信用交易統計`, fields: ['項目', '買進', '賣出', '現金(券)償還', '前日餘額', '今日餘額'], data: totals },
    { title: `115年${date.slice(4, 6)}月${date.slice(6)}日 融資融券彙總 (全部)`, data: rows },
  ],
})
const tpexResponse = (date: string, rows: string[][], summary = tpexTotals) => ({
  date,
  stat: 'ok',
  tables: [{ title: '上櫃股票融資融券餘額', totalCount: rows.length, data: rows, summary: rows.length ? summary : [] }],
})
const NO_DATA = { stat: '很抱歉，沒有符合條件的資料' }

/** The day a request asks for, as YYYYMMDD. */
const askedDate = (url: URL) => {
  const roc = url.searchParams.get('d')
  if (!roc) return url.searchParams.get('date')
  const [year, month, day] = roc.split('/')
  return `${Number(year) + 1911}${month}${day}`
}

describe('parseMargin', () => {
  it('distinguishes zero from missing or inconsistent daily credit balances', () => {
    const twse = ['2330', '台積電', '704', '1,326', '10', '28,596', '27,964', '6,483,091', '0', '13', '0', '5', '18', '6,483,091', '1', ' ']
    const tpex = ['8299', '群聯', '7,270', '171', '176', '11', '7,254', '174', '13.1', '55,359', '267', '39', '4', '24', '278', '3', '0.5', '55,359', '0', '']
    expect(parseMargin(twseResponse('20261218', [twse]), 'tse')?.rows[0]).toMatchObject({
      margin: { balance: 27_964_000 }, short: { balance: 18_000, buy: 0 },
    })
    expect(parseMargin(tpexResponse('20261218', [tpex]), 'otc')?.rows[0]).toMatchObject({ margin: { balance: 7_254_000 }, short: { balance: 278_000 } })
    for (const value of ['', '--', 'bad', '27,965']) {
      const row = Object.assign([...twse], { 6: value })
      expect(() => parseMargin(twseResponse('20261218', [row]), 'tse')).toThrow(/2330/)
    }
    expect(() => parseMargin(twseResponse('20261218', [twse.slice(0, 12)]), 'tse')).toThrow(/2330/)
    expect(() => parseMargin(tpexResponse('20261218', [Object.assign([...tpex], { 14: '279' })]), 'otc')).toThrow(/8299/)
  })

  it('maps the TWSE layout to shares so the balances reconcile', () => {
    const { rows } = parseMargin(twseResponse('20261124', [twse2330]), 'tse')!
    expect(rows).toEqual([
      {
        code: '2330', name: '台積電', market: 'tse',
        margin: { buy: 914_000, sell: 565_000, redemption: 32_000, previous_balance: 30_970_000, balance: 31_287_000, limit: 6_483_092_000 },
        short: { buy: 2_000, sell: 1_000, redemption: 1_000, previous_balance: 54_000, balance: 52_000, limit: 6_483_092_000 },
        offset: 0,
        restrictions: [],
      },
    ])
    const { margin, short } = rows[0]
    expect(margin.previous_balance + margin.buy - margin.sell - margin.redemption).toBe(margin.balance)
    expect(short.previous_balance + short.sell - short.buy - short.redemption).toBe(short.balance)
  })

  it('maps the TPEx layout, which lists short sales before covers', () => {
    const { rows } = parseMargin(tpexResponse('20261124', [tpex6488]), 'otc')!
    expect(rows[0]).toMatchObject({
      code: '6488', market: 'otc',
      margin: { buy: 23_000, sell: 13_000, redemption: 54_000, previous_balance: 8_325_000, balance: 8_281_000, limit: 132_028_000 },
      short: { buy: 0, sell: 1_000, redemption: 0, previous_balance: 113_000, balance: 114_000, limit: 132_028_000 },
    })
    const { margin, short } = rows[0]
    expect(margin.previous_balance + margin.buy - margin.sell - margin.redemption).toBe(margin.balance)
    expect(short.previous_balance + short.sell - short.buy - short.redemption).toBe(short.balance)
  })

  it('converts both exchanges\' market totals to shares and TWD', () => {
    expect(parseMargin(twseResponse('20261124', [twse2330]), 'tse')!.summary).toEqual({
      market: 'tse',
      margin: { buy: 1_701_243_000, sell: 248_616_000, redemption: 17_534_000, previous_balance: 8_529_881_000, balance: 9_964_974_000 },
      short: { buy: 14_004_000, sell: 30_431_000, redemption: 2_771_000, previous_balance: 172_957_000, balance: 186_613_000 },
      margin_amount: { buy: 27_267_479_000, sell: 6_371_276_000, redemption: 1_198_553_000, previous_balance: 433_807_523_000, balance: 453_505_173_000 },
    })
    expect(parseMargin(tpexResponse('20261124', [tpex6488]), 'otc')!.summary).toEqual({
      market: 'otc',
      margin: { buy: 37_611_000, sell: 28_366_000, redemption: 4_174_000, previous_balance: 1_868_002_000, balance: 1_873_073_000 },
      short: { buy: 1_756_000, sell: 2_364_000, redemption: 491_000, previous_balance: 21_932_000, balance: 22_049_000 },
      margin_amount: { buy: 2_381_776_000, sell: 1_061_690_000, redemption: 285_705_000, previous_balance: 127_812_348_000, balance: 128_846_729_000 },
    })
  })

  it('decodes the remark symbols on both exchanges', () => {
    const tse = parseMargin(twseResponse('20261124', [twse1310, twse2236]), 'tse')!.rows
    expect(tse.map((row) => row.restrictions)).toEqual([['margin_suspended', 'short_suspended'], ['margin_allocation']])
    const [otc] = parseMargin(tpexResponse('20261124', [tpex2035]), 'otc')!.rows
    expect(otc.restrictions).toEqual(['margin_suspended', 'short_suspended'])
  })

  it('skips the blank-coded 合計 row of TWSE\'s narrower selections', () => {
    const total = ['　', '合計', '161,822', '97,658', '8,400', '5,338,627', '5,394,391', '192,492,131', '8,073', '11,728', '2,231', '91,720', '93,144', '192,492,131', '965', '　']
    expect(parseMargin(twseResponse('20261124', [total, twse2330]), 'tse')!.rows.map((row) => row.code)).toEqual(['2330'])
  })

  it('treats both exchanges\' "no data" answers as null', () => {
    expect(parseMargin(NO_DATA, 'tse')).toBeNull()
    expect(parseMargin({ stat: '查詢日期大於今日，請重新查詢!' }, 'tse')).toBeNull()
    expect(parseMargin(tpexResponse('20261122', []), 'otc')).toBeNull()
  })

  it('refuses an answer for another day instead of mislabelling it', () => {
    expect(() => parseMargin(twseResponse('20261124', [twse2330]), 'tse', '2026-11-23')).toThrow(
      'TWSE answered with margin data for 20261124 instead of 2026-11-23'
    )
    expect(() => parseMargin({ stat: '系統忙線中' }, 'tse')).toThrow('Margin trading data unavailable: 系統忙線中')
  })

  it('builds exchange URLs with ROC dates for TPEx and every TWSE security', () => {
    expect(marginUrl('2026-11-24', 'otc')).toContain('margin_bal_result.php?l=zh-tw&o=json&d=115%2F11%2F24')
    expect(marginUrl('2026-11-24', 'tse')).toContain('MI_MARGN?date=20261124&selectType=ALL&response=json')
  })
})

describe('get_margin_trading', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetMarginCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-25T04:00:00Z')) // Wednesday noon in Taipei, before publication
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const routes = () =>
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': (url) =>
        askedDate(url) === '20261124' ? twseResponse('20261124', [twse2330, twse2317, twse1310, twse00878]) : NO_DATA,
      'www.tpex.org.tw': (url) => tpexResponse(askedDate(url)!, askedDate(url) === '20261124' ? [tpex6488] : []),
    })

  it('falls back to the latest published day and looks up symbols on both markets', async () => {
    const { calls } = routes()
    const result = await getMarginTradingTool.run({ symbols: ['2330', '6488.TWO', '鴻海', '9999'] }, context)

    expect(calls.filter((url) => url.pathname.endsWith('MI_MARGN')).map((url) => url.searchParams.get('date'))).toEqual(['20261125', '20261124'])
    expect(result).toMatchObject({
      date: '2026-11-24',
      trading_days: 1,
      unit: 'shares',
      stocks: [
        {
          code: '2330',
          margin: { balance: 31_287_000, change: 317_000, limit: 6_483_092_000, utilization_percent: 0.48 },
          short: { balance: 52_000, change: -2_000 },
          short_margin_ratio_percent: 0.17,
        },
        { code: '6488', market: 'otc', margin: { utilization_percent: 6.27 }, short_margin_ratio_percent: 1.38 },
        { code: '2317', name: '鴻海', margin: { change: -404_000 } },
      ],
      unresolved: [{ input: '9999', reason: expect.stringContaining('No margin trading data for this code') }],
      notes: ['Latest available trading day: 2026-11-24.'],
    })
    expect((result.stocks as object[])[0]).not.toHaveProperty('daily')
  })

  it('reports no utilisation while margin is suspended', async () => {
    routes()
    const result = await getMarginTradingTool.run({ symbols: ['1310'] }, context)
    expect((result.stocks as object[])[0]).toMatchObject({
      margin: { limit: 0, utilization_percent: null },
      restrictions: ['margin_suspended', 'short_suspended'],
    })
  })

  it('gives market totals per exchange and ranks balance changes', async () => {
    routes()
    const result = await getMarginTradingTool.run({ date: '2026-11-24', limit: 2 }, context)
    expect(result.market_summary).toMatchObject({
      tse: { margin_amount: { balance: 453_505_173_000, change: 19_697_650_000 }, short_margin_ratio_percent: 1.87 },
      otc: { margin: { balance: 1_873_073_000, change: 5_071_000 }, short_margin_ratio_percent: 1.18 },
    })
    const codes = (rows: unknown) => (rows as { code: string }[]).map((row) => row.code)
    expect(result.rank_by).toBe('margin')
    expect(codes(result.top_increases)).toEqual(['00878', '2330'])
    expect(codes(result.top_decreases)).toEqual(['2317', '1310'])

    const short = await getMarginTradingTool.run({ date: '2026-11-24', rank_by: 'short', market: 'tse' }, context)
    expect(Object.keys(short.market_summary as object)).toEqual(['tse'])
    expect(codes(short.top_increases)).toEqual(['00878', '2317'])
    expect(codes(short.top_decreases)).toEqual(['1310', '2330'])
  })

  it('explains a date with no data', async () => {
    routes()
    await expect(getMarginTradingTool.run({ date: '2026-11-22' }, context)).rejects.toThrow(
      'No margin trading data for 2026-11-22: not a trading day, or not published yet (published around 21:00 Taipei).'
    )
  })

  it('says where a security is listed when the requested market is wrong', async () => {
    routes()
    const result = await getMarginTradingTool.run({ symbols: ['2330', '6488'], market: 'otc' }, context)
    expect(result).toMatchObject({
      stocks: [{ code: '6488' }],
      unresolved: [
        {
          input: '2330',
          reason: '"2330" is not listed on market "otc", but it is listed as 2330 台積電 (tse, stock). Retry without market, or with that market.',
        },
      ],
    })
  })

  it('rejects a future date without asking the exchange', async () => {
    const { calls } = routes()
    await expect(getMarginTradingTool.run({ date: '2026-12-01' }, context)).rejects.toThrow(
      'date 2026-12-01 is in the future (today is 2026-11-25 in Taipei)'
    )
    expect(calls).toHaveLength(0)
  })
})

describe('get_margin_trading over several days', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetDailyQuotesCache()
    resetMarginCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-24T15:00:00Z')) // 23:00 Tuesday in Taipei, after publication
    // 11-24 and 11-23 trade, 11-20 is treated as a holiday; TPEx has not published 11-23.
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = askedDate(url)
        if (date === '20261124') return twseResponse(date, [twse2330, twse2317])
        if (date === '20261123') return twseResponse(date, [twse2330Prev], twseTotalsPrev)
        if (date && date < '20261120') return twseResponse(date, [twse2330Prev], twseTotalsPrev)
        return NO_DATA
      },
      'www.tpex.org.tw': (url) => tpexResponse(askedDate(url)!, askedDate(url) === '20261124' ? [tpex6488] : []),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('ends 1589 coverage at November 17 across single-day, multi-day and repeated requests with quality', async () => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const expired = ['1589', '永冠-KY', '0', '0', '0', '5', '5', '0', '0', '0', '0', '0', '0', '0', '0', 'OX!']
    const { calls } = stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': (url) => {
        const date = askedDate(url)!
        return twseResponse(date, date <= '20261117' ? [twse2330, expired] : [twse2330])
      },
    })
    const tool = withQuality(getMarginTradingTool)
    const args = { date: '2026-11-18', days: 2, market: 'tse', symbols: ['1589', '2330'] }
    const result = await tool.run(args, context)
    expect(result.stocks).toMatchObject([{ code: '2330' }])
    expect(result.unresolved).toMatchObject([{
      input: '1589', dates: ['2026-11-17'], missing_dates: ['2026-11-18'], reason: expect.stringContaining('2026-11-18'),
    }])
    expect(tool.outputSchema?.properties).toHaveProperty('unresolved.items.properties.missing_dates')
    const { quality, ...warm } = await tool.run({ ...args, include_quality: true }, context)
    expect(warm).toEqual(result)
    expect(quality).toMatchObject({ data_date: '2026-11-18', date_scope: 'market' })
    const before = await tool.run({ ...args, date: '2026-11-17', days: 1, symbols: ['1589'] }, context)
    expect(before.stocks).toMatchObject([{ code: '1589', margin: { balance: 5000 }, short: { balance: 0 }, restrictions: ['margin_suspended', 'short_suspended', 'trading_halted'] }])
    const only = await tool.run({ ...args, symbols: ['1589'] }, context)
    expect(only.notes).not.toContainEqual(expect.stringMatching(/balance and limit from/))
    expect(calls).toHaveLength(2)
    const single = await tool.run({ ...args, days: 1, symbols: ['1589'] }, context)
    expect(single).toMatchObject({ stocks: [], unresolved: [{ input: '1589', dates: [], missing_dates: ['2026-11-18'] }] })
    const period = await tool.run({ market: 'tse', symbols: ['1589'], start: '2026-11-16', date: '2026-12-01' }, context)
    expect(period).toMatchObject({
      trading_days: 12, stocks: [], unresolved: [{
        input: '1589', dates: ['2026-11-16', '2026-11-17'],
        missing_dates: [
          '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24',
          '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01',
        ],
      }],
    })
  })

  it('distinguishes a missing TPEx publication from the available date for a requested stock', async () => {
    const result = await getMarginTradingTool.run({ symbols: ['6488', '2330'], days: 2 }, context)
    expect(result.stocks).toMatchObject([{ code: '2330' }])
    expect(result.unresolved).toMatchObject([{
      input: '6488', dates: ['2026-11-24'], missing_dates: ['2026-11-23'], reason: expect.stringContaining('TPEx'),
    }])
    expect(result.coverage).toMatchObject([{ market: 'tse', missing_dates: [] }, { market: 'otc', missing_dates: ['2026-11-23'] }])
  })

  it('preserves the verified lot size per stock when mixed lot sizes preclude a market conversion', async () => {
    const fund = ['00687C', '國泰20年美債+櫃U', ...twse2330.slice(2)]
    stubFetch({ 'www.twse.com.tw': () => twseResponse('20261124', [twse2330, fund]) })
    const result = await getMarginTradingTool.run({ market: 'tse', date: '2026-11-24' }, context)
    expect(result.market_summary).toEqual({ tse: null })
    expect(result.coverage).toMatchObject([{ missing_summary_dates: ['2026-11-24'] }])
    expect(result.notes).toContainEqual(expect.stringMatching(/lot sizes.*2026-11-24/i))
    expect(result.top_increases).toMatchObject([
      { code: '2330', margin: { balance: 31_287_000 } }, { code: '00687C', margin: { balance: 3_128_700 } },
    ])
  })

  it('excludes a stock missing a middle day from totals and both credit rankings', async () => {
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = askedDate(url)!
        return twseResponse(date, date === '20261123' ? [twse2330] : [twse2330, twse2317])
      },
    })
    const args = { market: 'tse', date: '2026-11-24', start: '2026-11-20' } as const
    const result = await getMarginTradingTool.run({ ...args, symbols: ['2317', '2330'] }, context)
    expect(result.stocks).toMatchObject([{ code: '2330' }])
    expect(result.unresolved).toMatchObject([{
      input: '2317', dates: ['2026-11-20', '2026-11-24'], missing_dates: ['2026-11-23'],
    }])
    for (const rank_by of ['margin', 'short'] as const) {
      const ranking = await getMarginTradingTool.run({ ...args, rank_by }, context)
      for (const side of ['top_increases', 'top_decreases']) {
        expect(ranking[side]).not.toContainEqual(expect.objectContaining({ code: '2317' }))
      }
    }
  })

  it('rejects duplicate credit rows before they can mask a missing day', async () => {
    stubFetch({ 'www.twse.com.tw': () => twseResponse('20261124', [twse2330, twse2330]) })
    await expect(getMarginTradingTool.run({ date: '2026-11-24', market: 'tse' }, context)).rejects.toThrow(/duplicate.*2330/i)
  })

  it('sums flows, keeps the first previous and the last balance, and restates daily balances', async () => {
    const result = await getMarginTradingTool.run({ symbols: ['2330', '2317'], days: 2 }, context)
    expect(result).toMatchObject({ date: '2026-11-24', start_date: '2026-11-23', end_date: '2026-11-24', trading_days: 2 })

    const [tsmc] = result.stocks as {
      margin: Record<string, number>
      short: Record<string, number>
      offset: number
      daily: Record<string, number | string>[]
    }[]
    expect(tsmc.margin).toMatchObject({ buy: 3_710_000, sell: 2_034_000, previous_balance: 29_764_000, balance: 31_287_000, change: 1_523_000 })
    expect(tsmc.short).toMatchObject({ previous_balance: 59_000, balance: 52_000, change: -7_000 })
    expect(tsmc.offset).toBe(22_000)
    // 11-23's own report says 53 lots short; 11-24 restates it as 54.
    expect(tsmc.daily.map((day) => [day.date, day.short_balance, day.short_change])).toEqual([
      ['2026-11-23', 54_000, -5_000],
      ['2026-11-24', 52_000, -2_000],
    ])
    expect(tsmc.daily.reduce((sum, day) => sum + (day.margin_change as number), 0)).toBe(tsmc.margin.change)
    expect(result.stocks).toHaveLength(1)
    expect(result.unresolved).toMatchObject([{ input: '2317', dates: ['2026-11-24'], missing_dates: ['2026-11-23'] }])
    expect(result.notes).toEqual([
      'Latest available trading day: 2026-11-24.',
      'Buys, sells, redemptions and offsets are totals over 2 trading days (2026-11-23 to 2026-11-24); previous_balance is from 2026-11-23, balance and limit from 2026-11-24.',
      'TPEx margin data was not available for 2026-11-23. TPEx stocks are excluded from period totals and rankings.',
    ])
  })

  it('combines market totals over the period and says which are incomplete', async () => {
    const result = await getMarginTradingTool.run({ days: 2 }, context)
    expect(result.market_summary).toMatchObject({
      tse: {
        margin: { buy: (374_161 + 1_701_243) * 1000, previous_balance: 9_016_207_000, balance: 9_964_974_000 },
        margin_amount: { previous_balance: 533_474_629_000, balance: 453_505_173_000, change: 453_505_173_000 - 533_474_629_000 },
      },
      otc: null,
    })
    expect(result.notes).toContain('TPEx market totals are not available for every day in the period.')
    expect(result.top_decreases).not.toContainEqual(expect.objectContaining({ code: '6488' }))
  })

  it.each([
    ['summary date', { date: '20261217' }],
    ['summary title', { title: '115年12月17日 信用交易統計' }],
    ['dotted ROC title', { title: '115.12.17 信用交易統計' }],
    ['spaced ROC title', { title: '115 年 12 月 17 日 信用交易統計' }],
    ['spaced Gregorian title', { title: '信用交易統計 (2026 / 12 / 17)' }],
    ['full-width dotted title', { title: '２０２６．１２．１７ 信用交易統計' }],
    ['multiple effective dates around a note', { title: '信用交易統計 115/12/18（註1：115/12/16修正）２０２６．１２．１７' }],
    ['date after a footnote', { title: '信用交易統計【備註：未含盤後】115.12.17' }],
    ['date after a separate note clause', { title: '信用交易統計 附註：未含盤後，115.12.17' }],
    ['date followed by a category number', { title: '信用交易統計 115年12月17日 - 3項' }],
    ['wrong margin balance', { data: [['融資(交易單位)', '0', '0', '0', '0', '88'], ...twseTotals1218.slice(1)] }],
    ['wrong short balance', { data: [twseTotals1218[0], ['融券(交易單位)', '1', '2', '0', '2', '1'], twseTotals1218[2]] }],
    ['duplicate category', { data: [...twseTotals1218, twseTotals1218[1]] }],
    ['missing category', { data: twseTotals1218.slice(1) }],
  ] as const)('rejects a bad TWSE %s and retries with the corrected report', async (_, change) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const valid = twseResponse('20261218', [twse2330], twseTotals1218)
    const invalid = { ...valid, tables: [{ ...valid.tables[0], ...change }, valid.tables[1]] }
    let bad = true
    stubFetch({ 'www.twse.com.tw': () => bad ? invalid : valid })
    const args = { market: 'tse', date: '2026-12-18' } as const
    await expect(getMarginTradingTool.run(args, context)).rejects.toThrow(/summary|margin|信用交易統計/i)
    bad = false
    const corrected = await getMarginTradingTool.run(args, context)
    expect(corrected.market_summary).toMatchObject({ tse: {
      margin: { balance: 8_473_853_000 }, short: { balance: 187_985_000 }, margin_amount: { balance: 421_964_389_000 },
    } })
  })

  it.each([
    '（附註：未含盤後）115 年 12 月 17 日',
    '115年12月17日 - 3 項',
    '１１５年１２月１７日 － ３　項',
    '「附註：未含盤後」115 年 12 月 17 日',
    '『附註：未含盤後』115 年 12 月 17 日',
    '〈附註：未含盤後〉資料日：115年12月17日',
    '115年12月17日 - 3 日合計',
    '附註：未含盤後、資料日期：115年12月17日',
    '附註：未含盤後、資料日期為115年12月17日',
    '附註：未含盤後、資料日期係115年12月17日',
    '附註：未含盤後、資料日期=115年12月17日',
    '附註：未含盤後、資料日期＝115年12月17日',
    '附註：未含盤後、資料 日 期 係　民國115年12月17日',
    '附註：未含盤後、資料日期 115年12月17日',
    '（附註：未含盤後、資料日期係115年12月17日）',
    '（附註：未含盤後、資料日期=115年12月17日）',
    '（附註：未含盤後、資料日期＝115年12月17日）',
    '（附註：未含盤後、資料日期 民國115年12月17日）',
    '（附註：未含盤後、資料日期（民國）115年12月17日）',
    '【說明：扣除（盤後）、資料日為民國115年12月17日】',
    '「備註：資料日期是１１５年１２月１７日」',
  ])('rechecks the margin date with and without quality for %s', async (tail) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const wrong = twseResponse('20261218', [twse2330])
    wrong.tables[0].title = '信用交易統計' + tail
    const valid = twseResponse('20261218', [twse2330], twseTotals1218)
    valid.tables[0].title = '信用交易統計115年12月18日（註１．115年12月17日修正）'
    let report = wrong
    const { calls } = stubFetch({ 'www.twse.com.tw': () => report })
    const tool = withQuality(getMarginTradingTool)
    const run = (include_quality: boolean) => tool.run({ date: '2026-12-18', market: 'tse', include_quality }, context)
    for (const quality of [false, true]) await expect(run(quality)).rejects.toThrow(/1151217.*2026-12-18/)
    report = valid
    for (const quality of [true, false]) expect((await run(quality)).market_summary).toMatchObject({ tse: { margin: { balance: 8_473_853_000 } } })
    expect(calls.filter((url) => url.pathname.endsWith('MI_MARGN'))).toHaveLength(3)
  })

  it.each([
    '115.12.18 信用交易統計（註：115/12/17 修正）',
    '信用交易統計 2026 - 12 - 18，期間 115/12/01 至 115/12/18',
    '115 年 12 月 18 日 信用交易統計 2026-12-01 - 2026-12-18',
    '信用交易統計115年12月18日（期間：115年12月1日至17日）',
    '信用交易統計115年12月18日（註1：115年12月17日修正）',
    '信用交易統計115年12月18日（註1、115年12月17日修正）',
    '信用交易統計115年12月18日（註１．115年12月17日修正）',
    '信用交易統計115年12月18日〈附註：資料日期：115年12月17日修正〉',
    '信用交易統計115年12月18日（附註：資料日期係115年12月17日修正）',
    '信用交易統計115年12月18日（附註：資料日期 民國115年12月17日修正）',
    '信用交易統計115年12月18日（附註：資料日期（民國）115年12月1日至17日）',
    '信用交易統計115年12月18日【說明：資料日係１１５年１２月１７日 修正】',
    '信用交易統計115年12月18日（附註：未含盤後、資料日期＝115年12月1日至17日）',
    '信用交易統計115年12月18日 附註：資料日期係115年12月17日修正',
    '信用交易統計115年12月18日 附註：不含盤後、資料日期＝115年12月1日至115年12月17日',
    '信用交易統計115年12月18日「註１、１１５年１２月１７日修正」',
    '信用交易統計（註２：２０２６．１２．１７修正）115年12月18日',
    '信用交易統計（附註：未含（盤後），115年12月17日修正）115年12月18日',
    '信用交易統計 2026/12/18 期間 2026/12/01 ~ 12/17',
  ])('distinguishes the effective report date from notes and ranges in %s', async (title) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const report = twseResponse('20261218', [twse2330], twseTotals1218)
    report.tables[0].title = title
    stubFetch({ 'www.twse.com.tw': () => report })
    const result = await getMarginTradingTool.run({ market: 'tse', date: '2026-12-18' }, context)
    expect(result.market_summary).toMatchObject({ tse: { margin: { balance: 8_473_853_000 } } })
  })

  it('rejects an older TWSE totals subtable within a multi-day request', async () => {
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = askedDate(url)!
        const report = twseResponse(date, [twse2330])
        if (date === '20261123') report.tables[0].title = '115年11月20日 信用交易統計'
        return report
      },
    })
    await expect(getMarginTradingTool.run({ market: 'tse', days: 2 }, context)).rejects.toThrow(/2026-11-23/)
  })

  it('keeps the reconciled quantities when the November 17 loan amount differs by one reporting unit', async () => {
    const totals = [
      ['融資(交易單位)', '393,982', '392,712', '16,305', '9,001,724', '8,986,689'],
      ['融券(交易單位)', '35,877', '35,065', '8,613', '217,384', '207,959'],
      ['融資金額(仟元)', '18,708,016', '31,663,630', '2,821,145', '524,497,993', '508,721,233'],
    ]
    stubFetch({ 'www.twse.com.tw': (url) => {
      const date = askedDate(url)!
      return twseResponse(date, [twse2330], date === '20261117' ? totals : twseTotals)
    } })
    const args = { market: 'tse', date: '2026-11-17' } as const
    const single = await getMarginTradingTool.run(args, context)
    expect(single.market_summary).toMatchObject({ tse: { margin: { balance: 8_986_689_000 }, short: { balance: 207_959_000 }, margin_amount: null } })
    const both = await getMarginTradingTool.run({ ...args, date: '2026-11-18', days: 2 }, context)
    expect(both.market_summary).toMatchObject({ tse: { margin_amount: null } })
    for (const result of [single, both]) {
      expect(result.notes).toContainEqual(expect.stringMatching(/margin_amount.*2026-11-17/))
      expect(result.coverage).toMatchObject([{ dataset: 'MI_MARGN', missing_amount_dates: ['2026-11-17'] }])
    }
  })

  it('checks TPEx market balances using the short sale column before the cover column', async () => {
    const totals = tpexTotals.map((row) => [...row])
    totals[0][14] = '20,833'
    stubFetch({
      'www.twse.com.tw': () => twseResponse('20261124', [twse2330]),
      'www.tpex.org.tw': () => tpexResponse('20261124', [tpex6488], totals),
    })
    await expect(getMarginTradingTool.run({ market: 'otc', date: '2026-11-24' }, context)).rejects.toThrow(/summary/i)
  })

  it('rejects a period with a missing TWSE margin report on a trading day', async () => {
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = askedDate(url)!
        if (url.pathname.endsWith('/MI_MARGN')) return date === '20261123' ? NO_DATA : twseResponse(date, [twse2330])
        return { stat: 'OK', date, tables: [{
          fields: quoteFields.tse, title: '每日收盤行情(全部)',
          data: [['2330', '台積電', '1000', '1', '1000000', '1000', '1000', '1000', '1000', '+', '0']],
        }] }
      },
    })
    await expect(getMarginTradingTool.run({ market: 'tse', days: 2 }, context)).rejects.toThrow(/TWSE traded on 2026-11-23/)
  })

  it('covers every trading day from start and explains invalid periods', async () => {
    const result = await getMarginTradingTool.run({ symbols: ['2330'], start: '2026-11-20' }, context)
    expect(result).toMatchObject({ start_date: '2026-11-23', end_date: '2026-11-24', trading_days: 2 })
    await expect(getMarginTradingTool.run({ start: '2026-11-20', days: 3 }, context)).rejects.toThrow('Pass either start or days, not both.')
    await expect(getMarginTradingTool.run({ start: '2026-09-01' }, context)).rejects.toThrow(
      '2026-09-01 to 2026-11-24 spans more than 23 trading days; use a later start or split the period.'
    )
  })
})
