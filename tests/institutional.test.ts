import {
  institutionalUrl,
  parseInstitutional,
  parseSummary,
  resetInstitutionalCache,
  summaryUrl,
} from '../src/core/institutional.js'
import { resetSecurityCache } from '../src/core/securities.js'
import { getInstitutionalTool } from '../src/tools/get-institutional.js'
import { withQuality } from '../src/tools/quality.js'
import { stubFetch, tdccRecords } from './fixtures.js'

// The pause between days only spaces out real requests; skip it in tests.
vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }))

// Real rows from TWSE T86 and TPEx 3itrade_hedge_result for 2026-11-13.
const twse2330 = [
  '2330', '台積電          ', '19,372,551', '21,990,621', '-2,618,070', '0', '0', '0', '2,947,069', '1,000',
  '2,946,069', '415,614', '262,050', '96,710', '165,340', '446,588', '196,314', '250,274', '743,613',
]
const tpex6488 = [
  '6488', '環球晶', '2,998,337', '2,958,139', '40,198', '0', '0', '0', '2,998,337', '2,958,139', '40,198',
  '72,547', '149,000', '-76,453', '106,800', '52,100', '54,700', '179,911', '125,271', '54,640', '286,711',
  '177,371', '109,340', '73,085',
]
const twseRow = (code: string, name: string, total: number) => {
  const row = [...twse2330]
  row[0] = code
  row[1] = name
  row[10] = (total + 2_618_070 - 415_614).toLocaleString('en-US')
  row[18] = total.toLocaleString('en-US')
  return row
}
const summaryRows = [
  ['自營商(自行買賣)', '10,166,324,554', '5,867,507,194', '4,298,817,360'],
  ['自營商(避險)', '40,133,026,794', '37,539,367,109', '2,593,659,685'],
  ['投信', '30,313,868,335', '20,774,698,934', '9,539,169,401'],
  ['外資及陸資(不含外資自營商)', '378,483,644,345', '349,646,958,294', '28,836,686,051'],
  ['外資自營商', '0', '0', '0'],
  ['合計', '459,096,864,028', '413,828,531,531', '45,268,332,497'],
]
const summary1218 = [
  ['自營商(自行買賣)', '11,710,520,799', '8,772,269,976', '2,938,250,823'],
  ['自營商(避險)', '2,444,210,480', '3,601,108,875', '-1,156,898,395'],
  ['投信', '77,017,785,288', '78,100,257,823', '-1,082,472,535'],
  ['外資及陸資(不含外資自營商)', '488,326,664,632', '467,555,806,425', '20,770,858,207'],
  ['外資自營商', '0', '0', '0'],
  ['合計', '579,499,181,199', '558,029,443,099', '21,469,738,100'],
]
const NO_DATA = { stat: '很抱歉，沒有符合條件的資料!' }
const doubled = (rows: string[][]) =>
  rows.map(([label, ...values]) => [label, ...values.map((value) => (Number(value.replaceAll(',', '')) * 2).toLocaleString('en-US'))])

/** The day a TWSE request asks for. Like the real endpoint, BFI82U reads only type=day&dayDate and otherwise answers with its latest day. */
const askedDate = (url: URL, latest: string) =>
  url.pathname.endsWith('BFI82U')
    ? (url.searchParams.get('type') === 'day' && url.searchParams.get('dayDate')) || latest
    : url.searchParams.get('date')

describe('parseInstitutional', () => {
  const date = '2026-12-18'
  const tse = ['2330', '台積電', '45,334,258', '38,854,141', '6,480,117', '0', '0', '0', '310,000', '3,098,631', '-2,788,631',
    '881,056', '1,157,513', '659,500', '498,013', '503,740', '120,697', '383,043', '4,572,542']
  const otc = ['8299', '群聯', '1,374,275', '1,760,942', '-386,667', '0', '0', '0', '1,374,275', '1,760,942', '-386,667',
    '428,000', '11,000', '417,000', '9,200', '33,504', '-24,304', '79,239', '196,916', '-117,677', '88,439', '230,420', '-141,981', '-111,648']

  it('reconciles the two exchanges and rejects missing and conflicting fields without inventing zeros', () => {
    const report = { stat: 'OK', date: '20261218', data: [tse], total: 1 }
    expect(parseInstitutional(report, 'tse', date)).toMatchObject([{ foreign_net: 6_480_117, total_net: 4_572_542 }])
    expect(parseInstitutional({ stat: 'ok', date: '20261218', tables: [{ data: [otc], totalCount: 1 }] }, 'otc', date))
      .toMatchObject([{ total_net: -111_648 }])
    for (const value of ['', '--', undefined, 'bad', '0']) {
      const row = Object.assign([...tse], { 4: value })
      expect(() => parseInstitutional({ ...report, data: [row] }, 'tse', date)).toThrow(/2330/)
    }
    expect(() => parseInstitutional({ ...report, data: [tse.slice(0, -1)] }, 'tse', date)).toThrow(/2330/)
    expect(() => parseInstitutional({ ...report, total: 2 }, 'tse', date)).toThrow(/Incomplete/)
    expect(() => parseInstitutional({ ...report, date: undefined }, 'tse', date)).toThrow(/date/)
    expect(() => parseInstitutional(report, 'tse', '2026-12-17')).toThrow(/20261218/)
  })

  it('maps the TWSE layout so the groups add up to the total', () => {
    const [row] = parseInstitutional({ stat: 'OK', data: [twse2330] }, 'tse')!
    expect(row).toEqual({
      code: '2330', name: '台積電', market: 'tse',
      foreign_net: -2_618_070, trust_net: 2_946_069, dealer_net: 415_614,
      dealer_proprietary_net: 165_340, dealer_hedge_net: 250_274, total_net: 743_613,
    })
    expect(row.foreign_net + row.trust_net + row.dealer_net).toBe(row.total_net)
  })

  it('maps the TPEx layout so the groups add up to the total', () => {
    const [row] = parseInstitutional({ stat: 'ok', tables: [{ data: [tpex6488] }] }, 'otc')!
    expect(row).toMatchObject({
      code: '6488', foreign_net: 40_198, trust_net: -76_453, dealer_net: 109_340,
      dealer_proprietary_net: 54_700, dealer_hedge_net: 54_640, total_net: 73_085,
    })
    expect(row.foreign_net + row.trust_net + row.dealer_net).toBe(row.total_net)
  })

  it('treats both exchanges\' "no data" answers as null', () => {
    expect(parseInstitutional(NO_DATA, 'tse')).toBeNull()
    expect(parseInstitutional({ stat: 'ok', tables: [{ data: [] }] }, 'otc')).toBeNull()
  })

  it('builds exchange URLs with ROC dates for TPEx and no warrants', () => {
    expect(institutionalUrl('2026-11-13', 'otc')).toContain('se=EW&d=115%2F11%2F13')
    expect(institutionalUrl('2026-11-13', 'tse')).toContain('date=20261113&selectType=ALLBUT0999')
  })
})

describe('parseSummary', () => {
  it('maps every category by label', () => {
    expect(parseSummary({ stat: 'OK', data: summaryRows })).toMatchObject({
      unit: 'TWD',
      foreign: { net: 28_836_686_051 },
      trust: { buy: 30_313_868_335, sell: 20_774_698_934, net: 9_539_169_401 },
      total: { net: 45_268_332_497 },
    })
  })

  it('refuses an answer for another day instead of mislabelling it', () => {
    expect(() => parseSummary({ stat: 'OK', date: '20261120', data: summaryRows }, '2026-11-13')).toThrow(
      'TWSE answered with the summary for 20261120 instead of 2026-11-13'
    )
    expect(parseSummary({ stat: 'OK', date: '20261113', data: summaryRows }, '2026-11-13')).toMatchObject({
      total: { net: 45_268_332_497 },
    })
  })

  it('treats a day past the latest published one as not published yet', () => {
    expect(parseSummary({ stat: '查詢日期大於可查詢最大日期，請重新查詢!' })).toBeNull()
  })

  it('asks for one day with type=day and dayDate, which BFI82U needs', () => {
    const url = new URL(summaryUrl('2026-11-13'))
    expect(url.searchParams.get('type')).toBe('day')
    expect(url.searchParams.get('dayDate')).toBe('20261113')
    expect(url.searchParams.has('date')).toBe(false)
  })
})

describe('get_institutional_trading', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetInstitutionalCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z')) // Sunday in Taipei
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const routes = () =>
    stubFetch({
      'openapi.tdcc.com.tw': () => tdccRecords,
      'www.twse.com.tw': (url) => {
        if (askedDate(url, '20261113') !== '20261113') return NO_DATA
        if (url.pathname.endsWith('BFI82U')) return { stat: 'OK', date: '20261113', data: summaryRows }
        return { stat: 'OK', date: '20261113', total: 3, data: [twse2330, twseRow('2317', '鴻海', -5_000_000), twseRow('00878', '國泰永續高股息', 9_000_000)] }
      },
      'www.tpex.org.tw': () => ({ stat: 'ok', date: '20261113', tables: [{ data: [tpex6488], totalCount: 1 }] }),
    })

  it('falls back to the latest trading day and looks up symbols on both markets', async () => {
    const { calls } = routes()
    const result = await getInstitutionalTool.run({ symbols: ['2330', '6488.TWO', '9999'] }, context)

    // Sunday and Saturday are skipped without a request; Friday has data.
    expect(calls.filter((url) => url.pathname.endsWith('T86')).map((url) => url.searchParams.get('date'))).toEqual(['20261113'])
    expect(result).toMatchObject({
      date: '2026-11-13',
      unit: 'shares',
      stocks: [{ code: '2330', total_net: 743_613 }, { code: '6488', market: 'otc', total_net: 73_085 }],
      unresolved: [{ input: '9999' }],
      notes: ['Latest available trading day: 2026-11-13.'],
    })
  })

  it.each([
    ['five equal categories and an all-zero total', { data: [...summary1218.slice(0, 5).map(([label]) => [label, '99', '0', '99']), ['合計', '0', '0', '0']] }],
    ['wrong gross totals with a correct net', { data: [...summary1218.slice(0, 5), ['合計', '579,499,181,200', '558,029,443,100', '21,469,738,100']] }],
    ['duplicate category', { data: [...summary1218, summary1218[0]] }],
    ['missing category', { data: summary1218.filter((_, index) => index !== 4) }],
    ['conflicting title', { title: '115年12月17日 三大法人買賣金額統計表' }],
    ['dotted ROC title', { title: '115.12.17 三大法人買賣金額統計表' }],
    ['spaced ROC title', { title: '115 年 12 月 17 日 三大法人買賣金額統計表' }],
    ['Gregorian dashed title', { title: '2026 - 12 - 17 三大法人買賣金額統計表' }],
    ['spaced table title', { tables: [{ title: '三大法人買賣金額統計表 115 / 12 / 17', data: summary1218 }] }],
    ['conflicting subtable date', { tables: [{ date: '20261217', data: summary1218 }] }],
  ] as const)('isolates BFI82U with %s and retries on a corrected report', async (_, patch) => {
    vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
    const valid = { stat: 'OK', date: '20261218', title: '115年12月18日 三大法人買賣金額統計表', data: summary1218 }
    let bad = true
    stubFetch({
      'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
        ? bad ? { ...valid, ...patch } : valid
        : { stat: 'OK', date: '20261218', total: 1, data: [twse2330] },
    })
    const args = { market: 'tse', date: '2026-12-18' } as const
    const rejected = await getInstitutionalTool.run(args, context)
    expect(rejected.market_summary).toBeNull()
    expect(rejected.notes).toContainEqual(expect.stringMatching(/BFI82U.*2026-12-18/))
    expect(rejected.coverage).toContainEqual(expect.objectContaining({ dataset: 'BFI82U', missing_dates: ['2026-12-18'] }))
    bad = false
    const corrected = await getInstitutionalTool.run(args, context)
    expect(corrected.market_summary).toMatchObject({ total: { buy: 579_499_181_199, sell: 558_029_443_099, net: 21_469_738_100 } })
  })

  it.each([
    ['（附註：未含盤後）115 年 12 月 17 日', '115年12月18日（期間：115年12月1日至17日）'],
    ['（附註：未含盤後）115 年 12 月 17 日', '115年12月18日（註1：115年12月17日修正）'],
    ['115年12月17日 - 3 項', '115年12月18日（註1、115年12月17日修正）'],
    ['「附註：未含盤後」115 年 12 月 17 日', '115年12月18日（註1、115年12月17日修正）'],
    ['〈附註：未含盤後〉資料日：115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['115年12月17日 - 3 日合計', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期：115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期為115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期係115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期=115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['附註：未含盤後、資料日期 115年12月17日', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期係115年12月17日）', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期=115年12月17日）', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期＝115年12月17日）', '115年12月18日（註１．115年12月17日修正）'],
    ['（附註：未含盤後、資料日期 民國115年12月17日）', '115年12月18日（附註：資料日期 民國115年12月17日修正）'],
    ['（附註：未含盤後、資料日期（民國）115年12月17日）', '115年12月18日（附註：資料日期（民國）115年12月1日至17日）'],
  ])(
    'rechecks the date outside a note in %s and accepts the corrected summary %s', async (wrong, corrected) => {
      vi.setSystemTime(new Date('2026-12-19T04:00:00Z'))
      let tail = wrong
      const { calls } = stubFetch({
        'www.twse.com.tw': (url) => url.pathname.endsWith('BFI82U')
          ? { stat: 'OK', date: '20261218', title: '三大法人買賣金額統計表' + tail, data: tail === corrected ? summary1218 : summaryRows }
          : { stat: 'OK', date: '20261218', total: 1, data: [twse2330] },
      })
      const tool = withQuality(getInstitutionalTool)
      const run = (include_quality: boolean) => tool.run({ market: 'tse', date: '2026-12-18', include_quality }, context)
      for (const quality of [false, true]) {
        const result = await run(quality)
        expect(result.market_summary).toBeNull()
        expect(result.top_buyers).toMatchObject([{ code: '2330', total_net: 743_613 }])
        expect(result.notes).toContainEqual(expect.stringMatching(/BFI82U.*2026-12-18/))
      }
      tail = corrected
      for (const quality of [true, false]) expect((await run(quality)).market_summary).toMatchObject({ total: { net: 21_469_738_100 } })
      expect(calls.filter((url) => url.searchParams.get('dayDate') === '20261218')).toHaveLength(3)
    }
  )

  it('withholds period totals when one BFI82U day fails reconciliation', async () => {
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = askedDate(url, '20261113')
        if (!url.pathname.endsWith('BFI82U')) return { stat: 'OK', date, total: 1, data: [twse2330] }
        return { stat: 'OK', date, data: date === '20261113' ? summaryRows : [...summaryRows.slice(0, 5), ['合計', '0', '0', '0']] }
      },
    })
    const result = await getInstitutionalTool.run({ market: 'tse', days: 2 }, context)
    expect(result.market_summary).toBeNull()
    expect(result.coverage).toContainEqual(expect.objectContaining({ dataset: 'BFI82U', dates: ['2026-11-13'], missing_dates: ['2026-11-12'] }))
    expect(result.top_buyers).toMatchObject([{ code: '2330', total_net: 1_487_226 }])
  })

  it('ranks top buyers and sellers and includes the market summary', async () => {
    routes()
    const result = await getInstitutionalTool.run({ date: '2026-11-13', limit: 2 }, context)
    expect(result.market_summary).toMatchObject({ total: { net: 45_268_332_497 } })
    expect((result.top_buyers as { code: string }[]).map((row) => row.code)).toEqual(['00878', '2330'])
    expect((result.top_sellers as { code: string }[]).map((row) => row.code)).toEqual(['2317'])
  })

  it('explains a date with no data', async () => {
    routes()
    await expect(getInstitutionalTool.run({ date: '2026-11-14' }, context)).rejects.toThrow(
      'No institutional data for 2026-11-14: not a trading day, or not published yet'
    )
  })

  it('says where a security is listed when the requested market is wrong', async () => {
    routes()
    const result = await getInstitutionalTool.run({ symbols: ['2330', '台積電', '6488'], market: 'otc' }, context)
    const wrongMarket = (input: string) =>
      `"${input}" is not listed on market "otc", but it is listed as 2330 台積電 (tse, stock). Retry without market, or with that market.`
    expect(result).toMatchObject({
      stocks: [{ code: '6488' }],
      unresolved: [{ input: '台積電', reason: wrongMarket('台積電') }, { input: '2330', reason: wrongMarket('2330') }],
    })
  })

  it('rejects a future date without asking the exchange', async () => {
    const { calls } = routes()
    await expect(getInstitutionalTool.run({ date: '2027-01-04' }, context)).rejects.toThrow(
      'date 2027-01-04 is in the future (today is 2026-11-15 in Taipei)'
    )
    expect(calls).toHaveLength(0)
  })
})

describe('get_institutional_trading over several days', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetInstitutionalCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z')) // Sunday in Taipei
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  // 11-13 and 11-11 are trading days; 11-12 is treated as a holiday.
  // 2317 only trades on 11-13, so it must get an explicit zero for 11-11.
  const routes = () =>
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = askedDate(url, '20261113')
        if (url.pathname.endsWith('BFI82U')) {
          if (date === '20261113') return { stat: 'OK', date, data: summaryRows }
          if (date === '20261111') return { stat: 'OK', date, data: doubled(summaryRows) }
          return NO_DATA
        }
        if (date === '20261113') return { stat: 'OK', date, total: 2, data: [twse2330, twseRow('2317', '鴻海', -5_000_000)] }
        if (date === '20261111') return { stat: 'OK', date, total: 1, data: [twseRow('2330', '台積電', 1_000_000)] }
        return NO_DATA
      },
      'www.tpex.org.tw': () => ({ stat: 'ok', tables: [{ data: [] }] }),
    })

  it('totals each stock over the trading days, skipping holidays, with a daily breakdown', async () => {
    const { calls } = routes()
    const result = await getInstitutionalTool.run({ symbols: ['2330', '2317'], days: 2 }, context)

    expect(result).toMatchObject({ date: '2026-11-13', start_date: '2026-11-11', end_date: '2026-11-13', trading_days: 2 })
    const t86Dates = calls.filter((url) => url.pathname.endsWith('T86')).map((url) => url.searchParams.get('date'))
    expect(t86Dates).toEqual(['20261113', '20261112', '20261111'])

    const [tsmc, hon] = result.stocks as { code: string; total_net: number; foreign_net: number; daily: { date: string; total_net: number }[] }[]
    expect(tsmc).toMatchObject({ code: '2330', total_net: 743_613 + 1_000_000, foreign_net: -2_618_070 * 2 })
    expect(tsmc.daily.map((day) => [day.date, day.total_net])).toEqual([
      ['2026-11-11', 1_000_000],
      ['2026-11-13', 743_613],
    ])
    expect(hon.daily.map((day) => [day.date, day.total_net])).toEqual([
      ['2026-11-11', 0],
      ['2026-11-13', -5_000_000],
    ])
    expect(result.notes).toContain('Figures are net totals over 2 trading days (2026-11-11 to 2026-11-13).')
  })

  it('ranks by totals over the period and sums the market summary', async () => {
    routes()
    const result = await getInstitutionalTool.run({ days: 2, limit: 1 }, context)
    expect((result.top_buyers as { code: string; total_net: number }[])[0]).toMatchObject({ code: '2330', total_net: 1_743_613 })
    expect((result.top_sellers as { code: string }[])[0]).toMatchObject({ code: '2317' })
    // 11-13 plus 11-11, which is twice 11-13: each day's own summary, not the latest day counted twice.
    expect(result.market_summary).toMatchObject({ total: { net: 45_268_332_497 * 3 } })
    expect(result.coverage).toMatchObject([
      { market: 'tse', dataset: 'T86', dates: ['2026-11-11', '2026-11-13'], missing_dates: [] },
      { market: 'otc', dataset: '3itrade_hedge_result', dates: [], missing_dates: ['2026-11-11', '2026-11-13'] },
      { market: 'tse', dataset: 'BFI82U', original_unit: 'TWD', dates: ['2026-11-11', '2026-11-13'] },
    ])
  })

  it('keeps the single-day shape without a daily breakdown', async () => {
    routes()
    const result = await getInstitutionalTool.run({ symbols: ['2330'] }, context)
    expect(result).toMatchObject({ start_date: '2026-11-13', end_date: '2026-11-13', trading_days: 1 })
    expect((result.stocks as object[])[0]).not.toHaveProperty('daily')
  })

  it('reports progress once per trading day loaded, with the total when days is fixed', async () => {
    routes()
    const progress = vi.fn()
    await getInstitutionalTool.run({ symbols: ['2330'], days: 2 }, { ...context, progress })
    expect(progress.mock.calls).toEqual([
      [1, 2, 'Loaded 1 trading day'],
      [2, 2, 'Loaded 2 trading days'],
    ])
  })
})

describe('get_institutional_trading with start', () => {
  const context = { signal: new AbortController().signal }

  beforeEach(() => {
    resetInstitutionalCache()
    resetSecurityCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-15T04:00:00Z')) // Sunday in Taipei
    // Every weekday trades except the 11-12 holiday; 2330 nets 100 shares a day.
    stubFetch({
      'www.twse.com.tw': (url) => {
        const date = url.searchParams.get('date') ?? ''
        if (date === '20261112' || url.pathname.endsWith('BFI82U')) return NO_DATA
        return { stat: 'OK', date, total: 1, data: [twseRow('2330', '台積電', 100)] }
      },
      'www.tpex.org.tw': () => ({ stat: 'ok', tables: [{ data: [] }] }),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('covers every trading day from start, skipping holidays', async () => {
    const result = await getInstitutionalTool.run({ symbols: ['2330'], start: '2026-11-10' }, context)
    expect(result).toMatchObject({ start_date: '2026-11-10', end_date: '2026-11-13', trading_days: 3 })
    const [tsmc] = result.stocks as { total_net: number; daily: { date: string }[] }[]
    expect(tsmc.total_net).toBe(300)
    expect(tsmc.daily.map((day) => day.date)).toEqual(['2026-11-10', '2026-11-11', '2026-11-13'])
  })

  it('starts at the next trading day when start is a holiday', async () => {
    const result = await getInstitutionalTool.run({ symbols: ['2330'], start: '2026-11-12' }, context)
    expect(result).toMatchObject({ start_date: '2026-11-13', trading_days: 1 })
  })

  it('explains invalid or too long periods', async () => {
    await expect(getInstitutionalTool.run({ start: '2026-11-10', days: 3 }, context)).rejects.toThrow('Pass either start or days, not both.')
    await expect(getInstitutionalTool.run({ start: '2026-11-14' }, context)).rejects.toThrow(
      'start (2026-11-14) is after the last trading day with data (2026-11-13).'
    )
    await expect(getInstitutionalTool.run({ start: '2026-09-01' }, context)).rejects.toThrow(
      '2026-09-01 to 2026-11-13 spans more than 23 trading days; use a later start or split the period.'
    )
  })
})
